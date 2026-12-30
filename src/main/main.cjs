'use strict';

const { app, BrowserWindow, Menu, clipboard, dialog, ipcMain, session, shell, powerMonitor } = require('electron');
const IPC = require('../shared/ipc-channels.cjs');
const path = require('node:path');
const {
  resolveSession, validateSerialPath, validateUsername, validateIdentityFile,
} = require('../core/storage/options.cjs');
const { makeDecoder, encodeText } = require('../core/terminal/codec.cjs');
const sftp = require('../core/transfer/sftp/client.cjs');
const { createTimestampedLog, autoLogFileName } = require('../core/terminal/log.cjs');
const { pinLogDirectory, verifyLogDirectory, readAutoLog, saveAutoLog } = require('../core/storage/auto-log.cjs');
const scp = require('../core/transfer/scp/client.cjs');
const modemLib = require('../core/transfer/modem/protocol.cjs');
const { createScreenLock } = require('../core/terminal/screen-lock.cjs');
const { makeSearchUrl } = require('../core/workspace/online-search.cjs');
const { asChildChannel } = require('../core/transport/ssh/transport.cjs');
const { createRuntime, createSessionManager } = require('../core/session/index.cjs');
const { createSshPasswordChoice } = require('../core/transport/ssh/password-choice.cjs');
const { createPasswordVault, findPasswordBinding, findBoundEndpointUsers } = require('../core/storage/onekey-password.cjs');
const { registerStorageIpc } = require('./ipc/storage.ipc.cjs');
const { registerAgentIpc } = require('./ipc/agent.ipc.cjs');
const { registerSessionIpc } = require('./ipc/session.ipc.cjs');
const { registerTransferIpc } = require('./ipc/transfer.ipc.cjs');
const { registerOutlineExportIpc } = require('./ipc/outline-export.ipc.cjs');
const { registerHighlightIpc } = require('./ipc/highlight.ipc.cjs');
const { registerLogsIpc } = require('./ipc/logs.ipc.cjs');
const { registerUpdateIpc } = require('./ipc/update.ipc.cjs');
const { createLogSession, MAX_OFFLINE_BYTES } = require('../core/logs/session.cjs');
const { sanitizeDefaultApp } = require('../core/logs/journal.cjs');
const { createSudoLogRequest } = require('../core/logs/sudo.cjs');
const { SerialPort } = require('serialport');
const { createSerialPrompt, sendSerialPassword } = require('../core/terminal/serial-password.cjs');
const { verifySshHost } = require('../core/transport/ssh/known-hosts.cjs');
const tf = require('../core/transfer/coordinator.cjs');
const { createSshZmodem } = require('../core/transfer/zmodem/ssh.cjs');
const { validZPolicy, MAX_Z_FILES, MAX_Z_SIZE } = require('../core/transfer/zmodem/stream.cjs');
const { pinDownloadFolder, createZDownload } = require('../core/transfer/zmodem/download.cjs');
const { isWindowsPowerShellExecutable } = require('../core/agent/local-run.cjs');
const { planSftpDrop, uploadSftpDrop } = require('../core/transfer/sftp/drop.cjs');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const crypto = require('node:crypto');
const os = require('node:os');

const MAX_SESSIONS = 16;
const MAX_WRITE_BYTES = 64 * 1024;
const sessions = createSessionManager({ limit: MAX_SESSIONS }); // id -> { pty, webContentsId }
// Session-log close() drains accepted output asynchronously; quit waits for
// these to settle (see the before-quit handler below).
const pendingLogCloses = new Set();
let autoLogFile;
let autoLog = { enabled: false };
let autoLogBusy = false;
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

function closeLogSessionsForSource(sourceId) {
  logsIpc?.revokeTicketsFor(sourceId);
  for (const entry of sessions.values()) {
    if (entry.kind === 'logs' && entry.sourceId === sourceId) {
      try { entry.logSession?.kill(); } catch { /* feed gone */ }
    }
  }
}

function destroySession(id) {
  const entry = sessions.get(id);
  if (!entry) return;
  sessions.delete(id);
  closeLogSessionsForSource(id);
  entry.serialTaps?.clear();
  agentIpc.dropSession(id);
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
  try { entry.autoZ?.dispose(); } catch { /* gone */ }
  try {
    entry.pty.kill();
  } catch {
    /* already exited */
  }
}

