'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { EventEmitter } = require('node:events');
const { createSocketTransport, createSerialTransport } = require('../../src/core/transport/registry.cjs');

function nextExit(t) {
  return new Promise((resolve) => t.onExit(resolve));
}

test('tcp loopback: echo round-trip then server close', { timeout: 5000 }, async (t) => {
  const server = net.createServer((s) => {
    s.write('WELCOME\r\n');
    s.once('data', (d) => s.end(`echo:${d}bye\r\n`));
  });
  t.after(() => server.close());
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  const tr = createSocketTransport({ kind: 'tcp', host: '127.0.0.1', port });
  let received = '';
  tr.onData((d) => { received += d; });
  const exitP = nextExit(tr);
  tr.write('probe');
  const exit = await exitP;
  assert.match(received, /WELCOME/);
  assert.match(received, /echo:probe/);
  assert.match(received, /bye/);
  assert.equal(exit.exitCode, 0);
});

test('tcp refused connection reports error then exits exactly once', { timeout: 5000 }, async (t) => {
  const probe = net.createServer();
  t.after(() => probe.close());
  await new Promise((r) => probe.listen(0, '127.0.0.1', r));
  const port = probe.address().port;
  await new Promise((r) => probe.close(r));

  const tr = createSocketTransport({ kind: 'tcp', host: '127.0.0.1', port });
  let received = '';
  let exits = 0;
  tr.onData((d) => { received += d; });
  const exitP = new Promise((res) => tr.onExit((e) => { exits += 1; res(e); }));
  const exit = await exitP;
  assert.equal(exit.exitCode, 1);
  assert.match(received, /connection error|connect failed/);
  assert.equal(exits, 1);
});

test('serial mock: open, data, write, close lifecycle', { timeout: 5000 }, async () => {
  const port = new EventEmitter();
  port.isOpen = false;
  port.writes = [];
  port.open = (cb) => { port.isOpen = true; setImmediate(() => cb(null)); };
  port.write = (data) => port.writes.push(data);
  port.close = (cb) => { port.isOpen = false; port.emit('close'); if (cb) cb(); };

  const tr = createSerialTransport(
    { path: '/dev/cu.fake', baudRate: 9600, dataBits: 8, stopBits: 1, parity: 'none' },
    () => port,
  );
  let received = '';
  tr.onData((d) => { received += d; });
  const exitP = nextExit(tr);
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r)); // let deferred open run
  assert.equal(port.isOpen, true);
  port.emit('data', Buffer.from('serial-out'));
  tr.write('serial-in');
  // Outbound is always encoded to bytes before hitting the port.
  assert.deepEqual(port.writes, [Buffer.from('serial-in', 'utf8')]);
  assert.equal(port.writes[0].equals(Buffer.from('serial-in')), true);
  tr.kill();
  const exit = await exitP;
  assert.equal(exit.exitCode, 0);
  assert.equal(port.isOpen, false);
  assert.match(received, /serial-out/);
});

test('serial mock: kill before deferred open never opens the port', async () => {
  const port = new EventEmitter();
  port.isOpen = false;
  port.openCalls = 0;
  port.open = (cb) => { port.openCalls += 1; setImmediate(() => cb(null)); };
  port.write = () => {};
  port.close = (cb) => { if (cb) cb(); };

  const tr = createSerialTransport(
    { path: '/dev/cu.slow', baudRate: 9600, dataBits: 8, stopBits: 1, parity: 'none' },
    () => port,
  );
  const exitP = nextExit(tr);
  tr.kill(); // before the deferred open microtask runs
  const exit = await exitP;
  assert.equal(exit.exitCode, 0);
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.equal(port.openCalls, 0);
});

test('serial mock: kill while open in flight closes late-opened port', async () => {
  const port = new EventEmitter();
  port.isOpen = false;
  port.closeCalls = 0;
  let openCb = null;
  port.open = (cb) => { openCb = cb; };
  port.write = () => {};
  port.close = (cb) => { port.closeCalls += 1; port.isOpen = false; if (cb) cb(); };

  const tr = createSerialTransport(
    { path: '/dev/cu.slower', baudRate: 9600, dataBits: 8, stopBits: 1, parity: 'none' },
    () => port,
  );
  const exitP = nextExit(tr);
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r)); // deferred open has started
  tr.kill();
  const exit = await exitP;
  assert.equal(exit.exitCode, 0);
  port.isOpen = true; // open completes late
  openCb(null);
  assert.equal(port.closeCalls, 1);
});

