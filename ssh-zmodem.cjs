'use strict';

// ZMODEM auto-detection for SSH terminal streams (rz/sz on the remote).
// createZStartScanner picks a ZRQINIT/ZRINIT hex header out of raw PTY
// output; createSshZmodem arbitrates a bounded offer→consent→wire
// lifecycle around createZModem. Nothing is written to the wire and no
// file paths exist until the user consents — untrusted output alone can
// never trigger an upload or a dialog.

const { crc16, createZModem, RETRY_MS, LIFETIME_MS, Z_CANCEL } = require('./modem.cjs');

const START = Buffer.from([0x2a, 0x2a, 0x18, 0x42]); // "**\x18B" ZHEX
const HEADER_LEN = 20; // 4 start + 14 hex + CR + LF|0x8a

const isHex = (b) => (b >= 0x30 && b <= 0x39) || (b >= 0x61 && b <= 0x66)
  || (b >= 0x41 && b <= 0x46);

// Full strict validation of a complete 20-byte candidate. Returns
// 'receive' (type 00 = ZRQINIT) / 'send' (type 01 = ZRINIT) or null.
function parseStart(buf, off = 0) {
  if (buf.length - off < HEADER_LEN) return null;
  if (buf[off] !== 0x2a || buf[off + 1] !== 0x2a
    || buf[off + 2] !== 0x18 || buf[off + 3] !== 0x42) return null;
  for (let i = 4; i < 18; i += 1) if (!isHex(buf[off + i])) return null;
  if (buf[off + 18] !== 0x0d) return null;
  const e = buf[off + 19];
  if (e !== 0x0a && e !== 0x8a) return null;
  const parsed = Buffer.from(buf.toString('latin1', off + 4, off + 18), 'hex');
  if (parsed.length !== 7 || (parsed[0] !== 0 && parsed[0] !== 1)) return null;
  if (crc16(parsed, 0, 5) !== parsed.readUInt16BE(5)) return null;
  return parsed[0] === 0 ? 'receive' : 'send';
}

// Is `tail` a still-possible PREFIX of a valid header? (header may be split)
function isHeaderPrefix(tail) {
  for (let i = 0; i < tail.length && i < HEADER_LEN; i += 1) {
    const b = tail[i];
    if (i < 4) { if (b !== START[i]) return false; continue; }
    if (i < 18) {
      if (!isHex(b)) return false;
      if (i === 4 && b !== 0x30) return false;       // first hex '0'
      if (i === 5 && b !== 0x30 && b !== 0x31) return false; // type 00/01 only
      continue;
    }
    if (i === 18) { if (b !== 0x0d) return false; continue; }
    if (b !== 0x0a && b !== 0x8a) return false;      // last byte
  }
  return true;
}

