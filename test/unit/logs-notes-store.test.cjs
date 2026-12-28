'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {
  createLogNotesStore, validSetName, MAX_RULES, MAX_SETS, MAX_BYTES,
} = require('../../src/core/logs/notes-store.cjs');

function rule(over = {}) {
  return {
    pattern: '^service (\\S+) ready$',
    note: '服务 $1 已就绪',
    color: 'green',
    ...over,
  };
}

async function withStore(run) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'harbor-log-notes-'));
  const store = createLogNotesStore({ dir });
  try { await run({ dir, store }); }
  finally {
    store.close();
    await fsp.rm(dir, { recursive: true, force: true });
  }
}

test('set names are Unicode-safe and reject Windows reserved names', () => {
  assert.equal(validSetName('home_logs-2'), true);
  assert.equal(validSetName('日志-一'), true);
  assert.equal(validSetName('CON'), false);
  assert.equal(validSetName('lpt9'), false);
  assert.equal(validSetName(`overlay-${'a'.repeat(32)}`), false);
  assert.equal(validSetName('../escape'), false);
  assert.equal(validSetName(''), false);
});

test('note sets and per-host active preferences persist with private atomic files', async () => {
  await withStore(async ({ dir, store }) => {
    await store.createSet('custom');
    await store.edit('ssh://alice@host-a:22', { op: 'set-use', name: 'custom' });
    await store.edit('ssh://alice@host-a:22', { op: 'builtin', enabled: false });
    const added = await store.edit('ssh://alice@host-a:22', { op: 'note-add', rule: rule() });
    assert.equal(added.ok, true);
    assert.match(added.rule.id, /^note-[0-9a-f]{20}$/);
    assert.equal((await store.getState('ssh://alice@host-a:22')).set, 'custom');
    assert.equal((await store.getState('ssh://alice@host-a:22')).builtin, false);
    assert.equal((await store.getState('ssh://bob@host-b:22')).set, null);
    const setFile = path.join(dir, 'custom.json');
    assert.deepEqual(await store.readSet('custom'), { version: 1, rules: [added.rule] });
    // Windows has no POSIX permission bits: every file reports 0o666 there,
    // and the privacy of the note files rests on the user profile ACLs.
    const expectedMode = process.platform === 'win32' ? 0o666 : 0o600;
    assert.equal((await fsp.stat(setFile)).mode & 0o777, expectedMode);
    assert.equal((await fsp.stat(path.join(dir, 'index.v1.json'))).mode & 0o777, expectedMode);
  });
});

test('note edits update and remove by id; no active set lazily creates default', async () => {
  await withStore(async ({ store }) => {
    const endpoint = 'ssh://host-c:22';
    const first = await store.edit(endpoint, { op: 'note-add', rule: rule({ app: 'sshd*' }) });
    assert.equal((await store.getState(endpoint)).set, 'default');
    const updated = await store.edit(endpoint, {
      op: 'note-update', ruleId: first.rule.id, fields: { enabled: false, priority: 500 },
    });
    assert.equal(updated.rule.enabled, false);
    assert.equal(updated.rule.priority, 500);
    const removed = await store.edit(endpoint, { op: 'note-remove', ruleId: first.rule.id });
    assert.equal(removed.ruleId, first.rule.id);
    assert.deepEqual((await store.readSet('default')).rules, []);
    await assert.rejects(store.edit(endpoint, {
      op: 'note-update', ruleId: first.rule.id, fields: { id: 'other' },
    }), /unknown note rule/);
  });
});