function destroySessionsFor(webContentsId) {
  for (const [id, entry] of [...sessions.entries()]) {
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
      preload: path.join(__dirname, 'preload.bundle.cjs'),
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
    updateIpc.cancel();
    destroySessionsFor(wcId);
    killScpFor(wcId);
    cancelModem(wcId, null, 'renderer gone');
    void agentIpc.disable();
  });
  wc.on('destroyed', () => {
    updateIpc.cancel();
    destroySessionsFor(wcId);
    killScpFor(wcId);
    cancelModem(wcId, null, 'window destroyed');
    agentIpc.disableSync();
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
}

const storageIpc = registerStorageIpc({
  isOwnFrame,
  getMainWindow: () => mainWindow,
});
const getOneKeyStore = storageIpc.getOneKeyStore;
const highlightIpc = registerHighlightIpc({
  isOwnFrame,
  getMainWindow: () => mainWindow,
});

// ---- typed IPC surface (invoke handlers; no arbitrary spawn/query) ----

ipcMain.handle(IPC.SESSION_CREATE, async (event, id, request) => {
  if (!isOwnFrame(event)) throw new Error('Rejected sender');
  validateSessionId(id);
  if (sessions.size >= MAX_SESSIONS) {
    throw new Error(`Session limit reached (${MAX_SESSIONS})`);
  }
  if (sessions.has(id)) throw new Error('Session id already exists');
  const descriptor = resolveSession(request); // throws on invalid input
  const senderId = event.sender.id;

  let entry;
  // Each recovery is a new authorization scope. Keep the original IPC
  // event pinned to its own lock epoch for operations already in flight.
  let sshOwner = event;
  const sshAccess = () => isOwnFrame(sshOwner) && sessions.get(id) === entry;
  const sshPasswordChoice = descriptor.builtinSsh
    ? createSshPasswordChoice({
      snapshot: () => getOneKeyStore().snapshot(),
      answers: (oneKeyId, username, prompts, owns) =>
        getOneKeyStore().answers(oneKeyId, username, prompts, owns),
      owns: (sig) => sshAccess() && !sig?.aborted,
    })
    : null;
  let localSshUser = '';
  try { localSshUser = os.userInfo().username || ''; } catch { /* unavailable */ }
  const originalSshUsername = descriptor.remote?.user || localSshUser;
  const sshPasswordEndpoint = (remote, choice) => {
    return {
      protocol: 'ssh', host: remote.host, user: choice?.username || remote.user || localSshUser,
      port: remote.port, jumpHost: remote.jump?.host || '',
      jumpUser: remote.jump?.user || localSshUser, jumpPort: remote.jump?.port || '',
    };
  };
  // The username field only feeds the SSH handshake, so a saved profile can
  // carry no user at all. Without adoption the auth would start as the local
  // account, the per-user password binding could never match, and every
  // connect would prompt again despite Remember. When exactly one sign-in is
  // remembered for the endpoint, connect as that user; an explicit username
  // or ambiguous vault keeps the untouched flow.
  if (descriptor.builtinSsh && descriptor.remote && !descriptor.remote.user) {
    try {
      const vaultSnapshot = await getOneKeyStore().snapshot();
      if (sshAccess()) {
        const boundUsers = findBoundEndpointUsers(vaultSnapshot, sshPasswordEndpoint(descriptor.remote, null));
        if (boundUsers.length === 1) {
          descriptor.remote = { ...descriptor.remote, user: boundUsers[0] };
        }
      }
    } catch { /* an unreadable vault must not affect the connection */ }
  }
  const runtime = await createRuntime({
    descriptor,
    request,
    verifyHost: (peer, key, sig) => verifySshHost(
      sshHostsDir(), peer, key,
      (fingerprint, kind, previous) => confirmSshHost(sshOwner, id, peer, fingerprint, sig, kind, previous),
      () => sshAccess() && !sig.aborted),
    ask: (challenge, sig) => askSsh(sshOwner, id, challenge, sig,
      sshPasswordChoice, sshAccess),
    oneKeyAnswers: async (username, prompts, sig) => {
      if (prompts === null && sshPasswordChoice) {
        const saved = await sshPasswordChoice.remembered(username, sig);
        if (saved) return saved;
      }
      if (typeof request.oneKeyId === 'string') {
        if (username !== originalSshUsername) return null;
        return getOneKeyStore().answers(request.oneKeyId, username, prompts,
          () => sshAccess() && !sig.aborted);
      }
      if (prompts !== null) return null;
      let snapshot;
      try { snapshot = await getOneKeyStore().snapshot(); } catch { return null; }
      if (!sshAccess() || sig.aborted) return null;
      const oneKeyId = findPasswordBinding(snapshot, sshPasswordEndpoint(descriptor.remote, { username }));
      return oneKeyId
        ? getOneKeyStore().answers(oneKeyId, username, null, () => sshAccess() && !sig.aborted)
        : null;
    },
    oneKeyRejected: () => sshPasswordChoice?.clear(),
    onConnectionReady: (remote) => {
      if (!sshAccess()) throw new Error('SSH connection no longer owned');
      entry.remote = { ...remote };
    },
    onAuthSuccess: async (remote, choice) => {
      const owner = sshOwner;
      if (sessions.get(id) === entry) entry.remote = { ...remote };
      const passwordVault = createPasswordVault({
        store: getOneKeyStore(),
        owns: () => isOwnFrame(owner) && sessions.get(id) === entry,
      });
      let saved = null;
      try {
        if (choice?.kind === 'manual' && Buffer.isBuffer(choice.password)) {
          saved = await passwordVault.save(sshPasswordEndpoint(remote, choice), choice.password.toString('utf8'));
        } else if (choice?.kind === 'onekey' && typeof choice.oneKeyId === 'string') {
          saved = await passwordVault.bind(sshPasswordEndpoint(remote, choice), choice.oneKeyId);
        }
      } catch { /* safeStorage failure must not affect authentication */ }
      if (saved && sshOwner === owner && sshAccess()) sshPasswordChoice.useSaved(saved);
      if (sessions.get(id) === entry) sendToOwner(IPC.ONEKEY_PASSWORD_STATUS, id, { saved: Boolean(saved) });
    },
    revalidateSerial: async () => {
      if (!isOwnFrame(event)) throw new Error('Rejected sender');
      if (sessions.size >= MAX_SESSIONS) {
        throw new Error(`Session limit reached (${MAX_SESSIONS})`);
      }
      if (sessions.has(id)) throw new Error('Session id already exists');
    },
  });
  const { transport: child, canModem } = runtime;
  entry = { pty: child, webContentsId: senderId, remote: descriptor.remote || null, log: null,
    label: descriptor.label || null,
    autoShell: request.auto === true,
    serialEndpoint: descriptor.kind === 'serial' ? descriptor.label : null,
    serialTaps: descriptor.kind === 'serial' ? new Set() : null,
    serialPrompt: descriptor.kind === 'serial' ? createSerialPrompt() : null,
    decoder: runtime.decoder,
    encoding: runtime.encoding,
    canModem, kind: descriptor.kind, modem: null,
    builtinSsh: Boolean(descriptor.builtinSsh), sshStarting: Boolean(descriptor.builtinSsh),
    sshRecovering: false,
    agentControl: descriptor.builtinSsh ? 'ssh'
      : (descriptor.kind === 'local' && isWindowsPowerShellExecutable(descriptor.executable)
        ? 'powershell'
        : (descriptor.kind === 'serial' ? 'serial' : null)) };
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

  startAutoLog(id, entry);

  const emitText = (data) => {
    // Legacy codecs deliver raw bytes — decode before IPC and logging so
    // nothing downstream ever sees undecoded buffers.
    const text = entry.decoder ? entry.decoder.write(data) : data;
    if (!text) return;
    const serialToken = screenLock?.locked ? null : entry.serialPrompt?.feed(text);
    sendToOwner(IPC.SESSION_DATA, id, text, serialToken);
    if (entry.serialTaps && entry.serialTaps.size > 0) {
      for (const tap of [...entry.serialTaps]) {
        try { tap(text); } catch { /* tap failure must not disrupt terminal output */ }
      }
    }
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
  const installAutoZ = () => {
    if (!entry.canModem || entry.kind !== 'ssh' || entry.autoZ) return;
    const createEvent = event;
    entry.autoZ = createSshZmodem({
      write: (buf) => {
        const e = sessions.get(id);
        if (e !== entry || e.sshStarting || e.modem?.automatic !== true) return false;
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
      onOffer: (direction) => entry.sshStarting
        ? false : offerAutoZ(createEvent, entry, id, direction),
      onProgress: (ev) => progressAutoZ(entry, ev),
      onDone: (r) => doneAutoZ(entry, r),
    });
  };
  installAutoZ();

  child.onRecovery?.((recovering) => {
    if (sessions.get(id) !== entry) return;
    entry.sshStarting = recovering;
    entry.sshRecovering = recovering;
    if (recovering) {
      sshOwner = { sender: event.sender, senderFrame: event.senderFrame };
      for (const related of sessions.values()) {
        if (related.sudoLogs && related.sourceId === id) related.pty.kill();
      }
      abortSftpTransfer(entry.webContentsId, id);
      killScpForSession(id);
      const st = modemStates.get(entry.webContentsId);
      if (st?.entry === entry && (st.phase !== 'saving' || st.automatic)) {
        cancelModem(entry.webContentsId, st, 'SSH reconnecting');
      }
      entry.autoZ?.dispose();
      entry.autoZ = null;
      entry.decoder = entry.encoding ? makeDecoder(entry.encoding) : null;
      agentIpc.dropSession(id);
      installAutoZ();
    } else {
      for (const related of sessions.values()) {
        if (related.kind === 'logs' && related.sourceId === id) related.logSession?.sourceRecovered();
      }
    }
    agentIpc.notifyChanged();
    sendToOwner(IPC.SESSION_RECOVERY, id, recovering);
  });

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
        sendToOwner(IPC.SESSION_DATA, id, tail);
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
    sendToOwner(IPC.SESSION_EXIT, id, exitCode, signal ?? null);
    sessions.delete(id);
    closeLogSessionsForSource(id);
    entry.serialTaps?.clear();
    agentIpc.dropSession(id); // pending proposals die with their target
    stopLog(id, entry);
    killScpForSession(id);
  });

  if (descriptor.builtinSsh) {
    // Auth + host-key verification + shell open all happen under the live
    // entry; a lock, close, or replaced registration cancels the attempt.
    try {
      await child.start();
      if (!sshAccess()) throw new Error('SSH connection no longer owned');
      entry.sshStarting = child.recovering === true;
    } catch (err) {
      if (sessions.get(id) === entry) destroySession(id);
      throw err;
    }
  }
  return {
    id, label: descriptor.label, kind: descriptor.kind, pid: child.pid,
    recovering: child.recovering === true,
    canModem, agentControl: entry.agentControl,
  };
});

// Shared final encode + pty.write for plain-text session input. Kept as
// the single sink so scheduled/agent writes reuse the exact transport
// path without any extra injection, mirroring, or second shell.
function entryTextWrite(entry, data) {
  entry.serialPrompt?.reset();
  const payload = entry.encoding ? encodeText(data, entry.encoding) : data;
  return entry.pty.write(payload) !== false;
}

ipcMain.handle(IPC.SERIAL_PASSWORD, async (event, id, token, revision, entryId) => {
  if (!isOwnFrame(event)) throw new Error('Rejected sender');
  const entry = sessions.get(validateSessionId(id));
  if (!entry?.serialPrompt || entry.webContentsId !== event.sender.id) return false;
  return sendSerialPassword({
    prompt: entry.serialPrompt, token,
    owns: () => isOwnFrame(event) && sessions.get(id) === entry && !entry.modem && !entry.serialTaps.size,
    read: (current) => getOneKeyStore().reveal(revision, entryId, current),
    write: (data) => entryTextWrite(entry, data),
  });
});

registerSessionIpc({
  isOwnFrame,
  sessions,
  validateSessionId,
  entryTextWrite,
  cancelModem,
  destroySession,
  maxWriteBytes: MAX_WRITE_BYTES,
});

// Opt-in copy-on-select: own focused frame + bounded well-formed text.
ipcMain.handle(IPC.CLIPBOARD_COPY_SELECTION, async (event, text) => {
  if (!isOwnFrame(event) || (!mainWindow.isFocused() && !event.sender.isFocused())) {
    throw new Error('Rejected sender');
  }
  if (typeof text !== 'string' || !text.isWellFormed() || !text
    || Buffer.byteLength(text, 'utf8') > PASTE_CLIP_MAX_BYTES) {
    throw new Error('Invalid selection');
  }
  await clipboard.writeText(text);
  return true;
});

// Bounded clipboard read for the Paste dialog: own focused frame only,
// UTF-8 size prechecked before returning. Never persists clipboard data.
ipcMain.handle(IPC.CLIPBOARD_READ_PASTE, async (event) => {
  if (!isOwnFrame(event)) throw new Error('Rejected sender');
  // The read must originate from our own *focused* window — OS focus or a
  // focused own webContents. There is no visibility-only shortcut.
  if (!mainWindow.isFocused() && !event.sender.isFocused()) {
    throw new Error('Window not focused');
  }
  const text = await clipboard.readText();
  // Clipboard access is async; a lock or focus change invalidates the read.
  if (!isOwnFrame(event) || (!mainWindow.isFocused() && !event.sender.isFocused())) {
    throw new Error('Clipboard access expired');
  }
  if (typeof text !== 'string' || text.length === 0) return { text: '' };
  if (Buffer.byteLength(text, 'utf8') > PASTE_CLIP_MAX_BYTES) {
    return { tooLarge: true };
  }
  return { text };
});

const OPACITY_CHOICES = new Set([100, 95, 90, 80, 70, 60, 50]);
const PASTE_CLIP_MAX_BYTES = 24 * 1024;
ipcMain.handle(IPC.WINDOW_OPACITY, (event, percent) => {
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

ipcMain.handle(IPC.SEARCH_ONLINE, (event, key, query) => {
  if (!isOwnFrame(event)) throw new Error('Rejected sender');
  return shell.openExternal(makeSearchUrl(key, query));
});

ipcMain.handle(IPC.LOCK_STATE, (event) => {
  if (!ownsFrame(event)) throw new Error('Rejected sender');
  if (!screenLock) throw new Error('Screen lock unavailable');
  return screenLock.state();
});

ipcMain.handle(IPC.LOCK_APPLY, (event, action, current, next) => {
  if (!ownsFrame(event)) throw new Error('Rejected sender');
  if (!screenLock) throw new Error('Screen lock unavailable');
  const frame = event.senderFrame;
  const owns = () => ownsFrame(event) && event.senderFrame === frame;
  return screenLock.apply(action, current, next, owns);
});

ipcMain.handle(IPC.APP_VERSION, (event) => {
  if (!isOwnFrame(event)) throw new Error('Rejected sender');
  return app.getVersion();
});

const updateIpc = registerUpdateIpc({
  ipcMain, app, dialog, shell, isOwnFrame, getMainWindow: () => mainWindow,
});


// ---- built-in SSH: credential prompt + host-key confirmation ----
// One active credential prompt per window, pinned to the exact session id,
// sender frame, and reply token; only explicitly remembered passwords may be saved after authentication.
let sshPrompt = null;

function sshHostsDir() {
  return path.join(app.getPath('userData'), 'ssh-hosts.v1');
}

async function askSsh(
  event, id, challenge, signal, passwordChoice, ownsSession, allowOneKeys = true,
) {
  const live = () => isOwnFrame(event) && ownsSession() && !signal.aborted;
  if (!live() || sshPrompt) return null;
  const username = typeof challenge.passwordUsername === 'string'
    ? challenge.passwordUsername : null;
  const oneKeys = username !== null && allowOneKeys && passwordChoice
    ? await passwordChoice.list(username, signal) : [];
  if (!live() || sshPrompt) return null;
  return new Promise((resolve) => {
    const token = crypto.randomUUID();
    const oneKeyIds = new Set(oneKeys.map((key) => key.id));
    const finish = (reply) => {
      if (sshPrompt?.token !== token) return;
      sshPrompt = null;
      signal.removeEventListener('abort', abort);
      if (ownsFrame(event)) { try { event.sender.send(IPC.SSH_PROMPT_CLOSED, id, token); } catch {} }
      if (reply && username !== null && typeof reply.oneKeyId === 'string') {
        passwordChoice.choose(reply.oneKeyId, username, [...oneKeyIds], signal)
          .then((answers) => {
            if (answers) {
              resolve({
                kind: 'onekey', oneKeyId: reply.oneKeyId,
                answers, remember: reply.remember === true, username,
              });
              return;
            }
            if (!live()) { resolve(null); return; }
            passwordChoice.clear();
            askSsh(event, id, challenge, signal, passwordChoice, ownsSession, false)
              .then(resolve, () => resolve(null));
          }, () => {
            passwordChoice.clear();
            if (!live()) resolve(null);
            else askSsh(event, id, challenge, signal, passwordChoice, ownsSession, false)
              .then(resolve, () => resolve(null));
          });
        return;
      }
      if (reply && username !== null && Array.isArray(reply.answers)) {
        passwordChoice?.clear();
        resolve(reply);
        return;
      }
      if (reply && typeof reply.identityFile === 'string') {
        resolve(reply);
        return;
      }
      if (Array.isArray(reply) && username !== null) passwordChoice?.clear();
      resolve(reply);
    };
    const abort = () => finish(null);
    sshPrompt = {
      id, token, frame: event.senderFrame, count: challenge.prompts.length, finish,
      oneKeyIds, passwordUsername: username,
      username: challenge.username || username,
      allowedMethods: new Set(Array.isArray(challenge.authMethods) ? challenge.authMethods : []),
      replyMethods: new Set(Array.isArray(challenge.replyMethods) ? challenge.replyMethods : []),
      identityChoice: challenge.identityChoice === true,
      usernameChangeAllowed: challenge.usernameChangeAllowed === true,
    };
    signal.addEventListener('abort', abort, { once: true });
    try {
      event.sender.send(IPC.SSH_PROMPT, id, {
        token, ...challenge, ...(oneKeys.length ? { oneKeys } : {}),
      });
    } catch { abort(); }
  });
}

ipcMain.handle(IPC.SSH_REPLY, (event, id, token, answers) => {
  if (!isOwnFrame(event)) return false;
  const prompt = sshPrompt;
  if (!prompt || prompt.id !== id || prompt.token !== token || prompt.frame !== event.senderFrame) return false;
  if (answers !== null && !Array.isArray(answers)) {
    if (!answers || typeof answers !== 'object') return false;
    const keys = Object.keys(answers).sort().join(',');
    if (keys === 'oneKeyId,remember' && prompt.passwordUsername
        && prompt.replyMethods.has('password')
        && typeof answers.oneKeyId === 'string'
        && typeof answers.remember === 'boolean' && prompt.oneKeyIds.has(answers.oneKeyId)) {
      prompt.finish({ oneKeyId: answers.oneKeyId, remember: answers.remember });
      return true;
    }
    if (keys === 'answers,remember,username' && prompt.passwordUsername
        && prompt.replyMethods.has('password')
        && Array.isArray(answers.answers)
        && answers.answers.length === prompt.count && typeof answers.remember === 'boolean'
        && answers.answers.every((x) => typeof x === 'string'
          && Buffer.byteLength(x, 'utf8') <= 4096 && !/[\x00\r\n]/.test(x))) {
      let username;
      try { username = validateUsername(answers.username); } catch { return false; }
      if (!username) return false;
      if (!prompt.usernameChangeAllowed && username !== prompt.username) return false;
      prompt.finish({ username, answers: answers.answers, remember: answers.remember });
      return true;
    }
    if (keys === 'identityFile,username' && prompt.allowedMethods.has('publickey')
        && prompt.identityChoice && typeof answers.username === 'string'
        && typeof answers.identityFile === 'string') {
      let username;
      let identityFile;
      try {
        username = validateUsername(answers.username);
        identityFile = validateIdentityFile(answers.identityFile);
      } catch { return false; }
      if (!username) return false;
      if (!prompt.usernameChangeAllowed && username !== prompt.username) return false;
      prompt.finish({ username, identityFile });
      return true;
    }
    return false;
  }
  if (answers !== null && (!(prompt.replyMethods.has('keyboard-interactive')
      || prompt.replyMethods.has('passphrase')
      || prompt.replyMethods.has('sudo')
      || (prompt.replyMethods.has('password') && !prompt.passwordUsername))
    || !Array.isArray(answers) || answers.length !== prompt.count
    || answers.some(x => typeof x !== 'string' || Buffer.byteLength(x, 'utf8') > 4096 || /[\x00\r\n]/.test(x)))) return false;
  prompt.finish(answers);
  return true;
});

// First-contact host-key confirmation: native modal scoped to the same
// live session/frame/epoch; a lock or replaced session never pins.
async function confirmSshHost(event, id, peer, fingerprint, signal, kind = 'new', previous = null) {
  const live = () => isOwnFrame(event) && sessions.get(id) !== undefined && !signal.aborted;
  if (!live()) return false;
  const win = BrowserWindow.fromWebContents(event.sender);
  const endpointText = `${peer.user ? `${peer.user}@` : ''}${peer.host.includes(':') ? `[${peer.host}]` : peer.host}:${peer.port}`;
  const changed = kind === 'changed';
  const res = await dialog.showMessageBox(win, {
    type: 'warning',
    buttons: ['Cancel', changed ? 'Trust New Key' : 'Trust and Connect'],
    defaultId: 0,
    cancelId: 0,
    title: changed ? 'SSH Host Key Changed' : 'SSH Host Key',
    message: changed
      ? `WARNING: the SSH host key for ${endpointText} CHANGED`
      : `Verify the SSH host key for ${endpointText}`,
    detail: changed
      ? `The key differs from the one pinned for this server. This is expected after reinstalling or replacing the server, but it can also mean someone is intercepting the connection.\n\nNew fingerprint:\n${fingerprint}\n\nPreviously pinned:\n${previous || '(unreadable record)'}\n\nContinue only if you expected this change.`
      : `Compare this fingerprint with your server administrator before trusting it.\n\n${fingerprint}`,
    noLink: true,
    signal,
  });
  return res.response === 1 && live();
}

// ---- SFTP transfer jobs (dock) ----
// SFTP jobs are exclusive per window. Each job opens its own disposable
// destination and busy slot; the job owns a separate, disposable channel.
const sftpTransfers = new Map(); // wcId -> live job state

let logsIpc = null;
const agentIpc = registerAgentIpc({
  isOwnFrame,
  sessions,
  getMainWindow: () => mainWindow,
  getScreenLock: () => screenLock,
  sftpTransfers,
  entryTextWrite,
  getQuickBarStore: storageIpc.getQuickBarStore,
  getHighlightStore: highlightIpc.getHighlightStore,
  getAgentPrefsFile: () => path.join(app.getPath('userData'), 'agent-prefs.v1.json'),
  logOpen: (entry, id) => logsIpc?.requestOpen(entry, id)
    || { ok: false, error: 'Log Viewer is unavailable' },
  logApps: (entry) => logsIpc?.agentApps(entry)
    || { ok: false, error: 'Log Viewer is unavailable' },
  logFilter: (entry, filter) => logsIpc?.agentFilter(entry, filter)
    || { ok: false, error: 'Log Viewer is unavailable' },
  logPause: (entry, paused) => logsIpc?.agentPause(entry, paused)
    || { ok: false, error: 'Log Viewer is unavailable' },
  logRead: (entry, query) => logsIpc?.agentRead(entry, query)
    || { ok: false, error: 'Log Viewer is unavailable' },
  logNotes: (entry, set) => logsIpc?.agentNotes(entry, set)
    || { ok: false, error: 'Log notes are unavailable' },
  logNotesEdit: (entry, operation) => logsIpc?.agentNotesEdit(entry, operation)
    || { ok: false, error: 'Log notes are unavailable' },
  revokeLogTickets: (id) => logsIpc?.revokeTicketsFor(id),
});

function logEndpoint(entry) {
  if (typeof entry?.offlineEndpoint === 'string' && entry.offlineEndpoint) return entry.offlineEndpoint;
  const remote = entry?.remote;
  if (!remote || typeof remote.host !== 'string' || !remote.host) return entry?.sourceId || '';
  const host = remote.host.includes(':') ? `[${remote.host}]` : remote.host;
  const port = Number.isInteger(remote.port) ? remote.port : Number(remote.port);
  return `${remote.user ? `${remote.user}@` : ''}${host}:${Number.isInteger(port) && port > 0 ? port : 22}`;
}

async function createLogEntry(id, sourceId, sourceEntry, {
  inheritedEpoch = null, sudoSource = null, sudoOwner = null, customCommand = null, defaultApp = '',
} = {}) {
  if (sessions.size >= MAX_SESSIONS || sessions.has(id)
      || sessions.get(sourceId) !== sourceEntry || sourceEntry.kind !== 'ssh'
      || sourceEntry.builtinSsh !== true || sourceEntry.sshStarting === true
      || typeof sourceEntry.pty?.openExec !== 'function') {
    throw new Error('Log Viewer requires a live built-in SSH session');
  }
  let entry;
  const endpoint = logEndpoint(sourceEntry);
  const ownsSudo = () => isOwnFrame(sudoOwner) && sessions.get(id) === entry
    && sessions.get(sourceId) === sourceEntry && !sourceEntry.sshStarting
    && (mainWindow.isFocused() || sudoOwner.sender.isFocused());
  const sudo = sudoSource === null ? null : createSudoLogRequest(sudoSource, {
    owns: ownsSudo,
    ask: (signal) => askSsh(sudoOwner, id, {
      endpoint, logSudo: true, replyMethods: ['sudo'],
      instruction: 'Enter the remote account sudo password to read logs. It will not be saved.',
      prompts: [{ text: 'sudo password', echo: false }],
    }, signal, null, ownsSudo, false),
  });
  const feed = createLogSession({
    openExec: (command, signal) => sourceEntry.pty.openExec(command, signal),
    extendMatch: logsIpc?.matchAnnotations(endpoint) || null,
    sourceAlive: () => sessions.get(sourceId) === sourceEntry,
    sudo,
    customCommand,
    defaultApp,
    onExit: (exitCode, signal) => {
      if (sessions.get(id) !== entry) return;
      const win = mainWindow;
      if (win && !win.isDestroyed() && win.webContents.id === entry.webContentsId) {
        try { win.webContents.send(IPC.SESSION_EXIT, id, exitCode, signal); } catch { /* gone */ }
      }
      sessions.delete(id);
      agentIpc.dropSession(id);
      agentIpc.notifyChanged();
    },
  });
  entry = {
    id,
    pty: feed,
    logSession: feed,
    webContentsId: mainWindow.webContents.id,
    remote: sourceEntry.remote ? { ...sourceEntry.remote } : null,
    label: `${sudo ? 'Logs (sudo)' : customCommand ? 'Logs (cmd)' : 'Logs'}: ${sourceEntry.label || endpoint || 'SSH'}`,
    kind: 'logs',
    agentControl: 'logs',
    builtinSsh: false,
    sourceId,
    sudoLogs: Boolean(sudo),
    sshStarting: false,
    modem: null,
    canModem: false,
    log: null,
  };
  if (!sudo && !customCommand && inheritedEpoch !== null) entry.agentInspectEpoch = inheritedEpoch;
  sessions.set(id, entry);
  agentIpc.notifyChanged();
  return entry;
}

async function pickOfflineLogFile(win) {
  const res = await dialog.showOpenDialog(win, {
    title: 'Import Offline Log',
    properties: ['openFile'],
    filters: [
      { name: 'Log files', extensions: ['log', 'txt', 'json', 'jsonl', 'ndjson', 'out', 'syslog'] },
      { name: 'All files', extensions: ['*'] },
    ],
  });
  return res.canceled || !res.filePaths?.[0] ? null : res.filePaths[0];
}

async function createOfflineLogEntry(id, { filePath, name }) {
  if (sessions.size >= MAX_SESSIONS || sessions.has(id)) throw new Error('Session limit reached or id already exists');
  const endpoint = 'offline';
  const defaultApp = sanitizeDefaultApp(path.parse(name).name);
  let entry;
  const feed = createLogSession({
    offline: {
      name,
      defaultApp,
      async openStream() {
        const st = await fsp.stat(filePath);
        if (!st.isFile()) throw new Error('Selected path is not a regular file');
        const truncated = st.size > MAX_OFFLINE_BYTES;
        const start = truncated ? st.size - MAX_OFFLINE_BYTES : 0;
        return { stream: fs.createReadStream(filePath, { start }), truncated };
      },
    },
    extendMatch: logsIpc?.matchAnnotations(endpoint) || null,
    onExit: (exitCode, signal) => {
      if (sessions.get(id) !== entry) return;
      const win = mainWindow;
      if (win && !win.isDestroyed() && win.webContents.id === entry.webContentsId) {
        try { win.webContents.send(IPC.SESSION_EXIT, id, exitCode, signal); } catch { /* gone */ }
      }
      sessions.delete(id);
      agentIpc.dropSession(id);
      agentIpc.notifyChanged();
    },
  });
  entry = {
    id,
    pty: feed,
    logSession: feed,
    webContentsId: mainWindow.webContents.id,
    kind: 'logs',
    agentControl: 'logs',
    builtinSsh: false,
    sourceId: null,
    remote: null,
    offlineEndpoint: endpoint,
    label: `Logs: ${name}`,
    sshStarting: false,
    modem: null,
    canModem: false,
    log: null,
  };
  sessions.set(id, entry);
  agentIpc.notifyChanged();
  return entry;
}

logsIpc = registerLogsIpc({
  isOwnFrame,
  sessions,
  validateSessionId,
  maxSessions: MAX_SESSIONS,
  getMainWindow: () => mainWindow,
  getScreenLock: () => screenLock,
  isTakeover: (id, entry) => agentIpc.hasTakeover(id, entry),
  agentEpoch: () => agentIpc.epoch(),
  createEntry: createLogEntry,
  pickOfflineFile: pickOfflineLogFile,
  createOfflineEntry: createOfflineLogEntry,
  getEndpoint: logEndpoint,
});

function abortSftpTransfer(wcId, sessionId = null) {
  const st = sftpTransfers.get(wcId);
  if (!st || (sessionId !== null && st.id !== sessionId)) return false;
  st.abort.abort();
  st.client?.disconnect();
  return true;
}

registerTransferIpc({
  isOwnFrame,
  validateSessionId,
  sftpTransfers,
  abortSftpTransfer,
  handleFileDrop,
  modemStates,
  chooseZ,
  cancelModem,
  validZPolicy,
  lockEpoch: () => lockEpoch,
});



function transferSend(event, payload) {
  if (!isOwnFrame(event)) return;
  try { event.sender.send(IPC.SFTP_TRANSFER_STATE, payload); } catch { /* gone */ }
}

async function runSftpTransfer(event, id, entry, direction, run) {
  const wcId = event.sender.id;
  if (!isOwnFrame(event) || !entry || sessions.get(id) !== entry
    || entry.webContentsId !== wcId || entry.sshStarting) {
    throw new Error('Session is not ready');
  }
  if (sftpTransfers.has(wcId)) throw new Error('A file transfer is already in progress');
  const verb = direction === 'upload' ? 'Upload' : 'Download';
  const st = { id, entry, direction, token: crypto.randomUUID(), abort: new AbortController(),
    client: null, cwd: null,
    display: { phase: 'waiting', text: `Preparing ${direction}...`, cancelable: true },
    mayLeavePartial: false };
  sftpTransfers.set(wcId, st);
  const startedAt = Date.now();
  const endpoint = sshEndpoint(entry.remote);
  const check = () => {
    if (!isOwnFrame(event) || sessions.get(id) !== entry
      || sftpTransfers.get(wcId) !== st || st.abort.signal.aborted || entry.sshStarting) {
      throw new Error(`${verb} canceled`);
    }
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
    // Confirmed counters land in the RAM snapshot immediately — the DOM
    // event below stays throttled, but inspect never sees a stale zero.
    // The first real byte ack always renders even inside a throttle window.
    const firstBytes = bytes > 0 && !(st.display.bytes > 0);
    st.display.bytes = Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : 0;
    st.display.total = Number.isSafeInteger(total) && total >= 0 ? total : null;
    const now = performance.now();
    if (!firstBytes && now - lastTick < 100) return;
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

async function runZmodemDropUpload(event, id, entry, paths) {
  const wcId = event.sender.id;
  return runSftpTransfer(event, id, entry, 'upload', async (job) => {
    const { files, totalBytes } = await prepareZmodemFiles(paths, job.check);
    job.check();
    const names = files.slice(0, 8).map((file) => file.name).join(', ');
    const res = await dialog.showMessageBox(BrowserWindow.fromWebContents(event.sender), {
      type: 'question', buttons: ['Cancel', 'Run rz and upload'], defaultId: 0, cancelId: 0,
      title: 'ZMODEM upload', noLink: true, signal: job.abort.signal,
      message: `Upload ${files.length} file(s) to ${sshEndpoint(entry.remote)}?`,
      detail: `${names}${files.length > 8 ? ', …' : ''}\n\nHarbor will type "rz" and press Enter in this terminal. Confirm only at an empty shell prompt in the destination directory. Existing files are skipped.`,
    });
    job.check();
    if (res.response !== 1) return { canceled: true };
    if (entry.modem || modemStates.has(wcId)) throw new Error('A transfer is already active');

    let completedBytes = 0;
    let uploadBytes = totalBytes;
    const completion = Promise.withResolvers();
    const drop = {
      files,
      resolve: completion.resolve,
      progress(ev) {
        if (ev.skipped) uploadBytes -= ev.of;
        if (!Number.isFinite(ev.sent)) return;
        job.mayLeavePartial = true;
        const bytes = completedBytes + ev.sent;
        if (ev.count !== undefined) completedBytes = bytes;
        job.progress(`Uploading ${ev.file} via ZMODEM...`, bytes, uploadBytes);
      },
    };
    // Reserve the same modem slot as a manual rz before sending any input.
    const transfer = startAutoZ(event, entry, id, 'send', drop);
    job.update({ text: 'Waiting for rz in the terminal...', bytes: 0, total: totalBytes });
    job.abort.signal.addEventListener('abort', () => cancelModem(wcId, transfer, 'canceled'), { once: true });
    transfer.timer = setTimeout(() => {
      cancelModem(wcId, transfer, 'No ZMODEM response. Check that rz is installed and the shell is ready.');
    }, 15000);
    try {
      if (!entryTextWrite(entry, 'rz\r')) throw new Error('Could not start rz');
    } catch (err) {
      cancelModem(wcId, transfer, zReason(err));
    }
    const result = await completion.promise;
    if (!result.ok) {
      if (result.error === 'canceled') return { canceled: true };
      throw new Error(result.error || 'ZMODEM transfer failed');
    }
    const skipped = result.skipped ? `, ${result.skipped} skipped` : '';
    return { text: `Uploaded ${result.count}/${files.length} file(s)${skipped}, ${result.sent} bytes via ZMODEM.`,
      bytes: result.sent, warning: result.warning };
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
    if (surface !== 'pane') {
      report({ text: 'Unknown drop target.' });
      return;
    }
    if (!Array.isArray(paths) || paths.length === 0 || paths.length > tf.DROP_MAX_FILES) {
      report({ text: `Drop needs 1-${tf.DROP_MAX_FILES} files or folders.` });
      return;
    }
    // A pending rz offer on THIS exact session claims a pane drop as the
    // ZMODEM send consent — the SFTP slot is never touched.
    const zs = modemStates.get(wcId);
    if (zs?.automatic && zs.entry === entry && entry.modem === zs) {
      if (zs.direction === 'send' && zs.phase === 'offer' && !zs.busy) {
        // A waiting `rz` takes files only — folders stay SFTP-only.
        // Rejecting must NOT consume or cancel the live offer.
        zs.busy = true;
        try {
          for (const p of paths) {
            const lst = await fsp.lstat(p).catch(() => null);
            if (!lst || !lst.isFile()) {
              report({ text: 'ZMODEM sends regular files only. Use an explicit SFTP session to upload folders.' });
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
        report({ text: zs.drop ? 'A file transfer is already in progress' : 'ZMODEM transfer is not accepting a drop.' });
      }
      return;
    }
    if (entry.kind === 'ssh') {
      if (!entry.autoZ) {
        report({ text: 'ZMODEM needs a binary SSH terminal. Choose Built-in SSH.' });
        return;
      }
      await runZmodemDropUpload(event, id, entry, paths);
      return;
    }
    await runSftpTransfer(event, id, entry, 'upload', async (st) => {
      await st.open();
      st.cwd = await st.client.realpath('.');
      st.check();
      const plan = await planSftpDrop(paths, st.check);
      st.check();
      const names = plan.items.slice(0, 8)
        .map((x) => JSON.stringify(x.parts.join('/')).slice(0, 140)).join(', ');
      st.update({ text: 'Confirm upload destination...', bytes: 0, total: plan.total });
      if (!await confirmSftpUpload(event, st,
        `Upload ${plan.fileCount} file(s) and ${plan.dirCount} folder(s) to ${sshEndpoint(entry.remote)}?`,
        `${names}${plan.items.length > 8 ? ', …' : ''}`)) return { canceled: true };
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
        bytes: result.bytes };
    });
  } catch (err) {
    report({ text: `Upload rejected: ${String(err?.message || 'Transfer failed').slice(0, 180)}` });
  }
}

ipcMain.handle(IPC.SERIAL_LIST, async (event) => {
  if (!isOwnFrame(event)) throw new Error('Rejected sender');
  const ports = await SerialPort.list();
  return ports
    .map((p) => p.path)
    .filter((p) => {
      try { validateSerialPath(p); return true; } catch { return false; }
    })
    .map((p) => ({ path: p }));
});

const WIN_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
function safeSaveName(name) {
  if (/^[A-Za-z]:/.test(name) || name.includes(':') || WIN_RESERVED.test(name)) {
    return 'download';
  }
  return name;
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

// ---- manual session output logging ----
// One log per session, file created exclusively at a native-picked path,
// output-only (child stdout, captured after enable — never typed input).

function notifyLog(id, entry, payload) {
  // Same owner re-check as session events.
  if (sessions.get(id) !== entry) return;
  const win = mainWindow;
  if (!win || win.isDestroyed() || win.webContents.id !== entry.webContentsId) return;
  try { win.webContents.send(IPC.SESSION_LOGSTATE, id, payload); } catch { /* gone */ }
}

function stopLog(id, entry, reason) {
  if (!entry || !entry.log) return;
  const log = entry.log;
  entry.log = null;
  entry.autoLogging = false;
  log.close(); // graceful: drains accepted bytes, then closes the fd
  pendingLogCloses.add(log.settled);
  log.settled.finally(() => pendingLogCloses.delete(log.settled));
  if (reason) notifyLog(id, entry, { state: 'stopped', reason });
}

ipcMain.handle(IPC.SESSION_LOG, async (event, id, action) => {
  if (!isOwnFrame(event)) throw new Error('Rejected sender');
  validateSessionId(id);
  if (action !== 'start' && action !== 'stop') {
    throw new Error(`Unknown log action: ${JSON.stringify(action)}`);
  }
  const entry = sessions.get(id);
  if (!entry || entry.webContentsId !== event.sender.id) {
    throw new Error('Not a live session of this window');
  }
  if (entry.kind === 'logs') return { ok: false, error: 'Log Viewer sessions cannot be recorded as terminal logs' };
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
  const log = createTimestampedLog(pick.filePath, {
    onError: (err) => { if (entry.log === log) stopLog(id, entry, `write failed: ${err.message}`); },
  });
  entry.log = log;
  notifyLog(id, entry, { state: 'started' });
  return { canceled: false, started: true };
}

function openAutoLog(id, entry, settings) {
  verifyLogDirectory(settings);
  const file = path.join(settings.directory, autoLogFileName(new Date(), crypto.randomUUID()));
  const log = createTimestampedLog(file, {
    onError: (err) => { if (entry.log === log) stopLog(id, entry, `auto-log failed: ${err.message}`); },
  });
  return log;
}

function attachAutoLog(id, entry, log) {
  entry.log = log;
  entry.autoLogging = true;
  notifyLog(id, entry, { state: 'started', auto: true });
}

function startAutoLog(id, entry) {
  if (!autoLog.enabled || entry.autoShell || entry.log || entry.logStarting) return;
  try {
    attachAutoLog(id, entry, openAutoLog(id, entry, autoLog));
  } catch (err) {
    notifyLog(id, entry, { state: 'stopped', reason: `auto-log file could not be created: ${err.message}` });
  }
}

// Only native dialogs grant a directory. Recheck the pin before each new file.
ipcMain.handle(IPC.SESSION_AUTO_LOG, async (event, action) => {
  if (!isOwnFrame(event)) throw new Error('Rejected sender');
  if (action === 'status') return { enabled: autoLog.enabled, directory: autoLog.directory ?? null };
  if (action !== 'configure') throw new Error('Unknown auto-log action');
  if (autoLogBusy) throw new Error('Auto-logging setup already in progress');
  autoLogBusy = true;
  try {
    const win = BrowserWindow.fromWebContents(event.sender);
    const { enabled, directory } = autoLog;
    const buttons = ['Cancel', 'Choose folder…'];
    if (directory) buttons.push(enabled ? 'Disable' : 'Enable');
    const { response } = await dialog.showMessageBox(win, {
      type: 'warning', buttons, defaultId: 0, cancelId: 0, noLink: true,
      title: 'Automatic session logging',
      message: `Auto-logging is ${enabled ? 'on' : 'off'}`,
      detail: `${directory ? 'Folder: ' + directory + '\n\n' : ''}Choose a folder to enable logging for open and future sessions, including after restart. The startup shell is excluded. Each file holds up to 16 MiB of output, which may include echoed passwords. Choose a private folder.`,
    });
    if (!isOwnFrame(event) || response === 0) return { canceled: true };
    let next = { ...autoLog, enabled: !enabled };
    if (response === 1) {
      const pick = await dialog.showOpenDialog(win, {
        title: 'Choose auto-log folder', defaultPath: directory,
        properties: ['openDirectory', 'createDirectory'],
      });
      if (!isOwnFrame(event) || pick.canceled || !pick.filePaths?.length) return { canceled: true };
      next = { enabled: true, ...pinLogDirectory(pick.filePaths[0]) };
    }
    // Open the actual replacement logs before releasing any current files.
    const replacements = [];
    try {
      if (next.enabled) {
        verifyLogDirectory(next);
        fs.accessSync(next.directory, fs.constants.W_OK);
      }
      for (const [id, entry] of sessions.entries()) {
        if (entry.webContentsId !== event.sender.id || entry.autoShell || entry.logStarting) continue;
        if (entry.log && !entry.autoLogging) continue;
        const log = next.enabled ? openAutoLog(id, entry, next) : null;
        replacements.push({ id, entry, log });
      }
      saveAutoLog(autoLogFile, next);
    } catch (err) {
      for (const { log } of replacements) log?.close();
      throw err;
    }
    autoLog = next;
    for (const { id, entry, log } of replacements) {
      if (entry.autoLogging) stopLog(id, entry, 'auto-logging settings changed');
      if (log) attachAutoLog(id, entry, log);
    }
    return { enabled: next.enabled, directory: next.directory };
  } finally {
    autoLogBusy = false;
  }
});

// ---- legacy SCP single-file transfer, pinned to a live SSH/SFTP tab ----
// The renderer sends action + session id + a strictly validated remote
// path only; all local paths come from native pickers and all transfer
// bytes flow through scp-client's structured wire protocol.
ipcMain.handle(IPC.SFTP_TRANSFER, async (event, sessionId, action, remotePath) => {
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
  if (entry.sshStarting) throw new Error('SSH session is not connected');
  const remote = entry.remote; // normalized at session:create — never renderer input
  const wcId = event.sender.id;
  if (scpStates.has(wcId)) throw new Error('An SCP transfer is already in progress');
  const ac = new AbortController();
  const state = { sessionId, kill: () => ac.abort() };
  scpStates.set(wcId, state);
  const stillMine = () => isOwnFrame(event)
    && !ac.signal.aborted && !entry.sshStarting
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
  st.drop?.resolve(result);
  if (st.timer) clearInterval(st.timer);
  releaseModemWire(st);
  if (modemStates.get(wcId) === st) modemStates.delete(wcId);
  if (st.automatic) {
    // Auto-ZMODEM reports on its own channel, and only while the captured
    // lock epoch still matches — a locked window clears its bar locally.
    if (!st.notified && st.epoch === lockEpoch) {
      st.notified = true;
      modemSendToOwner(st, IPC.ZMODEM_STATE, {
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
    modemSendToOwner(st, IPC.MODEM_DONE, st.sessionId, {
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

async function pickSaveTarget(win, options = {}, ownsGrant = () => true) {
  const res = await dialog.showSaveDialog(win, options);
  if (!ownsGrant()) throw new Error('Save grant expired');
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
// right before open. A short or failed write leaves the destination in place
// because it may not be ours to remove.
async function savePickedFile(target, data, ownsGrant) {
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

registerOutlineExportIpc({
  ipcMain,
  isOwnFrame,
  getMainWindow: () => mainWindow,
  pickSaveTarget,
  savePickedFile,
});

ipcMain.handle(IPC.MODEM_START, async (event, id, protocol, direction) => {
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
  if (entry.builtinSsh && entry.sshStarting) throw new Error('SSH session is not connected');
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
    && modemStates.get(wcId) === st && sessions.get(id) === entry
    && !(entry.builtinSsh && entry.sshStarting);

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
      const target = await pickSaveTarget(win);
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
      savePickedFile(st.saveTarget, buf,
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
        modemSendToOwner(st, IPC.MODEM_PROGRESS, id, ev);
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
  agentIpc.abortRuns(id);
  resetModemDecoder(entry, (tail) => {
    modemSendToOwner(st, IPC.SESSION_DATA, id, tail);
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
    && !(st.entry.builtinSsh && st.entry.sshStarting)
    && modemStates.get(st.webContentsId) === st
    && !st.finished);
}

function offerAutoZ(createEvent, entry, id, direction) {
  if (!ownsFrame(createEvent) || !screenLock || screenLock.state().locked) return false;
  const pending = entry.modem;
  if (pending?.phase === 'waiting-rz' && offerOpen(pending)) {
    if (direction !== 'send') {
      finishModem(entry.webContentsId, pending, { ok: false, error: 'Expected remote rz' });
      return false;
    }
    clearTimeout(pending.timer);
    pending.phase = 'wire';
    // The scanner installs its wire after onOffer returns.
    queueMicrotask(() => {
      if (!offerOpen(pending)) return;
      if (!entry.autoZ?.send(pending.drop.files, 'skip')) {
        cancelModem(entry.webContentsId, pending, 'ZMODEM offer expired');
      }
    });
    return true;
  }
  if (sessions.get(id) !== entry || entry.modem || modemStates.has(entry.webContentsId)) return false;
  startAutoZ(createEvent, entry, id, direction);
  return true;
}

function startAutoZ(createEvent, entry, id, direction, drop) {
  const wcId = createEvent.sender.id;
  const st = {
    automatic: true, protocol: 'zmodem', entry, sessionId: id,
    webContentsId: wcId, token: crypto.randomUUID(), epoch: lockEpoch,
    owner: createEvent.senderFrame, direction, drop,
    phase: drop ? 'waiting-rz' : 'offer', busy: false,
    lastProgress: -Infinity, lastCancelKey: 0,
    finished: false, notified: false, cancelReason: null,
    codec: null, timer: null,
  };
  modemStates.set(wcId, st);
  entry.modem = st; // occupies the slot; onData routes bytes to autoZ
  resetModemDecoder(entry, (tail) => {
    modemSendToOwner(st, IPC.SESSION_DATA, id, tail);
    if (entry.log) entry.log.write(tail);
  });
  modemSendToOwner(st, IPC.ZMODEM_STATE, {
    token: st.token, sessionId: id, direction, phase: 'offer',
    endpoint: sshEndpoint(entry.remote), directDrop: Boolean(drop),
  });
  return st;
}

function progressAutoZ(entry, ev) {
  const st = modemStates.get(entry.webContentsId);
  if (!st?.automatic || st.entry !== entry) return;
  if (st.drop) return st.drop.progress(ev);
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
  modemSendToOwner(st, IPC.ZMODEM_STATE, {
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
    updateIpc.cancel();
    const wcId = mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents.id : null;
    if (wcId !== null) {
      const st = modemStates.get(wcId);
      if (st && (st.phase !== 'saving' || st.automatic)) {
        cancelModem(wcId, st, 'window locked');
      }
      killScpFor(wcId);
      abortSftpTransfer(wcId);
    }
    // Pending or recovering built-in SSH connections must not outlive the lock;
    // already-established shells otherwise keep running.
    for (const [id2, entry2] of [...sessions.entries()]) {
      entry2.serialPrompt?.reset();
      if (entry2.sudoLogs) entry2.pty.kill();
      if (entry2.builtinSsh && entry2.sshStarting) {
        if (entry2.sshRecovering) entry2.pty.kill();
        destroySession(id2);
      }
    }
    if (sshPrompt) { try { sshPrompt.finish(null); } catch { /* gone */ } }
    // The agent bridge never outlives a lock: synchronous cut-off now,
    // no stale descriptor, no pending proposals.
    agentIpc.disableSync();
    agentIpc.notifyChanged();
  } else {
    void agentIpc.restoreAfterUnlock();
    logsIpc?.refreshAll();
    logsIpc?.notifyNotesChanged();
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    try {
      if (process.platform === 'darwin' || process.platform === 'win32') {
        mainWindow.setOpacity(state.locked ? 1 : windowOpacity);
      }
      const wc = mainWindow.webContents;
      if (wc && !wc.isDestroyed()) wc.send(IPC.LOCK_CHANGED, state);
    } catch { /* renderer gone */ }
  }
}

app.whenReady().then(async () => {
  autoLogFile = path.join(app.getPath('userData'), 'auto-log.v1.json');
  autoLog = readAutoLog(autoLogFile);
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
  else void agentIpc.enable();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
      if (!screenLock || !screenLock.state().locked) void agentIpc.restoreAfterUnlock();
    }
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

const killAll = () => {
  updateIpc.cancel();
  for (const wcId of [...scpStates.keys()]) killScpFor(wcId);
  for (const id of [...sessions.keys()]) destroySession(id);
  logsIpc?.close();
  agentIpc.clearPending();
  agentIpc.disableSync();
  highlightIpc.close();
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
