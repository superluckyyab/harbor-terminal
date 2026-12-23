'use strict';

const { EventEmitter } = require('node:events');
const { createSshTransport } = require('./transport.cjs');
const {
  AUTOMATIC_RECONNECT,
  RECONNECT_BACKOFF_MS,
  RECONNECT_CAP_MS,
} = require('../reconnect.cjs');

const HOST_KEY_CHANGED = 'SSH_HOST_KEY_CHANGED';
const HOST_KEY_REJECTED = 'SSH_HOST_KEY_REJECTED';

function hostId(peer) {
  return JSON.stringify([String(peer.host).toLowerCase().replace(/\.$/, ''), peer.port]);
}

function finalStartError(error) {
  const message = String(error?.message || error);
  return error?.code === HOST_KEY_CHANGED || error?.code === HOST_KEY_REJECTED
    || error?.level === 'client-authentication'
    || /SSH authentication canceled|Identity file could not be used|Server requested a password change/i.test(message);
}

function typedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function createRecoveringSshTransport(remote, dependencies, {
  createTransport = createSshTransport,
  backoffMs = RECONNECT_BACKOFF_MS,
  reconnectCapMs = RECONNECT_CAP_MS,
} = {}) {
  const events = new EventEmitter();
  const pinnedKeys = new Map();
  let current = null;
  let state = 'new';
  let retries = 0;
  let cols = 80;
  let rows = 24;
  let timer = null;
  let started = false;
  let finalExit = false;
  let activeRemote = { ...remote };

  function wipePins() {
    for (const key of pinnedKeys.values()) key.fill(0);
    pinnedKeys.clear();
  }

  function clearTimer() {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  }

  function emitExit(exitCode = null, signal = null) {
    if (finalExit) return;
    finalExit = true;
    state = 'closed';
    clearTimer();
    const old = current;
    current = null;
    try { old?.transport.kill(); } catch { /* gone */ }
    wipePins();
    events.emit('exit', { exitCode, signal });
  }

  async function verifyPinnedHost(peer, key, signal) {
    if (signal.aborted || finalExit) throw signal.reason || new Error('SSH session closed');
    const id = hostId(peer);
    const value = Buffer.isBuffer(key) ? key : Buffer.from(String(key));
    const pinned = pinnedKeys.get(id);
    if (pinned && !pinned.equals(value)) {
      throw typedError(HOST_KEY_CHANGED, 'SSH host key changed during automatic recovery');
    }
    const verified = await dependencies.verifyHost(peer, key, signal);
    if (signal.aborted || finalExit) throw signal.reason || new Error('SSH session closed');
    if (!verified) throw typedError(HOST_KEY_REJECTED, 'SSH host key was not verified');
    if (!pinned) pinnedKeys.set(id, Buffer.from(value));
    return true;
  }

  function makeAttempt() {
    const transport = createTransport(activeRemote, {
      ...dependencies,
      verifyHost: verifyPinnedHost,
      onConnectionReady: (nextRemote) => {
        activeRemote = { ...nextRemote };
        dependencies.onConnectionReady?.(activeRemote);
      },
    });
    transport.resize(cols, rows);
    const attempt = { transport, ready: false, exit: null };
    current = attempt;
    transport.onData((data, ...rest) => {
      if (current === attempt && !finalExit) events.emit('data', data, ...rest);
    });
    transport.onSshError?.((error) => {
      if (current === attempt && !finalExit) events.emit('sshError', error);
    });
    transport.onExit((result) => {
      if (current !== attempt || finalExit) return;
      attempt.exit = result || { exitCode: null, signal: null };
      if (attempt.ready) handleExit(attempt, attempt.exit);
    });
    return attempt;
  }

  function nextDelay() {
    const value = retries < backoffMs.length ? backoffMs[retries] : reconnectCapMs;
    retries += 1;
    return Math.min(Number.isFinite(value) ? value : reconnectCapMs, reconnectCapMs);
  }

  function scheduleRetry() {
    if (finalExit || !AUTOMATIC_RECONNECT || state !== 'recovering' || timer !== null) {
      if (!AUTOMATIC_RECONNECT && !finalExit) emitExit(null, null);
      return;
    }
    timer = setTimeout(() => {
      timer = null;
      void reconnect();
    }, nextDelay());
  }

  function handleExit(attempt, result) {
    if (current !== attempt || finalExit) return;
    const exitCode = result?.exitCode ?? null;
    const signal = result?.signal ?? null;
    if (exitCode !== null || signal !== null) {
      emitExit(exitCode, signal);
      return;
    }
    state = 'recovering';
    current = null;
    try { attempt.transport.kill(); } catch { /* gone */ }
    events.emit('recovery', true);
    scheduleRetry();
  }

  async function reconnect() {
    if (finalExit || state !== 'recovering' || current) return;
    state = 'reconnecting';
    let attempt;
    try {
      attempt = makeAttempt();
      await attempt.transport.start();
      if (finalExit || current !== attempt) return;
      attempt.ready = true;
      if (attempt.exit) {
        state = 'recovering';
        handleExit(attempt, attempt.exit);
        return;
      }
      state = 'connected';
      retries = 0;
      events.emit('recovery', false);
    } catch (error) {
      if (finalExit || (attempt && current !== attempt)) return;
      if (attempt) {
        current = null;
        try { attempt.transport.kill(); } catch { /* gone */ }
      }
      events.emit('sshError', error);
      if (finalStartError(error)) {
        emitExit(null, null);
        return;
      }
      state = 'recovering';
      scheduleRetry();
    }
  }

  async function start() {
    if (started) throw new Error('SSH transport already started');
    started = true;
    state = 'connecting';
    const attempt = makeAttempt();
    try {
      await attempt.transport.start();
      if (finalExit || current !== attempt) throw new Error('SSH session closed');
      attempt.ready = true;
      if (attempt.exit) {
        state = 'connected';
        handleExit(attempt, attempt.exit);
        return true;
      }
      state = 'connected';
      return true;
    } catch (error) {
      if (current === attempt) {
        current = null;
        state = 'closed';
        finalExit = true;
        try { attempt.transport.kill(); } catch { /* gone */ }
        wipePins();
      }
      throw error;
    }
  }

  function open(method, args) {
    const attempt = current;
    if (!attempt || state !== 'connected' || !attempt.ready || finalExit) {
      return Promise.reject(new Error('SSH session is not connected'));
    }
    return Promise.resolve().then(() => attempt.transport[method](...args)).then((channel) => {
      if (current !== attempt || state !== 'connected' || finalExit) {
        try { channel?.destroy?.(); } catch { /* gone */ }
        throw new Error('SSH connection changed while opening a channel');
      }
      return channel;
    });
  }

  return {
    start,
    kill() { emitExit(null, null); },
    onData(callback) { events.on('data', callback); },
    onSshError(callback) { events.on('sshError', callback); },
    onExit(callback) { events.on('exit', callback); },
    onRecovery(callback) { events.on('recovery', callback); },
    get recovering() { return state === 'recovering' || state === 'reconnecting'; },
    get connected() { return state === 'connected' && !finalExit; },
    pause() { if (this.connected) current.transport.pause?.(); },
    resume() { if (this.connected) current.transport.resume?.(); },
    write(data) {
      return this.connected ? current.transport.write(data) : false;
    },
    writeRaw(data) {
      return this.connected ? current.transport.writeRaw(data) : false;
    },
    resize(nextCols, nextRows) {
      if (!Number.isInteger(nextCols) || !Number.isInteger(nextRows)
        || nextCols < 1 || nextRows < 1) return;
      cols = nextCols;
      rows = nextRows;
      current?.transport.resize(cols, rows);
    },
    openSftp() { return open('openSftp', []); },
    openExec(command, signal, options) { return open('openExec', [command, signal, options]); },
  };
}

module.exports = { createRecoveringSshTransport, finalStartError, HOST_KEY_CHANGED, HOST_KEY_REJECTED };
