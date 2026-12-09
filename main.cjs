'use strict';

const { app, BrowserWindow, Menu, clipboard, dialog, ipcMain, session, shell, powerMonitor, safeStorage } = require('electron');
const path = require('node:path');
const pty = require('@lydell/node-pty');
const { resolveSession, validateSerialPath, validateIdentityFile, defaultEnv, defaultCwd } = require('./session-options.cjs');
const { makeDecoder, encodeText } = require('./terminal-codec.cjs');
const { createSocketTransport, createSerialTransport } = require('./transport.cjs');
const { SerialPort } = require('serialport');
const filer = require('./local-filer.cjs');
const sftp = require('./sftp-client.cjs');
const { createSessionLog, autoLogFileName } = require('./session-log.cjs');
const scp = require('./scp-client.cjs');
const modemLib = require('./modem.cjs');
const { createScreenLock } = require('./screen-lock.cjs');
const { createOneKeyStore } = require('./onekey-store.cjs');
const { makeSearchUrl } = require('./online-search.cjs');
const { createSshTransport, asChildChannel } = require('./ssh-transport.cjs');
const { verifySshHost } = require('./ssh-hosts.cjs');
const tf = require('./transfer-file.cjs');
const { createSshZmodem } = require('./ssh-zmodem.cjs');
const { validZPolicy, MAX_Z_FILES, MAX_Z_SIZE } = require('./zmodem-stream.cjs');
const { pinDownloadFolder, createZDownload } = require('./zmodem-download.cjs');
const { uploadZmodemExec } = require('./zmodem-exec.cjs');
const { planSftpDrop, uploadSftpDrop } = require('./sftp-drop.cjs');
const { startAgentBridge, defaultAgentDiscoveryDir } = require('./agent-bridge.cjs');
const { createAgentControl } = require('./agent-control.cjs');
const { HISTORY_MAX: AGENT_HISTORY_MAX } = require('./agent-audit.cjs');
const os = require('node:os');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const crypto = require('node:crypto');

const MAX_SESSIONS = 16;
const MAX_WRITE_BYTES = 64 * 1024;
const sessions = new Map(); // id -> { pty, webContentsId }
// Session-log close() drains accepted output asynchronously; quit waits for
// these to settle (see the before-quit handler below).
const pendingLogCloses = new Set();
// Auto-logging grant: a canonicalized directory picked via a native dialog,
// remembered for this app run only (never persisted). Applies to sessions
// created after enabling; the auto-start bottom shell is excluded via
// request.auto.
// The grant is scoped to the exact sender frame that enabled it and is
// invalidated when that renderer goes away. `token` is a monotonic counter:
// 'disable' (or renderer teardown) invalidates a still-pending enable.
let autoLog = null; // { owner, webContentsId, directory, dev, ino }
let autoLogToken = 0;
let autoLogBusy = false;
function dropAutoLog() {
  autoLog = null;
  autoLogToken += 1;
}
// Per-window local filer state: { root, rel, chain } where root is the
// realpath of the user-chosen directory and chain serializes async work so
// concurrent IPC can't race navigation. Never persisted anywhere.
const filerStates = new Map(); // webContentsId -> state
// One remote SFTP browser per window: { client, cwd, sessionId, chain }.
// cwd is a server-side POSIX path; the session id pins it to a live,
// user-selected ssh/sftp tab — the filer can never choose its own host.
const remoteStates = new Map();
const scpStates = new Map(); // wcId -> { sessionId, kill() } — one SCP transfer per window
// One binary modem transfer per window: { sessionId, codec, timer, saveAs,
// finish(result) } — the codec drives bytes, this state owns lifecycle.
const modemStates = new Map();

function killScpFor(wcId) {
  const st = scpStates.get(wcId);
  if (!st) return;
  scpStates.delete(wcId);
  try { st.kill(); } catch { /* gone */ }
}

function killScpForSession(sessionId) {
  for (const [wcId, st] of [...scpStates]) {
    if (st.sessionId === sessionId) killScpFor(wcId);
  }
}

let mainWindow = null;
let screenLock = null;
// Incremented on every lock: an IPC await begun while unlocked may finish
// only if the same epoch still holds — locking mid-await revokes the grant.
let lockEpoch = 0;
const accessEpoch = new WeakMap();
let windowOpacity = 1; // last requested opacity, restored after unlock

// Own-frame predicate: renderer frame is our live main window's main frame.
function ownsFrame(event) {
  return (
    mainWindow !== null &&
    !mainWindow.isDestroyed() &&
    event.sender === mainWindow.webContents &&
    event.senderFrame === mainWindow.webContents.mainFrame
  );
}

// Full gate for privileged IPC: own frame, not locked, and first presented
// in the current unlock epoch.
function isOwnFrame(event) {
  if (!ownsFrame(event) || !screenLock || screenLock.locked) return false;
  if (!accessEpoch.has(event)) accessEpoch.set(event, lockEpoch);
  return accessEpoch.get(event) === lockEpoch;
}

function validateSessionId(id) {
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(id)) {
    throw new Error('Invalid session id');
  }
  return id;
}

function destroySession(id) {
  const entry = sessions.get(id);
  if (!entry) return;
  sessions.delete(id);
  _agentCtl?.dropSession(id);
  abortSftpTransfer(entry.webContentsId, id);
  stopLog(id, entry);
  killScpForSession(id);
  for (const [wcId, st] of [...modemStates]) {
    // 'saving' outlives the session: the validated buffer still lands on
    // disk even though the wire is gone. Auto-Z saves are revoked too —
    // they hold no user-confirmed grant beyond the session's lifetime.
    if (st.sessionId === id && (st.phase !== 'saving' || st.automatic)) {
      cancelModem(wcId, st, 'session closed');
    }
  }
  disconnectRemoteForSession(id); // onExit skips cleanup once entry is deleted first
  try { entry.autoZ?.dispose(); } catch { /* gone */ }
  try {
    entry.pty.kill();
  } catch {
    /* already exited */
  }
}

