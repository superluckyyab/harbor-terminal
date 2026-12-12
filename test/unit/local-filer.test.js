'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const filer = require('../../src/core/workspace/local-filer.cjs');
const { mutate } = filer;

async function makeFixture(t) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ht-filer-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  return dir;
}

test('validateChildName rejects traversal, separators, control chars, colon', () => {
  assert.equal(filer.validateChildName('docs'), 'docs');
  for (const bad of ['.', '..', 'a/b', 'a\\b', 'a:b', 'a\0b', '', 'x'.repeat(256)]) {
    assert.throws(() => filer.validateChildName(bad), /Invalid name/);
  }
});

test('canonicalRoot resolves a real directory and rejects files/missing', async (t) => {
  const dir = await makeFixture(t);
  const real = await filer.canonicalRoot(dir);
  // Same directory regardless of platform path spelling (Windows realpath
  // may return the long name where fs.realpathSync gave the 8.3 short form).
  assert.ok(path.isAbsolute(real));
  const [stReal, stInput] = await Promise.all([fsp.stat(real), fsp.stat(dir)]);
  assert.ok(stReal.isDirectory());
  assert.equal(stReal.dev, stInput.dev);
  assert.equal(stReal.ino, stInput.ino);
  const file = path.join(dir, 'f.txt');
  await fsp.writeFile(file, 'x');
  await assert.rejects(() => filer.canonicalRoot(file));
  await assert.rejects(() => filer.canonicalRoot(path.join(dir, 'missing')));
});

test('listDir is dirs-first, bounded names, and enter/up stay confined', async (t) => {
  const dir = await makeFixture(t);
  const root = await filer.canonicalRoot(dir);
  await fsp.mkdir(path.join(dir, 'zdir'));
  await fsp.mkdir(path.join(dir, 'adir'));
  await fsp.writeFile(path.join(dir, 'b.txt'), 'b');
  await fsp.writeFile(path.join(dir, 'a.txt'), 'a');
  const { entries, truncated } = await filer.listDir(root, '');
  assert.equal(truncated, false);
  assert.deepEqual(entries.map((e) => e.name), ['adir', 'zdir', 'a.txt', 'b.txt']);
  assert.deepEqual(entries.map((e) => e.kind), ['dir', 'dir', 'file', 'file']);
  // enter adir, up returns to root, up again stays
  await filer.resolveInside(root, 'adir');
  assert.equal(filer.parentRel('adir'), '');
  assert.equal(filer.parentRel(''), '');
  assert.equal(filer.parentRel(path.join('a', 'b')), 'a');
});

test('listDir caps at 500 entries and reports truncation', async (t) => {
  const dir = await makeFixture(t);
  const root = await filer.canonicalRoot(dir);
  for (let i = 0; i < 505; i++) {
    await fsp.writeFile(path.join(dir, `f${String(i).padStart(4, '0')}`), 'x');
  }
  const { entries, truncated } = await filer.listDir(root, '');
  assert.equal(truncated, true);
  assert.equal(entries.length, 500);
});

test('resolveInside rejects non-directories and escaping rel paths', async (t) => {
  const dir = await makeFixture(t);
  const root = await filer.canonicalRoot(dir);
  await fsp.writeFile(path.join(dir, 'f.txt'), 'x');
  await assert.rejects(() => filer.resolveInside(root, 'f.txt'), /Not a directory/);
  await assert.rejects(() => filer.resolveInside(root, 'missing'), /ENOENT/);
});

test('resolveInside refuses symlink dirs, including ones pointing outside', async (t) => {
  const dir = await makeFixture(t);
  const outside = await makeFixture(t);
  const root = await filer.canonicalRoot(dir);
  const link = path.join(dir, 'escape');
  try {
    await fsp.symlink(outside, link, 'dir');
  } catch (err) {
    t.skip(`symlink unavailable: ${err.message}`);
    return;
  }
  await assert.rejects(() => filer.resolveInside(root, 'escape'), /symbolic link/);
  const { entries } = await filer.listDir(root, '');
  const e = entries.find((x) => x.name === 'escape');
  assert.equal(e.kind, 'link'); // shown but never enterable
});

