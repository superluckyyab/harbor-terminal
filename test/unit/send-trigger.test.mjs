import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createSendTrigger, validateTriggerPattern,
  TRIGGER_PATTERN_MAX, TRIGGER_REPLY_MAX,
} from '../../src/renderer/send-trigger.mjs';

test('pattern validation: literal, bounded, no controls except TAB', () => {
  assert.equal(validateTriggerPattern('login:'), 'login:');
  assert.equal(validateTriggerPattern('a\tb'), 'a\tb');
  assert.throws(() => validateTriggerPattern(''), /nonempty/);
  assert.throws(() => validateTriggerPattern('x'.repeat(TRIGGER_PATTERN_MAX + 1)), /limited/);
  assert.throws(() => validateTriggerPattern('a\nb'), /control/);
  assert.throws(() => validateTriggerPattern('a\x1bb'), /control/);
});

test('match mode fires once at first occurrence', () => {
  const m = createSendTrigger('ok', 'match');
  assert.equal(m.feed('nope'), false);
  assert.equal(m.feed('say ok now'), true);
  assert.equal(m.feed('ok again'), false); // one win only
});

test('pattern may span chunk boundaries', () => {
  const m = createSendTrigger('ready>', 'match');
  assert.equal(m.feed('...rea'), false);
  assert.equal(m.feed('dy> '), true);
});

test('line mode waits for a line break after the match', () => {
  const m = createSendTrigger('user', 'line');
  assert.equal(m.feed('user'), false);
  assert.equal(m.feed('name continues'), false);
  assert.equal(m.feed('\n'), true);
  const m2 = createSendTrigger('x', 'line');
  assert.equal(m2.feed('x\r'), true); // CR also ends a line
});

test('prompt mode requires OSC 133 ;B with BEL or ST after the match', () => {
  const m = createSendTrigger('cmd', 'prompt');
  assert.equal(m.feed('cmd output $'), false); // '$' is never a prompt guess
  assert.equal(m.feed('more\x1b]133;A\x07'), false); // wrong marker
  assert.equal(m.feed('\x1b]133;B\x07'), true);
  const st = createSendTrigger('cmd', 'prompt');
  assert.equal(st.feed('cmd'), false);
  assert.equal(st.feed('x\x1b]133;B\x1b\\'), true); // ST terminator
});

test('prompt marker may arrive across chunks', () => {
  const m = createSendTrigger('go', 'prompt');
  assert.equal(m.feed('go'), false);
  assert.equal(m.feed('tail\x1b]133;'), false);
  assert.equal(m.feed('B\x07'), true);
});

test('unknown condition rejected', () => {
  assert.throws(() => createSendTrigger('x', 'bogus'), /condition/);
});

test('reply bound constant exists', () => {
  assert.equal(TRIGGER_REPLY_MAX, 2048);
});
