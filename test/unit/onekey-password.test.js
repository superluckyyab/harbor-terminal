'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  emptyStore, sanitizeStore,
} = require('../../src/core/storage/onekey-model.cjs');
const {
  createPasswordVault, findPasswordBinding, findBoundEndpointUsers, passwordFingerprint,
  createPasswordChoiceAttempt,
} = require('../../src/core/storage/onekey-password.cjs');
const { createOneKeyStore } = require('../../src/core/storage/onekey.cjs');

function fakeVault() {
  let revision = 1;
  let store = emptyStore();
  const passwords = new Map();
  return {
    writes: 0,
    async snapshot() {
      return {
        revision, store: structuredClone(store),
        credentials: store.entries.map((entry) => ({
          id: entry.id, hasPassword: passwords.has(entry.id),
        })),
      };
    },
    async save(expected, next, edits, owns = () => true) {
      if (!owns() || expected !== revision) throw new Error('stale vault write');
      store = sanitizeStore(next);
      for (const edit of edits) passwords.set(edit.id, edit.password);
      revision += 1;
      this.writes += 1;
      return this.snapshot();
    },
    async answers(id, username, _prompts, owns = () => true) {
      const entry = store.entries.find((row) => row.id === id && row.kind === 'ssh');
      if (!owns() || !entry || (entry.user && entry.user !== username) || !passwords.has(id)) return null;
      return [passwords.get(id)];
    },
  };
}

const ssh = {
  protocol: 'ssh', user: 'alice', host: 'host.example', port: 22,
  jumpUser: 'relay', jumpHost: 'jump.example', jumpPort: 2222,
};

test('manual SSH password is stored encrypted by the vault and survives a fresh binding lookup', async () => {
  const vault = fakeVault();
  const manager = createPasswordVault({ store: vault, owns: () => true });
  const id = await manager.save(ssh, 'secret');
  const reopened = await vault.snapshot();
  assert.equal(findPasswordBinding(reopened, ssh), id);
  assert.equal(reopened.store.entries[0].name, 'alice@host.example:22 via relay@jump.example:2222');
  assert.equal(reopened.store.entries[0].user, 'alice');
  assert.equal(JSON.stringify(reopened.store).includes('secret'), false);
  assert.deepEqual(await vault.answers(id, 'alice', null), ['secret']);
  assert.notEqual(passwordFingerprint(ssh), null);
});

test('real OneKey store saves an encrypted endpoint binding that reopens and answers', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harbor-password-binding-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'onekeys.v1.json');
  const crypto = {
    encrypt: async (secret) => Buffer.from(`encrypted:${secret}`, 'utf8'),
    decrypt: async (cipher) => {
      const text = cipher.toString('utf8');
      if (!text.startsWith('encrypted:')) throw new Error('bad test ciphertext');
      return text.slice('encrypted:'.length);
    },
  };
  const firstStore = createOneKeyStore(file, crypto);
  const vault = createPasswordVault({ store: firstStore, owns: () => true });
  const id = await vault.save(ssh, 'private-password');
  const raw = fs.readFileSync(file, 'utf8');
  assert.equal(raw.includes('private-password'), false);

  const reopened = createOneKeyStore(file, crypto);
  const snapshot = await reopened.snapshot();
  assert.equal(findPasswordBinding(snapshot, ssh), id);
  assert.equal(findPasswordBinding(snapshot, { ...ssh, host: 'other.example' }), null);
  assert.deepEqual(await reopened.answers(id, 'alice', null, () => true), ['private-password']);
});

test('deterministic endpoint bindings separate SSH user and jump, leaving Serial to its own picker', async () => {
  const vault = fakeVault();
  const manager = createPasswordVault({ store: vault, owns: () => true });
  const first = await manager.save(ssh, 'first');
  const other = await manager.save({ ...ssh, user: 'bob' }, 'second');
  const jump = await manager.save({ ...ssh, jumpUser: 'other' }, 'third');
  const serial = await manager.save({ protocol: 'serial', path: 'COM5' }, 'fourth');
  const snap = await vault.snapshot();
  assert.equal(new Set([first, other, jump]).size, 3);
  assert.equal(findPasswordBinding(snap, ssh), first);
  assert.equal(findPasswordBinding(snap, { ...ssh, user: 'bob' }), other);
  assert.equal(findPasswordBinding(snap, { ...ssh, jumpUser: 'other' }), jump);
  assert.equal(findPasswordBinding(snap, { protocol: 'serial', path: 'COM5' }), serial);
  assert.equal(serial, null);
});