// Scanner: emits ordinary bytes via onText, complete headers via
// onStart(direction, header20, rest). Retains only the longest suffix that
// could still be an incomplete header (<=19 bytes); a 100ms unref'd timer
// releases that ambiguity as text so a stray '*' never stalls output.
function createZStartScanner({ onText, onStart, tailMs = 100 }) {
  let pending = null; // possible header prefix (detached copy, <=19)
  let timer = null;
  const emit = (b) => { if (b && b.length) onText(b); };
  const arm = () => {
    if (timer) return;
    timer = setTimeout(() => { timer = null; flush(); }, tailMs);
    if (timer.unref) timer.unref();
  };
  function flush() {
    if (timer) { clearTimeout(timer); timer = null; }
    if (pending) { const p = pending; pending = null; emit(p); }
  }
  return {
    feed(b) {
      // A retained fragment is re-armed here: the timer measures an idle
      // gap, not wall time, so busy streams never flush a live header.
      if (timer) { clearTimeout(timer); timer = null; }
      let input = pending ? Buffer.concat([pending, b]) : b;
      pending = null;
      let i = 0;
      while (i < input.length) {
        const s = input.indexOf(START, i);
        if (s < 0) {
          // Keep the longest trailing candidate (a partial START prefix at
          // the very end may still grow into a header).
          let keep = 0;
          const maxK = Math.min(3, input.length - i);
          for (let k = maxK; k >= 1; k -= 1) {
            if (isHeaderPrefix(input.subarray(input.length - k))) { keep = k; break; }
          }
          emit(input.subarray(i, input.length - keep));
          if (keep) { pending = Buffer.from(input.subarray(input.length - keep)); arm(); }
          return;
        }
        const avail = input.length - s;
        if (avail < HEADER_LEN) {
          const tail = input.subarray(s);
          if (isHeaderPrefix(tail)) {
            emit(input.subarray(i, s));
            pending = Buffer.from(tail); // detach from large backing
            arm();
            return;
          }
          emit(input.subarray(i, s + 1)); // not a header: emit the '*'
          i = s + 1;
          continue;
        }
        const dir = parseStart(input, s);
        if (dir === null) {
          emit(input.subarray(i, s + 1)); // invalid candidate: emit first '*'
          i = s + 1;
          continue;
        }
        emit(input.subarray(i, s));
        onStart(dir, Buffer.from(input.subarray(s, s + HEADER_LEN)),
          input.subarray(s + HEADER_LEN));
        return;
      }
    },
    flush,
    dispose() {
      if (timer) { clearTimeout(timer); timer = null; }
      pending = null;
    },
  };
}

