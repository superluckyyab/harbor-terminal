'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { DEFAULT_RULES } = require('../../src/core/terminal/highlight-engine.cjs');
const { createHighlightStore, probePattern } = require('../../src/core/terminal/highlight-store.cjs');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'harbor-highlight-store-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const dir = path.join(root, 'highlight');
  return { root, dir, userFile: path.join(dir, 'rules.json'), dshFile: path.join(dir, 'dsh-rules.v1.json') };
}

function addRule(pattern = 'CUSTOM', priority) {
  return {
    op: 'rule-add',
    rule: { pattern, fg: 'cyan', ...(priority === undefined ? {} : { priority }) },
  };
}

function closeWithTest(store, t) {
  t.after(() => store.close());
  return store;
}

test('loads partial user overrides, adds dsh rules, and writes private atomic data', async (t) => {
  const f = fixture(t);
  const store = closeWithTest(createHighlightStore({ dir: f.dir }), t);
  await fsp.mkdir(f.dir, { recursive: true });
  await fsp.writeFile(f.userFile, JSON.stringify([
    { id: 'log-level-error', enabled: false },
    { id: 'my-rule', pattern: 'CUSTOM', fg: 'cyan', priority: 5 },
  ]));
  const loaded = await store.load();
  assert.equal(loaded.rules.find((rule) => rule.id === 'log-level-error').overridden, true);
  assert.equal(loaded.rules.find((rule) => rule.id === 'my-rule').source, 'user');

  const added = await store.edit(addRule());
  assert.match(added.rule.id, /^dsh-[0-9a-f]{8}$/);
  assert.equal(added.rule.priority, 40);
  if (process.platform !== 'win32') assert.equal(fs.statSync(f.dshFile).mode & 0o777, 0o600);
  assert.equal(store.list().rules.find((rule) => rule.id === added.rule.id).source, 'dsh');
  assert.deepEqual(JSON.parse(await fsp.readFile(f.dshFile, 'utf8')).version, 1);
});

test('dsh edits are limited to added rules and priority below built-ins', async (t) => {
  const f = fixture(t);
  const store = closeWithTest(createHighlightStore({ dir: f.dir }), t);
  await fsp.mkdir(f.dir, { recursive: true });
  await fsp.writeFile(f.userFile, JSON.stringify([
    { id: 'user-only', pattern: 'USER', fg: 'blue' },
  ]));
  const { rule } = await store.edit(addRule());
  await assert.rejects(store.edit({ op: 'rule-update', ruleId: 'log-level-error', fields: { enabled: false } }),
    /built-in rules are read-only for dsh/);
  await assert.rejects(store.edit({ op: 'rule-remove', ruleId: 'user-only' }),
    /user rules are read-only for dsh/);
  await assert.rejects(store.edit(addRule('TOO-HIGH', 50)), /priority must be from 0 to 49/);
  const update = await store.edit({
    op: 'rule-update', ruleId: rule.id, fields: { pattern: 'UPDATED' },
  });
  assert.equal(update.rule.pattern, 'UPDATED');
  await store.edit({ op: 'rule-remove', ruleId: rule.id });
  assert.equal(store.list().rules.some((row) => row.id === rule.id), false);
});

test('ReDoS probes reject pathological dsh expressions within bounded time', async (t) => {
  const f = fixture(t);
  const store = closeWithTest(createHighlightStore({ dir: f.dir }), t);
  const started = Date.now();
  await assert.rejects(store.edit(addRule('(a+)+$')), /exceeded 60 ms/);
  await assert.rejects(store.edit(addRule('.*.*.*=x')), /exceeded 60 ms/);
  assert.ok(Date.now() - started < 3000);
  assert.equal(probePattern('(?=😀)', 'gu').safe, true);
});

test('one unsafe stored dsh rule is skipped without breaking the whole file', async (t) => {
  const f = fixture(t);
  const store = closeWithTest(createHighlightStore({ dir: f.dir }), t);
  await fsp.mkdir(f.dir, { recursive: true });
  await fsp.writeFile(f.dshFile, JSON.stringify({
    version: 1,
    rules: [{
      id: 'dsh-1234abcd', pattern: '(a+)+$', fg: 'red', priority: 20,
    }],
  }));
  const loaded = await store.load();
  assert.ok(loaded.warnings.some((item) => item.id === 'dsh-1234abcd'));
  assert.equal(loaded.rules.some((item) => item.id === 'dsh-1234abcd'), false);
  assert.equal((await store.edit(addRule('SAFE'))).ok, true);
});

