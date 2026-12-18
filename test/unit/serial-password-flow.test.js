'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { sendConfirmedSerialPassword } = require('../../src/core/terminal/serial-password-flow.cjs');

test('writes exactly one CR-terminated line before saving a confirmed Serial password', async () => {
  const lines = [];
  let saved = false;
  const result = await sendConfirmedSerialPassword({
    password: 'secret', live: () => true,
    write: (line) => { lines.push(line); return true; },
    remember: true, save: async () => { saved = true; return true; },
  });
  assert.deepEqual(lines, ['secret\r']);
  assert.equal(saved, true);
  assert.deepEqual(result, { ok: true, remembered: true });
});

test('does not save when the Serial write fails or the ticket is stale', async () => {
  let saves = 0, writes = 0;
  const failed = await sendConfirmedSerialPassword({
    password: 'secret', live: () => true,
    write: () => { writes += 1; return false; },
    remember: true, save: () => { saves += 1; return true; },
  });
  const stale = await sendConfirmedSerialPassword({
    password: 'secret', live: () => false,
    write: () => { writes += 1; return true; },
    remember: true, save: () => { saves += 1; return true; },
  });
  assert.deepEqual(failed, { ok: false, reason: 'write-failed' });
  assert.deepEqual(stale, { ok: false, reason: 'stale' });
  assert.equal(writes, 1);
  assert.equal(saves, 0);
});

test('reports a successful send when remembering is unavailable', async () => {
  const result = await sendConfirmedSerialPassword({
    password: 'secret', live: () => true, write: () => true,
    remember: true, save: async () => false,
  });
  assert.deepEqual(result, { ok: true, remembered: false });
});
