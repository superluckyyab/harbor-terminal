'use strict';
// Focused tests for the staged ZMODEM download mechanics: pinned folder/
// stage, exclusive publish, resume claims, and policy truth tables.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { Crc32 } = require('zmodem2');
const { pinDownloadFolder, createZDownload } = require('../../src/core/transfer/zmodem/download.cjs');

const STAGE = '.harbor-zmodem';
const noop = () => {};

async function mkTmp(t) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'zdl-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }).catch(() => {}));
  return dir;
}
const parts = async (dir) => (await fsp.readdir(path.join(dir, STAGE)).catch(() => []))
  .filter((n) => n.endsWith('.part') || n.endsWith('.tmp'));

test('stage swapped for ordinary dir with impostor: no publish, impostor kept', async (t) => {
  const dir = await mkTmp(t);
  const folder = await pinDownloadFolder(dir);
  const dl = createZDownload({ folder, policy: 'skip', namespace: 'n', check: noop });
  const data = Buffer.from('0123456789abcdef');
  const sink = await dl({ name: 'f.txt', size: data.length, mtime: 0 });
  assert.ok(sink);
  const stagePath = path.join(folder.directory, STAGE);
  const partName = (await fsp.readdir(stagePath))[0];
  const away = path.join(folder.directory, 'stage-away');
  const impostor = Buffer.alloc(data.length, 0x55);
  // Swap the live stage for an ordinary dir holding a same-size impostor
  // at exactly the seam commit() re-pins it — after the transfer handle
  // is closed, so the rename is permitted on Windows.
  const lstat = fsp.lstat;
  let swapped = false;
  try {
    await sink.write(0, data);
    t.mock.method(fsp, 'lstat', async (p, ...args) => {
      if (!swapped && p === stagePath) {
        swapped = true;
        await fsp.rename(stagePath, away);
        await fsp.mkdir(stagePath, { mode: 0o700 });
        await fsp.writeFile(path.join(stagePath, partName), impostor);
      }
      return lstat(p, ...args);
    });
    await assert.rejects(() => sink.commit(), /Transfer staging unsafe/);
    assert.equal(swapped, true);
    // The impostor must never be published or unlinked.
    assert.deepEqual(await fsp.readFile(path.join(stagePath, partName)), impostor);
    await assert.rejects(() => fsp.stat(path.join(dir, 'f.txt')), /ENOENT/);
  } finally {
    t.mock.restoreAll();
    await sink.abort();
  }
});

test('destination folder swapped out: fails before staging a stranger', async (t) => {
  const root = await mkTmp(t);
  const dir = path.join(root, 'download');
  const stranger = path.join(root, 'old');
  await fsp.mkdir(dir);
  const folder = await pinDownloadFolder(dir);
  await fsp.rename(dir, stranger);
  await fsp.mkdir(dir);
  const dl = createZDownload({ folder, policy: 'skip', namespace: 'n', check: noop });
  await assert.rejects(() => dl({ name: 'f.txt', size: 4, mtime: 0 }), /Save location changed/);
  // No stage may be created inside the unrelated replacement folder —
  // and nothing may appear in the moved-away original.
  assert.equal(await fsp.stat(path.join(dir, STAGE)).then(() => true, () => false), false);
  assert.equal(await fsp.stat(path.join(stranger, STAGE)).then(() => true, () => false), false);
});

test('failed replacement cleans up the app-owned staged temp', async (t) => {
  const dir = await mkTmp(t);
  const folder = await pinDownloadFolder(dir);
  const dest = path.join(dir, 'dest.txt');
  await fsp.writeFile(dest, 'old');
  const dl = createZDownload({ folder, policy: 'overwrite', namespace: 'n', check: noop });
  const data = Buffer.from('new');
  const sink = await dl({ name: 'dest.txt', size: data.length, mtime: 0 });
  await sink.write(0, data);
  // Destination race: delete and recreate → version differs from pinned.
  await fsp.unlink(dest);
  await fsp.writeFile(dest, 'other');
  await assert.rejects(() => sink.commit(), /Destination changed|not replaced/);
  assert.deepEqual(await fsp.readFile(dest, 'utf8'), 'other');
  await sink.abort();
  // Our random staged temp must be gone; stage dir may remain.
  assert.deepEqual(await parts(dir), []);
});

