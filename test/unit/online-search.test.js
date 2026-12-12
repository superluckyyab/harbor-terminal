'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { ENDPOINTS, makeSearchUrl } = require('../../src/core/workspace/online-search.cjs');

test('known engines produce only the expected host+param', () => {
  const u = new URL(makeSearchUrl('google', 'hello world'));
  assert.equal(u.host, 'www.google.com');
  assert.equal(u.protocol, 'https:');
  assert.equal(u.searchParams.get('q'), 'hello world');
  assert.equal([...u.searchParams.keys()].length, 1);
});

test('unicode and quoting are escaped inside the query param', () => {
  const u = new URL(makeSearchUrl('duckduckgo', 'café "x" & <y>'));
  assert.equal(u.searchParams.get('q'), 'café "x" & <y>');
  const w = new URL(makeSearchUrl('wikipedia', 'ssh config'));
  assert.equal(w.searchParams.get('search'), 'ssh config');
});

test('unknown/proto-property engines reject', () => {
  for (const k of ['constructor', '__proto__', 'hasOwnProperty', 'evil', '', null]) {
    assert.throws(() => makeSearchUrl(k, 'q'), /Unknown search provider/);
  }
});

test('empty, oversized, control-char queries reject', () => {
  assert.throws(() => makeSearchUrl('google', '   '), /Empty query/);
  assert.throws(() => makeSearchUrl('google', 'x'.repeat(1025)), /too long/);
  assert.throws(() => makeSearchUrl('google', 'a\nb'), /control/);
  assert.throws(() => makeSearchUrl('google', 'a\x7fb'), /control/);
  assert.throws(() => makeSearchUrl('google', 42), /Invalid query/);
});

test('endpoint table only contains https URLs', () => {
  for (const [base] of Object.values(ENDPOINTS)) {
    assert.equal(new URL(base).protocol, 'https:');
  }
});
