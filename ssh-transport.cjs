'use strict';

// Built-in SSH byte channel over ssh2: one authenticated Client per hop,
// a raw shell Channel as the terminal wire, and extra openSftp/openExec
// channels that reuse the SAME authenticated connection (SFTP subsystem,
// bounded remote `scp` exec). No system OpenSSH binary is involved; the
// 'openssh' session choice still spawns the system client.
const { Client, utils } = require('ssh2');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const fs = require('node:fs/promises');
const fsConstants = require('node:fs').constants;
const path = require('node:path');

const DEFAULT_KEYS = ['id_ed25519', 'id_ecdsa', 'id_rsa'];
const MAX_KEY = 128 * 1024;
const LOGIN_MS = 120_000;
const MAX_RAW_QUEUE = 20 * 1024 * 1024;
const MAX_TEXT_QUEUE = 256 * 1024;
const OPEN_MS = 15_000;
const MAX_KI_ROUNDS = 8;
const MAX_KI_PROMPTS = 8;
const MAX_INSTRUCTION = 512;
const MAX_PROMPT = 160;

function endpoint({host, port, user}) {
  return `${user ? `${user}@` : ''}${host.includes(':') ? `[${host}]` : host}:${port}`;
}

// Strip ANSI/control characters from server-supplied prompt text.
function cleanText(value, max) {
  return String(value ?? '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/[\x00-\x1f\x7f-\x9f]|\u202a|\u202b|\u202c|\u202d|\u202e|\u2066|\u2067|\u2068|\u2069/g, '')
    .slice(0, max);
}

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

// Read and parse a private key file: bounded FileHandle stat+read (exact
// size, never a stale-stat overread), utils.parseKey, raw bytes wiped.
async function readPrivateKey(file, passphrase) {
  const fh = await fs.open(file, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK || 0));
  let raw;
  try {
    const stat = await fh.stat();
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_KEY) return null;
    raw = Buffer.alloc(stat.size + 1);
    let off = 0;
    for (;;) {
      const { bytesRead } = await fh.read(raw, off, raw.length - off, off);
      off += bytesRead;
      if (bytesRead === 0 || off === raw.length) break;
    }
    if (off !== stat.size) return null; // grew or shrank during read
    raw = raw.subarray(0, stat.size);
    const parsed = utils.parseKey(raw, passphrase);
    if (parsed instanceof Error || !parsed) {
      const msg = parsed instanceof Error ? parsed.message : 'unparseable key';
      const err = new Error(msg);
      if (/encrypted|integrity|bad passphrase/i.test(msg)) err.needsPassphrase = true;
      else err.badKey = true;
      throw err;
    }
    if (typeof parsed.isPrivateKey !== 'function' || !parsed.isPrivateKey()) {
      throw new Error('not a private key');
    }
    return parsed;
  } finally {
    raw?.fill(0);
    await fh.close();
  }
}

