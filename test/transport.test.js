'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { EventEmitter } = require('node:events');
const { createSocketTransport, createSerialTransport } = require('../transport.cjs');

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
  assert.deepEqual(port.writes, ['serial-in']);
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