test('agent note edits recheck ownership immediately before atomic commit', async () => {
  await withStore(async ({ store }) => {
    let owns = false;
    await assert.rejects(store.edit('host', { op: 'set-create', name: 'blocked' }, () => owns),
      /edit was revoked/);
    assert.equal(await store.readSet('blocked'), null);
    await store.createSet('available');
    await assert.rejects(store.edit('host', { op: 'set-use', name: 'available' }, () => owns),
      /edit was revoked/);
    assert.equal((await store.getState('host')).set, null);

    let checks = 0;
    await assert.rejects(store.edit('new-host', {
      op: 'note-add', rule: rule(),
    }, () => ++checks === 1), /edit was revoked/);
    assert.equal(await store.readSet('default'), null, 'revocation cleans up a newly staged default set');
    assert.equal((await store.getState('new-host')).set, null);
  });
});

test('set deletion clears active selection for every saved endpoint', async () => {
  await withStore(async ({ store }) => {
    await store.createSet('shared');
    await store.edit('host-1', { op: 'set-use', name: 'shared' });
    await store.edit('host-2', { op: 'set-use', name: 'shared' });
    assert.equal((await store.removeSet('shared')).ok, true);
    assert.equal((await store.getState('host-1')).set, null);
    assert.equal((await store.getState('host-2')).set, null);
    assert.equal(await store.readSet('shared'), null);
  });
});

test('renaming a shared set preserves host preferences, rules and exact bytes across reopen', async () => {
  await withStore(async ({ dir, store }) => {
    const first = 'ssh://alice@host-a:22';
    const second = 'ssh://bob@host-b:22';
    const unrelated = 'ssh://carol@host-c:22';
    await store.createSet('shared');
    await store.edit(first, { op: 'set-use', name: 'shared' });
    await store.edit(first, { op: 'builtin', enabled: false });
    await store.edit(second, { op: 'set-use', name: 'shared' });
    await store.edit(second, { op: 'builtin', enabled: true });
    const added = await store.edit(first, { op: 'note-add', rule: rule() });
    const sourceFile = path.join(dir, 'shared.json');
    const originalBytes = await fsp.readFile(sourceFile);

    assert.deepEqual(await store.renameSet(first, 'shared', 'shared'), { ok: true, name: 'shared' });
    assert.deepEqual(await store.renameSet(first, 'shared', 'renamed'), { ok: true, name: 'renamed' });
    assert.deepEqual(await fsp.readFile(path.join(dir, 'renamed.json')), originalBytes);
    const expectedMode = process.platform === 'win32' ? 0o666 : 0o600;
    assert.equal((await fsp.stat(path.join(dir, 'renamed.json'))).mode & 0o777, expectedMode);
    assert.equal(await fsp.readFile(sourceFile).then(() => true, () => false), false);
    assert.deepEqual((await store.readSet('renamed')).rules, [added.rule]);
    assert.deepEqual(await store.getState(first).then(({ set, builtin }) => ({ set, builtin })),
      { set: 'renamed', builtin: false });
    assert.deepEqual(await store.getState(second).then(({ set, builtin }) => ({ set, builtin })),
      { set: 'renamed', builtin: true });
    assert.deepEqual(await store.getState(unrelated).then(({ set, builtin }) => ({ set, builtin })),
      { set: null, builtin: true });

    store.close();
    const reopened = createLogNotesStore({ dir });
    try {
      assert.deepEqual((await reopened.readSet('renamed')).rules, [added.rule]);
      assert.equal((await reopened.getState(first)).set, 'renamed');
      assert.equal((await reopened.getState(second)).set, 'renamed');
      assert.equal((await reopened.getState(unrelated)).set, null);
    } finally { reopened.close(); }
  });
});