function destroySessionsFor(webContentsId) {
  for (const [id, entry] of [...sessions]) {
    if (entry.webContentsId === webContentsId) destroySession(id);
  }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1180,
    height: 760,
    minWidth: 640,
    minHeight: 400,
    title: 'Harbor Terminal',
    backgroundColor: '#1c1c1c',
    // macOS only: keep native traffic lights, hide the OS title text so the
    // in-app .window-title drag strip can render the measured title area.
    // Other platforms keep normal native chrome.
    ...(process.platform === 'darwin'
      ? { titleBarStyle: 'hidden', trafficLightPosition: { x: 5, y: 2 } }
      : {}),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      spellcheck: false,
    },
  });

  const wc = mainWindow.webContents;

  // Activity feeds the idle-lock timer while unlocked.
  wc.on('before-input-event', () => { if (screenLock) screenLock.touch(); });
  wc.on('before-mouse-event', () => { if (screenLock) screenLock.touch(); });
  mainWindow.on('focus', () => { if (screenLock) screenLock.touch(); });

  // Deny all new windows and any main-frame navigation (also blocks reloads
  // that would tear down live sessions); no menu means no Cmd/Ctrl+R path.
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
  wc.on('will-navigate', (event) => event.preventDefault());
  wc.on('will-attach-webview', (event) => event.preventDefault());

  session.defaultSession.setPermissionRequestHandler((_wc, _perm, callback) => callback(false));
  session.defaultSession.setPermissionCheckHandler(() => false);

  const wcId = wc.id;
  wc.on('render-process-gone', () => {
    destroySessionsFor(wcId);
    filerStates.delete(wcId);
    disconnectRemote(wcId);
    killScpFor(wcId);
    cancelModem(wcId, null, 'renderer gone');
    if (autoLog?.webContentsId === wcId) dropAutoLog();
    void agentDisable();
  });
  wc.on('destroyed', () => {
    destroySessionsFor(wcId);
    if (autoLog?.webContentsId === wcId) dropAutoLog();
    filerStates.delete(wcId);
    disconnectRemote(wcId);
    killScpFor(wcId);
    cancelModem(wcId, null, 'window destroyed');
    agentDisableSync();
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
}

// ---- typed IPC surface (invoke handlers; no arbitrary spawn/query) ----

ipcMain.handle('session:create', async (event, id, request) => {
  if (!isOwnFrame(event)) throw new Error('Rejected sender');
  validateSessionId(id);
  if (sessions.size >= MAX_SESSIONS) {
    throw new Error(`Session limit reached (${MAX_SESSIONS})`);
  }
  if (sessions.has(id)) throw new Error('Session id already exists');
  const descriptor = resolveSession(request); // throws on invalid input
  const senderId = event.sender.id;

  // Legacy (non-UTF-8) encodings are only honored for PTY kinds on
  // platforms with raw PTY bytes (validated in resolveSession); ConPTY is
  // UTF-8 only. With a codec the PTY streams raw Buffers. Byte transports
  // (tcp/telnet/serial) transcode inside their own adapters instead.
  const MODEM_PTY_KINDS = new Set(['local', 'ssh', 'tmux']);
  // Binary-capable PTYs must stream raw bytes (no UTF-8 string coalescing),
  // so on unix these kinds always use {encoding:null} + an incremental
  // decoder — even for utf8. Windows ConPTY stays UTF-8 and is not
  // modem-capable (TCP/serial remain the Windows binary path).
  const binaryPty = Boolean(descriptor.builtinSsh)
    || (Boolean(descriptor.executable)
      && process.platform !== 'win32' && MODEM_PTY_KINDS.has(descriptor.kind));
  const useCodec = ((Boolean(descriptor.executable) || Boolean(descriptor.builtinSsh))
    && descriptor.encoding !== undefined && descriptor.encoding !== 'utf8')
    || binaryPty;
  let child;
  const sshAccess = () => isOwnFrame(event) && sessions.get(id) === entry;
  if (descriptor.builtinSsh) {
    // Built-in ssh2 transport: one authenticated connection carrying the
    // shell channel plus any later SFTP/exec channels. Auth prompts and
    // host-key confirmation route through this window only.
    child = createSshTransport(descriptor.remote, {
      term: descriptor.terminalType,
      home: defaultCwd(),
      localUser: (() => { try { return os.userInfo().username; } catch { return undefined; } })(),
      agent: process.env.SSH_AUTH_SOCK
        || (process.platform === 'win32' ? '\\\\.\\pipe\\openssh-ssh-agent' : undefined),
      verifyHost: (peer, key, sig) => verifySshHost(
        sshHostsDir(), peer, key,
        (fingerprint) => confirmSshHost(event, id, peer, fingerprint, sig),
        () => sshAccess() && !sig.aborted),
      ask: (challenge, sig) => askSsh(event, id, challenge, sig),
      oneKeyAnswers: typeof request.oneKeyId === 'string'
        ? (username, prompts, sig) => getOneKeyStore().answers(
            request.oneKeyId, username, prompts,
            () => sshAccess() && !sig.aborted)
        : undefined,
    });
  } else if (descriptor.executable) {
    // local / ssh / sftp / tmux / tunnel: PTY-backed interactive process;
    // the PTY name and env.TERM advertise the same validated terminal type.
    child = pty.spawn(descriptor.executable, descriptor.args, {
      name: descriptor.terminalType || 'xterm-256color',
      cols: 80,
      rows: 24,
      cwd: defaultCwd(),
      env: defaultEnv(descriptor.terminalType),
      // `encoding` is omitted entirely for UTF-8: node-pty warns on Windows
      // whenever the option is truthy. Only a legacy codec requests raw
      // bytes ({encoding:null}) — Unix PTYs only, enforced by resolveSession.
      ...(useCodec ? { encoding: null } : {}),
    });
  } else if (descriptor.kind === 'tcp' || descriptor.kind === 'telnet') {
    child = createSocketTransport(descriptor);
  } else if (descriptor.kind === 'serial') {
    // Re-check the device against live enumeration before opening; the
    // async gap requires re-validating sender, cap, and id after await.
    const ports = await SerialPort.list();
    if (!isOwnFrame(event)) throw new Error('Rejected sender');
    if (sessions.size >= MAX_SESSIONS) {
      throw new Error(`Session limit reached (${MAX_SESSIONS})`);
    }
    if (sessions.has(id)) throw new Error('Session id already exists');
    if (!ports.some((p) => p.path === descriptor.path)) {
      throw new Error(`Serial device not present: ${descriptor.path}`);
    }
    child = createSerialTransport(descriptor);
  } else {
    throw new Error(`Unsupported session kind: ${descriptor.kind}`);
  }

  // Modem capability: local/ssh/tmux PTY (unix only), raw TCP, and serial
  // (8N1-style — 8 data bits, no XON/XOFF which would eat control bytes).
  // Telnet is excluded: NVT translation is unsafe without explicit
  // binary negotiation in both directions.
  const canModem = binaryPty || descriptor.kind === 'tcp'
    || (descriptor.kind === 'serial' && descriptor.dataBits === 8
      && descriptor.xon !== true && descriptor.xoff !== true);
  const entry = { pty: child, webContentsId: senderId, remote: descriptor.remote || null, log: null,
    label: descriptor.label || null,
    decoder: useCodec ? makeDecoder(descriptor.encoding || 'utf8') : null,
    encoding: useCodec ? (descriptor.encoding || 'utf8') : null,
    canModem, kind: descriptor.kind, modem: null,
    builtinSsh: Boolean(descriptor.builtinSsh), sshStarting: Boolean(descriptor.builtinSsh) };
  sessions.set(id, entry);

  const sendToOwner = (channel, ...args) => {
    // Drop stale events: entry must still be the current registration and the
    // owning webContents must still be our live window.
    if (sessions.get(id) !== entry) return;
    const win = mainWindow;
    if (!win || win.isDestroyed() || win.webContents.id !== entry.webContentsId) return;
    try {
      win.webContents.send(channel, ...args);
    } catch {
      /* frame gone */
    }
  };

  // Auto-logging: only sessions created while the grant is active, and never
  // the reserved auto-start shell (request.auto). The file name is generated
  // here in main — a failure must not kill the terminal.
  if (autoLog !== null && autoLog.owner === event.senderFrame && request.auto !== true) {
    try {
      // Re-verify the grant before use: the canonical path must still
      // resolve to the same directory (not atomic — a swap can land between
      // this check and the exclusive create, so it is a best-effort guard,
      // not a race guarantee).
      const rp = fs.realpathSync(autoLog.directory);
      const st = fs.statSync(rp);
      if (rp !== autoLog.directory || !st.isDirectory() || st.dev !== autoLog.dev || st.ino !== autoLog.ino) {
        dropAutoLog();
        throw new Error('auto-log directory changed since it was chosen — grant revoked');
      }
      entry.log = createSessionLog(
        path.join(autoLog.directory, autoLogFileName(new Date(), crypto.randomUUID())),
        { onError: (err) => { if (entry.log && entry.log.lastError === err) stopLog(id, entry, `auto-log failed: ${err.message}`); } },
      );
      sendToOwner('session:logstate', id, { state: 'started', auto: true });
    } catch (err) {
      sendToOwner('session:logstate', id, { state: 'stopped', reason: `auto-log file could not be created: ${err.message}` });
    }
  }

  const emitText = (data) => {
    // Legacy codecs deliver raw bytes — decode before IPC and logging so
    // nothing downstream ever sees undecoded buffers.
    const text = entry.decoder ? entry.decoder.write(data) : data;
    if (!text) return;
    sendToOwner('session:data', id, text);
    // Output-only logging: capture what the child emits after logging was
    // enabled; typed input is never recorded here. Stop (never stall) on
    // cap/backpressure/error.
    if (entry.log && !entry.log.write(text)) {
      stopLog(id, entry, entry.log.lastError
        ? `write failed: ${entry.log.lastError.message}`
        : 'log size/backpressure limit reached');
    }
  };
  child.onData((data, extended) => {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
    // An active manual modem transfer intercepts raw bytes before text
    // decoding AND before output logging — protocol bytes are never logged.
    if (entry.modem && !entry.modem.automatic) { feedModem(entry.modem, buf); return; }
    // The auto-ZMODEM scanner owns SSH output while it is installed; its
    // onText callback routes ordinary bytes through emitText. Extended
    // (stderr) data never feeds the Z scanner and is dropped while a
    // transfer owns the wire.
    if (entry.autoZ && !extended) { entry.autoZ.feed(buf); return; }
    if (!entry.modem) emitText(data);
  });
  // Automatic rz/sz detection: SSH sessions only (built-in ssh2 on both
  // platforms, raw OpenSSH elsewhere). Created while the entry is live and
  // registered; onOffer decides consent gating at detection time.
  if (entry.canModem && entry.kind === 'ssh') {
    const createEvent = event;
    entry.autoZ = createSshZmodem({
      write: (buf) => {
        const e = sessions.get(id);
        if (e !== entry || e.modem?.automatic !== true) return false;
        try {
          if (typeof e.pty.writeRaw === 'function') return e.pty.writeRaw(buf) !== false;
          e.pty.write(buf);
          return true;
        } catch { return false; }
      },
      setInputPaused: (paused) => {
        if (paused) child.pause?.();
        else child.resume?.();
      },
      onText: (b) => emitText(b),
      onOffer: (direction) => offerAutoZ(createEvent, entry, id, direction),
      onProgress: (ev) => progressAutoZ(entry, ev),
      onDone: (r) => doneAutoZ(entry, r),
    });
  }

  child.onExit(({ exitCode, signal }) => {
    if (sessions.get(id) !== entry) return; // stale event; entry already replaced/closed
    entry.autoZ?.flush(); // release any held ambiguous bytes before decoder.end
    entry.autoZ?.dispose();
    entry.autoZ = null;
    // Flush a pending partial character out of the codec before the final
    // exit event so a split multi-byte sequence is never silently dropped.
    if (entry.decoder) {
      const tail = entry.decoder.end();
      if (tail) {
        sendToOwner('session:data', id, tail);
        if (entry.log) entry.log.write(tail);
      }
      entry.decoder = null;
    }
    {
      const st = modemStates.get(entry.webContentsId);
      if (st && st.entry === entry && (st.phase !== 'saving' || st.automatic)) {
        finishModem(entry.webContentsId, st, { ok: false, error: 'session exited' });
      }
      entry.modem = null;
    }
    abortSftpTransfer(entry.webContentsId, id);
    sendToOwner('session:exit', id, exitCode, signal ?? null);
    sessions.delete(id);
    _agentCtl?.dropSession(id); // pending proposals die with their target
    stopLog(id, entry);
    disconnectRemoteForSession(id);
    killScpForSession(id);
  });

  if (descriptor.builtinSsh) {
    // Auth + host-key verification + shell open all happen under the live
    // entry; a lock, close, or replaced registration cancels the attempt.
    try {
      await child.start();
      if (!sshAccess()) throw new Error('SSH connection no longer owned');
      entry.sshStarting = false;
    } catch (err) {
      if (sessions.get(id) === entry) destroySession(id);
      throw err;
    }
  }
  return { id, label: descriptor.label, kind: descriptor.kind, pid: child.pid, canModem };
});

ipcMain.handle('session:write', (event, id, data) => {
  if (!isOwnFrame(event)) throw new Error('Rejected sender');
  validateSessionId(id);
  if (typeof data !== 'string' || data.length === 0 || Buffer.byteLength(data, 'utf8') > MAX_WRITE_BYTES) {
    throw new Error('Invalid write payload');
  }
  const entry = sessions.get(id);
  if (!entry || entry.webContentsId !== event.sender.id) return false;
  // A binary transfer exclusively owns the wire: text writes are rejected
  // independently of whatever the renderer believes is active. An offered
  // or live auto-ZMODEM accepts only a control cancel — ^C or CAN pressed
  // twice within a second; every other byte is blocked, never parsed.
  if (entry.modem) {
    const st = entry.modem;
    if (st.automatic) {
      if (data === '\x03') { cancelModem(event.sender.id, st, 'canceled'); return true; }
      if (data === '\x18') {
        const now = performance.now();
        if (st.lastCancelKey > 0 && now - st.lastCancelKey < 1000) {
          st.lastCancelKey = 0;
          cancelModem(event.sender.id, st, 'canceled');
        } else st.lastCancelKey = now;
        return true;
      }
      st.lastCancelKey = 0;
    }
    return false;
  }
  // Charset-encode typed input for legacy transports; adapters report false
  // only when the write could not be accepted (closed port/process).
  return entryTextWrite(entry, data);
});

// Shared final encode + pty.write for plain-text session input. Kept as
// the single sink so scheduled/agent writes reuse the exact transport
// path without any extra injection, mirroring, or second shell.
function entryTextWrite(entry, data) {
  const payload = entry.encoding ? encodeText(data, entry.encoding) : data;
  return entry.pty.write(payload) !== false;
}

// Scheduled-send variant: identical ownership/encoding path as
// session:write but a scheduled unit is never a transfer control — a live
// modem/auto-Z wire rejects it outright (no ^C/CAN cancellation side
// effects), and a thrown transport error surfaces to the renderer which
// reports it as a stopped scheduled round.
ipcMain.handle('session:scheduled-write', (event, id, data) => {
  if (!isOwnFrame(event)) throw new Error('Rejected sender');
  validateSessionId(id);
  if (typeof data !== 'string' || data.length === 0 || Buffer.byteLength(data, 'utf8') > MAX_WRITE_BYTES) {
    throw new Error('Invalid write payload');
  }
  const entry = sessions.get(id);
  if (!entry || entry.webContentsId !== event.sender.id) return false;
  if (entry.modem) return false; // a transfer owns the wire — never write through
  return entryTextWrite(entry, data);
});

// Opt-in copy-on-select: own focused frame + bounded well-formed text.
ipcMain.handle('clipboard:copy-selection', (event, text) => {
  if (!isOwnFrame(event) || (!mainWindow.isFocused() && !event.sender.isFocused())) {
    throw new Error('Rejected sender');
  }
  if (typeof text !== 'string' || !text.isWellFormed() || !text
    || Buffer.byteLength(text, 'utf8') > PASTE_CLIP_MAX_BYTES) {
    throw new Error('Invalid selection');
  }
  clipboard.writeText(text);
  return true;
});

// Bounded clipboard read for the Paste dialog: own focused frame only,
// UTF-8 size prechecked before returning. Never persists clipboard data.
ipcMain.handle('clipboard:read-paste', (event) => {
  if (!isOwnFrame(event)) throw new Error('Rejected sender');
  // The read must originate from our own *focused* window — OS focus or a
  // focused own webContents. There is no visibility-only shortcut.
  if (!mainWindow.isFocused() && !event.sender.isFocused()) {
    throw new Error('Window not focused');
  }
  const text = clipboard.readText();
  if (typeof text !== 'string' || text.length === 0) return { text: '' };
  if (Buffer.byteLength(text, 'utf8') > PASTE_CLIP_MAX_BYTES) {
    return { tooLarge: true };
  }
  return { text };
});

const OPACITY_CHOICES = new Set([100, 95, 90, 80, 70, 60, 50]);
const PASTE_CLIP_MAX_BYTES = 24 * 1024;
ipcMain.handle('window:opacity', (event, percent) => {
  if (!isOwnFrame(event)) throw new Error('Rejected sender');
  if (typeof percent !== 'number' || !OPACITY_CHOICES.has(percent)) {
    throw new Error('Invalid opacity');
  }
  if (process.platform !== 'darwin' && process.platform !== 'win32') return false;
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  windowOpacity = percent / 100;
  if (screenLock && screenLock.locked) return true; // forced opaque; applied on unlock
  mainWindow.setOpacity(windowOpacity);
  return true;
});

ipcMain.handle('search:online', (event, key, query) => {
  if (!isOwnFrame(event)) throw new Error('Rejected sender');
  return shell.openExternal(makeSearchUrl(key, query));
});

ipcMain.handle('lock:state', (event) => {
  if (!ownsFrame(event)) throw new Error('Rejected sender');
  if (!screenLock) throw new Error('Screen lock unavailable');
  return screenLock.state();
});

ipcMain.handle('lock:apply', (event, action, current, next) => {
  if (!ownsFrame(event)) throw new Error('Rejected sender');
  if (!screenLock) throw new Error('Screen lock unavailable');
  const frame = event.senderFrame;
  const owns = () => ownsFrame(event) && event.senderFrame === frame;
  return screenLock.apply(action, current, next, owns);
});

ipcMain.handle('app:version', (event) => {
  if (!isOwnFrame(event)) throw new Error('Rejected sender');
  return app.getVersion();
});

ipcMain.handle('session:resize', (event, id, cols, rows) => {
  if (!isOwnFrame(event)) throw new Error('Rejected sender');
  validateSessionId(id);
  if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 1 || rows < 1 || cols > 500 || rows > 500) {
    throw new Error('Invalid dimensions');
  }
  const entry = sessions.get(id);
  if (!entry || entry.webContentsId !== event.sender.id) return false;
  try {
    entry.pty.resize(cols, rows);
  } catch {
    /* exited */
  }
  return true;
});

// ---- built-in SSH: credential prompt + host-key confirmation ----
// One active credential prompt per window, pinned to the exact session id,
// sender frame, and reply token; answers never persist anywhere.
let sshPrompt = null;

function sshHostsDir() {
  return path.join(app.getPath('userData'), 'ssh-hosts.v1');
}

function askSsh(event, id, challenge, signal) {
  if (!isOwnFrame(event) || !sessions.has(id) || signal.aborted || sshPrompt) return Promise.resolve(null);
  return new Promise((resolve) => {
    const token = crypto.randomUUID();
    const finish = (answers) => {
      if (sshPrompt?.token !== token) return;
      sshPrompt = null;
      signal.removeEventListener('abort', abort);
      if (ownsFrame(event)) { try { event.sender.send('ssh:prompt-closed', id, token); } catch {} }
      resolve(answers);
    };
    const abort = () => finish(null);
    sshPrompt = { id, token, frame: event.senderFrame, count: challenge.prompts.length, finish };
    signal.addEventListener('abort', abort, { once: true });
    try { event.sender.send('ssh:prompt', id, { token, ...challenge }); } catch { abort(); }
  });
}

ipcMain.handle('ssh:reply', (event, id, token, answers) => {
  if (!isOwnFrame(event)) return false;
  const prompt = sshPrompt;
  if (!prompt || prompt.id !== id || prompt.token !== token || prompt.frame !== event.senderFrame) return false;
  if (answers !== null && (!Array.isArray(answers) || answers.length !== prompt.count
    || answers.some(x => typeof x !== 'string' || Buffer.byteLength(x, 'utf8') > 4096 || /[\x00\r\n]/.test(x)))) return false;
  prompt.finish(answers);
  return true;
});

// First-contact host-key confirmation: native modal scoped to the same
// live session/frame/epoch; a lock or replaced session never pins.
async function confirmSshHost(event, id, peer, fingerprint, signal) {
  const live = () => isOwnFrame(event) && sessions.get(id) !== undefined && !signal.aborted;
  if (!live()) return false;
  const win = BrowserWindow.fromWebContents(event.sender);
  const endpointText = `${peer.user ? `${peer.user}@` : ''}${peer.host.includes(':') ? `[${peer.host}]` : peer.host}:${peer.port}`;
  const res = await dialog.showMessageBox(win, {
    type: 'warning',
    buttons: ['Cancel', 'Trust and Connect'],
    defaultId: 0,
    cancelId: 0,
    title: 'SSH Host Key',
    message: `Verify the SSH host key for ${endpointText}`,
    detail: `Compare this fingerprint with your server administrator before trusting it.\n\n${fingerprint}`,
    noLink: true,
    signal,
  });
  return res.response === 1 && live();
}

