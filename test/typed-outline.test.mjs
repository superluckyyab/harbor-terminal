import test from 'node:test';
import assert from 'node:assert/strict';
import { createTypedCommandRecorder, stripEchoText } from '../renderer/typed-outline.mjs';

function harness() {
  const timers = new Map();
  const commands = [];
  const discarded = [];
  let nextTimer = 1;
  let nextMarker = 1;
  const rec = createTypedCommandRecorder({
    captureMarker: () => ({ id: nextMarker++ }),
    onCommand: (text, marker) => commands.push([text, marker.id]),
    onDiscard: (marker) => discarded.push(marker.id),
    echoTimeout: 500,
    setTimeoutFn: (fn, ms) => { const id = nextTimer++; timers.set(id, { fn, ms }); return id; },
    clearTimeoutFn: (id) => { timers.delete(id); },
  });
  return {
    rec, commands, discarded, timers,
    fireAll() { for (const { fn } of [...timers.values()]) fn(); },
  };
}

test('stripEchoText removes ANSI and control bytes while joining wraps', () => {
  assert.equal(stripEchoText('\x1b[32mls\x1b[0m -l\r\n\x1b[K'), 'ls -l');
  assert.equal(stripEchoText('\x1b]0;title\x07echo hi'), 'echo hi');
});

test('typed command is published only after matching terminal echo', () => {
  const h = harness();
  h.rec.input('ls -l\r');
  assert.deepEqual(h.commands, []);
  h.rec.output('$ ls -l\r\nfile\r\n');
  assert.deepEqual(h.commands, [['ls -l', 1]]);
  assert.deepEqual(h.discarded, []);
});

test('no-echo input such as a password is discarded at the bounded deadline', () => {
  const h = harness();
  h.rec.input('secret123\r');
  h.rec.output('\r\nPassword:\r\n');
  assert.deepEqual(h.commands, []);
  h.fireAll();
  assert.deepEqual(h.discarded, [1]);
});

test('backspace and control line editing affect the captured command', () => {
  const h = harness();
  h.rec.input('lss\x7f -l\r');
  h.rec.output('ls -l');
  assert.deepEqual(h.commands, [['ls -l', 1]]);

  const h2 = harness();
  h2.rec.input('echo bad\x15echo ok\r');
  h2.rec.output('echo ok');
  assert.deepEqual(h2.commands, [['echo ok', 1]]);
});

test('pasted printable input can be captured but control bytes are not literal text', () => {
  const h = harness();
  h.rec.input('printf hi\tthere\r');
  h.rec.output('printf hithere');
  assert.deepEqual(h.commands, [['printf hithere', 1]]);
});

test('separate recorder instances keep commands isolated', () => {
  const a = harness();
  const b = harness();
  a.rec.input('echo one\r');
  b.rec.input('echo two\r');
  b.rec.output('echo two');
  assert.deepEqual(a.commands, []);
  assert.deepEqual(b.commands, [['echo two', 1]]);
});

test('single-line bracketed paste is captured; multiline paste is not flattened', () => {
  const h = harness();
  h.rec.input('\x1b[200~echo pasted\x1b[201~\r');
  h.rec.output('echo pasted');
  assert.deepEqual(h.commands, [['echo pasted', 1]]);

  const h2 = harness();
  h2.rec.input('\x1b[200~echo one\necho two\x1b[201~\r');
  h2.rec.output('echo oneecho two');
  h2.fireAll();
  assert.deepEqual(h2.commands, []);
  assert.deepEqual(h2.discarded, []);
});

test('xterm focus reports (ESC[I / ESC[O) are not keyboard edits', () => {
  const h = harness();
  h.rec.input('\x1b[I'); // focus gained before typing
  h.rec.input('echo __outline');
  h.rec.input('\x1b[O'); // focus lost mid-line
  h.rec.input('\x1b[I'); // focus regained mid-line
  h.rec.input('_one__\r');
  h.rec.output('\x1b[32mecho __outline_one__\x1b[0m\r\n\x1b[K');
  assert.deepEqual(h.commands, [['echo __outline_one__', 1]]);
  assert.deepEqual(h.discarded, []);
});