test('serial mock: open callback error produces single error exit', async () => {
  const port = new EventEmitter();
  port.isOpen = false;
  port.open = (cb) => setImmediate(() => cb(new Error('cannot open /dev/cu.nope')));
  port.close = (cb) => { if (cb) cb(); };

  const tr = createSerialTransport(
    { path: '/dev/cu.nope', baudRate: 9600, dataBits: 8, stopBits: 1, parity: 'none' },
    () => port,
  );
  let received = '';
  let exits = 0;
  tr.onData((d) => { received += d; });
  const exit = await new Promise((res) => tr.onExit((e) => { exits += 1; res(e); }));
  assert.equal(exit.exitCode, 1);
  assert.equal(exits, 1);
  assert.match(received, /serial open failed/);
});

test('serial mock: synchronous port.open throw is reported to subscribers', async () => {
  const port = new EventEmitter();
  port.isOpen = false;
  port.open = () => { throw new Error('open blew up synchronously'); };
  port.close = (cb) => { if (cb) cb(); };

  const tr = createSerialTransport(
    { path: '/dev/cu.syncerr', baudRate: 9600, dataBits: 8, stopBits: 1, parity: 'none' },
    () => port,
  );
  let received = '';
  let exits = 0;
  tr.onData((d) => { received += d; });
  const exit = await new Promise((res) => tr.onExit((e) => { exits += 1; res(e); }));
  assert.equal(exit.exitCode, 1);
  assert.equal(exits, 1);
  assert.match(received, /open blew up synchronously/);
});

test('serial constructor throw propagates to the caller', () => {
  assert.throws(
    () => createSerialTransport(
      { path: '/dev/cu.boom', baudRate: 9600, dataBits: 8, stopBits: 1, parity: 'none' },
      () => { throw new Error('ctor exploded'); },
    ),
    /ctor exploded/,
  );
});

test('serial mock: exact OpenOptions incl. flow-control flags reach native layer', () => {
  let captured = null;
  const port = new EventEmitter();
  port.isOpen = false;
  port.open = (cb) => setImmediate(() => cb(null));
  port.close = (cb) => { if (cb) cb(); };
  const tr = createSerialTransport(
    { path: '/dev/cu.fake', baudRate: 38400, dataBits: 7, stopBits: 2, parity: 'even',
      rtscts: false, xon: true, xoff: true },
    (opts) => { captured = opts; return port; },
  );
  assert.deepEqual(captured, {
    path: '/dev/cu.fake', baudRate: 38400, dataBits: 7, stopBits: 2,
    parity: 'even', rtscts: false, xon: true, xoff: true, autoOpen: false,
  });
  tr.kill();
});

test('tcp encoding: split GB18030 inbound decodes across chunks, outbound is not UTF-8', { timeout: 5000 }, async (t) => {
  // U+4E2D is 0xD6 0xD0 in GB18030 — split across two writes; reply bytes
  // must be the GB18030 encoding, never UTF-8.
  const sent = [];
  const server = net.createServer((s) => {
    s.write(Buffer.from([0xd6]));
    setTimeout(() => s.write(Buffer.from([0xd0])), 30);
    s.on('data', (d) => { sent.push([...d]); s.end('done'); });
  });
  t.after(() => server.close());
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const tr = createSocketTransport({ kind: 'tcp', host: '127.0.0.1', port: server.address().port, encoding: 'gb18030' });
  let received = '';
  tr.onData((d) => { received += d; });
  const exitP = nextExit(tr);
  await new Promise((r) => setTimeout(r, 120)); // both halves delivered first
  tr.write('中');
  await exitP;
  assert.ok(received.includes('中'));
  assert.deepEqual(sent.flat(), [0xd6, 0xd0]);
});

