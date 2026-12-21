'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const channels = require('../../src/shared/ipc-channels.cjs');
const events = require('../../src/shared/events.cjs');
const errors = require('../../src/shared/errors.cjs');

test('shared IPC channel contract is frozen and unique', () => {
  assert.equal(Object.isFrozen(channels), true);
  assert.equal(channels.QUICKBAR_READ, 'quickbar:read');
  assert.equal(channels.QUICKBAR_WRITE, 'quickbar:write');
  const values = Object.values(channels);
  assert.equal(values.length > 0, true);
  assert.equal(new Set(values).size, values.length);
  for (const channel of values) {
    assert.match(channel, /^[a-z][a-z0-9-]*:[a-z0-9-]+$/);
  }
});

test('shared event and error contracts expose stable transportable values', () => {
  assert.equal(events.VERSION, 1);
  assert.deepEqual(events.TRANSFER_DIRECTIONS, ['upload', 'download']);
  assert.equal(events.TRANSFER_PHASES.includes('canceled'), true);
  assert.equal(events.LOCK_STATES.includes('locked'), true);
  assert.equal(errors.AUTH_FAILED, 'EAUTH');
  assert.equal(errors.CANCELED, 'ECANCELED');
  assert.equal(errors.OUTCOME_UNKNOWN, 'EOUTCOMEUNKNOWN');
});
