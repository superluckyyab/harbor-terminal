'use strict';

// Streaming ZMODEM codec (phase 1, protocol only): multi-file batches
// without a byte cap, streaming read/write through caller-provided
// callbacks, transfer policies, and CRC-verified resume. Nothing here owns
// FDs or touches the filesystem — the driver asks `read`/`receiveFile` for
// bounded chunks. Built on the two pinned zmodem2 1.4.1 CJS prototypes;
// every private method overridden is named and confined to this file.

const {
  Sender, Receiver, Header, Encoding, Frame,
  Zrinit, createZrinit, Crc32, writeSliceEscaped,
} = require('zmodem2');
const { validZLeaf, Z_CANCEL } = require('../modem/protocol.cjs');

const MAX_Z_SIZE = 0xffffffff;            // highest representable ZMODEM offset
const MAX_Z_FILES = 4096;
const CHUNK = 256 * 1024;                 // bounded read/write slice
const RX_CAP = 8 * 1024 * 1024;           // retained unprocessed wire input
const RX_HIGH_WATER = 1024 * 1024;        // pause transport above this backlog
const RX_LOW_WATER = 256 * 1024;          // resume once drained below it
const CRC_REQ_MAX = 3;                    // repeated ZCRC requests per file
const IDLE_TICKS = 10;                    // retry() ticks before giving up
const OO_TICKS = 4;                       // retries waiting for peer 'OO'

// [conversion, management] byte pairs sent in the ZFILE header flags —
// mirrors the lrzsz option matrix, encoded per file.
const Z_POLICIES = Object.freeze({
  skip: [1, 7], overwrite: [1, 4], newer: [1, 5],
  'newer-or-larger': [1, 1], append: [1, 3], resume: [3, 2], rename: [1, 8],
});

// 'newer-or-larger' is lrzsz's wire flag (ZMNEWL=1); 'newer-and-larger'
// has no portable wire flag — it exists only as a local receive policy.
function validZPolicy(p, direction) {
  if (p === 'newer-and-larger') return direction === 'receive';
  if (p === 'newer-or-larger') return direction !== 'receive';
  return typeof p === 'string' && Object.hasOwn(Z_POLICIES, p);
}

const ZHEX = (frame, value = 0) =>
  Buffer.from(new Header(Encoding.ZHEX, frame).withCount(value).encode());
const ZBIN32 = (frame, value = 0) =>
  Buffer.from(new Header(Encoding.ZBIN32, frame).withCount(value).encode());

function replaceOutgoing(machine, bytes) {
  machine.outgoing.clear();
  machine.outgoing.extend(bytes);
  machine.outgoingOffset = 0;
}

// ---- StreamingSender (private overrides of zmodem2 1.4.1 Sender) ----

