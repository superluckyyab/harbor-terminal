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
const { createSshTransport, asChildChannel } = require('../../src/core/transport/ssh/transport.cjs');
const { createRecoveringSshTransport } = require('../../src/core/transport/ssh/recovering-transport.cjs');
const { resolveSsh } = require('../../src/core/storage/options.cjs');

const HOST_KEY = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'pkcs1', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
}).privateKey;

// One isolated server per test; records auth methods, shell bytes, and
// window changes for assertions.
function startServer(t, {
  password = 'testpass', user = null, publickey = false, authMethods = null,
  acceptPublickey = true, onShell,
} = {}) {
  const seen = { methods: [], users: [], windowChange: null, pty: null, echoed: [], execs: [] };
  const conns = new Set();
  let acceptedPassword = password;
  const offered = authMethods || (publickey ? ['publickey'] : ['password']);
  const server = new Server({ hostKeys: [HOST_KEY] }, (client) => {
    conns.add(client);
    client.on('close', () => conns.delete(client));
    client.on('error', () => {}); // expected on refused/aborted handshakes
    client.on('authentication', (ctx) => {
      seen.methods.push(ctx.method);
      seen.users.push(ctx.username);
      if (ctx.method === 'password' && offered.includes('password')
          && (!user || ctx.username === user)
          && ctx.password === acceptedPassword) return ctx.accept();
      if (ctx.method === 'publickey' && offered.includes('publickey')
          && publickey && acceptPublickey) return ctx.accept();
      if (ctx.method === 'none') return ctx.reject(offered);
      ctx.reject(offered);
    });
    client.on('ready', () => {
      client.on('session', (accept) => {
        const session = accept();
        let sessionPty = null;
        session.on('pty', (a, _r, info) => {
          sessionPty = info || true;
          seen.pty = info;
          a();
        });
        session.on('window-change', (a, _r, info) => { seen.windowChange = info; if (a) a(); });
        session.on('shell', (a) => {
          const sh = a();
          sh.on('data', (d) => { seen.echoed.push(Buffer.from(d)); sh.write(d); });
          if (onShell) onShell(sh, client);
        });
        session.on('sftp', (a) => a()); // real ssh2 SFTP server subsystem
        session.on('exec', (a, _r, info) => {
          seen.execs.push({ command: info.command, pty: sessionPty });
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
      resolve({
        port: server.address().port, seen,
        setPassword: (value) => { acceptedPassword = value; },
      });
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

test('manual password username change restarts a fresh client and remembers the new account', async (t) => {
  const { port, seen } = await startServer(t, { user: 'new-user' });
  const { calls, deps } = depsFor(t, {
    ask: async (challenge) => {
      calls.ask.push(challenge);
      return { username: 'new-user', answers: ['testpass'], remember: true };
    },
  });
  let connectedRemote;
  let remembered;
  deps.onConnectionReady = (remote) => { connectedRemote = { ...remote }; };
  deps.onAuthSuccess = (remote, choice) => {
    remembered = {
      remote: { ...remote },
      username: choice.username,
      password: Buffer.from(choice.password),
    };
  };
  const tr = createSshTransport({ host: '127.0.0.1', user: 'old-user', port }, deps);
  await tr.start();
  t.after(() => tr.kill());
  assert.equal(calls.ask.length, 1);
  assert.equal(calls.ask[0].usernameChangeAllowed, true);
  assert.deepEqual(seen.users, ['old-user', 'new-user', 'new-user']);
  assert.equal(calls.verify, 2, 'the fresh connection rechecks the host key');
  assert.equal(connectedRemote.user, 'new-user');
  assert.equal(remembered.remote.user, 'new-user');
  assert.equal(remembered.username, 'new-user');
  assert.equal(remembered.password.toString('utf8'), 'testpass');
  remembered.password.fill(0);
});

test('manual identity choice restarts publickey-only authentication with a new client', async (t) => {
  const { port, seen } = await startServer(t, { user: 'key-user', publickey: true });
  const { utils } = require('ssh2');
  const { private: privateKey } = utils.generateKeyPairSync('ed25519');
  const { calls, deps, dir } = depsFor(t, {
    ask: async (challenge) => {
      calls.ask.push(challenge);
      return { username: 'key-user', identityFile: path.join(dir, 'manual-key') };
    },
  });
  fs.writeFileSync(path.join(dir, 'manual-key'), privateKey);
  let connectedRemote;
  deps.onConnectionReady = (remote) => { connectedRemote = { ...remote }; };
  const tr = createSshTransport({ host: '127.0.0.1', user: 'old-user', port }, deps);
  await tr.start();
  t.after(() => tr.kill());
  assert.equal(calls.ask.length, 1);
  assert.equal(calls.ask[0].identityChoice, true);
  assert.equal(seen.methods.filter((method) => method === 'none').length, 2);
  assert.ok(seen.methods.includes('publickey'));
  assert.deepEqual(seen.users.slice(0, 2), ['old-user', 'key-user']);
  assert.ok(seen.users.slice(2).every((username) => username === 'key-user'));
  assert.equal(calls.verify, 2);
  assert.equal(connectedRemote.user, 'key-user');
  assert.equal(connectedRemote.identityFile, path.join(dir, 'manual-key'));
});

test('a rejected manual identity is not retained when password auth succeeds', async (t) => {
  const { port, seen } = await startServer(t, {
    user: 'user', publickey: true, acceptPublickey: false,
    authMethods: ['publickey', 'password'],
  });
  const { utils } = require('ssh2');
  const { private: privateKey } = utils.generateKeyPairSync('ed25519');
  const { calls, deps, dir } = depsFor(t, {
    ask: async (challenge) => {
      calls.ask.push(challenge);
      if (calls.ask.length === 1) {
        return { username: 'user', identityFile: path.join(dir, 'rejected-key') };
      }
      return { username: 'user', answers: ['testpass'], remember: false };
    },
  });
  fs.writeFileSync(path.join(dir, 'rejected-key'), privateKey);
  let connectedRemote;
  deps.onConnectionReady = (remote) => { connectedRemote = { ...remote }; };
  const tr = createSshTransport({ host: '127.0.0.1', user: 'user', port }, deps);
  await tr.start();
  t.after(() => tr.kill());
  assert.equal(calls.ask.length, 2);
  assert.ok(seen.methods.includes('publickey'));
  assert.ok(seen.methods.includes('password'));
  assert.equal(connectedRemote.identityFile, undefined);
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

test('openExec forwards a PTY request for terminal-dependent remote commands', async (t) => {
  const { port, seen } = await startServer(t);
  const { deps } = depsFor(t);
  const tr = createSshTransport({ host: '127.0.0.1', user: 'u', port }, deps);
  await tr.start();
  t.after(() => tr.kill());
  const ch = await tr.openExec('rz', undefined, { pty: true });
  t.after(() => ch.destroy());
  for (let i = 0; i < 50 && seen.execs.length === 0; i += 1) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(seen.execs.length, 1);
  assert.equal(seen.execs[0].command, 'rz');
  assert.equal(seen.execs[0].pty?.term, 'vt100');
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

test('built-in SSH recovers a lost socket in place without replaying offline writes', async (t) => {
  let dropped = false;
  const { port, seen } = await startServer(t, {
    onShell: (_shell, client) => {
      if (dropped) return;
      dropped = true;
      setTimeout(() => client._sock.destroy(), 20);
    },
  });
  const { deps } = depsFor(t);
  const tr = createRecoveringSshTransport({ host: '127.0.0.1', user: 'u', port }, deps,
    { backoffMs: [20], reconnectCapMs: 20 });
  const output = [];
  const recovery = [];
  tr.onData((data) => output.push(Buffer.from(data)));
  tr.onRecovery((recovering) => recovery.push(recovering));
  await tr.start();
  t.after(() => tr.kill());
  for (let i = 0; i < 100 && !recovery.includes(true); i += 1) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.deepEqual(recovery, [true]);
  assert.equal(tr.write('must-not-replay\r'), false);
  for (let i = 0; i < 100 && recovery.length < 2; i += 1) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.deepEqual(recovery, [true, false]);
  assert.equal(tr.write('echo-after-recovery\r'), true);
  for (let i = 0; i < 100 && !Buffer.concat(output).includes('echo-after-recovery'); i += 1) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.match(Buffer.concat(output).toString(), /echo-after-recovery/);
  assert.equal(seen.echoed.some((b) => b.includes('must-not-replay')), false);
});

test('built-in SSH explicit shell exit is final and is not automatically reconnected', async (t) => {
  const { port, seen } = await startServer(t, {
    onShell: (shell) => setImmediate(() => { shell.exit(0); shell.close(); }),
  });
  const { deps } = depsFor(t);
  const tr = createRecoveringSshTransport({ host: '127.0.0.1', user: 'u', port }, deps,
    { backoffMs: [10], reconnectCapMs: 10 });
  const recovery = [];
  const exited = new Promise((resolve) => tr.onExit(resolve));
  tr.onRecovery((recovering) => recovery.push(recovering));
  await tr.start();
  t.after(() => tr.kill());
  const result = await Promise.race([
    exited,
    new Promise((_, reject) => setTimeout(() => reject(new Error('shell exit not reported')), 1000)),
  ]);
  assert.equal(result.exitCode, 0);
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(recovery, []);
  assert.equal(seen.methods.filter((method) => method === 'password').length, 1);
});

test('built-in SSH explicit kill is final and initial failure does not retry', async (t) => {
  const { port, seen } = await startServer(t);
  const { deps, calls } = depsFor(t);
  const tr = createRecoveringSshTransport({ host: '127.0.0.1', user: 'u', port }, deps,
    { backoffMs: [10], reconnectCapMs: 10 });
  const recovery = [];
  const exited = new Promise((resolve) => tr.onExit(resolve));
  tr.onRecovery((value) => recovery.push(value));
  await tr.start();
  tr.kill();
  assert.equal((await exited).exitCode, null);
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(recovery, []);
  assert.equal(seen.methods.filter((method) => method === 'password').length, 1);

  let failedVerifications = 0;
  const failed = createRecoveringSshTransport({ host: '127.0.0.1', user: 'u', port }, {
    ...deps,
    verifyHost: async () => { failedVerifications += 1; return false; },
  }, { backoffMs: [10], reconnectCapMs: 10 });
  await assert.rejects(failed.start(), /host key/i);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(failedVerifications, 1);
  assert.equal(calls.ask.length, 1, 'only the successful initial session prompted');
});

test('built-in SSH does not retry a rejected reconnect password', async (t) => {
  let dropped = false;
  const { port, seen, setPassword } = await startServer(t, {
    onShell: (_shell, client) => {
      if (dropped) return;
      dropped = true;
      setPassword('changed-password');
      setTimeout(() => client._sock.destroy(), 20);
    },
  });
  const { deps, calls } = depsFor(t);
  const tr = createRecoveringSshTransport({ host: '127.0.0.1', user: 'u', port }, deps,
    { backoffMs: [10], reconnectCapMs: 10 });
  const recovery = [];
  const exited = new Promise((resolve) => tr.onExit(resolve));
  tr.onRecovery((recovering) => recovery.push(recovering));
  await tr.start();
  t.after(() => tr.kill());
  const result = await Promise.race([
    exited,
    new Promise((_, reject) => setTimeout(() => reject(new Error('auth refusal not reported')), 1500)),
  ]);
  assert.equal(result.exitCode, null);
  await new Promise((r) => setTimeout(r, 80));
  assert.deepEqual(recovery, [true]);
  assert.equal(calls.ask.length, 4);
  assert.equal(seen.methods.filter((method) => method === 'password').length, 4);
});

test('built-in SSH host-key pin change is final during recovery', async (t) => {
  let starts = 0;
  let loseFirstConnection;
  const peer = { host: '127.0.0.1', port: 22, user: 'u' };
  const tr = createRecoveringSshTransport(peer, {
    verifyHost: async () => true,
  }, {
    backoffMs: [10], reconnectCapMs: 10,
    createTransport: (_remote, deps) => {
      const generation = ++starts;
      let onExit;
      return {
        resize() {},
        onData() {},
        onSshError() {},
        onExit(fn) { onExit = fn; },
        async start() {
          await deps.verifyHost(peer, Buffer.from(generation === 1 ? 'first-key' : 'changed-key'),
            new AbortController().signal);
          if (generation === 1) {
            loseFirstConnection = () => onExit({ exitCode: null, signal: null });
          }
        },
        kill() {},
        write() { return true; },
        writeRaw() { return true; },
        openSftp() { return Promise.resolve({ destroy() {} }); },
        openExec() { return Promise.resolve({ destroy() {} }); },
        pause() {},
        resume() {},
      };
    },
  });
  const exited = new Promise((resolve) => tr.onExit(resolve));
  const recovery = [];
  tr.onRecovery((value) => recovery.push(value));
  await tr.start();
  assert.equal(starts, 1);
  loseFirstConnection();
  const result = await Promise.race([
    exited,
    new Promise((_, reject) => setTimeout(() => reject(new Error('host-key change not reported')), 1000)),
  ]);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(result.exitCode, null);
  assert.equal(starts, 2);
  assert.deepEqual(recovery, [true]);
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
