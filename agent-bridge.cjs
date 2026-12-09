'use strict';

// Local agent bridge: a same-user, same-machine IPC endpoint the bundled
// CLI connects to. POSIX uses an AF_UNIX socket inside a private mkdtemp
// directory (0700); Windows uses an unpredictable named pipe. Exactly one
// newline-terminated UTF-8 JSON request per connection, one reply, then
// close — no HTTP, no TCP, no EOF wait (not portable on named pipes).

const net = require('node:net');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const MAX_CLIENTS = 16;
const MAX_REQUEST = 16 * 1024;
const MAX_REPLY = 32 * 1024;
const MAX_RUN_REPLY = 256 * 1024; // matches the standalone client
const DEADLINE_MS = 3000; // absolute per-connection deadline, not idle
const RUN_DEADLINE_MS = 34_000; // includes response delivery beyond the 30 s SSH budget

const utf8Fatal = () => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

// Optional app-private discovery registry: each enabled bridge publishes
// one unpredictable registration naming only its own private descriptor
// (never the token). The CLI scans just this directory — it never probes
// the user home or general temp space for endpoints.
function defaultAgentDiscoveryDir() {
  return path.join(os.homedir(), '.harbor-terminal', 'agent-v1');
}

// The app dir (~/.harbor-terminal) and the registry dir must each be a
// real, non-symlink directory; on POSIX owned by this user with no
// group/other access. The home itself is never probed.
function checkPrivateDir(st, p) {
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`agent discovery path is not a private directory: ${p}`);
  }
  if (process.platform !== 'win32') {
    if (st.uid !== process.getuid() || (st.mode & 0o077) !== 0) {
      throw new Error(`agent discovery path must be owned and private: ${p}`);
    }
  }
}

// Validate the app parent and the registry dir on write; each level is
// created non-recursively at 0700 only when missing (EEXIST re-validated).
async function ensureDiscoveryDir(dir) {
  for (const p of [path.dirname(dir), dir]) {
    let st = await fsp.lstat(p).catch(() => null);
    if (!st) {
      await fsp.mkdir(p, { mode: 0o700 }).catch((err) => {
        if (err?.code !== 'EEXIST') throw err;
      });
      st = await fsp.lstat(p);
    }
    checkPrivateDir(st, p);
  }
}

// One exclusive 0600 registration written on an opened regular-file FD —
// the payload names the bridge's private descriptor only, never the token.
async function publishDiscovery(dir, connectionFile) {
  await ensureDiscoveryDir(dir);
  const regFile = path.join(dir, `${crypto.randomBytes(8).toString('hex')}.json`);
  const fh = await fsp.open(regFile,
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL
      | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0),
    0o600);
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw new Error('agent registration is not a regular file');
    await fh.writeFile(`${JSON.stringify({ v: 1, connectionFile })}\n`);
  } catch (err) {
    try { await fh.close(); } catch { /* noop */ }
    try { await fsp.unlink(regFile); } catch { /* noop */ }
    throw err;
  }
  await fh.close();
  return regFile;
}

