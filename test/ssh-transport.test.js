'use strict';

// Loopback integration for the built-in ssh2 transport: an in-process
// ssh2 Server bound to 127.0.0.1:0, password auth, echo shell, and the
// real ssh2 SFTP subsystem. No system OpenSSH or user credentials touch
// these tests.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fsp = require('node:fs/promises');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const { Server } = require('ssh2');
const { createSshTransport, asChildChannel, runSshCommand } = require('../ssh-transport.cjs');
const { resolveSsh } = require('../session-options.cjs');

const HOST_KEY = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'pkcs1', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
}).privateKey;

// One isolated server per test; records auth methods, shell bytes, and
// window changes for assertions.
function startServer(t, { password = 'testpass', onShell, onExec } = {}) {
  const seen = { methods: [], windowChange: null, pty: null, echoed: [] };
  const conns = new Set();
  const server = new Server({ hostKeys: [HOST_KEY] }, (client) => {
    conns.add(client);
    client.on('close', () => conns.delete(client));
    client.on('error', () => {}); // expected on refused/aborted handshakes
    client.on('authentication', (ctx) => {
      seen.methods.push(ctx.method);
      if (ctx.method === 'password' && ctx.password === password) return ctx.accept();
      if (ctx.method === 'none') return ctx.reject(['password']);
      ctx.reject(['password'], true);
    });
    client.on('ready', () => {
      client.on('session', (accept) => {
        const session = accept();
        session.on('pty', (a, _r, info) => { seen.pty = info; a(); });
        session.on('window-change', (a, _r, info) => { seen.windowChange = info; if (a) a(); });
        session.on('shell', (a) => {
          const sh = a();
          sh.on('data', (d) => { seen.echoed.push(Buffer.from(d)); sh.write(d); });
          if (onShell) onShell(sh, client);
        });
        session.on('sftp', (a) => a()); // real ssh2 SFTP server subsystem
        session.on('exec', (a, _r, info) => {
          if (onExec) { onExec(a, _r, info); return; }
          const ch = a();
          ch.stderr.write(`exec:${info.command}\n`);
          ch.exit(0); ch.close();
        });
      });
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      t.after(() => new Promise((r) => {
        for (const c of conns) { try { c.end(); } catch { /* gone */ } }
        server.close(r);
      }));
      resolve({ port: server.address().port, seen });
    });
  });
}

function depsFor(t, { ask, verifyHost } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ht-sshtr-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const calls = { verify: 0, ask: [] };
  return {
    dir,
    calls,
    deps: {
      term: 'xterm-256color',
      home: dir,
      localUser: 'tester',
      agent: undefined,
      verifyHost: verifyHost || ((peer, key, sig) => { calls.verify += 1; return Promise.resolve(true); }),
      ask: ask || ((challenge, sig) => { calls.ask.push(challenge); return Promise.resolve(['testpass']); }),
    },
  };
}

test('password auth: verify before ask, exactly one prompt, binary echo, resize', async (t) => {
  const { port, seen } = await startServer(t);
  const { calls, deps } = depsFor(t);
  const tr = createSshTransport({ host: '127.0.0.1', user: 'u', port }, deps);
  const received = [];
  tr.onData((d) => received.push(d));
  await tr.start();
  t.after(() => tr.kill());
  assert.equal(calls.verify, 1);
  assert.equal(calls.ask.length, 1);
  assert.deepEqual(seen.methods, ['none', 'password']);
  const payload = Buffer.from([0x00, 0x18, 0x80, 0xff]);
  assert.equal(tr.writeRaw(payload), true);
  await new Promise((r) => setImmediate(r));
  for (let i = 0; i < 50 && received.length === 0; i += 1) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.deepEqual(Buffer.concat(received), payload);
  tr.resize(133, 43);
  for (let i = 0; i < 50 && !seen.windowChange; i += 1) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(seen.windowChange.cols, 133);
  assert.equal(seen.windowChange.rows, 43);
});

test('openSftp: real SFTP subsystem on the same authenticated connection', async (t) => {
  const { port, seen } = await startServer(t);
  const { calls, deps } = depsFor(t);
  const tr = createSshTransport({ host: '127.0.0.1', user: 'u', port }, deps);
  await tr.start();
  t.after(() => tr.kill());
  const ch = await tr.openSftp();
  t.after(() => ch.destroy());
  // SSH_FXP_INIT (type 1, version 3) -> expect SSH_FXP_VERSION (type 2).
  const init = Buffer.alloc(9);
  init.writeUInt32BE(5, 0); init.writeUInt8(1, 4); init.writeUInt32BE(3, 5);
  const reply = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no VERSION')), 5000);
    const chunks = [];
    ch.on('data', (d) => {
      chunks.push(d);
      const b = Buffer.concat(chunks);
      if (b.length >= 5) { clearTimeout(timer); resolve(b); }
    });
    ch.write(init);
  });
  assert.equal(reply[4], 2); // SSH_FXP_VERSION
  assert.equal(calls.ask.length, 1); // no second auth for the subsystem
  assert.deepEqual(seen.methods, ['none', 'password']);
});

