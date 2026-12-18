'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createSerialPasswordPromptMatcher } = require('../../src/core/terminal/serial-password-prompt.cjs');

test('recognizes split standalone password prompts once per line', () => {
  const matcher = createSerialPasswordPromptMatcher();
  assert.equal(matcher.feed('Pass'), false);
  assert.equal(matcher.feed('word:'), true);
  assert.equal(matcher.isCandidate(), true);
  assert.equal(matcher.markReported(), true);
  assert.equal(matcher.feed(''), false);
  assert.equal(matcher.markReported(), false);
  assert.equal(matcher.feed('\r\nPassword：'), true);
  assert.equal(matcher.markReported(), true);
});

test('rejects non-standalone and overlong prompt-like lines', () => {
  const matcher = createSerialPasswordPromptMatcher();
  assert.equal(matcher.feed('Enter Password: now'), false);
  matcher.reset();
  assert.equal(matcher.feed('Password:'), true);
  assert.equal(matcher.feed(' other text'), false);
  assert.equal(matcher.isCandidate(), false);
  matcher.reset();
  assert.equal(matcher.feed(`${'x'.repeat(513)}Password:`), false);
  assert.equal(matcher.isCandidate(), false);
});

test('supports the common Chinese password label', () => {
  const matcher = createSerialPasswordPromptMatcher();
  assert.equal(matcher.feed('密码：'), true);
  assert.equal(matcher.markReported(), true);
});

test('drops a completed prompt when later non-whitespace output arrives', () => {
  const matcher = createSerialPasswordPromptMatcher();
  assert.equal(matcher.feed('Password:\r\n'), true);
  assert.equal(matcher.isCandidate(), true);
  assert.equal(matcher.feed('login timed out\r\n$ '), false);
  assert.equal(matcher.isCandidate(), false);
});

test('preserves split ANSI CSI sequences while matching the full visible line', () => {
  const matcher = createSerialPasswordPromptMatcher();
  assert.equal(matcher.feed('\x1b['), false);
  assert.equal(matcher.feed('31mPass'), false);
  assert.equal(matcher.feed('word:\x1b[0m'), true);
  assert.equal(matcher.isCandidate(), true);
  assert.equal(matcher.consumeMeaningful(), true);
  assert.equal(matcher.consumeMeaningful(), false);
});
