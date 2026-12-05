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
const DEADLINE_MS = 3000; // absolute per-connection deadline, not idle

const utf8Fatal = () => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

// Start the bridge. `onRequest(validatedReq)` returns the reply object.
// Resolves { endpoint, connectionFile, dir, stop, stopSync } after the
// connection descriptor has been published (exclusive create, mode 0600).
async function startAgentBridge({ onRequest, tmpDir = os.tmpdir() }) {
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
    const deadline = setTimeout(() => { try { sock.destroy(); } catch { /* noop */ } }, DEADLINE_MS);
    deadline.unref?.();
    const finish = (reply) => {
      if (done) return;
      done = true; // decided — a second frame can never dispatch afterwards
      let out = JSON.stringify(reply);
      if (Buffer.byteLength(out) > MAX_REPLY) out = JSON.stringify({ ok: false, error: 'reply too large' });
      try {
        sock.write(`${out}\n`, () => { try { sock.end(); } catch { /* noop */ } });
      } catch { try { sock.destroy(); } catch { /* noop */ } }
    };
    sock.on('data', (chunk) => {
      if (done) return;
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
      let reply;
      try {
        reply = onRequest(req);
      } catch (err) {
        reply = { ok: false, error: String(err && err.message ? err.message : err).slice(0, 160) };
      }
      finish(reply && typeof reply === 'object' ? reply : { ok: false, error: 'internal error' });
    });
    sock.on('error', () => {});
    sock.on('close', () => { clients.delete(sock); clearTimeout(deadline); });
  });
  server.on('error', () => {});

  const removeFiles = () => {
    // Remove only our own files — connection.json first so no client can
    // resolve a live socket from a stale descriptor, then socket + dir.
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
  return { endpoint, connectionFile, dir, stop, stopSync };
}

module.exports = { startAgentBridge, MAX_CLIENTS, MAX_REQUEST, MAX_REPLY, DEADLINE_MS };