// ---- SFTP transfer jobs (dock) ----
// SFTP jobs are exclusive per window. A borrowed Filer only pins the
// destination and busy slot; the job owns a separate, disposable channel.
const sftpTransfers = new Map(); // wcId -> live job state

function abortSftpTransfer(wcId, sessionId = null) {
  const st = sftpTransfers.get(wcId);
  if (!st || (sessionId !== null && st.id !== sessionId)) return false;
  st.abort.abort();
  st.client?.disconnect();
  return true;
}

ipcMain.handle('sftp:cancel-transfer', (event, token) => {
  if (!isOwnFrame(event)) return false;
  const st = sftpTransfers.get(event.sender.id);
  return Boolean(st && st.token === token && st.display.cancelable
    && abortSftpTransfer(event.sender.id));
});

ipcMain.on('file:drop', (event, surface, id, paths) => {
  void handleFileDrop(event, surface, id, paths);
});

function transferSend(event, payload) {
  if (!isOwnFrame(event)) return;
  try { event.sender.send('sftp:transfer-state', payload); } catch { /* gone */ }
}

async function runSftpTransfer(event, id, entry, direction, browser, run) {
  const wcId = event.sender.id;
  if (!isOwnFrame(event) || !entry || sessions.get(id) !== entry
    || entry.webContentsId !== wcId || entry.sshStarting) {
    throw new Error('Session is not ready');
  }
  if (sftpTransfers.has(wcId)) throw new Error('An SFTP transfer is already in progress');
  if (browser) {
    if (remoteStates.get(wcId) !== browser || browser.sessionId !== id) {
      throw new Error('Remote browser changed');
    }
    remoteAcquire(wcId);
  }
  const verb = direction === 'upload' ? 'Upload' : 'Download';
  const st = { id, token: crypto.randomUUID(), abort: new AbortController(),
    browser, client: null, cwd: browser?.cwd ?? null,
    display: { phase: 'waiting', text: `Preparing ${direction}...`, cancelable: true },
    mayLeavePartial: false };
  sftpTransfers.set(wcId, st);
  const startedAt = Date.now();
  const endpoint = sshEndpoint(entry.remote);
  const check = () => {
    if (!isOwnFrame(event) || sessions.get(id) !== entry
      || sftpTransfers.get(wcId) !== st || st.abort.signal.aborted) {
      throw new Error(`${verb} canceled`);
    }
    if (browser && remoteStates.get(wcId) !== browser) throw new Error('Remote browser changed');
  };
  const update = (patch) => {
    Object.assign(st.display, patch);
    transferSend(event, { token: st.token, sessionId: id, direction, startedAt,
      endpoint, cwd: st.cwd, ...st.display });
  };
  st.check = check;
  st.update = update;
  st.open = async () => {
    st.client = await openRemoteClient(entry, check);
    check();
    await st.client.init();
    check();
  };
  let lastTick = -Infinity;
  st.progress = (text, bytes, total) => {
    check();
    const now = performance.now();
    if (now - lastTick < 100) return;
    lastTick = now;
    update({ phase: 'running', text, cancelable: true, bytes, total });
  };
  let final;
  const canceled = () => {
    final = { phase: 'canceled', text: `${verb} canceled.`
      + (st.mayLeavePartial ? ' Partial files or folders may remain.' : '') };
    return { canceled: true };
  };
  try {
    update({});
    const result = await run(st);
    check();
    if (result.canceled) return canceled();
    final = { phase: 'done', ...result, total: result.bytes };
    return result;
  } catch (err) {
    if (st.abort.signal.aborted) return canceled();
    const reason = err?.code ? 'Could not access the local file'
      : String(err?.message || 'Transfer failed').slice(0, 180);
    final = { phase: 'failed', text: `${verb} failed: ${reason}`
      + (st.mayLeavePartial ? '. Partial files or folders may remain.' : '') };
    return { failed: true, reason };
  } finally {
    st.client?.disconnect();
    if (browser) remoteRelease(wcId, browser);
    if (sftpTransfers.get(wcId) === st) sftpTransfers.delete(wcId);
    if (final) update({ ...final, cancelable: false });
  }
}

async function confirmSftpUpload(event, st, message, names) {
  const res = await dialog.showMessageBox(BrowserWindow.fromWebContents(event.sender), {
    type: 'question', buttons: ['Cancel', 'Upload'], defaultId: 0, cancelId: 0,
    title: 'Upload files', message,
    detail: `${st.cwd}\n\n${names}\n\nExisting files will not be overwritten.`,
    signal: st.abort.signal, noLink: true,
  });
  st.check();
  return res.response === 1;
}

async function confirmZmodemUpload(event, st, message, names) {
  const res = await dialog.showMessageBox(BrowserWindow.fromWebContents(event.sender), {
    type: 'question', buttons: ['Cancel', 'Upload'], defaultId: 0, cancelId: 0,
    title: 'ZMODEM upload fallback', message,
    detail: `${names}\n\nSFTP is unavailable on this host. Harbor will start the fixed remote command "rz" on a separate channel of the existing SSH connection. Files normally land in the remote account's login directory; folders cannot be sent. Existing files are skipped by the receiver.`,
    signal: st.abort.signal, noLink: true,
  });
  st.check();
  return res.response === 1;
}

// Pane-drop fallback for built-in SSH when the SFTP subsystem cannot even
// open. This uses a dedicated `rz` exec channel on the same authenticated
// connection; it never writes commands or file bytes into the interactive
// terminal. Only reached before SFTP has resolved a destination or mutated
// anything, and only for file drops (folders remain SFTP-only).
async function runZmodemDropUpload(event, id, entry, paths) {
  return runSftpTransfer(event, id, entry, 'upload', null, async (st) => {
    st.update({ text: 'Preparing ZMODEM fallback...', cancelable: true });
    const prepared = await prepareZmodemFiles(paths, st.check);
    st.check();
    const names = prepared.files.slice(0, 8)
      .map((x) => JSON.stringify(x.name).slice(0, 140)).join(', ');
    st.update({ text: 'Confirm ZMODEM upload...', bytes: 0, total: prepared.totalBytes });
    if (!await confirmZmodemUpload(event, st,
      `Upload ${prepared.files.length} file(s) to ${sshEndpoint(entry.remote)} using ZMODEM?`,
      `${names}${prepared.files.length > 8 ? ', …' : ''}`)) return { canceled: true };

    st.update({ text: 'Starting remote rz...', bytes: 0, total: prepared.totalBytes });
    const channel = await entry.pty.openExec('rz'); // fixed command — no renderer input
    // Register the cleanup before the cancellation check: an abort racing
    // the open must still destroy the freshly accepted exec channel.
    st.client = { disconnect: () => { try { channel.destroy(); } catch { /* gone */ } } };
    st.check();
    st.mayLeavePartial = true;
    const starts = [];
    let acc = 0;
    for (const f of prepared.files) { starts.push(acc); acc += f.size; }
    const result = await uploadZmodemExec(channel, prepared.files, {
      policy: 'skip', signal: st.abort.signal,
      onProgress: (ev) => {
        if (typeof ev.sent !== 'number') return;
        const base = Number.isSafeInteger(ev.index) && starts[ev.index] !== undefined ? starts[ev.index] : 0;
        st.progress(`Uploading ${ev.file || 'files'} via ZMODEM...`, base + ev.sent, prepared.totalBytes);
      },
    });
    st.check();
    const count = result.count ?? prepared.files.length;
    const bytes = result.sent ?? prepared.totalBytes;
    const skipped = result.skipped ? `, ${result.skipped} skipped` : '';
    const resumed = result.resumed ? `, ${result.resumed} resumed` : '';
    return { text: `Uploaded ${count}/${prepared.files.length} file(s)${skipped}${resumed}, ${bytes} bytes via ZMODEM (SFTP unavailable).`,
      bytes };
  });
}

async function handleFileDrop(event, surface, id, paths) {
  const wcId = event.sender.id;
  const report = ({ text }) => transferSend(event, { phase: 'notice', text });
  try {
    if (!isOwnFrame(event)) return;
    validateSessionId(id);
    const entry = sessions.get(id);
    if (!entry || entry.webContentsId !== wcId || entry.sshStarting) {
      report({ text: 'Session is not ready.' });
      return;
    }
    if (!entry.remote || (entry.kind !== 'ssh' && entry.kind !== 'sftp')) {
      report({ text: 'Drop upload needs an SSH or SFTP session.' });
      return;
    }
    if (surface !== 'pane' && surface !== 'filer') {
      report({ text: 'Unknown drop target.' });
      return;
    }
    if (!Array.isArray(paths) || paths.length === 0 || paths.length > tf.DROP_MAX_FILES) {
      report({ text: `Drop needs 1-${tf.DROP_MAX_FILES} files or folders.` });
      return;
    }
    // A pending rz offer on THIS exact session claims a pane drop as the
    // ZMODEM send consent — the SFTP slot is never touched. A filer-surface
    // drop or a mismatched offer still routes to SFTP.
    const zs = modemStates.get(wcId);
    if (surface === 'pane' && zs?.automatic && zs.entry === entry && entry.modem === zs) {
      if (zs.direction === 'send' && zs.phase === 'offer' && !zs.busy) {
        // A waiting `rz` takes files only — folders go to the Filer.
        // Rejecting must NOT consume or cancel the live offer.
        zs.busy = true;
        try {
          for (const p of paths) {
            const lst = await fsp.lstat(p).catch(() => null);
            if (!lst || !lst.isFile()) {
              report({ text: 'ZMODEM sends files only. Drop folders in the Remote Filer.' });
              return;
            }
            if (!isOwnFrame(event) || !offerOpen(zs)) throw new Error('offer expired');
          }
          await sendAutoZ(zs, paths, () => {
            if (!isOwnFrame(event) || !offerOpen(zs)) throw new Error('offer expired');
          });
        } catch (err) {
          cancelModem(wcId, zs, zReason(err));
        } finally {
          zs.busy = false;
        }
      } else {
        report({ text: 'ZMODEM transfer is not accepting a drop.' });
      }
      return;
    }
    const br = remoteStates.get(wcId);
    const browser = br?.sessionId === id ? br : null;
    if ((surface === 'filer' && !browser) || (browser && !browser.client)) {
      throw new Error('Remote filer is not connected');
    }
    let sftpReady = false;
    const sftpResult = await runSftpTransfer(event, id, entry, 'upload', browser, async (st) => {
      if (!browser) {
        await st.open();
        st.cwd = await st.client.realpath('.');
        st.check();
        sftpReady = true;
      }
      const plan = await planSftpDrop(paths, st.check);
      st.check();
      const names = plan.items.slice(0, 8)
        .map((x) => JSON.stringify(x.parts.join('/')).slice(0, 140)).join(', ');
      st.update({ text: 'Confirm upload destination...', bytes: 0, total: plan.total });
      if (!await confirmSftpUpload(event, st,
        `Upload ${plan.fileCount} file(s) and ${plan.dirCount} folder(s) to ${sshEndpoint(entry.remote)}?`,
        `${names}${plan.items.length > 8 ? ', …' : ''}`)) return { canceled: true };
      if (browser) await st.open();
      st.update({ phase: 'running', text: 'Preparing remote files...', bytes: 0 });
      st.mayLeavePartial = true;
      const result = await uploadSftpDrop(st.client, st.cwd, plan, {
        check: st.check,
        onProgress: (bytes, total, filesDone, item) =>
          st.progress(item.kind === 'dir' ? 'Preparing remote folders...'
            : `Uploading ${item.parts.at(-1)} (${Math.min(filesDone + 1, plan.fileCount)}/${plan.fileCount})...`,
          bytes, total),
      });
      return { text: `Uploaded ${result.files}/${plan.fileCount} file(s)`
        + (result.folders ? ` in ${result.folders} folder(s)` : '')
        + `, ${result.bytes} bytes to ${st.cwd}.`,
        bytes: result.bytes, refreshFiler: Boolean(browser) };
    });
    // Only a pre-destination SFTP failure may fall back. Once the subsystem
    // has resolved a cwd — and especially once planning/confirmation or any
    // remote mutation has started — the error stays an SFTP failure rather
    // than silently changing transport or destination.
    if (sftpResult?.failed && surface === 'pane' && !browser && !sftpReady
        && entry.builtinSsh && sessions.get(id) === entry && isOwnFrame(event)) {
      report({ text: `SFTP unavailable (${sftpResult.reason}); trying ZMODEM rz on a separate channel…` });
      await runZmodemDropUpload(event, id, entry, paths);
    }
  } catch (err) {
    report({ text: `Upload rejected: ${String(err?.message || 'Transfer failed').slice(0, 180)}` });
  }
}

ipcMain.handle('serial:list', async (event) => {
  if (!isOwnFrame(event)) throw new Error('Rejected sender');
  const ports = await SerialPort.list();
  return ports
    .map((p) => p.path)
    .filter((p) => {
      try { validateSerialPath(p); return true; } catch { return false; }
    })
    .map((p) => ({ path: p }));
});

// ---- local read-only filer (native chooser; no renderer-supplied paths) ----

// Serialize all filer work for one window: the next step always observes the
// state produced by the previous, and a destroyed window only sees a settled
// no-op result.
function filerRun(wcId, fn) {
  const state = filerStates.get(wcId) || { root: null, rootName: '', rel: '', chain: Promise.resolve() };
  filerStates.set(wcId, state);
  const run = state.chain.then(() => fn(state));
  state.chain = run.catch(() => {});
  return run;
}

function filerListing(state) {
  const crumbs = state.rel === '' ? [] : state.rel.split(/[\\/]/);
  return filer.listDir(state.root, state.rel).then(({ entries, truncated }) => ({
    rootName: state.rootName,
    crumbs,
    atRoot: state.rel === '',
    entries,
    truncated,
  }));
}