test('saving again for the same endpoint refreshes the bound entry instead of duplicating it', async () => {
  const vault = fakeVault();
  const manager = createPasswordVault({ store: vault, owns: () => true });
  const first = await manager.save(ssh, 'secret-one');
  const again = await manager.save(ssh, 'secret-two');
  const snap = await vault.snapshot();
  assert.equal(again, first);
  assert.equal(snap.store.entries.length, 1, 'no duplicate entry accumulates');
  assert.equal(snap.store.entries[0].name, 'alice@host.example:22 via relay@jump.example:2222');
  assert.equal(findPasswordBinding(snap, ssh), first);
  assert.deepEqual(await vault.answers(first, 'alice', null), ['secret-two']);
  // A credential for another user on the same host is a distinct endpoint and
  // still gets its own entry.
  const other = await manager.save({ ...ssh, user: 'bob' }, 'secret-bob');
  assert.notEqual(other, first);
  assert.equal((await vault.snapshot()).store.entries.length, 2);
});

test('bound endpoint users finds only sign-ins whose binding matches the host', async () => {
  const vault = fakeVault();
  const manager = createPasswordVault({ store: vault, owns: () => true });
  await manager.save(ssh, 'secret');
  const snap = await vault.snapshot();
  // The lookup endpoint has no user yet — exactly what an empty username field produces.
  const anonymous = { ...ssh, user: '' };
  assert.deepEqual(findBoundEndpointUsers(snap, anonymous), ['alice']);
  assert.deepEqual(findBoundEndpointUsers(snap, { ...anonymous, host: 'other.example' }), []);
  assert.deepEqual(findBoundEndpointUsers(snap, { ...anonymous, port: 2222 }), []);
  assert.deepEqual(findBoundEndpointUsers(snap, { ...anonymous, protocol: 'tcp' }), []);

  // A second user on the same host makes the sign-in ambiguous.
  await manager.save({ ...ssh, user: 'bob' }, 'secret-bob');
  assert.deepEqual(findBoundEndpointUsers(await vault.snapshot(), anonymous).sort(), ['alice', 'bob']);
});

test('selected OneKey binds by ID without replacing its saved credential', async () => {
  const vault = fakeVault();
  const manager = createPasswordVault({ store: vault, owns: () => true });
  const id = await manager.save(ssh, 'original');
  assert.equal(await manager.bind({ ...ssh, host: 'second.example' }, id), id);
  const snap = await vault.snapshot();
  assert.equal(vault.writes, 2);
  assert.deepEqual(await vault.answers(id, 'alice', null), ['original']);
  assert.equal(findPasswordBinding(snap, { ...ssh, host: 'second.example' }), id);
});

test('a rejected SSH attempt discards its remembered password before ready', async () => {
  const vault = fakeVault();
  const manager = createPasswordVault({ store: vault, owns: () => true });
  const attempt = createPasswordChoiceAttempt((choice) =>
    manager.save(ssh, choice.password.toString('utf8')));
  attempt.select({ kind: 'manual', password: 'rejected', remember: true });
  attempt.reject();
  assert.equal(await attempt.ready(), undefined);
  assert.equal((await vault.snapshot()).credentials.length, 0);
});

test('successful auth saves only the chosen manual password; stale ownership fails open', async () => {
  const vault = fakeVault();
  let owns = true;
  const manager = createPasswordVault({ store: vault, owns: () => owns });
  const attempt = createPasswordChoiceAttempt((choice) =>
    manager.save(ssh, choice.password.toString('utf8')));
  attempt.select({ kind: 'manual', password: 'accepted', remember: true });
  const id = await attempt.ready();
  assert.equal(findPasswordBinding(await vault.snapshot(), ssh), id);
  owns = false;
  assert.equal(await manager.save({ ...ssh, host: 'late.example' }, 'late'), null);
});
