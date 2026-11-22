'use strict';

const { app, BrowserWindow, Menu, clipboard, dialog, ipcMain, session, shell, powerMonitor } = require('electron');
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
const { makeSearchUrl } = require('./online-search.cjs');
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
  stopLog(id, entry);
  killScpForSession(id);
  for (const [wcId, st] of [...modemStates]) {
    // 'saving' outlives the session: the validated buffer still lands on
    // disk even though the wire is gone.
    if (st.sessionId === id && st.phase !== 'saving') {
      cancelModem(wcId, st, 'session closed');
    }
  }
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
  });
  wc.on('destroyed', () => {
    destroySessionsFor(wcId);
    if (autoLog?.webContentsId === wcId) dropAutoLog();
    filerStates.delete(wcId);
    disconnectRemote(wcId);
    killScpFor(wcId);
    cancelModem(wcId, null, 'window destroyed');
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
  const binaryPty = Boolean(descriptor.executable)
    && process.platform !== 'win32' && MODEM_PTY_KINDS.has(descriptor.kind);
  const useCodec = (Boolean(descriptor.executable)
    && descriptor.encoding !== undefined && descriptor.encoding !== 'utf8')
    || binaryPty;
  let child;
  if (descriptor.executable) {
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
    decoder: useCodec ? makeDecoder(descriptor.encoding || 'utf8') : null,
    encoding: useCodec ? (descriptor.encoding || 'utf8') : null,
    canModem, kind: descriptor.kind, modem: null };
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

  child.onData((data) => {
    // An active modem transfer intercepts raw bytes before text decoding
    // AND before output logging — protocol bytes are never logged as text.
    if (entry.modem) {
      feedModem(entry.modem, Buffer.isBuffer(data) ? data : Buffer.from(data));
      return;
    }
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
  });
  child.onExit(({ exitCode, signal }) => {
    if (sessions.get(id) !== entry) return; // stale event; entry already replaced/closed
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
      if (st && st.entry === entry && st.phase !== 'saving') {
        finishModem(entry.webContentsId, st, { ok: false, error: 'session exited' });
      }
      entry.modem = null;
    }
    sendToOwner('session:exit', id, exitCode, signal ?? null);
    sessions.delete(id);
    stopLog(id, entry);
    disconnectRemoteForSession(id);
    killScpForSession(id);
  });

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
  // independently of whatever the renderer believes is active.
  if (entry.modem) return false;
  // Charset-encode typed input for legacy transports; adapters report false
  // only when the write could not be accepted (closed port/process).
  const payload = entry.encoding ? encodeText(data, entry.encoding) : data;
  return entry.pty.write(payload) !== false;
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

// OneKey SSH identity picker: native open-file dialog, returns a validated
// path only — key contents are never read by Harbor.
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
  if (!state) throw new Error('No remote connection');
  if (state.busy) throw new Error('Remote browser busy');
  state.busy = true;
  return state;
}
function remoteRelease(wcId, state) {
  if (remoteStates.get(wcId) === state) state.busy = false;
}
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
  try { state.client.disconnect(); } catch { /* gone */ }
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

function remoteListing(state) {
  return { cwd: state.cwd, crumbs: remoteCrumbs(state.cwd), atRoot: state.cwd === '/' };
}

ipcMain.handle('sftp:connect', async (event, sessionId) => {
  if (!isOwnFrame(event)) throw new Error('Rejected sender');
  validateSessionId(sessionId);
  const entry = sessions.get(sessionId);
  if (!entry || entry.webContentsId !== event.sender.id) {
    throw new Error('Not a live session of this window');
  }
  if (!entry.remote) throw new Error('Remote browsing requires an SSH or SFTP session');
  const remote = { ...entry.remote }; // normalized at session:create only
  const wcId = event.sender.id;
  disconnectRemote(wcId); // at most one browser per window
  // busy until the handshake + initial realpath settle, so no operation can
  // run against a half-open browser.
  const state = {
    client: sftp.createSftpClient(remote),
    remote, cwd: null, sessionId, busy: true,
  };
  remoteStates.set(wcId, state);
  const run = (async () => {
    await state.client.init();
    const cwd = await state.client.realpath('.');
    assertRemoteCurrent(event, state);
    state.cwd = cwd;
    state.busy = false;
    return { ...remoteListing(state) };
  })();
  try {
    return await run;
  } catch (err) {
    // Only tear down if this attempt is still the live browser — a newer
    // connect that replaced us must survive our failure.
    if (remoteStates.get(wcId) === state) disconnectRemote(wcId);
    const tail = state.client.stderrText;
    if (tail) throw new Error(`${err.message} — ${tail.trim()}`);
    throw err;
  }
});

