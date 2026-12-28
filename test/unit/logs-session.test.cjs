'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const {
  createLogSession, MAX_ENTRIES, MAX_BUFFER_BYTES, MAX_BATCH_ENTRIES, MAX_UNACKED_BATCHES, MAX_OFFLINE_BYTES,
} = require('../../src/core/logs/session.cjs');
const { createSudoLogRequest, validSudoSource } = require('../../src/core/logs/sudo.cjs');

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
  close(code) { this.emit('close', code); }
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

function sudoFixture(t, ask, owns = () => true) {
  const channel = new FakeChannel();
  const writes = [];
  const commands = [];
  channel.write = (data, done) => { writes.push(data.toString()); done(); };
  const session = createLogSession({
    sudo: createSudoLogRequest('journal', { ask, owns }),
    openExec: async (cmd) => { commands.push(cmd); return channel; },
    retryDelays: [1], flushInterval: 5,
  });
  t.after(() => session.kill());
  const token = commands[0].match(/HARBOR-SUDO-[a-f0-9]{32}/)[0];
  return { session, channel, commands, writes, token };
}

test('custom commands parse mixed output and remain filterable after exit without retry', async (t) => {
  assert.throws(() => createLogSession({ openExec: async () => null, customCommand: 'bad\ncommand' }),
    /invalid custom log command/);
  for (const code of [0, 7]) {
    const channel = new FakeChannel();
    const commands = [];
    const session = createLogSession({
      customCommand: 'tail -f app.log | grep error',
      defaultApp: 'fallback',
      openExec: async (command, signal) => { commands.push({ command, signal }); return channel; },
      retryDelays: [1],
    });
    t.after(() => session.kill());
    await ready();
    assert.equal(commands[0].command, 'tail -f app.log | grep error');
    assert.equal(commands[0].signal.aborted, false);
    assert.equal(session.state().source, 'command');
    channel.output('{"MESSAGE":"json","SYSLOG_IDENTIFIER":"journal-app"}',
      'Dec 26 12:00:00 host daemon[3]: syslog', 'plain line');
    channel.close(code);
    assert.equal(session.exited, false);
    assert.equal(session.state().status, code === 0 ? 'completed' : 'exited (code 7)');
    assert.deepEqual(session.query().map((entry) => entry.app), ['journal-app', 'daemon', 'fallback']);
    session.setFilter({ apps: ['fallback'] });
    assert.equal(session.state().shown, 1);
    assert.equal(session.query({ apps: ['fallback'] })[0].message, 'plain line');
    session.sourceRecovered();
    await sleep(10);
    assert.equal(commands.length, 1);
  }
});

test('offline logs stream mixed formats, skip a truncated prefix and stay queryable', async (t) => {
  assert.equal(MAX_OFFLINE_BYTES, 64 * 1024 * 1024);
  assert.throws(() => createLogSession(), /openExec is required/);
  for (const truncated of [false, true]) {
    const stream = new FakeChannel();
    let opens = 0;
    const session = createLogSession({
      defaultApp: 'outer',
      offline: {
        name: 'device.log', defaultApp: 'device',
        openStream: async () => { opens += 1; return { stream, truncated }; },
      },
    });
    t.after(() => session.kill());
    await ready();
    if (truncated) stream.output('partial prefix');
    stream.output('{"MESSAGE":"journal","SYSLOG_IDENTIFIER":"journal-app"}',
      'Dec 26 12:00:00 host daemon[3]: syslog', 'plain line');
    stream.emit('end');
    assert.equal(session.exited, false);
    assert.equal(session.state().source, 'offline');
    assert.equal(session.state().status, truncated ? 'device.log (last 64 MiB)' : 'device.log');
    assert.deepEqual(session.query().map((entry) => entry.app), ['journal-app', 'daemon', 'device']);
    session.setFilter({ apps: ['device'] });
    assert.equal(session.state().shown, 1);
    assert.equal(session.query({ apps: ['device'] })[0].message, 'plain line');
    session.sourceRecovered();
    await ready();
    assert.equal(opens, 1);
  }
});

test('one-shot readers retain empty and error states without exiting', async (t) => {
  const commandChannel = new FakeChannel();
  const command = createLogSession({
    customCommand: 'true', openExec: async () => commandChannel,
  });
  t.after(() => command.kill());
  await ready();
  commandChannel.close(0);
  assert.equal(command.state().status, 'completed (no output)');
  assert.equal(command.exited, false);

  const emptyStream = new FakeChannel();
  const empty = createLogSession({
    offline: { name: 'empty.log', openStream: async () => ({ stream: emptyStream }) },
  });
  t.after(() => empty.kill());
  await ready();
  emptyStream.emit('end');
  assert.equal(empty.state().status, 'empty.log (no entries)');
  assert.equal(empty.exited, false);

  const failedStream = new FakeChannel();
  const failed = createLogSession({
    offline: { name: 'failed.log', openStream: async () => ({ stream: failedStream }) },
  });
  t.after(() => failed.kill());
  await ready();
  failedStream.emit('error', new Error('read\x1b failed'));
  assert.equal(failed.state().status, 'read failed');
  assert.equal(failed.exited, false);
});

