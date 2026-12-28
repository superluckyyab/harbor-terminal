'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createEntryOverlayStore, overlayKey, MAX_OVERLAYS } = require('../../src/core/logs/entry-overlays.cjs');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harbor-overlays-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'overlays.json');
}

const app = 'systemd';
const message = 'Started D-Bus User Message Bus.';

test('overlay targets accept messages up to the log message limit', async (t) => {
  const store = createEntryOverlayStore({ file: fixture(t) });
  const longMessage = 'x'.repeat(4000);
  const key = overlayKey(app, longMessage);
  const result = await store.edit({ op: 'mark', key, app, message: longMessage, marked: true });
  assert.equal(result[key].marked, true);
  const tooLong = `${longMessage}x`;
  await assert.rejects(() => store.edit({
    op: 'mark', key: overlayKey(app, tooLong), app, message: tooLong, marked: true,
  }), /invalid overlay target/);
});

test('marks and remarks persist across store instances keyed by content', async (t) => {
  const file = fixture(t);
  const key = overlayKey(app, message);
  const first = createEntryOverlayStore({ file });
  await first.edit({ op: 'mark', key, app, message, marked: true });
  await first.edit({ op: 'remark', key, app, message, remark: 'first line\nsecond line' });
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(raw.entries[key].marked, true);
  assert.equal(raw.entries[key].remark, 'first line\nsecond line');
  assert.equal(JSON.stringify(raw).includes(message), false, 'log content is never stored');

  const reopened = createEntryOverlayStore({ file });
  const snap = await reopened.snapshot();
  assert.equal(snap[key].marked, true);
  assert.equal(snap[key].remark, 'first line\nsecond line');
});

test('clearing both mark and remark drops the entry; falsy edits are rejected', async (t) => {
  const file = fixture(t);
  const key = overlayKey(app, message);
  const store = createEntryOverlayStore({ file });
  await store.edit({ op: 'mark', key, app, message, marked: true });
  await store.edit({ op: 'remark', key, app, message, remark: 'note' });
  await store.edit({ op: 'mark', key, app, message, marked: false });
  let snap = await store.snapshot();
  assert.equal(snap[key].marked, undefined);
  assert.equal(snap[key].remark, 'note');
  await store.edit({ op: 'remark', key, app, message, remark: '' });
  snap = await store.snapshot();
  assert.equal(snap[key], undefined, 'empty overlay is removed');

  await assert.rejects(() => store.edit({ op: 'mark', key: overlayKey(app, 'other'), app, message, marked: true }),
    /invalid overlay target/);
  await assert.rejects(() => store.edit({ op: 'mark', key, app, message, marked: 'yes' }), /invalid mark/);
  await assert.rejects(() => store.edit({ op: 'unknown', key, app, message }), /unknown overlay operation/);
  await assert.rejects(() => store.edit({ op: 'mark', key, app: '', message, marked: true }));
  // revoked ownership writes nothing
  await assert.rejects(() => store.edit({ op: 'mark', key, app, message, marked: true }, () => false));
  assert.equal((await store.snapshot())[key], undefined);
});

test('remark validation strips controls and bounds length; capacity prunes oldest', async (t) => {
  const file = fixture(t);
  const store = createEntryOverlayStore({ file });
  const key = overlayKey(app, message);
  await store.edit({ op: 'remark', key, app, message, remark: `a\x00b${'x'.repeat(1200)}` });
  const snap = await store.snapshot();
  assert.equal(snap[key].remark.includes('\x00'), false);
  assert.equal(snap[key].remark.length, 1000);

  for (let i = 0; i < MAX_OVERLAYS + 20; i += 1) {
    const m = `message-${i}`;
    await store.edit({ op: 'mark', key: overlayKey('app', m), app: 'app', message: m, marked: true });
  }
  const after = await store.snapshot();
  assert.ok(Object.keys(after).length <= MAX_OVERLAYS);
});