ipcMain.handle('filer:choose', async (event) => {
  if (!isOwnFrame(event)) throw new Error('Rejected sender');
  const res = await dialog.showOpenDialog(mainWindow, { properties: ['openDirectory'] });
  if (res.canceled || !res.filePaths || res.filePaths.length === 0) {
    return { canceled: true };
  }
  const chosen = res.filePaths[0];
  if (!isOwnFrame(event)) throw new Error('Rejected sender'); // re-check after await
  return filerRun(event.sender.id, async (state) => {
    // Candidate state: commit only after a successful listing while this is
    // still the live sender for the same window state.
    const candidate = {
      root: await filer.canonicalRoot(chosen), // throws if not a folder
      rootName: path.basename(chosen) || chosen,
      rel: '',
    };
    const listing = await filerListing(candidate);
    if (!isOwnFrame(event)) throw new Error('Rejected sender');
    Object.assign(state, candidate);
    return { canceled: false, ...listing };
  });
});

// OneKey credential vault: one atomic userData file mixing sanitized
// metadata with safeStorage-encrypted credential rows. Lazily created;
// every grant re-checks frame ownership across each async boundary.
let oneKeyStore = null;
function getOneKeyStore() {
  if (!oneKeyStore) {
    oneKeyStore = createOneKeyStore(
      path.join(app.getPath('userData'), 'onekeys.v1.json'), {
        async encrypt(text) {
          const available = ['darwin', 'win32'].includes(process.platform)
            && await safeStorage.isAsyncEncryptionAvailable();
          if (!available) {
            throw new Error('OS credential storage is unavailable');
          }
          const cipher = await safeStorage.encryptStringAsync(text);
          return cipher;
        },
        async decrypt(buffer) {
          const { result } = await safeStorage.decryptStringAsync(buffer);
          return result;
        },
      });
  }
  return oneKeyStore;
}

ipcMain.handle('onekey:read', async (event) => {
  if (!isOwnFrame(event)) throw new Error('Rejected sender');
  const snapshot = await getOneKeyStore().snapshot();
  if (!isOwnFrame(event)) throw new Error('Rejected sender');
  return snapshot;
});

ipcMain.handle('onekey:save', async (event, revision, store, edits) => {
  if (!isOwnFrame(event)) throw new Error('Rejected sender');
  return getOneKeyStore().save(revision, store, edits, () => isOwnFrame(event));
});

ipcMain.handle('onekey:reveal', async (event, revision, id) => {
  if (!isOwnFrame(event)) throw new Error('Rejected sender');
  return getOneKeyStore().reveal(revision, id, () => isOwnFrame(event));
});

// OneKey SSH identity picker: native open-file dialog, returns a validated
// path only — key bytes are read by the transport later as before.
ipcMain.handle('onekey:choose-identity', async (event) => {
  if (!isOwnFrame(event)) throw new Error('Rejected sender');
  const res = await dialog.showOpenDialog(mainWindow, {
    properties: ['openFile'],
    title: 'Choose SSH identity file',
  });
  if (res.canceled || !res.filePaths || res.filePaths.length === 0) {
    return { canceled: true };
  }
  if (!isOwnFrame(event)) throw new Error('Rejected sender'); // re-check after await
  const chosen = res.filePaths[0];
  const real = await fs.promises.realpath(chosen);
  const st = await fs.promises.stat(real);
  if (!isOwnFrame(event)) throw new Error('Rejected sender');
  if (!st.isFile()) throw new Error('Chosen path is not a regular file');
  validateIdentityFile(real); // throws a visible, descriptive error
  return { canceled: false, path: real };
});

ipcMain.handle('filer:navigate', async (event, action, name) => {
  if (!isOwnFrame(event)) throw new Error('Rejected sender');
  if (action === 'enter') filer.validateChildName(name); // sync throw before enqueue
  else if (action !== 'up' && action !== 'refresh') {
    throw new Error(`Unknown filer action: ${JSON.stringify(action)}`);
  }
  return filerRun(event.sender.id, async (state) => {
    if (!state.root) throw new Error('No folder selected');
    // Compute the next relative path locally; listDir's own resolveInside
    // validates it (directory, confinement, no symlink). Commit rel only
    // after the listing succeeds so a failed navigation leaves the visible
    // folder and Up exactly where they were.
    const candidate = { ...state };
    if (action === 'enter') {
      candidate.rel = state.rel === '' ? name : path.join(state.rel, name);
    } else if (action === 'up') {
      candidate.rel = filer.parentRel(state.rel);
    } // refresh: rel unchanged
    const listing = await filerListing(candidate);
    if (!isOwnFrame(event)) throw new Error('Rejected sender');
    state.rel = candidate.rel;
    return listing;
  });
});

// Current-directory-only local mutations: mkdir / empty file / exclusive
// copy / move-to-Trash. No rename/move (no safe cross-platform no-replace).
ipcMain.handle('filer:mutate', async (event, action, name, newName) => {
  if (!isOwnFrame(event)) throw new Error('Rejected sender');
  const MUT = ['mkdir', 'create', 'copy', 'trash'];
  if (!MUT.includes(action)) {
    throw new Error(`Unknown filer action: ${JSON.stringify(action)}`);
  }
  filer.validateChildName(name); // sync throw before enqueue
  if (action === 'copy') {
    filer.validateChildName(newName);
    if (newName === name) throw new Error('Names must differ');
  }
  const wcId = event.sender.id;
  const assertFilerCurrent = (state) => {
    if (!isOwnFrame(event)) throw new Error('Rejected sender');
    if (filerStates.get(wcId) !== state) throw new Error('Filer state replaced');
  };
  return filerRun(wcId, async (state) => {
    if (!state.root) throw new Error('No folder selected');
    assertFilerCurrent(state);
    if (action === 'trash') {
      // Verified snapshot BEFORE the native confirmation; re-verified right
      // before trashItem so nothing that changed since can be deleted. The
      // verify step is a best-effort recheck — the OS trash call itself is
      // not atomic and cannot be made so.
      const snap = await filer.trashSnapshot(state.root, state.rel, name);
      assertFilerCurrent(state);
      const res = await dialog.showMessageBox(mainWindow, {
        type: 'warning',
        buttons: ['Cancel', 'Move to Trash'],
        defaultId: 0, cancelId: 0,
        message: `Move "${name}" to the Trash?`,
        detail: `${state.rootName}${state.rel ? ` › ${state.rel}` : ''} — the item goes to the system Trash; non-empty folders are refused.`,
      });
      if (res.response !== 1) return { canceled: true };
      const abs = await filer.trashVerify(state.root, state.rel, name, snap);
      assertFilerCurrent(state);
      await shell.trashItem(abs);
      assertFilerCurrent(state);
      return { canceled: false, action, name };
    }
    const result = await filer.mutate(state.root, state.rel, action, name, newName);
    assertFilerCurrent(state);
    return { canceled: false, ...result };
  });
});

// ---- remote SFTP browser (read/navigate + bounded transfers) ----

// One remote operation at a time: reject concurrency rather than queueing
// an unbounded number of transfers. disconnectRemote bypasses `busy`.
// Sender must still own this frame AND this exact browser state after any
// await (native dialog, wire request, or local file read).
function assertRemoteCurrent(event, state) {
  if (!isOwnFrame(event)) throw new Error('Rejected sender');
  if (remoteStates.get(event.sender.id) !== state) throw new Error('Browser replaced');
}

function remoteAcquire(wcId) {
  const state = remoteStates.get(wcId);
  if (!state || !state.client) throw new Error('No remote connection');
  if (state.busy) throw new Error('Remote browser busy');
  state.busy = true;
  return state;
}
function remoteRelease(wcId, state) {
  if (remoteStates.get(wcId) === state) state.busy = false;
}

// A browser pinned by a live operation or transfer may not be replaced by a
// selection change — connect defers instead of tearing it down.
function remoteRun(wcId, fn) {
  const state = remoteAcquire(wcId);
  return Promise.resolve()
    .then(() => fn(state))
    .finally(() => remoteRelease(wcId, state));
}

function disconnectRemote(wcId) {
  const state = remoteStates.get(wcId);
  if (!state) return;
  remoteStates.delete(wcId);
  if (sftpTransfers.get(wcId)?.browser === state) abortSftpTransfer(wcId);
  try { state.client?.disconnect(); } catch { /* gone */ }
}

function disconnectRemoteForSession(sessionId) {
  for (const [wcId, st] of [...remoteStates]) {
    if (st.sessionId === sessionId) disconnectRemote(wcId);
  }
}

// Neutralize a remote filename for use as a local save-dialog default:
// colons (drive-letter confusion) and Windows device names are replaced.
// Only the suggestion is affected — the remote path is never altered.
const WIN_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
function safeSaveName(name) {
  if (/^[A-Za-z]:/.test(name) || name.includes(':') || WIN_RESERVED.test(name)) {
    return 'download';
  }
  return name;
}

function remoteCrumbs(cwd) {
  if (cwd === '/') return [];
  return cwd.split('/').filter(Boolean);
}

// Resolve a requested absolute remote directory exactly: the path itself
// may not be a symlink, and its canonical realpath must equal the request —
// any difference means a component resolved through a symlink and the
// listing would claim a directory the user never asked for.
async function remoteResolveExactDir(event, state, requested) {
  const attrs = await state.client.lstat(requested);
  assertRemoteCurrent(event, state);
  if (attrs.kind === 'link') throw new Error('Refusing remote symlink');
  if (attrs.kind !== 'dir') throw new Error('Not a remote directory');
  const canonical = await state.client.realpath(requested);
  assertRemoteCurrent(event, state);
  if (canonical !== requested) {
    throw new Error(`Remote path resolves to ${canonical} — refusing to browse it`);
  }
  return canonical;
}

function remoteListing(state) {
  return { cwd: state.cwd, crumbs: remoteCrumbs(state.cwd), atRoot: state.cwd === '/' };
}

// Open an SFTP client for a session: builtin SSH reuses the live
// authenticated connection's subsystem channel; everything else spawns
// the system `ssh -s sftp` helper as before. Caller owns init()+disconnect.
async function openRemoteClient(entry, current) {
  if (entry.builtinSsh) {
    const ch = await entry.pty.openSftp();
    try { current(); }
    catch (err) { ch.destroy(); throw err; }
    return sftp.createSftpClient(entry.remote, { proc: asChildChannel(ch) });
  }
  current();
  return sftp.createSftpClient(entry.remote);
}

ipcMain.handle('sftp:connect', async (event, sessionId, pathHint) => {
  if (!isOwnFrame(event)) throw new Error('Rejected sender');
  validateSessionId(sessionId);
  // A terminal-reported cwd is only a path hint for this same pinned
  // session — validate it exactly like explicit navigation; a malformed
  // hint is ignored, never trusted.
  if (pathHint !== undefined && pathHint !== null) {
    try { pathHint = sftp.validateRemotePath(pathHint); } catch { pathHint = null; }
  }
  const entry = sessions.get(sessionId);
  if (!entry || entry.webContentsId !== event.sender.id || entry.sshStarting) {
    throw new Error('Not a live session of this window');
  }
  if (!entry.remote) throw new Error('Remote browsing requires an SSH or SFTP session');
  const remote = { ...entry.remote }; // normalized at session:create only
  const wcId = event.sender.id;
  // At most one browser per window. A selection change waits for a pinned
  // transfer/mutation instead of replacing its browser while it is busy.
  const prev = remoteStates.get(wcId);
  if (prev?.busy) return { deferred: true };
  disconnectRemote(wcId);
  // busy until the handshake + initial realpath settle, so no operation can
  // run against a half-open browser. The slot is reserved before any
  // async channel open so no second connect can interleave.
  const state = { client: null, remote, cwd: null, sessionId, busy: true };
  remoteStates.set(wcId, state);
  const run = (async () => {
    state.client = await openRemoteClient(entry, () => assertRemoteCurrent(event, state));
    assertRemoteCurrent(event, state);
    await state.client.init();
    assertRemoteCurrent(event, state);
    let cwd = null;
    let listing;
    let hintFailed = false;
    if (pathHint) {
      try {
        cwd = await remoteResolveExactDir(event, state, pathHint);
        assertRemoteCurrent(event, state);
        listing = await state.client.listDir(cwd);
      } catch {
        assertRemoteCurrent(event, state);
        cwd = null;
        hintFailed = true;
      }
    }
    if (cwd === null) {
      cwd = await state.client.realpath('.');
      assertRemoteCurrent(event, state);
      listing = await state.client.listDir(cwd);
    }
    assertRemoteCurrent(event, state);
    state.cwd = cwd;
    state.busy = false;
    return { ...remoteListing(state), ...listing, hintFailed };
  })();
  try {
    return await run;
  } catch (err) {
    // Only tear down if this attempt is still the live browser — a newer
    // connect that replaced us must survive our failure.
    if (remoteStates.get(wcId) === state) disconnectRemote(wcId);
    const tail = state.client?.stderrText;
    if (tail) throw new Error(`${err.message} — ${tail.trim()}`);
    throw err;
  }
});

ipcMain.handle('sftp:disconnect', (event) => {
  if (!isOwnFrame(event)) throw new Error('Rejected sender');
  disconnectRemote(event.sender.id);
  return true;
});

ipcMain.handle('sftp:nav', async (event, action, name, sessionId) => {
  if (!isOwnFrame(event)) throw new Error('Rejected sender');
  if (action === 'enter') sftp.validateRemoteName(name); // sync, pre-enqueue
  else if (action === 'path') name = sftp.validateRemotePath(name); // sync, pre-enqueue
  else if (action !== 'up' && action !== 'refresh') {
    throw new Error(`Unknown sftp nav action: ${JSON.stringify(action)}`);
  }
  validateSessionId(sessionId);
  return remoteRun(event.sender.id, async (state) => {
    if (state.sessionId !== sessionId) throw new Error('Remote browser changed');
    const candidate = { ...state };
    if (action === 'enter') {
      candidate.cwd = candidate.cwd === '/' ? `/${name}` : `${candidate.cwd}/${name}`;
      const attrs = await state.client.lstat(candidate.cwd);
      assertRemoteCurrent(event, state);
      if (attrs.kind === 'link') throw new Error('Refusing remote symlink');
      if (attrs.kind !== 'dir') throw new Error('Not a remote directory');
    } else if (action === 'path') {
      candidate.cwd = await remoteResolveExactDir(event, state, name);
    } else if (action === 'up') {
      const parent = candidate.cwd === '/' ? '/' : (require('node:path').posix.dirname(candidate.cwd) || '/');
      candidate.cwd = parent;
    }
    assertRemoteCurrent(event, state);
    const { entries, truncated } = await state.client.listDir(candidate.cwd);
    assertRemoteCurrent(event, state);
    state.cwd = candidate.cwd;
    return { ...remoteListing(state), entries, truncated };
  });
});

