#!/usr/bin/env node
'use strict';

// Harbor Terminal agent CLI — standalone, Node stdlib only.
//   node harbor-agent.cjs --connection FILE list
//   node harbor-agent.cjs --connection FILE propose SESSION_ID --command LINE
//   node harbor-agent.cjs --connection FILE propose SESSION_ID --stdin
//   node harbor-agent.cjs --connection FILE status PROPOSAL_ID
// One framed JSON request per connection; one JSON reply on stdout.
// Errors go to stderr with a nonzero exit.

const net = require('node:net');
const path = require('node:path');
const fsp = require('node:fs/promises');
const fs = require('node:fs');

const MAX_STDIN = 16 * 1024;
const MAX_REPLY = 32 * 1024;
const MAX_DESC = 4096;
const TOKEN_RE = /^[A-Za-z0-9_-]{16,128}$/;

const USAGE = `Usage:
  node harbor-agent.cjs --connection FILE list
  node harbor-agent.cjs --connection FILE propose SESSION_ID (--command LINE | --stdin)
  node harbor-agent.cjs --connection FILE status PROPOSAL_ID
Prints JSON to stdout. propose queues a command for review in Harbor —
it never executes anything itself.`;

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
async function readConnectionFile(filePath) {
  if (typeof filePath !== 'string' || !path.isAbsolute(filePath)) {
    throw new Error('--connection requires an absolute file path');
  }
  const bad = () => { throw new Error('invalid connection descriptor'); };
  let text;
  const fh = await fsp.open(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0))
    .catch(() => bad());
  try {
    const st = await fh.stat();
    if (!st.isFile() || st.size === 0 || st.size > MAX_DESC) bad();
    const { bytesRead, buffer } = await fh.read(Buffer.alloc(st.size), 0, st.size, 0);
    text = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, bytesRead));
  } finally {
    await fh.close();
  }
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

// argv is the argument list after `node script`. --help/-h is only valid
// standalone; --connection must be the leading option so command literals
// are never mistaken for flags.
function parseArgs(argv) {
  if (argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h')) {
    return { help: true };
  }
  if (argv[0] !== '--connection' || typeof argv[1] !== 'string' || !argv[1]) {
    throw new Error(USAGE);
  }
  const args = argv.slice(2);
  const op = args[0];
  if (op === 'list' && args.length === 1) return { connectionFile: argv[1], req: { op: 'list' } };
  if (op === 'propose' && args.length >= 3) {
    const sessionId = args[1];
    if (args[2] === '--command' && args.length === 4) {
      return { connectionFile: argv[1], req: { op: 'propose', sessionId, command: args[3] } };
    }
    if (args[2] === '--stdin' && args.length === 3) {
      return { connectionFile: argv[1], stdin: true, req: { op: 'propose', sessionId } };
    }
    throw new Error(USAGE);
  }
  if (op === 'status' && args.length === 2) {
    return { connectionFile: argv[1], req: { op: 'status', id: args[1] } };
  }
  throw new Error(USAGE);
}

async function main() {
  let parsed;
  try { parsed = parseArgs(process.argv.slice(2)); }
  catch (err) { fail(err.message, 2); return; }
  if (parsed.help) { process.stdout.write(`${USAGE}\n`); return; }
  const { endpoint, token } = await readConnectionFile(parsed.connectionFile);
  if (parsed.stdin) parsed.req.command = await readStdin();
  const reply = await request(endpoint, token, parsed.req);
  process.stdout.write(`${JSON.stringify(reply)}\n`);
  if (!reply || reply.ok !== true) process.exitCode = 1;
}

if (require.main === module) {
  main().catch((err) => fail(String(err && err.message ? err.message : err)));
}

module.exports = { readConnectionFile, parseArgs, USAGE, MAX_REPLY, MAX_STDIN, MAX_DESC };