test('openExec channel adapts via asChildChannel', async (t) => {
  const { port } = await startServer(t);
  const { deps } = depsFor(t);
  const tr = createSshTransport({ host: '127.0.0.1', user: 'u', port }, deps);
  await tr.start();
  t.after(() => tr.kill());
  const ch = await tr.openExec('scp -t -- /x');
  const proc = asChildChannel(ch);
  const stderr = await new Promise((resolve) => {
    const parts = [];
    proc.stdout.on('data', () => {}); // drain like the real consumers do
    proc.stderr.on('data', (d) => parts.push(d));
    proc.on('exit', () => resolve(Buffer.concat(parts).toString('utf8')));
  });
  assert.match(stderr, /exec:scp -t -- \/x/);
});

test('host verify rejection fails before any ask', async (t) => {
  const { port } = await startServer(t);
  const { calls, deps } = depsFor(t, {
    verifyHost: () => { calls.verify += 1; return Promise.resolve(false); },
  });
  const tr = createSshTransport({ host: '127.0.0.1', user: 'u', port }, deps);
  await assert.rejects(tr.start());
  assert.equal(calls.verify, 1);
  assert.equal(calls.ask.length, 0); // declined key never reaches auth
});

test('canceled prompt rejects start; dead prompt cannot complete', async (t) => {
  const { port } = await startServer(t);
  let release;
  const pending = new Promise((r) => { release = r; });
  const { calls, deps } = depsFor(t, {
    ask: () => { calls.ask.push(1); return pending; },
  });
  const tr = createSshTransport({ host: '127.0.0.1', user: 'u', port }, deps);
  const started = tr.start();
  for (let i = 0; i < 50 && calls.ask.length === 0; i += 1) {
    await new Promise((r) => setTimeout(r, 20));
  }
  tr.kill(); // dispose while the prompt is outstanding
  release(null); // late answer must not complete the turn
  await assert.rejects(started);
});

test('builtin descriptor resolves without a system ssh executable (win32)', () => {
  const d = resolveSsh({ host: 'h.example', user: 'me', sshClient: 'builtin' }, 'win32');
  assert.equal(d.kind, 'ssh');
  assert.equal(d.builtinSsh, true);
  assert.equal(d.executable, undefined);
  assert.deepEqual(d.remote, { host: 'h.example', user: 'me', port: 22, jump: null });
  assert.equal(d.label, 'me@h.example');
});

test('sshClient validation: invalid rejected, openssh keeps argv shape', () => {
  assert.throws(() => resolveSsh({ host: 'h', sshClient: 'weird' }, 'win32'), /Invalid SSH client/);
  const d = resolveSsh({ host: 'h', sshClient: 'openssh' }, 'darwin');
  assert.equal(d.builtinSsh, undefined);
  assert.ok(typeof d.executable === 'string' && d.executable.length > 0);
  assert.deepEqual(d.args, ['-p', '22', '--', 'h']);
  const b = resolveSsh({ host: 'h', sshClient: 'builtin', jumpHost: 'j', jumpUser: 'ju', jumpPort: '2222' }, 'win32');
  assert.deepEqual(b.remote.jump, { host: 'j', user: 'ju', port: 2222 });
  assert.throws(() => resolveSsh({ host: 'h', sshClient: 'builtin', jumpPort: '22' }, 'win32'),
    /Jump user\/port require a jump host/);
});

test('asChildChannel shape: stdin/stdout aliased, empty stderr fallback, kill destroys', () => {
  const ch = new PassThrough();
  const proc = asChildChannel(ch);
  assert.equal(proc.stdin, ch);
  assert.equal(proc.stdout, ch);
  proc.stderr.on('data', () => { throw new Error('no stderr expected'); });
  proc.kill();
  assert.equal(ch.destroyed, true);
});