ipcMain.handle('sftp:upload', async (event, sessionId) => {
  if (!isOwnFrame(event)) throw new Error('Rejected sender');
  const browser = remoteStates.get(event.sender.id);
  if (!browser?.client) throw new Error('No remote connection');
  validateSessionId(sessionId);
  if (browser.sessionId !== sessionId) throw new Error('Remote browser changed');
  const id = browser.sessionId;
  const entry = sessions.get(id);
  return runSftpTransfer(event, id, entry, 'upload', browser, async (st) => {
    st.update({ text: 'Choose a local file...', cancelable: false });
    const res = await dialog.showOpenDialog(mainWindow, {
      title: 'Upload file via SFTP', properties: ['openFile'],
    });
    st.check();
    if (res.canceled || !res.filePaths?.length) return { canceled: true };
    const source = await tf.snapshotFile(res.filePaths[0], sftp.MAX_FILE);
    st.check();
    const name = sftp.validateRemoteName(source.leaf);
    st.update({ text: 'Confirm upload destination...', bytes: 0, total: source.size, cancelable: true });
    if (!await confirmSftpUpload(event, st, `Upload one file to ${sshEndpoint(entry.remote)}?`,
      JSON.stringify(name))) return { canceled: true };
    st.update({ phase: 'running', text: `Uploading ${name}...`,
      bytes: 0, total: source.size, cancelable: true });
    await st.open();
    st.mayLeavePartial = true;
    const { bytes } = await uploadSftpDrop(st.client, st.cwd, {
      items: [{ parts: [name], kind: 'file', source, pins: [] }], total: source.size,
    }, { check: st.check, onProgress: (n, total) => st.progress(`Uploading ${name}...`, n, total) });
    return { name, bytes, text: `Uploaded ${name} (${bytes} bytes).` };
  });
});

ipcMain.handle('sftp:download', async (event, name, sessionId) => {
  if (!isOwnFrame(event)) throw new Error('Rejected sender');
  sftp.validateRemoteName(name);
  const browser = remoteStates.get(event.sender.id);
  if (!browser?.client) throw new Error('No remote connection');
  validateSessionId(sessionId);
  if (browser.sessionId !== sessionId) throw new Error('Remote browser changed');
  const id = browser.sessionId;
  return runSftpTransfer(event, id, sessions.get(id), 'download', browser, async (st) => {
    await st.open();
    const remotePath = path.posix.join(st.cwd, name);
    const inspectFile = async () => {
      const attrs = await st.client.lstat(remotePath);
      st.check();
      if (attrs.kind === 'link') throw new Error('Refusing remote symlink');
      if (attrs.kind !== 'file') throw new Error('Not a remote file');
      if (typeof attrs.size === 'number' && attrs.size > sftp.MAX_FILE) {
        throw new Error(`Remote file exceeds ${sftp.MAX_FILE} bytes limit`);
      }
      return attrs;
    };
    const attrs = await inspectFile();
    st.update({ text: `Choose where to save ${name}...`, cancelable: false });
    const res = await dialog.showSaveDialog(mainWindow, {
      title: 'Save SFTP download', defaultPath: safeSaveName(name),
    });
    st.check();
    if (res.canceled || !res.filePath) return { canceled: true };
    const localPath = tf.validateLocalPath(res.filePath);
    // The remote path could have changed while the save picker was open.
    const parent = await st.client.realpath(st.cwd);
    st.check();
    if (parent !== st.cwd) throw new Error('Remote directory changed');
    if ((await inspectFile()).size !== attrs.size) throw new Error('Remote file size changed');
    st.update({ phase: 'running', text: `Downloading ${name}...`,
      bytes: 0, total: attrs.size, cancelable: true });
    const { data, bytes } = await st.client.download(remotePath, attrs.size, {
      check: st.check, onProgress: (n, total) => st.progress(`Downloading ${name}...`, n, total),
    });
    st.check();
    // Once the exclusive local save starts, it is not UI-cancelable.
    st.update({ text: `Saving ${name}...`, bytes, total: bytes, cancelable: false });
    const fh = await fsp.open(localPath, 'wx', 0o600);
    st.mayLeavePartial = true;
    try {
      st.check();
      await fh.writeFile(data);
    } finally { await fh.close(); }
    return { name, bytes, text: `Downloaded ${name} (${bytes} bytes).` };
  });
});

// Current-directory-only remote mutations. Destructive remove/rmdir get an
// explicit native warning naming host + cwd + name, then the entry is
// re-validated before anything is sent on the wire.
ipcMain.handle('sftp:mutate', async (event, action, name, newName, sessionId) => {
  if (!isOwnFrame(event)) throw new Error('Rejected sender');
  const MUT = ['mkdir', 'touch', 'rename', 'remove', 'rmdir'];
  if (!MUT.includes(action)) {
    throw new Error(`Unknown sftp action: ${JSON.stringify(action)}`);
  }
  sftp.validateRemoteName(name); // sync throw before enqueue
  if (action === 'rename') {
    sftp.validateRemoteName(newName);
    if (newName === name) throw new Error('Names must differ');
  }
  validateSessionId(sessionId);
  return remoteRun(event.sender.id, async (state) => {
    if (state.sessionId !== sessionId) throw new Error('Remote browser changed');
    const p = (n) => (state.cwd === '/' ? `/${n}` : `${state.cwd}/${n}`);
    const src = p(name);

    if (action === 'mkdir' || action === 'touch') {
      // Best-effort existence precheck: only NO_SUCH_FILE may pass —
      // permission errors and everything else refuse, never clobber.
      try {
        await state.client.lstat(src);
        throw new Error(`"${name}" already exists remotely`);
      } catch (err) {
        if (err.sftpCode !== sftp.SSH_FX.NO_SUCH_FILE) throw err;
      }
      assertRemoteCurrent(event, state);
      if (action === 'mkdir') await state.client.mkdir(src);
      else await state.client.touch(src);
      assertRemoteCurrent(event, state);
      return { canceled: false, action, name };
    }

    if (action === 'rename') {
      const attrs = await state.client.lstat(src);
      if (attrs.kind === 'link') throw new Error('Refusing remote symlink');
      const dst = p(newName);
      try {
        await state.client.lstat(dst);
        throw new Error(`"${newName}" already exists remotely`);
      } catch (err) {
        if (err.sftpCode !== sftp.SSH_FX.NO_SUCH_FILE) throw err;
      }
      assertRemoteCurrent(event, state);
      await state.client.rename(src, dst);
      assertRemoteCurrent(event, state);
      return { canceled: false, action, name, newName };
    }

    // remove / rmdir: verify kind via LSTAT, warn natively, re-verify.
    const attrs = await state.client.lstat(src);
    if (attrs.kind === 'link') throw new Error('Refusing remote symlink');
    const want = action === 'remove' ? 'file' : 'dir';
    if (attrs.kind !== want) {
      throw new Error(action === 'remove'
        ? `"${name}" is not a remote file` : `"${name}" is not a remote folder`);
    }
    const who = `${state.remote.user ? `${state.remote.user}@` : ''}${state.remote.host}:${state.remote.port}`;
    assertRemoteCurrent(event, state);
    const res = await dialog.showMessageBox(mainWindow, {
      type: 'warning',
      buttons: ['Cancel', action === 'remove' ? 'Remove file' : 'Remove empty folder'],
      defaultId: 0, cancelId: 0,
      message: action === 'remove'
        ? `Remove remote file "${name}"?` : `Remove remote folder "${name}" (must be empty)?`,
      detail: `${who} — ${src}
This permanently deletes the remote item and cannot be undone.`,
    });
    if (res.response !== 1) return { canceled: true };
    assertRemoteCurrent(event, state);
    // Re-verify after the modal: the entry may have changed meanwhile.
    const again = await state.client.lstat(src);
    if (again.kind === 'link') throw new Error('Refusing remote symlink');
    if (again.kind !== want) throw new Error(`"${name}" changed — refusing to delete`);
    if (action === 'remove') await state.client.removeFile(src);
    else await state.client.rmdir(src);
    assertRemoteCurrent(event, state);
    return { canceled: false, action, name };
  });
});

// ---- manual session output logging ----
// One log per session, file created exclusively at a native-picked path,
// output-only (child stdout, captured after enable — never typed input).

function notifyLog(id, entry, payload) {
  // Same owner re-check as session events.
  if (sessions.get(id) !== entry) return;
  const win = mainWindow;
  if (!win || win.isDestroyed() || win.webContents.id !== entry.webContentsId) return;
  try { win.webContents.send('session:logstate', id, payload); } catch { /* gone */ }
}

function stopLog(id, entry, reason) {
  if (!entry || !entry.log) return;
  const log = entry.log;
  entry.log = null;
  log.close(); // graceful: drains accepted bytes, then closes the fd
  pendingLogCloses.add(log.settled);
  log.settled.finally(() => pendingLogCloses.delete(log.settled));
  if (reason) notifyLog(id, entry, { state: 'stopped', reason });
}

ipcMain.handle('session:log', async (event, id, action) => {
  if (!isOwnFrame(event)) throw new Error('Rejected sender');
  validateSessionId(id);
  if (action !== 'start' && action !== 'stop') {
    throw new Error(`Unknown log action: ${JSON.stringify(action)}`);
  }
  const entry = sessions.get(id);
  if (!entry || entry.webContentsId !== event.sender.id) {
    throw new Error('Not a live session of this window');
  }
  if (action === 'stop') {
    const was = !!entry.log;
    stopLog(id, entry);
    return { stopped: was };
  }
  if (entry.log || entry.logStarting) {
    throw new Error('This session is already being logged');
  }
  entry.logStarting = true; // one start across the two native dialogs
  try {
    return await startLog(event, id, entry);
  } finally {
    entry.logStarting = false;
  }
});

async function startLog(event, id, entry) {
  const win = BrowserWindow.fromWebContents(event.sender);
  const confirm = await dialog.showMessageBox(win, {
    type: 'warning',
    buttons: ['Cancel', 'Start logging'],
    defaultId: 0, cancelId: 0,
    title: 'Session output log',
    message: 'Record this session\'s output to a file?',
    detail: 'Only output received *after* logging starts is written. Echoed input, passwords and authentication prompts may appear in the log — store it somewhere private. The file is created exclusively (an existing file is never overwritten) and capped at 16 MiB.',
  });
  if (confirm.response !== 1) return { canceled: true };
  if (!isOwnFrame(event) || sessions.get(id) !== entry) {
    throw new Error('Session changed while confirming');
  }
  const pick = await dialog.showSaveDialog(win, {
    title: 'Save session output log',
    defaultPath: `harbor-${id}-log.txt`,
    showsTagField: false,
  });
  if (pick.canceled || !pick.filePath) return { canceled: true };
  if (!isOwnFrame(event) || sessions.get(id) !== entry) {
    throw new Error('Session changed while choosing the log file');
  }
  const log = createSessionLog(pick.filePath, {
    onError: (err) => { if (entry.log === log) stopLog(id, entry, `write failed: ${err.message}`); },
  });
  entry.log = log;
  notifyLog(id, entry, { state: 'started' });
  return { canceled: false, started: true };
}

// Auto-logging: enable (native warning + directory picker), disable, status.
// No paths or content ever arrive from the renderer — the directory is
// picked and canonicalized here and only a leaf name is generated.
ipcMain.handle('session:auto-log', async (event, action) => {
  if (!isOwnFrame(event)) throw new Error('Rejected sender');
  const isOwner = autoLog !== null && autoLog.owner === event.senderFrame;
  if (action === 'status') {
    return { enabled: isOwner, directory: isOwner ? autoLog.directory : null };
  }
  if (action === 'disable') {
    const was = isOwner;
    dropAutoLog(); // also invalidates any pending enable for this window
    return { disabled: was };
  }
  if (action !== 'enable') {
    throw new Error(`Unknown auto-log action: ${JSON.stringify(action)}`);
  }
  if (autoLogBusy) throw new Error('Auto-logging setup already in progress');
  autoLogBusy = true;
  const token = ++autoLogToken; // this attempt's identity
  try {
    const win = BrowserWindow.fromWebContents(event.sender);
    const confirm = await dialog.showMessageBox(win, {
      type: 'warning',
      buttons: ['Cancel', 'Choose folder'],
      defaultId: 0, cancelId: 0,
      title: 'Automatic session logging',
      message: 'Log output of every session created from now on?',
      detail: 'New sessions will each record output (never typed input) to their own file in one folder you choose. Echoed input, passwords and authentication prompts may appear in logs — pick a private folder. Existing sessions and the reserved bottom shell are unaffected. Files are created exclusively and capped at 16 MiB.',
    });
    if (confirm.response !== 1) return { canceled: true };
    if (!isOwnFrame(event) || autoLogToken !== token) throw new Error('Auto-logging was changed while confirming');
    const pick = await dialog.showOpenDialog(win, {
      title: 'Choose auto-log folder',
      properties: ['openDirectory', 'createDirectory'],
    });
    if (pick.canceled || !pick.filePaths || pick.filePaths.length === 0) return { canceled: true };
    const dir = await fsp.realpath(pick.filePaths[0]); // canonical grant
    const st = await fsp.stat(dir);
    if (!st.isDirectory()) throw new Error('Chosen path is not a directory');
    // A disable/renderer-teardown during the awaits must not be undone.
    if (!isOwnFrame(event) || autoLogToken !== token) throw new Error('Auto-logging was changed while choosing the folder');
    autoLog = {
      owner: event.senderFrame, webContentsId: event.sender.id, directory: dir, dev: st.dev, ino: st.ino,
    };
    return { canceled: false, enabled: true, directory: dir };
  } finally {
    autoLogBusy = false;
  }
});

