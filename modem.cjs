'use strict';

// X/Y/ZMODEM file transfer state machines — main-process only.
//
// Design: one codec instance per transfer, created with
//   createModem({ protocol, direction, data|name|size|writeMeta,
//                 write(buf), onProgress(ev), onDone(result) })
// The caller owns the file bytes (bounded reads/writes happen in main);
// this module owns the protocol bytes. feed(Buffer) consumes raw wire
// data in arbitrary chunking; retry() is the idle/retry tick driven by the
// caller's timer; cancel() emits a CAN burst then reports 'canceled'.
//
// Constants per the X/YMODEM spec (xymodem.txt). Only single regular
// files ≤ 8 MiB — no batch, no remote paths.

const SOH = 0x01, STX = 0x02, EOT = 0x04, ACK = 0x06, NAK = 0x15,
  CAN = 0x18, CRC_C = 0x43; // 'C'

const MAX_FILE = 8 * 1024 * 1024;
const MAX_RETRIES = 10;
const RETRY_MS = 3_000;      // idle tick before a resend/nudge
const LIFETIME_MS = 300_000; // hard cap on whole transfer
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;

// CRC-16/XMODEM — the classic check '123456789' must yield 0x31C3.
function crc16(bytes, start = 0, end = bytes.length) {
  let crc = 0;
  for (let i = start; i < end; i += 1) {
    crc ^= bytes[i] << 8;
    for (let b = 0; b < 8; b += 1) {
      crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc;
}

function sum8(bytes, start = 0, end = bytes.length) {
  let s = 0;
  for (let i = start; i < end; i += 1) s = (s + bytes[i]) & 0xff;
  return s;
}

function fail(err) { return err instanceof Error ? err : new Error(String(err)); }

// ---------------------------------------------------------------- X/Y --

// direction 'send': `data` Buffer ≤8MiB, `name` ASCII leaf (Y block 0).
// direction 'receive': emits onDone({data, name, size}).
function createXYModem(opts) {
  const proto = opts.protocol; // 'xmodem' | 'ymodem'
  const dir = opts.direction;  // 'send' | 'receive'
  const write = opts.write;    // (Buffer) => bool accepted
  const progress = opts.onProgress || (() => {});
  const done = opts.onDone;    // (result) — exactly once
  let state = 'init';
  let finished = false;
  let retries = 0;
  const deadline = performance.now() + LIFETIME_MS;
  let seq = (dir === 'send' && proto === 'ymodem') ? -1 : 0;
  let crcMode = dir === 'receive' && proto === 'ymodem' ? true : null;
  let rxBuf = Buffer.alloc(0);
  let rxBytes = 0;          // O(1) receive-side byte accounting
  let rxChunks = [];        // exact-length slices only
  let rxName = null, rxSize = null, gotHeader = false;
  let eotPhase = 0;         // Y: 0 none, 1 first EOT NAKed, 2 done
  let canSeen = false;
  let rxExpected = 1;       // receive: next expected block number

  const emit = (ev) => { try { progress(ev); } catch { /* ui */ } };
  const finish = (result) => {
    if (finished) return;
    finished = true;
    try { done(result); } catch { /* caller */ }
  };
  const error = (msg) => finish({ ok: false, error: msg });
  // Cancellation bypasses the checked writer — a dead transport still gets
  // the CAN burst attempt without a spurious error result.
  const can = () => { try { write(Buffer.from([CAN, CAN])); } catch { /* gone */ } };
  const abort = (message) => { can(); error(message); };

  // Checked write: any rejection or throw terminates the transfer.
  const send = (buf) => {
    if (finished) return false;
    try { if (write(buf) !== false) return true; } catch { /* closed */ }
    error('Binary transport no longer accepts data');
    return false;
  };

  if (dir === 'send' && (!Buffer.isBuffer(opts.data) || opts.data.length > MAX_FILE)) {
    error(`data must be a Buffer under ${MAX_FILE / 1024 / 1024} MiB`); return { feed() {}, retry() { return false; }, cancel() {} };
  }
  if (proto === 'ymodem' && dir === 'send' && !NAME_RE.test(opts.name || '')) {
    error('YMODEM requires an ASCII-safe leaf name'); return { feed() {}, retry() { return false; }, cancel() {} };
  }

  const blockSize = proto === 'ymodem' ? 1024 : 128;

  function frame(number, chunk) {
    const len = chunk.length > 128 ? 1024 : 128;
    const body = Buffer.alloc(len, 0x1a);
    chunk.copy(body, 0, 0, Math.min(chunk.length, len));
    const head = Buffer.from([len === 1024 ? STX : SOH, number & 0xff, (~number) & 0xff]);
    if (crcMode) {
      const c = crc16(body);
      return Buffer.concat([head, body, Buffer.from([c >> 8, c & 0xff])]);
    }
    return Buffer.concat([head, body, Buffer.from([sum8(body)])]);
  }

  function sendBlock(n) {
    const data = opts.data;
    const chunk = data.slice((n - 1) * blockSize, Math.min(data.length, n * blockSize));
    return send(frame(n, chunk));
  }

  function yBlock0() {
    const body = Buffer.alloc(128, 0);
    const meta = Buffer.from(`${opts.name}\0${opts.data.length}\0`, 'latin1');
    meta.copy(body, 0, 0, Math.min(meta.length, 128));
    const c = crc16(body);
    return Buffer.concat([Buffer.from([SOH, 0, 0xff]), body, Buffer.from([c >> 8, c & 0xff])]);
  }

  function yEndHeader() {
    const body = Buffer.alloc(128, 0);
    const c = crc16(body);
    return Buffer.concat([Buffer.from([SOH, 0, 0xff]), body, Buffer.from([c >> 8, c & 0xff])]);
  }

  function sendNext() {
    const n = seq + 1;
    if (proto === 'ymodem' && n === 0) {
      seq = 0;
      state = 'wait-b0-ack';
      return send(yBlock0());
    }
    const total = Math.ceil(opts.data.length / blockSize);
    seq = n;
    if (n > total) {
      state = 'wait-eot-ack';
      return send(Buffer.from([EOT]));
    }
    state = 'wait-ack';
    return sendBlock(n);
  }

  function retryOrErr() {
    if (retries > MAX_RETRIES) {
      // lrzsz exits after receiving the end-of-session header without
      // sending a final ACK. The file itself is fully acknowledged; only
      // the trailer is unconfirmed — complete honestly rather than report
      // a phantom failure.
      if (state === 'wait-end-ack') {
        finish({ ok: true, sent: opts.data.length,
          warning: 'Peer did not confirm the final YMODEM marker' });
        return true;
      }
      abort('peer did not acknowledge after retries'); return true;
    }
    if (proto === 'ymodem' && seq === 0) return send(yBlock0());
    if (state === 'wait-ack') return sendBlock(seq);
    if (state === 'wait-eot-ack') return send(Buffer.from([EOT]));
    if (state === 'wait-end-ack') return send(yEndHeader());
    return true;
  }

  function handleSendByte(b) {
    if (b === CAN) {
      if (state === 'init') return true; // startup purge noise
      if (canSeen) { error('canceled by peer'); return true; }
      canSeen = true; return true;
    }
    canSeen = false;
    switch (state) {
      case 'init': // receiver startup nudge
        if (b === CRC_C) { crcMode = true; retries = 0; sendNext(); return true; }
        if (b === NAK) {
          if (crcMode === null) { crcMode = false; retries = 0; sendNext(); return true; }
          return true; // extra NAK after CRC chosen — resend via retry
        }
        return false;
      case 'wait-b0-ack':
        if (b === ACK) { state = 'wait-data-c'; retries = 0; return true; }
        if (b === NAK) { retries += 1; return retryOrErr(); }
        return false;
      case 'wait-data-c': // Y: peer 'C' after block-0 ACK starts data
        if (b === CRC_C) { retries = 0; sendNext(); return true; }
        if (b === NAK) { retries += 1; return retryOrErr(); }
        return false;
      case 'wait-ack':
        if (b === ACK) {
          retries = 0;
          emit({ sent: Math.min(opts.data.length, seq * blockSize), of: opts.data.length });
          sendNext();
          return true;
        }
        if (b === NAK) { retries += 1; return retryOrErr(); }
        return false;
      case 'wait-eot-ack':
        if (b === ACK) {
          if (proto === 'ymodem') {
            state = 'wait-c';
            retries = 0;
            return true;
          }
          finish({ ok: true, sent: opts.data.length });
          return true;
        }
        // lrzsz answers the EOT with 'C' directly — accept it as the
        // end-of-session header request too.
        if (proto === 'ymodem' && b === CRC_C) {
          state = 'wait-end-ack';
          retries = 0;
          return send(yEndHeader());
        }
        if (b === NAK) { retries += 1; return retryOrErr(); }
        return false;
      case 'wait-c': // Y: expect 'C' requesting the end-of-session header
        if (b === CRC_C || b === ACK) {
          state = 'wait-end-ack';
          retries = 0;
          return send(yEndHeader());
        }
        if (b === NAK) { retries += 1; return retryOrErr(); }
        return false;
      case 'wait-end-ack':
        if (b === ACK) { finish({ ok: true, sent: opts.data.length }); return true; }
        if (b === NAK || b === CRC_C) { retries += 1; return retryOrErr(); }
        return false;
      default: return false;
    }
  }

  // -------- receive side --------

  function finishRx() {
    const data = Buffer.concat(rxChunks);
    finished || emit({ received: rxBytes, of: rxSize });
    finish({ ok: true, data, name: rxName, size: rxBytes });
  }

  // Control byte outside frame boundaries, in wire order.
  function rxControl(b) {
    if (b === CAN) {
      // lrzsz emits a CAN burst in its startup purge before the transfer
      // begins — only an established transfer can be aborted this way.
      const started = gotHeader || rxExpected > 1 || rxBytes > 0;
      if (!started) return;
      if (canSeen) { error('canceled by peer'); return; }
      canSeen = true; return;
    }
    canSeen = false;
    if (b === EOT) {
      if (proto === 'ymodem') {
        if (!gotHeader || rxSize === null) { abort('peer ended before a valid header'); return; }
        if (eotPhase === 0) { eotPhase = 1; send(Buffer.from([NAK])); return; }
        if (eotPhase === 1) {
          if (rxBytes !== rxSize) { abort(`short transfer: ${rxBytes} < ${rxSize}`); return; }
          eotPhase = 2;
          send(Buffer.from([ACK])); send(Buffer.from([CRC_C]));
          state = 'rx-end-header';
          return;
        }
        // duplicate EOT after completion request — re-ACK + 'C'
        send(Buffer.from([ACK])); send(Buffer.from([CRC_C]));
        return;
      }
      // XMODEM: ACK EOT and finish — padding is preserved, empty allowed.
      send(Buffer.from([ACK]));
      finishRx();
    }
    // any other stray byte is resync noise
  }

  function onRxFrame(num, body) {
    canSeen = false;
    if (proto === 'ymodem' && !gotHeader) {
      // block 0 header: name\0size[ fields]\0 — the size is the first
      // decimal field of the *metadata line* (lrzsz pads "size mtime...").
      if (num !== 0) { send(Buffer.from([NAK])); return; }
      const nul = body.indexOf(0);
      const meta = nul >= 0 ? body.slice(0, nul).toString('latin1') : '';
      if (!NAME_RE.test(meta)) { abort('bad file name in YMODEM header'); return; }
      const rest = nul >= 0 ? body.slice(nul + 1) : Buffer.alloc(0);
      const nul2 = rest.indexOf(0);
      const line = (nul2 >= 0 ? rest.slice(0, nul2) : rest).toString('latin1');
      const m = /^([0-9]{1,9})(?: |$)/.exec(line);
      const size = m ? Number(m[1]) : null;
      if (size === null || size > MAX_FILE) { abort(`bad or oversized declared size: ${line}`); return; }
      rxName = meta; rxSize = size; gotHeader = true; rxExpected = 1; retries = 0;
      state = 'rx-data';
      send(Buffer.from([ACK])); send(Buffer.from([CRC_C]));
      return;
    }
    if (state === 'rx-end-header') {
      // End-of-session header must be block 0 with a zero first byte.
      if (num !== 0 || body[0] !== 0) { abort('unexpected second file or malformed end header'); return; }
      send(Buffer.from([ACK]));
      finishRx();
      return;
    }
    const want = rxExpected & 0xff;
    if (num === ((want - 1) & 0xff) && rxBytes > 0) {
      send(Buffer.from([ACK])); return; // valid duplicate — re-ACK, drop bytes
    }
    if (proto === 'ymodem' && num === 0 && rxBytes === 0 && gotHeader) {
      send(Buffer.from([ACK])); send(Buffer.from([CRC_C])); return; // dup header
    }
    if (num !== want) {
      retries += 1;
      if (retries > MAX_RETRIES) { abort('block sequence error after retries'); return; }
      send(Buffer.from([NAK])); return;
    }
    const keep = rxSize === null ? body.length : Math.min(body.length, rxSize - rxBytes);
    if (keep <= 0 || rxBytes + keep > MAX_FILE) { abort('received more than allowed size'); return; }
    rxExpected += 1;
    rxChunks.push(Buffer.from(body.subarray(0, keep)));
    rxBytes += keep;
    retries = 0;
    if (crcMode === null) crcMode = true; // CRC locked on first accepted frame
    emit({ received: rxBytes, of: rxSize });
    send(Buffer.from([ACK]));
  }

  function rxPump() {
    // One cursor over retained + new input: controls handled in wire order,
    // exactly one incomplete frame retained at the tail.
    for (;;) {
      const input = rxBuf;
      let off = 0;
      let progressed = false;
      while (!finished && off < input.length) {
        const b = input[off];
        if (b !== SOH && b !== STX) { off += 1; rxControl(b); progressed = true; continue; }
        const len = b === STX ? 1024 : 128;
        const need = 3 + len + (crcMode === false ? 1 : 2);
        if (input.length - off < need) break;
        const num = input[off + 1], comp = input[off + 2];
        const body = input.subarray(off + 3, off + 3 + len);
        const t0 = off + 3 + len;
        let ok;
        if (crcMode === false) {
          ok = sum8(body) === input[t0];
        } else {
          ok = crc16(body) === ((input[t0] << 8) | input[t0 + 1]);
        }
        progressed = true;
        off += need;
        if (((num + comp) & 0xff) !== 0xff || !ok) {
          retries += 1;
          if (retries > MAX_RETRIES) { abort('corrupt frame after retries'); return; }
          send(Buffer.from([NAK]));
          continue;
        }
        onRxFrame(num, body);
      }
      rxBuf = finished ? Buffer.alloc(0) : Buffer.from(input.subarray(off));
      if (!progressed) return;
    }
  }

  function init() {
    if (dir === 'receive') {
      state = proto === 'ymodem' ? 'rx-header' : 'rx-data';
      send(Buffer.from([CRC_C])); // request CRC first
      emit({ started: true });
    }
  }
  init();

  return {
    feed(chunk) {
      if (finished) return;
      if (dir === 'send') {
        for (const b of chunk) { if (finished) return; handleSendByte(b); }
        return;
      }
      rxBuf = rxBuf.length ? Buffer.concat([rxBuf, chunk]) : Buffer.from(chunk);
      rxPump();
    },
    retry() {
      if (finished) return false;
      if (performance.now() > deadline) { abort('transfer timed out'); return false; }
      if (dir === 'send') {
        retries += 1;
        if (state === 'init') {
          if (retries > MAX_RETRIES) { abort('no receiver response'); return false; }
        } else return retryOrErr();
      } else {
        retries += 1;
        if (retries > MAX_RETRIES) { abort('no sender response'); return false; }
        // A real idle retry abandons a retained partial frame (it cannot be
        // resumed without its start) and asks for a resend — it must NOT
        // flip crcMode or parse controls inside live partial-frame bytes.
        if (rxBuf.length) {
          rxBuf = Buffer.alloc(0);
          return send(Buffer.from([NAK]));
        }
        const noBlockYet = rxExpected === 1 && rxBytes === 0 && !gotHeader;
        if (state === 'rx-end-header' || eotPhase === 2) {
          send(Buffer.from([ACK])); send(Buffer.from([CRC_C])); // re-request end header
        } else if (state === 'wait-c' || eotPhase === 1) {
          send(Buffer.from([NAK])); // re-prompt the second EOT
        } else if (noBlockYet) {
          // handshake only before any block/header: prefer CRC 'C', X
          // falls back to checksum NAK — never mid-partial-frame flips.
          if (proto === 'xmodem' && retries >= 3) crcMode = false;
          send(Buffer.from([crcMode === false ? NAK : CRC_C]));
        } else {
          send(Buffer.from([NAK])); // data-phase stall
        }
      }
      return true;
    },
    cancel() {
      if (finished) return;
      can();
      finish({ ok: false, error: 'canceled' });
    },
  };
}

// ----------------------------------------------------------------- Z --

// Thin owner around zmodem2 (pinned 1.4.1, MIT — CJS bundle via require).
// drainOutgoing()/drainFile() auto-advance; feedIncoming consumes partial
// headers internally so we must NOT replay unconsumed bytes.
// Caller contract is identical to createXYModem:
//   send:    {direction:'send', data:Buffer, name}
//   receive: onDone({ok,data,name,size}) after SessionComplete; peer's
//            trailing 'OO' is consumed by bounded follow-up feeding.

function createZModem(opts) {
  const { Sender, Receiver, SenderEvent, ReceiverEvent } = require('zmodem2');
  const dir = opts.direction;
  const write = opts.write;
  const progress = opts.onProgress || (() => {});
  const done = opts.onDone;
  let finished = false;
  const deadline = performance.now() + LIFETIME_MS;
  const emit = (ev) => { try { progress(ev); } catch { /* ui */ } };
  const finish = (r) => { if (finished) return; finished = true; try { done(r); } catch { /* caller */ } };
  const error = (msg) => finish({ ok: false, error: msg });
  const can = () => {
    // ZMODEM cancel: 8 CAN bytes + 10 backspaces per convention.
    const b = Buffer.alloc(18, CAN); b.fill(0x08, 8);
    try { write(b); } catch { /* gone */ }
  };

  const send = (buf) => {
    if (finished) return false;
    try { if (write(buf) !== false) return true; } catch { /* closed */ }
    error('Binary transport no longer accepts data');
    return false;
  };

  const pump = (z) => {
    try {
      const out = z.drainOutgoing();
      if (out.length) return send(Buffer.from(out));
    } catch (err) { error(fail(err).message); return false; }
    return true;
  };

  let z, rxData = null, rxBytes = 0, rxSize = null, rxName = null;
  let fileComplete = false, fileSeen = false;
  let initialBurst = null;  // cached ZRQINIT/ZRINIT for idle retransmit
  let progressMade = false; // any real traffic since start
  let ooWait = false, waitingO = false, ooTicks = 0;
  let idleTicks = 0;
  let canCount = 0;

  if (dir === 'send') {
    if (!Buffer.isBuffer(opts.data) || opts.data.length > MAX_FILE) {
      error(`data must be a Buffer under ${MAX_FILE / 1024 / 1024} MiB`);
      return { feed() {}, retry() { return false; }, cancel() {} };
    }
    if (!NAME_RE.test(opts.name || '')) {
      error('ZMODEM requires an ASCII-safe leaf name');
      return { feed() {}, retry() { return false; }, cancel() {} };
    }
    z = new Sender(true); // queues ZRQINIT
    try { z.startFile(opts.name, opts.data.length); }
    catch (err) { error(fail(err).message); return { feed() {}, retry() { return false; }, cancel() {} }; }
  } else {
    z = new Receiver(); // constructor queues ZRINIT
    rxData = null;
  }
  try { initialBurst = Buffer.from(z.drainOutgoing()); } catch { initialBurst = Buffer.alloc(0); }
  if (initialBurst.length) send(initialBurst);
  emit({ started: true });

  function pumpEvents() {
    for (;;) {
      let ev;
      try { ev = z.pollEvent(); } catch (e) { error(fail(e).message); return; }
      if (!ev) return;
      progressMade = true;
      if (dir === 'send') {
        if (ev === SenderEvent.FileComplete) {
          emit({ sent: opts.data.length, of: opts.data.length });
          try { z.finishSession(); } catch (e) { error(fail(e).message); return; }
          pump(z);
        } else if (ev === SenderEvent.SessionComplete) {
          finish({ ok: true, sent: opts.data.length });
          return;
        }
      } else {
        if (ev === ReceiverEvent.FileStart) {
          if (fileSeen) { can(); error('second file refused'); return; }
          fileSeen = true;
          rxSize = z.getFileSize(); rxName = z.getFileName();
          if (!Number.isSafeInteger(rxSize) || rxSize < 0 || rxSize > MAX_FILE) {
            can(); error(`bad or oversized declared size: ${rxSize}`); return;
          }
          rxData = Buffer.alloc(rxSize);
          emit({ of: rxSize });
        } else if (ev === ReceiverEvent.FileComplete) {
          if (rxData === null || rxBytes !== rxSize) {
            can(); error(`length mismatch: ${rxBytes} != ${rxSize}`); return;
          }
          fileComplete = true;
        } else if (ev === ReceiverEvent.SessionComplete) {
          // Requires a completed file; library already queued final ZFIN —
          // send it, then wait briefly for the peer's trailing 'OO'.
          if (!fileComplete) { error('session ended with no complete file'); return; }
          pump(z);
          ooWait = true; ooTicks = 0;
          return;
        }
        progressMade = true; idleTicks = 0;
      }
    }
  }

  function finishRx() {
    ooWait = false;
    finish({ ok: true, data: rxData, name: rxName, size: rxBytes });
  }

  // 'OO' can arrive coalesced with bytes still queued behind our ZFIN.
  function consumeOO(buf) {
    if (waitingO && buf[0] === 0x4f) { finishRx(); return; }
    if (buf.includes('OO', 0, 'latin1')) { finishRx(); return; }
    waitingO = buf.length > 0 && buf[buf.length - 1] === 0x4f;
  }

  function pumpFile() {
    for (;;) {
      let req;
      try { req = z.pollFile(); } catch (e) { error(fail(e).message); return false; }
      if (!req) return true;
      const { offset, len } = req;
      const data = opts.data;
      // Only valid nonempty slices inside the snapshot — never fabricated.
      if (!Number.isInteger(offset) || !Number.isInteger(len)
        || len <= 0 || offset < 0 || offset + len > data.length) {
        error(`bad file request ${offset}+${len}`); return false;
      }
      try { z.feedFile(data.subarray(offset, offset + len)); }
      catch (e) { error(fail(e).message); return false; }
      if (!pump(z)) return false;
      progressMade = true;
    }
  }

  function rxDrain() {
    try {
      for (;;) {
        const f = z.drainFile();
        if (!f.length) break;
        progressMade = true; idleTicks = 0;
        if (rxData === null || rxBytes + f.length > rxSize) {
          can(); error('received more than declared/maximum size'); return false;
        }
        rxData.set(f, rxBytes);
        rxBytes += f.length;
        emit({ received: rxBytes, of: rxSize });
      }
    } catch (e) { error(fail(e).message); return false; }
    return true;
  }

  return {
    feed(chunk) {
      if (finished) return;
      if (ooWait) { consumeOO(chunk); return; }
      // A burst of >=5 consecutive CAN bytes aborts (peer ZCAN convention);
      // lone CANs inside ZMODEM preambles are noise.
      for (const b of chunk) {
        if (b === CAN) { canCount += 1; if (canCount >= 5) { error('canceled by peer'); return; } }
        else canCount = 0;
      }
      if (dir === 'send' && !pumpFile()) return;
      // feedIncoming returns the consumed PREFIX length and may stop early
      // on a pending action: service drains/file/events, then resume where
      // it stopped. Zero consumption means it scanned into its partial
      // reader — do NOT replay those bytes.
      for (let off = 0; !finished && off < chunk.length;) {
        let n;
        try { n = z.feedIncoming(chunk.subarray(off)); }
        catch (e) { error(fail(e).message); return; }
        if (n > 0) { off += n; }
        // Events first on receive: FileStart metadata must be validated
        // before any queued ZRPOS/answer is released to the wire.
        pumpEvents();
        if (finished) return;
        if (!pump(z)) return;
        if (dir === 'send' && !pumpFile()) return;
        if (dir === 'receive') {
          if (!rxDrain()) return;
          if (!pump(z)) return; // release any ZACK queued by the drain
        }
        if (ooWait) { consumeOO(chunk.subarray(off)); return; }
        if (n === 0) break;
      }
    },
    retry() {
      if (finished) return false;
      if (performance.now() > deadline) { can(); error('transfer timed out'); return false; }
      if (ooWait) {
        // Bounded wait for the peer's 'OO': the file itself is fully
        // validated, so absence completes with an explicit warning, not a
        // claim that the session handshake was confirmed.
        ooTicks += 1;
        if (ooTicks >= 4) {
          ooWait = false;
          finish({ ok: true, data: rxData, name: rxName, size: rxBytes,
            warning: 'Peer did not confirm the final ZMODEM marker' });
        }
        return true;
      }
      idleTicks += 1;
      if (idleTicks > MAX_RETRIES) { can(); error('no peer response'); return false; }
      if (!progressMade) {
        // Peer may have purged our initial handshake during startup noise —
        // retransmit the cached ZRQINIT/ZRINIT burst until real traffic.
        if (initialBurst.length) return send(initialBurst);
        return true;
      }
      return pump(z);
    },
    cancel() {
      if (finished) return;
      can();
      finish({ ok: false, error: 'canceled' });
    },
  };
}

module.exports = {
  createZModem,
  createXYModem,
  crc16,
  sum8,
  MAX_FILE,
  RETRY_MS,
  LIFETIME_MS,
  MAX_RETRIES,
  NAME_RE,
  MODEM_PROTOCOLS: ['xmodem', 'ymodem', 'zmodem'],
};