// Start the bridge. `onRequest(validatedReq, disconnectSignal)` returns
// the reply object or a promise for it (async ops such as `run`).
// Resolves { endpoint, connectionFile, dir, stop, stopSync } after the
// connection descriptor has been published (exclusive create, mode 0600).
async function startAgentBridge({ onRequest, tmpDir = os.tmpdir(), discoveryDir = null }) {
  const dir = await fsp.mkdtemp(path.join(tmpDir, 'harbor-ag-'));
  try { await fsp.chmod(dir, 0o700); } catch { /* Windows ACLs handle it */ }
  const endpoint = process.platform === 'win32'
    ? `\\\\.\\pipe\\harbor-agent-${crypto.randomBytes(8).toString('hex')}`
    : path.join(dir, 'bridge.sock');
  const token = crypto.randomBytes(24).toString('base64url'); // 192-bit
  const connectionFile = path.join(dir, 'connection.json');

  const clients = new Set();
  let stopped = false;
  const server = net.createServer((sock) => {
    if (clients.size >= MAX_CLIENTS || stopped) { sock.destroy(); return; }
    clients.add(sock);
    const chunks = [];
    let size = 0;
    let done = false;
    let dispatched = false;
    let maxReply = MAX_REPLY;
    const disconnect = new AbortController();
    const expire = () => sock.destroy();
    let deadline = setTimeout(expire, DEADLINE_MS);
    deadline.unref?.();
    const finish = (reply) => {
      if (done || sock.destroyed) return;
      done = true; // decided — a second frame can never dispatch afterwards
      let out;
      try { out = JSON.stringify(reply); } catch { /* generic internal error below */ }
      if (typeof out !== 'string') out = JSON.stringify({ ok: false, error: 'internal error' });
      if (Buffer.byteLength(out) + 1 > maxReply) out = JSON.stringify({ ok: false, error: 'reply too large' });
      try {
        sock.write(`${out}\n`, () => { try { sock.end(); } catch { /* noop */ } });
      } catch { try { sock.destroy(); } catch { /* noop */ } }
    };
    sock.on('data', (chunk) => {
      if (done || dispatched) return;
      size += chunk.length;
      // Byte bound applies even when the newline rides an oversize chunk.
      if (size > MAX_REQUEST) { finish({ ok: false, error: 'request too large' }); return; }
      chunks.push(chunk);
      const buf = chunks.length === 1 ? chunk : Buffer.concat(chunks);
      const nl = buf.indexOf(0x0a);
      if (nl < 0) return; // keep accumulating until the frame terminates
      // A complete first line must be the whole buffered data: co-buffered
      // trailing bytes or multiple lines are rejected outright.
      if (nl !== buf.length - 1) { finish({ ok: false, error: 'one framed request per connection' }); return; }
      let text;
      try {
        // Fatal decode: split multibyte is assembled above, malformed bytes
        // are an error — never silently erased or replaced.
        text = utf8Fatal().decode(buf.subarray(0, nl));
      } catch { finish({ ok: false, error: 'request is not valid UTF-8' }); return; }
      let req;
      try { req = JSON.parse(text); } catch { finish({ ok: false, error: 'bad JSON' }); return; }
      // Full validation before any dispatch: versioned envelope plus the
      // per-enable secret token. The token lives in this process and the
      // private connection descriptor only — never renderer/env/clipboard.
      if (!req || req.v !== 1 || req.token !== token || typeof req.op !== 'string') {
        finish({ ok: false, error: 'unauthorized' });
        return;
      }
      dispatched = true;
      chunks.length = 0;
      // Only an authenticated `run` earns the longer deadline — the reply
      // carries bounded remote output, so its frame may be much wider.
      if (req.op === 'run') {
        maxReply = MAX_RUN_REPLY;
        clearTimeout(deadline);
        deadline = setTimeout(expire, RUN_DEADLINE_MS);
        deadline.unref?.();
      }
      Promise.resolve().then(() => {
        if (!sock.destroyed) return onRequest(req, disconnect.signal);
      }).then((reply) => {
        finish(reply && typeof reply === 'object' ? reply : { ok: false, error: 'internal error' });
      }, () => finish({ ok: false, error: 'agent request failed' }));
    });
    sock.on('error', () => {});
    sock.on('close', () => { clients.delete(sock); clearTimeout(deadline); disconnect.abort(); });
  });
  server.on('error', () => {});

  let discoveryFile = null;
  const removeFiles = () => {
    // Remove only our own files — the registration first so no client can
    // resolve a live bridge from a stale entry, then the descriptor so no
    // stale endpoint survives, then socket + dir.
    if (discoveryFile) { try { fs.unlinkSync(discoveryFile); } catch { /* gone */ } }
    try { fs.unlinkSync(connectionFile); } catch { /* already gone */ }
    if (process.platform !== 'win32') { try { fs.unlinkSync(endpoint); } catch { /* noop */ } }
    try { fs.rmdirSync(dir); } catch { /* leftover foreign content stays */ }
  };

  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(endpoint, resolve);
    });
    // Publish the descriptor only after listen succeeds: exclusive create,
    // owner-private mode, sibling of the POSIX socket.
    await fsp.writeFile(connectionFile,
      `${JSON.stringify({ v: 1, endpoint, token })}\n`,
      { flag: 'wx', mode: 0o600 });
    // Optional discovery registry — a registration failure fails closed:
    // a bridge that cannot be announced correctly does not stay up.
    if (discoveryDir) {
      discoveryFile = await publishDiscovery(discoveryDir, connectionFile);
    }
  } catch (err) {
    try { server.close(); } catch { /* noop */ }
    removeFiles(); // only the known descriptor/socket/owned empty dir
    throw err;
  }

  const halt = () => {
    stopped = true;
    for (const sock of [...clients]) { try { sock.destroy(); } catch { /* noop */ } }
    clients.clear();
    try { server.close(); } catch { /* noop */ }
  };
  const stop = async () => {
    if (stopped) return;
    halt();
    await new Promise((resolve) => server.close(resolve));
    removeFiles();
  };
  // Synchronous variant for quit/exit paths where a promise can't settle.
  const stopSync = () => { if (!stopped) { halt(); removeFiles(); } };
  return { endpoint, connectionFile, dir, discoveryFile, stop, stopSync };
}

module.exports = { startAgentBridge, defaultAgentDiscoveryDir, MAX_CLIENTS, MAX_REQUEST, MAX_REPLY, DEADLINE_MS };
