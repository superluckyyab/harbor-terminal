'use strict';
// Focused tests for the recursive SFTP drop planner/executor: canonical
// local pins, remote directory verification, absence semantics, grants.
const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { planSftpDrop, uploadSftpDrop } = require('../../src/core/transfer/sftp/drop.cjs');
const { SSH_FX } = require('../../src/core/transfer/sftp/client.cjs');

const noop = () => {};
const errCode = (code) => Object.assign(new Error('sftp'), { sftpCode: code });

async function mkTmp(t) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'zdrop-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }).catch(() => {}));
  return dir;
}

// Minimal SFTP client double: a remote tree of dirs/files. `redirect`
// rewrites realpath answers to simulate a symlinked/redirected parent.
function fakeRemote({ dirs = new Set(['/']), files = new Map(), redirect = null, lstatHook = null } = {}) {
  const calls = { mkdir: [], upload: [] };
  const client = {
    calls,
    async lstat(p) {
      if (lstatHook) return lstatHook(p);
      if (dirs.has(p)) return { kind: 'dir' };
      if (files.has(p)) return { kind: 'file' };
      throw errCode(SSH_FX.NO_SUCH_FILE);
    },
    async realpath(p) {
      const r = redirect?.(p) ?? p;
      if (!dirs.has(r) && !files.has(r)) throw errCode(SSH_FX.NO_SUCH_FILE);
      return r;
    },
    async mkdir(p) { calls.mkdir.push(p); dirs.add(p); },
    async uploadSource(p, source, { check = noop, onProgress = noop } = {}) {
      calls.upload.push(p);
      check();
      files.set(p, Buffer.alloc(0));
      let off = 0;
      while (off < source.size) {
        const n = Math.min(64 * 1024, source.size - off);
        await source.read(off, n);
        off += n;
        onProgress(off, source.size);
      }
      if (source.verify) await source.verify();
    },
  };
  return client;
}

test('remote cwd "/" joins paths without a stray slash', async (t) => {
  const dir = await mkTmp(t);
  await fsp.writeFile(path.join(dir, 'a.txt'), 'hi');
  const plan = await planSftpDrop([path.join(dir, 'a.txt')], noop);
  const client = fakeRemote({ dirs: new Set(['/']) });
  const res = await uploadSftpDrop(client, '/', plan);
  assert.equal(res.files, 1);
  assert.deepEqual(client.calls.upload, ['/a.txt']);
});

test('compose-collision across different parents is refused at plan', async (t) => {
  const dir = await mkTmp(t);
  const p1 = path.join(dir, 'one');
  const p2 = path.join(dir, 'two');
  await fsp.mkdir(p1); await fsp.mkdir(p2);
  await fsp.writeFile(path.join(p1, 'A.bin'), 'x');
  await fsp.writeFile(path.join(p2, 'a.bin'), 'y');
  await assert.rejects(
    planSftpDrop([path.join(p1, 'A.bin'), path.join(p2, 'a.bin')], noop),
    /Duplicate name in drop/);
});

test('unicode names keep their original spelling in the plan', async (t) => {
  const dir = await mkTmp(t);
  const name = 'Ångström.bin';
  await fsp.writeFile(path.join(dir, name), 'u');
  const plan = await planSftpDrop([path.join(dir, name)], noop);
  assert.equal(plan.items[0].parts[0], name);
});

test('nested renamed-and-replaced local dir fails the pin check', async (t) => {
  const dir = await mkTmp(t);
  const root = path.join(dir, 'root');
  const inner = path.join(root, 'inner');
  await fsp.mkdir(inner, { recursive: true });
  await fsp.mkdir(path.join(root, 'empty'));
  await fsp.writeFile(path.join(inner, 'f.txt'), 'data');
  // Planner with a check that swaps `inner` midway: simulate by planning
  // normally first, then proving upload pins reverify — here we revoke
  // the directory between plan and upload.
  const plan = await planSftpDrop([root], noop);
  const away = path.join(dir, 'inner-away');
  await fsp.rename(inner, away);
  await fsp.mkdir(inner);
  const client = fakeRemote({ dirs: new Set(['/r']) });
  await assert.rejects(
    uploadSftpDrop(client, '/r', plan),
    /Upload source directory changed/);
});

test('symlinked/redirected remote parent blocks mkdir and open', async (t) => {
  const dir = await mkTmp(t);
  const root = path.join(dir, 'root');
  await fsp.mkdir(root);
  await fsp.writeFile(path.join(root, 'f.txt'), 'data');
  const plan = await planSftpDrop([root], noop);
  // realpath('/r') answers '/elsewhere' — a redirected parent must refuse.
  const client = fakeRemote({
    dirs: new Set(['/r', '/elsewhere', '/elsewhere/root']),
    redirect: (p) => p.replace(/^\/r(?=\/|$)/, '/elsewhere'),
  });
  await assert.rejects(
    uploadSftpDrop(client, '/r', plan),
    /Remote directory changed/);
  assert.deepEqual(client.calls.mkdir, []);
  assert.deepEqual(client.calls.upload, []);
});

test('only NO_SUCH_FILE is treated as remote absence', async (t) => {
  const dir = await mkTmp(t);
  await fsp.writeFile(path.join(dir, 'a.txt'), 'x');
  const plan = await planSftpDrop([path.join(dir, 'a.txt')], noop);
  // lstat answers PERMISSION_DENIED for the child — must propagate, not
  // be mistaken for absence→open.
  const client = fakeRemote({
    dirs: new Set(['/r']),
    lstatHook: async (p) => {
      if (p === '/r') return { kind: 'dir' };
      if (p === '/r/a.txt') throw errCode(SSH_FX.PERMISSION_DENIED);
      throw errCode(SSH_FX.NO_SUCH_FILE);
    },
  });
  await assert.rejects(
    uploadSftpDrop(client, '/r', plan),
    (e) => e.sftpCode === SSH_FX.PERMISSION_DENIED);
  assert.deepEqual(client.calls.upload, []);
});

test('stale grant mid-copy stops before any second file', async (t) => {
  const dir = await mkTmp(t);
  await fsp.writeFile(path.join(dir, 'a.bin'), 'first');
  await fsp.writeFile(path.join(dir, 'b.bin'), 'second');
  const plan = await planSftpDrop(
    [path.join(dir, 'a.bin'), path.join(dir, 'b.bin')], noop);
  let granted = true;
  const check = () => { if (!granted) throw new Error('grant revoked'); };
  const client = fakeRemote({
    dirs: new Set(['/r']),
    files: new Map(),
  });
  // Revoke the grant inside the first upload's progress callback.
  const orig = client.uploadSource;
  client.uploadSource = async (p, source, opts = {}) => {
    const inner = opts.onProgress ?? noop;
    return orig(p, source, {
      ...opts,
      check: opts.check ?? noop,
      onProgress: (w, t2) => { inner(w, t2); granted = false; },
    });
  };
  await assert.rejects(
    uploadSftpDrop(client, '/r', plan, { check }),
    /grant revoked/);
  assert.equal(client.calls.upload.length, 1, 'no second file after revoke');
});