ipcMain.handle('sftp:disconnect', (event) => {
  if (!isOwnFrame(event)) throw new Error('Rejected sender');
  disconnectRemote(event.sender.id);
  return true;
});

ipcMain.handle('sftp:nav', async (event, action, name) => {
  if (!isOwnFrame(event)) throw new Error('Rejected sender');
  if (action === 'enter') sftp.validateRemoteName(name); // sync, pre-enqueue
  else if (action !== 'up' && action !== 'refresh') {
    throw new Error(`Unknown sftp nav action: ${JSON.stringify(action)}`);
  }
  return remoteRun(event.sender.id, async (state) => {
    const candidate = { ...state };
    if (action === 'enter') {
      candidate.cwd = candidate.cwd === '/' ? `/${name}` : `${candidate.cwd}/${name}`;
      const attrs = await state.client.lstat(candidate.cwd);
      if (attrs.kind === 'link') throw new Error('Refusing remote symlink');
      if (attrs.kind !== 'dir') throw new Error('Not a remote directory');
    } else if (action === 'up') {
      const parent = candidate.cwd === '/' ? '/' : (require('node:path').posix.dirname(candidate.cwd) || '/');
      candidate.cwd = parent;
    }
    const { entries, truncated } = await state.client.listDir(candidate.cwd);
    assertRemoteCurrent(event, state);
    state.cwd = candidate.cwd;
    return { ...remoteListing(state), entries, truncated };
  });
});

ipcMain.handle('sftp:upload', async (event) => {
  if (!isOwnFrame(event)) throw new Error('Rejected sender');
  // Acquire the browser slot before the native picker so no other remote
  // op can interleave while the dialog is open.
  const wcId = event.sender.id;
  const state = remoteAcquire(wcId);
  try {
    const res = await dialog.showOpenDialog(mainWindow, {
      properties: ['openFile'],
    });
    if (res.canceled || !res.filePaths || res.filePaths.length === 0) {
      return { canceled: true };
    }
    const localPath = res.filePaths[0];
    assertRemoteCurrent(event, state);

    // Open read-only; confirm a regular file and bound the actual read —
    // a sparse/growing file can't overflow the cap via a stale stat size.
    const fh = await fsp.open(localPath, 'r');
    let data;
    try {
      const st = await fh.stat();
      if (!st.isFile()) throw new Error('Selection is not a regular file');
      if (st.size > sftp.MAX_FILE) {
        throw new Error(`File exceeds ${sftp.MAX_FILE} bytes limit`);
      }
      // Read in a loop until EOF so a short read can't silently truncate,
      // and require the actual byte count to match the stat size — a file
      // that grew or shrank between stat and read is rejected, not guessed.
      const buf = Buffer.alloc(Math.min(st.size, sftp.MAX_FILE) + 1);
      let off = 0;
      for (;;) {
        const { bytesRead } = await fh.read(buf, off, buf.length - off, off);
        off += bytesRead;
        if (bytesRead === 0) break;
        if (off === buf.length) break; // grew past stat size (or hit cap+1)
      }
      if (off > sftp.MAX_FILE) {
        throw new Error(`File exceeds ${sftp.MAX_FILE} bytes limit`);
      }
      if (off !== st.size) {
        throw new Error('File size changed while reading — aborted');
      }
      data = buf.subarray(0, off);
    } finally {
      await fh.close();
    }
    const name = sftp.validateRemoteName(path.basename(localPath));
    const remotePath = state.cwd === '/' ? `/${name}` : `${state.cwd}/${name}`;
    // WRITE|CREATE|EXCL: never overwrites; a failure reports honestly
    // (a partial remote file may remain) instead of claiming success.
    const { bytes } = await state.client.upload(remotePath, data);
    assertRemoteCurrent(event, state);
    return { canceled: false, name, bytes };
  } finally {
    remoteRelease(wcId, state);
  }
});

