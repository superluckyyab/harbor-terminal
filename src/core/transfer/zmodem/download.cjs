'use strict';

// ZMODEM receive staging: every download is written to a private
// `.harbor-zmodem` staging directory inside the user-chosen folder and
// published to the final name only after a complete, verified file.
// Staging entries are pinned by dev/ino and re-verified before every
// removal/publish — identity checks are best-effort across path-based
// calls, not race-free; a process sharing our privileges can still win a
// rename race. No raw filesystem paths, owners, or error codes ever
// surface upward.

const fs = require('node:fs/promises');
const fsConstants = require('node:fs').constants;
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { Crc32 } = require('zmodem2');
const { validZLeaf } = require('../modem/protocol.cjs');
const { MAX_Z_SIZE, validZPolicy } = require('./stream.cjs');
const tf = require('../coordinator.cjs');

const STAGE_NAME = '.harbor-zmodem';
const PART_CHUNK = 256 * 1024;
const NOFOLLOW = fsConstants.O_NOFOLLOW || 0;
const NONBLOCK = fsConstants.O_NONBLOCK || 0;

// Deterministic `.part` paths currently owned by an open transfer. A
// second identical resume offer while one is live is refused, never
// shared.
const activeParts = new Set();
const noop = () => {};

const sameInode = (a, b) => a.dev === b.dev && a.ino === b.ino;
const sameVersion = (a, b) => sameInode(a, b) && a.size === b.size
  && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
const regular = (s) => s?.isFile() && !s.isSymbolicLink();
const privateFile = (s) => regular(s) && s.nlink === 1 && isPrivate(s);

function isPrivate(st) {
  if (process.platform === 'win32') return true;
  return st.uid === process.getuid() && (st.mode & 0o077) === 0;
}

// Pin a user-selected directory (native dialog path) by canonical path +
// dev/ino. Returns a token all later checks are made against.
async function pinDownloadFolder(p) {
  const directory = await fs.realpath(p);
  const st = await fs.lstat(directory);
  if (!st.isDirectory()) throw new Error('Save location is not a folder');
  return { directory, dev: st.dev, ino: st.ino };
}

async function assertFolder(folder, check) {
  check();
  const real = await fs.realpath(folder.directory).catch(() => null);
  const st = real === folder.directory
    ? await fs.lstat(real).catch(() => null) : null;
  if (!st?.isDirectory() || st.isSymbolicLink() || !sameInode(st, folder)) {
    throw new Error('Save location changed');
  }
  check();
}

async function assertStage(folder, stage, check) {
  await assertFolder(folder, check);
  const st = await fs.lstat(stage.path).catch(() => null);
  if (!st?.isDirectory() || st.isSymbolicLink() || !isPrivate(st)
    || (stage.ino !== undefined && !sameInode(st, stage))) {
    throw new Error('Transfer staging unsafe');
  }
  check();
  return st;
}

async function ensureStage(folder, check) {
  await assertFolder(folder, check);
  const stage = { path: path.join(folder.directory, STAGE_NAME) };
  check();
  try { await fs.mkdir(stage.path, { mode: 0o700 }); }
  catch (err) { if (err.code !== 'EEXIST') throw err; }
  const { dev, ino } = await assertStage(folder, stage, check);
  return { ...stage, dev, ino };
}

// lstat-only look at a would-be destination. ENOENT → null; other errors
// are real failures (permission loss must not look like 'absent').
async function destStat(file) {
  try { return await fs.lstat(file); }
  catch (err) {
    if (err.code === 'ENOENT') return null;
    throw new Error('Destination unavailable');
  }
}

function splitLeaf(leaf) {
  const dot = leaf.lastIndexOf('.');
  return dot > 0 ? [leaf.slice(0, dot), leaf.slice(dot)] : [leaf, ''];
}

async function pickRename(dir, leaf, check) {
  const [stem, ext] = splitLeaf(leaf);
  for (let n = 1; n <= 9999; n += 1) {
    check();
    const cand = `${stem} (${n})${ext}`;
    if (cand === leaf) continue;
    if (!(await destStat(path.join(dir, cand)))) return cand;
  }
  throw new Error('Could not find an unused file name');
}

// CRC32/ISO-HDLC of the first `offset` bytes of an already-validated open
// partial, in bounded reads; identity re-checked after the pass.
async function crcPrefix(fh, offset, expect, check) {
  const crc = new Crc32();
  const buf = Buffer.alloc(Math.min(PART_CHUNK, offset));
  let off = 0;
  while (off < offset) {
    check();
    const n = Math.min(buf.length, offset - off);
    const { bytesRead } = await fh.read(buf, 0, n, off);
    if (bytesRead !== n) throw new Error('Partial file changed during read');
    crc.update(buf.subarray(0, n));
    off += n;
  }
  const st = await fh.stat();
  check();
  if (!expect(st)) throw new Error('Partial file changed during read');
  return crc.finalize() >>> 0;
}