// ---- legacy SCP single-file transfer, pinned to a live SSH/SFTP tab ----
// The renderer sends action + session id + a strictly validated remote
// path only; all local paths come from native pickers and all transfer
// bytes flow through scp-client's structured wire protocol.
ipcMain.handle('scp:transfer', async (event, sessionId, action, remotePath) => {
  if (!isOwnFrame(event)) throw new Error('Rejected sender');
  validateSessionId(sessionId);
  if (action !== 'download' && action !== 'upload') {
    throw new Error(`Unknown scp action: ${JSON.stringify(action)}`);
  }
  const leaf = scp.validateScpPath(remotePath); // throws — ASCII components only
  const entry = sessions.get(sessionId);
  if (!entry || entry.webContentsId !== event.sender.id) {
    throw new Error('Not a live session of this window');
  }
  if (!entry.remote) throw new Error('SCP requires an SSH or SFTP session');
  const remote = entry.remote; // normalized at session:create — never renderer input
  const wcId = event.sender.id;
  if (scpStates.has(wcId)) throw new Error('An SCP transfer is already in progress');
  const ac = new AbortController();
  const state = { sessionId, kill: () => ac.abort() };
  scpStates.set(wcId, state);
  const stillMine = () => isOwnFrame(event)
    && scpStates.get(wcId) === state
    && sessions.get(sessionId) === entry;
  // Built-in SSH reuses the live connection's exec channel for the remote
  // `scp -f|-t` peer; OpenSSH sessions keep spawning the system client.
  const scpDeps = async (direction) => {
    if (!entry.builtinSsh) return { signal: ac.signal };
    const channel = await entry.pty.openExec(`scp -${direction} -- ${remotePath}`);
    if (!stillMine()) { channel.destroy(); throw new Error('Session changed during transfer'); }
    return { signal: ac.signal, proc: asChildChannel(channel) };
  };
  try {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (action === 'download') {
      const pick = await dialog.showSaveDialog(win, {
        title: 'Download via SCP', defaultPath: safeSaveName(leaf), showsTagField: false,
      });
      if (pick.canceled || !pick.filePath) return { canceled: true };
      if (!stillMine()) throw new Error('Session changed while choosing the file');
      const data = await scp.scpDownload(remote, remotePath, await scpDeps('f'));
      if (!stillMine()) throw new Error('Session changed during transfer');
      // Fetch + validate everything before the exclusive local create —
      // a failed transfer never touches the filesystem.
      const fh = await fsp.open(pick.filePath, 'wx');
      try {
        await fh.writeFile(data);
      } catch (err) {
        throw new Error(`Local write failed; partial file may remain: ${err.message}`, { cause: err });
      } finally {
        await fh.close();
      }
      return { canceled: false, action, bytes: data.length };
    }
    // upload: picker -> bounded read -> explicit overwrite warning -> send
    const pick = await dialog.showOpenDialog(win, {
      title: 'Upload via SCP', properties: ['openFile'],
    });
    if (pick.canceled || !pick.filePaths || pick.filePaths.length === 0) return { canceled: true };
    if (!stillMine()) throw new Error('Session changed while choosing the file');
    const fh = await fsp.open(pick.filePaths[0], 'r');
    let data;
    try {
      const st = await fh.stat();
      if (!st.isFile()) throw new Error('Selection is not a regular file');
      if (st.size > scp.MAX_FILE) throw new Error(`File exceeds ${scp.MAX_FILE} bytes limit`);
      const buf = Buffer.alloc(Math.min(st.size, scp.MAX_FILE) + 1);
      let off = 0;
      for (;;) {
        const { bytesRead } = await fh.read(buf, off, buf.length - off, off);
        off += bytesRead;
        if (bytesRead === 0 || off === buf.length) break;
      }
      if (off > scp.MAX_FILE) throw new Error(`File exceeds ${scp.MAX_FILE} bytes limit`);
      if (off !== st.size) throw new Error('File size changed while reading — aborted');
      data = buf.subarray(0, off);
    } finally {
      await fh.close();
    }
    if (!stillMine()) throw new Error('Session changed while reading the file');
    const endpoint = `${remote.user ? `${remote.user}@` : ''}${remote.host}:${remote.port}`;
    const confirm = await dialog.showMessageBox(win, {
      type: 'warning',
      buttons: ['Cancel', 'Upload'],
      defaultId: 0, cancelId: 0,
      title: 'SCP upload',
      message: `Upload ${data.length} bytes to ${endpoint}?`,
      detail: `Remote path: ${remotePath}

Legacy SCP CAN OVERWRITE the remote file without any way to undo it. No mode/timestamp metadata is preserved.`,
    });
    if (confirm.response !== 1) return { canceled: true };
    if (!stillMine()) throw new Error('Session changed while confirming');
    await scp.scpUpload(remote, remotePath, data, await scpDeps('t'));
    if (!stillMine()) throw new Error('Session changed during transfer');
    return { canceled: false, action, bytes: data.length };
  } finally {
    if (scpStates.get(wcId) === state) scpStates.delete(wcId);
  }
});


// ---- binary modem transfer (XMODEM/YMODEM/ZMODEM) ----
// One transfer per window, one regular file per direction, explicit
// protocol+direction from the renderer. The peer program on the far end
// must be started by the user first; Harbor never generates shell text.
// Phases: 'choosing' (native picker open, wire untouched), 'wire' (codec
// owns the byte stream), 'saving' (validated buffer writing exclusively).

function modemSendToOwner(st, channel, ...args) {
  const win = mainWindow;
  if (!win || win.isDestroyed() || win.webContents.id !== st.webContentsId) return;
  try { win.webContents.send(channel, ...args); } catch { /* frame gone */ }
}

// Flush the text decoder's tail and start a fresh one before a binary
// wire takeover: a fragmented char can't leak into binary mode, and the
// first text after it can't be corrupted by a leftover partial sequence.
function resetModemDecoder(entry, sendText) {
  if (!entry.decoder) return;
  try {
    const tail = entry.decoder.end();
    if (tail) sendText(tail);
  } catch { /* decoder gone */ }
  entry.decoder = makeDecoder(entry.encoding || 'utf8');
}

// Release the wire only if this exact state still owns it.
function releaseModemWire(st) {
  const entry = st.entry;
  if (entry && entry.modem === st) {
    entry.modem = null;
    if (typeof entry.pty.setBinaryReceiver === 'function') {
      try { entry.pty.setBinaryReceiver(null); } catch { /* gone */ }
    }
  }
}

// Finish exactly once: clear timer, detach the wire, release the window
// slot, and report. Picker cancels never notify (nothing was started).
function finishModem(wcId, st, result) {
  if (st.finished) return;
  st.finished = true;
  if (st.timer) clearInterval(st.timer);
  releaseModemWire(st);
  if (modemStates.get(wcId) === st) modemStates.delete(wcId);
  if (st.automatic) {
    // Auto-ZMODEM reports on its own channel, and only while the captured
    // lock epoch still matches — a locked window clears its bar locally.
    if (!st.notified && st.epoch === lockEpoch) {
      st.notified = true;
      modemSendToOwner(st, 'zmodem:state', {
        token: st.token, sessionId: st.sessionId, direction: st.direction,
        phase: 'done', ok: result.ok === true,
        error: result.ok === true ? null : String(result.error || 'transfer failed'),
        warning: typeof result.warning === 'string' ? result.warning : null,
        bytes: Number.isFinite(result.size) ? result.size
          : (Number.isFinite(result.sent) ? result.sent : null),
        count: Number.isFinite(result.count) ? result.count : null,
        skipped: Number.isFinite(result.skipped) ? result.skipped : 0,
        resumed: Number.isFinite(result.resumed) ? result.resumed : 0,
      });
    }
    return;
  }
  const notify = st.phase !== 'choosing' && !st.notified;
  if (notify) {
    st.notified = true;
    modemSendToOwner(st, 'modem:done', st.sessionId, {
      ok: result.ok === true,
      error: result.ok === true ? null : String(result.error || 'transfer failed'),
      warning: typeof result.warning === 'string' ? result.warning : null,
      bytes: Number.isFinite(result.size) ? result.size
        : (Number.isFinite(result.sent) ? result.sent : null),
    });
  }
}

function cancelModem(wcId, st, reason) {
  st = st || modemStates.get(wcId);
  if (!st || st.finished) return;
  if (st.automatic) {
    // Stops the offered or live wire (Z_CANCEL once); safe after release.
    st.entry?.autoZ?.cancel(reason);
    finishModem(wcId, st, { ok: false, error: reason || 'canceled' });
    return;
  }
  st.cancelReason = reason || 'canceled';
  try { if (st.phase === 'wire' && st.codec) st.codec.cancel(); } catch { /* codec guards */ }
  finishModem(wcId, st, { ok: false, error: st.cancelReason });
}

async function pickModemSendFile(win) {
  const res = await dialog.showOpenDialog(win, { properties: ['openFile'] });
  if (res.canceled || !res.filePaths.length) return null;
  const p = res.filePaths[0];
  // Identity-checked bounded read: lstat rejects symlinks/specials, then a
  // nofollow fd is fstat-verified against the same entry before reading.
  const lst = await fsp.lstat(p);
  if (!lst.isFile()) throw new Error('not a regular file');
  if (lst.size > modemLib.MAX_FILE) {
    throw new Error(`file exceeds ${modemLib.MAX_FILE / 1024 / 1024} MiB limit`);
  }
  const flags = fs.constants.O_RDONLY
    | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
  const fh = await fsp.open(p, flags);
  try {
    const st = await fh.stat();
    if (!st.isFile() || st.dev !== lst.dev || st.ino !== lst.ino) {
      throw new Error('file identity changed (refusing)');
    }
    if (st.size > modemLib.MAX_FILE) throw new Error('file grew past limit');
    const buf = Buffer.alloc(st.size + 1);
    let off = 0;
    while (off < buf.length) {
      const { bytesRead } = await fh.read(buf, off, buf.length - off, off);
      if (!bytesRead) break;
      off += bytesRead;
    }
    if (off !== st.size) throw new Error('file size changed during read');
    return { data: buf.subarray(0, off), leaf: path.basename(p) };
  } finally {
    await fh.close().catch(() => {});
  }
}

async function pickModemSaveTarget(win) {
  const res = await dialog.showSaveDialog(win, {});
  if (res.canceled || !res.filePath) return null;
  const p = res.filePath;
  // Pin the real canonical parent now; it is re-verified immediately before
  // the exclusive create. This is best-effort, not an atomic pathname lock.
  const parent = path.dirname(p);
  const rp = await fsp.realpath(parent);
  const pst = await fsp.stat(rp);
  if (!pst.isDirectory()) throw new Error('save location is not a directory');
  return { directory: rp, dev: pst.dev, ino: pst.ino, leaf: path.basename(p) };
}

// Exclusive create inside the pre-validated canonical parent, re-pinned
// right before open. Called only after the codec reports a fully validated
// transfer; a short/failed write is reported as partial and the file is
// left in place (never unlinked — it may not be ours to remove).
async function saveModemFile(target, data, ownsGrant) {
  const rp = await fsp.realpath(target.directory);
  const pst = await fsp.stat(rp);
  if (rp !== target.directory || !pst.isDirectory()
    || pst.dev !== target.dev || pst.ino !== target.ino) {
    throw new Error('save directory changed since it was chosen');
  }
  if (!ownsGrant()) throw new Error('Save grant expired');
  const leaf = path.basename(target.leaf);
  if (leaf === '' || leaf === '.' || leaf === '..') throw new Error('invalid save name');
  let fh;
  try {
    fh = await fsp.open(path.join(rp, leaf), 'wx', 0o600);
  } catch (e) {
    if (e && e.code === 'EEXIST') throw new Error(`File already exists: ${leaf}`);
    throw e;
  }
  try {
    if (!ownsGrant()) throw new Error('Save grant expired');
    await fh.writeFile(data);
  } finally {
    await fh.close().catch(() => {});
  }
}

