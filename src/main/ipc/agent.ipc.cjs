'use strict';

// Agent IPC boundary: private local bridge lifecycle, reviewed proposals,
// takeover grants, and best-effort renderer publication. Control decisions
// live in core/agent; this module owns Electron ownership checks and wiring.

const { app, dialog, ipcMain } = require('electron');
const path = require('node:path');
const fsp = require('node:fs/promises');
const IPC = require('../../shared/ipc-channels.cjs');
const { startAgentBridge, defaultAgentDiscoveryDir } = require('../../core/agent/bridge.cjs');
const { createAgentControl } = require('../../core/agent/control.cjs');
const { captureExecResult } = require('../../core/agent/result.cjs');
const { runPowerShellResult } = require('../../core/agent/local-run.cjs');
const { runSerialResult } = require('../../core/agent/serial-run.cjs');

function registerAgentIpc({
  isOwnFrame, sessions, getMainWindow, getScreenLock, sftpTransfers, entryTextWrite,
  onSerialRunStart = () => {},
}) {
  const getWin = getMainWindow;

// ---- local agent CLI bridge + scoped control (default off) ----
// A same-machine Harness hands proposals to Harbor over a private IPC socket;
// a trusted in-app Approve releases those lines. A built-in SSH or fixed-path
// Windows PowerShell entry with its exact user-started takeover grant also
// accepts direct exec writes without review.
// The bridge token never leaves this process — renderers get sanitized
// state only. Disabled, locked, destroyed window, or quit all stop the
// bridge and clear pending proposals with no auto-restore.

let _agentCtl = null;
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
          onSerialRunStart(entry, command);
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
  if (enabled) await agentEnable();
  else await agentDisable();
  // Revalidate after the await: a lock may have landed mid-enable.
  if (!isOwnFrame(event)) throw new Error('Rejected sender');
  const snap = agentSnapshot();
  agentNotifyChanged();
  return snap;
});

ipcMain.handle(IPC.AGENT_STATE, (event) => {
  if (!isOwnFrame(event)) throw new Error('Rejected sender');
  return agentSnapshot();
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
  }
  agentNotifyChanged();
  return { ok: true, sessionId: id, takeover: enable && entry.agentInspectEpoch === agentEpoch };
});


  return {
    notifyChanged: agentNotifyChanged,
    disable: agentDisable,
    disableSync: agentDisableSync,
    dropSession: (id) => _agentCtl?.dropSession(id),
    abortRuns: (id) => _agentCtl?.abortRuns(id),
    isRunning: (id) => _agentCtl?.isRunning(id) === true,
    clearPending: () => _agentCtl?.clearPending(),
  };
}

module.exports = { registerAgentIpc };