test('connection drop while waiting for password rejects promptly', async (t) => {
  const conns = new Set();
  const server = new Server({ hostKeys: [HOST_KEY] }, (client) => {
    conns.add(client);
    client.on('close', () => conns.delete(client));
    client.on('error', () => {});
    client.on('authentication', (ctx) => {
      if (ctx.method === 'none') {
        ctx.reject(['password']);
        // Drop the link while the client is awaiting the password prompt.
        setImmediate(() => { try { client.end(); } catch { /* gone */ } });
      } else ctx.reject(['password'], true);
    });
  });
  t.after(() => new Promise((r) => {
    for (const c of conns) { try { c.end(); } catch { /* gone */ } }
    server.close(r);
  }));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { deps, calls } = depsFor(t, { ask: () => new Promise(() => {}) }); // never resolves
  const tr = createSshTransport(
    { host: '127.0.0.1', port: server.address().port, user: 'u' }, deps);
  const t0 = Date.now();
  await assert.rejects(tr.start(), /SSH connection closed/);
  assert.ok(Date.now() - t0 < 10_000, 'must not wait for the 120s deadline');
  tr.kill();
  void calls;
});

test('shell close emits exit and releases connection resources', async (t) => {
  let shellCh = null;
  let cli = null;
  const { port } = await startServer(t, {
    onShell: (sh, c) => { shellCh = sh; cli = c; },
  });
  const { deps } = depsFor(t);
  const tr = createSshTransport({ host: '127.0.0.1', port, user: 'u' }, deps);
  await tr.start();
  assert.ok(shellCh && cli);
  const exitP = new Promise((r) => tr.onExit((code, sig) => r({ code, sig })));
  setImmediate(() => {
    try { shellCh.close(); } catch { /* gone */ }
    try { cli.end(); } catch { /* gone */ }
  });
  await exitP;
  assert.equal(tr.write('x'), false);
  assert.equal(tr.writeRaw(Buffer.from('x')), false);
  await assert.rejects(tr.openSftp(), /not connected/);
  await assert.rejects(tr.openExec('x'), /not connected/);
  tr.kill();
});

test('pause and resume keep shell bytes ordered and leave SFTP responsive', { timeout: 10000 }, async (t) => {
  let shell = null;
  const { port } = await startServer(t, { onShell: (sh) => { shell = sh; } });
  const { deps } = depsFor(t);
  const tr = createSshTransport({ host: '127.0.0.1', port, user: 'u' }, deps);
  const received = [];
  await tr.start();
  t.after(() => tr.kill());
  assert.ok(shell);
  const first = new Promise((resolve) => tr.onData((d) => {
    received.push(d);
    if (received.length === 1) { tr.pause(); resolve(); }
  }));
  shell.write('first');
  await first;
  shell.write('second');
  const sftp = await tr.openSftp();
  sftp.destroy();
  assert.equal(Buffer.concat(received).toString(), 'first');
  const second = new Promise((resolve) => tr.onData(() => resolve()));
  tr.resume();
  await second;
  assert.equal(Buffer.concat(received).toString(), 'firstsecond');
});

test('saved OneKey password authenticates once with no ask after host trust', async (t) => {
  const { port } = await startServer(t);
  const got = { calls: 0 };
  const { deps, calls } = depsFor(t, {
    ask: () => { calls.ask.push(1); return Promise.resolve(['should-not-be-used']); },
  });
  deps.oneKeyAnswers = (username, prompts) => { got.calls += 1; return Promise.resolve(['testpass']); };
  const tr = createSshTransport({ host: '127.0.0.1', user: 'u', port }, deps);
  await tr.start();
  assert.equal(calls.verify, 1);
  assert.equal(got.calls, 1);
  assert.equal(calls.ask.length, 0); // preset answered; no manual prompt
  tr.kill();
});

test('stale saved password tries once, then falls back to manual ask', async (t) => {
  const { port, seen } = await startServer(t);
  const { deps, calls } = depsFor(t, {
    ask: () => { calls.ask.push(1); return Promise.resolve(['testpass']); },
  });
  deps.oneKeyAnswers = () => Promise.resolve(['wrong-pass']);
  const tr = createSshTransport({ host: '127.0.0.1', user: 'u', port }, deps);
  await tr.start();
  assert.equal(calls.ask.length, 1); // one manual prompt after the failed preset
  assert.deepEqual(seen.methods, ['none', 'password', 'password']);
  tr.kill();
});