test('abort after close keeps nothing but a resumable .part', async (t) => {
  const dir = await mkTmp(t);
  const folder = await pinDownloadFolder(dir);
  const dl = createZDownload({ folder, policy: 'resume', namespace: 'n', check: noop });
  const data = Buffer.from('abcdefghij');
  const sink = await dl({ name: 'r.bin', size: data.length, mtime: 0 });
  await sink.write(0, data.subarray(0, 4));
  await sink.abort();
  // Resumable partial retained (owned, private, nonempty).
  const kept = await parts(dir);
  assert.equal(kept.length, 1);
  assert.equal((await fsp.stat(path.join(dir, STAGE, kept[0]))).size, 4);
});

test('skip partial resumes with verified CRC prefix', async (t) => {
  const dir = await mkTmp(t);
  const folder = await pinDownloadFolder(dir);
  const ns = 'endpoint';
  const meta = { name: 'big.bin', size: 16, mtime: 0 };
  const first = createZDownload({ folder, policy: 'skip', namespace: ns, check: noop });
  const sink1 = await first(meta);
  const prefix = Buffer.from('abcdef');
  await sink1.write(0, prefix);
  await sink1.abort(); // skip claims the deterministic name too → kept

  const crc = new Crc32(); crc.update(prefix);
  const second = createZDownload({ folder, policy: 'resume', namespace: ns, check: noop });
  const sink2 = await second(meta);
  assert.ok(sink2, 'resume must reopen the retained .part');
  assert.equal(sink2.offset, prefix.length);
  assert.equal(sink2.crc32 >>> 0, crc.finalize() >>> 0);
  await sink2.write(prefix.length, Buffer.from('ghijklmnop'));
  await sink2.commit();
  assert.deepEqual(await fsp.readFile(path.join(dir, 'big.bin')),
    Buffer.from('abcdefghijklmnop'));
  assert.deepEqual(await parts(dir), []);
});

test('a live .part refuses a second resume open', async (t) => {
  const dir = await mkTmp(t);
  const folder = await pinDownloadFolder(dir);
  const meta = { name: 'x.bin', size: 8, mtime: 0 };
  const one = createZDownload({ folder, policy: 'resume', namespace: 'n', check: noop });
  const sink = await one(meta);
  const two = createZDownload({ folder, policy: 'resume', namespace: 'n', check: noop });
  await assert.rejects(() => two(meta), /already in use/);
  await sink.abort(); // empty partial removed, claim released
  assert.deepEqual(await parts(dir), []);
});

test('newer-and-larger truth table + source mtime preserved', async (t) => {
  const dir = await mkTmp(t);
  const folder = await pinDownloadFolder(dir);
  const dest = path.join(dir, 'd.bin');
  await fsp.writeFile(dest, 'oldold');
  const old = new Date(Date.now() - 60_000);
  await fsp.utimes(dest, old, old);
  const dl = (policy) => createZDownload({ folder, policy, namespace: 'n', check: noop });
  const newerMtime = Date.now();

  // newer only (not larger) → skip
  assert.equal(await dl('newer-and-larger')({ name: 'd.bin', size: 3, mtime: newerMtime }), null);
  // larger only (not newer) → skip
  assert.equal(await dl('newer-and-larger')({ name: 'd.bin', size: 64, mtime: old.getTime() - 1000 }), null);
  // both → commits, final carries the source mtime
  const sink = await dl('newer-and-larger')({ name: 'd.bin', size: 9, mtime: newerMtime });
  assert.ok(sink);
  await sink.write(0, Buffer.from('123456789'));
  await sink.commit();
  assert.deepEqual(await fsp.readFile(dest), Buffer.from('123456789'));
  const st = await fsp.stat(dest);
  assert.equal(Math.floor(st.mtimeMs / 1000), Math.floor(newerMtime / 1000));
});

test('skipped newer policy does not stage or leak a handle', async (t) => {
  const dir = await mkTmp(t);
  const folder = await pinDownloadFolder(dir);
  const dest = path.join(dir, 's.bin');
  await fsp.writeFile(dest, 'same');
  const fresh = new Date();
  await fsp.utimes(dest, fresh, fresh);
  const dl = createZDownload({ folder, policy: 'newer', namespace: 'n', check: noop });
  assert.equal(await dl({ name: 's.bin', size: 4, mtime: fresh.getTime() - 10_000 }), null);
  // Policy decided before staging: no .harbor-zmodem, nothing to abort.
  assert.equal(await fsp.stat(path.join(dir, STAGE)).then(() => true, () => false), false);
});