test('isInside distinguishes inside vs outside vs root itself', () => {
  const root = path.join(os.tmpdir(), 'ht-root');
  assert.equal(filer.isInside(root, path.join(root, 'a')), true);
  assert.equal(filer.isInside(root, path.join(root, 'a', 'b')), true);
  assert.equal(filer.isInside(root, root), false);
  assert.equal(filer.isInside(root, path.dirname(root)), false);
  assert.equal(filer.isInside(root, root + 'sibling'), false);
});

test('resolveInside rejects unnormalized/absolute rel before IO', async (t) => {
  const dir = await makeFixture(t);
  const root = await filer.canonicalRoot(dir);
  await assert.rejects(() => filer.resolveInside(root, `a${path.sep}..`), /Invalid relative path/);
  await assert.rejects(() => filer.resolveInside(root, '..'), /Invalid relative path/);
  await assert.rejects(() => filer.resolveInside(root, path.join('a','..','..','x')), /Invalid relative path/);
  await assert.rejects(() => filer.resolveInside(root, path.resolve(root)), /Invalid relative path/);
  // Trailing separator normalizes to itself and stays confined: it fails
  // later at lstat rather than as a traversal, which is still a rejection.
  await assert.rejects(() => filer.resolveInside(root, `a${path.sep}`));
});

test('child named ..notes is allowed (boundary check is exact)', async (t) => {
  const dir = await makeFixture(t);
  const root = await filer.canonicalRoot(dir);
  await fsp.mkdir(path.join(dir, '..notes'));
  const abs = await filer.resolveInside(root, '..notes');
  assert.ok(abs.endsWith('..notes'));
});

test('intermediate symlink inside root is still refused', async (t) => {
  const dir = await makeFixture(t);
  const root = await filer.canonicalRoot(dir);
  await fsp.mkdir(path.join(dir, 'real', 'inner'), { recursive: true });
  try {
    await fsp.symlink('real', path.join(dir, 'alias'), 'dir');
  } catch (err) {
    t.skip(`symlink unavailable: ${err.message}`);
    return;
  }
  // 'alias' itself is a symlink at the final component — refused either way.
  await assert.rejects(() => filer.resolveInside(root, 'alias'), /symbolic link/);
  // And a symlink deeper in the chain is refused even when it points
  // inside the same root.
  try {
    await fsp.symlink('inner', path.join(dir, 'real', 'hop'), 'dir');
  } catch (err) {
    t.skip(`symlink unavailable: ${err.message}`);
    return;
  }
  await assert.rejects(() => filer.resolveInside(root, path.join('real', 'hop')), /symbolic link/);
});

test('relative path reaching outside root is refused', async (t) => {
  const dir = await makeFixture(t);
  const sibling = await makeFixture(t);
  const root = await filer.canonicalRoot(dir);
  const rel = path.relative(root, sibling);
  await assert.rejects(() => filer.resolveInside(root, rel), /Invalid relative path/);
});

test('mutate: mkdir, create exclusive, copy exclusive, trash file/empty dir', async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'ht-filer-mut-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const real = await fsp.realpath(root);
  const trashed = [];
  const trash = async (p) => { trashed.push(p); await fsp.rm(p, { recursive: true, force: true }); };

  await mutate(real, '', 'mkdir', 'sub');
  assert.ok((await fsp.stat(path.join(real, 'sub'))).isDirectory());
  await fsp.writeFile(path.join(real, 'sub', 'x'), '');
  await mutate(real, '', 'create', 'a.txt');
  assert.equal((await fsp.readFile(path.join(real, 'a.txt'))).length, 0);
  await assert.rejects(mutate(real, '', 'create', 'a.txt')); // exists: no overwrite

  await fsp.writeFile(path.join(real, 'a.txt'), 'hello');
  await mutate(real, '', 'copy', 'a.txt', 'b.txt');
  assert.equal(await fsp.readFile(path.join(real, 'b.txt'), 'utf8'), 'hello');
  await assert.rejects(mutate(real, '', 'copy', 'a.txt', 'b.txt')); // dest exists
  await assert.rejects(mutate(real, '', 'copy', 'a.txt', 'a.txt')); // same name

  await mutate(real, '', 'trash', 'b.txt', undefined, { trash });
  assert.deepEqual(trashed, [path.join(real, 'b.txt')]);

  await mutate(real, '', 'mkdir', 'emptydir');
  await mutate(real, '', 'trash', 'emptydir', undefined, { trash });
  assert.ok(trashed.includes(path.join(real, 'emptydir')));

  // non-empty dir is refused (no recursive trash)
  await assert.rejects(mutate(real, '', 'trash', 'sub', undefined, { trash }), /not empty/i);
  // regular file copy only
  await assert.rejects(mutate(real, '', 'copy', 'sub', 'subcopy'));
  // traversal / bad names
  await assert.rejects(mutate(real, '', 'mkdir', '../esc'));
  await assert.rejects(mutate(real, '', 'create', 'a/b'));
  await assert.rejects(mutate(real, '', 'trash', 'nope', undefined, { trash })); // ENOENT
  // unknown action
  await assert.rejects(mutate(real, '', 'unlink', 'a.txt', undefined, { trash }), /Unknown filer action/);
});