ipcMain.handle('modem:start', async (event, id, protocol, direction) => {
  if (!isOwnFrame(event)) throw new Error('Rejected sender');
  validateSessionId(id);
  if (!modemLib.MODEM_PROTOCOLS.includes(protocol)) throw new Error('Invalid protocol');
  if (direction !== 'send' && direction !== 'receive') throw new Error('Invalid direction');
  const wcId = event.sender.id;
  if (modemStates.has(wcId)) throw new Error('A transfer is already active');
  const win = mainWindow;

  // Capability is checked BEFORE any native picker is shown.
  const entry = sessions.get(id);
  if (!entry || entry.webContentsId !== wcId) throw new Error('Session no longer owned');
  if (!entry.canModem) {
    throw new Error(entry.kind === 'telnet'
      ? 'Modem transfer over Telnet is unsupported (NVT byte translation)'
      : 'This session type cannot carry binary transfers');
  }
  if (entry.modem) throw new Error('Session already transferring');

  // Reserve the window slot for the whole picker+wire sequence; every
  // continuation re-pins via stillMine().
  const st = {
    entry, sessionId: id, webContentsId: wcId,
    phase: 'choosing', codec: null, timer: null,
    saveTarget: null, lastProgress: -Infinity, lastWireInput: 0,
    finished: false, notified: false, direction, protocol,
  };
  modemStates.set(wcId, st);
  const stillMine = () => isOwnFrame(event)
    && modemStates.get(wcId) === st && sessions.get(id) === entry;

  let data = null, leaf = null;
  try {
    if (direction === 'send') {
      const picked = await pickModemSendFile(win);
      if (!stillMine() || !picked) {
        if (modemStates.get(wcId) === st) modemStates.delete(wcId);
        return { started: false, canceled: true };
      }
      data = picked.data; leaf = picked.leaf;
    } else {
      const target = await pickModemSaveTarget(win);
      if (!stillMine() || !target) {
        if (modemStates.get(wcId) === st) modemStates.delete(wcId);
        return { started: false, canceled: true };
      }
      st.saveTarget = target;
    }
  } catch (err) {
    if (modemStates.get(wcId) === st) modemStates.delete(wcId);
    throw err;
  } finally {
    // A stale continuation must never free a slot a newer request owns.
    if (st.phase === 'choosing' && !stillMine() && modemStates.get(wcId) === st) {
      modemStates.delete(wcId);
    }
  }
  if (!stillMine()) return { started: false, canceled: true };

  // Raw bytes to the wire. PTY kinds: node-pty accepts Buffer writes;
  // adapters expose writeRaw with a queued-byte bound.
  const writeRaw = (buf) => {
    const e = sessions.get(id);
    if (!e || e.modem !== st) return false;
    try {
      if (typeof e.pty.writeRaw === 'function') return e.pty.writeRaw(buf) !== false;
      e.pty.write(buf);
      return true;
    } catch { return false; }
  };

  const onDone = (result) => {
    if (st.cancelReason) {
      finishModem(wcId, st, { ok: false, error: st.cancelReason });
      return;
    }
    if (result && result.ok && direction === 'receive') {
      // 'saving': wire + timer released — normal shell traffic resumes and
      // the peer may EOF; the window slot stays held until the exclusive
      // create completes.
      st.phase = 'saving';
      if (st.timer) { clearInterval(st.timer); st.timer = null; }
      releaseModemWire(st);
      const buf = result.data;
      const frame = event.senderFrame;
      saveModemFile(st.saveTarget, buf,
        () => ownsFrame(event) && event.senderFrame === frame
          && modemStates.get(wcId) === st && !st.finished)
        .then(() => finishModem(wcId, st, {
          ok: true, size: buf.length,
          warning: typeof result.warning === 'string' ? result.warning : null,
        }))
        .catch((err) => finishModem(wcId, st, {
          ok: false, error: `received data could not be saved: ${err.message}`,
        }));
      return;
    }
    finishModem(wcId, st, result || { ok: false, error: 'transfer failed' });
  };

  const opts = {
    protocol,
    direction,
    data,
    // Y/Z file metadata leaf only — never a local path decision.
    name: leaf || 'file.bin',
    write: writeRaw,
    onProgress: (ev) => {
      const now = performance.now();
      if (ev && ev.started || now - st.lastProgress >= 100) {
        st.lastProgress = now;
        modemSendToOwner(st, 'modem:progress', id, ev);
      }
    },
    onDone,
  };

  // Take over the wire BEFORE constructing the codec so its initial
  // handshake bytes go out through the armed write path and any peer bytes
  // arriving during ctor are already intercepted. Flush + replace the text
  // decoder so a fragmented char can't leak into binary mode or corrupt
  // the first text after it.
  st.phase = 'wire';
  entry.autoZ?.flush(); // release any held scanner bytes as normal text
  entry.modem = st;
  resetModemDecoder(entry, (tail) => {
    modemSendToOwner(st, 'session:data', id, tail);
    if (entry.log) entry.log.write(tail); // normal text tail only — never binary
  });
  if (typeof entry.pty.setBinaryReceiver === 'function') {
    entry.pty.setBinaryReceiver((chunk) => feedModem(st, chunk));
  }
  st.startedAt = st.lastWireInput = performance.now();

  try {
    st.codec = protocol === 'zmodem' ? modemLib.createZModem(opts) : modemLib.createXYModem(opts);
  } catch (err) {
    finishModem(wcId, st, { ok: false, error: `codec failed to start: ${err.message}` });
    throw new Error(`codec failed to start: ${err.message}`);
  }
  // The codec may have finished synchronously inside its constructor —
  // done was already emitted; no timer needed. Retries are suppressed
  // while peer bytes still flow inside the retry window; an absolute
  // lifetime cap is enforced here too.
  if (!st.finished) {
    st.timer = setInterval(() => {
      if (st.finished) return;
      const now = performance.now();
      if (now - st.startedAt >= modemLib.LIFETIME_MS) {
        cancelModem(wcId, st, 'transfer timed out');
        return;
      }
      if (now - st.lastWireInput < modemLib.RETRY_MS) return;
      try { if (!st.codec.retry()) cancelModem(wcId, st, 'transfer timed out'); }
      catch { cancelModem(wcId, st, 'codec error'); }
    }, modemLib.RETRY_MS);
    if (st.timer.unref) st.timer.unref();
  }
  return { started: true };
});

function feedModem(st, chunk) {
  if (st.finished || !st.codec) return;
  st.lastWireInput = performance.now();
  try { st.codec.feed(chunk); }
  catch (err) {
    finishModem(st.webContentsId, st, {
      ok: false, error: `codec error: ${err && err.message ? err.message : err}`,
    });
  }
}

// ---- automatic ZMODEM over SSH (rz/sz detection) ----
// A ZHEX start in terminal output registers an 'offer' state and pins the
// session's wire to the arbiter — but no bytes are written and no native
// dialog opens until the user explicitly consents (Choose or a drop).

function sshEndpoint(remote) {
  if (!remote) return 'SSH session';
  const host = remote.host.includes(':') ? `[${remote.host}]` : remote.host;
  return `${remote.user ? `${remote.user}@` : ''}${host}:${remote.port}`;
}

// The offer stays valid only while its captured lock epoch matches — the
// create-time event keeps ownsFrame valid across frame renewals, but its
// access epoch is never reused for new grants.
function offerOpen(st) {
  const win = mainWindow;
  return Boolean(win && !win.isDestroyed()
    && win.webContents.id === st.webContentsId
    && win.webContents.mainFrame === st.owner
    && st.epoch === lockEpoch
    && sessions.get(st.sessionId) === st.entry
    && modemStates.get(st.webContentsId) === st
    && !st.finished);
}

function offerAutoZ(createEvent, entry, id, direction) {
  if (!ownsFrame(createEvent) || !screenLock || screenLock.state().locked) return false;
  const wcId = createEvent.sender.id;
  if (sessions.get(id) !== entry || entry.modem || modemStates.has(wcId)) return false;
  const st = {
    automatic: true, protocol: 'zmodem', entry, sessionId: id,
    webContentsId: wcId, token: crypto.randomUUID(), epoch: lockEpoch,
    owner: createEvent.senderFrame, direction, phase: 'offer', busy: false,
    lastProgress: -Infinity, lastCancelKey: 0,
    finished: false, notified: false, cancelReason: null,
    codec: null, timer: null,
  };
  modemStates.set(wcId, st);
  entry.modem = st; // occupies the slot; onData routes bytes to autoZ
  resetModemDecoder(entry, (tail) => {
    modemSendToOwner(st, 'session:data', id, tail);
    if (entry.log) entry.log.write(tail);
  });
  modemSendToOwner(st, 'zmodem:state', {
    token: st.token, sessionId: id, direction, phase: 'offer',
    endpoint: sshEndpoint(entry.remote),
  });
  return true;
}

function progressAutoZ(entry, ev) {
  const st = modemStates.get(entry.webContentsId);
  if (!st?.automatic || st.entry !== entry) return;
  const now = performance.now();
  const hasBytes = Number.isFinite(ev?.sent ?? ev?.received);
  const firstBytes = hasBytes && st.progressFile !== ev.file;
  // The first byte-bearing event for a file is never throttled — a small
  // transfer that completes inside one quiet window still shows progress.
  if (!ev?.started && !firstBytes && ev?.count === undefined
    && now - st.lastProgress < 100) return;
  if (hasBytes) st.progressFile = ev.file;
  st.lastProgress = now;
  st.phase = 'wire';
  modemSendToOwner(st, 'zmodem:state', {
    token: st.token, sessionId: st.sessionId, direction: st.direction,
    phase: 'wire', ...ev,
  });
}

function doneAutoZ(entry, r) {
  const st = modemStates.get(entry.webContentsId);
  if (!st?.automatic || st.entry !== entry) return;
  finishModem(st.webContentsId, st, r || { ok: false, error: 'transfer failed' });
}

// Snapshot every picked local file (validated, pinned, bounded reads on
// demand), then hand streaming descriptors to the live arbiter. A single
// slab cache serves the whole batch so re-reads stay cheap. Callers pass
// a grant() that throws when the offer/state is no longer exact.
const Z_NAME_MSG = 'ZMODEM requires ASCII letters/digits/dot/underscore/hyphen in file names';
async function prepareZmodemFiles(paths, grant) {
  if (!Array.isArray(paths) || paths.length === 0
    || paths.length > MAX_Z_FILES) {
    throw new Error(`Select 1-${MAX_Z_FILES} files`);
  }
  const sources = [];
  const seen = new Set();
  for (const p of paths) {
    grant();
    const src = await tf.snapshotFile(p, MAX_Z_SIZE);
    if (!modemLib.validZLeaf(src.leaf)) throw new Error(Z_NAME_MSG);
    const lc = src.leaf.toLowerCase();
    if (seen.has(lc)) throw new Error('duplicate file name');
    seen.add(lc);
    sources.push(src);
    grant();
  }
  let cache = null; // single cached slab for the entire batch
  const files = sources.map((src) => ({
    name: src.leaf,
    size: src.size,
    mtime: Math.max(0, src.mtime),
    verify: () => tf.verifySnapshot(src, grant),
    async read(offset, len) {
      grant();
      if (cache?.src === src && offset >= cache.start
        && offset + len <= cache.start + cache.bytes.length) {
        await tf.verifySnapshot(src, grant);
        return cache.bytes.subarray(
          offset - cache.start, offset - cache.start + len);
      }
      const n = Math.min(256 * 1024, src.size - offset);
      const bytes = await tf.readSnapshotRange(src, offset, n, grant);
      grant();
      cache = { src, start: offset, bytes };
      return bytes.subarray(0, len);
    },
  }));
  return { files, totalBytes: sources.reduce((n, src) => n + src.size, 0) };
}

// Snapshot every picked local file (validated, pinned, bounded reads on
// demand), then hand streaming descriptors to the live arbiter. A single
// slab cache serves the whole batch so re-reads stay cheap. Callers pass
// a grant() that throws when the offer/state is no longer exact.
async function sendAutoZ(st, paths, grant, policy = 'skip') {
  const { files } = await prepareZmodemFiles(paths, grant);
  grant();
  st.phase = 'wire';
  if (!st.entry.autoZ?.send(files, policy)) throw new Error('offer expired');
}

// Native chooser for a pending offer: multi-file picker for 'send' (peer's
// rz waits), a directory pin for 'receive' (peer's sz waits for our ZRINIT).
// busy is marked synchronously before the first await; an explicit Cancel
// in the dialog cancels the wire.
async function chooseZ(st, event, policy = 'skip') {
  st.busy = true;
  const grant = () => { if (!offerOpen(st) || !isOwnFrame(event)) throw new Error('offer expired'); };
  try {
    const win = BrowserWindow.fromWebContents(event.sender);
    const endpoint = sshEndpoint(st.entry.remote);
    // Policies that can mutate existing files get an explicit native
    // warning (same gesture chain as the picker, before any transfer).
    if (['overwrite', 'newer', 'newer-or-larger', 'newer-and-larger', 'append'].includes(policy)) {
      const warn = await dialog.showMessageBox(win, {
        title: 'ZMODEM file conflicts',
        type: 'warning',
        buttons: ['Cancel', 'Continue'],
        defaultId: 0,
        cancelId: 0,
        message: st.direction === 'send'
          ? 'Allow the remote receiver to change existing files?'
          : 'Allow this transfer to change existing local files?',
        detail: 'The selected conflict policy can replace or append to files. '
          + 'Existing symbolic links are not followed by Harbor.',
        noLink: true,
      });
      if (!offerOpen(st)) return;
      if (warn.response !== 1) { cancelModem(st.webContentsId, st, 'canceled'); return; }
    }
    grant();
    if (st.direction === 'send') {
      const res = await dialog.showOpenDialog(win, {
        title: `Send files to ${endpoint}`,
        properties: ['openFile', 'multiSelections'],
      });
      if (!offerOpen(st)) return;
      if (res.canceled || !res.filePaths?.length) {
        cancelModem(st.webContentsId, st, 'canceled');
        return;
      }
      try { await sendAutoZ(st, res.filePaths, grant, policy); }
      catch (err) { cancelModem(st.webContentsId, st, zReason(err)); }
      return;
    }
    const res = await dialog.showOpenDialog(win, {
      title: `Save ZMODEM files from ${endpoint}`,
      properties: ['openDirectory', 'createDirectory'],
    });
    if (!offerOpen(st)) return;
    if (res.canceled || !res.filePaths?.length) {
      cancelModem(st.webContentsId, st, 'canceled');
      return;
    }
    try {
      const folder = await pinDownloadFolder(res.filePaths[0]);
      grant();
      st.phase = 'wire';
      const recv = st.entry.autoZ?.receive(createZDownload({
        folder, policy,
        namespace: endpoint, check: grant,
      }));
      if (!recv) throw new Error('offer expired');
    } catch (err) {
      cancelModem(st.webContentsId, st, zReason(err));
    }
  } finally {
    st.busy = false;
  }
}

function zReason(err) {
  if (!err || err.code) return 'File selection could not be used';
  const m = String(err.message || '').slice(0, 160);
  return m || 'File selection could not be used';
}

