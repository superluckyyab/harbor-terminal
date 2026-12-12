'use strict';

// Bounded legacy SCP wire client over the system OpenSSH client:
//   ssh -T -o BatchMode=yes -o StrictHostKeyChecking=yes
//       -o ClearAllForwardings=yes -o PermitLocalCommand=no
//       -p <port> [-l user] [-J ...] -- <host> 'scp -f|-t -- /path'
//
// Classic one-file scp wire protocol implemented byte-for-byte here (never
// delegated to the local `scp` binary):
//   sink(-t)  side: ACK \0 → read 'C<mode4octal> <size> <name>\n' → ACK \0 →
//                    read <size> bytes → read remote \0 → ACK \0 → close 0.
//   source(-f) side: wait \0 → send header → wait \0 → send data + \0 →
//                    wait \0 → close 0.
// Any 1/2 status byte carries a remote diagnostic line. No recursion, no
// timestamps, single regular file only.

const { spawn: defaultSpawn } = require('node:child_process');
const { baseSshArgv } = require('../sftp/client.cjs');

const MAX_FILE = 64 * 1024 * 1024;
const MAX_HDR = 512;
const MAX_PATH = 512;
const MAX_STDERR = 8 * 1024;
const READ_CHUNK = 32 * 1024;
const OP_TIMEOUT_MS = 30_000;
const COMP_RE = /^[A-Za-z0-9_.-]{1,128}$/;
const NUL = Buffer.from([0]);
// 'C' byte is consumed separately; header line carries the rest.
const HDR_RE = /^([0-7]{4}) ([0-9]+) ([^\n]+)$/;

class ScpError extends Error {
  constructor(msg) { super(msg); this.name = 'ScpError'; }
}

// Validate an absolute remote path: ASCII components only, no dot/dotdot,
// no shell metacharacters/tildes/globs/newlines/escapes/trailing slash —
// the regex set makes all of those unrepresentable. Returns the leaf name.
function validateScpPath(p) {
  if (typeof p !== 'string' || p.length === 0 || p.length > MAX_PATH) {
    throw new ScpError(`Invalid remote path: ${JSON.stringify(p)}`);
  }
  if (!p.startsWith('/')) throw new ScpError('Remote path must be absolute');
  const comps = p.split('/').slice(1); // leading '/'
  if (comps.length === 0 || comps[comps.length - 1] === '') {
    throw new ScpError(`Invalid remote path: ${JSON.stringify(p)}`);
  }
  for (const c of comps) {
    if (!COMP_RE.test(c) || c === '.' || c === '..') {
      throw new ScpError(`Invalid remote path component: ${JSON.stringify(c)}`);
    }
  }
  return comps[comps.length - 1];
}

// Full argv for `ssh ... -- host 'scp -f|-t -- /path'` — the remote command
// is one fixed argv element built only after validateScpPath has run.
function scpArgv(descriptor, direction, remotePath) {
  validateScpPath(remotePath);
  return [...baseSshArgv(descriptor), '--', descriptor.host,
    `scp -${direction} -- ${remotePath}`];
}

