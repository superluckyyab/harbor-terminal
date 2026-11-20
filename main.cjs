'use strict';

const { app, BrowserWindow, Menu, dialog, ipcMain, session } = require('electron');
const path = require('node:path');
const pty = require('@lydell/node-pty');
const { resolveSession, validateSerialPath, defaultEnv, defaultCwd } = require('./session-options.cjs');
const { createSocketTransport, createSerialTransport } = require('./transport.cjs');
const { SerialPort } = require('serialport');
const filer = require('./local-filer.cjs');

const MAX_SESSIONS = 16;
const MAX_WRITE_BYTES = 64 * 1024;
const sessions = new Map(); // id -> { pty, webContentsId }
// Per-window local filer state: { root, rel, chain } where root is the
// realpath of the user-chosen directory and chain serializes async work so
// concurrent IPC can't race navigation. Never persisted anywhere.
const filerStates = new Map(); // webContentsId -> state

let mainWindow = null;

function isOwnFrame(event) {
  return (
    mainWindow !== null &&
    !mainWindow.isDestroyed() &&
    event.sender === mainWindow.webContents &&
    event.senderFrame === mainWindow.webContents.mainFrame
  );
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
    backgroundColor: '#0f1419',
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
  });
  wc.on('destroyed', () => {
    destroySessionsFor(wcId);
    filerStates.delete(wcId);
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

  let child;
  if (descriptor.executable) {
    // local / ssh / sftp: PTY-backed interactive process
    child = pty.spawn(descriptor.executable, descriptor.args, {
      name: 'xterm-256color',
      cols: 80,
      rows: 24,
      cwd: defaultCwd(),
      env: defaultEnv(),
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

  const entry = { pty: child, webContentsId: senderId };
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

  child.onData((data) => sendToOwner('session:data', id, data));
  child.onExit(({ exitCode, signal }) => {
    if (sessions.get(id) !== entry) return; // stale event; entry already replaced/closed
    sendToOwner('session:exit', id, exitCode, signal ?? null);
    sessions.delete(id);
  });

  return { id, label: descriptor.label, kind: descriptor.kind, pid: child.pid };
});

ipcMain.handle('session:write', (event, id, data) => {
  if (!isOwnFrame(event)) throw new Error('Rejected sender');
  validateSessionId(id);
  if (typeof data !== 'string' || data.length === 0 || Buffer.byteLength(data, 'utf8') > MAX_WRITE_BYTES) {
    throw new Error('Invalid write payload');
  }
  const entry = sessions.get(id);
  if (!entry || entry.webContentsId !== event.sender.id) return false;
  entry.pty.write(data);
  return true;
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

ipcMain.handle('session:close', (event, id) => {
  if (!isOwnFrame(event)) throw new Error('Rejected sender');
  validateSessionId(id);
  const entry = sessions.get(id);
  if (!entry || entry.webContentsId !== event.sender.id) return false;
  destroySession(id);
  return true;
});

app.whenReady().then(() => {
  // No application menu: removes reload/zoom accelerators so a refresh cannot
  // orphan live PTY sessions.
  Menu.setApplicationMenu(null);
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

const killAll = () => {
  for (const id of [...sessions.keys()]) destroySession(id);
};
app.on('before-quit', killAll);
app.on('quit', killAll);
process.on('exit', killAll);
