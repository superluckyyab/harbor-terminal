'use strict';

// Regular-file drop source: snapshot + pinned-identity bounded read.
// Paths arrive only from Electron's webUtils.getPathForFile (main side of
// the drop IPC), never as arbitrary renderer strings.
const fs = require('node:fs/promises');
const fsConstants = require('node:fs').constants;
const path = require('node:path');

const DROP_MAX_FILES = 256;
const RANGE_MAX = 256 * 1024;

function validateLocalPath(p) {
  if (typeof p !== 'string' || p.length === 0 || p.length > 32767
    || !path.isAbsolute(p) || p.includes('\0')) {
    throw new Error('Invalid local path');
  }
  if (process.platform === 'win32' && /^\\\\[.?]\\/.test(p)) {
    throw new Error('Invalid local path');
  }
  return p;
}

// Identity-pin a regular file for upload. Returns a source descriptor;
// readSnapshot re-verifies dev/ino/size/mtime before and after reading so
// a swapped or mutated file can never slip bytes through.
async function snapshotFile(p, limit) {
  const file = validateLocalPath(p);
  let st;
  try { st = await fs.lstat(file); }
  catch { throw new Error('File could not be read'); } // no local paths in IPC
  if (!st.isFile() || st.isSymbolicLink()) throw new Error('Not a regular file');
  if (st.size < 0 || st.size > limit) throw new Error('File size out of bounds');
  return {
    path: file,
    leaf: path.basename(file),
    size: st.size,
    dev: st.dev,
    ino: st.ino,
    mtime: st.mtimeMs,
    ctime: st.ctimeMs,
  };
}

function sameFile(st, source) {
  return st.isFile() && st.dev === source.dev && st.ino === source.ino
    && st.size === source.size && st.mtimeMs === source.mtime
    && st.ctimeMs === source.ctime;
}

// Re-verify an unchanged snapshot without reading bytes. Throws if the
// file moved, was replaced, or was modified; `check` runs before and
// after the lstat so a revoked grant cannot leave a stale approval.
async function verifySnapshot(source, check = () => {}) {
  check();
  let st;
  try { st = await fs.lstat(source.path); }
  catch { throw new Error('File could not be read'); }
  check();
  if (!sameFile(st, source)) throw new Error('File changed before read');
  check();
}

// Bounded pinned-identity range read: exact offset+len (<=256 KiB) through
// O_NOFOLLOW|O_NONBLOCK with fd.stat identity checks before and after.
// Used by the streaming ZMODEM sender and by append staging in downloads.
async function readSnapshotRange(source, offset, len, check = () => {}) {
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(len)
    || offset < 0 || len < 0 || len > RANGE_MAX
    || offset + len > source.size) {
    throw new Error('File read out of bounds');
  }
  check();
  let fh;
  try {
    fh = await fs.open(
      source.path,
      fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK || 0) | (fsConstants.O_NOFOLLOW || 0));
  } catch { throw new Error('File could not be read'); } // no local paths in IPC
  try {
    check();
    let st0;
    try { st0 = await fh.stat(); }
    catch { throw new Error('File could not be read'); }
    check();
    if (!sameFile(st0, source)) throw new Error('File changed before read');
    const buf = Buffer.alloc(len);
    let off = 0;
    while (off < len) {
      check();
      let bytesRead;
      try {
        ({ bytesRead } = await fh.read(buf, off, len - off, offset + off));
      } catch { throw new Error('File could not be read'); }
      if (bytesRead === 0) break;
      off += bytesRead;
    }
    if (off !== len) throw new Error('File changed while reading');
    let st1;
    try { st1 = await fh.stat(); }
    catch { throw new Error('File could not be read'); }
    check();
    if (!sameFile(st1, source)) throw new Error('File changed during read');
    check();
    return buf;
  } finally {
    await fh.close().catch(() => {});
  }
}

async function readSnapshot(source, check = () => {}) {
  check();
  let fh;
  try {
    fh = await fs.open(
      source.path,
      fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK || 0) | (fsConstants.O_NOFOLLOW || 0));
  } catch { throw new Error('File could not be read'); } // no local paths in IPC
  try {
    check();
    let st0;
    try { st0 = await fh.stat(); }
    catch { throw new Error('File could not be read'); }
    check();
    if (!sameFile(st0, source)) throw new Error('File changed before read');
    const buf = Buffer.alloc(source.size + 1);
    let off = 0;
    for (;;) {
      check();
      let bytesRead;
      try { ({ bytesRead } = await fh.read(buf, off, buf.length - off, off)); }
      catch { throw new Error('File could not be read'); }
      off += bytesRead;
      if (bytesRead === 0 || off === buf.length) break;
    }
    if (off !== source.size) throw new Error('File changed while reading');
    let st1;
    try { st1 = await fh.stat(); }
    catch { throw new Error('File could not be read'); }
    check();
    if (!sameFile(st1, source)) throw new Error('File changed during read');
    return buf.subarray(0, source.size);
  } finally {
    await fh.close().catch(() => {});
  }
}

module.exports = {
  DROP_MAX_FILES, RANGE_MAX, snapshotFile, readSnapshot,
  verifySnapshot, readSnapshotRange, sameFile, validateLocalPath,
};