// Wire channel over a spawned child's stdio. Incoming bytes are queued as a
// chunk list (no O(n²) concat); reads pop exact byte counts. EOF only fails
// reads that can never be satisfied — a clean exit code is awaited on 'close'.
function makeChannel(proc, signal) {
  const chunks = [];
  let chunkOff = 0;
  const state = {
    avail: 0,
    waiters: [],
    failed: null,
    eof: false,
    exitSeen: false,
    stderrBuf: Buffer.alloc(0),
  };
  const fail = (err) => {
    if (state.failed) return;
    state.failed = err instanceof Error ? err : new ScpError(err);
    for (const w of state.waiters.splice(0)) w.reject(state.failed);
    try { proc.kill('SIGKILL'); } catch { /* gone */ }
  };
  const satisfy = () => {
    while (state.waiters.length && state.avail >= state.waiters[0].n) {
      const w = state.waiters.shift();
      const out = Buffer.alloc(w.n);
      let need = w.n;
      let o = 0;
      while (need > 0) {
        const c = chunks[0];
        const take = Math.min(need, c.length - chunkOff);
        c.copy(out, o, chunkOff, chunkOff + take);
        o += take; need -= take; chunkOff += take; state.avail -= take;
        if (chunkOff === c.length) { chunks.shift(); chunkOff = 0; }
      }
      w.resolve(out);
    }
    if (state.failed || state.eof) {
      const err = state.failed || new ScpError('SCP stream ended mid-transfer');
      for (const w of state.waiters.splice(0)) w.reject(err);
    }
  };
  proc.stdout.on('data', (c) => {
    chunks.push(c);
    state.avail += c.length;
    if (state.avail > MAX_FILE + MAX_HDR + 16) { fail('unbounded SCP data'); return; }
    satisfy();
  });
  proc.stdout.on('end', () => { state.eof = true; satisfy(); });
  proc.stderr.on('data', (c) => {
    if (state.stderrBuf.length < MAX_STDERR) {
      state.stderrBuf = Buffer.concat([state.stderrBuf, c]).subarray(0, MAX_STDERR);
    }
  });
  proc.stdin.on('error', (err) => fail(`stdin error: ${err.message}`));
  proc.on('error', (err) => fail(`spawn failed: ${err.message}`));
  proc.on('exit', (code, sig) => {
    state.exitSeen = true;
    if (code !== 0) fail(`ssh exited (${code ?? sig})`);
    // code 0: buffered stdout may still satisfy pending reads; unsatisfiable
    // ones fail via 'end'/'close'.
  });
  const closed = new Promise((res) => {
    proc.on('close', (code, sig) => {
      state.eof = true;
      satisfy();
      res({ code, signal: sig });
    });
  });
  if (signal) {
    if (signal.aborted) fail(new ScpError('SCP transfer cancelled'));
    else signal.addEventListener('abort', () => fail(new ScpError('SCP transfer cancelled')), { once: true });
  }
  const read = (n) => new Promise((resolve, reject) => {
    if (state.failed) { reject(state.failed); return; }
    if (state.eof && state.avail < n) { reject(new ScpError('SCP stream ended mid-transfer')); return; }
    state.waiters.push({ n, resolve, reject });
    satisfy();
  });
  const write = (buf) => new Promise((resolve, reject) => {
    if (state.failed) { reject(state.failed); return; }
    proc.stdin.write(buf, (err) => (err && !state.failed ? reject(new ScpError(err.message)) : resolve()));
  });
  const kill = () => { try { proc.kill('SIGKILL'); } catch { /* gone */ } };
  const stderrTail = () => state.stderrBuf.toString('utf8')
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, ' ').trim().slice(0, 160);
  return { read, write, fail, kill, closed, state, stderrTail };
}

// One status byte: 0 = ok, 1/2 = remote diagnostic message line.
async function readAck(ch, what) {
  const b = await ch.read(1);
  if (b[0] === 0) return;
  if (b[0] === 1 || b[0] === 2) {
    const msg = await readLine(ch);
    throw new ScpError(`${what}: ${msg.toString('utf8').slice(0, 200)}`);
  }
  throw new ScpError(`${what}: unexpected status byte ${b[0]}`);
}

async function readLine(ch, max = MAX_HDR) {
  const parts = [];
  let n = 0;
  for (;;) {
    const b = await ch.read(1);
    n += 1;
    if (n > max) throw new ScpError('SCP header too long');
    if (b[0] === 0x0a) return Buffer.concat(parts);
    parts.push(b);
  }
}

async function withTimeout(promise, ms, kill) {
  let t;
  const timeout = new Promise((_, reject) => {
    t = setTimeout(() => { kill(); reject(new ScpError('SCP transfer timed out')); }, ms);
  });
  try { return await Promise.race([promise, timeout]); }
  finally { clearTimeout(t); }
}

