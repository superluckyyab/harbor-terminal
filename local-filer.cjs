'use strict';

// Local read-only filer helpers. Pure filesystem logic kept here so tests can
// exercise navigation/validation without Electron. The caller owns the
// per-window state ({ root, rel }): root is the realpath of the user-chosen
// directory, rel is the current directory relative to root using platform
// separators ('' means root). No file contents are ever read; entries expose
// name and kind only.

const fsp = require('node:fs/promises');
const path = require('node:path');

const MAX_ENTRIES = 500;
const MAX_NAME_LEN = 255;
// Names may never contain path separators, NUL/control characters, or ':'
// (invalid on Windows and ambiguous for display).
const INVALID_NAME_RE = /[/\\\x00-\x1f\x7f:]/;

function validateChildName(name) {
  if (typeof name !== 'string' || name.length === 0 || name.length > MAX_NAME_LEN) {
    throw new Error('Invalid name');
  }
  if (name === '.' || name === '..' || INVALID_NAME_RE.test(name)) {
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

module.exports = {
  MAX_ENTRIES,
  validateChildName,
  canonicalRoot,
  isInside,
  resolveInside,
  listDir,
  parentRel,
};
