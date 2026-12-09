#!/usr/bin/env node
'use strict';

// Harbor Terminal agent CLI — standalone, Node stdlib only.
//   node harbor-agent.cjs [--connection FILE] list
//   node harbor-agent.cjs [--connection FILE] exec SESSION_ID --command LINE
//   node harbor-agent.cjs [--connection FILE] exec SESSION_ID --stdin
//   node harbor-agent.cjs [--connection FILE] propose SESSION_ID --command LINE
//   node harbor-agent.cjs [--connection FILE] propose SESSION_ID --stdin
//   node harbor-agent.cjs [--connection FILE] status PROPOSAL_ID
//   node harbor-agent.cjs [--connection FILE] inspect SESSION_ID
// Without --connection, the app-private discovery registry under
// ~/.harbor-terminal/agent-v1 is scanned for exactly one responding
// bridge; anything else needs the explicit descriptor.
// One framed JSON request per connection; one JSON reply on stdout.
// Errors go to stderr with a nonzero exit.

const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const fsp = require('node:fs/promises');
const fs = require('node:fs');

const MAX_STDIN = 16 * 1024;
const MAX_REPLY = 32 * 1024;
const MAX_DESC = 4096;
const TOKEN_RE = /^[A-Za-z0-9_-]{16,128}$/;

const MAX_REG_FILES = 64;
const MAX_REG_PROBES = 16;
const REG_NAME = /^[0-9a-f]{16}\.json$/;

const USAGE = `Usage:
  node harbor-agent.cjs [--connection FILE] list
  node harbor-agent.cjs [--connection FILE] exec SESSION_ID (--command LINE | --stdin)
  node harbor-agent.cjs [--connection FILE] propose SESSION_ID (--command LINE | --stdin)
  node harbor-agent.cjs [--connection FILE] status PROPOSAL_ID
  node harbor-agent.cjs [--connection FILE] inspect SESSION_ID
Prints JSON to stdout. exec immediately sends a command to a built-in SSH
terminal authorized for Local CLI control at Connect. propose queues a command
for review in Harbor. inspect reads connection/upload status for authorized
sessions. Without --connection, exactly one running bridge is auto-discovered
from ~/.harbor-terminal/agent-v1.`;

function defaultAgentDiscoveryDir() {
  return path.join(os.homedir(), '.harbor-terminal', 'agent-v1');
}

function fail(msg, code = 1) {
  process.stderr.write(`${msg}\n`);
  process.exit(code);
}

// Connection-descriptor validation, kept self-contained: a packaged build
// ships this file next to app.asar with no other modules beside it.
// The descriptor must be an absolute regular file of bounded size read on
// an opened FD; POSIX endpoints must be an actual socket named
// bridge.sock sibling of the descriptor; Windows endpoints must match the
// strict unpredictable pipe-name shape. Token must look like our token.
// Bounded read of a regular file on an opened nofollow FD — descriptor and
// registration files share exactly this access pattern. O_NONBLOCK keeps
// the open itself from blocking on a FIFO masquerading as a descriptor.
// `strictOwner` (auto-discovery only) additionally demands an
// owner-private file verified on the opened FD itself.
async function readBoundedFile(filePath, max, strictOwner = false) {
  const fh = await fsp.open(filePath, fs.constants.O_RDONLY
    | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
  try {
    const st = await fh.stat();
    if (!st.isFile() || st.size === 0 || st.size > max) throw new Error('invalid file');
    if (strictOwner && process.platform !== 'win32'
        && (st.uid !== process.getuid() || (st.mode & 0o077) !== 0)) {
      throw new Error('invalid file');
    }
    const { bytesRead, buffer } = await fh.read(Buffer.alloc(st.size), 0, st.size, 0);
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, bytesRead));
  } finally {
    await fh.close();
  }
}

async function readConnectionFile(filePath, strictOwner = false) {
  if (typeof filePath !== 'string' || !path.isAbsolute(filePath)) {
    throw new Error('--connection requires an absolute file path');
  }
  const bad = () => { throw new Error('invalid connection descriptor'); };
  const text = await readBoundedFile(filePath, MAX_DESC, strictOwner).catch(() => bad());
  let desc;
  try { desc = JSON.parse(text); } catch { bad(); }
  if (!desc || desc.v !== 1 || typeof desc.endpoint !== 'string'
    || typeof desc.token !== 'string' || !TOKEN_RE.test(desc.token)) {
    bad();
  }
  if (process.platform === 'win32') {
    if (!/^\\\\\.\\pipe\\harbor-agent-[0-9a-f]{16}$/.test(desc.endpoint)) {
      throw new Error('connection endpoint is not a Harbor agent pipe');
    }
  } else {
    const ep = path.resolve(desc.endpoint);
    if (path.basename(ep) !== 'bridge.sock'
      || path.dirname(ep) !== path.resolve(path.dirname(filePath))) {
      throw new Error('connection endpoint is not a sibling agent socket');
    }
    const st = await fsp.stat(ep).catch(() => null);
    if (!st || !st.isSocket()) throw new Error('connection endpoint is not a live socket');
    desc.endpoint = ep;
  }
  return { endpoint: desc.endpoint, token: desc.token };
}