// Every disk write is grant-checked and must make progress.
async function writeExact(fh, buf, pos, check) {
  let w = 0;
  while (w < buf.length) {
    check();
    const { bytesWritten } = await fh.write(buf, w, buf.length - w, pos + w);
    if (bytesWritten === 0) throw new Error('Transfer staging write failed');
    w += bytesWritten;
  }
}

function createZDownload({ folder, policy, namespace, check }) {
  check = typeof check === 'function' ? check : () => {};
  if (!folder || typeof folder.directory !== 'string') {
    throw new Error('Save location required');
  }
  if (!validZPolicy(policy, 'receive')) throw new Error('Unknown conflict policy');
  const dir = folder.directory;

  return async function openDownload({ name, size, mtime }) {
    check();
    if (!validZLeaf(name)) throw new Error('Unsafe file name from remote');
    if (!Number.isSafeInteger(size) || size < 0 || size > MAX_Z_SIZE) {
      throw new Error('Invalid file size from remote');
    }
    const srcMtime = Number.isFinite(mtime) && mtime >= 0 ? mtime : 0;

    await assertFolder(folder, check);
    const dest = path.join(dir, name);
    const existing = await destStat(dest);
    check();

    let finalName = name;
    let mustCreate = false;
    let replaceDest = null;   // pinned stat of the approved replacement
    let base = 0;             // staged prefix bytes (append)
    let destSnap = null;

    const stIsFile = existing && regular(existing);
    const newer = existing
      ? srcMtime > 0 && Math.floor(srcMtime / 1000) > Math.floor(existing.mtimeMs / 1000)
      : false;
    switch (policy) {
      case 'skip':
      case 'resume':
        if (existing) return null; // complete or unverifiable → skip
        mustCreate = true;
        break;
      case 'rename':
        if (existing) finalName = await pickRename(dir, name, check);
        mustCreate = true;
        break;
      case 'overwrite':
        if (existing) {
          if (!stIsFile) throw new Error('Refusing to replace a special file');
          replaceDest = existing;
        } else mustCreate = true;
        break;
      case 'newer':
        if (existing) {
          if (!stIsFile) throw new Error('Refusing to replace a special file');
          if (!newer) return null;
          replaceDest = existing;
        } else mustCreate = true;
        break;
      case 'newer-and-larger':
        if (existing) {
          if (!stIsFile) throw new Error('Refusing to replace a special file');
          if (!(newer && size > existing.size)) return null;
          replaceDest = existing;
        } else mustCreate = true;
        break;
      case 'append': {
        if (existing) {
          if (!stIsFile) throw new Error('Refusing to modify a special file');
          replaceDest = existing;
          destSnap = await tf.snapshotFile(dest, MAX_Z_SIZE);
          check();
          // The snapshot we will copy must be the exact inode/version the
          // policy approved.
          if (!sameVersion(
            { dev: destSnap.dev, ino: destSnap.ino, size: destSnap.size,
              mtimeMs: destSnap.mtime, ctimeMs: destSnap.ctime },
            existing)) throw new Error('Destination changed');
          base = destSnap.size;
        } else mustCreate = true;
        break;
      }
      default:
        throw new Error('Unknown conflict policy');
    }
    const finalPath = path.join(dir, finalName);
    check();

    // Staging begins only after the policy decided to receive.
    const stage = await ensureStage(folder, check);
    const partPath = path.join(stage.path, createHash('sha256')
      .update(JSON.stringify([namespace, name, size, srcMtime]))
      .digest('hex') + '.part');
    const flags = NOFOLLOW | NONBLOCK;
    const resumable = policy === 'resume' || policy === 'skip';
    let temp = null, fh = null, pinned = null, initialPrefix = null;
    let claim = false, created = false, published = false, closed = false,
      finalized = false;
    let received = 0, offset = 0, crc32 = 0;

    async function close() {
      if (fh && !closed) { closed = true; await fh.close(); }
    }
    function release() {
      if (claim) { activeParts.delete(partPath); claim = false; }
    }
    // Remove our staging file — only while it is still the exact pinned
    // inode we created/opened, inside the still-pinned stage dir. A
    // resumable nonempty .part is kept when keepPartial.
    async function removeOwned(keepPartial = false, maxLinks = 1) {
      if (!temp || !pinned) return;
      await assertStage(folder, stage, noop);
      const st = await destStat(temp);
      if (!regular(st) || !sameInode(st, pinned) || !isPrivate(st)
        || st.nlink > maxLinks) return;
      if (keepPartial && temp === partPath && st.size > 0 && st.size <= size) return;
      await fs.unlink(temp);
    }
    async function createExclusive(candidate) {
      await assertStage(folder, stage, check);
      check();
      const opened = await fs.open(candidate,
        fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL
        | flags, 0o600);
      temp = candidate; fh = opened; created = true;
      pinned = await fh.stat();
      if (!privateFile(pinned) || pinned.size !== 0) {
        throw new Error('Transfer staging unsafe');
      }
      await assertStage(folder, stage, check);
      const lst = await destStat(temp);
      if (!privateFile(lst) || !sameVersion(lst, pinned)) {
        throw new Error('Transfer staging changed');
      }
    }

    try {
      // Claim the deterministic name synchronously where allowed: resume
      // always claims (duplicate in-flight resume is an error); skip
      // claims only when free (otherwise it uses a random temp).
      if (resumable) {
        if (activeParts.has(partPath)) {
          if (policy === 'resume') {
            throw new Error('Partial download is already in use');
          }
        } else { activeParts.add(partPath); claim = true; }
      }
      if (claim && policy === 'resume') {
        // Reuse only a verified private partial — never truncate or
        // follow whatever happens to sit at the deterministic path.
        const lst = await destStat(partPath);
        if (lst) {
          if (!privateFile(lst) || lst.size > size) {
            throw new Error('Partial file unsafe');
          }
          const opened = await fs.open(partPath, fsConstants.O_RDWR | flags);
          fh = opened; temp = partPath;
          pinned = await fh.stat();
          if (!privateFile(pinned) || !sameVersion(pinned, lst)) {
            throw new Error('Partial file unsafe');
          }
          await assertStage(folder, stage, check);
          received = offset = pinned.size;
          if (offset > 0) {
            initialPrefix = pinned;
            crc32 = await crcPrefix(fh, offset,
              (st) => privateFile(st) && sameVersion(st, pinned), check);
          }
        }
      }
      if (!fh && claim) {
        try { await createExclusive(partPath); }
        catch (err) {
          // EEXIST for skip means a same-named partial appeared (or was
          // left); never touch it — fall back to a random temp.
          if (err.code === 'EEXIST' && policy === 'skip') {
            release();
            await createExclusive(
              path.join(stage.path, `${randomUUID()}.tmp`));
          } else if (err.code === 'EEXIST' && policy === 'resume') {
            throw new Error('Partial download is already in use');
          } else throw err;
        }
      }
      if (!fh) {
        await createExclusive(
          path.join(stage.path, `${randomUUID()}.tmp`));
      }
      if (base > 0) {
        // Append: copy the approved destination prefix into staging via
        // the pinned snapshot reader; wire offsets stay 0-based.
        let copied = 0;
        while (copied < base) {
          const n = Math.min(tf.RANGE_MAX, base - copied);
          const chunk = await tf.readSnapshotRange(destSnap, copied, n, check);
          await writeExact(fh, chunk, copied, check);
          copied += n;
        }
      }
      check();
      await assertStage(folder, stage, check);
    } catch (err) {
      await close().catch(noop);
      // Only entries WE created are ever removed; a resumable nonempty
      // .part is kept for a retry. Pre-existing partials are untouched.
      if (created) await removeOwned(true).catch(noop);
      release();
      throw err instanceof Error ? err : new Error('Download failed');
    }

    return {
      offset,
      crc32,
      async write(pos, buf) {
        check();
        if (closed || finalized) throw new Error('Transfer already finished');
        if (pos !== received || !Buffer.isBuffer(buf)
          || pos + buf.length > size) {
          throw new Error('Unexpected write range');
        }
        if (initialPrefix) {
          // Before the first new byte over a resumed prefix, prove the
          // open fd is still the exact verified partial.
          const st = await fh.stat();
          if (!privateFile(st) || !sameVersion(st, initialPrefix)) {
            throw new Error('Partial file changed');
          }
          initialPrefix = null;
        }
        await writeExact(fh, buf, base + pos, check);
        received += buf.length;
        check();
      },
      async commit() {
        check();
        if (closed || finalized) throw new Error('Transfer already finished');
        if (received !== size) throw new Error('Incomplete file data');
        const st = await fh.stat();
        if (!privateFile(st) || !sameInode(st, pinned)
          || st.size !== base + size
          || (initialPrefix && !sameVersion(st, initialPrefix))) {
          throw new Error('Transfer staging unsafe');
        }
        check();
        if (srcMtime > 0 && srcMtime <= 0xffffffff * 1000) {
          await fh.utimes(new Date(), new Date(srcMtime));
        }
        check();
        await fh.sync();
        const ver = await fh.stat();
        await close();
        await assertStage(folder, stage, check);
        const cur = await destStat(temp);
        if (!privateFile(cur) || !sameVersion(cur, ver)) {
          throw new Error('Transfer staging changed');
        }
        if (!mustCreate) {
          const now = await destStat(finalPath);
          if (!regular(now) || !sameVersion(now, replaceDest)) {
            throw new Error('Destination changed; file not replaced');
          }
        }
        check();
        if (mustCreate) {
          // Exclusive publish: hardlink the staged inode into place,
          // then drop only the stage name. No overwrite fallback.
          try { await fs.link(temp, finalPath); }
          catch (err) {
            if (err.code === 'EEXIST') throw new Error('File already exists');
            throw new Error('Could not save the file');
          }
          published = true; finalized = true;
          await removeOwned(false, 2).catch(noop);
        } else {
          await fs.rename(temp, finalPath);
          published = true; finalized = true;
        }
        release();
      },
      async abort() {
        if (finalized) return;
        finalized = true;
        try {
          await close().catch(noop);
          if (!published) await removeOwned(true).catch(noop);
        } finally { release(); }
      },
    };
  };
}

module.exports = { pinDownloadFolder, createZDownload };