test('rename rejects invalid, stale, occupied and revoked operations without disturbing files', async () => {
  await withStore(async ({ dir, store }) => {
    const endpoint = 'rename-host';
    await store.createSet('source');
    await store.edit(endpoint, { op: 'set-use', name: 'source' });
    await store.createSet('Taken');
    await assert.rejects(store.createSet('taken'), /already exists/);
    await store.createSet('corrupt');
    await fsp.writeFile(path.join(dir, 'corrupt.json'), '{not json', { mode: 0o600 });
    await store.list();
    const sourceBytes = await fsp.readFile(path.join(dir, 'source.json'));
    const takenBytes = await fsp.readFile(path.join(dir, 'Taken.json'));
    const corruptBytes = await fsp.readFile(path.join(dir, 'corrupt.json'));

    for (const destination of ['../escape', 'Taken', 'taken', 'corrupt']) {
      await assert.rejects(store.renameSet(endpoint, 'source', destination));
    }
    await assert.rejects(store.renameSet(endpoint, 'corrupt', 'fresh-corrupt'), /corrupt/);
    await assert.rejects(store.renameSet(endpoint, '../source', 'fresh'), /invalid note set name/);
    await assert.rejects(store.renameSet('stale-host', 'source', 'fresh'), /no longer active/);
    let ownsChecks = 0;
    await assert.rejects(store.renameSet(endpoint, 'source', 'fresh', () => ++ownsChecks === 1),
      /revoked/);
    assert.equal(ownsChecks, 2, 'ownership is rechecked at the atomic index commit after staging');
    assert.deepEqual(await fsp.readFile(path.join(dir, 'source.json')), sourceBytes);
    assert.deepEqual(await fsp.readFile(path.join(dir, 'Taken.json')), takenBytes);
    assert.deepEqual(await fsp.readFile(path.join(dir, 'corrupt.json')), corruptBytes);
    assert.equal(await fsp.readFile(path.join(dir, 'fresh.json')).then(() => true, () => false), false);
    assert.equal(await fsp.readFile(path.join(dir, 'fresh-corrupt.json')).then(() => true, () => false), false);
    assert.equal((await store.getState(endpoint)).set, 'source');
    let checks = 0;
    const externalBytes = Buffer.concat([sourceBytes, Buffer.from('\nexternal edit')]);
    await assert.rejects(store.renameSet(endpoint, 'source', 'external-edit', () => {
      checks += 1;
      if (checks === 2) fs.writeFileSync(path.join(dir, 'source.json'), externalBytes);
      return true;
    }), /changed during rename/);
    assert.deepEqual(await fsp.readFile(path.join(dir, 'source.json')), externalBytes);
    assert.equal(await fsp.readFile(path.join(dir, 'external-edit.json')).then(() => true, () => false), false);
    assert.equal((await store.getState(endpoint)).set, 'source');
  });
});

test('internal overlay files are ignored and cannot be a rename target while real warnings remain', async () => {
  await withStore(async ({ dir, store }) => {
    const endpoint = 'overlay-host';
    const overlayName = `overlay-${'a'.repeat(32)}`;
    const overlayFile = path.join(dir, `${overlayName}.json`);
    const overlayBytes = JSON.stringify({ version: 1, entries: {} });
    await fsp.writeFile(overlayFile, overlayBytes, { mode: 0o600 });
    await fsp.writeFile(path.join(dir, 'broken.json'), '{bad notes');
    await store.createSet('source');
    await store.edit(endpoint, { op: 'set-use', name: 'source' });

    const state = await store.list();
    assert.equal(state.sets.some((set) => set.name === overlayName), false);
    assert.equal(state.warnings.some((item) => item.name === overlayName), false);
    assert.ok(state.warnings.some((item) => item.name === 'broken' && item.message));
    await assert.rejects(store.renameSet(endpoint, 'source', overlayName), /invalid note set name/);
    assert.equal(await fsp.readFile(overlayFile, 'utf8'), overlayBytes);
  });
});

test('corrupt sets warn and refuse edits without overwriting source bytes', async () => {
  await withStore(async ({ dir, store }) => {
    const file = path.join(dir, 'default.json');
    const original = '{not json';
    await fsp.writeFile(file, original, { mode: 0o600 });
    const state = await store.list();
    assert.equal(state.sets.find((set) => set.name === 'default').broken, true);
    assert.ok(state.warnings.some((item) => item.name === 'default'));
    await assert.rejects(store.edit('host', { op: 'note-add', rule: rule() }), /corrupt/);
    assert.equal(await fsp.readFile(file, 'utf8'), original);
  });
});