// remote: normalized {host,user,port,identityFile?,jump:{host,user,port}}
// deps:  {term, home, localUser, agent, verifyHost(peer,key,signal), ask(challenge,signal)}
function createSshTransport(remote, { term, home, localUser, agent, verifyHost, ask, oneKeyAnswers = async () => null }) {
  const controller = new AbortController();
  const signal = controller.signal;
  const emitter = new EventEmitter();
  const clients = [];
  let stream = null;
  let closed = false;
  let exited = false;
  let cols = 80, rows = 24;
  let mainClient = null;
  let agentExecActive = false; // one open-request slot for result-bearing exec

  function closeOnError(err) {
    if (closed) return;
    closed = true;
    if (!controller.signal.aborted) {
      controller.abort(err instanceof Error ? err : new Error('SSH session closed'));
    }
    try { stream?.destroy(); } catch { /* gone */ }
    for (const c of clients) { try { c.destroy(); } catch { /* gone */ } }
  }

  function sanitize(err) {
    return cleanText(err && err.message ? err.message : String(err), 200) || 'unknown error';
  }

  function emitExit(exitCode, sig) {
    if (exited) return;
    exited = true;
    emitter.emit('exit', { exitCode, signal: sig });
  }

  // ---- auth ----
  // Per-endpoint auth state machine fed through ssh2's authHandler.
  function makeAuth(peer) {
    const username = peer.user || localUser;
    const explicit = typeof peer.identityFile === 'string' && peer.identityFile !== '';
    let keyIndex = 0, agentTried = false, passwordAttempts = 0;
    let keyboardAttempts = 0, kiRounds = 0;
    let triedSavedPassword = false;
    const usedSavedPrompts = new Set();
    const keyFiles = explicit
      ? [peer.identityFile]
      : DEFAULT_KEYS.map((n) => path.join(home, '.ssh', n));

    async function loadKey(file) {
      let pass;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          return await readPrivateKey(file, pass);
        } catch (err) {
          if (err.needsPassphrase && attempt === 0 && !signal.aborted) {
            const answers = await ask({
              endpoint: endpoint(peer),
              instruction: 'This private key is encrypted.',
              prompts: [{ text: 'Passphrase', echo: false }],
            }, signal);
            if (!answers || signal.aborted) {
              answers?.fill('');
              throw new Error('SSH authentication canceled');
            }
            pass = answers[0];
            answers.fill('');
            continue;
          }
          if (explicit) throw new Error('Identity file could not be used');
          return null; // default keys: unreadable/unparseable just skips
        }
      }
      return null;
    }

    async function chooseAuth(methods) {
      if (methods.includes('publickey')) {
        if (!explicit && !agentTried && agent) {
          agentTried = true;
          return { type: 'agent', username, agent };
        }
        while (keyIndex < keyFiles.length) {
          const file = keyFiles[keyIndex];
          keyIndex += 1;
          const key = await loadKey(file);
          if (key) return { type: 'publickey', username, key };
          if (signal.aborted) throw new Error('SSH authentication canceled');
        }
      }
      if (methods.includes('password') && passwordAttempts < 3) {
        passwordAttempts += 1;
        const existingChallenge = {
          endpoint: endpoint(peer),
          instruction: 'Enter your SSH password.',
          prompts: [{ text: 'Password', echo: false }],
        };
        let answers = null;
        if (peer === remote && !triedSavedPassword) {
          triedSavedPassword = true;
          answers = await oneKeyAnswers(username, null, signal);
        }
        if (!answers && !signal.aborted) answers = await ask(existingChallenge, signal);
        if (!answers || signal.aborted) {
          answers?.fill('');
          throw new Error('SSH authentication canceled');
        }
        const password = Buffer.from(answers[0]);
        answers.fill('');
        return { type: 'password', username, password };
      }
      if (methods.includes('keyboard-interactive') && keyboardAttempts < 2) {
        keyboardAttempts += 1;
        return {
          type: 'keyboard-interactive',
          username,
          prompt: (name, instructions, _lang, prompts, done) => {
            kiRounds += 1;
            if (kiRounds > MAX_KI_ROUNDS || signal.aborted
                || (Array.isArray(prompts) && prompts.length > MAX_KI_PROMPTS)) {
              closeOnError(new Error('Too many keyboard-interactive prompts'));
              done([]);
              return;
            }
            const list = Array.isArray(prompts) ? prompts : [];
            if (list.length === 0) { done([]); return; }
            const challenge = {
              endpoint: endpoint(peer),
              instruction: cleanText(instructions || name, MAX_INSTRUCTION) || 'Authenticate.',
              prompts: list.map((p) => ({
                text: cleanText(p && p.prompt, MAX_PROMPT) || 'Input',
                echo: p && p.echo === true,
              })),
            };
            const questions = list.map((p) => p && p.prompt);
            Promise.resolve().then(async () => {
              let answers = null;
              if (peer === remote && questions.every((q) => !usedSavedPrompts.has(q))) {
                answers = await oneKeyAnswers(username, list, signal);
                if (answers) for (const q of questions) usedSavedPrompts.add(q);
              }
              return answers || (!signal.aborted ? ask(challenge, signal) : null);
            }).then((answers) => {
              try {
                if (!answers || signal.aborted) {
                  done([]);
                  closeOnError(new Error('SSH authentication canceled'));
                  return;
                }
                done(answers);
              } finally { answers?.fill(''); }
            }, (err) => { done([]); closeOnError(err); });
          },
        };
      }
      return false;
    }

    return function authHandler(methods, _partial, next) {
      if (methods === null) return { type: 'none', username };
      chooseAuth(methods).then((method) => {
        try { if (!signal.aborted) next(method); }
        finally { if (method?.type === 'password') method.password.fill(0); }
      }, closeOnError);
      return undefined;
    };
  }

  // ---- one authenticated connection to a peer ----
  function connect(peer, sock) {
    const client = new Client();
    clients.push(client);
    const authHandler = makeAuth(peer);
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
      return await startInner();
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
      mainClient.shell({ term: term || 'xterm-256color', cols, rows }, done);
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
    let exitCode = null, exitSignal = null;
    stream.on('exit', (code, sig) => { exitCode = code; exitSignal = sig; });
    // A shell-only close still tears down the connection — SFTP/exec
    // channels must not leak past the terminal wire.
    stream.once('close', () => {
      closeOnError(new Error('SSH shell closed'));
      emitExit(exitCode, exitSignal);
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
    openExec(command, { signal: requestSignal } = {}) {
      if (!mainClient || !stream || stream.destroyed || closed) {
        return Promise.reject(new Error('SSH session not connected'));
      }
      if (requestSignal && agentExecActive) {
        return Promise.reject(new Error('Previous SSH exec channel is not closed'));
      }
      const sig = AbortSignal.any([signal, requestSignal ?? AbortSignal.timeout(OPEN_MS)]);
      return guarded((done) => {
        if (!requestSignal) { mainClient.exec(command, done); return; }
        // ssh2 cannot cancel an exec request awaiting the peer's reply.
        // Keep this slot until it fails or the channel actually closes.
        agentExecActive = true;
        const release = () => { agentExecActive = false; };
        try {
          mainClient.exec(command, (err, channel) => {
            if (err) release();
            else channel.once('close', release);
            done(err, channel);
          });
        } catch (err) {
          release();
          throw err;
        }
      }, { signal: sig, dispose: (ch) => {
        if (requestSignal) {
          ch.resume();
          ch.stderr?.resume();
        }
        ch.destroy();
      } });
    },
  };
}

const AGENT_OUTPUT_BYTES = 16 * 1024; // per stream, before UTF-8 decoding
const ignoreExecError = () => {};

// Run one non-interactive command on a separate ssh2 exec channel of an
// already-authorized live connection and capture its result. Output is
// collected per stream (no stdout/stderr join) into fixed buffers — excess
// bytes are drained for the exit status and marked `truncated`. The result
// resolves only once the channel close delivered the exit code/signal AND
// the stderr stream ended; a close without either is 'incomplete'. Stdin
// is unsupported so EOF is sent immediately. On abort/timeout only this
// exec channel is destroyed — SSH gives no guarantee the remote child
// process was killed, and its outcome may be unknown.
async function runSshCommand(transport, command, { signal, timeoutMs }) {
  const timeout = AbortSignal.timeout(timeoutMs);
  const runSignal = AbortSignal.any([signal, timeout]);
  const result = (status, fields = {}) => ({
    status, stdout: '', stderr: '', exitCode: null, signal: null, truncated: false, ...fields,
  });
  let channel;
  try {
    channel = await transport.openExec(command, { signal: runSignal });
  } catch (err) {
    signal.throwIfAborted();
    if (timeout.aborted) return result('timed-out');
    throw err;
  }
  return new Promise((resolve, reject) => {
    const stdout = Buffer.alloc(AGENT_OUTPUT_BYTES);
    const stderr = Buffer.alloc(AGENT_OUTPUT_BYTES);
    let outBytes = 0, errBytes = 0, truncated = false;
    let closed = false, stderrEnded = !channel.stderr || channel.stderr.readableEnded;
    let exitCode = null, exitSignal = null, settled = false;
    const collect = (buffer, offset, chunk) => {
      const count = Math.min(chunk.length, buffer.length - offset);
      if (count < chunk.length) truncated = true;
      if (count) chunk.copy(buffer, offset, 0, count);
      return offset + count;
    };
    const onOut = (chunk) => { outBytes = collect(stdout, outBytes, chunk); };
    const onErr = (chunk) => { errBytes = collect(stderr, errBytes, chunk); };
    const finish = (status, err) => {
      if (settled) return;
      settled = true;
      runSignal.removeEventListener('abort', onAbort);
      channel.off('data', onOut);
      channel.off('close', onClose);
      channel.stderr?.off('data', onErr);
      channel.stderr?.off('end', onStderrEnd);
      channel.off('error', onError);
      channel.stderr?.off('error', onError);
      // Swap to no-op guards: a late channel error must not crash the app
      // while ssh2 finishes closing this channel.
      channel.on('error', ignoreExecError);
      channel.stderr?.on('error', ignoreExecError);
      if (!closed) {
        channel.resume();
        channel.stderr?.resume();
        try { channel.destroy(); } catch { /* already gone */ }
      }
      if (err) { reject(err); return; }
      resolve(result(status, {
        stdout: stdout.toString('utf8', 0, outBytes), stderr: stderr.toString('utf8', 0, errBytes),
        exitCode, signal: exitSignal, truncated,
      }));
    };
    const finishIfDrained = () => {
      if (closed && stderrEnded) finish(exitCode !== null || exitSignal !== null ? 'completed' : 'incomplete');
    };
    function onClose(code, sig) {
      closed = true;
      exitCode = Number.isSafeInteger(code) && code >= 0 ? code : null;
      exitSignal = typeof sig === 'string' && /^SIG[A-Z0-9]{1,24}$/.test(sig) ? sig : null;
      finishIfDrained();
    }
    function onStderrEnd() { stderrEnded = true; finishIfDrained(); }
    const onError = (err) => finish(null, err);
    const onAbort = () => {
      if (signal.aborted) finish(null, signal.reason);
      else finish('timed-out');
    };
    channel.once('error', onError);
    channel.stderr?.once('error', onError);
    channel.once('close', onClose);
    channel.stderr?.once('end', onStderrEnd);
    channel.on('data', onOut);
    channel.stderr?.on('data', onErr);
    runSignal.addEventListener('abort', onAbort, { once: true });
    if (runSignal.aborted) { onAbort(); return; }
    try { channel.end(); } catch (err) { onError(err); }
  });
}

module.exports = { createSshTransport, asChildChannel, endpoint, runSshCommand };
