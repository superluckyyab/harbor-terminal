'use strict';

// Serial transport via serialport's SerialPort class (injectable for tests).
// Constructed with autoOpen:false so listeners are attached before open is
// deferred to a microtask; a kill before that microtask never opens; a
// late-successful open after finish is closed again. A synchronous
// constructor failure propagates (IPC rejection).

const { makeDecoder, encodeText } = require('../../terminal/codec.cjs');
const { makeAdapter, sanitizeError } = require('../contract.cjs');
const { serialLineOptions } = require('./at.cjs');

function createSerialTransport(descriptor, openFactory) {
  const adapter = makeAdapter();
  const encoding = descriptor.encoding || 'utf8';
  let decoder = makeDecoder(encoding);
  let finished = false;

  const makePort = openFactory || ((opts) => {
    const { SerialPort } = require('serialport');
    return new SerialPort(opts);
  });

  // May throw synchronously -> IPC rejection before any session exists.
  let binaryReceiver = null;
  const port = makePort(serialLineOptions(descriptor));

  const finish = (exitCode, signal, prefix) => {
    if (finished) return;
    finished = true;
    // Flush the codec at every termination path (error/kill included —
    // `finished` already guards the close handler from a second flush).
    const tail = decoder.end();
    if (tail) adapter.emitData(tail);
    if (prefix) adapter.emitData(prefix);
    try {
      if (port.isOpen) port.close(() => {});
    } catch { /* gone */ }
    adapter.emitExit(exitCode, signal);
  };

  port.on('data', (chunk) => {
    if (finished) return;
    if (binaryReceiver) {
      try { binaryReceiver(chunk); } catch { /* modem handler error */ }
      return;
    }
    const text = decoder.write(chunk);
    if (text) adapter.emitData(text);
  });
  // Non-throwing error listener: reports once before finish, swallows after.
  port.on('error', (err) => {
    if (finished) return;
    finish(1, null, `\r\n\x1b[31m[serial error: ${sanitizeError(err)}]\x1b[0m\r\n`);
  });
  port.on('close', () => {
    finish(0, null, '\r\n\x1b[90m[serial port closed]\x1b[0m\r\n');
  });

  // A not-yet-open (or closed) port cannot receive — honest false.
  adapter.write = (text) => {
    if (finished || !port.isOpen) return false;
    try { port.write(encodeText(text, encoding)); return true; }
    catch { return false; }
  };
  adapter.resize = () => { /* no NAWS equivalent on serial */ };
  adapter.kill = () => {
    finish(0, 'SIGTERM');
  };

  adapter.setBinaryReceiver = (cb) => {
    // Fresh decoder on enter AND exit: a fragmented char is flushed first,
    // and binary wire bytes can never corrupt later text.
    const tail = decoder.end();
    if (tail) adapter.emitData(tail);
    decoder = makeDecoder(encoding);
    binaryReceiver = typeof cb === 'function' ? cb : null;
  };
  // An unopened port cannot receive bytes — honest false, same rule as
  // text writes. Same 256 KiB queued bound applies where observable.
  adapter.writeRaw = (buf) => {
    if (finished || !port.isOpen) return false;
    if ((port.writableLength || 0) + buf.length > 256 * 1024) return false;
    try { port.write(buf); return true; }
    catch { return false; }
  };

  queueMicrotask(() => {
    if (finished) return; // killed before open even began
    try {
      port.open((err) => {
        if (err) {
          finish(1, null, `\r\n\x1b[31m[serial open failed: ${sanitizeError(err)}]\x1b[0m\r\n`);
          return;
        }
        if (finished) {
          // kill/close raced the open: don't leave the handle open.
          try { port.close(() => {}); } catch { /* gone */ }
        }
      });
    } catch (err) {
      finish(1, null, `\r\n\x1b[31m[serial open failed: ${sanitizeError(err)}]\x1b[0m\r\n`);
    }
  });

  return adapter;
}

module.exports = { createSerialTransport };
