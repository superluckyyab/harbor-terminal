'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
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
    const file = path.join(dir, 'index.v1.json');
    const original = '{"version":2}';
    await fsp.writeFile(file, original, { mode: 0o600 });
    const state = await store.getState('host');
    assert.ok(state.warnings.some((item) => item.name === 'index.v1'));
    await assert.rejects(store.edit('host', { op: 'builtin', enabled: false }), /index is corrupt/);
    assert.equal(await fsp.readFile(file, 'utf8'), original);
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
