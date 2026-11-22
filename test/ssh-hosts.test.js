'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { verifySshHost } = require('../ssh-hosts.cjs');

const KEY_A = Buffer.from('fake-host-key-A');
const KEY_B = Buffer.from('fake-host-key-B');
const PEER = { host: 'Example.COM.', port: 2222 };

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ht-sshhosts-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  return dir;
}

test('first contact: decline writes no pin', async () => {
  const dir = fixture(test);
  const ok = await verifySshHost(dir, PEER, KEY_A, async () => false, () => true);
  assert.equal(ok, false);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('approve pins; repeat match needs no prompt; other port is separate', async (t) => {
  const dir = fixture(t);
  let confirms = 0;
  const confirm = async () => { confirms += 1; return true; };
  assert.equal(await verifySshHost(dir, PEER, KEY_A, confirm, () => true), true);
  assert.equal(confirms, 1);
  assert.equal(fs.readdirSync(dir).length, 1);
  // Same host normalized (case + trailing dot) hits the pin without asking.
  assert.equal(await verifySshHost(dir, { host: 'example.com', port: 2222 }, KEY_A, confirm, () => true), true);
  assert.equal(confirms, 1);
  // A different port is a different pin — prompts again.
  assert.equal(await verifySshHost(dir, { host: 'example.com', port: 22 }, KEY_A, confirm, () => true), true);
  assert.equal(confirms, 2);
});

test('changed key blocks without a prompt', async (t) => {
  const dir = fixture(t);
  await verifySshHost(dir, PEER, KEY_A, async () => true, () => true);
  let confirms = 0;
  await assert.rejects(
    verifySshHost(dir, PEER, KEY_B, async () => { confirms += 1; return true; }, () => true),
    /host key changed/);
  assert.equal(confirms, 0); // mismatch is fatal — confirm is never called
});

test('revoked grant after confirm leaves no pin', async (t) => {
  const dir = fixture(t);
  let live = true;
  const ok = await verifySshHost(dir, PEER, KEY_A, async () => { live = false; return true; }, () => live);
  assert.equal(ok, false);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('concurrent different pin is never silently replaced', async (t) => {
  const dir = fixture(t);
  await verifySshHost(dir, PEER, KEY_A, async () => true, () => true);
  const before = fs.readdirSync(dir);
  // EEXIST with a mismatched pin: the check path throws, file unchanged.
  await assert.rejects(verifySshHost(dir, PEER, KEY_B, async () => true, () => true), /host key changed/);
  assert.deepEqual(fs.readdirSync(dir), before);
});

test('canUse false before connect refuses without prompting', async (t) => {
  const dir = fixture(t);
  let confirms = 0;
  assert.equal(await verifySshHost(dir, PEER, KEY_A,
    async () => { confirms += 1; return true; }, () => false), false);
  assert.equal(confirms, 0);
});
