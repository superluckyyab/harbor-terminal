import test from 'node:test';
import assert from 'node:assert/strict';
import xterm from '@xterm/xterm';
import { createTypedCommandRecorder } from '../../src/renderer/typed-outline.mjs';
import { matchingCommands, timestampAt, timestampInBuffer } from '../../src/renderer/terminal-hints.mjs';
import { createSerialPrompt, sendSerialPassword } from '../../src/core/terminal/serial-password.cjs';

test('serial password requires a current device prompt and is consumed once', async () => {
  const prompt = createSerialPrompt();
  assert.equal(prompt.feed('login: '), null);
  assert.equal(prompt.feed('\r\n\x1b[32mPass'), null);
  const token = prompt.feed('word:\x1b[0m ');
  assert.ok(token);
  assert.equal(prompt.feed(' '), token);
  const writes = [];
  const request = { prompt, token, owns: () => true, read: async () => 'sample',
    write: value => { writes.push(value); return true; } };
  assert.equal(await sendSerialPassword(request), true);
  assert.equal(await sendSerialPassword(request), false);
  assert.deepEqual(writes, ['sample\r']);
  request.token = prompt.feed('请输入密码：');
  assert.ok(request.token);
  request.read = async () => { prompt.feed('\r\nshell> '); return 'sample'; };
  assert.equal(await sendSerialPassword(request), false);
  assert.equal(writes.length, 1);
});

test('serial prompt cannot authorize a different connection or multi-line input', async () => {
  const prompt = createSerialPrompt();
  const token = prompt.feed('Password:');
  const request = { prompt, token, owns: () => false, read: () => assert.fail(), write: () => assert.fail() };
  assert.equal(await sendSerialPassword(request), false);
  request.owns = () => true;
  request.read = async () => 'one\rtwo';
  assert.equal(await sendSerialPassword(request), false);
  prompt.reset();
  assert.equal(await sendSerialPassword(request), false);
});

test('command candidates require echo, ignore uncertain edits and prefer recent distinct entries', () => {
  const recorder = createTypedCommandRecorder({ onCommand() {}, captureMarker: () => null });
  recorder.input('git');
  assert.equal(recorder.echoedPrefix(), '');
  recorder.output('\x1b[32mgit\x1b[0m');
  const entries = ['git log', 'ls', 'git status', 'git log', 'git', 'git bad\r'].map(label => ({ label }));
  assert.deepEqual(matchingCommands(entries, recorder.echoedPrefix()), ['git log', 'git status']);
  recorder.input(' ');
  recorder.output(' ');
  assert.equal(recorder.echoedPrefix(), 'git ');
  recorder.input('\x1b[D');
  assert.equal(recorder.echoedPrefix(), '');
  recorder.input('\x1b[A');
  assert.equal(recorder.echoedPrefix(), '');
  recorder.dispose();
});

test('timestamp hover handles Unix units, wide cells and wrapped numbers', async () => {
  const seconds = '1700000000';
  const local = timestampAt(seconds, 0);
  assert.match(local, /^2023-11-\d\d \d\d:\d\d:\d\d GMT[+-]\d{4}$/);
  for (const suffix of ['123', '123456', '123456789']) {
    assert.equal(timestampAt(seconds + suffix, 4), local.replace(' GMT', '.' + suffix + ' GMT'));
  }
  assert.equal(timestampAt('x1700000000', 4), '');
  assert.equal(timestampAt('17000000000', 4), '');
  const term = new xterm.Terminal({ cols: 12, rows: 3 });
  await new Promise(done => term.write('时间=' + seconds, done));
  assert.equal(timestampInBuffer(term.buffer.active, 0, 4, term.cols), '');
  assert.equal(timestampInBuffer(term.buffer.active, 0, 5, term.cols), local);
  assert.equal(timestampInBuffer(term.buffer.active, 1, 1, term.cols), local);
  term.dispose();
});
