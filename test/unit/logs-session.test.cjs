'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const {
  createLogSession, MAX_ENTRIES, MAX_BUFFER_BYTES, MAX_BATCH_ENTRIES, MAX_UNACKED_BATCHES,
} = require('../../src/core/logs/session.cjs');

class FakeChannel extends EventEmitter {
  constructor() {
    super();
    this.stderr = new EventEmitter();
    this.pauses = 0;
    this.resumes = 0;
    this.destroyed = false;
  }
  pause() { this.pauses += 1; }
  resume() { this.resumes += 1; }
  destroy() { this.destroyed = true; }
  close() { this.emit('close'); }
  output(...lines) { this.emit('data', Buffer.from(`${lines.join('\n')}\n`)); }
}

const journal = (message, over = {}) => JSON.stringify({
  MESSAGE: message,
  SYSLOG_IDENTIFIER: over.app || 'sshd',
  _PID: '123',
  PRIORITY: String(over.level ?? 6),
  _SYSTEMD_UNIT: over.unit || '',
  __REALTIME_TIMESTAMP: String((over.time ?? 1700000000000) * 1000),
  __CURSOR: over.cursor || '',
});
const marker = (source = 'journal') => `HARBOR-LOG-SOURCE ${source}`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function ready() { await new Promise((resolve) => setImmediate(resolve)); }
const cursorFor = (value) => {
  const index = typeof value === 'number' ? value.toString(16) : Buffer.from(String(value)).toString('hex');
  return `s=${'a'.repeat(32)};i=${index || '0'};b=${'b'.repeat(32)};m=1700000000000000;t=1700000000000000;x=0`;
};

test('log session filters display, resets, pauses display, and queries the whole buffer', async (t) => {
  const channel = new FakeChannel();
  const batches = [];
  const states = [];
  const session = createLogSession({
    openExec: async () => channel,
    onBatch: (batch) => batches.push(batch),
    onState: (state) => states.push(state),
    flushInterval: 10,
    stateInterval: 20,
  });
  t.after(() => session.kill());
  await ready();
  channel.output(marker(), journal('login accepted', { cursor: cursorFor('one') }), journal('unit started', {
    app: 'systemd', unit: 'demo.service', cursor: cursorFor('two'),
  }));
  await sleep(20);
  assert.deepEqual(batches[0].entries.map((entry) => entry.seq), [1, 2]);
  assert.equal(batches[0].reset, false);
  session.ack(batches[0].id);

  session.setFilter({ apps: ['sshd'] });
  const reset = batches.at(-1);
  assert.equal(reset.reset, true);
  assert.deepEqual(reset.entries.map((entry) => entry.app), ['sshd']);
  session.ack(reset.id);
  channel.output(journal('new daemon entry', { app: 'systemd', unit: 'demo.service', cursor: cursorFor('three') }));
  await sleep(20);
  assert.equal(batches.at(-1).entries[0].message, 'login accepted');
  assert.deepEqual(session.query({ after: 0, limit: 10 }).map((entry) => entry.seq), [1, 2, 3]);
  assert.deepEqual(session.queryPage({ limit: 2 }), {
    entries: session.entries.slice(-2),
    more: true,
  });
  assert.throws(() => session.query({ app: 'sshd', limit: 10 }), /invalid log filter/);
});

test('log session reset and pause are bounded; filters do not stop collection', async (t) => {
  const channel = new FakeChannel();
  const batches = [];
  const session = createLogSession({
    openExec: async () => channel,
    onBatch: (batch) => batches.push(batch),
    flushInterval: 10,
    stateInterval: 20,
  });
  t.after(() => session.kill());
  await ready();
  channel.output(marker(), journal('first', { cursor: cursorFor('one') }));
  await sleep(20);
  session.ack(batches.at(-1).id);
  session.setPaused(true);
  channel.output(journal('while paused', { cursor: cursorFor('two') }));
  await sleep(20);
  const countWhilePaused = batches.length;
  assert.equal(session.state().total, 2);
  session.setFilter({ apps: ['sshd'] });
  assert.equal(batches.length, countWhilePaused + 1);
  assert.equal(batches.at(-1).reset, true);
  assert.deepEqual(batches.at(-1).entries.map((entry) => entry.message), ['first', 'while paused']);
  session.ack(batches.at(-1).id);
  channel.output(journal('collected during pause', { cursor: cursorFor('three') }));
  await sleep(20);
  assert.equal(session.state().total, 3);
  session.setPaused(false);
  assert.equal(batches.length, countWhilePaused + 2);
  assert.equal(batches.at(-1).reset, true);
  assert.deepEqual(batches.at(-1).entries.map((entry) => entry.message),
    ['first', 'while paused', 'collected during pause']);
});

test('log session backpressure pauses the exec channel and resumes after acknowledgements', async (t) => {
  const channel = new FakeChannel();
  const batches = [];
  const session = createLogSession({
    openExec: async () => channel,
    onBatch: (batch) => batches.push(batch),
    flushInterval: 5,
    stateInterval: 1000,
  });
  t.after(() => session.kill());
  await ready();
  const rows = [marker()];
  for (let i = 0; i < MAX_BATCH_ENTRIES * MAX_UNACKED_BATCHES + 1; i += 1) {
    rows.push(journal(`line ${i}`, { cursor: cursorFor(i + 1) }));
  }
  channel.output(...rows);
  for (let i = 0; i < 100 && batches.length < MAX_UNACKED_BATCHES; i += 1) await sleep(5);
  assert.equal(batches.length, MAX_UNACKED_BATCHES);
  assert.equal(channel.pauses, 1);
  session.setPaused(true);
  session.ack(batches[0].id);
  assert.ok(channel.resumes >= 1);
  channel.output(journal('collection continues while paused', { cursor: cursorFor('after-backpressure') }));
  assert.equal(session.state().total, MAX_BATCH_ENTRIES * MAX_UNACKED_BATCHES + 2);
  assert.equal(batches.length, MAX_UNACKED_BATCHES);
});