// Arbiter: scan idle output for ZRQINIT (peer wants to send → we receive)
// or ZRINIT (peer wants to receive → we send). While an offer is pending
// consent, wire bytes are consumed in constant space (CAN-burst detection
// only); after consent the codec owns the stream.
function createSshZmodem({ write, onText, onOffer, onProgress, onDone, offerMs = 45000 }) {
  let wire = null, trailer = 0, quietUntil = 0, ignoreOfferUntil = 0, disposed = false;

  const scan = createZStartScanner({
    onText,
    onStart(direction, header, _rest) {
      if (performance.now() < ignoreOfferUntil || !onOffer(direction)) {
        // No live offer: only the optional lrzsz XON belongs to the
        // protocol; the same-chunk tail is ordinary terminal output.
        const rest = _rest[0] === 0x11 ? _rest.subarray(1) : _rest;
        if (rest.length) onText(rest);
        return;
      }
      const st = { direction, header: Buffer.from(header), codec: null,
        lastInput: 0, timer: null, cans: 0, arming: false, held: [],
        heldBytes: 0 };
      wire = st;
      st.timer = setTimeout(() => {
        if (wire === st) cancel('ZMODEM offer expired');
      }, offerMs);
      st.timer.unref();
      if (_rest.length) feed(_rest); // catch CAN, discard wire tail
    },
  });

  function stop(st, result) {
    if (wire !== st) return;
    wire = null;
    clearTimeout(st.timer); clearInterval(st.timer);
    if (!result.ok) {
      quietUntil = performance.now() + 250;
      ignoreOfferUntil = quietUntil + 1500;
    }
    onDone(result);
  }

  function begin(direction, files) {
    const st = wire;
    if (!st || st.direction !== direction || st.codec) return false;
    clearTimeout(st.timer);
    const start = performance.now();
    st.lastInput = start;
    st.arming = true; // the codec's own handshake may pull peer bytes
    try {
      st.codec = createZModem({ batch: true, direction, files, initiator: false,
        write, onProgress,
        onDone: (r) => {
          st.result = st.cancelReason ? { ok: false, error: st.cancelReason } : r;
          stop(st, st.result);
        },
        onTail: (chunk, hex) => { trailer = hex ? 1 : 0; feed(chunk); },
      });
    } catch (err) {
      cancel('ZMODEM protocol error');
      return false;
    }
    if (wire !== st) return false;
    // Sender answers the already received ZRINIT. Receiver ctor sends one
    // ZRINIT; don't replay the peer ZRQINIT (would send a duplicate init).
    if (direction === 'send') {
      try { st.codec.feed(st.header); }
      catch { cancel('ZMODEM protocol error'); return false; }
    }
    // The whole transfer may legitimately finish inside the first feed —
    // a clean completion still counts as a started send.
    if (wire !== st) return st.result?.ok === true;
    st.arming = false;
    for (const c of st.held) {
      try { st.codec.feed(c); } catch { cancel('ZMODEM protocol error'); }
      if (wire !== st) return st.result?.ok === true;
    }
    st.held.length = 0;
    if (wire !== st) return st.result?.ok === true;
    st.timer = setInterval(() => {
      if (wire !== st) return;
      const now = performance.now();
      if (now - start >= LIFETIME_MS) cancel('ZMODEM transfer timed out');
      else if (now - st.lastInput >= RETRY_MS) {
        try { st.codec.retry(); } catch { cancel('ZMODEM protocol error'); }
      }
    }, RETRY_MS);
    st.timer.unref();
    return true;
  }

  function feed(chunk) {
    if (disposed || chunk.length === 0) return;
    // Idle trailer strip: a sender's final CR+LF|0x8a can be split across
    // chunks; trailer is 2-state (saw CR → expect LF|0x8a).
    if (trailer === 1) {
      trailer = chunk[0] === 0x0d ? 2 : 0;
      if (trailer === 2) chunk = chunk.subarray(1);
      if (chunk.length === 0) return;
    }
    if (trailer === 2) {
      if (chunk[0] === 0x0a || chunk[0] === 0x8a) chunk = chunk.subarray(1);
      trailer = 0;
      if (chunk.length === 0) return;
    }
    if (wire) {
      if (wire.codec) {
        wire.lastInput = performance.now();
        try { wire.codec.feed(chunk); } catch { cancel('ZMODEM protocol error'); }
        return;
      }
      if (wire.arming) {
        wire.heldBytes += chunk.length;
        if (wire.heldBytes > 64 * 1024) {
          cancel('ZMODEM handshake exceeded receive limit');
          return;
        }
        wire.held.push(Buffer.from(chunk)); // mid-ctor: codec coming
        return;
      }
      // Offered, awaiting consent: consume in constant space; >=5
      // consecutive CAN bytes is a remote cancel — do not echo it.
      for (const b of chunk) {
        if (b === 0x18) {
          wire.cans += 1;
          if (wire.cans >= 5) { stop(wire, { ok: false, error: 'canceled by peer' }); return; }
        } else wire.cans = 0;
      }
      return;
    }
    // Post-cancel quiet window: discard raw bytes for 250ms (an ordinary
    // shell prompt may need an Enter; a delayed init must not re-offer).
    if (performance.now() < quietUntil) return;
    scan.feed(chunk);
  }

  function cancel(reason) {
    if (disposed) return;
    const st = wire;
    if (!st) return;
    if (st.codec) {
      st.cancelReason = reason || 'canceled';
      st.codec.cancel(); // emits the CAN burst once, then stops via onDone
    } else {
      try { write(Z_CANCEL); } catch { /* gone */ }
      stop(st, { ok: false, error: reason || 'canceled' });
    }
  }

  return {
    feed,
    flush() { scan.flush(); },
    send(files) { return begin('send', files); },
    receive() { return begin('receive'); },
    cancel,
    // Test/debug introspection, no behavior change.
    get offering() { return wire && !wire.codec ? wire.direction : null; },
    get active() { return Boolean(wire); },
    dispose() {
      disposed = true;
      const st = wire;
      wire = null;
      if (st) { clearTimeout(st.timer); clearInterval(st.timer); }
      scan.dispose();
    },
  };
}

module.exports = { createZStartScanner, createSshZmodem };
