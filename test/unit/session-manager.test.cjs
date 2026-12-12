'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createSessionManager } = require('../../src/core/session/manager.cjs');

test('session manager enforces duplicate and capacity bounds', () => {
  const sessions = createSessionManager({ limit: 2 });
  const one = { id: 1 }, two = { id: 2 };
  assert.equal(sessions.set('a', one), one);
  sessions.set('b', two);
  assert.equal(sessions.size, 2);
  assert.equal(sessions.get('a'), one);
  assert.throws(() => sessions.set('a', {}), /already exists/);
  assert.throws(() => sessions.set('c', {}), /limit reached/);
  assert.equal(sessions.delete('a'), true);
  sessions.set('c', {});
  assert.deepEqual([...sessions.keys()], ['b', 'c']);
});

test('session manager rejects an invalid limit', () => {
  assert.throws(() => createSessionManager({ limit: 0 }), /positive integer/);
});
