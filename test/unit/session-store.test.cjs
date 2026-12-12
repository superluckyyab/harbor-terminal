'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createSessionStore, SESSION_STORE_MAX_BYTES } = require('../../src/core/storage/sessions.cjs');

function tempFile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harbor-session-store-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  return path.join(dir, 'sessions.v1.json');
}

const sshProfile = (host, extra = {}) => Object.assign(Object.create(null), {
  protocol: 'ssh', host, user: 'dev', port: '22', sshClient: 'builtin',
  terminalType: 'xterm-256color', encoding: 'utf8', system: 'auto', ...extra,
});

test('missing Session store returns empty state without creating a file', async (t) => {
  const file = tempFile(t);
  const store = createSessionStore(file);
  assert.deepEqual(await store.read(), { exists: false, profiles: Object.create(null), recent: [] });
  assert.equal(fs.existsSync(file), false);
});

test('write/read roundtrip is sanitized, schema-shaped, and owner-only', async (t) => {
  const file = tempFile(t);
  const store = createSessionStore(file);
  const profiles = Object.create(null);
  profiles.Server = sshProfile('example.test', {
    label: 'Production', group: 'Work', description: 'endpoint only',
    password: 'never persisted', privateKey: 'never persisted', responses: ['never persisted'],
  });
  profiles['__proto__'] = sshProfile('proto.test');
  const written = await store.write({
    version: 1,
    profiles,
    password: 'top-level secret is not in the schema',
    recent: [{
      title: 'Server',
      prof: sshProfile('example.test', {
        password: 'never persisted', terminalOutput: 'never persisted',
      }),
      entryId: 'onekey_123',
      responses: ['never persisted'],
    }],
  });
  assert.equal(written.exists, true);
  assert.equal(written.profiles.Server.host, 'example.test');
  assert.equal(Object.hasOwn(written.profiles, '__proto__'), true);
  assert.equal(Object.getPrototypeOf(written.profiles), null);

  const disk = fs.readFileSync(file, 'utf8');
  assert.equal(disk.includes('never persisted'), false);
  assert.equal(disk.includes('top-level secret'), false);
  assert.equal(disk.includes('terminalOutput'), false);
  assert.equal(disk.includes('responses'), false);
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);

  const loaded = await createSessionStore(file).read();
  assert.equal(loaded.exists, true);
  assert.deepEqual(loaded.profiles.Server, sshProfile('example.test', {
    label: 'Production', group: 'Work', description: 'endpoint only',
  }));
  assert.deepEqual(loaded.recent, [{
    title: 'Server',
    prof: sshProfile('example.test'),
    entryId: 'onekey_123',
  }]);
  assert.equal(fs.readdirSync(path.dirname(file)).some((name) => name.endsWith('.tmp')), false);
});

test('recent rows are bounded and invalid ids or endpoint secrets are dropped', async (t) => {
  const file = tempFile(t);
  const store = createSessionStore(file);
  const recent = [
    { title: 'Keep', prof: { protocol: 'ssh', host: 'keep.test', password: 'secret' }, entryId: 'abc-123' },
    null,
    { title: 'Bad id', prof: { protocol: 'ssh', host: 'bad.test' }, entryId: '../escape' },
    ...Array.from({ length: 20 }, (_, i) => ({
      title: `Extra ${i}`, prof: { protocol: 'tcp', host: `x${i}.test`, port: '23' },
    })),
  ];
  const written = await store.write({ version: 1, profiles: Object.create(null), recent });
  assert.equal(written.recent.length, 16);
  assert.equal(written.recent[0].entryId, 'abc-123');
  assert.equal(Object.hasOwn(written.recent[1], 'entryId'), false);
  assert.equal(JSON.stringify(written).includes('secret'), false);
});

test('write is serialized and malformed state is rejected before touching disk', async (t) => {
  const file = tempFile(t);
  const store = createSessionStore(file);
  await assert.rejects(() => store.write({ version: 2, profiles: {}, recent: [] }), /not recognized/);
  await assert.rejects(() => store.write({ version: 1, profiles: [], recent: [] }), /not recognized/);
  assert.equal(fs.existsSync(file), false);

  const first = Object.create(null);
  first.One = sshProfile('one.test');
  const second = Object.create(null);
  second.Two = sshProfile('two.test');
  await Promise.all([
    store.write({ version: 1, profiles: first, recent: [] }),
    store.write({ version: 1, profiles: second, recent: [] }),
  ]);
  const loaded = await store.read();
  assert.equal(Object.keys(loaded.profiles).length, 1);
  assert.equal(loaded.profiles.Two.host, 'two.test', 'last serialized write wins');
});

test('corrupt or wrong-shape store is rejected and never overwritten by a write', async (t) => {
  for (const bad of [
    '{not json',
    '{"version":2,"profiles":{},"recent":[]}',
    '{"version":1,"profiles":[],"recent":[]}',
  ]) {
    const file = tempFile(t);
    fs.writeFileSync(file, bad, { mode: 0o600 });
    const store = createSessionStore(file);
    await assert.rejects(() => store.read(), /not recognized/);
    await assert.rejects(
      () => store.write({ version: 1, profiles: Object.create(null), recent: [] }),
      /not recognized/);
    assert.equal(fs.readFileSync(file, 'utf8'), bad, 'corrupt bytes remain intact');
  }
});

test('oversized store file is rejected', async (t) => {
  const file = tempFile(t);
  fs.writeFileSync(file, ' '.repeat(SESSION_STORE_MAX_BYTES + 1), { mode: 0o600 });
  const store = createSessionStore(file);
  await assert.rejects(() => store.read(), /not recognized/);
});

test('ownership revocation before commit leaves no file or temp debris', async (t) => {
  const file = tempFile(t);
  const store = createSessionStore(file);
  await assert.rejects(
    () => store.write({ version: 1, profiles: Object.create(null), recent: [] }, () => false),
    /ownership/i);
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.readdirSync(path.dirname(file)).some((name) => name.endsWith('.tmp')), false);
});