test('ring buffer enforces entry and byte caps and keeps monotonic sequence numbers', async (t) => {
  const channel = new FakeChannel();
  const session = createLogSession({ openExec: async () => channel, flushInterval: 1000, stateInterval: 1000 });
  t.after(() => session.kill());
  await ready();
  const rows = [marker()];
  for (let i = 0; i < MAX_ENTRIES + 5; i += 1) rows.push(journal(`e${i}`, { cursor: cursorFor(i) }));
  channel.output(...rows);
  assert.equal(session.entries.length, MAX_ENTRIES);
  assert.equal(session.entries[0].seq, 6);
  assert.equal(session.entries.at(-1).seq, MAX_ENTRIES + 5);
  channel.output(...Array.from({ length: 5000 }, (_v, i) => journal('x'.repeat(3900), { cursor: cursorFor(`large${i}`) })));
  assert.ok(session.entries.length < MAX_ENTRIES);
  const bytes = session.entries.reduce((sum, entry) => sum + Buffer.byteLength(JSON.stringify(entry)), 0);
  assert.ok(bytes <= MAX_BUFFER_BYTES);
});

test('log session reattaches from the last cursor without duplicate entries', async (t) => {
  const channels = [];
  const commands = [];
  const session = createLogSession({
    openExec: async (command) => {
      commands.push(command);
      const channel = new FakeChannel();
      channels.push(channel);
      return channel;
    },
    retryDelays: [5000],
    flushInterval: 5,
  });
  t.after(() => session.kill());
  await ready();
  const firstCursor = cursorFor('resume1');
  const secondCursor = cursorFor('resume2');
  channels[0].output(marker(), journal('before reconnect', { cursor: firstCursor }));
  channels[0].close();
  session.sourceRecovered();
  for (let i = 0; i < 50 && channels.length < 2; i += 1) await sleep(2);
  assert.equal(channels.length, 2);
  assert.ok(commands[1].includes(`--after-cursor=${firstCursor}`));
  await ready();
  channels[1].output(marker(), journal('before reconnect', { cursor: firstCursor }), journal('after reconnect', { cursor: secondCursor }));
  assert.deepEqual(session.entries.map((entry) => entry.message), ['before reconnect', 'after reconnect']);
  channels[1].close();
  session.kill();
  await sleep(10);
  assert.equal(channels.length, 2, 'kill clears pending reattach timers');
});

test('journal cursor vacuum falls back to a bounded replay after three empty reattaches', async (t) => {
  const channels = [];
  const commands = [];
  const session = createLogSession({
    openExec: async (command) => {
      commands.push(command);
      const channel = new FakeChannel();
      channels.push(channel);
      return channel;
    },
    retryDelays: [1],
  });
  t.after(() => session.kill());
  await ready();
  const seen = journal('already seen', { cursor: cursorFor('seen'), time: 1700000000000 });
  channels[0].output(marker(), seen);
  channels[0].close();
  for (let i = 0; i < 100 && channels.length < 2; i += 1) await sleep(2);
  for (let index = 1; index <= 3; index += 1) {
    channels[index].output(marker());
    channels[index].close();
    for (let i = 0; i < 100 && channels.length < index + 2; i += 1) await sleep(2);
  }
  assert.equal(channels.length, 5);
  assert.doesNotMatch(commands[4], /--after-cursor=/);
  assert.match(commands[4], /"-n" "2000"/);
  channels[4].output(marker(), seen, journal('after fallback', {
    cursor: cursorFor('after'), time: 1700000010000,
  }));
  assert.deepEqual(session.entries.map((entry) => entry.message), ['already seen', 'after fallback']);
});

test('syslog resume uses tail -n 0; source close exits and kill clears retry work', async () => {
  const channels = [];
  const commands = [];
  let alive = true;
  let exits = 0;
  const session = createLogSession({
    openExec: async (command) => {
      commands.push(command);
      const channel = new FakeChannel();
      channels.push(channel);
      return channel;
    },
    sourceAlive: () => alive,
    retryDelays: [5],
    onExit: () => { exits += 1; },
  });
  await ready();
  channels[0].output(marker('syslog'), 'Jan  1 00:00:00 host daemon[1]: first');
  channels[0].close();
  for (let i = 0; i < 50 && channels.length < 2; i += 1) await sleep(2);
  assert.equal(channels.length, 2);
  assert.match(commands[1], /tail -n 0 -F/);
  alive = false;
  channels[1].close();
  assert.equal(exits, 1);
  session.kill();
  await sleep(15);
  assert.equal(channels.length, 2);
});

test('log session rejects writes and malformed filters', async (t) => {
  const session = createLogSession({ openExec: async () => new FakeChannel() });
  t.after(() => session.kill());
  assert.equal(session.write('pwd\r'), false);
  assert.equal(session.resize(80, 24), undefined);
  assert.throws(() => session.setFilter({ unknown: true }), /invalid log filter/);
  assert.throws(() => session.setFilter({ level: 8 }), /invalid level/);
  assert.throws(() => session.setFilter({ text: 'x'.repeat(201) }), /invalid text/);
  assert.throws(() => session.setPaused(1), /paused must be a boolean/);
});
