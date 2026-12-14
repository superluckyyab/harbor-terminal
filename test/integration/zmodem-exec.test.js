'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { openZmodemRzChannel, uploadZmodemExec } = require('../../src/core/transfer/zmodem/exec.cjs');

function fakeChannel() {
  const ch = new EventEmitter();
  ch.stderr = new EventEmitter();
  ch.writableLength = 0;
  ch.writes = [];
  ch.paused = false;
  ch.destroyed = false;
  ch.write = (buf) => { ch.writes.push(Buffer.from(buf)); return true; };
  ch.pause = () => { ch.paused = true; };
  ch.resume = () => { ch.paused = false; };
  ch.destroy = () => { ch.destroyed = true; };
  return ch;
}

function fakeCodecFactory(handlers) {
  const state = { feeds: [], retries: 0, canceled: null };
  const createCodec = (opts) => {
    handlers.opts = opts;
    return {
      feed: (buf) => state.feeds.push(Buffer.from(buf)),
      retry: () => { state.retries += 1; return true; },
      cancel: (reason) => { state.canceled = reason; opts.onDone({ ok: false, error: reason }); },
    };
  };
  return { createCodec, state };
}

test('openZmodemRzChannel prefers a PTY on the fixed rz exec command', async () => {
  const ch = fakeChannel();
  const calls = [];
  const transport = {
    async openExec(command, signal, options) {
      calls.push({ command, signal, options });
      return ch;
    },
  };
  const ac = new AbortController();
  const got = await openZmodemRzChannel(transport, ac.signal);
  assert.equal(got, ch);
  assert.deepEqual(calls, [{ command: 'rz', signal: ac.signal, options: { pty: true } }]);
});

test('openZmodemRzChannel falls back to plain exec only after PTY open fails', async () => {
  const plain = fakeChannel();
  const calls = [];
  const transport = {
    async openExec(command, signal, options) {
      calls.push({ command, options });
      if (options?.pty) throw new Error('Unable to request a pseudo-terminal');
      return plain;
    },
  };
  const got = await openZmodemRzChannel(transport, new AbortController().signal);
  assert.equal(got, plain);
  assert.deepEqual(calls, [
    { command: 'rz', options: { pty: true } },
    { command: 'rz', options: undefined },
  ]);
});

test('uploadZmodemExec wires a dedicated channel into the streaming sender', async () => {
  const ch = fakeChannel();
  const handlers = {};
  const { createCodec, state } = fakeCodecFactory(handlers);
  const progress = [];
  const done = uploadZmodemExec(ch, [{ name: 'a.txt', size: 1, read: async () => Buffer.from('x') }], {
    createCodec, onProgress: (ev) => progress.push(ev), retryMs: 1000,
  });
  assert.equal(handlers.opts.direction, 'send');
  handlers.opts.write(Buffer.from('abc'));
  assert.equal(Buffer.concat(ch.writes).toString(), 'abc');
  handlers.opts.setInputPaused(true);
  assert.equal(ch.paused, true);
  handlers.opts.setInputPaused(false);
  assert.equal(ch.paused, false);
  ch.emit('data', Buffer.from('zrinit'));
  assert.equal(Buffer.concat(state.feeds).toString(), 'zrinit');
  handlers.opts.onProgress({ sent: 1 });
  handlers.opts.onDone({ ok: true, count: 1, bytes: 1 });
  const result = await done;
  assert.equal(result.ok, true);
  assert.equal(ch.destroyed, false, 'success leaves final bytes flushable; rz closes itself');
  assert.deepEqual(progress, [{ sent: 1 }]);
});

test('abort cancels the codec and rejects without touching the terminal wire', async () => {
  const ch = fakeChannel();
  const handlers = {};
  const { createCodec, state } = fakeCodecFactory(handlers);
  const ac = new AbortController();
  const done = uploadZmodemExec(ch, [{ name: 'a.txt', size: 1, read: async () => Buffer.alloc(0) }], {
    createCodec, signal: ac.signal, retryMs: 1000,
  });
  ac.abort();
  await assert.rejects(done, /canceled/);
  assert.equal(state.canceled, 'canceled');
  assert.equal(ch.destroyed, true);
});

test('early remote exit rejects with bounded stderr detail', async () => {
  const ch = fakeChannel();
  const handlers = {};
  const { createCodec } = fakeCodecFactory(handlers);
  const done = uploadZmodemExec(ch, [{ name: 'a.txt', size: 1, read: async () => Buffer.alloc(0) }], {
    createCodec, retryMs: 1000,
  });
  ch.stderr.emit('data', 'sh: rz: command not found');
  ch.emit('close');
  await assert.rejects(done, /rz: command not found/);
  assert.equal(ch.destroyed, true);
});

test('uploadZmodemExec completes a real streaming ZMODEM round trip', async () => {
  const { createStreamingZmodem } = require('../../src/core/transfer/zmodem/stream.cjs');
  const payload = Buffer.from('rz fallback payload');
  const ch = fakeChannel();
  const store = {};
  let rx = null;
  let rxDone = null;
  ch.write = (buf) => { rx.feed(Buffer.from(buf)); return true; };
  const done = uploadZmodemExec(ch, [{
    name: 'a.txt', size: payload.length,
    read: async (off, len) => payload.subarray(off, off + len),
  }], { retryMs: 1000 });
  rx = createStreamingZmodem({
    direction: 'receive',
    receiveFile: async (meta) => {
      const chunks = [];
      return {
        offset: 0,
        async write(pos, buf) { chunks.push([pos, Buffer.from(buf)]); },
        async commit() {
          store[meta.name] = Buffer.concat(chunks.sort((a, b) => a[0] - b[0]).map((x) => x[1]));
        },
        async abort() {},
      };
    },
    write: (buf) => { ch.emit('data', Buffer.from(buf)); return true; },
    onDone: (r) => { rxDone = r; },
  });
  const result = await done;
  assert.equal(result.ok, true);
  assert.equal(rxDone?.ok, true);
  assert.deepEqual(store['a.txt'], payload);
});
