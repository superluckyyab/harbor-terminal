'use strict';

// OneKey credential vault: atomic file store, encrypted rows (toy reversible
// crypto — a *shape* test, not an encryption claim), ownership/revision
// guards, and exact-match answer rules.

const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createOneKeyStore } = require('../../src/core/storage/onekey.cjs');

// Toy crypto: reversible base64 with a marker so tests can spot plaintext.
const toyCrypto = (hold = {}) => ({
  encrypt: async (s) => {
    if (hold.encrypt) await hold.encrypt;
    return Buffer.concat([Buffer.from('ENC:'), Buffer.from(s, 'utf8')]);
  },
  decrypt: async (b) => {
    if (hold.decrypt) await hold.decrypt;
    const s = b.toString('utf8');
    if (!s.startsWith('ENC:')) throw new Error('toy decrypt failure');
    return s.slice(4);
  },
});

function tmpStore(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ht-onekey-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  return path.join(dir, 'onekeys.v1.json');
}

const storeWith = (entry) => ({
  version: 1,
  entries: [entry],
  bindings: [],
});
const sshEntry = (id, extra = {}) => ({
  id, kind: 'ssh', name: 'box', user: 'alice', identityFile: '', ...extra,
});

test('absent file → null store, revision 0', async (t) => {
  const s = createOneKeyStore(tmpStore(t), toyCrypto());
  const snap = await s.snapshot();
  assert.equal(snap.revision, 0);
  assert.equal(snap.store, null);
  assert.deepEqual(snap.credentials, []);
});

test('save encrypts password + challenge; snapshots leak neither', async (t) => {
  const file = tmpStore(t);
  const s = createOneKeyStore(file, toyCrypto());
  const id = 'aaaa-1111';
  const snap = await s.save(0, storeWith(sshEntry(id)), [{
    id, password: 'hunter2',
    challenges: [{ id: 'aaaa-1', challenge: 'OTP: ', response: 's3cret ' }],
  }], () => true);
  assert.equal(snap.revision, 1);
  const raw = fs.readFileSync(file, 'utf8');
  assert.ok(!raw.includes('hunter2'));
  assert.ok(!raw.includes('s3cret '));
  assert.ok(raw.includes('OTP: ')); // challenge text is metadata
  assert.equal(snap.credentials.length, 1);
  assert.equal(snap.credentials[0].hasPassword, true);
  assert.deepEqual(snap.credentials[0].challenges, [{ id: 'aaaa-1', challenge: 'OTP: ' }]);

  // A fresh store reconstructs metadata from the vault.
  const s2 = createOneKeyStore(file, toyCrypto());
  const snap2 = await s2.snapshot();
  assert.deepEqual(snap2.credentials, snap.credentials);
  assert.equal(snap2.store.entries[0].name, 'box');
});

test('answers: exact user + password + keyboard prompts; mismatches → null', async (t) => {
  const s = createOneKeyStore(tmpStore(t), toyCrypto());
  const id = 'bbbb-2222';
  await s.save(0, storeWith(sshEntry(id)), [{
    id, password: 'pw',
    challenges: [{ id: 'bbbb-1', challenge: 'Token: ', response: 'tok' }],
  }], () => true);
  assert.deepEqual(await s.answers(id, 'alice', null, () => true), ['pw']);
  assert.deepEqual(
    await s.answers(id, 'alice', [{ prompt: 'Token: ', echo: false }], () => true),
    ['tok']);
  // wrong user (preset requires alice)
  assert.equal(await s.answers(id, 'mallory', null, () => true), null);
  // echo:true prompt, unknown prompt, trailing-space mismatch → null
  assert.equal(await s.answers(id, 'alice', [{ prompt: 'Token: ', echo: true }], () => true), null);
  assert.equal(await s.answers(id, 'alice', [{ prompt: 'Other: ', echo: false }], () => true), null);
  assert.equal(await s.answers(id, 'alice', [{ prompt: 'Token:', echo: false }], () => true), null);
  // duplicate prompts and extra rules not all matched → null
  const dup = [{ prompt: 'Token: ', echo: false }, { prompt: 'Token: ', echo: false }];
  assert.equal(await s.answers(id, 'alice', dup, () => true), null);
  assert.equal(await s.answers('eeee-9999', 'alice', null, () => true), null);
});

test('reveal returns stored password once; ownership revoke during decrypt fails', async (t) => {
  const s = createOneKeyStore(tmpStore(t), toyCrypto());
  const id = 'cccc-3333';
  const snap = await s.save(0, storeWith(sshEntry(id)), [{ id, password: 'pw9' }], () => true);
  assert.equal(await s.reveal(snap.revision, id, () => true), 'pw9');
  let owned = true;
  let release;
  const gate = new Promise((r) => { release = r; });
  const s2 = createOneKeyStore(tmpStore(t), toyCrypto({ decrypt: gate }));
  await s2.save(0, storeWith(sshEntry(id)), [{ id, password: 'x' }], () => true);
  const p = s2.reveal(1, id, () => owned);
  await new Promise((r) => setImmediate(r));
  owned = false;
  release();
  await assert.rejects(p, /changed|denied|store/i);
});

