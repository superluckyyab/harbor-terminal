'use strict';

// Raw TCP or Telnet transport over Node net. Telnet frames are handled by
// TelnetProtocol; raw TCP is passed through as terminal text.

const net = require('node:net');
const { TelnetProtocol } = require('./negotiation.cjs');
const { makeDecoder, encodeText } = require('../../terminal/codec.cjs');
const { makeAdapter, sanitizeError } = require('../contract.cjs');
const { CONNECT_TIMEOUT_MS } = require('../reconnect.cjs');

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
  socket.setKeepAlive(true, 15000);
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

module.exports = { createSocketTransport };
