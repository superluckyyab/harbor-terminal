'use strict';

// PTY-compatible transport adapters for non-PTY sessions.
// Each adapter exposes: onData(cb), onExit(cb), write(str), resize(c,r), kill().
// onExit fires exactly once with { exitCode, signal }.

const net = require('node:net');
const { StringDecoder } = require('node:string_decoder');
const { TelnetProtocol } = require('./telnet.cjs');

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
  const proto = isTelnet ? new TelnetProtocol() : null;
  const decoder = new StringDecoder('utf8');
  let finished = false;
  let timer = null;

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
      if (trailing.length > 0) adapter.emitData(decoder.write(trailing));
    }
    const tail = decoder.end();
    if (tail) adapter.emitData(tail);
    if (prefix) adapter.emitData(prefix);
    try { socket.destroy(); } catch { /* gone */ }
    adapter.emitExit(exitCode, signal);
  }

  socket.on('data', (chunk) => {
    if (finished) return;
    if (proto) {
      const { data, reply } = proto.processInbound(chunk);
      if (reply.length > 0) {
        try { socket.write(reply); } catch { /* closed */ }
      }
      if (data.length > 0) adapter.emitData(decoder.write(data));
    } else {
      adapter.emitData(decoder.write(chunk));
    }
  });
  socket.once('error', (err) => {
    finish(1, null, `\r\n\x1b[31m[connection error: ${sanitizeError(err)}]\x1b[0m\r\n`);
  });
  socket.once('close', () => {
    finish(0, null, '\r\n\x1b[90m[connection closed]\x1b[0m\r\n');
  });

  adapter.write = (text) => {
    if (finished || socket.destroyed) return;
    try {
      socket.write(proto ? proto.encodeOutbound(text) : text);
    } catch { /* closed */ }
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

  return adapter;
}

// Serial transport via serialport's SerialPort class (injectable for tests).
// Constructed with autoOpen:false so listeners are attached before open is
// deferred to a microtask; a kill before that microtask never opens; a
// late-successful open after finish is closed again. A synchronous
// constructor failure propagates (IPC rejection).
function createSerialTransport(descriptor, openFactory) {
  const adapter = makeAdapter();
  const decoder = new StringDecoder('utf8');
  let finished = false;

  const makePort = openFactory || ((opts) => {
    const { SerialPort } = require('serialport');
    return new SerialPort(opts);
  });

  // May throw synchronously -> IPC rejection before any session exists.
  const port = makePort({
    path: descriptor.path,
    baudRate: descriptor.baudRate,
    dataBits: descriptor.dataBits,
    stopBits: descriptor.stopBits,
    parity: descriptor.parity,
    autoOpen: false,
  });

  const finish = (exitCode, signal, prefix) => {
    if (finished) return;
    finished = true;
    if (prefix) adapter.emitData(prefix);
    try {
      if (port.isOpen) port.close(() => {});
    } catch { /* gone */ }
    adapter.emitExit(exitCode, signal);
  };

  port.on('data', (chunk) => {
    if (!finished) adapter.emitData(decoder.write(chunk));
  });
  // Non-throwing error listener: reports once before finish, swallows after.
  port.on('error', (err) => {
    if (finished) return;
    finish(1, null, `\r\n\x1b[31m[serial error: ${sanitizeError(err)}]\x1b[0m\r\n`);
  });
  port.on('close', () => {
    if (finished) return;
    const tail = decoder.end();
    finish(0, null, (tail || '') + '\r\n\x1b[90m[serial port closed]\x1b[0m\r\n');
  });

  adapter.write = (text) => {
    if (finished || !port.isOpen) return;
    try { port.write(text); } catch { /* closed */ }
  };
  adapter.resize = () => { /* no NAWS equivalent on serial */ };
  adapter.kill = () => {
    finish(0, 'SIGTERM');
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
