'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { runSerialResult } = require('../../src/core/agent/serial-run.cjs');
const { MAX_CAPTURE_BYTES } = require('../../src/core/agent/result.cjs');

const waitTurn = () => new Promise((resolve) => setImmediate(resolve));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function serialEntry(over = {}) {
  return {
    kind: 'serial', agentControl: 'serial', modem: null,
    serialEndpoint: 'COM5 @ 115200-8N1', ...over,
  };
}

function harness({ writeOk = true } = {}) {
  const writes = [];
  const listeners = new Set();
  const writeLine = (entry, text) => { writes.push([entry, text]); return writeOk; };
  const subscribe = (entry, cb) => {
    listeners.add(cb);
    return () => listeners.delete(cb);
  };
  const emit = (text) => { for (const cb of [...listeners]) cb(text); };
  const opts = { writeLine, subscribe, idleMs: 20, noOutputMs: 40, maxCollectMs: 120, unrefTimers: false };
  return { writes, listeners, emit, opts };
}

test('serial runner writes the exact line and resolves decoded output after idle', async () => {
  const { writes, emit, opts } = harness();
  const promise = runSerialResult(serialEntry(), 'AT+STATUS', null, opts);
  assert.deepEqual(writes.map(([, t]) => t), ['AT+STATUS\r']);
  emit('AT+STATUS\r\nOK\r\n');
  const result = await promise;
  assert.deepEqual(result, {
    stdout: 'AT+STATUS\r\nOK\r\n', stderr: '', exitCode: null, signal: null, truncated: false,
  });
});

test('serial runner settles with empty stdout when the device stays silent', async () => {
  const { opts } = harness();
  const result = await runSerialResult(serialEntry(), 'ATI', null, opts);
  assert.deepEqual(result, {
    stdout: '', stderr: '', exitCode: null, signal: null, truncated: false,
  });
});

test('serial runner caps captured bytes and reports truncation', async () => {
  const { emit, opts } = harness();
  const promise = runSerialResult(serialEntry(), 'DUMP', null, {
    ...opts, maxBytes: 64,
  });
  emit('x'.repeat(200));
  const result = await promise;
  assert.equal(result.truncated, true);
  assert.equal(Buffer.byteLength(result.stdout, 'utf8'), 64);
});

test('serial runner ends a continuous stream at the collection cap as truncated', async () => {
  const { emit, opts } = harness();
  const promise = runSerialResult(serialEntry(), 'LOG', null, opts);
  emit('boot\n');
  // Keep emitting inside the idle window so only maxCollectMs ends the run.
  const timer = setInterval(() => emit('tick\n'), 10);
  const result = await promise;
  clearInterval(timer);
  assert.equal(result.truncated, true, 'cut off by the collection window while still receiving');
  assert.ok(result.stdout.length > 0);
});

test('serial runner resolves null on write failure, abort, modem, or wrong kind', async () => {
  const { opts } = harness({ writeOk: false });
  assert.equal(await runSerialResult(serialEntry(), 'AT', null, opts), null);

  const live = harness();
  const controller = new AbortController();
  const p = runSerialResult(serialEntry(), 'AT', controller.signal, live.opts);
  controller.abort();
  assert.equal(await p, null);
  assert.equal(live.listeners.size, 0, 'unsubscribed on abort');

  assert.equal(await runSerialResult(serialEntry({ modem: { busy: true } }), 'AT', null, live.opts), null);
  assert.equal(await runSerialResult(serialEntry({ agentControl: null }), 'AT', null, live.opts), null);
  assert.equal(await runSerialResult({ kind: 'local' }, 'AT', null, live.opts), null);
});

test('serial runner aborts mid-run when a modem takes the wire', async () => {
  const entry = serialEntry();
  const { emit, opts } = harness();
  const promise = runSerialResult(entry, 'AT', null, opts);
  emit('partial');
  entry.modem = { busy: true };
  emit('binary');
  assert.equal(await promise, null);
});

test('serial runner resolves null without a usable subscriber or writeLine', async () => {
  const { opts } = harness();
  assert.equal(await runSerialResult(serialEntry(), 'AT', null, { ...opts, subscribe: null }), null);
  assert.equal(await runSerialResult(serialEntry(), 'AT', null, {
    ...opts, subscribe: () => { throw new Error('nope'); },
  }), null);
  assert.equal(await runSerialResult(serialEntry(), 'AT', null, {
    ...opts, subscribe: () => 42,
  }), null);
});

test('serial runner ignores chunks after settle and tolerates tap errors', async () => {
  const { emit, opts, listeners } = harness();
  const promise = runSerialResult(serialEntry(), 'AT', null, opts);
  emit('OK');
  const result = await promise;
  assert.equal(result.stdout, 'OK');
  assert.equal(listeners.size, 0, 'tap released on settle');
  emit('late noise'); // no listener left — must not throw
  await waitTurn();
});