class StreamingSender extends Sender {
  constructor(policy) {
    super(false); // responder only: peer's ZRINIT (e.g. from `rz`) drives us
    this.policy = policy;
    // Per-file verification state, reset by the driver at each startFile.
    this.crcPending = null;      // bytes requested by peer ZCRC (0 = whole)
    this.crcCache = null;        // {count, value}
    this.crcRequests = 0;
    this.verifiedThrough = 0;    // largest prefix we proved via ZCRC
    this.highWater = -1;         // largest accepted/forwarded offset
    this.fileResumeOffset = 0;   // first positive ZRPOS after CRC proof
    this.sentFrame = false;      // a data frame was emitted for this file
    this.peerAbort = false;      // ZABORT/ZCAN/ZFERR seen — no CAN echo
    this.skipped = false;        // ZSKIP consumed this file
    this.lastHeaderEncoding = null; // encoding of last consumed peer header
  }
  // Replaces the base ZFILE: adds the policy [conversion, management]
  // bytes so receivers apply overwrite/skip/resume semantics.
  queueZfile() {
    const [conversion, management] = Z_POLICIES[this.policy];
    const header = new Header(Encoding.ZBIN32, Frame.ZFILE,
      Uint8Array.of(0, 0, management, conversion)).encode();
    const info = Buffer.from(
      this.fileName + '\0' + this.fileSize + ' '
      + Math.floor(this.fileMtime / 1000).toString(8) + '\0', 'ascii');
    const crc = new Crc32();
    crc.update(info);
    crc.updateByte(0x6b); // ZCRCW
    const tail = Buffer.alloc(4);
    tail.writeUInt32LE(crc.finalize() >>> 0);
    replaceOutgoing(this, Buffer.concat([
      Buffer.from(header), Buffer.from(writeSliceEscaped(info)),
      Buffer.from([0x18, 0x6b]), Buffer.from(writeSliceEscaped(tail)),
    ]));
  }
  // Incremental single-header parse used by the driver so a ZCRC request
  // can pause before the next header is examined, and so the encoding of
  // the final peer header is known for suffix classification.
  feedHeader(bytes) {
    const r = this.headerReader.read(bytes, 0);
    if (r === null) return bytes.length; // examined; HeaderReader retains partial
    this.lastHeaderEncoding = r.header.encoding;
    this.handleHeader(r.header);
    return r.consumed;
  }
  updateReceiverCaps(header) {
    super.updateReceiverCaps(header);
    // Bound sender flight even when the peer advertises CANOVIO.
    this.maxSubpacketsPerAck = Math.min(this.maxSubpacketsPerAck, 8);
  }
  handleHeader(header) {
    switch (header.frame) {
      case Frame.ZCRC:
        // A peer-validated prefix request is only meaningful while the
        // machine awaits ZRPOS; it is NOT itself proof the remote compared
        // the checksum — the accepted offset still must not exceed what we
        // actually answered for.
        if (this.state !== 2) return;
        if (!Number.isSafeInteger(header.count) || header.count < 0
          || header.count > this.fileSize) {
          throw new Error('invalid ZCRC request');
        }
        if (this.crcRequests >= CRC_REQ_MAX && this.crcCache?.count !== header.count) {
          throw new Error('too many ZCRC requests');
        }
        this.crcRequests += 1;
        this.crcPending = header.count; // driver serves asynchronously
        return;
      case Frame.ZRPOS:
        if (!this.checkOffset(header.count, true)) {
          throw new Error('peer requested unverified offset');
        }
        break;
      case Frame.ZACK:
        // An ACK only carries an offset once a data frame exists — an ACK
        // arriving before any frame is not permission to resume.
        if (!this.sentFrame) return;
        if (!this.checkOffset(header.count, false)) {
          throw new Error('peer acknowledged beyond sent data');
        }
        break;
      case Frame.ZSKIP:
        if (this.state >= 2 && this.state <= 5) {
          this.hasFile = false;
          this.pendingRequest = null;
          this.state = 1;
          this.skipped = true;
          this.pendingEvent = 'FileSkipped';
        }
        return;
      case Frame.ZABORT: case Frame.ZCAN: case Frame.ZFERR:
        this.peerAbort = true; // driver finishes; CAN is never echoed
        return;
      default: break;
    }
    super.handleHeader(header);
  }
  checkOffset(offset, isRpos) {
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > this.fileSize) {
      return false;
    }
    if (this.highWater < 0) {
      // First position request of the file. A positive offset requires the
      // 'resume' policy AND a prefix the peer already proved via ZCRC
      // (lrzsz verifies the whole old prefix before rounding down). A
      // premature ACK never reaches here (sentFrame gate above).
      if (!isRpos) return false;
      if (offset === 0) { this.highWater = 0; return true; }
      if (this.policy !== 'resume' || offset > this.verifiedThrough) {
        return false;
      }
      this.fileResumeOffset = offset;
      this.highWater = offset;
      return true;
    }
    // After transfer began, retransmits may go backward but nothing may
    // claim an offset beyond the most we have already sent.
    return offset <= this.highWater;
  }
}

// ---- StreamingReceiver (private overrides of zmodem2 1.4.1 Receiver) ----

