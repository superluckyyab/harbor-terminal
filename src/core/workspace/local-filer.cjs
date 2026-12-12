'use strict';

// Local read-only filer helpers. Pure filesystem logic kept here so tests can
// exercise navigation/validation without Electron. The caller owns the
// per-window state ({ root, rel }): root is the realpath of the user-chosen
// directory, rel is the current directory relative to root using platform
// separators ('' means root). No file contents are ever read; entries expose
// name and kind only.

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');

const MAX_ENTRIES = 500;
const MAX_NAME_LEN = 255;
// Names may never contain path separators, NUL/control characters, or ':'
// (invalid on Windows and ambiguous for display).
const INVALID_NAME_RE = /[/\\\x00-\x1f\x7f:]/;
// Windows additionally rejects <>:"|?* (colon already excluded), names that
// end in a dot or space (".. " included), and DOS device names — including
// the superscript ¹/²/³ variants the Win32 namespace maps to COM¹/LPT¹-³.
const INVALID_WIN_NAME_RE = /[<>:"|?*]/;
const WIN_DEVICE_RE = /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(\..*)?$/i;

function validateChildName(name, platform = process.platform) {
  if (typeof name !== 'string' || name.length === 0 || name.length > MAX_NAME_LEN) {
    throw new Error('Invalid name');
  }
  if (name === '.' || name === '..' || INVALID_NAME_RE.test(name)) {
    throw new Error(`Invalid name: ${JSON.stringify(name)}`);
  }
  if (platform === 'win32'
      && (INVALID_WIN_NAME_RE.test(name) || /[. ]$/.test(name) || WIN_DEVICE_RE.test(name))) {
    throw new Error(`Invalid name: ${JSON.stringify(name)}`);
  }
  return name;
}

// Canonicalize a user-selected directory. The directory itself may sit behind
// symlinks (the chooser can hand us an alias); we resolve once and use the
// real path as the confinement root.
async function canonicalRoot(selectedPath) {
  if (typeof selectedPath !== 'string' || selectedPath.length === 0) {
    throw new Error('No folder selected');
  }
  const real = await fsp.realpath(selectedPath);
  const st = await fsp.stat(real);
  if (!st.isDirectory()) throw new Error('Selection is not a folder');
  return real;
}

// True iff candidateAbs is strictly inside rootAbs (root itself returns false
// so callers can distinguish "is the root" from "is inside the root"). A
// child named "..notes" is fine; ".." and ".." components are not.
function isInside(rootAbs, candidateAbs) {
  const rel = path.relative(rootAbs, candidateAbs);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`)
    && !path.isAbsolute(rel);
}

// Verify that rel resolves to a real directory inside root. The stored rel
// comes only from validated single child names, but is re-checked anyway:
// it must be normalized, relative, and free of any '..' component before IO.
// Then the final component must not be a symlink and the canonical path must
// be the literal joined path — any intermediate symlink/alias is rejected
// even when it happens to point back inside root. Returns the canonical
// absolute path. Throws on traversal, non-directory, symlink, or escape.
function assertCleanRel(rel) {
  if (rel === '') return;
  if (path.isAbsolute(rel) || rel !== path.normalize(rel)
      || rel.split(path.sep).includes('..')) {
    throw new Error('Invalid relative path');
  }
}

async function resolveInside(rootAbs, rel) {
  assertCleanRel(rel);
  const abs = rel === '' ? rootAbs : path.join(rootAbs, rel);
  const lst = await fsp.lstat(abs); // ENOENT etc. propagate as errors
  if (lst.isSymbolicLink()) throw new Error('Refusing to follow symbolic link');
  if (!lst.isDirectory()) throw new Error('Not a directory');
  const real = await fsp.realpath(abs);
  if (rel === '') {
    if (real !== rootAbs) {
      throw new Error('Selected folder no longer resolves to the same path');
    }
    return real;
  }
  if (!isInside(rootAbs, real)) {
    throw new Error('Path escapes selected folder');
  }
  if (real !== abs) {
    // Canonical path differs from the joined path: some intermediate
    // component is a symlink/alias even though it resolves inside root.
    throw new Error('Refusing to follow symbolic link');
  }
  return real;
}

// List a confined directory: directories first, then files, stable
// locale-insensitive order, capped at MAX_ENTRIES.
async function listDir(rootAbs, rel) {
  const abs = await resolveInside(rootAbs, rel);
  const entries = [];
  let truncated = false;
  const dir = await fsp.opendir(abs);
  try {
    for await (const dent of dir) {
      if (entries.length >= MAX_ENTRIES) { truncated = true; break; }
      if (dent.name === '.' || dent.name === '..' || dent.name.length > MAX_NAME_LEN) {
        continue;
      }
      // No lstat on children: dirent type is enough for display; symlinked
      // children are shown as 'link' and can never be entered (resolveInside
      // re-checks on navigation).
      const kind = dent.isDirectory() ? 'dir'
        : dent.isSymbolicLink() ? 'link'
        : dent.isFile() ? 'file'
        : 'other';
      entries.push({ name: dent.name, kind });
    }
  } finally {
    try { await dir.close(); } catch { /* already closed */ }
  }
  entries.sort((a, b) => {
    const da = a.kind === 'dir' ? 0 : 1;
    const db = b.kind === 'dir' ? 0 : 1;
    if (da !== db) return da - db;
    return a.name.localeCompare(b.name);
  });
  return { entries, truncated };
}

// Compute the parent of rel; '' stays at root. Pure.
function parentRel(rel) {
  if (rel === '') return '';
  const parent = path.dirname(rel);
  return parent === '.' ? '' : parent;
}

// Resolve a single named child inside the current confined directory for
// mutation. The parent chain is validated exactly like navigation
// (canonical, inside root, no symlink anywhere); the child name itself must
// be a valid single component. Returns { dirAbs, abs } — abs may not exist.
async function resolveChild(rootAbs, rel, name) {
  validateChildName(name);
  const dirAbs = await resolveInside(rootAbs, rel);
  return { dirAbs, abs: path.join(dirAbs, name) };
}

// lstat a child and insist it is a real, unredirected path under root:
// symlink entries and alias/redirected paths are refused for mutation.
async function statVerifiedChild(rootAbs, rel, name) {
  const { abs } = await resolveChild(rootAbs, rel, name);
  const lst = await fsp.lstat(abs); // ENOENT propagates
  if (lst.isSymbolicLink()) throw new Error('Refusing symbolic link');
  const real = await fsp.realpath(abs);
  if (real !== abs) throw new Error('Refusing redirected path');
  return { abs, lst };
}

async function dirIsEmpty(abs) {
  const d = await fsp.opendir(abs);
  try {
    return (await d.read()) === null;
  } finally {
    await d.close();
  }
}

// Two-phase trash: snapshot BEFORE the native confirmation, verify again
// right before the destructive call. The snapshot pins dev/ino/kind so a
// replaced entry can't be trashed by mistake; folders are re-checked for
// emptiness at verify time (contents can change after the dialog).
async function trashSnapshot(rootAbs, rel, name) {
  const { abs, lst } = await statVerifiedChild(rootAbs, rel, name);
  if (lst.isDirectory()) {
    if (!(await dirIsEmpty(abs))) throw new Error('Folder is not empty');
    return { abs, dev: lst.dev, ino: lst.ino, kind: 'dir' };
  }
  if (!lst.isFile()) throw new Error('Can only trash a file or an empty folder');
  return { abs, dev: lst.dev, ino: lst.ino, kind: 'file' };
}

async function trashVerify(rootAbs, rel, name, snap) {
  const { abs, lst } = await statVerifiedChild(rootAbs, rel, name);
  if (abs !== snap.abs || lst.dev !== snap.dev || lst.ino !== snap.ino) {
    throw new Error('Entry changed — refusing to trash');
  }
  const kind = lst.isDirectory() ? 'dir' : lst.isFile() ? 'file' : 'other';
  if (kind !== snap.kind) throw new Error('Entry changed — refusing to trash');
  if (kind === 'dir' && !(await dirIsEmpty(abs))) {
    throw new Error('Folder is no longer empty — refusing to trash');
  }
  return abs;
}

// Current-directory-only mutations. `deps.trash` is injected so tests can
// observe without touching a real Trash (main passes shell.trashItem).
async function mutate(rootAbs, rel, action, name, newName, deps = {}) {
  switch (action) {
    case 'mkdir': {
      const { abs } = await resolveChild(rootAbs, rel, name);
      await fsp.mkdir(abs); // EEXIST propagates — never merges
      return { action, name };
    }
    case 'create': {
      const { abs } = await resolveChild(rootAbs, rel, name);
      const fh = await fsp.open(abs, 'wx'); // exclusive: never overwrites
      await fh.close();
      return { action, name };
    }
    case 'copy': {
      // Regular file → new exclusive file in the same directory. No
      // recursion, no overwrite (COPYFILE_EXCL fails on an existing name).
      validateChildName(newName);
      if (newName === name) throw new Error('Names must differ');
      const { abs: srcAbs, lst } = await statVerifiedChild(rootAbs, rel, name);
      if (!lst.isFile()) throw new Error('Can only copy a regular file');
      const { abs: dstAbs } = await resolveChild(rootAbs, rel, newName);
      await fsp.copyFile(srcAbs, dstAbs, fs.constants.COPYFILE_EXCL);
      return { action, name, newName };
    }
    case 'trash': {
      if (typeof deps.trash !== 'function') throw new Error('Trash unavailable');
      // Snapshot + verify in one pass for the non-interactive helper.
      const snap = await trashSnapshot(rootAbs, rel, name);
      const abs = await trashVerify(rootAbs, rel, name, snap);
      await deps.trash(abs);
      return { action, name };
    }
    default:
      throw new Error(`Unknown filer action: ${JSON.stringify(action)}`);
  }
}

module.exports = {
  MAX_ENTRIES,
  resolveChild,
  statVerifiedChild,
  trashSnapshot,
  trashVerify,
  mutate,
  validateChildName,
  canonicalRoot,
  isInside,
  resolveInside,
  listDir,
  parentRel,
};