function spawnScp(descriptor, direction, remotePath, deps) {
  if (deps.proc) return deps.proc; // built-in SSH exec channel, already open
  const spawnFn = deps.spawn || defaultSpawn;
  const executable = descriptor.executable || '/usr/bin/ssh';
  return spawnFn(executable, scpArgv(descriptor, direction, remotePath), {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
}

async function runScp(descriptor, direction, remotePath, deps, exchange) {
  const proc = spawnScp(descriptor, direction, remotePath, deps);
  const ch = makeChannel(proc, deps.signal);
  const run = (async () => {
    const out = await exchange(ch);
    proc.stdin.end();
    const res = await ch.closed;
    if (res.code !== 0) {
      const tail = ch.stderrTail();
      throw new ScpError(`scp exited ${res.code ?? res.signal}${tail ? ` — ${tail}` : ''}`);
    }
    if (ch.state.avail > 0) throw new ScpError('trailing bytes after SCP completion');
    return out;
  })();
  try {
    return await withTimeout(run, deps.timeoutMs || OP_TIMEOUT_MS, ch.kill);
  } catch (err) {
    ch.kill(); // failure or parse error — never leave a live child behind
    throw err;
  }
}

// Fetch one remote file: `scp -f -- /path`. Returns a Buffer ≤ MAX_FILE.
async function scpDownload(descriptor, remotePath, deps = {}) {
  const leaf = validateScpPath(remotePath);
  return runScp(descriptor, 'f', remotePath, deps, async (ch) => {
    await ch.write(NUL); // sink ready — the source waits for this before the header
    const first = await ch.read(1);
    if (first[0] === 1 || first[0] === 2) {
      const msg = await readLine(ch);
      throw new ScpError(`remote: ${msg.toString('utf8').slice(0, 200)}`);
    }
    if (first[0] !== 0x43) { // 'C'
      throw new ScpError(`unexpected SCP record type ${first[0]}`);
    }
    const hdr = (await readLine(ch)).toString('latin1');
    const m = HDR_RE.exec(hdr);
    if (!m) throw new ScpError(`malformed SCP header: ${JSON.stringify(hdr.slice(0, 64))}`);
    const size = Number(m[2]);
    if (!Number.isSafeInteger(size) || size < 0 || size > MAX_FILE) {
      throw new ScpError(`SCP size out of bounds: ${m[2]}`);
    }
    if (m[3] !== leaf) {
      throw new ScpError(`SCP name mismatch: expected ${JSON.stringify(leaf)}, got ${JSON.stringify(m[3])}`);
    }
    await ch.write(NUL); // header ACK — source now streams the file
    const data = Buffer.alloc(size);
    let off = 0;
    while (off < size) {
      const c = await ch.read(Math.min(READ_CHUNK, size - off));
      c.copy(data, off);
      off += c.length;
    }
    const fin = await ch.read(1); // source completion marker
    if (fin[0] !== 0) {
      if (fin[0] === 1 || fin[0] === 2) {
        const msg = await readLine(ch);
        throw new ScpError(`remote: ${msg.toString('utf8').slice(0, 200)}`);
      }
      throw new ScpError(`expected final marker, got byte ${fin[0]}`);
    }
    await ch.write(NUL); // final ACK — source then exits 0
    return data;
  });
}

// Send one local file: `scp -t -- /path`. data is a Buffer ≤ MAX_FILE.
async function scpUpload(descriptor, remotePath, data, deps = {}) {
  const leaf = validateScpPath(remotePath);
  if (!Buffer.isBuffer(data) || data.length > MAX_FILE) {
    throw new ScpError('SCP payload out of bounds');
  }
  return runScp(descriptor, 't', remotePath, deps, async (ch) => {
    await readAck(ch, 'sink not ready'); // remote -t announces itself with \0
    await ch.write(Buffer.from(`C0644 ${data.length} ${leaf}\n`, 'latin1'));
    await readAck(ch, 'header rejected');
    await ch.write(data);
    await ch.write(NUL);
    await readAck(ch, 'transfer rejected');
    return { sent: data.length };
  });
}

module.exports = {
  scpDownload, scpUpload, scpArgv, validateScpPath,
  ScpError, MAX_FILE, MAX_HDR, MAX_PATH, OP_TIMEOUT_MS,
};