test('overwrite refuses a symlinked destination', async (t) => {
  if (process.platform === 'win32') {
    t.skip('symlink creation needs privilege on Windows');
    return;
  }
  const dir = await mkTmp(t);
  const folder = await pinDownloadFolder(dir);
  const target = path.join(dir, 'victim');
  const dest = path.join(dir, 'd.txt');
  await fsp.writeFile(target, 'keep');
  await fsp.symlink(target, dest);
  const dl = createZDownload({ folder, policy: 'overwrite', namespace: 'n', check: noop });
  await assert.rejects(() => dl({ name: 'd.txt', size: 2, mtime: 0 }), /special file/);
  assert.deepEqual(await fsp.readFile(target, 'utf8'), 'keep');
});

test('exclusive publish refuses a destination that appeared late', async (t) => {
  const dir = await mkTmp(t);
  const folder = await pinDownloadFolder(dir);
  const dl = createZDownload({ folder, policy: 'rename', namespace: 'n', check: noop });
  const sink = await dl({ name: 'p.txt', size: 3, mtime: 0 });
  await sink.write(0, Buffer.from('abc'));
  // A same-named stranger lands between staging and publish. `rename`
  // policy picks `p (1).txt` only when the file exists at decide time —
  // here it didn't, so publish must fail EXCLUSIVE-create style: the
  // stranger is never overwritten.
  await fsp.writeFile(path.join(dir, 'p.txt'), 'stranger');
  await assert.rejects(() => sink.commit(), /already exists/i);
  assert.deepEqual(await fsp.readFile(path.join(dir, 'p.txt'), 'utf8'), 'stranger');
});

test('append merges staged prefix; rename keeps both files', async (t) => {
  const dir = await mkTmp(t);
  const folder = await pinDownloadFolder(dir);
  const dest = path.join(dir, 'f.txt');
  await fsp.writeFile(dest, 'old');
  const app = createZDownload({ folder, policy: 'append', namespace: 'n', check: noop });
  const s1 = await app({ name: 'f.txt', size: 3, mtime: 0 });
  assert.ok(s1);
  await s1.write(0, Buffer.from('new'));
  await s1.commit();
  assert.deepEqual(await fsp.readFile(dest, 'utf8'), 'oldnew');

  const ren = createZDownload({ folder, policy: 'rename', namespace: 'n', check: noop });
  const s2 = await ren({ name: 'f.txt', size: 3, mtime: 0 });
  assert.ok(s2);
  await s2.write(0, Buffer.from('new'));
  await s2.commit();
  assert.deepEqual(await fsp.readFile(path.join(dir, 'f (1).txt'), 'utf8'), 'new');
  assert.deepEqual(await fsp.readFile(dest, 'utf8'), 'oldnew');
});

test('fully resumed file mutated after CRC proof cannot publish', async (t) => {
  const dir = await mkTmp(t);
  const folder = await pinDownloadFolder(dir);
  const meta = { name: 'r2.bin', size: 4, mtime: 0 };
  const first = createZDownload({ folder, policy: 'resume', namespace: 'n', check: noop });
  const s1 = await first(meta);
  await s1.write(0, Buffer.from('abcd'));
  await s1.abort(); // complete prefix retained for a later resume

  const second = createZDownload({ folder, policy: 'resume', namespace: 'n', check: noop });
  const s2 = await second(meta);
  assert.ok(s2);
  assert.equal(s2.offset, 4, 'entire file already staged');
  // Mutate the retained partial in place — same inode, same size, but
  // different bytes and a provably different mtime/ctime.
  const part = path.join(dir, STAGE, (await parts(dir))[0]);
  await fsp.writeFile(part, Buffer.from('xxxx'));
  const old = new Date(Date.now() - 60_000);
  await fsp.utimes(part, old, old);
  await assert.rejects(() => s2.commit(), /staging/i);
  await assert.rejects(() => fsp.stat(path.join(dir, 'r2.bin')), /ENOENT/);
  await s2.abort().catch(() => {});
});
