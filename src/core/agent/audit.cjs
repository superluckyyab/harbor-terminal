'use strict';

// Agent review audit: a local append-only JSONL ledger in the app's
// userData directory. Every intended approve is logged BEFORE the terminal
// write (fail closed when the append/flush fails) and followed by an
// outcome line linked by request id. The log is never rewritten, truncated,
// or silently evicted — when it reaches its cap, new dispatches fail
// closed instead of destroying history.

const fs = require('node:fs');
const fsp = require('node:fs/promises');

const AUDIT_MAX_BYTES = 4 * 1024 * 1024;
const OUTCOME_RESERVE = 2048; // room kept for the outcome line of a dispatch
const READ_TAIL_BYTES = 256 * 1024;
const HISTORY_MAX = 60;

// Internal status vocabulary — the UI renders human-friendly text.
const KNOWN_OUTCOMES = new Set(['sent', 'not-sent', 'delivery-unknown']);

// Open for append; where the platform supports it a final-component
// symlink is not followed. Regular file only, owner-private mode.
function openAuditAppend(filePath) {
  const flags = fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_APPEND
    | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
  const fd = fs.openSync(filePath, flags, 0o600);
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error('audit path is not a regular file');
    return fd;
  } catch (err) {
    try { fs.closeSync(fd); } catch { /* noop */ }
    throw err;
  }
}

// Write every byte; a short write is an error, never a silent truncation.
function writeAll(fd, buf) {
  let off = 0;
  while (off < buf.length) off += fs.writeSync(fd, buf, off);
}

// Append one record line and flush it. Synchronous on purpose: the caller
// sequences audit → wire → outcome with no interleaving awaits. The cap
// check happens on the same opened FD (fstat) — `reserve` holds room for
// the matching outcome line on dispatches; the outcome itself passes
// reserve:false so it is never blocked by the cap it was counted in. A
// torn tail (last byte not LF) gets a separator, never a truncation.
function appendAudit(filePath, record, { reserve = true } = {}) {
  const line = Buffer.from(`${JSON.stringify(record)}\n`, 'utf8');
  const fd = openAuditAppend(filePath);
  try {
    const size = fs.fstatSync(fd).size;
    if (size + line.length + (reserve ? OUTCOME_RESERVE : 0) > AUDIT_MAX_BYTES) {
      throw new Error('audit log is full');
    }
    if (size > 0) {
      const last = Buffer.alloc(1);
      fs.readSync(fd, last, 0, 1, size - 1);
      if (last[0] !== 0x0a) writeAll(fd, Buffer.from('\n')); // torn tail separator
    }
    writeAll(fd, line);
    fs.fsyncSync(fd);
    return line.length;
  } finally {
    fs.closeSync(fd);
  }
}

// Bounded tail read on an opened FD: dispatch rows merged with their
// outcome lines by request id. Invalid/torn lines are skipped; a dispatch
// with no outcome is reported as 'delivery-unknown' (truthful: the wire
// result was never recorded — the UI renders it "Delivery unconfirmed").
async function readAudit(filePath, max = HISTORY_MAX) {
  let text;
  let fh;
  try {
    fh = await fsp.open(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  try {
    const st = await fh.stat();
    if (!st.isFile()) return [];
    const start = Math.max(0, st.size - READ_TAIL_BYTES);
    const len = st.size - start;
    const { bytesRead, buffer } = await fh.read(Buffer.alloc(len), 0, len, start);
    text = buffer.subarray(0, bytesRead).toString('utf8');
    if (start > 0) text = text.slice(text.indexOf('\n') + 1 || 0); // drop torn head line
  } finally {
    await fh.close();
  }
  const byId = new Map(); // id -> merged history row (insertion order kept)
  for (const raw of text.split('\n')) {
    if (!raw) continue;
    let rec;
    try { rec = JSON.parse(raw); } catch { continue; } // torn/foreign line
    if (!rec || rec.v !== 1 || typeof rec.id !== 'string') continue;
    if (rec.type === 'dispatch' && typeof rec.command === 'string'
      && rec.session && typeof rec.session.id === 'string' && typeof rec.at === 'string') {
      byId.set(rec.id, {
        id: rec.id, at: rec.at, command: rec.command,
        session: {
          id: rec.session.id,
          title: typeof rec.session.title === 'string' ? rec.session.title : '',
          kind: typeof rec.session.kind === 'string' ? rec.session.kind : '',
          endpoint: typeof rec.session.endpoint === 'string' ? rec.session.endpoint : '',
        },
        status: 'delivery-unknown',
      });
    } else if (rec.type === 'outcome' && KNOWN_OUTCOMES.has(rec.status)) {
      const row = byId.get(rec.id);
      if (row) row.status = rec.status;
    }
  }
  return [...byId.values()].slice(-max);
}

module.exports = { appendAudit, readAudit, AUDIT_MAX_BYTES, OUTCOME_RESERVE, HISTORY_MAX };