test('tcp write reports false once closed', { timeout: 5000 }, async (t) => {
  const server = net.createServer((s) => s.end());
  t.after(() => server.close());
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const tr = createSocketTransport({ kind: 'tcp', host: '127.0.0.1', port: server.address().port });
  await nextExit(tr);
  assert.equal(tr.write('x'), false);
});

test('telnet negotiation + iso-8859-1 outbound over a real socket', { timeout: 5000 }, async (t) => {
  const { IAC, DO, SB, SE, OPT_TTYPE, TTYPE_SEND } = require('../../src/core/transport/telnet/negotiation.cjs');
  const sent = [];
  const server = net.createServer((s) => {
    // Ask for TTYPE then a SEND subnegotiation, record everything.
    s.write(Buffer.from([IAC, DO, OPT_TTYPE]));
    setTimeout(() => s.write(Buffer.from([IAC, SB, OPT_TTYPE, TTYPE_SEND, IAC, SE])), 40);
    s.on('data', (d) => {
      sent.push([...d]);
      const flat = sent.flat();
      // end once the full payload tail (escaped 0xff + CRLF) has arrived
      if (flat.slice(-2).join(',') === '13,10') s.end();
    });
  });
  t.after(() => server.close());
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const tr = createSocketTransport({
    kind: 'telnet', host: '127.0.0.1', port: server.address().port,
    terminalType: 'vt100', encoding: 'iso-8859-1',
  });
  const exitP = nextExit(tr);
  // Let DO TTYPE + SB SEND complete before writing, so the negotiation
  // bytes precede the payload deterministically.
  await new Promise((r) => setTimeout(r, 150));
  // 'ÿ' is 0xff in iso-8859-1 — must be doubled on the wire; \r -> CRLF.
  tr.write('A\xff\r');
  await exitP;
  const flat = sent.flat();
  // WILL TTYPE answer + TTYPE IS 'vt100' present in negotiation
  const needle = [...Buffer.from('vt100')];
  const at = flat.findIndex((_, i) => needle.every((b, j) => flat[i + j] === b));
  assert.ok(at >= 0, `TTYPE IS vt100 not found in ${JSON.stringify(flat)}`);
  // outbound payload tail: 0x41, escaped 0xff 0xff, CR -> CRLF
  assert.deepEqual(flat.slice(-5), [0x41, 0xff, 0xff, 0x0d, 0x0a]);
});

test('tcp binary mode: raw non-UTF8 bytes to receiver, decoder reset on exit', { timeout: 5000 }, async (t) => {
  let srvSock;
  const server = net.createServer((s) => { srvSock = s; });
  t.after(() => { try { srvSock.destroy(); } catch {} server.close(); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  const tr = createSocketTransport({ kind: 'tcp', host: '127.0.0.1', port });
  await new Promise((r) => server.once('connection', r));
  const text = [];
  tr.onData((d) => text.push(d));
  const raw = [];
  tr.setBinaryReceiver((chunk) => raw.push(Buffer.from(chunk)));
  // Non-UTF8 + control bytes must reach the receiver undecoded.
  const bin = Buffer.from([0x00, 0x18, 0xff, 0x80, 0x01]);
  srvSock.write(bin);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(raw.length, 1);
  assert.deepEqual(raw[0], bin);
  assert.equal(text.join(''), ''); // nothing leaked into text
  // writeRaw round-trips raw bytes to the server.
  const got = [];
  srvSock.on('data', (d) => got.push(d));
  assert.equal(tr.writeRaw(Buffer.from([0xfe, 0x02])), true);
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(Buffer.concat(got), Buffer.from([0xfe, 0x02]));
  // Leaving binary mode installs a fresh decoder — valid UTF-8 text works.
  tr.setBinaryReceiver(null);
  srvSock.write('after\r\n');
  await new Promise((r) => setTimeout(r, 50));
  assert.match(text.join(''), /after/);
  tr.kill();
});

test('telnet adapter exposes no binary hooks', { timeout: 5000 }, async (t) => {
  const server = net.createServer((s) => s.end());
  t.after(() => server.close());
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const tr = createSocketTransport({ kind: 'telnet', host: '127.0.0.1', port: server.address().port });
  assert.equal(typeof tr.setBinaryReceiver, 'undefined');
  assert.equal(typeof tr.writeRaw, 'undefined');
  tr.kill();
});
