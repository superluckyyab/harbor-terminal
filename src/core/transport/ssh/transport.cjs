'use strict';

// Built-in SSH byte channel over ssh2: one authenticated Client per hop,
// a raw shell Channel as the terminal wire, and extra openSftp/openExec
// channels that reuse the SAME authenticated connection (SFTP subsystem,
// bounded remote `scp` exec). No system OpenSSH binary is involved; the
// 'openssh' session choice still spawns the system client.
const { Client } = require('ssh2');
const { cleanText, createAuthHandler, endpoint } = require('./auth.cjs');
const { createPasswordChoiceAttempt } = require('../../storage/onekey-password.cjs');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');

const LOGIN_MS = 120_000;
const MAX_RAW_QUEUE = 20 * 1024 * 1024;
const MAX_TEXT_QUEUE = 256 * 1024;
const OPEN_MS = 15_000;


// Callback-adapter used for connect/shell/subsystem/exec/forwardOut opens:
// wraps the callback before any stream data can be emitted and honours an
// externally-owned abort signal.
function guarded(start, { signal, dispose } = {}) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    const done = (err, value) => {
      signal.removeEventListener('abort', abort);
      if (signal.aborted) { if (value && dispose) dispose(value); return reject(signal.reason); }
      if (err) reject(err); else resolve(value);
    };
    try { start(done); } catch (err) { done(err); }
  });
}

// Adapt an ssh2 Channel (Duplex with .stderr) into the child_process-shaped
// object sftp-client/scp-client expect: stdin=stdout=the channel, an
// 'exit'/'close' event pair, and kill().
function asChildChannel(stream) {
  const proc = new EventEmitter();
  proc.stdin = proc.stdout = stream;
  proc.stderr = stream.stderr || Readable.from([]);
  proc.kill = () => stream.destroy();
  proc.on('error', () => {}); // consumers may attach later; never crash on early channel errors
  let code = null, sig = null, exited = false;
  // 'exit' mirrors a child's early notification; exit-status is optional in
  // SSH, so 'close' emits a final exit(code=null) if none was delivered.
  stream.on('exit', (exitCode, signal) => {
    if (exited) return;
    exited = true;
    code = exitCode; sig = signal;
    proc.emit('exit', code, sig);
  });
  stream.on('error', (err) => proc.emit('error', err));
  stream.once('close', () => {
    if (!exited) { exited = true; proc.emit('exit', code, sig); }
    proc.emit('close', code, sig);
  });
  return proc;
}

