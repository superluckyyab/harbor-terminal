'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const filer = require('../local-filer.cjs');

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
