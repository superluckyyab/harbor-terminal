'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createQuickBarStore } = require('../../src/core/storage/quickbar.cjs');
const modelPromise = import('../../src/renderer/quickbar.mjs');

function tempFile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harbor-quickbar-store-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  return path.join(dir, 'quickbar.v1.json');
}

async function sample(name = 'Shell') {
  const { makeCommand, makeGroup } = await modelPromise;
  const group = makeGroup(name);
  group.commands.push(makeCommand({
    label: 'list', text: 'ls -la', scope: 'linux', icon: '▶',
  }));
  return {
    version: 1,
    groups: [group],
    prefs: { multi: true, groupTitle: false, alpha: true },
  };
}

test('Quick Bar store survives restart with prefs and treats saved empty data as authoritative', async (t) => {
  const { emptyQuickBar } = await modelPromise;
  const file = tempFile(t);
  const store = createQuickBarStore(file);
  assert.equal(await store.read(), null);

  const state = await sample();
  await store.write(state);
  const restarted = createQuickBarStore(file);
  assert.deepEqual(await restarted.read(), state);
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);

  await restarted.write(emptyQuickBar());
  assert.deepEqual(await createQuickBarStore(file).read(), emptyQuickBar());
  assert.equal(fs.existsSync(file), true);
});

test('invalid and oversized writes leave the existing Quick Bar file intact', async (t) => {
  const file = tempFile(t);
  const store = createQuickBarStore(file);
  const original = await sample();
  await store.write(original);
  const before = fs.readFileSync(file);
  await assert.rejects(() => store.write({ version: 2, groups: [], prefs: {} }), /recognized/);
  await assert.rejects(() => store.write({ ...original, extra: true }), /recognized/);

  const { MAX_TEXT, makeCommand, makeGroup } = await modelPromise;
  const group = makeGroup('Large');
  for (let i = 0; i < 80; i++) {
    group.commands.push(makeCommand({ label: `c${i}`, text: 'x'.repeat(MAX_TEXT) }));
  }
  await assert.rejects(() => store.write({
    version: 1, groups: [group], prefs: { multi: false, groupTitle: true, alpha: false },
  }), /size limit/);
  assert.deepEqual(fs.readFileSync(file), before);
});

test('corrupt and oversized files are rejected and never replaced', async (t) => {
  const { MAX_STORE_CHARS } = await modelPromise;
  for (const bad of [
    '{"version":2,"groups":[],"prefs":{"multi":false,"groupTitle":true,"alpha":false}}',
    'not json',
    ' '.repeat(MAX_STORE_CHARS * 4 + 1),
  ]) {
    const file = tempFile(t);
    fs.writeFileSync(file, bad, { mode: 0o600 });
    const store = createQuickBarStore(file);
    await assert.rejects(() => store.read(), /recognized/);
    await assert.rejects(async () => store.write(await sample()), /recognized/);
    assert.equal(fs.readFileSync(file, 'utf8'), bad);
  }
});

test('ownership revoked before rename preserves bytes and removes the temporary file', async (t) => {
  const file = tempFile(t);
  const store = createQuickBarStore(file);
  await store.write(await sample());
  const before = fs.readFileSync(file);
  const other = await sample('Other');
  let checks = 0;
  await assert.rejects(
    () => store.write(other, () => ++checks < 2),
    /ownership lost/);
  assert.deepEqual(fs.readFileSync(file), before);
  assert.equal(fs.readdirSync(path.dirname(file)).some((name) => name.endsWith('.tmp')), false);
});
