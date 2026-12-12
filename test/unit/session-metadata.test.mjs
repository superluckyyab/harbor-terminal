import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cleanLabel, cleanGroup, cleanDescription,
  metaLabel, metaGroup, metaDescription,
} from '../../src/renderer/session-metadata.mjs';

test('label: trimmed 1..64, control chars rejected, empty→undefined', () => {
  assert.equal(cleanLabel('  web prod '), 'web prod');
  assert.equal(cleanLabel('   '), undefined);
  assert.equal(cleanLabel(undefined), undefined);
  assert.equal(cleanLabel('x'.repeat(64)), 'x'.repeat(64));
  assert.throws(() => cleanLabel('x'.repeat(65)), /64/);
  assert.throws(() => cleanLabel('a\nb'), /control/);
  assert.throws(() => cleanLabel(7));
});

test('group: single level, no separators, caps', () => {
  assert.equal(cleanGroup('prod'), 'prod');
  assert.equal(cleanGroup(''), undefined);
  assert.throws(() => cleanGroup('a/b'), /single level/);
  assert.throws(() => cleanGroup('a\\b'), /single level/);
  assert.throws(() => cleanGroup('x'.repeat(65)), /64/);
  assert.throws(() => cleanGroup('g\x01x'), /control/);
});

test('description: LF allowed, CRLF/CR normalized, other controls rejected', () => {
  assert.equal(cleanDescription('line1\r\nline2\rline3'), 'line1\nline2\nline3');
  assert.equal(cleanDescription('note'), 'note');
  assert.equal(cleanDescription(''), undefined);
  assert.throws(() => cleanDescription('a\tb'), /control/); // tab is not LF
  assert.throws(() => cleanDescription('x'.repeat(513)), /512/);
  assert.throws(() => cleanDescription('a\x00b'), /control/);
});

test('meta*: malformed stored values drop to undefined individually', () => {
  assert.equal(metaLabel('ok'), 'ok');
  assert.equal(metaLabel('x'.repeat(200)), undefined);
  assert.equal(metaLabel(42), undefined);
  assert.equal(metaGroup('a/b'), undefined);
  assert.equal(metaDescription('has\ttab'), undefined);
  assert.equal(metaDescription('fine\nlines'), 'fine\nlines');
  // JSON-shaped junk: objects/arrays never become strings
  assert.equal(metaLabel({ toString: () => 'evil' }), undefined);
  assert.equal(metaDescription(['x']), undefined);
});