class StreamingReceiver extends Receiver {
  constructor() {
    super();
    this.awaitCrc = false;  // waiting on the peer's ZCRC answer
    this.crcReply = null;   // header.count of that answer
    this.peerAbort = false;
  }
  // Conventional 8K window, no CANOVIO — bounded sender flight, and the
  // flag set real lrzsz receivers advertise.
  queueZrinit() {
    replaceOutgoing(this,
      createZrinit(8192, Zrinit.CANFDX | Zrinit.CANFC32).encode());
  }
  // Strict metadata: required shape <name>\0<size>( <metadata>)?\0 with a
  // nonempty decimal size before any space — reject lax/oversized fields
  // before the base parser interprets them.
  parseZfileBuf() {
    const payload = this.buf.slice();
    const nul1 = payload.indexOf(0);
    const nul2 = nul1 < 0 ? -1 : payload.indexOf(0, nul1 + 1);
    if (nul1 <= 0 || nul2 <= nul1 + 1) {
      throw new Error('malformed ZFILE metadata');
    }
    const field = Buffer.from(payload.subarray(nul1 + 1, nul2)).toString('latin1');
    if (!/^([0-9]+)( [^\x00]*)?$/.test(field)) {
      throw new Error('malformed ZFILE metadata');
    }
    const size = Number(field.split(' ', 1)[0]);
    if (!Number.isSafeInteger(size) || size < 0 || size > MAX_Z_SIZE) {
      throw new Error('file size out of range');
    }
    super.parseZfileBuf();
    if (!Number.isFinite(this.fileMtime) || this.fileMtime < 0) {
      throw new Error('bad mtime');
    }
  }
  // One actionable unit at a time: either one subpacket pass (returning
  // what processSubpacket actually consumed) or exactly one header, so the
  // driver can interleave async I/O between units. A null read means the
  // HeaderReader examined and retained a partial header — never replayed.
  step(bytes) {
    if (this.state === 3 || this.state === 4) {
      return this.processSubpacket(bytes, 0).consumed;
    }
    const r = this.headerReader.read(bytes, 0);
    if (!r) return bytes.length;
    this.handleHeader(r.header);
    return r.consumed;
  }
  handleHeader(header) {
    if (this.awaitCrc) {
      // While proving a resume prefix, only the ZCRC answer (plus harmless
      // handshake retries) may be consumed — no data or completion first.
      if (header.frame === Frame.ZCRC) { this.crcReply = header.count; return; }
      if (header.frame === Frame.ZRQINIT) { this.queueZrinit(); return; }
      if (header.frame === Frame.ZCAN || header.frame === Frame.ZABORT) {
        this.peerAbort = true; return;
      }
      if (header.frame === Frame.ZDATA || header.frame === Frame.ZEOF
        || header.frame === Frame.ZFIN) {
        throw new Error('unexpected frame while verifying resume');
      }
      return; // harmless chatter; driver decides the retry/fail path
    }
    switch (header.frame) {
      case Frame.ZEOF:
        // A real EOF must exactly match the live transfer: both our byte
        // count and the header's count equal the declared size. State 2
        // covers empty files and fully-resumed files (count === size);
        // state 5 is the normal end-of-frame. A stale or truncated EOF
        // while a file is open is fatal, not silently dropped.
        if ((this.state === 2 || this.state === 5)
          && this.count === this.fileSize
          && header.count === this.fileSize) {
          this.queueZrinit();
          this.state = 1;
          this.pushEvent('FileComplete');
          return;
        }
        if (this.state >= 2 && this.state <= 5) {
          throw new Error('truncated or stale file end');
        }
        return; // EOF with no file open: harmless
      case Frame.ZFIN:
        // Legal only with no open file (none yet, or all skipped). A FIN
        // during an open file or pending CRC proof is fatal.
        if (this.state === 0 || this.state === 1) {
          this.queueZfin();
          this.state = 6;
          this.pushEvent('SessionComplete');
          return;
        }
        throw new Error('session ended with an open file');
      case Frame.ZCAN: case Frame.ZABORT:
        this.peerAbort = true;
        return;
      default: break;
    }
    super.handleHeader(header);
  }
}

// ---- driver ----