test('sudo log sources are fixed readers only, never a privileged shell', () => {
  for (const source of ['journal', 'syslog', 'messages', 'logread']) {
    const { command } = createSudoLogRequest(source, { ask: async () => null, owns: () => true });
    assert.match(command, /exec sudo -k -S -p HARBOR-SUDO-[a-f0-9]{32} -- (journalctl|tail|logread) /);
    assert.doesNotMatch(command, /[\n\r]|-- (?:sh|bash)\b/);
  }
  for (const bad of ['journal; id', '__proto__', null, ['journal'], 'constructor']) {
    assert.equal(validSudoSource(bad), false);
    assert.throws(() => createSudoLogRequest(bad, { ask: () => {}, owns: () => true }));
  }
});

test('only a split sudo prompt on stderr receives one password; log records cannot prompt', async (t) => {
  let calls = 0;
  const answer = ['fixture-answer'];
  const { session, channel, commands, writes, token } = sudoFixture(t, async () => {
    calls += 1;
    return answer;
  });
  await ready();
  channel.output(marker());
  channel.stderr.emit('data', Buffer.from(`lecture\n${token.slice(0, 15)}`));
  assert.equal(calls, 0);
  channel.stderr.emit('data', Buffer.from(token.slice(15)));
  await ready();
  assert.deepEqual(writes, ['fixture-answer\n']);
  assert.deepEqual(answer, ['']);
  channel.output(journal('ok'));
  channel.stderr.emit('data', Buffer.from(token));
  assert.equal(calls, 1);
  assert.equal(session.write('id'), false);
  assert.doesNotMatch(JSON.stringify([session.state(), session.entries, commands]), /fixture-answer/);
  assert.equal(session.entries[0].message, 'ok');
  channel.close(0);
  session.sourceRecovered();
  await sleep(10);
  assert.equal(commands.length, 1);
});

test('sudo needs no password for a permitted reader and ignores stdout challenges', async (t) => {
  let calls = 0;
  const { channel, writes, token, session } = sudoFixture(t, () => { calls += 1; });
  await ready();
  channel.output(marker(), journal(token));
  assert.equal(session.entries.length, 1);
  assert.equal(calls, 0);
  assert.deepEqual(writes, []);
});

test('an echoed command containing the sudo prompt cannot solicit credentials', async (t) => {
  let calls = 0;
  const { channel, commands, writes, token } = sudoFixture(t, async () => {
    calls += 1;
    return ['fixture-answer'];
  });
  await ready();
  const end = commands[0].indexOf(token) + token.length;
  channel.output(marker());
  channel.stderr.emit('data', Buffer.from(`+ ${commands[0].slice(0, end)}`));
  channel.stderr.emit('data', Buffer.from(`${commands[0].slice(end)}\r\n`));
  await ready();
  assert.equal(calls, 0);
  assert.deepEqual(writes, []);
  channel.stderr.emit('data', Buffer.from(token));
  await ready();
  assert.equal(calls, 1);
  assert.deepEqual(writes, ['fixture-answer\n']);
});

test('a sudo reader that immediately exits delivers its last partial batch before exit', async (t) => {
  const { session, channel } = sudoFixture(t, async () => null);
  await ready();
  const events = [];
  session.on('batch', ({ entries }) => events.push(entries.length));
  session.on('exit', () => events.push('exit'));
  const rows = Array.from({ length: MAX_BATCH_ENTRIES + 1 }, (_, i) =>
    JSON.stringify({ SYSLOG_IDENTIFIER: 'fixture', MESSAGE: `row-${i}` }));
  channel.output(marker(), ...rows);
  channel.close(0);
  assert.deepEqual(events, [MAX_BATCH_ENTRIES, 1, 'exit']);
});

test('sudo cancellation, revoked ownership and closed prompts never write a password', async (t) => {
  for (const reason of ['cancel', 'stale', 'closed', 'invalid']) {
    let reply;
    let owns = true;
    const { session, channel, writes, token } = sudoFixture(t,
      () => new Promise((resolve) => { reply = resolve; }), () => owns);
    await ready();
    channel.stderr.emit('data', Buffer.from(token));
    if (reason === 'closed') channel.close(1);
    if (reason === 'stale') owns = false;
    reply(reason === 'cancel' ? null : [reason === 'invalid' ? 'two\nlines' : 'fixture-answer']);
    await ready();
    assert.deepEqual(writes, []);
    assert.equal(session.exited, true);
  }
});

