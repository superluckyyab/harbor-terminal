'use strict';

// Serial result execution for an explicitly authorized serial pane.
// A serial port is an exclusive single UART stream with no second channel or
// OS process exit status. This runner writes the exact single line over the
// authorized entry's transport and captures decoded output arriving on a
// temporary, scoped stream tap until the device goes idle, the byte cap is
// reached, the bounded collection window expires, or the run is aborted.

const { MAX_CAPTURE_BYTES } = require('./result.cjs');

const DEFAULT_IDLE_MS = 800;
const DEFAULT_NO_OUTPUT_MS = 2000;
const DEFAULT_MAX_COLLECT_MS = 8000;

function runSerialResult(entry, command, signal, {
  writeLine,
  subscribe,
  idleMs = DEFAULT_IDLE_MS,
  noOutputMs = DEFAULT_NO_OUTPUT_MS,
  maxCollectMs = DEFAULT_MAX_COLLECT_MS,
  maxBytes = MAX_CAPTURE_BYTES,
  unrefTimers = true,
} = {}) {
  if (!entry || entry.kind !== 'serial' || entry.agentControl !== 'serial' || entry.modem) {
    return Promise.resolve(null);
  }
  if (typeof command !== 'string' || !command.length || signal?.aborted) {
    return Promise.resolve(null);
  }
  if (typeof writeLine !== 'function' || typeof subscribe !== 'function') {
    return Promise.resolve(null);
  }

  return new Promise((resolve) => {
    let settled = false;
    let sawOutput = false;
    let captured = 0;
    let truncated = false;
    let idleTimer = null;
    let noOutputTimer = null;
    let maxTimer = null;
    let unsubscribe = null;
    const chunks = [];

    const cleanup = () => {
      clearTimeout(idleTimer);
      clearTimeout(noOutputTimer);
      clearTimeout(maxTimer);
      idleTimer = null;
      noOutputTimer = null;
      maxTimer = null;
      signal?.removeEventListener('abort', abort);
      if (typeof unsubscribe === 'function') {
        const fn = unsubscribe;
        unsubscribe = null;
        try { fn(); } catch { /* already unsubscribed */ }
      }
    };

    const finish = (result) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const complete = (forceTruncated = false) => {
      const stdout = chunks.length
        ? new TextDecoder('utf-8').decode(Buffer.concat(chunks))
        : '';
      finish({
        stdout,
        stderr: '',
        exitCode: null,
        signal: null,
        truncated: truncated || forceTruncated,
      });
    };

    const abort = () => {
      chunks.length = 0;
      finish(null);
    };

    const onChunk = (text) => {
      if (settled) return;
      if (entry.modem) { abort(); return; }
      if (typeof text !== 'string' || !text.length) return;
      sawOutput = true;
      clearTimeout(noOutputTimer);
      noOutputTimer = null;
      const bytes = Buffer.from(text, 'utf8');
      const keep = Math.max(0, Math.min(bytes.length, maxBytes - captured));
      if (keep) {
        chunks.push(bytes.subarray(0, keep));
        captured += keep;
      }
      if (keep < bytes.length) truncated = true;
      if (captured >= maxBytes) {
        complete(false);
        return;
      }
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => complete(false), idleMs);
      if (unrefTimers) idleTimer.unref?.();
    };

    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) {
      abort();
      return;
    }

    try {
      unsubscribe = subscribe(entry, onChunk);
    } catch {
      abort();
      return;
    }
    if (typeof unsubscribe !== 'function') {
      abort();
      return;
    }

    let wrote = false;
    try {
      wrote = writeLine(entry, `${command}\r`) === true;
    } catch {
      wrote = false;
    }
    if (!wrote) {
      abort();
      return;
    }
    if (settled) return;

    if (!sawOutput) {
      noOutputTimer = setTimeout(() => complete(false), noOutputMs);
      if (unrefTimers) noOutputTimer.unref?.();
    }
    maxTimer = setTimeout(() => complete(sawOutput), maxCollectMs);
    if (unrefTimers) maxTimer.unref?.();
  });
}

module.exports = {
  runSerialResult,
  DEFAULT_IDLE_MS,
  DEFAULT_NO_OUTPUT_MS,
  DEFAULT_MAX_COLLECT_MS,
};