// remote: normalized {host,user,port,identityFile?,jump:{host,user,port}}
// deps:  {term, home, localUser, agent, verifyHost(peer,key,signal), ask(challenge,signal)}
function createSshTransport(remote, {
  term, home, localUser, agent, verifyHost, ask,
  oneKeyAnswers = async () => null, oneKeyRejected = () => {}, onAuthSuccess = () => {},
}) {
  const controller = new AbortController();
  const signal = controller.signal;
  const emitter = new EventEmitter();
  const clients = [];
  let stream = null;
  let closed = false;
  let exited = false;
  let sessionReady = false;
  let cols = 80, rows = 24;
  let mainClient = null;
  let exitCode = null, exitSignal = null;
  const passwordAttempt = createPasswordChoiceAttempt((choice) => onAuthSuccess(remote, choice));

  function closeOnError(err) {
    if (closed) return;
    closed = true;
    passwordAttempt.clear();
    if (!controller.signal.aborted) {
      controller.abort(err instanceof Error ? err : new Error('SSH session closed'));
    }
    try { stream?.destroy(); } catch { /* gone */ }
    for (const c of clients) { try { c.destroy(); } catch { /* gone */ } }
    if (sessionReady) emitExit(exitCode, exitSignal);
  }

  function sanitize(err) {
    return cleanText(err && err.message ? err.message : String(err), 200) || 'unknown error';
  }

  function emitExit(exitCode, sig) {
    if (exited) return;
    exited = true;
    emitter.emit('exit', { exitCode, signal: sig });
  }


  function makeAuth(peer) {
    return createAuthHandler(peer, remote, {
      home, localUser, agent, ask, oneKeyAnswers, oneKeyRejected, signal, closeOnError,
      onPasswordChoice: peer === remote ? (choice) => passwordAttempt.select(choice) : undefined,
      onPasswordRejected: peer === remote ? passwordAttempt.reject : undefined,
    });
  }

  // ---- one authenticated connection to a peer ----
  function connect(peer, sock) {
    const client = new Client();
    clients.push(client);
    const authHandler = makeAuth(peer);
    client.once('ready', () => {
      if (peer === remote) passwordAttempt.ready().catch(() => {});
    });
    client.on('error', (err) => {
      if (err && err.level === 'agent') return; // missing/dead agent is nonfatal
      closeOnError(err);
    });
    client.once('close', () => closeOnError(new Error('SSH connection closed')));
    return guarded((done) => {
      client.once('ready', () => done(null, client));
      client.once('error', (err) => { if (!err || err.level !== 'agent') done(err || new Error('SSH connection failed')); });
      client.on('change password', () => done(new Error('Server requested a password change')));
      client.connect({
        host: peer.host,
        port: peer.port,
        username: peer.user || localUser,
        sock,
        hostVerifier: (key, check) => {
          verifyHost({ host: peer.host, port: peer.port, user: peer.user }, key, signal)
            .then((ok) => { if (!signal.aborted) check(ok); }, closeOnError);
          return undefined;
        },
        authHandler,
        readyTimeout: LOGIN_MS,
        keepaliveInterval: 15000,
        keepaliveCountMax: 3,
      });
    }, { signal });
  }

  // ---- public transport interface ----
  async function start() {
    // One total login bound covering prompts, handshakes, hops, and the
    // shell open — individual phases are abort-gated through `signal`.
    const loginTimer = setTimeout(() => {
      controller.abort(new Error('SSH login timed out'));
    }, LOGIN_MS);
    try {
      const started = await startInner();
      sessionReady = true;
      if (closed) emitExit(exitCode, exitSignal);
      return started;
    } catch (err) {
      closeOnError(err);
      throw err;
    } finally { clearTimeout(loginTimer); }
  }

  async function startInner() {
    let sock;
    if (remote.jump && remote.jump.host) {
      const jumpPeer = { host: remote.jump.host, port: remote.jump.port, user: remote.jump.user };
      const jumpClient = await connect(jumpPeer);
      sock = await guarded((done) => {
        jumpClient.forwardOut('127.0.0.1', 0, remote.host, remote.port, done);
      }, { signal, dispose: (ch) => ch.destroy() });
      sock.on('error', closeOnError);
    }
    mainClient = await connect(remote, sock);
    stream = await guarded((done) => {
      mainClient.shell({ term: term || 'xterm-256color', cols, rows }, (err, channel) => {
        // ssh2 may parse exit-status in the same packet as shell success,
        // before the await continuation can subscribe to channel events.
        if (!err && !signal.aborted) {
          channel.on('exit', (code, sig) => { exitCode = code; exitSignal = sig; });
          channel.once('close', () => queueMicrotask(() => closeOnError(new Error('SSH shell closed'))));
        }
        done(err, channel);
      });
    }, { signal, dispose: (ch) => ch.destroy() });
    if (signal.aborted) { stream.destroy(); throw signal.reason; }
    stream.on('data', (d) => emitter.emit('data', Buffer.isBuffer(d) ? d : Buffer.from(d)));
    if (stream.stderr) {
      // Extended stderr is flagged so the auto-Z scanner never sees it —
      // remote PTYs normally merge both streams server-side anyway.
      stream.stderr.on('data', (d) => emitter.emit('data', Buffer.isBuffer(d) ? d : Buffer.from(d), true));
    }
    stream.on('error', (err) => {
      if (err) emitter.emit('sshError', sanitize(err));
      closeOnError(err);
    });
    mainClient.once('close', () => {
      closeOnError(new Error('SSH connection closed'));
      emitExit(exitCode, exitSignal);
    });
    return true;
  }

  function kill() {
    closeOnError(new Error('SSH session closed'));
  }

  function writable(buf, cap) {
    if (!stream || stream.destroyed || !stream.writable) return false;
    if (stream.writableLength + buf.length > cap) return false;
    return true;
  }

  return {
    start,
    kill,
    onData: (fn) => emitter.on('data', fn),
    onSshError: (fn) => emitter.on('sshError', fn),
    onExit: (fn) => emitter.on('exit', fn),
    // Pausing both channel streams is deliberate: ssh2's flow-control window
    // is shared, so stdout+stderr must stop together for real backpressure.
    pause() {
      if (!stream || closed) return;
      stream.pause();
      stream.stderr?.pause();
    },
    resume() {
      if (!stream || closed) return;
      stream.resume();
      stream.stderr?.resume();
    },
    write(buf) {
      const b = typeof buf === 'string' ? Buffer.from(buf, 'utf8') : Buffer.from(buf);
      if (!writable(b, MAX_TEXT_QUEUE)) return false;
      try { stream.write(b); return true; } catch { return false; }
    },
    writeRaw(buf) {
      const b = Buffer.from(buf);
      if (!writable(b, MAX_RAW_QUEUE)) return false;
      try { stream.write(b); return true; } catch { return false; }
    },
    resize(c, r) {
      if (!Number.isInteger(c) || !Number.isInteger(r) || c < 1 || r < 1) return;
      cols = c; rows = r;
      try { stream?.setWindow(rows, cols, 0, 0); } catch { /* gone */ }
    },
    openSftp() {
      if (!mainClient || !stream || stream.destroyed || closed) {
        return Promise.reject(new Error('SSH session not connected'));
      }
      const sig = AbortSignal.any([signal, AbortSignal.timeout(OPEN_MS)]);
      return guarded((done) => {
        mainClient.subsys('sftp', done);
      }, { signal: sig, dispose: (ch) => ch.destroy() });
    },
    openExec(command, externalSignal, options = undefined) {
      if (!mainClient || !stream || stream.destroyed || closed) {
        return Promise.reject(new Error('SSH session not connected'));
      }
      const signals = [signal, AbortSignal.timeout(OPEN_MS)];
      if (externalSignal) signals.push(externalSignal);
      const sig = AbortSignal.any(signals);
      return guarded((done) => {
        mainClient.exec(command, options || {}, done);
      }, { signal: sig, dispose: (ch) => ch.destroy() });
    },
  };
}

module.exports = { createSshTransport, asChildChannel, endpoint };