test('mutations reject symbolic links', async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ht-filer-'));
  const real = await fsp.realpath(dir);
  await fsp.writeFile(path.join(real, 'a.txt'), 'hello');
  try {
    await fsp.symlink(path.join(real, 'a.txt'), path.join(real, 'link.txt'), 'file');
  } catch (err) {
    if (process.platform === 'win32' && ['EPERM', 'EACCES', 'ENOTSUP'].includes(err.code)) {
      t.skip('File symlinks unavailable on this runner');
      return;
    }
    throw err;
  }
  const trashed = [];
  const trash = async (p) => { trashed.push(p); };
  await assert.rejects(mutate(real, '', 'trash', 'link.txt', undefined, { trash }), /symbolic link/);
  await assert.rejects(mutate(real, '', 'copy', 'link.txt', 'c.txt'), /symbolic link/);
  assert.deepEqual(trashed, []);
});

test('validateChildName: Windows rejects trailing dot/space, win punctuation, device names', () => {
  const { validateChildName } = filer;
  // platform-agnostic rules still apply everywhere
  for (const n of ['a', 'file.txt', 'name with spaces', '..notes', 'a.b ']) {
    if (n === 'a.b ') continue;
    validateChildName(n, 'darwin');
  }
  // win32-only rules
  for (const bad of [
    'name.', 'name ', '.. ', 'a<b', 'a>b', 'a|b', 'a?b', 'a*b', 'a"b',
    'NUL', 'nul.txt', 'CON', 'PRN', 'AUX', 'COM1', 'LPT9', 'COM¹', 'LPT²', 'lpt³',
  ]) {
    assert.throws(() => validateChildName(bad, 'win32'), bad);
  }
  // legal on win32 and everywhere else (trailing dot IS allowed off-Windows)
  validateChildName('name.', 'darwin');
  validateChildName('name ', 'darwin');
  validateChildName('NUL', 'darwin');
  validateChildName('COM¹', 'darwin');
  validateChildName('com10', 'win32');
  validateChildName('nulx', 'win32');
  // traversal still rejected on both
  assert.throws(() => validateChildName('..', 'win32'));
  assert.throws(() => validateChildName('../x', 'win32'));
});

test('trash snapshot/verify pins dev+ino: replacement or emptied dir is refused', async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'ht-filer-snap-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const real = await fsp.realpath(root);
  const { trashSnapshot, trashVerify } = filer;

  await fsp.writeFile(path.join(real, 'victim.txt'), 'v1');
  const snap = await trashSnapshot(real, '', 'victim.txt');
  assert.equal(snap.kind, 'file');
  // same entry verifies
  assert.equal(await trashVerify(real, '', 'victim.txt', snap), snap.abs);
  // replaced entry (same name, new inode) is refused. Keep the original
  // inode allocated under a backup name so the filesystem cannot reuse it
  // for the replacement between unlink and create.
  await fsp.rename(snap.abs, path.join(real, 'victim.original'));
  await fsp.writeFile(snap.abs, 'v2');
  await assert.rejects(trashVerify(real, '', 'victim.txt', snap), /changed/);

  // dir emptied->refilled between snapshot and verify is refused
  await fsp.mkdir(path.join(real, 'd'));
  const dsnap = await trashSnapshot(real, '', 'd');
  assert.equal(dsnap.kind, 'dir');
  await fsp.writeFile(path.join(real, 'd', 'new'), '');
  await assert.rejects(trashVerify(real, '', 'd', dsnap), /no longer empty/);
  // non-empty dir rejected at snapshot time too
  await fsp.mkdir(path.join(real, 'full'));
  await fsp.writeFile(path.join(real, 'full', 'x'), '');
  await assert.rejects(trashSnapshot(real, '', 'full'), /not empty/);
});