test('save revoked during held encrypt leaves file and revision untouched', async (t) => {
  const file = tmpStore(t);
  let owned = true;
  let release;
  const gate = new Promise((r) => { release = r; });
  const s = createOneKeyStore(file, toyCrypto({ encrypt: gate }));
  const p = s.save(0, storeWith(sshEntry('d1')), [{ id: 'd1', password: 'pw' }], () => owned);
  await new Promise((r) => setImmediate(r));
  owned = false;
  release();
  await assert.rejects(p, /changed|denied|ownership/i);
  assert.equal(fs.existsSync(file), false); // temp cleaned up, never committed
  const snap = await s.snapshot();
  assert.equal(snap.revision, 0);
  assert.equal(fs.readdirSync(path.dirname(file)).filter((f) => f.endsWith('.tmp')).length, 0);
});

test('clear + delete persist; stale revision rejected', async (t) => {
  const file = tmpStore(t);
  const s = createOneKeyStore(file, toyCrypto());
  const id = 'eeee-4444';
  const snap = await s.save(0, storeWith(sshEntry(id)), [{ id, password: 'pw' }], () => true);
  await assert.rejects(s.save(0, storeWith(sshEntry(id)), [], () => true));
  const snap2 = await s.save(snap.revision, storeWith(sshEntry(id)),
    [{ id, password: null }], () => true);
  assert.equal(snap2.credentials.length, 0);
  const s2 = createOneKeyStore(file, toyCrypto());
  assert.equal((await s2.snapshot()).credentials.length, 0);
  // removing the entry drops its secrets row
  const snap3 = await s2.save((await s2.snapshot()).revision, { version: 1, entries: [], bindings: [] }, [], () => true);
  assert.deepEqual(snap3.store.entries, []);
});

test('unavailable encryption fails closed but metadata-only save works', async (t) => {
  const file = tmpStore(t);
  const s = createOneKeyStore(file, toyCrypto());
  const id = 'ffff-5555';
  await s.save(0, storeWith(sshEntry(id)), [{ id, password: 'pw' }], () => true);
  const failing = createOneKeyStore(file, {
    encrypt: async () => { throw new Error('OS credential storage is unavailable'); },
    decrypt: async () => { throw new Error('no'); },
  });
  await assert.rejects(
    failing.save(0, storeWith(sshEntry(id)), [{ id, password: 'new' }], () => true),
    /unavailable|credential|storage/i);
  // existing vault not clobbered; original password survives
  assert.deepEqual(await s.answers(id, 'alice', null, () => true), ['pw']);
  // metadata-only edit (untouched credentials) needs no crypto
  const f2 = createOneKeyStore(file, {
    encrypt: async () => { throw new Error('OS credential storage is unavailable'); },
    decrypt: async () => { throw new Error('no'); },
  });
  const snap = await f2.save(0, storeWith(sshEntry(id, { name: 'box2' })), [], () => true);
  assert.equal(snap.store.entries[0].name, 'box2');
  assert.equal(snap.credentials[0].hasPassword, true);
});

test('corrupt vault: load rejection is sticky — saves never overwrite it', async (t) => {
  const file = tmpStore(t);
  const bad = '{"version":1,"store":{"version":1},"secrets":[{"id":9}]}';
  fs.writeFileSync(file, bad);
  const s = createOneKeyStore(file, toyCrypto());
  await assert.rejects(s.snapshot(), /vault|recognized/i);
  await assert.rejects(s.snapshot(), /vault|recognized/i); // same rejected load
  await assert.rejects(
    s.save(0, storeWith(sshEntry('aaaa-1')), [], () => true),
    /vault|recognized/i);
  assert.equal(fs.readFileSync(file, 'utf8'), bad); // original bytes intact
});

test('concurrent loads share initialization on an existing vault', async (t) => {
  const file = tmpStore(t);
  const s = createOneKeyStore(file, toyCrypto());
  const id = 'aaaa-7777';
  await s.save(0, storeWith(sshEntry(id)), [{ id, password: 'pw' }], () => true);
  const s2 = createOneKeyStore(file, toyCrypto());
  const [a, b] = await Promise.all([s2.snapshot(), s2.snapshot()]);
  assert.equal(a.revision, b.revision);
  assert.ok(a.store !== null);
  assert.deepEqual(a.credentials, b.credentials);
});