async function readStdin() {
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > MAX_STDIN) fail('stdin input too large');
    chunks.push(chunk);
  }
  // Fatal UTF-8: malformed input is rejected, never silently replaced;
  // interior spacing is retained verbatim.
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks));
  } catch { fail('stdin is not valid UTF-8'); }
  // Strip at most one trailing line ending — a single LF or CRLF.
  if (text.endsWith('\r\n')) text = text.slice(0, -2);
  else if (text.endsWith('\n')) text = text.slice(0, -1);
  return text;
}

// One framed request per connection: write the frame, accept exactly one
// newline-terminated reply whose LF is the final buffered byte, close.
function request(endpoint, token, req) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(endpoint);
    const chunks = [];
    let size = 0;
    let settled = false;
    const done = (fn, v) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      try { sock.destroy(); } catch { /* noop */ }
      fn(v);
    };
    const deadline = setTimeout(() => done(reject, new Error('bridge timeout')), 5000);
    deadline.unref?.();
    sock.on('connect', () => sock.write(`${JSON.stringify({ v: 1, token, ...req })}\n`));
    sock.on('data', (d) => {
      if (settled) return;
      size += d.length;
      if (size > MAX_REPLY) { done(reject, new Error('reply too large')); return; }
      chunks.push(d);
      const buf = Buffer.concat(chunks);
      const nl = buf.indexOf(0x0a);
      if (nl < 0) return;
      if (nl !== buf.length - 1) { done(reject, new Error('bad bridge reply')); return; }
      let text;
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(buf.subarray(0, nl));
      } catch { done(reject, new Error('bad bridge reply')); return; }
      try { done(resolve, JSON.parse(text)); } catch { done(reject, new Error('bad bridge reply')); }
    });
    sock.on('error', (e) => done(reject, e));
    sock.on('close', () => done(reject, new Error('bridge closed without a reply')));
  });
}

// The registry dir, its app parent, and any descriptor dir auto-discovery
// trusts must each be a real non-symlink directory; on POSIX owned by this
// user with no group/other access. The home itself is never probed.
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

// A registration may only point at a descriptor inside a bridge-private
// `harbor-ag-XXXXXX` dir (the actual mkdtemp naming): basename fixed as
// `connection.json`, directory and file both owner-private, never on a
// UNC/remote path. Anything else is ignored rather than followed.
async function discoveredConnection(filePath) {
  if (process.platform === 'win32'
      && (filePath.startsWith('\\\\') || filePath.startsWith('//'))) {
    throw new Error('invalid connection descriptor');
  }
  if (path.basename(filePath) !== 'connection.json') {
    throw new Error('invalid connection descriptor');
  }
  if (!/^harbor-ag-[A-Za-z0-9]{6}$/.test(path.basename(path.dirname(filePath)))) {
    throw new Error('invalid connection descriptor');
  }
  checkPrivateDir(await fsp.lstat(path.dirname(filePath)), path.dirname(filePath));
  const lst = await fsp.lstat(filePath);
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new Error('invalid connection descriptor');
  }
  if (process.platform !== 'win32' && lst.uid !== process.getuid()) {
    throw new Error('invalid connection descriptor');
  }
  return readConnectionFile(filePath, true);
}

