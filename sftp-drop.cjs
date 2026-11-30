'use strict';

// Drag-and-drop upload planning for SFTP: walks approved local roots
// (files and directories) into a bounded preorder plan, then executes it
// with no-overwrite remote semantics. Local paths come only from
// Electron's webUtils.getPathForFile via the drop IPC; every directory in
// a file's ancestry is pinned by dev/ino and re-verified before its file
// is read or its remote parent is trusted.

const fs = require('node:fs/promises');
const path = require('node:path');
const tf = require('./transfer-file.cjs');
const { validateRemoteName, SSH_FX } = require('./sftp-client.cjs');

const MAX_ENTRIES = 4096;   // files + dirs counted across all roots
const MAX_DEPTH = 32;
const MAX_TOTAL = 0xffffffff; // aggregate planned file bytes
const MAX_REMOTE_PATH = 1024;

// A remote leaf must satisfy the wire name rules AND be portable to
// Windows/macOS destinations on the far side (no trailing dot/space, no
// device names, no characters illegal on NTFS).
function safeLeaf(name) {
  validateRemoteName(name);
  if (Buffer.byteLength(name) > 255 || /[:<>"|?*]|[. ]$/.test(name)
    || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) {
    throw new Error('Unsupported file name in drop');
  }
  return name; // keep actual local spelling; normalize only collision keys
}

function uniqueName(seen, name) {
  const key = name.normalize('NFC').toLowerCase();
  if (seen.has(key)) throw new Error('Duplicate name in drop');
  seen.add(key);
  return safeLeaf(name);
}

async function localStat(p) {
  try { return await fs.lstat(p); }
  catch { throw new Error('Upload source could not be read'); }
}

// Re-lstat every pinned directory ancestor: a swapped or replaced
// directory chain invalidates the whole item.
async function verifyDirs(pins, check) {
  for (const pin of pins) {
    check();
    const st = await localStat(pin.path);
    if (!st.isDirectory() || st.isSymbolicLink()
      || st.dev !== pin.dev || st.ino !== pin.ino) {
      throw new Error('Upload source directory changed');
    }
  }
  check();
}

// Plan a drop: preorder items {parts, kind:'dir'|'file', source?, pins}
// where parts are remote leaf names relative to the drop's parent (each
// root contributes its own leaf as parts[0]). Only metadata is read —
// no file bytes, no remote requests happen during planning.
async function planSftpDrop(paths, check = () => {}) {
  if (!Array.isArray(paths) || paths.length === 0
    || paths.length > tf.DROP_MAX_FILES) {
    throw new Error(`Drop needs 1-${tf.DROP_MAX_FILES} files or folders.`);
  }
  const items = [];
  let fileCount = 0, dirCount = 0, total = 0, counted = 0;
  const rootsSeen = new Set();

  const count = () => {
    counted += 1;
    if (counted > MAX_ENTRIES) throw new Error('Drop exceeds 4096 entries');
  };

  async function walk(abs, parts, parents, selected) {
    if (parts.length > MAX_DEPTH + 1) {
      throw new Error('Drop folders nested too deeply');
    }
    check();
    const st = await localStat(abs);
    check();
    if (selected && (st.dev !== selected.dev || st.ino !== selected.ino)) {
      throw new Error('Upload source changed');
    }
    if (st.isSymbolicLink() || (!st.isFile() && !st.isDirectory())) {
      throw new Error('Drop supports regular files and folders only');
    }
    if (st.isFile()) {
      const src = await tf.snapshotFile(abs, MAX_TOTAL);
      check();
      if (!tf.sameFile(st, src)) throw new Error('Upload source changed');
      await verifyDirs(parents, check);
      count();
      total += src.size;
      if (total > MAX_TOTAL) throw new Error('Drop is too large');
      items.push({ parts, kind: 'file', source: src, pins: parents });
      fileCount += 1;
      return;
    }
    const pins = parents.concat({ path: abs, dev: st.dev, ino: st.ino });
    count();
    items.push({ parts, kind: 'dir', pins });
    dirCount += 1;
    await verifyDirs(pins, check);
    let dh;
    try { dh = await fs.opendir(abs); }
    catch { throw new Error('Upload source could not be read'); }
    try {
      await verifyDirs(pins, check);
      const seen = new Set();
      for await (const ent of dh) {
        check();
        const name = ent.name;
        if (name === '.' || name === '..') continue;
        if (!ent.isFile() && !ent.isDirectory()) {
          throw new Error('Drop supports regular files and folders only');
        }
        uniqueName(seen, name);
        await walk(path.join(abs, name), parts.concat(name), pins);
      }
    } finally { await dh.close().catch(() => {}); }
    await verifyDirs(pins, check);
  }

  for (const p of paths) {
    check();
    tf.validateLocalPath(p);
    const leaf = uniqueName(rootsSeen, path.basename(p));
    // Refuse a symlinked root before canonicalizing: lstat first, then
    // prove the realpath resolves to the same inode.
    const st = await localStat(p);
    check();
    if (st.isSymbolicLink() || (!st.isFile() && !st.isDirectory())) {
      throw new Error('Drop supports regular files and folders only');
    }
    if (st.isFile()) {
      await walk(p, [leaf], [], st);
      continue;
    }
    // A dropped directory that is not already canonical is resolved —
    // but only if the resolved inode is the same one we lstat'd.
    const real = await fs.realpath(p).catch(() => {
      throw new Error('Upload source could not be read');
    });
    await walk(real, [leaf], [], st);
  }
  // Bound each remote relative path before any remote request.
  for (const item of items) {
    if (Buffer.byteLength(item.parts.join('/'), 'utf8') > MAX_REMOTE_PATH) {
      throw new Error('Remote path too long in drop');
    }
  }
  return { items, fileCount, dirCount, total };
}

// Execute a plan against `client` at canonical remote `cwd`. No
// overwrite: files are OPEN WRITE|CREAT|EXCL; directories are created
// only when absent and must resolve to themselves afterwards. SFTP v3
// has no atomic openat, so this is best-effort — never claimed race-free.
async function uploadSftpDrop(client, cwd, plan, { check = () => {}, onProgress = () => {} } = {}) {
  // Canonical absolute cwd: '/' is fine, anything else must not carry a
  // trailing slash so path.posix.join stays exact.
  if (typeof cwd !== 'string' || !cwd.startsWith('/')
    || (cwd.length > 1 && cwd.endsWith('/'))) {
    throw new Error('Invalid remote directory');
  }
  const absPaths = plan.items.map(({ parts }) => {
    const full = path.posix.join(cwd, ...parts);
    if (Buffer.byteLength(full) > MAX_REMOTE_PATH) {
      throw new Error('Remote path too long in drop');
    }
    return full;
  });
  let files = 0, folders = 0, bytes = 0;

  async function statRemote(p) {
    check();
    try {
      const st = await client.lstat(p);
      check();
      return st;
    } catch (e) {
      if (e.sftpCode === SSH_FX.NO_SUCH_FILE) { check(); return null; }
      throw e;
    }
  }
  async function requireDir(p) {
    if ((await statRemote(p))?.kind !== 'dir') {
      throw new Error('Remote directory changed');
    }
    const resolved = await client.realpath(p);
    check();
    if (resolved !== p) throw new Error('Remote directory changed');
  }

  await requireDir(cwd);
  for (let i = 0; i < plan.items.length; i += 1) {
    const item = plan.items[i];
    const remotePath = absPaths[i];
    check();
    await verifyDirs(item.pins, check);
    await requireDir(path.posix.dirname(remotePath));
    check();
    if (item.kind === 'dir') {
      onProgress(bytes, plan.total, files, item);
      const st = await statRemote(remotePath);
      if (!st) {
        check();
        await client.mkdir(remotePath);
      } else if (st.kind !== 'dir') {
        throw new Error('Remote name already exists');
      }
      await requireDir(remotePath); // merge verified dirs, keep empties
      folders += 1;
      continue;
    }
    if (await statRemote(remotePath)) {
      throw new Error('Remote file already exists');
    }
    check();
    const src = item.source;
    const source = {
      size: src.size,
      read: async (o, n) => {
        check();
        await verifyDirs(item.pins, check);
        return tf.readSnapshotRange(src, o, n, check);
      },
      verify: async () => {
        await verifyDirs(item.pins, check);
        await tf.verifySnapshot(src, check);
      },
    };
    check();
    await source.verify();
    check();
    try {
      await client.uploadSource(remotePath, source, {
        check,
        onProgress: (w) => onProgress(bytes + w, plan.total, files, item),
      });
    } catch (err) {
      if (err?.sftpCode === SSH_FX.NO_SUCH_FILE) {
        throw new Error('Remote directory changed');
      }
      throw err;
    }
    check();
    bytes += src.size;
    files += 1;
    onProgress(bytes, plan.total, files, item);
  }
  return { files, folders, bytes };
}

module.exports = { planSftpDrop, uploadSftpDrop, MAX_ENTRIES, MAX_DEPTH, MAX_TOTAL };
