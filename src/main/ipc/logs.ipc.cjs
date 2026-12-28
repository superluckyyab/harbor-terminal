'use strict';

const { app, ipcMain, shell } = require('electron');
const crypto = require('node:crypto');
const path = require('node:path');
const IPC = require('../../shared/ipc-channels.cjs');
const { createLogNotesStore } = require('../../core/logs/notes-store.cjs');
const { compileLogNotes, matchNote } = require('../../core/logs/notes.cjs');
const { validSudoSource } = require('../../core/logs/sudo.cjs');
const { validCustomLogCommand, sanitizeDefaultApp } = require('../../core/logs/journal.cjs');
const { createEntryOverlayStore, overlayKey } = require('../../core/logs/entry-overlays.cjs');

const OPEN_TICKET_MS = 10000;
const MAX_OPEN_TICKETS = 16;
const MAX_AGENT_REPLY_BYTES = 24 * 1024;

function registerLogsIpc({
  ipcMain: ipcMainApi = ipcMain,
  app: appApi = app,
  shell: shellApi = shell,
  isOwnFrame,
  sessions,
  validateSessionId,
  maxSessions,
  getMainWindow,
  getScreenLock,
  isTakeover,
  agentEpoch,
  createEntry,
  pickOfflineFile = null,
  createOfflineEntry = null,
  getEndpoint = (entry) => entry.remote?.host || entry.sourceId || '',
}) {
  const tickets = new Map();
  const offlineTokens = new Map();
  let notesStore = null;
  // Per-endpoint annotation state shared by the synchronous filter hook and
  // the renderer-facing overlay IPC: note rules and entry overlays are read
  // asynchronously, then cached here so matching stays synchronous.
  const annotations = new Map(); // endpoint -> {matcher, overlays:Object, stores:Map}

  function store() {
    if (!notesStore) {
      notesStore = createLogNotesStore({
        dir: path.join(appApi.getPath('userData'), 'log-notes'),
        onChanged: notifyNotesChanged,
      });
      notesStore.watch();
    }
    return notesStore;
  }

  function locked() {
    try { return Boolean(getScreenLock()?.state?.().locked); } catch { return false; }
  }

  function send(entry, channel, ...args) {
    if (sessions.get(entry.id) !== entry || locked()) return false;
    const win = getMainWindow();
    if (!win || win.isDestroyed() || win.webContents.id !== entry.webContentsId) return false;
    try { win.webContents.send(channel, ...args); return true; } catch { return false; }
  }

  function logsForOwner(event, id) {
    if (!isOwnFrame(event)) throw new Error('Rejected sender');
    validateSessionId(id);
    const entry = sessions.get(id);
    if (!entry || entry.webContentsId !== event.sender.id || entry.kind !== 'logs'
        || !entry.logSession) return null;
    return entry;
  }

  function attachEntry(entry) {
    void refreshAnnotations(entry);
    const feed = entry.logSession;
    feed.on('batch', (batch) => {
      if (locked()) {
        feed.ack(batch.id);
        return;
      }
      if (!send(entry, IPC.LOG_BATCH, entry.id, batch)) feed.ack(batch.id);
    });
    feed.on('state', (state) => send(entry, IPC.LOG_STATE, entry.id, state));
    if (feed.exited) {
      try { feed.setFilter(feed.state().filter || {}); } catch { /* exited */ }
    } else {
      try { feed.setFilter(feed.state().filter || {}); } catch { /* initializing */ }
    }
    send(entry, IPC.LOG_STATE, entry.id, feed.state());
  }

  function notifyNotesChanged() {
    for (const entry of sessions.values()) {
      if (entry.kind === 'logs') {
        void refreshAnnotations(entry);
        send(entry, IPC.LOG_NOTES_CHANGED, entry.id);
      }
    }
  }

  function validateTicket(token, sourceId, sourceEntry) {
    const ticket = tickets.get(token);
    if (!ticket) return null;
    tickets.delete(token);
    if (ticket.expiresAt < Date.now() || ticket.sourceId !== sourceId
        || ticket.sourceEntry !== sourceEntry || ticket.epoch !== agentEpoch()
        || !isTakeover(sourceId, sourceEntry)) return null;
    return ticket;
  }

  function requestOpen(sourceEntry, sourceId) {
    if (locked() || sessions.get(sourceId) !== sourceEntry || !isTakeover(sourceId, sourceEntry)) {
      return { ok: false, error: 'source takeover was revoked' };
    }
    const win = getMainWindow();
    if (!win || win.isDestroyed()) return { ok: false, error: 'Harbor window is unavailable' };
    for (const [key, ticket] of tickets) {
      if (ticket.expiresAt <= Date.now()) tickets.delete(key);
    }
    if (tickets.size >= MAX_OPEN_TICKETS) return { ok: false, error: 'Log Viewer request limit reached' };
    const token = crypto.randomBytes(24).toString('base64url');
    const epoch = agentEpoch();
    tickets.set(token, {
      sourceId, sourceEntry, epoch, expiresAt: Date.now() + OPEN_TICKET_MS,
    });
    try {
      win.webContents.send(IPC.LOG_OPEN_REQUEST, sourceId, token);
    } catch {
      tickets.delete(token);
      return { ok: false, error: 'Log Viewer request could not be delivered' };
    }
    return { ok: true, status: 'opening' };
  }

  function overlayStoreFor(endpoint) {
    const key = require('node:crypto').createHash('sha256').update(String(endpoint)).digest('hex').slice(0, 32);
    const file = path.join(appApi.getPath('userData'), 'log-notes', `overlay-${key}.json`);
    return createEntryOverlayStore({ file });
  }

  function annotationState(endpoint) {
    let state = annotations.get(endpoint);
    if (!state) {
      state = { matcher: compileLogNotes({ userRules: [], builtinEnabled: true }), overlays: {}, store: null };
      annotations.set(endpoint, state);
    }
    return state;
  }

  async function refreshAnnotations(entry) {
    if (!entry || entry.kind !== 'logs' || !entry.logSession) return;
    const endpoint = getEndpoint(entry);
    const state = annotationState(endpoint);
    if (!state.store) state.store = overlayStoreFor(endpoint);
    const [matcher, overlays] = await Promise.all([
      noteMatcher(entry).catch(() => null),
      state.store.snapshot().catch(() => null),
    ]);
    if (sessions.get(entry.id) !== entry) return;
    if (matcher) state.matcher = matcher;
    if (overlays) state.overlays = overlays;
    const filter = entry.logSession.state().filter || {};
    if (sessions.get(entry.id) === entry && (filter.noteText || filter.marked)) {
      try { entry.logSession.setFilter(filter); } catch { /* exited */ }
    }
  }

  // Synchronous filter hook injected into the log session at creation: the
  // core matches() knows nothing about notes or overlays, so noteText/marked
  // criteria are evaluated here against the cached annotation state.
  function matchAnnotations(endpoint) {
    return (logEntry, filter) => {
      if (!filter.noteText && !filter.marked) return true;
      const state = annotations.get(endpoint);
      if (!state) return false;
      const key = overlayKey(logEntry.app, logEntry.message);
      const overlay = state.overlays[key];
      if (filter.marked && overlay?.marked !== true) return false;
      if (filter.noteText) {
        const needle = filter.noteText.toLocaleLowerCase();
        const note = matchNote(logEntry, state.matcher);
        const haystack = `${note?.text || ''}\n${overlay?.remark || ''}`.toLocaleLowerCase();
        if (!haystack.includes(needle)) return false;
      }
      return true;
    };
  }

  async function overlayStateResult(entry) {
    const endpoint = getEndpoint(entry);
    const state = annotationState(endpoint);
    if (!state.store) state.store = overlayStoreFor(endpoint);
    const overlays = await state.store.snapshot();
    state.overlays = overlays;
    return { ok: true, overlays };
  }

  async function endpointState(entry) {
    const notes = store();
    const endpoint = getEndpoint(entry);
    const state = await notes.getState(endpoint);
    return { notes, endpoint, state };
  }

  async function notesState(entry, requestedSet) {
    const { notes, endpoint, state } = await endpointState(entry);
    const selectedSet = requestedSet === undefined ? state.set : requestedSet;
    let rules = [];
    if (selectedSet !== null) {
      if (typeof selectedSet !== 'string' || selectedSet.length > 48) throw new Error('invalid note set name');
      const data = await notes.readSet(selectedSet);
      if (!data) throw new Error('unknown note set');
      rules = data.rules;
    }
    return {
      ok: true,
      sets: state.sets,
      activeSet: state.set,
      selectedSet,
      builtinEnabled: state.builtin,
      rules,
      warnings: state.warnings,
      endpoint,
    };
  }

  async function noteMatcher(entry) {
    const { notes, state } = await endpointState(entry);
    const selected = state.set ? await notes.readSet(state.set) : null;
    return compileLogNotes({
      userRules: selected?.rules || [],
      userSet: state.set,
      builtinEnabled: state.builtin,
    });
  }

  async function agentRead(entry, query = {}) {
    const page = typeof entry.logSession.queryPage === 'function'
      ? entry.logSession.queryPage(query)
      : { entries: entry.logSession.query(query), more: false };
    const matcher = await noteMatcher(entry);
    const cleanRows = page.entries.map((row) => {
      const message = row.message.slice(0, 500);
      const note = matchNote(row, matcher);
      return {
        seq: row.seq,
        time: row.time,
        app: row.app,
        unit: row.unit,
        pid: row.pid,
        level: row.level,
        message,
        ...(message.length < row.message.length ? { messageTruncated: true } : {}),
        note: note?.text || null,
      };
    });
    const response = { ok: true, sessionId: entry.id, entries: cleanRows, more: page.more === true };
    let trimmed = false;
    while (Buffer.byteLength(JSON.stringify(response), 'utf8') > MAX_AGENT_REPLY_BYTES && cleanRows.length) {
      cleanRows.shift();
      trimmed = true;
    }
    if (trimmed) response.truncated = true;
    if (page.more || trimmed) {
      response.more = true;
      response.continueBefore = cleanRows[0]?.seq ?? null;
    }
    while (Buffer.byteLength(JSON.stringify(response), 'utf8') > MAX_AGENT_REPLY_BYTES && cleanRows.length) {
      cleanRows.shift();
      response.truncated = true;
      response.more = true;
      response.continueBefore = cleanRows[0]?.seq ?? null;
    }
    return response;
  }

  async function editNotes(entry, operation, owns) {
    const { notes, endpoint } = await endpointState(entry);
    const result = await notes.edit(endpoint, operation, owns);
    return { ok: true, ...result };
  }

  async function agentNotesEdit(entry, operation) {
    return editNotes(entry, operation,
      () => !locked() && sessions.get(entry.id) === entry
        && isTakeover(entry.id, entry) === true);
  }

  async function agentApps(entry) {
    const response = { ok: true, sessionId: entry.id, ...entry.logSession.state() };
    const original = response.apps.length;
    while (Buffer.byteLength(JSON.stringify(response), 'utf8') > MAX_AGENT_REPLY_BYTES
        && response.apps.length) response.apps.pop();
    if (response.apps.length < original) {
      response.truncated = true;
      response.remainingApps = original - response.apps.length;
    }
    return response;
  }

  async function agentNotes(entry, requestedSet) {
    const response = await notesState(entry, requestedSet);
    const original = response.rules.length;
    while (Buffer.byteLength(JSON.stringify(response), 'utf8') > MAX_AGENT_REPLY_BYTES
        && response.rules.length) response.rules.pop();
    if (response.rules.length < original) {
      response.truncated = true;
      response.remainingRules = original - response.rules.length;
    }
    delete response.endpoint;
    return response;
  }

  async function open(event, id, sourceId, token = null, sudoSource = null, custom = null) {
    validateSessionId(id);
    validateSessionId(sourceId);
    if (sessions.size >= maxSessions) throw new Error(`Session limit reached (${maxSessions})`);
    if (sessions.has(id)) throw new Error('Session id already exists');
    if (token !== null && (typeof token !== 'string' || token.length < 32 || token.length > 128)) {
      throw new Error('Invalid Log Viewer open ticket');
    }
    const sourceEntry = sessions.get(sourceId);
    if (!sourceEntry || sourceEntry.webContentsId !== event.sender.id || sourceEntry.kind !== 'ssh'
        || sourceEntry.builtinSsh !== true || sourceEntry.sshStarting === true
        || typeof sourceEntry.pty?.openExec !== 'function') {
      throw new Error('Log Viewer requires a connected built-in SSH session');
    }
    const ticket = token === null ? null : validateTicket(token, sourceId, sourceEntry);
    if (token !== null && !ticket) throw new Error('Log Viewer open ticket was revoked or expired');
    const entry = await createEntry(id, sourceId, sourceEntry, {
      inheritedEpoch: ticket?.epoch ?? null,
      ...(sudoSource !== null ? { sudoSource, sudoOwner: event } : {}),
      ...(custom ? { customCommand: custom.command, defaultApp: custom.defaultApp } : {}),
    });
    if (!isOwnFrame(event) || !entry || sessions.get(id) !== entry
        || sessions.get(sourceId) !== sourceEntry) {
      try { entry?.pty?.kill?.(); } catch { /* gone */ }
      throw new Error('Log Viewer session was not created');
    }
    attachEntry(entry);
    return { ok: true, sourceId, takeover: isTakeover(id, entry) === true,
      state: entry.logSession.state() };
  }

  ipcMainApi.handle(IPC.LOG_OPEN, async (event, id, sourceId, token = null) => {
    if (!isOwnFrame(event)) throw new Error('Rejected sender');
    const result = await open(event, id, sourceId, token);
    if (!isOwnFrame(event)) {
      const entry = sessions.get(id);
      if (entry?.webContentsId === event.sender.id && entry.kind === 'logs') entry.pty.kill();
      throw new Error('Rejected sender');
    }
    return result;
  });

  ipcMainApi.handle(IPC.LOG_OPEN_SUDO, async (event, id, sourceId, source) => {
    if (!isOwnFrame(event) || locked()) throw new Error('Rejected sender');
    if (!validSudoSource(source)) throw new Error('Invalid sudo log source');
    const win = getMainWindow();
    if (!win || win.isDestroyed() || win.webContents.id !== event.sender.id
        || (!win.isFocused() && !event.sender.isFocused())) throw new Error('Window not focused');
    return open(event, id, sourceId, null, source);
  });

  ipcMainApi.handle(IPC.LOG_OPEN_COMMAND, async (event, id, sourceId, command, defaultApp = '') => {
    if (!isOwnFrame(event) || locked()) throw new Error('Rejected sender');
    const win = getMainWindow();
    if (!win || win.isDestroyed() || win.webContents.id !== event.sender.id
        || (!win.isFocused() && !event.sender.isFocused())) throw new Error('Window not focused');
    if (!validCustomLogCommand(command)) throw new Error('Invalid custom log command');
    if (defaultApp !== '' && (typeof defaultApp !== 'string' || defaultApp.length > 64)) {
      throw new Error('Invalid default application name');
    }
    return open(event, id, sourceId, null, null, {
      command: command.trim(), defaultApp: sanitizeDefaultApp(defaultApp),
    });
  });

  ipcMainApi.handle(IPC.LOG_PICK_OFFLINE, async (event) => {
    if (!isOwnFrame(event) || locked()) throw new Error('Rejected sender');
    const win = getMainWindow();
    if (!win || win.isDestroyed() || win.webContents.id !== event.sender.id
        || (!win.isFocused() && !event.sender.isFocused())) throw new Error('Window not focused');
    if (typeof pickOfflineFile !== 'function') throw new Error('Offline log import is unavailable');
    for (const [key, item] of offlineTokens) {
      if (item.expiresAt <= Date.now()) offlineTokens.delete(key);
    }
    if (offlineTokens.size >= MAX_OPEN_TICKETS) throw new Error('Offline log import limit reached');
    const filePath = await pickOfflineFile(win);
    if (!isOwnFrame(event)) throw new Error('Rejected sender');
    if (!filePath) return { ok: false, canceled: true };
    for (const [key, item] of offlineTokens) {
      if (item.expiresAt <= Date.now()) offlineTokens.delete(key);
    }
    if (offlineTokens.size >= MAX_OPEN_TICKETS) throw new Error('Offline log import limit reached');
    const token = crypto.randomBytes(24).toString('base64url');
    const name = path.basename(filePath);
    offlineTokens.set(token, { filePath, name, senderId: event.sender.id, expiresAt: Date.now() + 30000 });
    return { ok: true, token, name };
  });

  ipcMainApi.handle(IPC.LOG_OPEN_OFFLINE, async (event, id, token) => {
    if (!isOwnFrame(event) || locked()) throw new Error('Rejected sender');
    validateSessionId(id);
    if (sessions.size >= maxSessions) throw new Error(`Session limit reached (${maxSessions})`);
    if (sessions.has(id)) throw new Error('Session id already exists');
    if (typeof token !== 'string' || token.length < 32 || token.length > 128) {
      throw new Error('Invalid offline log token');
    }
    const item = offlineTokens.get(token);
    offlineTokens.delete(token);
    if (!item || item.expiresAt <= Date.now() || item.senderId !== event.sender.id) {
      throw new Error('Offline log token was revoked or expired');
    }
    if (typeof createOfflineEntry !== 'function') throw new Error('Offline log import is unavailable');
    const entry = await createOfflineEntry(id, { filePath: item.filePath, name: item.name });
    if (!isOwnFrame(event) || !entry || sessions.get(id) !== entry) {
      try { entry?.pty?.kill?.(); } catch { /* gone */ }
      throw new Error('Log Viewer session was not created');
    }
    attachEntry(entry);
    return { ok: true, sourceId: null, takeover: false, state: entry.logSession.state() };
  });

  ipcMainApi.handle(IPC.LOG_ACK, (event, id, batchId) => {
    const entry = logsForOwner(event, id);
    return entry ? entry.logSession.ack(batchId) : false;
  });

  ipcMainApi.handle(IPC.LOG_FILTER, (event, id, filter) => {
    const entry = logsForOwner(event, id);
    if (!entry) return { ok: false, error: 'no such Log Viewer session' };
    if (filter === undefined) return { ok: true, filter: entry.logSession.state().filter };
    return entry.logSession.setFilter(filter);
  });

  ipcMainApi.handle(IPC.LOG_PAUSE, (event, id, paused) => {
    const entry = logsForOwner(event, id);
    if (!entry) return { ok: false, error: 'no such Log Viewer session' };
    return entry.logSession.setPaused(paused);
  });

  ipcMainApi.handle(IPC.LOG_OVERLAY_STATE, async (event, id) => {
    const entry = logsForOwner(event, id);
    if (!entry) return { ok: false, error: 'no such Log Viewer session' };
    const result = await overlayStateResult(entry);
    if (!isOwnFrame(event) || sessions.get(id) !== entry) throw new Error('Rejected sender');
    return result;
  });

  ipcMainApi.handle(IPC.LOG_OVERLAY_EDIT, async (event, id, operation) => {
    const entry = logsForOwner(event, id);
    if (!entry) return { ok: false, error: 'no such Log Viewer session' };
    const endpoint = getEndpoint(entry);
    const state = annotationState(endpoint);
    if (!state.store) state.store = overlayStoreFor(endpoint);
    const overlays = await state.store.edit(operation,
      () => !locked() && isOwnFrame(event) && sessions.get(id) === entry);
    if (!isOwnFrame(event) || sessions.get(id) !== entry) throw new Error('Rejected sender');
    state.overlays = overlays;
    const filter = entry.logSession.state().filter || {};
    if (filter.noteText || filter.marked) {
      try { entry.logSession.setFilter(filter); } catch { /* exited */ }
    }
    return { ok: true, overlays };
  });

  ipcMainApi.handle(IPC.LOG_NOTES_STATE, async (event, id, requestedSet) => {
    const entry = logsForOwner(event, id);
    if (!entry) return { ok: false, error: 'no such Log Viewer session' };
    const result = await notesState(entry, requestedSet);
    if (!isOwnFrame(event) || sessions.get(id) !== entry) throw new Error('Rejected sender');
    return result;
  });

  ipcMainApi.handle(IPC.LOG_NOTES_EDIT, async (event, id, operation) => {
    const entry = logsForOwner(event, id);
    if (!entry) return { ok: false, error: 'no such Log Viewer session' };
    const result = await editNotes(entry, operation,
      () => !locked() && isOwnFrame(event) && sessions.get(id) === entry);
    if (!isOwnFrame(event) || sessions.get(id) !== entry) throw new Error('Rejected sender');
    return result;
  });

  ipcMainApi.handle(IPC.LOG_NOTES_REMOVE_SET, async (event, id, name) => {
    const entry = logsForOwner(event, id);
    if (!entry) return { ok: false, error: 'no such Log Viewer session' };
    const { notes, endpoint } = await endpointState(entry);
    const result = await notes.removeSet(name, endpoint);
    if (!isOwnFrame(event) || sessions.get(id) !== entry) throw new Error('Rejected sender');
    return result;
  });

  ipcMainApi.handle(IPC.LOG_NOTES_RENAME_SET, async (event, id, name, newName) => {
    const entry = logsForOwner(event, id);
    if (!entry || locked()) throw new Error('Rejected sender');
    const win = getMainWindow();
    if (!win || win.isDestroyed() || win.webContents.id !== event.sender.id
        || (!win.isFocused() && !event.sender.isFocused())) throw new Error('Window not focused');
    const owns = () => !locked() && isOwnFrame(event) && sessions.get(id) === entry;
    const { notes, endpoint } = await endpointState(entry);
    if (!owns()) throw new Error('Log notes edit was revoked');
    const result = await notes.renameSet(endpoint, name, newName, owns);
    if (!owns()) throw new Error('Rejected sender');
    return result;
  });

  ipcMainApi.handle(IPC.LOG_NOTES_OPEN, async (event, id) => {
    const entry = logsForOwner(event, id);
    const win = getMainWindow();
    if (!entry || !win || win.isDestroyed()
        || (!win.isFocused() && !event.sender.isFocused())) return { ok: false, error: 'window not focused' };
    const { notes, endpoint } = await endpointState(entry);
    const file = (await notes.ensureSetFile(endpoint)).path;
    if (!isOwnFrame(event) || sessions.get(id) !== entry) throw new Error('Rejected sender');
    const openError = await shellApi.openPath(file);
    if (!isOwnFrame(event) || sessions.get(id) !== entry) throw new Error('Rejected sender');
    if (openError) shellApi.showItemInFolder(file);
    return { ok: true, path: file, fallback: Boolean(openError) };
  });

  return {
    requestOpen,
    matchAnnotations,
    refreshAnnotations,
    revokeTicketsFor(sourceId) {
      for (const [token, ticket] of tickets) if (ticket.sourceId === sourceId) tickets.delete(token);
    },
    refresh(entry) {
      if (entry?.kind !== 'logs' || !entry.logSession) return false;
      const filter = entry.logSession.state().filter || {};
      entry.logSession.setFilter(filter);
      return true;
    },
    refreshAll() {
      for (const entry of sessions.values()) if (entry.kind === 'logs') this.refresh(entry);
    },
    agentApps,
    agentFilter(entry, filter) {
      return filter === undefined
        ? { ok: true, sessionId: entry.id, filter: entry.logSession.state().filter }
        : { ok: true, sessionId: entry.id, ...entry.logSession.setFilter(filter) };
    },
    agentPause(entry, paused) {
      return { ok: true, sessionId: entry.id, ...entry.logSession.setPaused(paused) };
    },
    agentRead,
    agentNotes,
    agentNotesEdit,
    notifyNotesChanged,
    close() {
      for (const token of tickets.keys()) tickets.delete(token);
      offlineTokens.clear();
      notesStore?.close();
    },
  };
}

module.exports = { registerLogsIpc, OPEN_TICKET_MS, MAX_OPEN_TICKETS, MAX_AGENT_REPLY_BYTES };