// Scan the app-private registry only: a bounded opendir over the whole
// directory (fails closed past MAX_REG_FILES entries), each registration
// validated and its descriptor re-checked through the same private-dir +
// sibling-socket rules as --connection. Every valid registration is
// collected first — more live candidates than the cap fails closed rather
// than choosing while another is uninspected — then read-only `list`
// probes run in parallel under the normal deadline; exactly one
// responder is usable.
async function discoverResponding(dir) {
  const parentSt = await fsp.lstat(path.dirname(dir)).catch(() => null);
  const dirSt = await fsp.lstat(dir).catch(() => null);
  // A missing registry/app dir means no bridge — never create it; an
  // existing but unsafe one fails closed.
  if (!dirSt || !parentSt) return [];
  checkPrivateDir(parentSt, path.dirname(dir));
  checkPrivateDir(dirSt, dir);
  const names = [];
  const dh = await fsp.opendir(dir).catch(() => null);
  if (!dh) return [];
  for await (const ent of dh) {
    names.push(ent.name);
    if (names.length > MAX_REG_FILES) {
      throw new Error(`agent registry exceeds ${MAX_REG_FILES} entries`);
    }
  }
  const conns = new Map(); // de-duped by the exact descriptor path
  for (const name of names) {
    if (!REG_NAME.test(name)) continue;
    let conn;
    let connectionFile;
    try {
      const reg = JSON.parse(
        await readBoundedFile(path.join(dir, name), MAX_DESC, true));
      if (!reg || reg.v !== 1 || typeof reg.connectionFile !== 'string'
          || !path.isAbsolute(reg.connectionFile)) continue;
      connectionFile = reg.connectionFile;
      conn = await discoveredConnection(connectionFile);
    } catch { continue; } // malformed/stale registration
    if (conns.has(connectionFile)) continue;
    if (conns.size >= MAX_REG_PROBES) {
      throw new Error(`agent registry exceeds ${MAX_REG_PROBES} live registrations`);
    }
    conns.set(connectionFile, conn);
  }
  const responding = [];
  await Promise.all([...conns.values()].map(async (conn) => {
    try {
      const listReply = await request(conn.endpoint, conn.token, { op: 'list' });
      if (listReply && listReply.ok === true) {
        responding.push({ endpoint: conn.endpoint, token: conn.token, listReply });
      }
    } catch { /* dead endpoint */ }
  }));
  return responding;
}

// argv is the argument list after `node script`. --help/-h is only valid
// standalone; --connection is optional but must be the leading option so
// command literals are never mistaken for flags. Without it exactly one
// responding bridge is required.
function parseArgs(argv) {
  if (argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h')) {
    return { help: true };
  }
  let connectionFile = null;
  let args = argv;
  if (argv[0] === '--connection') {
    if (typeof argv[1] !== 'string' || !argv[1]) throw new Error(USAGE);
    connectionFile = argv[1];
    args = argv.slice(2);
  }
  const op = args[0];
  if (op === 'list' && args.length === 1) return { connectionFile, req: { op: 'list' } };
  if ((op === 'exec' || op === 'propose') && args.length >= 3) {
    const sessionId = args[1];
    if (args[2] === '--command' && args.length === 4) {
      return { connectionFile, req: { op, sessionId, command: args[3] } };
    }
    if (args[2] === '--stdin' && args.length === 3) {
      return { connectionFile, stdin: true, req: { op, sessionId } };
    }
    throw new Error(USAGE);
  }
  if (op === 'inspect' && args.length === 2) {
    return { connectionFile, req: { op: 'inspect', sessionId: args[1] } };
  }
  if (op === 'status' && args.length === 2) {
    return { connectionFile, req: { op: 'status', id: args[1] } };
  }
  throw new Error(USAGE);
}

async function main() {
  let parsed;
  try { parsed = parseArgs(process.argv.slice(2)); }
  catch (err) { fail(err.message, 2); return; }
  if (parsed.help) { process.stdout.write(`${USAGE}\n`); return; }
  if (parsed.stdin) parsed.req.command = await readStdin();
  let endpoint;
  let token;
  if (parsed.connectionFile) {
    ({ endpoint, token } = await readConnectionFile(parsed.connectionFile));
  } else {
    const responding = await discoverResponding(defaultAgentDiscoveryDir());
    if (responding.length === 0) {
      fail('no running Harbor agent bridge — enable the Local CLI Agent in Harbor first');
    }
    if (responding.length > 1) {
      fail(`${responding.length} Harbor agent bridges are running — pass --connection FILE to choose`);
    }
    if (parsed.req.op === 'list') {
      // The probe already answered list — print it, no second request.
      process.stdout.write(`${JSON.stringify(responding[0].listReply)}\n`);
      return;
    }
    ({ endpoint, token } = responding[0]);
  }
  const reply = await request(endpoint, token, parsed.req);
  process.stdout.write(`${JSON.stringify(reply)}\n`);
  if (!reply || reply.ok !== true) process.exitCode = 1;
}

if (require.main === module) {
  main().catch((err) => fail(String(err && err.message ? err.message : err)));
}

module.exports = { readConnectionFile, readBoundedFile, discoverResponding,
  defaultAgentDiscoveryDir, parseArgs, USAGE, MAX_REPLY, MAX_STDIN, MAX_DESC };