test('queued public loads observe edits serialized before them', async (t) => {
  const f = fixture(t);
  const store = closeWithTest(createHighlightStore({ dir: f.dir }), t);
  const edit = store.edit(addRule('SERIALIZED'));
  const read = store.load();
  const [, snapshot] = await Promise.all([edit, read]);
  assert.ok(snapshot.rules.some((rule) => rule.pattern === 'SERIALIZED'));
});

test('corrupt files warn, dsh edits refuse broken state, and user reload keeps last good rules', async (t) => {
  const f = fixture(t);
  const store = closeWithTest(createHighlightStore({ dir: f.dir }), t);
  await fsp.mkdir(f.dir, { recursive: true });
  await fsp.writeFile(f.userFile, JSON.stringify([
    { id: 'saved-user', pattern: 'SAVED', fg: 'green' },
  ]));
  const good = await store.load();
  assert.ok(good.rules.some((rule) => rule.id === 'saved-user'));
  await fsp.writeFile(f.userFile, 'broken json');
  await fsp.writeFile(f.dshFile, '{"version":2,"rules":[]}');
  const broken = await store.load();
  assert.ok(broken.warnings.length >= 2);
  assert.ok(broken.rules.some((rule) => rule.id === 'saved-user'));
  assert.equal(broken.rules.some((rule) => rule.source === 'dsh'), false);
  await assert.rejects(store.edit(addRule()), /dsh rules file is invalid/);
});

test('ownership loss leaves dsh file unchanged', async (t) => {
  const f = fixture(t);
  const store = closeWithTest(createHighlightStore({ dir: f.dir }), t);
  const { rule } = await store.edit(addRule());
  const before = await fsp.readFile(f.dshFile);
  await assert.rejects(store.edit({
    op: 'rule-update', ruleId: rule.id, fields: { pattern: 'OTHER' },
  }, () => false), /ownership lost/);
  assert.deepEqual(await fsp.readFile(f.dshFile), before);
});

test('ensureUserFile creates the partial built-in template and watch reloads user edits', async (t) => {
  const f = fixture(t);
  let changed = 0;
  const store = closeWithTest(createHighlightStore({ dir: f.dir, onChanged: () => { changed += 1; } }), t);
  const file = await store.ensureUserFile();
  const template = JSON.parse(await fsp.readFile(file, 'utf8'));
  assert.deepEqual(template, DEFAULT_RULES.map(({ id }) => ({ id, enabled: true })));
  const initial = await store.load();
  assert.equal(initial.rules.length, 17);
  assert.deepEqual(initial.warnings, []);
  assert.equal(initial.rules.some((rule) => rule.overridden), false);
  await store.watch();
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('watch did not report file change')), 1500);
    const poll = () => {
      if (changed) { clearTimeout(timer); resolve(); }
      else setTimeout(poll, 25);
    };
    poll();
  });
  await fsp.writeFile(file, JSON.stringify([{ id: 'watched', pattern: 'WATCH', fg: 'green' }]));
  await ready;
  assert.ok((await store.load()).rules.some((rule) => rule.id === 'watched'));
});

test('close cancels a pending watcher attach and watch can be restarted', async (t) => {
  const f = fixture(t);
  const store = closeWithTest(createHighlightStore({ dir: f.dir }), t);
  const pending = store.watch();
  store.close();
  await pending;
  await store.watch();
  await store.load();
});

test('oversized user rule arrays report their entry limit', async (t) => {
  const f = fixture(t);
  const store = closeWithTest(createHighlightStore({ dir: f.dir }), t);
  await fsp.mkdir(f.dir, { recursive: true });
  await fsp.writeFile(f.userFile, JSON.stringify(Array(65).fill({})));
  const loaded = await store.load();
  assert.match(loaded.warnings[0].message, /exceeds 64 entries/);
});
