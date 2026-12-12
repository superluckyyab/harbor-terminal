'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { verifySshHost } = require('../../src/core/transport/ssh/known-hosts.cjs');

const KEY_A = Buffer.from('fake-host-key-A');
const KEY_B = Buffer.from('fake-host-key-B');
const PEER = { host: 'Example.COM.', port: 2222 };

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ht-sshhosts-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  return dir;
}

test('first contact: decline writes no pin', async (t) => {
  const dir = fixture(t);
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

test('changed key prompts as changed with the old fingerprint; decline keeps the pin', async (t) => {
  const dir = fixture(t);
  await verifySshHost(dir, PEER, KEY_A, async () => true, () => true);
  const pinBefore = fs.readdirSync(dir).map((f) => [f, fs.readFileSync(path.join(dir, f), 'utf8')]);
  const seen = [];
  const ok = await verifySshHost(dir, PEER, KEY_B,
    async (fp, kind, previous) => { seen.push([fp, kind, previous]); return false; }, () => true);
  assert.equal(ok, false);
  assert.equal(seen.length, 1);
  assert.equal(seen[0][1], 'changed');
  assert.match(seen[0][2], /^SHA256:/, 'old fingerprint is shown for comparison');
  assert.notEqual(seen[0][0], seen[0][2], 'new and old fingerprints differ');
  const after = fs.readdirSync(dir).map((f) => [f, fs.readFileSync(path.join(dir, f), 'utf8')]);
  assert.deepEqual(after, pinBefore, 'declined re-pin leaves the original pin untouched');
});

test('accepting a changed key re-pins and later connects need no prompt', async (t) => {
  const dir = fixture(t);
  await verifySshHost(dir, PEER, KEY_A, async () => true, () => true);
  let confirms = 0;
  const confirm = async (fp, kind) => { confirms += 1; assert.equal(kind, 'changed'); return true; };
  assert.equal(await verifySshHost(dir, PEER, KEY_B, confirm, () => true), true);
  assert.equal(confirms, 1);
  // The new pin is live: same key matches silently now.
  assert.equal(await verifySshHost(dir, PEER, KEY_B, confirm, () => true), true);
  assert.equal(confirms, 1);
  // The old key is once again a mismatch that requires confirmation.
  assert.equal(await verifySshHost(dir, PEER, KEY_A, async () => false, () => true), false);
  assert.equal(fs.readdirSync(dir).length, 1, 'atomic replace leaves exactly one pin');
});

test('corrupt pin record prompts as changed without a readable old fingerprint', async (t) => {
  const dir = fixture(t);
  await verifySshHost(dir, PEER, KEY_A, async () => true, () => true);
  const [pinFile] = fs.readdirSync(dir);
  fs.writeFileSync(path.join(dir, pinFile), 'garbage');
  const seen = [];
  const ok = await verifySshHost(dir, PEER, KEY_A,
    async (fp, kind, previous) => { seen.push([kind, previous]); return true; }, () => true);
  assert.equal(ok, true);
  assert.deepEqual(seen, [['changed', null]]);
  assert.equal(fs.readFileSync(path.join(dir, pinFile), 'utf8').startsWith('SHA256:'), true);
});

test('revoked grant after confirm leaves no pin', async (t) => {
  const dir = fixture(t);
  let live = true;
  const ok = await verifySshHost(dir, PEER, KEY_A, async () => { live = false; return true; }, () => live);
  assert.equal(ok, false);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('revoked grant during re-pin keeps the original pin', async (t) => {
  const dir = fixture(t);
  await verifySshHost(dir, PEER, KEY_A, async () => true, () => true);
  const [pinFile] = fs.readdirSync(dir);
  const before = fs.readFileSync(path.join(dir, pinFile), 'utf8');
  let live = true;
  const ok = await verifySshHost(dir, PEER, KEY_B,
    async () => { live = false; return true; }, () => live);
  assert.equal(ok, false);
  assert.equal(fs.readFileSync(path.join(dir, pinFile), 'utf8'), before, 'pin not replaced');
  assert.equal(fs.readdirSync(dir).length, 1, 'no stray temp files');
});

test('first-pin race with a different key is never silently accepted', async (t) => {
  const dir = fixture(t);
  // Simulate losing the wx-create race to a DIFFERENT pin by pre-creating
  // the file between the read and the write: easiest deterministic proxy is
  // a pin for KEY_B written first — KEY_A must then be a 'changed' prompt,
  // never a silent pass.
  await verifySshHost(dir, PEER, KEY_B, async () => true, () => true);
  let prompts = 0;
  const ok = await verifySshHost(dir, PEER, KEY_A,
    async () => { prompts += 1; return false; }, () => true);
  assert.equal(ok, false);
  assert.equal(prompts, 1, 'mismatch always reaches the user, never silent');
});

test('canUse false before connect refuses without prompting', async (t) => {
  const dir = fixture(t);
  let confirms = 0;
  assert.equal(await verifySshHost(dir, PEER, KEY_A,
    async () => { confirms += 1; return true; }, () => false), false);
  assert.equal(confirms, 0);
});

test('canUse false on a matching pin still refuses', async (t) => {
  const dir = fixture(t);
  await verifySshHost(dir, PEER, KEY_A, async () => true, () => true);
  assert.equal(await verifySshHost(dir, PEER, KEY_A, async () => true, () => false), false);
});