ipcMain.handle('sftp:download', async (event, name) => {
  if (!isOwnFrame(event)) throw new Error('Rejected sender');
  sftp.validateRemoteName(name); // sync throw before the picker
  return remoteRun(event.sender.id, async (state) => {
    const remotePath = state.cwd === '/' ? `/${name}` : `${state.cwd}/${name}`;
    const attrs = await state.client.lstat(remotePath);
    assertRemoteCurrent(event, state);
    if (attrs.kind === 'link') throw new Error('Refusing remote symlink');
    if (attrs.kind !== 'file') throw new Error('Not a remote file');
    if (typeof attrs.size === 'number' && attrs.size > sftp.MAX_FILE) {
      throw new Error(`Remote file exceeds ${sftp.MAX_FILE} bytes limit`);
    }
    // The remote name is legal there but may be unsafe as a local default:
    // drive letters ("C:foo"), colons, and Windows device names get a
    // neutral suggestion. This affects only the dialog default — never the
    // remote filename.
    const res = await dialog.showSaveDialog(mainWindow, {
      defaultPath: safeSaveName(name),
    });
    if (res.canceled || !res.filePath) return { canceled: true };
    const localPath = res.filePath;
    assertRemoteCurrent(event, state);
    // Fetch and fully validate the remote bytes first — the local file is
    // only created once we hold verified data, so a 'wx' open can't leave
    // a stub and a failed transfer never touched local disk.
    const { data, bytes } = await state.client.download(remotePath, attrs.size);
    assertRemoteCurrent(event, state);
    // 'wx' refuses to overwrite an existing local file.
    const fh = await fsp.open(localPath, 'wx');
    try {
      await fh.writeFile(data);
    } catch (err) {
      // The stub we just created may be partial; we do NOT unlink it (the
      // path could have been replaced since our open) — report honestly.
      const e = new Error(`Local write failed; partial file may remain at ${localPath}: ${err.message}`);
      e.cause = err;
      throw e;
    } finally {
      await fh.close();
    }
    return { canceled: false, name, bytes, complete: true };
  });
});

// Current-directory-only remote mutations. Destructive remove/rmdir get an
// explicit native warning naming host + cwd + name, then the entry is
// re-validated before anything is sent on the wire.
ipcMain.handle('sftp:mutate', async (event, action, name, newName) => {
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
  return remoteRun(event.sender.id, async (state) => {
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
  try {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (action === 'download') {
      const pick = await dialog.showSaveDialog(win, {
        title: 'Download via SCP', defaultPath: safeSaveName(leaf), showsTagField: false,
      });
      if (pick.canceled || !pick.filePath) return { canceled: true };
      if (!stillMine()) throw new Error('Session changed while choosing the file');
      const data = await scp.scpDownload(remote, remotePath, { signal: ac.signal });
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
    await scp.scpUpload(remote, remotePath, data, { signal: ac.signal });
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
  const fh = await fsp.open(path.join(rp, leaf), 'wx', 0o600);
  try {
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
      if (!stillMine()) return { started: false, canceled: true };
      if (!picked) return { started: false, canceled: true };
      data = picked.data; leaf = picked.leaf;
    } else {
      const target = await pickModemSaveTarget(win);
      if (!stillMine()) return { started: false, canceled: true };
      if (!target) return { started: false, canceled: true };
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
  entry.modem = st;
  if (entry.decoder) {
    try {
      const tail = entry.decoder.end();
      if (tail) {
        modemSendToOwner(st, 'session:data', id, tail);
        if (entry.log) entry.log.write(tail); // normal text tail only — never binary
      }
    } catch { /* decoder gone */ }
    entry.decoder = makeDecoder(entry.encoding || 'utf8');
  }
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
      if (st && st.phase !== 'saving') cancelModem(wcId, st, 'window locked');
      killScpFor(wcId);
    }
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
