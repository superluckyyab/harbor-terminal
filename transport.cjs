'use strict';

// PTY-compatible transport adapters for non-PTY sessions.
// Each adapter exposes: onData(cb), onExit(cb), write(str), resize(c,r), kill().
// onExit fires exactly once with { exitCode, signal }.

const net = require('node:net');
const { TelnetProtocol } = require('./telnet.cjs');
const { makeDecoder, encodeText } = require('./terminal-codec.cjs');

const CONNECT_TIMEOUT_MS = 10_000;

function sanitizeError(err) {
  const msg = err && err.message ? err.message : String(err);
  return msg.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
}

function makeAdapter() {
  const dataCbs = [];
  const exitCbs = [];
  const state = { exited: false };
  const emitExit = (exitCode, signal = null) => {
    if (state.exited) return;
    state.exited = true;
    for (const cb of exitCbs) {
      try { cb({ exitCode, signal }); } catch { /* listener error */ }
    }
  };
  const emitData = (text) => {
    if (state.exited) return;
    for (const cb of dataCbs) {
      try { cb(text); } catch { /* listener error */ }
    }
  };
  return {
    state,
    emitExit,
    emitData,
    onData(cb) { dataCbs.push(cb); },
    onExit(cb) { exitCbs.push(cb); },
  };
}

// Raw TCP or Telnet session over Node net. Telnet frames are handled by
// TelnetProtocol; raw TCP is passed through as UTF-8 terminal text.
// A synchronous net.connect failure propagates (IPC rejection), while
// asynchronous errors are rendered into the terminal and close the session.
function createSocketTransport(descriptor) {
  const adapter = makeAdapter();
  const isTelnet = descriptor.kind === 'telnet';
  const proto = isTelnet ? new TelnetProtocol({ terminalType: descriptor.terminalType }) : null;
  // Session encoding: charset-decode inbound AFTER Telnet negotiation has
  // stripped control bytes; charset-encode outbound BEFORE Telnet escaping.
  const encoding = descriptor.encoding || 'utf8';
  let decoder = makeDecoder(encoding);
  let finished = false;
  let timer = null;
  // Binary receiver (modem transfer): while set, inbound bytes bypass the
  // text decoder entirely and go to the callback — a fragmented multibyte
  // char is flushed first so no partial char is lost to binary mode.
  let binaryReceiver = null;

  const socket = net.connect({ host: descriptor.host, port: descriptor.port });
  socket.setNoDelay(true);
  timer = setTimeout(() => {
    finish(1, null, `\r\n\x1b[31m[connect timed out after ${CONNECT_TIMEOUT_MS / 1000}s]\x1b[0m\r\n`);
  }, CONNECT_TIMEOUT_MS);
  socket.once('connect', () => clearTimeout(timer));

  function finish(exitCode, signal, prefix) {
    if (finished) return;
    finished = true;
    if (timer) clearTimeout(timer);
    if (proto) {
      const trailing = proto.end();
      if (trailing.length > 0) {
        const text = decoder.write(trailing);
        if (text) adapter.emitData(text);
      }
    }
    const tail = decoder.end();
    if (tail) adapter.emitData(tail);
    if (prefix) adapter.emitData(prefix);
    try { socket.destroy(); } catch { /* gone */ }
    adapter.emitExit(exitCode, signal);
  }

  socket.on('data', (chunk) => {
    if (finished) return;
    if (binaryReceiver) {
      try { binaryReceiver(chunk); } catch { /* modem handler error */ }
      return;
    }
    if (proto) {
      const { data, reply } = proto.processInbound(chunk);
      if (reply.length > 0) {
        try { socket.write(reply); } catch { /* closed */ }
      }
      if (data.length > 0) {
        const text = decoder.write(data);
        if (text) adapter.emitData(text);
      }
    } else {
      const text = decoder.write(chunk);
      if (text) adapter.emitData(text);
    }
  });
  socket.once('error', (err) => {
    finish(1, null, `\r\n\x1b[31m[connection error: ${sanitizeError(err)}]\x1b[0m\r\n`);
  });
  socket.once('close', () => {
    finish(0, null, '\r\n\x1b[90m[connection closed]\x1b[0m\r\n');
  });

  // True only when the payload was accepted/enqueued; socket.write()==false
  // is backpressure (still accepted), a closed/finished transport is false.
  adapter.write = (text) => {
    if (finished || socket.destroyed) return false;
    try {
      socket.write(proto ? proto.encodeOutbound(encodeText(text, encoding))
        : encodeText(text, encoding));
      return true;
    } catch { return false; }
  };
  adapter.resize = (cols, rows) => {
    if (!proto || finished || socket.destroyed) return;
    const naws = proto.setSize(cols, rows);
    if (naws.length > 0) {
      try { socket.write(naws); } catch { /* closed */ }
    }
  };
  adapter.kill = () => {
    finish(0, 'SIGTERM');
  };

  // Binary transfer hooks — raw TCP only (Telnet NVT translates bytes and
  // is deliberately not modem-capable this slice): hooks exist only when
  // no TelnetProtocol is in the path.
  if (!proto) {
    adapter.setBinaryReceiver = (cb) => {
      // Entering/leaving binary mode flushes the decoder tail and installs
      // a fresh decoder so binary bytes can never corrupt later text.
      const tail = decoder.end();
      if (tail) adapter.emitData(tail);
      decoder = makeDecoder(encoding);
      binaryReceiver = typeof cb === 'function' ? cb : null;
    };
    adapter.writeRaw = (buf) => {
      if (finished || socket.destroyed || !socket.writable) return false;
      // Refuse to pile up more than 256 KiB of queued output — a peer
      // sending wrong ACKs cannot balloon the local write buffer.
      if ((socket.writableLength || 0) + buf.length > 256 * 1024) return false;
      try { socket.write(buf); return true; }
      catch { return false; }
    };
  }

  return adapter;
}

// Serial transport via serialport's SerialPort class (injectable for tests).
// Constructed with autoOpen:false so listeners are attached before open is
// deferred to a microtask; a kill before that microtask never opens; a
// late-successful open after finish is closed again. A synchronous
// constructor failure propagates (IPC rejection).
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
  const port = makePort({
    path: descriptor.path,
    baudRate: descriptor.baudRate,
    dataBits: descriptor.dataBits,
    stopBits: descriptor.stopBits,
    parity: descriptor.parity,
    rtscts: descriptor.rtscts === true,
    xon: descriptor.xon === true,
    xoff: descriptor.xoff === true,
    autoOpen: false,
  });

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

module.exports = { createSocketTransport, createSerialTransport, CONNECT_TIMEOUT_MS };
