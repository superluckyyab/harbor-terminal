import test from 'node:test';
import assert from 'node:assert/strict';
import { interpretEscapes, hasEscapes, needsSendReview } from '../../src/renderer/terminal-text.mjs';

test('conventional escapes', () => {
  assert.equal(interpretEscapes('a\\n'), 'a\n');
  assert.equal(interpretEscapes('\\\\'), '\\');
  assert.equal(interpretEscapes('\\0'), '\x00');
  assert.equal(interpretEscapes('\\a\\b\\t\\v\\f\\r'), '\x07\x08\x09\x0b\x0c\x0d');
  assert.equal(interpretEscapes('ps\\n'), 'ps\n');
});

test('octal 1-3 digits <=255', () => {
  assert.equal(interpretEscapes('\\101'), 'A');
  assert.equal(interpretEscapes('\\12'), '\n');
  assert.equal(interpretEscapes('\\1'), '\x01');
  assert.throws(() => interpretEscapes('\\400'), /exceeds 255/);
  assert.equal(interpretEscapes('\\08'), '\x008'); // octal stops before '8'
});

test('hex and unicode', () => {
  assert.equal(interpretEscapes('\\x41\\x0a'), 'A\n');
  assert.equal(interpretEscapes('\\u4e2d'), '中');
  assert.throws(() => interpretEscapes('\\x4'), /exactly two/);
  assert.throws(() => interpretEscapes('\\xzz'), /exactly two/);
  assert.throws(() => interpretEscapes('\\u123'), /exactly four/);
});

test('control and meta', () => {
  assert.equal(interpretEscapes('\\cC'), '\x03');
  assert.equal(interpretEscapes('\\c-C'), '\x03');
  assert.equal(interpretEscapes('\\c['), '\x1b');
  assert.equal(interpretEscapes('\\mA'), 'Á'); // 'A'|0x80
  assert.equal(interpretEscapes('\\m-A'), 'Á');
  assert.throws(() => interpretEscapes('\\c'), /requires a character/);
});

test('rejects invalid/trailing escapes', () => {
  assert.throws(() => interpretEscapes('a\\'), /trailing backslash/);
  assert.throws(() => interpretEscapes('\\q'), /unsupported escape/);
  assert.throws(() => interpretEscapes('\\e'), /unsupported escape/);
});

test('review detection', () => {
  assert.equal(hasEscapes('ps\\n'), true);
  assert.equal(hasEscapes('ps'), false);
  assert.equal(needsSendReview(interpretEscapes('ps\\n')), true);
  assert.equal(needsSendReview('ps'), false);
  assert.equal(needsSendReview('x\ry'), true);
  assert.equal(needsSendReview(interpretEscapes('\\cC')), true);
});
