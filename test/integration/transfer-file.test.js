'use strict';

// src/core/transfer/coordinator.cjs — main-process snapshot/read helpers for drop uploads.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const tf = require('../../src/core/transfer/coordinator.cjs');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'harbor-tf-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const file = (name, data) => {
  const p = path.join(tmp, name);
  fs.writeFileSync(p, data);
  return p;
};

test('snapshot + read space/Unicode leaf, binary bytes intact', async () => {
  const bytes = Buffer.from([0, 1, 0x18, 0x80, 0xff, 0x0a, 7]);
  const p = file('my réport 2024.bin', bytes);
  const src = await tf.snapshotFile(p, 1024);
  assert.equal(src.leaf, 'my réport 2024.bin');
  assert.equal(src.size, bytes.length);
  const data = await tf.readSnapshot(src);
  assert.deepEqual(data, bytes);
});

test('empty file snapshots and reads fine', async () => {
  const p = file('empty.txt', '');
  const src = await tf.snapshotFile(p, 1024);
  assert.equal(src.size, 0);
  const data = await tf.readSnapshot(src);
  assert.equal(data.length, 0);
});

test('size cap enforced at snapshot', async () => {
  const p = file('big.bin', Buffer.alloc(2048));
  await assert.rejects(tf.snapshotFile(p, 1024), /out of bounds/i);
});

test('directories are rejected', async () => {
  const d = path.join(tmp, 'adir');
  fs.mkdirSync(d);
  await assert.rejects(tf.snapshotFile(d, 1024), /not a regular file/i);
});

test('symlinks are rejected', async (t) => {
  const p = file('real.txt', 'x');
  const link = path.join(tmp, 'alias.txt');
  try { fs.symlinkSync(p, link); }
  catch (err) {
    if (err.code === 'EPERM' || err.code === 'EACCES') {
      t.skip('symlink creation needs privileges on this platform');
      return;
    }
    throw err;
  }
  await assert.rejects(tf.snapshotFile(link, 1024), /not a regular file/i);
});

test('edit after snapshot is detected', async () => {
  const p = file('mut.txt', 'abcdef');
  const src = await tf.snapshotFile(p, 1024);
  fs.writeFileSync(p, 'abcdefg'); // size + mtime change
  await assert.rejects(tf.readSnapshot(src), /changed/i);
});

test('replace after snapshot is detected', async () => {
  const p = file('swap.txt', 'same-sz');
  const src = await tf.snapshotFile(p, 1024);
  const staged = file('staged.txt', 'same-sz');
  fs.renameSync(staged, p); // new inode
  await assert.rejects(tf.readSnapshot(src), /changed/i);
});

test('revoked check aborts reads between awaited steps', async () => {
  const p = file('revoke.bin', Buffer.alloc(8192, 9));
  const src = await tf.snapshotFile(p, 1 << 20);
  let calls = 0;
  const check = () => {
    calls += 1;
    if (calls > 1) throw new Error('grant revoked');
  };
  await assert.rejects(tf.readSnapshot(src, check), /grant revoked/);
});

test('non-absolute and NUL paths rejected', async () => {
  await assert.rejects(tf.snapshotFile('relative/path.txt', 10), /Invalid local path/i);
  await assert.rejects(tf.snapshotFile('/abs/\0bad', 10), /Invalid local path/i);
});