function createStreamingZmodem({
  direction, files, policy = 'skip', receiveFile, write,
  onProgress = () => {}, onDone, onTail = () => {},
  setInputPaused = () => {},
}) {
  if (direction !== 'send' && direction !== 'receive') {
    throw new Error('direction must be send or receive');
  }
  if (!validZPolicy(policy, direction)) throw new Error('invalid policy');
  if (typeof write !== 'function' || typeof onDone !== 'function') {
    throw new Error('write and onDone are required');
  }

  // ---- validated file list (send only; receive learns from the wire) ----
  let list = null;
  if (direction === 'send') {
    if (!Array.isArray(files) || files.length < 1 || files.length > MAX_Z_FILES) {
      throw new Error(`files must contain 1..${MAX_Z_FILES} entries`);
    }
    const seen = new Set();
    list = files.map((f) => {
      if (!f || typeof f !== 'object' || !validZLeaf(f.name)) {
        throw new Error('invalid file name');
      }
      if (!Number.isSafeInteger(f.size) || f.size < 0 || f.size > MAX_Z_SIZE) {
        throw new Error('file size out of range');
      }
      if (f.mtime !== undefined
        && (!Number.isFinite(f.mtime) || f.mtime < 0)) {
        throw new Error('invalid mtime');
      }
      if (typeof f.read !== 'function') throw new Error('missing read callback');
      const lc = f.name.toLowerCase();
      if (seen.has(lc)) throw new Error('duplicate file name');
      seen.add(lc);
      return {
        name: f.name, size: f.size, mtime: f.mtime || 0,
        read: f.read, verify: f.verify,
      };
    });
  } else if (typeof receiveFile !== 'function') {
    throw new Error('receiveFile is required for receive');
  }

  const isSend = direction === 'send';
  const z = isSend ? new StreamingSender(policy) : new StreamingReceiver();
  if (isSend) {
    // Register file 0 before the first ZRINIT arrives (state 0 just pins
    // metadata; the peer's init triggers queueZfile).
    z.startFile(list[0].name, list[0].size, list[0].mtime);
  }

  let busy = false, stopped = false, doneOk = false, tailHex = false;
  const chunks = [];             // FIFO of retained wire input
  let queuedBytes = 0;
  let inputPaused = false;
  function pauseInput(paused) {
    if (inputPaused === paused) return;
    inputPaused = paused;
    try { setInputPaused(paused); } catch { /* the hard cap still applies */ }
  }
  let canRun = 0;                // consecutive CAN count across feed() calls

  // Wire accounting — completion bytes are file lengths, never sums of
  // per-request writes (which would double-count retransmits).
  let fileIndex = 0, sentBytes = 0, rxBytes = 0, doneCount = 0,
    skipped = 0, resumed = 0, startedSent = false;
  const rxSeen = new Set();
  let sink = null, sinkName = '', sinkSize = 0, sinkResumed = false;
  let awaitingCrc = null;        // {offset, expected, retried}
  let idleTicks = 0, ooTicks = 0, ooWait = false, ooHeldO = false, ooPrefix = 0;

  const emit = (ev) => { try { onProgress(ev); } catch { /* ui */ } };
  const tail = (chunk, hex) => {
    if (!chunk || chunk.length === 0) return;
    try { onTail(chunk, hex); } catch { /* ui */ }
  };

  // Single write path: any rejection, false return, or throw is a
  // transport failure — never silently retried or dropped.
  function send(buf) {
    if (stopped) throw new Error('Binary transport no longer accepts data');
    let ok = false;
    try { ok = write(Buffer.from(buf)) !== false; } catch { ok = false; }
    if (!ok) throw new Error('Binary transport no longer accepts data');
  }

  function pump() {
    for (;;) {
      const out = z.drainOutgoing();
      if (!out || out.length === 0) return;
      send(out);
    }
  }

  const failResult = (m) => ({
    ok: false, error: String(m).slice(0, 160), count: doneCount, skipped,
  });

  async function abortSink() {
    const s = sink; sink = null;
    if (s) { try { await s.abort(); } catch { /* cleanup only */ } }
  }

  function stop(r, notifyPeer) {
    if (stopped) return;
    stopped = true;
    doneOk = r.ok === true;
    chunks.length = 0; queuedBytes = 0;
    if (notifyPeer) { try { write(Z_CANCEL); } catch { /* gone */ } }
    try { onDone(r); } catch { /* caller */ }
    // Resume after onDone so the arbiter can release the wire and a success
    // tail flushes first; deferred so an in-flight sink write still settles.
    if (inputPaused) queueMicrotask(() => pauseInput(false));
    if (!busy) void abortSink();
  }

  function fail(e) {
    // Filesystem-style errors must not leak codes or local paths to the UI.
    const m = (e && typeof e === 'object' && e.code !== undefined)
      ? 'file I/O error'
      : (e instanceof Error ? e.message : String(e));
    stop(failResult(m), true);
  }

  // Success: the tail is captured BEFORE stop clears the queue and is
  // emitted after onDone so the caller can release the wire first.
  function succeed(r, hex, extra) {
    const parts = [];
    if (extra && extra.length) parts.push(extra);
    while (chunks.length) parts.push(chunks.shift());
    const tailBuf = Buffer.concat(parts);
    queuedBytes = 0;
    tailHex = hex;
    stop(r, false);
    try { onTail(tailBuf, hex); } catch { /* ui */ }
  }

  // ---- send side -------------------------------------------------------

  function resetFileState() {
    z.crcPending = null; z.crcCache = null; z.crcRequests = 0;
    z.verifiedThrough = 0; z.highWater = -1; z.sentFrame = false;
    z.skipped = false; z.fileResumeOffset = 0;
  }

  async function serveFileRequest(req) {
    const f = list[fileIndex];
    if (!Number.isSafeInteger(req.offset) || !Number.isSafeInteger(req.len)
      || req.offset < 0 || req.len <= 0 || req.len > CHUNK
      || req.offset + req.len > f.size) {
      throw new Error('invalid file request');
    }
    const bytes = await f.read(req.offset, req.len);
    if (stopped) return;
    if (!Buffer.isBuffer(bytes) || bytes.length !== req.len) {
      throw new Error('Source changed while reading');
    }
    z.feedFile(bytes);
    z.sentFrame = true;
    if (req.offset + req.len > z.highWater) z.highWater = req.offset + req.len;
    emit({ file: f.name, index: fileIndex, of: f.size, sent: req.offset + req.len });
    pump();
  }

  async function serveCrc() {
    const want = z.crcPending;
    z.crcPending = null;
    const f = list[fileIndex];
    if (z.crcCache && z.crcCache.count === want) {
      replaceOutgoing(z, ZBIN32(Frame.ZCRC, z.crcCache.value));
      pump();
      return;
    }
    const total = want === 0 ? f.size : want;
    const crc = new Crc32();
    for (let off = 0; off < total; off += CHUNK) {
      const len = Math.min(CHUNK, total - off);
      const part = await f.read(off, len);
      if (stopped) return;
      if (!Buffer.isBuffer(part) || part.length !== len) {
        throw new Error('Source changed while reading');
      }
      crc.update(part);
    }
    const value = crc.finalize() >>> 0;
    z.crcCache = { count: want, value };
    if (total > z.verifiedThrough) z.verifiedThrough = total;
    replaceOutgoing(z, ZBIN32(Frame.ZCRC, value));
    pump();
  }

  function nextSendFile() {
    fileIndex += 1;
    resetFileState();
    pump(); // outgoing must be empty before startFile/finishSession
    if (fileIndex < list.length) {
      const f = list[fileIndex];
      z.startFile(f.name, f.size, f.mtime);
      emit({ file: f.name, index: fileIndex, of: f.size });
    } else {
      z.finishSession();
    }
    pump();
  }

  // ---- receive side ----------------------------------------------------

  async function handleFileStart() {
    if (sink) throw new Error('A new file arrived before the previous file ended');
    const meta = {
      name: z.getFileName(), size: z.getFileSize(), mtime: z.getFileMtime(),
    };
    // The base machine already queued a default ZRPOS(0); supersede it.
    z.drainOutgoing();
    if (!validZLeaf(meta.name)) throw new Error('unsafe file name');
    const lc = meta.name.toLowerCase();
    if (rxSeen.has(lc)) throw new Error('duplicate file name');
    if (!Number.isSafeInteger(meta.size) || meta.size < 0
      || meta.size > MAX_Z_SIZE) {
      throw new Error('file size out of range');
    }
    if (doneCount + skipped + 1 > MAX_Z_FILES) throw new Error('too many files');
    rxSeen.add(lc); // reserve the name at validated FileStart
    if (!startedSent) { startedSent = true; emit({ started: true, file: meta.name, of: meta.size }); }
    const s = await receiveFile(meta);
    if (stopped) {
      // Sink created while cancellation was in flight — hand it to cleanup.
      if (s !== null) sink = s;
      return;
    }
    if (s === null) {
      skipped += 1;
      z.state = 1;
      replaceOutgoing(z, ZHEX(Frame.ZSKIP));
      emit({ file: meta.name, of: meta.size, skipped: true });
      pump();
      return;
    }
    sink = s;
    sinkName = meta.name; sinkSize = meta.size; sinkResumed = false;
    if (typeof s.write !== 'function' || typeof s.commit !== 'function'
      || typeof s.abort !== 'function') {
      throw new Error('invalid receive sink');
    }
    const offset = s.offset;
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > meta.size) {
      throw new Error('Invalid resume offset');
    }
    if (offset === 0) {
      z.count = 0;
      replaceOutgoing(z, ZHEX(Frame.ZRPOS, 0));
      pump();
      return;
    }
    // Resume: peer must prove it holds the same prefix via ZCRC.
    if (!Number.isInteger(s.crc32) || s.crc32 < 0 || s.crc32 > 0xffffffff) {
      throw new Error('resume requires crc32 of the existing prefix');
    }
    awaitingCrc = { offset, expected: s.crc32 >>> 0, retried: false };
    z.awaitCrc = true; z.crcReply = null;
    replaceOutgoing(z, ZBIN32(Frame.ZCRC, offset));
    pump();
  }

  async function settleCrc() {
    const req = awaitingCrc; awaitingCrc = null;
    z.awaitCrc = false;
    const reply = z.crcReply; z.crcReply = null;
    if (reply === req.expected) {
      z.count = req.offset;
      sinkResumed = true;
      replaceOutgoing(z, ZHEX(Frame.ZRPOS, req.offset));
      pump();
      return;
    }
    // Proof failed: abort the resume sink exactly once, transfer fails.
    const s = sink; sink = null;
    if (s) { try { await s.abort(); } catch { /* cleanup only */ } }
    throw new Error('resume checksum mismatch');
  }

  async function drainReceived() {
    // hasFileData → bounded slices; write lands BEFORE the queued ACK is
    // released, and offsets are derived from the machine's own count.
    while (z.hasFileData() && !stopped) {
      const data = Buffer.from(z.drainFile());
      if (data.length === 0) continue;
      if (!sink) throw new Error('No receive file');
      if (z.count > sinkSize) throw new Error('Received beyond declared size');
      const offset = z.count - data.length; // finishSubpacket already added
      await sink.write(offset, data);
      if (stopped) return false; // no ACK after cancel
      emit({ file: sinkName, of: sinkSize, received: z.count });
      idleTicks = 0;
      pump();
    }
    return true;
  }

  async function handleFileComplete() {
    const s = sink;
    if (!s) throw new Error('file completed with no sink');
    await s.commit();   // on failure, `sink` still owns cleanup
    sink = null;
    if (stopped) return;
    doneCount += 1;
    rxBytes += sinkSize; // complete length incl. confirmed resume prefix
    if (sinkResumed) resumed += 1;
    emit({ file: sinkName, of: sinkSize, received: sinkSize, count: doneCount });
    pump(); // release the queued ZRINIT ack
  }

  // ---- final 'OO' marker / tails --------------------------------------

  // Post-session 'OO' (ported from src/core/transfer/modem/protocol.cjs): strip at most two leading
  // CR/LF/0x8a bytes, then require two consecutive 0x4f at the wire
  // boundary — split O/O across chunks supported via ooHeldO. Anything
  // that is not the marker finishes with a warning and passes (with a
  // held first 'O' prepended) to onTail as non-hex text.
  function consumeOO(buf) {
    if (stopped || buf.length === 0) return;
    if (ooHeldO) {
      ooHeldO = false;
      if (buf[0] === 0x4f) {
        finishOk(buf.subarray(1));
      } else {
        finishOkWarn(Buffer.concat([Buffer.from([0x4f]), buf]));
      }
      return;
    }
    let i = 0;
    while (i < buf.length && ooPrefix < 2
      && (buf[i] === 0x0d || buf[i] === 0x0a || buf[i] === 0x8a)) {
      ooPrefix += 1; i += 1;
    }
    // A fragment of only CR/LF/0x8a suffix bytes is still waiting on the
    // marker (the 'OO' may be split after them) — not a warn yet.
    if (i === buf.length) return;
    if (buf[i] === 0x4f) {
      if (i + 1 >= buf.length) { ooHeldO = true; return; }
      if (buf[i + 1] === 0x4f) { finishOk(buf.subarray(i + 2)); }
      else { finishOkWarn(buf.subarray(i)); }
      return;
    }
    finishOkWarn(buf.subarray(i));
  }

  const okResult = (warn) => {
    const warning = warn ? 'peer did not confirm transfer end' : null;
    return isSend
      ? { ok: true, count: doneCount, skipped, resumed, sent: sentBytes, ...(warning ? { warning } : {}) }
      : { ok: true, count: doneCount, skipped, resumed, size: rxBytes, ...(warning ? { warning } : {}) };
  };

  function finishOk(extra) {
    ooWait = false;
    succeed(okResult(false), false, extra);
  }
  function finishOkWarn(extra) {
    ooWait = false;
    succeed(okResult(true), false, extra);
  }

  // ---- event + I/O service --------------------------------------------

  async function serviceEventsAndIo() {
    if (isSend) {
      if (!startedSent) {
        startedSent = true;
        emit({ started: true, file: list[0].name, index: 0, of: list[0].size });
      }
      let ev;
      while (!stopped && (ev = z.pollEvent()) !== null) {
        idleTicks = 0;
        if (ev === 'FileComplete' || ev === 'FileSkipped') {
          const f = list[fileIndex];
          if (ev === 'FileComplete') {
            await f.verify?.(); // snapshot revalidation before accepting end
            if (stopped) return;
            doneCount += 1; sentBytes += f.size;
            if (z.fileResumeOffset > 0) resumed += 1;
            emit({ file: f.name, index: fileIndex, of: f.size, sent: f.size, count: doneCount });
          } else {
            skipped += 1;
            emit({ file: f.name, index: fileIndex, of: f.size, skipped: true });
          }
          if (stopped) return;
          nextSendFile();
          if (stopped) return;
        } else if (ev === 'SessionComplete') {
          pump(); // emit our 'OO' first; a transport failure here is not success
          succeed(okResult(false),
            z.lastHeaderEncoding === Encoding.ZHEX);
          return;
        }
      }
      if (stopped) return;
      if (z.crcPending !== null) {
        await serveCrc();
        if (stopped) return;
        idleTicks = 0;
      }
      let req;
      while (!stopped && (req = z.pollFile()) !== null) {
        await serveFileRequest(req);
        idleTicks = 0;
      }
      if (stopped) return;
      pump();
    } else {
      // Events BEFORE any pump: the FileStart validator may replace the
      // machine's default ZRPOS(0) with ZSKIP/ZCRC/a resume position —
      // nothing queued by the parser may reach the wire unchecked.
      let ev;
      while (!stopped && (ev = z.pollEvent()) !== null) {
        idleTicks = 0;
        if (ev === 'FileStart') {
          await handleFileStart();
        } else if (ev === 'FileComplete') {
          await handleFileComplete();
        } else if (ev === 'SessionComplete') {
          // ZFIN reply is already queued; arm 'OO' before pumping it.
          ooWait = true; ooTicks = 0; ooHeldO = false; ooPrefix = 0;
        }
        if (stopped) return;
      }
      if (stopped) return;
      if (awaitingCrc && z.crcReply !== null) {
        await settleCrc();
        if (stopped) return;
        idleTicks = 0;
      }
      if (!await drainReceived()) return;
      pump();
    }
  }

  // ---- FIFO driver ------------------------------------------------------

  // Input is consumed one actionable unit per iteration: header or
  // subpacket pass. Consumed-prefix semantics are exact — the remainder is
  // re-queued at the head; a zero-consumption stall re-queues the whole
  // buffer and yields to async service / the next feed().
  async function run() {
    let stalls = 0;
    while (!stopped) {
      if (z.peerAbort) {
        stop(failResult('transfer aborted by peer'), false); // never echo CAN
        return;
      }
      if (!ooWait) {
        await serviceEventsAndIo();
        if (stopped) return;
      }
      const buf = chunks.shift();
      if (!buf) { pauseInput(false); return; }
      queuedBytes -= buf.length;
      if (ooWait) { consumeOO(buf); continue; }
      // Do not advance the machine while its queued output or an in-flight
      // request must be settled first — queue*() calls replace `outgoing`.
      let n = 0;
      try {
        if (isSend) {
          n = (z.pendingRequest !== null || z.hasOutgoing()
            || z.crcPending !== null) ? 0 : z.feedHeader(buf);
        } else {
          n = (z.pendingEventLen > 0 || z.hasFileData() || z.hasOutgoing())
            ? 0 : z.step(buf);
        }
      } catch (e) { fail(e); return; }
      if (n === 0) {
        chunks.unshift(buf); queuedBytes += buf.length;
        if (++stalls > 8) throw new Error('ZMODEM parser stalled');
        continue;
      }
      stalls = 0;
      if (n < buf.length) {
        const rest = buf.subarray(n);
        chunks.unshift(rest); queuedBytes += rest.length;
      }
      if (queuedBytes <= RX_LOW_WATER) pauseInput(false);
    }
  }

  function kick() {
    if (busy || stopped) return;
    busy = true;
    queueMicrotask(() => void run()
      .catch(fail)
      .finally(() => {
        busy = false;
        if (stopped) { void abortSink(); return; }
        if (chunks.length) kick();
      }));
  }

  function feed(chunk) {
    if (!chunk || chunk.length === 0) return;
    if (stopped) {
      // Post-success bytes are genuine trailing terminal text.
      if (doneOk) tail(Buffer.from(chunk), tailHex);
      return;
    }
    // A burst of >=5 consecutive CANs aborts (peer ZCAN) without echo —
    // counted across feed() calls, skipped while finishing (raw ZDLE).
    if (!ooWait) {
      for (const b of chunk) {
        if (b === 0x18) { canRun += 1; if (canRun >= 5) { stop(failResult('canceled by peer'), false); return; } }
        else canRun = 0;
      }
    }
    if (queuedBytes + chunk.length > RX_CAP) {
      fail(new Error('receive buffer limit exceeded'));
      return;
    }
    chunks.push(Buffer.from(chunk));
    queuedBytes += chunk.length;
    if (!isSend && queuedBytes >= RX_HIGH_WATER) pauseInput(true);
    idleTicks = 0;
    kick();
  }

  function cancel(reason = 'canceled', notifyPeer = true) {
    stop(failResult(reason), notifyPeer);
  }

  function retry() {
    if (stopped) return false;
    if (busy) return true; // no-op while async I/O is active
    if (ooWait) {
      ooTicks += 1;
      if (ooTicks >= OO_TICKS) {
        // Give up on the marker: finish success-with-warning and flush a
        // held first 'O' through the tail so nothing is swallowed.
        const held = ooHeldO ? Buffer.from([0x4f]) : null;
        ooHeldO = false;
        finishOkWarn(held);
      }
      return true;
    }
    idleTicks += 1;
    if (idleTicks > IDLE_TICKS) {
      fail(new Error('ZMODEM transfer timed out'));
      return false;
    }
    try {
      if (isSend) {
        z.queueNak();
      } else if (awaitingCrc) {
        // Re-send the proof request exactly once; further idle ticks only
        // consume the shared budget until it expires.
        if (!awaitingCrc.retried) {
          awaitingCrc.retried = true;
          replaceOutgoing(z, ZBIN32(Frame.ZCRC, awaitingCrc.offset));
        } else return true; // wait it out
      } else if (z.state === 0 || z.state === 1) {
        z.queueZrinit();
      } else if (z.state === 2 || z.state === 5) {
        // Mid-file: nudge the expected offset, never a fresh ZRINIT.
        replaceOutgoing(z, ZHEX(Frame.ZRPOS, z.count));
      } else {
        return true; // mid-subpacket/fin: wait out the budget
      }
      pump();
    } catch (e) { fail(e); return false; }
    return true;
  }

  // The constructor itself emits nothing before the caller wires up —
  // receiver's initial ZRINIT is queued through the microtask driver.
  queueMicrotask(kick);

  return {
    feed, retry, cancel,
    get busy() { return busy; },
    get active() { return !stopped; },
  };
}

module.exports = { createStreamingZmodem, validZPolicy, MAX_Z_SIZE, MAX_Z_FILES };
