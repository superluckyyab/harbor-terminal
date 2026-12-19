'use strict';

// Bounded session output logger. One file per session, created exclusively
// ('wx' — never overwrites an existing path), written serially through a
// single in-flight fs.write so terminal output can never reorder.
//
// Semantics:
// - write() returns false when the log must stop: accepted bytes exceed
//   MAX_LOG_BYTES, or more than MAX_PENDING_BYTES is queued waiting on the
//   kernel (backpressure — we stop logging rather than stall the terminal).
// - close() is graceful: it marks the log closing so new writes are
//   refused, drains every already-accepted byte (including partial
//   writes), then closes the fd exactly once after the last in-flight
//   callback has returned. It never closes an fd with async I/O
//   outstanding. `settled` resolves when the fd is closed — app shutdown
//   can await it without stalling the terminal.
// - A write that returns an error, zero, or an invalid byte count fails
//   the log: onError fires exactly once, remaining queue is dropped, the
//   fd closes after that callback returns.

const fs = require('node:fs');

const MAX_LOG_BYTES = 16 * 1024 * 1024;
const MAX_PENDING_BYTES = 256 * 1024;

function createSessionLog(filePath, deps = {}, pendingLimit = MAX_PENDING_BYTES) {
  const openSync = deps.openSync || fs.openSync;
  const writeAsync = deps.write || fs.write;
  const closeSync = deps.closeSync || fs.closeSync;
  const onError = typeof deps.onError === 'function' ? deps.onError : () => {};

  // Exclusive create — throws EEXIST before anything is written.
  const fd = openSync(filePath, 'wx', 0o600);
  let closing = false;
  let closed = false;      // fd is closed — settled resolved
  let accepted = 0;        // bytes accepted for writing (cap accounting)
  let written = 0;         // bytes actually completed
  let pending = 0;         // bytes queued + in flight
  let busy = false;        // one fs.write in flight
  let failed = false;
  let lastError = null;
  let errorNotified = false;
  const queue = [];        // {buf, off} — accepted, not yet fully written
  let resolveSettled;
  const settled = new Promise((resolve) => { resolveSettled = resolve; });

  function finish() {
    if (closed) return;
    closed = true;
    try { closeSync(fd); } catch { /* best effort */ }
    resolveSettled();
  }

  function fail(err) {
    if (failed) { finish(); return; }
    failed = true;
    lastError = err;
    queue.length = 0;
    pending = 0;
    if (!errorNotified) {
      errorNotified = true;
      try { onError(err); } catch { /* listener must not break shutdown */ }
    }
    finish();
  }

  function pump() {
    if (busy || failed || closed) return;
    const cur = queue[0];
    if (!cur) {
      if (closing) finish();
      return;
    }
    busy = true;
    const len = cur.buf.length - cur.off;
    try {
      writeAsync(fd, cur.buf, cur.off, len, null, (err, n) => {
        busy = false;
        if (err || typeof n !== 'number' || n <= 0 || n > len) {
          // Zero/invalid counts and errors all fail the log — but only
          // after this callback has returned, so the fd is never closed
          // underneath an in-flight call.
          fail(err || new Error(`log write returned invalid count ${n}`));
          return;
        }
        cur.off += n;
        pending -= n;
        written += n;
        if (cur.off === cur.buf.length) queue.shift(); // fully drained
        pump();
      });
    } catch (err) {
      busy = false;
      fail(err);
    }
  }

  return {
    path: filePath,
    // Actual completed bytes — not merely accepted ones.
    get bytesWritten() { return written; },
    get acceptedBytes() { return accepted; },
    get closed() { return closed || closing; },
    get lastError() { return lastError; },
    settled,
    // Returns false when this write should be the last one accepted
    // (cap reached or backpressure exceeded). The caller should then stop
    // logging; the terminal itself is unaffected.
    write(data) {
      if (closing || closed || failed) return false;
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
      if (buf.length === 0) return true;
      if (accepted + buf.length > MAX_LOG_BYTES || pending + buf.length > pendingLimit) {
        return false;
      }
      accepted += buf.length;
      pending += buf.length;
      queue.push({ buf, off: 0 });
      pump();
      return true;
    },
    // Graceful: refuse new writes, drain the accepted queue, then close
    // the fd once no fs.write callback is outstanding.
    close() {
      closing = true;
      pump();
    },
  };
}

// Terminal callbacks deliver decoded text in arbitrary chunks. Stamp only
// the first text on a line, before the byte limits are applied.
function createTimestampedLog(filePath, deps = {}) {
  // Worst sustained expansion: "x\n" becomes "HH:mm:ss x\n".
  // Reserve space for prefixes while keeping the file cap in actual bytes.
  const log = createSessionLog(filePath, deps, 6 * MAX_PENDING_BYTES);
  const write = log.write;
  const now = deps.now || (() => new Date());
  let lineStart = true;
  let previousDate = '';

  log.write = (text) => {
    if (!text) return write(text);
    if (!lineStart && !text.includes('\n')) return write(text);
    const date = now();
    const day = date.toDateString();
    const time = date.toTimeString().slice(0, 8) + ' ';
    // A bare CR redraws the current line. Only LF starts a new one.
    const output = text.replace(/[^\r\n]+|\n/g, (content) => {
      if (content === '\n') {
        lineStart = true;
        return content;
      }
      if (!lineStart) return content;
      lineStart = false;
      if (day === previousDate) return time + content;
      previousDate = day;
      const month = String(date.getMonth() + 1).padStart(2, '0');
      return month + '-' + String(date.getDate()).padStart(2, '0') + ' ' + time + content;
    });
    return write(output);
  };
  return log;
}

module.exports = { createSessionLog, createTimestampedLog, MAX_LOG_BYTES, MAX_PENDING_BYTES };

// App-owned auto-log file name: UTC-safe timestamp + random suffix; the
// directory is always chosen and canonicalized by the main process — this
// helper only formats a leaf name, so it can never introduce a path.
function autoLogFileName(now = new Date(), rand = Math.random().toString(36).slice(2, 10)) {
  const stamp = now.toISOString().replace(/[:.]/g, '-').replace('T', '_').replace('Z', 'Z');
  return `harbor-${stamp}-${rand}.log`;
}

module.exports.autoLogFileName = autoLogFileName;