test('rejected host key never calls the credential getter', async (t) => {
  const { port } = await startServer(t);
  let okCalls = 0;
  const { deps, calls } = depsFor(t, {
    verifyHost: () => { calls.verify += 1; return Promise.resolve(false); },
  });
  deps.oneKeyAnswers = () => { okCalls += 1; return Promise.resolve(['testpass']); };
  const tr = createSshTransport({ host: '127.0.0.1', user: 'u', port }, deps);
  await assert.rejects(tr.start());
  assert.equal(okCalls, 0);
  assert.equal(calls.ask.length, 0);
  tr.kill();
});

test('runSshCommand: bounded per-stream capture, exit status, timeout and open slots', { timeout: 10000 }, async (t) => {
  const big = Buffer.alloc(16 * 1024 + 3, 'x');
  const errLead = Buffer.from([0x68, 0xc3]); // 'h' + first byte of 'é'
  const errTail = Buffer.from([0xa9, 0x21]); // 'é' tail + '!'
  const seenExec = [];
  let finishOpening; // accept the pending 'pending-open' exec on demand
  let pendingClosed; // resolves when the stale channel's close reaches the fixture
  let waitingClosed; // resolves when the timed-out channel's close arrives
  const { port, seen } = await startServer(t, {
    onExec: (accept, _reject, info) => {
      seenExec.push(info.command);
      if (info.command === 'pending-open') {
        finishOpening = () => {
          const ch = accept();
          pendingClosed = new Promise((resolve) => ch.once('close', resolve));
          ch.resume(); // 'close' only emits once the incoming EOF is consumed
        };
        return;
      }
      const ch = accept();
      if (info.command === 'large') {
        ch.write(big);
        ch.stderr.write(errLead);
        setImmediate(() => {
          ch.stderr.write(errTail);
          ch.exit(7);
          ch.end();
        });
        return;
      }
      if (info.command === 'waiting') {
        ch.write('partial\n'); // never exits — timeout must destroy only this channel
        waitingClosed = new Promise((resolve) => ch.once('close', resolve));
        ch.resume(); // consume the client EOF so 'close' can fire on destroy
        return;
      }
      if (info.command === 'signal') {
        ch.exit('TERM');
        ch.end();
        return;
      }
      ch.write('ok\n');
      ch.exit(0);
      ch.end();
    },
  });
  const { calls, deps } = depsFor(t);
  const tr = createSshTransport({ host: '127.0.0.1', user: 'u', port }, deps);
  await tr.start();
  t.after(() => tr.kill());
  const ac = new AbortController();
  const large = await runSshCommand(tr, 'large', { signal: ac.signal, timeoutMs: 5000 });
  assert.equal(large.status, 'completed');
  assert.equal(large.exitCode, 7);
  assert.equal(large.truncated, true);
  assert.equal(large.stdout.length, 16 * 1024);
  assert.equal(large.stdout, 'x'.repeat(16 * 1024));
  assert.equal(large.stderr, 'hé!'); // UTF-8 split across stream writes intact
  const signaled = await runSshCommand(tr, 'signal', { signal: ac.signal, timeoutMs: 5000 });
  assert.equal(signaled.status, 'completed');
  assert.equal(signaled.exitCode, null);
  assert.equal(signaled.signal, 'SIGTERM');
  const timedOut = await runSshCommand(tr, 'waiting', { signal: ac.signal, timeoutMs: 500 });
  assert.equal(timedOut.status, 'timed-out');
  assert.equal(timedOut.exitCode, null);
  await waitingClosed; // close confirmation has latency; never assume it
  // The close reply releasing the exec slot lands on the next client tick.
  await new Promise((r) => setTimeout(r, 50));
  // A still-opening exec request cannot be canceled mid-open: the slot must
  // stay held until the stale channel fails or closes, so later runs never
  // queue opens onto the same request.
  const timedOpen = await runSshCommand(tr, 'pending-open', { signal: ac.signal, timeoutMs: 750 });
  assert.equal(timedOpen.status, 'timed-out');
  await assert.rejects(
    tr.openExec('must-not-dispatch', { signal: ac.signal }), /not closed/);
  finishOpening(); // late accept — stale channel is closed, not dispatched
  await pendingClosed;
  await new Promise((r) => setTimeout(r, 50));
  const probe = await runSshCommand(tr, 'probe', { signal: ac.signal, timeoutMs: 5000 });
  assert.equal(probe.status, 'completed');
  assert.equal(probe.exitCode, 0);
  assert.equal(probe.stdout, 'ok\n');
  assert.equal(seenExec.includes('must-not-dispatch'), false, 'no queued dispatch');
  assert.equal(calls.ask.length, 1, 'exec channels reuse the one authentication');
  assert.deepEqual(seen.methods, ['none', 'password']);
});
