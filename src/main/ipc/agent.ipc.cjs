'use strict';

// Agent IPC boundary: private local bridge lifecycle, reviewed proposals,
// takeover grants, and best-effort renderer publication. Control decisions
// live in core/agent; this module owns Electron ownership checks and wiring.

const { app, dialog, ipcMain } = require('electron');
const path = require('node:path');
const fsp = require('node:fs/promises');
const crypto = require('node:crypto');
const IPC = require('../../shared/ipc-channels.cjs');
const { startAgentBridge, defaultAgentDiscoveryDir } = require('../../core/agent/bridge.cjs');
const { createAgentControl } = require('../../core/agent/control.cjs');
const { readAgentPrefs, saveAgentPrefs } = require('../../core/agent/prefs.cjs');
const { captureExecResult } = require('../../core/agent/result.cjs');
const { runPowerShellResult } = require('../../core/agent/local-run.cjs');
const { runSerialResult } = require('../../core/agent/serial-run.cjs');
const { handleHighlightRequest } = require('../../core/agent/highlight-request.cjs');

function registerAgentIpc({
  isOwnFrame, sessions, getMainWindow, getScreenLock, sftpTransfers, entryTextWrite,
  getQuickBarStore, getHighlightStore, getAgentPrefsFile,
  logOpen, logApps, logFilter, logPause, logRead, logNotes, logNotesEdit,
  revokeLogTickets = () => {},
}) {
  const getWin = getMainWindow;

// ---- local agent CLI bridge + scoped control (default on when unlocked) ----
// A same-machine Harness hands proposals to Harbor over a private IPC socket;
// a trusted in-app Approve releases those lines. A built-in SSH or fixed-path
// Windows PowerShell entry with its exact user-started takeover grant also
// accepts direct exec writes without review.
// The bridge token never leaves this process — renderers get sanitized
// state only. Disabled, locked, destroyed window, or quit all stop the
// bridge and clear pending proposals.

let _agentCtl = null;
let quickBarAccessLoaded = false;
let quickBarAccessEnabled = false;
let highlightAccessLoaded = false;
let highlightAccessEnabled = true;
let localCliAutoEnable = true;
let quickBarRequestModel = null;
const quickBarRequests = new Map();
const QUICKBAR_REQUEST_MAX = 4;
const QUICKBAR_REQUEST_TIMEOUT = 2200;
const QUICKBAR_REPLY_MAX = 28 * 1024;

function resolveAgentPrefsFile() {
  if (typeof getAgentPrefsFile === 'function') return getAgentPrefsFile();
  return path.join(app.getPath('userData'), 'agent-prefs.v1.json');
}

function currentQuickBarAccess() {
  if (!quickBarAccessLoaded) {
    quickBarAccessEnabled = readAgentPrefs(resolveAgentPrefsFile()).quickBarAccess;
    quickBarAccessLoaded = true;
  }
  return quickBarAccessEnabled;
}

function currentHighlightAccess() {
  if (!highlightAccessLoaded) {
    highlightAccessEnabled = readAgentPrefs(resolveAgentPrefsFile()).highlightAccess;
    highlightAccessLoaded = true;
  }
  return highlightAccessEnabled;
}

function quickBarRequestIsLive(ctx, event = null) {
  if (!ctx || quickBarRequests.get(ctx.id) !== ctx || !currentQuickBarAccess()
      || !agentBridge || agentBridgeTicket !== ctx.ticket
      || !getWin() || getWin().isDestroyed()
      || (getScreenLock() && getScreenLock().state().locked)
      || (event && !isOwnFrame(event))) return false;
  const status = agentCtl().inspect(ctx.sessionId);
  return status.ok && status.connection === 'connected';
}

function settleQuickBarRequest(ctx, result) {
  if (!ctx || quickBarRequests.get(ctx.id) !== ctx) return;
  quickBarRequests.delete(ctx.id);
  clearTimeout(ctx.timer);
  ctx.resolve(result);
}

async function dispatchQuickBarRequest(req, ticket) {
  quickBarRequestModel ||= import('../../renderer/quickbar-agent.mjs');
  let clean;
  try {
    const { validateQuickBarAgentRequest } = await quickBarRequestModel;
    clean = validateQuickBarAgentRequest(req);
  } catch (error) {
    return { ok: false, error: String(error?.message || error).slice(0, 160) };
  }
  if (!currentQuickBarAccess() || !agentBridge || agentBridgeTicket !== ticket
      || !getWin() || getWin().isDestroyed()) {
    return { ok: false, error: 'Quick Commands access was revoked' };
  }
  if (quickBarRequests.size >= QUICKBAR_REQUEST_MAX) {
    return { ok: false, error: 'Quick Commands request limit reached' };
  }
  const status = agentCtl().inspect(clean.sessionId);
  if (!status.ok || status.connection !== 'connected') {
    return { ok: false, error: 'session needs connected takeover for Quick Commands access' };
  }
  return new Promise((resolve) => {
    const ctx = {
      id: crypto.randomBytes(16).toString('base64url'),
      ticket,
      sessionId: clean.sessionId,
      op: clean.op,
      resolve,
      timer: null,
    };
    ctx.timer = setTimeout(() => {
      settleQuickBarRequest(ctx, { ok: false, error: 'Quick Commands request timed out' });
    }, QUICKBAR_REQUEST_TIMEOUT);
    quickBarRequests.set(ctx.id, ctx);
    try {
      if (!quickBarRequestIsLive(ctx)) {
        settleQuickBarRequest(ctx, { ok: false, error: 'Quick Commands access was revoked' });
        return;
      }
      getWin().webContents.send(IPC.AGENT_QUICKBAR_REQUEST, ctx.id, clean);
    } catch {
      settleQuickBarRequest(ctx, { ok: false, error: 'Quick Commands renderer is unavailable' });
    }
  });
}

function highlightRequestIsLive(req, ticket) {
  if (!currentHighlightAccess() || !agentBridge || agentBridgeTicket !== ticket
      || !getWin() || getWin().isDestroyed()
      || (getScreenLock() && getScreenLock().state().locked)) return false;
  const status = agentCtl().inspect(req.sessionId);
  return status.ok && status.connection === 'connected';
}

async function dispatchHighlightRequest(req, ticket) {
  if (!highlightRequestIsLive(req, ticket)) {
    return { ok: false, error: currentHighlightAccess()
      ? 'session needs connected takeover for Highlight rules access'
      : 'Highlight rule access is disabled' };
  }
  const store = getHighlightStore();
  try {
    return await handleHighlightRequest(store, req, () => highlightRequestIsLive(req, ticket));
  } catch (error) {
    return { ok: false, error: String(error?.message || error).slice(0, 160) };
  }
}

function agentCtl() {
  if (!_agentCtl) {
    const ownedWcId = () => (getWin() && !getWin().isDestroyed() ? getWin().webContents.id : null);
    _agentCtl = createAgentControl({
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
      locked: () => Boolean(getScreenLock() && getScreenLock().state().locked),
      canInspect: (entry) => agentBridge !== null && entry.agentInspectEpoch === agentEpoch,
      getUpload: (entry) => {
        const st = sftpTransfers.get(entry?.webContentsId);
        return st && st.entry === entry && st.direction === 'upload'
          && !st.abort.signal.aborted ? st.display : null;
      },
      runResult: async (entry, command, signal) => {
        if (entry.agentControl === 'powershell') {
          return runPowerShellResult(command, signal);
        }
        if (entry.agentControl === 'serial') {
          return runSerialResult(entry, command, signal, {
            writeLine: (target, text) => entryTextWrite(target, text),
            subscribe: (target, listener) => {
              if (!target.serialTaps) return () => {};
              target.serialTaps.add(listener);
              return () => target.serialTaps?.delete(listener);
            },
          });
        }
        const channel = await entry.pty.openExec(command, signal);
        return captureExecResult(channel, signal);
      },
      quickBarAccess: () => currentQuickBarAccess() && agentBridge !== null,
      quickBarRequest: (req) => dispatchQuickBarRequest(req, agentBridgeTicket),
      highlightAccess: () => currentHighlightAccess() && agentBridge !== null,
      highlightRequest: (req) => dispatchHighlightRequest(req, agentBridgeTicket),
      logOpen,
      logApps,
      logFilter,
      logPause,
      logRead,
      logNotes,
      logNotesEdit,
      onResult: agentNotifyResult,
      writeLine: (entry, text, sessionId) => {
        const ok = entryTextWrite(entry, text);
        if (ok === true) agentNotifySent(entry, sessionId, text);
        return ok;
      },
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
    : path.join(__dirname, '..', '..', 'core', 'agent', 'index.cjs');
}

ipcMain.handle(IPC.AGENT_DOWNLOAD_SKILL, async (event) => {
  if (!isOwnFrame(event) || !(getWin().isFocused() || event.sender.isFocused())) {
    throw new Error('Rejected sender');
  }
  const res = await dialog.showOpenDialog(getWin(), {
    title: 'Choose where to save the Harbor skill',
    properties: ['openDirectory', 'createDirectory'],
  });
  if (res.canceled || !res.filePaths?.length) return { canceled: true };
  if (!isOwnFrame(event)) throw new Error('Rejected sender');
  const cli = agentCliPath();
  const packaged = app.isPackaged || path.extname(app.getAppPath()) === '.asar';
  const skill = packaged
    ? path.join(process.resourcesPath, 'harbor-agent-skill.md')
    : path.join(__dirname, '..', '..', '..', '.devin', 'skills', 'harbor-terminal', 'SKILL.md');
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

// After an agent write is accepted, tell the owning renderer the exact
// command so its typed recorder can prove the shell echo into the Outline.
// Publication is best-effort: a dead frame never changes the sent status.
function agentNotifySent(entry, sessionId, text) {
  try {
    if (sessions.get(sessionId) !== entry) return;
    if (getScreenLock() && getScreenLock().state().locked) return;
    const win = getWin();
    if (!win || win.isDestroyed() || win.webContents.id !== entry.webContentsId) return;
    win.webContents.send(IPC.AGENT_SENT, sessionId, text.slice(0, -1)); // omit the write's Enter suffix
  } catch { /* notification must never alter delivery */ }
}

function agentNotifyResult(entryId, payload, entry) {
  try {
    if (!payload?.clear && sessions.get(entryId) !== entry) return;
    if (getScreenLock() && getScreenLock().state().locked) return;
    const win = getWin();
    if (!win || win.isDestroyed() || win.webContents.isDestroyed()
        || win.webContents.id !== entry.webContentsId) return;
    win.webContents.send(IPC.AGENT_RESULT, entryId, payload);
  } catch { /* result publication is best-effort */ }
}

function agentNotifyChanged() {
  const win = getWin();
  if (!win || win.isDestroyed()) return;
  try { win.webContents.send(IPC.AGENT_CHANGED); } catch { /* gone */ }
}

function agentSnapshot() {
  // Pending proposals only; sent command text is not kept in Agent state.
  return {
    enabled: agentBridge !== null,
    cliPath: agentCliPath(),
    connectionFile: agentBridge ? agentBridge.connectionFile : null,
    error: agentBridgeError,
    quickBarAccess: currentQuickBarAccess(),
    highlightAccess: currentHighlightAccess(),
    sessions: agentCtl().list(),
    proposals: agentCtl().pendingList(),
  };
}

// Every external request must arrive on the exact registered bridge, for
// the live owned window, while unlocked — a stale attempt or torn-down
// bridge can never reach the handler.
function agentBridgeRequest(ticket, req) {
  if (!agentBridge || agentBridgeTicket !== ticket
    || !getWin() || getWin().isDestroyed()
    || (getScreenLock() && getScreenLock().state().locked)) {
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
      && !(getScreenLock() && getScreenLock().state().locked)
      && getWin() && !getWin().isDestroyed();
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
  for (const ctx of [...quickBarRequests.values()]) {
    settleQuickBarRequest(ctx, { ok: false, error: 'Quick Commands access was revoked' });
  }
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

ipcMain.handle(IPC.AGENT_SET_ENABLED, async (event, enabled) => {
  // Own frame + unlocked + a focused window: the toggle is only armed by
  // a real user gesture (preload also requires user activation).
  if (!isOwnFrame(event)) throw new Error('Rejected sender');
  if (typeof enabled !== 'boolean') return { ok: false, error: 'bad request' };
  if (!getWin().isFocused() && !event.sender.isFocused()) {
    return { ok: false, error: 'window not focused' };
  }
  localCliAutoEnable = enabled;
  if (enabled) await agentEnable();
  else await agentDisable();
  // Revalidate after the await: a lock may have landed mid-enable.
  if (!isOwnFrame(event)) throw new Error('Rejected sender');
  const snap = agentSnapshot();
  agentNotifyChanged();
  return snap;
});

ipcMain.handle(IPC.AGENT_STATE, async (event) => {
  if (!isOwnFrame(event)) throw new Error('Rejected sender');
  if (agentEnabling) await agentEnabling.promise;
  if (!isOwnFrame(event)) throw new Error('Rejected sender');
  return agentSnapshot();
});

ipcMain.handle(IPC.AGENT_QUICKBAR_ACCESS, (event, enabled) => {
  if (!isOwnFrame(event)) throw new Error('Rejected sender');
  if (typeof enabled !== 'boolean') return { ok: false, error: 'bad request' };
  if (!getWin().isFocused() && !event.sender.isFocused()) {
    return { ok: false, error: 'window not focused' };
  }
  try {
    const saved = saveAgentPrefs(resolveAgentPrefsFile(), { quickBarAccess: enabled });
    quickBarAccessEnabled = saved.quickBarAccess;
    quickBarAccessLoaded = true;
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err).slice(0, 160) };
  }
  if (!quickBarAccessEnabled) {
    for (const ctx of [...quickBarRequests.values()]) {
      settleQuickBarRequest(ctx, { ok: false, error: 'Quick Commands access was revoked' });
    }
  }
  agentNotifyChanged();
  return { ok: true, enabled: quickBarAccessEnabled };
});

ipcMain.handle(IPC.AGENT_HIGHLIGHT_ACCESS, (event, enabled) => {
  if (!isOwnFrame(event)) throw new Error('Rejected sender');
  if (typeof enabled !== 'boolean') return { ok: false, error: 'bad request' };
  if (!getWin().isFocused() && !event.sender.isFocused()) {
    return { ok: false, error: 'window not focused' };
  }
  try {
    const saved = saveAgentPrefs(resolveAgentPrefsFile(), { highlightAccess: enabled });
    highlightAccessEnabled = saved.highlightAccess;
    highlightAccessLoaded = true;
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err).slice(0, 160) };
  }
  agentNotifyChanged();
  return { ok: true, enabled: highlightAccessEnabled };
});

ipcMain.handle(IPC.AGENT_QUICKBAR_WRITE, async (event, requestId, state) => {
  if (!isOwnFrame(event)) throw new Error('Rejected sender');
  if (typeof requestId !== 'string') throw new Error('Invalid Quick Commands request');
  const ctx = quickBarRequests.get(requestId);
  if (!ctx || ctx.op !== 'quick-edit' || !quickBarRequestIsLive(ctx, event)) {
    throw new Error('Quick Commands access was revoked');
  }
  const saved = await getQuickBarStore().write(state, () => quickBarRequestIsLive(ctx, event));
  if (!quickBarRequestIsLive(ctx, event)) throw new Error('Quick Commands access was revoked');
  return saved;
});

ipcMain.on(IPC.AGENT_QUICKBAR_REPLY, (event, requestId, result) => {
  if (!isOwnFrame(event) || typeof requestId !== 'string') return;
  const ctx = quickBarRequests.get(requestId);
  if (!ctx) return;
  if (!quickBarRequestIsLive(ctx, event)) {
    settleQuickBarRequest(ctx, { ok: false, error: 'Quick Commands access was revoked' });
    return;
  }
  let serialized;
  try { serialized = JSON.stringify(result); } catch { serialized = ''; }
  if (!serialized || Buffer.byteLength(serialized, 'utf8') > QUICKBAR_REPLY_MAX
      || !result || typeof result !== 'object' || typeof result.ok !== 'boolean') {
    settleQuickBarRequest(ctx, { ok: false, error: 'Invalid Quick Commands response' });
    return;
  }
  settleQuickBarRequest(ctx, result);
});

// Bounded session-title/ready snapshot from the owned unlocked frame —
// display names and liveness hints only; ids are always re-looked-up in
// `sessions` before use. The UI is notified only on real changes.
ipcMain.on(IPC.AGENT_SYNC_SESSIONS, (event, rows) => {
  if (!isOwnFrame(event)) return;
  if (agentCtl().syncSessions(rows)) agentNotifyChanged();
});

// Only this typed route can approve a send-only line or the fixed reviewed
// pwd result. It requires the own unlocked frame and focused window; the
// external bridge cannot reach this handler.
ipcMain.handle(IPC.AGENT_REVIEW, (event, id, action) => {
  if (!isOwnFrame(event)) throw new Error('Rejected sender');
  if (!getWin().isFocused() && !event.sender.isFocused()) {
    throw new Error('Window not focused');
  }
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(id)
    || !['approve', 'approve-result', 'reject'].includes(action)) {
    return { ok: false, error: 'bad review request' };
  }
  return agentCtl().review(id, action);
});

// Per-pane takeover toggle: a trusted click on the yellow strip starts or
// stops dsh control of this exact connection. Start grants the main-side
// epoch; Stop deletes it. Lock, bridge disable, close, or reconnect revoke.
ipcMain.handle(IPC.AGENT_TAKEOVER, (event, id, enable) => {
  if (!isOwnFrame(event)) throw new Error('Rejected sender');
  if (!getWin().isFocused() && !event.sender.isFocused()) {
    return { ok: false, error: 'window not focused' };
  }
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(id) || typeof enable !== 'boolean') {
    return { ok: false, error: 'bad takeover request' };
  }
  const entry = sessions.get(id);
  const controllable = entry && (entry.agentControl === 'powershell'
    || entry.agentControl === 'serial'
    || (entry.kind === 'logs' && entry.agentControl === 'logs')
    || (entry.kind === 'ssh' && entry.builtinSsh === true));
  if (!entry || entry.webContentsId !== event.sender.id || !controllable) {
    return { ok: false, error: 'no such controllable terminal session' };
  }
  if (enable) {
    if (agentBridge === null) return { ok: false, error: 'enable Local CLI in the Agent panel first' };
    entry.agentInspectEpoch = agentEpoch;
  } else {
    delete entry.agentInspectEpoch;
    _agentCtl?.revokeGrants(id);
    if (entry.kind === 'ssh') revokeLogTickets(id);
  }
  agentNotifyChanged();
  return { ok: true, sessionId: id, takeover: enable && entry.agentInspectEpoch === agentEpoch };
});


  return {
    notifyChanged: agentNotifyChanged,
    hasTakeover(id, entry) {
      return sessions.get(id) === entry && agentBridge !== null
        && !getScreenLock()?.state?.().locked && entry.agentInspectEpoch === agentEpoch;
    },
    epoch: () => agentEpoch,
    enable: agentEnable,
    restoreAfterUnlock: () => (localCliAutoEnable ? agentEnable() : Promise.resolve()),
    disable: agentDisable,
    disableSync: agentDisableSync,
    dropSession: (id) => _agentCtl?.dropSession(id),
    abortRuns: (id) => _agentCtl?.abortRuns(id),
    clearPending: () => _agentCtl?.clearPending(),
  };
}

module.exports = { registerAgentIpc };