ipcMain.handle('zmodem:choose', async (event, id, token, policy) => {
  if (!isOwnFrame(event)) throw new Error('Rejected sender');
  validateSessionId(id);
  const st = modemStates.get(event.sender.id);
  if (!st?.automatic || st.sessionId !== id || st.token !== token
    || st.owner !== event.senderFrame || st.epoch !== lockEpoch
    || st.phase !== 'offer' || st.busy) return false;
  if (policy !== undefined && !validZPolicy(policy, st.direction)) return false;
  await chooseZ(st, event, policy || 'skip');
  return true;
});

ipcMain.handle('zmodem:cancel-auto', (event, id, token) => {
  if (!isOwnFrame(event)) return false;
  validateSessionId(id);
  const st = modemStates.get(event.sender.id);
  if (!st?.automatic || st.sessionId !== id || st.token !== token
    || st.owner !== event.senderFrame || st.epoch !== lockEpoch) return false;
  cancelModem(event.sender.id, st, 'canceled');
  return true;
});

ipcMain.handle('modem:cancel', (event, id) => {
  if (!isOwnFrame(event)) throw new Error('Rejected sender');
  validateSessionId(id);
  const st = modemStates.get(event.sender.id);
  if (!st || st.sessionId !== id) return false;
  // Only a live wire can be canceled this way — a picker in 'choosing' is
  // dismissed by its own Cancel and a 'saving' transfer must finalize.
  if (st.phase !== 'wire') return false;
  cancelModem(event.sender.id, st, 'canceled');
  return true;
});

// ---- local agent CLI bridge + review/audit (default off) ----
// A same-machine Harness hands *proposals* to Harbor over a private IPC
// socket; only a trusted in-app Approve writes a line to a pinned session.
// The bridge token never leaves this process — renderers get sanitized
// state only. Disabled, locked, destroyed window, or quit all stop the
// bridge and clear pending proposals with no auto-restore.

let _agentCtl = null;
function agentCtl() {
  if (!_agentCtl) {
    const ownedWcId = () => (mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents.id : null);
    _agentCtl = createAgentControl({
      auditPath: path.join(app.getPath('userData'), 'agent-audit.v1.jsonl'),
      // Entries are scoped to the live owned window — a session belonging
      // to a destroyed webContents is never listable, proposable, or
      // writable even while its id still lingers in the map.
      getEntry: (id) => {
        const e = sessions.get(id);
        return e && e.webContentsId === ownedWcId() ? e : undefined;
      },
      entries: () => {
        const wc = ownedWcId();
        return [...sessions.entries()].filter(([, e]) => e.webContentsId === wc);
      },
      locked: () => Boolean(screenLock && screenLock.state().locked),
      writeLine: entryTextWrite,
      onChanged: agentNotifyChanged,
    });
  }
  return _agentCtl;
}

let agentBridge = null; // { endpoint, connectionFile, dir, stop, stopSync }
let agentBridgeTicket = null; // exact attempt object owning agentBridge
let agentBridgeError = null; // startup failure text for the UI
let agentEnabling = null; // { ticket, promise } of the in-flight attempt
let agentEpoch = 0;       // bumped on every synchronous cut-off

function agentCliPath() {
  return app.isPackaged || path.extname(app.getAppPath()) === '.asar'
    ? path.join(process.resourcesPath, 'harbor-agent.cjs')
    : path.join(__dirname, 'harbor-agent.cjs');
}

ipcMain.handle('agent:download-skill', async (event) => {
  if (!isOwnFrame(event) || !(mainWindow.isFocused() || event.sender.isFocused())) {
    throw new Error('Rejected sender');
  }
  const res = await dialog.showOpenDialog(mainWindow, {
    title: 'Choose where to save the Harbor skill',
    properties: ['openDirectory', 'createDirectory'],
  });
  if (res.canceled || !res.filePaths?.length) return { canceled: true };
  if (!isOwnFrame(event)) throw new Error('Rejected sender');
  const cli = agentCliPath();
  const skill = path.dirname(cli) === __dirname
    ? path.join(__dirname, '.devin', 'skills', 'harbor-terminal', 'SKILL.md')
    : path.join(process.resourcesPath, 'harbor-agent-skill.md');
  const [skillText, cliText] = await Promise.all([fsp.readFile(skill), fsp.readFile(cli)]);
  if (!isOwnFrame(event)) throw new Error('Rejected sender');
  const dir = path.join(await fsp.realpath(res.filePaths[0]), 'harbor-terminal');
  if (!isOwnFrame(event)) throw new Error('Rejected sender');
  try { await fsp.mkdir(dir, { mode: 0o700 }); }
  catch (err) {
    if (err.code === 'EEXIST') throw new Error('A harbor-terminal folder already exists there. Choose another destination.');
    throw err;
  }
  const created = [];
  try {
    for (const [name, data] of [['SKILL.md', skillText], ['harbor-agent.cjs', cliText]]) {
      if (!isOwnFrame(event)) throw new Error('Rejected sender');
      const file = path.join(dir, name);
      const fd = await fsp.open(file, 'wx', 0o600);
      created.push(file);
      try {
        if (!isOwnFrame(event)) throw new Error('Rejected sender');
        await fd.writeFile(data);
      } finally { await fd.close(); }
    }
    if (!isOwnFrame(event)) throw new Error('Rejected sender');
  } catch (err) {
    await Promise.all(created.map((file) => fsp.unlink(file).catch(() => {})));
    await fsp.rmdir(dir).catch(() => {});
    throw err;
  }
  return { saved: true };
});

function agentNotifyChanged() {
  const win = mainWindow;
  if (!win || win.isDestroyed()) return;
  try { win.webContents.send('agent:changed'); } catch { /* gone */ }
}

async function agentSnapshot() {
  return {
    enabled: agentBridge !== null,
    cliPath: agentCliPath(),
    connectionFile: agentBridge ? agentBridge.connectionFile : null,
    auditPath: path.join(app.getPath('userData'), 'agent-audit.v1.jsonl'),
    error: agentBridgeError,
    sessions: agentCtl().list(),
    proposals: agentCtl().pendingList(),
    history: await agentCtl().readAudit(AGENT_HISTORY_MAX),
  };
}

// Every external request must arrive on the exact registered bridge, for
// the live owned window, while unlocked — a stale attempt or torn-down
// bridge can never reach the handler.
function agentBridgeRequest(ticket, req) {
  if (!agentBridge || agentBridgeTicket !== ticket
    || !mainWindow || mainWindow.isDestroyed()
    || (screenLock && screenLock.state().locked)) {
    return { ok: false, error: 'bridge revoked' };
  }
  return agentCtl().handle(req);
}

async function agentEnable() {
  if (agentBridge) return;
  if (agentEnabling) return agentEnabling.promise;
  const ticket = { epoch: agentEpoch };
  const promise = (async () => {
    let bridge = null;
    try {
      bridge = await startAgentBridge({
        discoveryDir: defaultAgentDiscoveryDir(),
        onRequest: (req) => agentBridgeRequest(ticket, req),
      });
    } catch (err) {
      if (agentEnabling && agentEnabling.ticket === ticket) {
        agentBridgeError = `agent bridge could not start: ${String(err && err.message ? err.message : err).slice(0, 200)}`;
      }
    }
    // Still the live attempt? A stale attempt only stops its own bridge —
    // it never mutates active/inflight/error state.
    const current = agentEnabling && agentEnabling.ticket === ticket
      && ticket.epoch === agentEpoch
      && !(screenLock && screenLock.state().locked)
      && mainWindow && !mainWindow.isDestroyed();
    if (agentEnabling && agentEnabling.ticket === ticket) agentEnabling = null;
    if (bridge && current) {
      agentBridge = bridge;
      agentBridgeTicket = ticket;
      agentBridgeError = null;
    } else if (bridge) {
      await bridge.stop().catch(() => {});
    }
    agentNotifyChanged();
  })();
  agentEnabling = { ticket, promise };
  return promise;
}

// Synchronous revocation: pending + statuses die, the epoch advances so a
// racing startup loses instantly, and the registered bridge is detached
// before any teardown await. Returns the bridge to stop (or null).
function agentDisableNow() {
  agentEpoch += 1;
  agentCtl().clearPending();
  const bridge = agentBridge;
  agentBridge = null;
  agentBridgeTicket = null;
  agentEnabling = null;
  return bridge;
}

async function agentDisable() {
  const bridge = agentDisableNow();
  if (bridge) await bridge.stop().catch(() => {});
}

function agentDisableSync() {
  const bridge = agentDisableNow();
  if (bridge) { try { bridge.stopSync(); } catch { /* exiting anyway */ } }
}

ipcMain.handle('agent:set-enabled', async (event, enabled) => {
  // Own frame + unlocked + a focused window: the toggle is only armed by
  // a real user gesture (preload also requires user activation).
  if (!isOwnFrame(event)) throw new Error('Rejected sender');
  if (typeof enabled !== 'boolean') return { ok: false, error: 'bad request' };
  if (!mainWindow.isFocused() && !event.sender.isFocused()) {
    return { ok: false, error: 'window not focused' };
  }
  if (enabled) await agentEnable();
  else await agentDisable();
  // Revalidate after the await: a lock may have landed mid-enable.
  const snap = await agentSnapshot();
  if (!isOwnFrame(event)) throw new Error('Rejected sender');
  agentNotifyChanged();
  return snap;
});

ipcMain.handle('agent:state', async (event) => {
  if (!isOwnFrame(event)) throw new Error('Rejected sender');
  const snap = await agentSnapshot();
  if (!isOwnFrame(event)) throw new Error('Rejected sender');
  return snap;
});

// Bounded session-title/ready snapshot from the owned unlocked frame —
// display names and liveness hints only; ids are always re-looked-up in
// `sessions` before use. The UI is notified only on real changes.
ipcMain.on('agent:sync-sessions', (event, rows) => {
  if (!isOwnFrame(event)) return;
  if (agentCtl().syncSessions(rows)) agentNotifyChanged();
});

// The only path that can release a proposed line to a terminal. Typed
// route: own main frame, unlocked epoch, and a focused window — the
// external bridge cannot reach this handler at all.
ipcMain.handle('agent:review', (event, id, action) => {
  if (!isOwnFrame(event)) throw new Error('Rejected sender');
  if (!mainWindow.isFocused() && !event.sender.isFocused()) {
    throw new Error('Window not focused');
  }
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(id)
    || (action !== 'approve' && action !== 'reject')) {
    return { ok: false, error: 'bad review request' };
  }
  return agentCtl().review(id, action);
});

ipcMain.handle('session:close', (event, id) => {
  if (!isOwnFrame(event)) throw new Error('Rejected sender');
  validateSessionId(id);
  const entry = sessions.get(id);
  if (!entry || entry.webContentsId !== event.sender.id) return false;
  destroySession(id);
  return true;
});

// Lock on OS lock/suspend when a verifier exists; never passes event args.
function lockIfConfigured() {
  if (screenLock && screenLock.state().configured) {
    void screenLock.apply('lock').catch(() => {});
  }
}

// Authoritative lock-state fan-out: force opaque while locked, invalidate
// pending grants, cancel in-flight privileged operations on the owned
// window (never kills PTY/SSH or an already-validated modem save).
function publishLockState(state) {
  if (state.locked) {
    lockEpoch += 1;
    autoLogToken += 1; // invalidate pending auto-log tokens
    const wcId = mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents.id : null;
    if (wcId !== null) {
      const st = modemStates.get(wcId);
      if (st && (st.phase !== 'saving' || st.automatic)) {
        cancelModem(wcId, st, 'window locked');
      }
      killScpFor(wcId);
      abortSftpTransfer(wcId);
    }
    // A pending built-in SSH auth prompt must not outlive the lock —
    // established shells keep running (the terminal wire is not auth).
    for (const [id2, entry2] of [...sessions]) {
      if (entry2.builtinSsh && entry2.sshStarting) destroySession(id2);
    }
    if (sshPrompt) { try { sshPrompt.finish(null); } catch { /* gone */ } }
    // The agent bridge never outlives a lock: synchronous cut-off now,
    // no stale descriptor, no pending proposals, no auto-restore.
    agentDisableSync();
    agentNotifyChanged();
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    try {
      if (process.platform === 'darwin' || process.platform === 'win32') {
        mainWindow.setOpacity(state.locked ? 1 : windowOpacity);
      }
      const wc = mainWindow.webContents;
      if (wc && !wc.isDestroyed()) wc.send('lock:changed', state);
    } catch { /* renderer gone */ }
  }
}

app.whenReady().then(async () => {
  screenLock = createScreenLock(app.getPath('userData'), { onChange: publishLockState });
  try { await screenLock.load(); }
  catch { screenLock = null; }
  if (screenLock) {
    setInterval(() => screenLock.checkIdle(), 1000).unref();
    powerMonitor.on('lock-screen', lockIfConfigured);
    powerMonitor.on('suspend', lockIfConfigured);
    if (screenLock.state().locked) lockEpoch += 1; // boot-locked = new epoch
  }
  // No application menu: removes reload/zoom accelerators so a refresh cannot
  // orphan live PTY sessions.
  Menu.setApplicationMenu(null);
  createWindow();
  // Boot-locked: force opaque + publish authoritative state immediately.
  if (screenLock && screenLock.state().locked) publishLockState(screenLock.state());
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

const killAll = () => {
  for (const wcId of [...remoteStates.keys()]) disconnectRemote(wcId);
  for (const wcId of [...scpStates.keys()]) killScpFor(wcId);
  for (const id of [...sessions.keys()]) destroySession(id);
  _agentCtl?.clearPending();
  agentDisableSync();
};
// Session logs close asynchronously (they drain accepted output first).
// Hold quit only while closes are outstanding, then retry quit exactly
// once — never an unbounded cancel loop.
let logQuitRetry = false;
app.on('before-quit', (e) => {
  killAll();
  if (pendingLogCloses.size > 0 && !logQuitRetry) {
    e.preventDefault();
    logQuitRetry = true;
    Promise.allSettled([...pendingLogCloses]).then(() => {
      logQuitRetry = false;
      app.quit();
    });
  }
});
app.on('quit', killAll);
process.on('exit', killAll);
