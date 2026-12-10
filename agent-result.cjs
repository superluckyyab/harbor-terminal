'use strict';

const MAX_CAPTURE_BYTES = 4096;

function captureExecResult(channel, signal) {
  return new Promise((resolve) => {
    let settled = false;
    let exitCode = null;
    let exitSignal = null;
    let captured = 0;
    let truncated = false;
    const stdout = [];
    const stderr = [];
    const disposeStreams = () => {
      signal?.removeEventListener('abort', abort);
      channel.removeListener('data', onStdout);
      channel.removeListener('exit', onExit);
      channel.stderr?.removeListener('data', onStderr);
    };
    const dispose = () => {
      disposeStreams();
      channel.removeListener('close', onClose);
      channel.removeListener('error', onError);
    };
    const decode = (chunks) => new TextDecoder('utf-8').decode(Buffer.concat(chunks));
    const discardAndClose = () => {
      try { channel.destroy(); } catch { /* closed */ }
      try { channel.resume?.(); } catch { /* closed */ }
      try { channel.stderr?.resume?.(); } catch { /* closed */ }
    };
    const finishUnknown = () => {
      if (settled) return false;
      settled = true;
      disposeStreams();
      stdout.length = 0;
      stderr.length = 0;
      exitCode = null;
      exitSignal = null;
      captured = 0;
      truncated = false;
      resolve(null);
      return true;
    };
    const onClose = () => {
      if (!settled) {
        settled = true;
        const result = {
          stdout: decode(stdout),
          stderr: decode(stderr),
          exitCode: Number.isSafeInteger(exitCode) ? exitCode : null,
          signal: typeof exitSignal === 'string' && /^[A-Za-z0-9]{1,16}$/.test(exitSignal)
            ? exitSignal : null,
          truncated,
        };
        dispose();
        resolve(result);
      } else {
        dispose();
      }
    };
    const append = (chunks, input) => {
      const bytes = Buffer.isBuffer(input) ? input : Buffer.from(input);
      const keep = Math.max(0, Math.min(bytes.length, MAX_CAPTURE_BYTES - captured));
      if (keep) chunks.push(bytes.subarray(0, keep));
      captured += keep;
      if (keep < bytes.length) truncated = true;
    };
    const onStdout = (data) => append(stdout, data);
    const onStderr = (data) => append(stderr, data);
    const onExit = (code, sig) => {
      exitCode = Number.isSafeInteger(code) ? code : null;
      exitSignal = typeof sig === 'string' ? sig : null;
    };
    const abort = () => {
      if (finishUnknown()) discardAndClose();
    };
    const onError = () => {
      if (finishUnknown()) discardAndClose();
    };
    channel.on('data', onStdout);
    channel.stderr?.on('data', onStderr);
    channel.on('exit', onExit);
    channel.on('close', onClose);
    channel.on('error', onError);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    else {
      try { channel.end(); } catch { abort(); }
    }
  });
}

module.exports = { captureExecResult, MAX_CAPTURE_BYTES };
