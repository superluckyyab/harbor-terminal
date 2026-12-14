'use strict';

// Dedicated SSH exec-channel ZMODEM sender for built-in SSH file drops. Main
// opens the fixed command `rz` on a separate channel of the already-
// authenticated connection. The interactive terminal wire is never touched.

const { RETRY_MS } = require('../modem/protocol.cjs');

const AUTO_LIFETIME_MS = 24 * 60 * 60 * 1000;
const MAX_WRITE_QUEUE = 20 * 1024 * 1024;
const STDERR_CAP = 4096;

// Open the fixed receive command on a terminal-like exec channel first. Some
// embedded lrzsz/SSH-shell combinations only initialize ZMODEM correctly when
// stdin is a PTY; servers that reject PTY allocation still get the original
// plain exec-channel behavior. The command itself remains fixed and carries
// no renderer-controlled text.
async function openZmodemRzChannel(transport, signal) {
  if (!transport || typeof transport.openExec !== 'function') {
    throw new Error('SSH exec channel is unavailable');
  }
  try {
    return await transport.openExec('rz', signal, { pty: true });
  } catch (err) {
    if (signal?.aborted) throw err;
    return transport.openExec('rz', signal);
  }
}

function uploadZmodemExec(channel, files, {
  policy = 'skip', signal, onProgress = () => {},
  retryMs = RETRY_MS, lifetimeMs = AUTO_LIFETIME_MS,
  createCodec,
} = {}) {
  return new Promise((resolve, reject) => {
    if (!channel || typeof channel.write !== 'function' || typeof channel.on !== 'function') {
      reject(new Error('ZMODEM exec channel is unavailable'));
      return;
    }
    if (signal?.aborted) {
      reject(new Error('Upload canceled'));
      return;
    }
    if (typeof createCodec !== 'function') {
      ({ createStreamingZmodem: createCodec } = require('./stream.cjs'));
    }

    let settled = false;
    let codec = null;
    let timer = null;
    let stderr = '';
    let lastInput = performance.now();
    const startedAt = performance.now();

    const cleanup = () => {
      if (timer) { clearInterval(timer); timer = null; }
      channel.off('data', onData);
      channel.off('error', onError);
      channel.off('close', onClose);
      if (channel.stderr) channel.stderr.off('data', onStderr);
      signal?.removeEventListener('abort', onAbort);
    };
    const finish = (err, result) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) {
        try { channel.destroy(); } catch { /* gone */ }
        reject(err);
      } else {
        // The remote receiver normally exits by itself after ZFIN/OO. Do not
        // destroy the channel here: final protocol bytes may still be in the
        // stream's user-space queue.
        resolve(result);
      }
    };
    const fail = (message) => finish(new Error(String(message).slice(0, 180)));

    const write = (buf) => {
      try {
        const queued = typeof channel.writableLength === 'number' ? channel.writableLength : 0;
        if (queued + buf.length > MAX_WRITE_QUEUE) return false;
        // ssh2/Node writable streams report false at their small high-water
        // mark; that is backpressure, not failure. The explicit 20 MiB
        // queued-byte cap above is the transport bound, matching the shell
        // channel's raw-write behavior.
        channel.write(buf);
        return true;
      } catch { return false; }
    };
    const setInputPaused = (paused) => {
      try {
        if (paused && typeof channel.pause === 'function') channel.pause();
        else if (!paused && typeof channel.resume === 'function') channel.resume();
      } catch { /* bounded input queue in the codec still applies */ }
    };

    function onData(chunk) {
      lastInput = performance.now();
      try { codec?.feed(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)); }
      catch { fail('ZMODEM protocol error'); }
    }
    function onStderr(chunk) {
      stderr = (stderr + String(chunk)).slice(-STDERR_CAP);
    }
    function onError(err) {
      fail(err?.message || 'ZMODEM exec channel failed');
    }
    function onClose() {
      if (!settled) {
        const tail = stderr.trim();
        fail(tail ? `remote rz exited: ${tail}` : 'remote rz exited before the transfer completed');
      }
    }
    function onAbort() {
      try { codec?.cancel('canceled'); } catch { fail('Upload canceled'); }
    }

    try {
      codec = createCodec({
        direction: 'send', files, policy, write, onProgress, setInputPaused,
        onDone: (result) => {
          if (result?.ok) finish(null, result);
          else fail(result?.error || 'ZMODEM transfer failed');
        },
        // A dedicated exec channel has no shell to return bytes to.
        onTail: () => {},
      });
    } catch (err) {
      fail(`ZMODEM failed to start: ${err.message}`);
      return;
    }

    channel.on('data', onData);
    channel.on('error', onError);
    channel.on('close', onClose);
    if (channel.stderr && typeof channel.stderr.on === 'function') channel.stderr.on('data', onStderr);
    signal?.addEventListener('abort', onAbort, { once: true });

    timer = setInterval(() => {
      if (settled || !codec) return;
      const now = performance.now();
      if (now - startedAt >= lifetimeMs) {
        try { codec.cancel('ZMODEM transfer timed out'); } catch { fail('ZMODEM transfer timed out'); }
        return;
      }
      if (now - lastInput >= retryMs) {
        try { codec.retry(); } catch { fail('ZMODEM protocol error'); }
      }
    }, retryMs);
    timer.unref();
  });
}

module.exports = { openZmodemRzChannel, uploadZmodemExec };