test('corrupt index warns and blocks writes instead of replacing it', async () => {
  await withStore(async ({ dir, store }) => {
    await store.createSet('active');
    await store.edit('host', { op: 'set-use', name: 'active' });
    const setFile = path.join(dir, 'active.json');
    const setBytes = await fsp.readFile(setFile);
    const file = path.join(dir, 'index.v1.json');
    const original = '{"version":2}';
    await fsp.writeFile(file, original, { mode: 0o600 });
    const state = await store.getState('host');
    assert.ok(state.warnings.some((item) => item.name === 'index.v1'));
    await assert.rejects(store.edit('host', { op: 'builtin', enabled: false }), /index is corrupt/);
    await assert.rejects(store.renameSet('host', 'active', 'renamed'), /index is corrupt/);
    assert.equal(await fsp.readFile(file, 'utf8'), original);
    assert.deepEqual(await fsp.readFile(setFile), setBytes);
    assert.equal(await fsp.readFile(path.join(dir, 'renamed.json')).then(() => true, () => false), false);
  });
});

test('store reuses the highlight ReDoS probe before saving user patterns', async () => {
  await withStore(async ({ store }) => {
    await store.createSet('guarded');
    await store.edit('host', { op: 'set-use', name: 'guarded' });
    await assert.rejects(store.edit('host', {
      op: 'note-add', rule: rule({ pattern: '(a+)+$' }),
    }), /unsafe pattern/);
    assert.deepEqual((await store.readSet('guarded')).rules, []);
  });
});

test('oversized set files are bounded, warned, and left untouched', async () => {
  await withStore(async ({ dir, store }) => {
    const file = path.join(dir, 'large.json');
    const bytes = 'x'.repeat(MAX_BYTES + 1);
    await fsp.writeFile(file, bytes, { mode: 0o600 });
    const state = await store.list();
    assert.equal(state.sets.find((set) => set.name === 'large').broken, true);
    await assert.rejects(store.readSet('large'), /corrupt/);
    assert.equal((await fsp.stat(file)).size, MAX_BYTES + 1);
  });
});

test('limits enforce the maximum number of sets, rules and serialized bytes', async () => {
  await withStore(async ({ store }) => {
    for (let i = 0; i < MAX_SETS; i += 1) await store.createSet(`set-${i}`);
    await assert.rejects(store.createSet('last'), /maximum of 32/);
    await store.edit('host', { op: 'set-use', name: 'set-0' });
    for (let i = 0; i < MAX_RULES; i += 1) {
      await store.edit('host', { op: 'note-add', rule: rule({ note: `rule ${i}` }) });
    }
    await assert.rejects(store.edit('host', { op: 'note-add', rule: rule() }), /maximum of 200/);
    assert.equal((await store.renameSet('host', 'set-0', 'renamed-0')).ok, true);
    assert.equal((await store.list()).sets.length, MAX_SETS, 'renaming uses no extra set slot');
    assert.equal((await store.readSet('renamed-0')).rules.length, MAX_RULES);
    assert.ok(MAX_BYTES >= 256 * 1024);
  });
});

test('filesystem watch reloads changed note sets and close disposes watcher', async () => {
  await withStore(async ({ dir }) => {
    let changed = 0;
    const watched = createLogNotesStore({ dir, onChanged: () => { changed += 1; } });
    await watched.createSet('watched');
    await watched.watch();
    changed = 0;
    await fsp.writeFile(path.join(dir, 'watched.json'), JSON.stringify({
      version: 1, rules: [rule({ id: 'external' })],
    }));
    for (let i = 0; i < 30 && changed === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(changed > 0);
    assert.equal((await watched.readSet('watched')).rules[0].id, 'external');
    watched.close();
  });
});