test('sudo reprompt and TTY policy fail closed without exposing stderr or automatic retries', async (t) => {
  for (const tty of [true, false]) {
    const { session, channel, commands, writes, token } = sudoFixture(t, async () => ['fixture-answer']);
    await ready();
    channel.output(marker());
    channel.stderr.emit('data', Buffer.from(tty ? 'private: sudo: sorry, you must have a tty' : token));
    await ready();
    if (!tty) channel.stderr.emit('data', Buffer.from(token));
    await sleep(10);
    assert.equal(writes.length, tty ? 0 : 1);
    assert.equal(commands.length, 1);
    assert.equal(session.exited, true);
    assert.match(session.state().status, tty ? /TTY/ : /authentication failed/);
    assert.doesNotMatch(session.state().status, /private|fixture-answer|HARBOR-SUDO/);
  }
});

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

test('noteText and marked filters pass validation and defer to the injected extendMatch hook', async (t) => {
  const channel = new FakeChannel();
  const batches = [];
  // The core knows nothing about notes: the host decides per entry. Here the
  // hook matches entries whose message carries the "annotated" keyword.
  const session = createLogSession({
    openExec: async () => channel,
    extendMatch: (entry, filter) => {
      if (filter.marked && !entry.message.includes('starred')) return false;
      if (filter.noteText && !entry.message.includes(filter.noteText)) return false;
      return true;
    },
    onBatch: (batch) => batches.push(batch),
    flushInterval: 10,
    stateInterval: 20,
  });
  t.after(() => session.kill());
  await ready();
  channel.output(marker(),
    journal('plain entry', { cursor: cursorFor('one') }),
    journal('starred entry', { cursor: cursorFor('two') }),
    journal('starred annotated entry', { cursor: cursorFor('three') }));
  await sleep(20);
  session.ack(batches.at(-1).id);

  session.setFilter({ marked: true });
  assert.deepEqual(batches.at(-1).entries.map((entry) => entry.seq), [2, 3]);
  session.ack(batches.at(-1).id);

  session.setFilter({ marked: true, noteText: 'annotated' });
  assert.deepEqual(batches.at(-1).entries.map((entry) => entry.seq), [3]);
  session.ack(batches.at(-1).id);

  session.setFilter({});
  assert.deepEqual(batches.at(-1).entries.map((entry) => entry.seq), [1, 2, 3]);

  assert.throws(() => session.setFilter({ noteText: 'x'.repeat(201) }), /invalid noteText/);
  assert.throws(() => session.setFilter({ noteText: 5 }), /invalid noteText/);
  assert.throws(() => session.setFilter({ marked: 'yes' }), /invalid marked/);
  assert.doesNotThrow(() => session.setFilter({ marked: false }));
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

test('failed first channel retains history, explains the error and recovers without stale status', async (t) => {
  const channels = [new FakeChannel(), new FakeChannel()];
  const commands = [];
  const session = createLogSession({
    openExec: async (cmd) => {
      commands.push(cmd);
      if (commands.length === 1) throw new Error('private transport detail');
      return channels[commands.length - 2];
    },
    retryDelays: [60000],
  });
  t.after(() => session.kill());
  await ready();
  assert.equal(session.state().source, 'reconnecting');
  assert.match(session.state().status, /separate SSH channel/);
  assert.doesNotMatch(session.state().status, /private/);
  session.sourceRecovered();
  await ready();
  channels[0].output(marker());
  channels[0].stderr.emit('data', Buffer.from('Permission denied\n'));
  channels[0].close(1);
  assert.match(session.state().status, /Permission denied/);
  session.sourceRecovered();
  await ready();
  assert.match(commands[2], /"-n" "2000"/);
  assert.match(commands[2], /tail -n 2000 -F/);
  assert.ok(commands[2].indexOf('/var/log/syslog') < commands[2].indexOf('command -v journalctl'));
  channels[1].output(marker('syslog'), 'Jan  1 00:00:00 host daemon[1]: recovered');
  assert.equal(session.entries[0].message, 'recovered');
  assert.equal(session.state().status, null);
});

test('immediate missing source publishes the final reason before exit', async (t) => {
  const channel = new FakeChannel();
  const events = [];
  const session = createLogSession({
    openExec: async () => channel,
    stateInterval: 60000,
    onState: (state) => events.push(state),
    onExit: () => events.push('exit'),
  });
  t.after(() => session.kill());
  await ready();
  channel.output(marker('none'));
  channel.close();
  assert.equal(events.at(-1), 'exit');
  assert.equal(events.at(-2).source, 'none');
  assert.match(events.at(-2).status, /No journalctl/);
});

test('unrecognized source output stays out of logs and journal decoding recovers', async (t) => {
  const channels = [new FakeChannel(), new FakeChannel()];
  let i = 0;
  const session = createLogSession({ openExec: async () => channels[i++], retryDelays: [60000] });
  t.after(() => session.kill());
  await ready();
  channels[0].output('private banner');
  channels[0].close();
  assert.match(session.state().status, /before reporting/);
  session.sourceRecovered();
  await ready();
  channels[1].output(marker(), 'unexpected private output');
  assert.match(session.state().status, /JSON/);
  assert.doesNotMatch(session.state().status, /private/);
  channels[1].output(journal('ok'));
  assert.equal(session.state().status, null);
  assert.deepEqual(session.entries.map((row) => row.message), ['ok']);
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
