'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');
const IPC = require('../shared/ipc-channels.cjs');

function subscribe(channel, id, callback) {
  if (typeof callback !== 'function') throw new Error('callback required');
  const listener = (_event, sessionId, ...rest) => {
    if (sessionId === id) callback(...rest);
  };
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}



// Native file-drop capture in the isolated preload world: it resolves
// dropped File objects to paths via webUtils (the only safe source) and
// sends a minimal {kind, sessionId, paths} tuple to main. No file- or
// path-accepting function is ever exposed to the renderer.
const DROP_MAX_FILES = 256; // same bound as src/core/transfer/coordinator.cjs
function hasFiles(event) { return Array.from(event.dataTransfer?.types || []).includes('Files'); }
function dropTarget(event) { return event.target?.closest?.('[data-file-drop="pane"][data-drop-session]'); }
window.addEventListener('dragover', (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = dropTarget(e) ? 'copy' : 'none';
}, true);
window.addEventListener('drop', (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  if (!e.isTrusted) return;
  const target = dropTarget(e);
  const overlay = document.getElementById('tunnels-overlay');
  if (!target || document.querySelector('dialog[open]') || overlay?.hidden === false) return;
  const { fileDrop, dropSession } = target.dataset;
  const files = Array.from(e.dataTransfer.files);
  let paths = [];
  if (files.length && files.length <= DROP_MAX_FILES) {
    try { paths = files.map(f => webUtils.getPathForFile(f)); } catch { /* rejected by main */ }
  }
  ipcRenderer.send(IPC.FILE_DROP, fileDrop, dropSession, paths);
}, true);

contextBridge.exposeInMainWorld('harbor', {
  isMac: process.platform === 'darwin',
  platform: process.platform,
  createSession: (id, request, agentInspect) => ipcRenderer.invoke(IPC.SESSION_CREATE, id, request,
    agentInspect === true && navigator.userActivation?.isActive === true),
  openLogSession: (id, sourceId, ticket = null) => ipcRenderer.invoke(IPC.LOG_OPEN, id, sourceId, ticket),
  openSudoLogSession: (id, sourceId, source) => navigator.userActivation?.isActive
    ? ipcRenderer.invoke(IPC.LOG_OPEN_SUDO, id, sourceId, source)
    : Promise.reject(new Error('Opening sudo logs requires a user gesture')),
  openCommandLogSession: (id, sourceId, command, defaultApp = '') => navigator.userActivation?.isActive
    ? ipcRenderer.invoke(IPC.LOG_OPEN_COMMAND, id, sourceId, command, defaultApp)
    : Promise.reject(new Error('Opening custom log command requires a user gesture')),
  pickOfflineLog: () => navigator.userActivation?.isActive
    ? ipcRenderer.invoke(IPC.LOG_PICK_OFFLINE)
    : Promise.reject(new Error('Importing an offline log requires a user gesture')),
  openOfflineLogSession: (id, token) => ipcRenderer.invoke(IPC.LOG_OPEN_OFFLINE, id, token),
  logAck: (id, batchId) => ipcRenderer.invoke(IPC.LOG_ACK, id, batchId),
  logFilter: (id, filter) => ipcRenderer.invoke(IPC.LOG_FILTER, id, filter),
  logPause: (id, paused) => ipcRenderer.invoke(IPC.LOG_PAUSE, id, paused),
  logOverlayState: (id) => ipcRenderer.invoke(IPC.LOG_OVERLAY_STATE, id),
  logOverlayEdit: (id, operation) => ipcRenderer.invoke(IPC.LOG_OVERLAY_EDIT, id, operation),
  logNotesState: (id, set) => ipcRenderer.invoke(IPC.LOG_NOTES_STATE, id, set),
  logNotesEdit: (id, operation) => ipcRenderer.invoke(IPC.LOG_NOTES_EDIT, id, operation),
  logNotesRemoveSet: (id, name) => navigator.userActivation?.isActive
    ? ipcRenderer.invoke(IPC.LOG_NOTES_REMOVE_SET, id, name)
    : Promise.reject(new Error('Deleting a note set requires a user gesture')),
  logNotesRenameSet: (id, name, newName) => navigator.userActivation?.isActive
    ? ipcRenderer.invoke(IPC.LOG_NOTES_RENAME_SET, id, name, newName)
    : Promise.reject(new Error('Renaming a note set requires a user gesture')),
  logNotesOpen: (id) => navigator.userActivation?.isActive
    ? ipcRenderer.invoke(IPC.LOG_NOTES_OPEN, id)
    : Promise.reject(new Error('Opening notes requires a user gesture')),
  write: (id, data) => ipcRenderer.invoke(IPC.SESSION_WRITE, id, data),
  writeHex: (id, hex) => ipcRenderer.invoke(IPC.SESSION_WRITE_HEX, id, hex),
  scheduledWrite: (id, data) => ipcRenderer.invoke(IPC.SESSION_SCHEDULED_WRITE, id, data),
  // Local agent bridge: toggle + sanitized state; the connection token
  // never crosses this bridge. Review requires an active user gesture.
  agentSetEnabled: (on) => {
    if (typeof navigator !== 'undefined' && navigator.userActivation
      && navigator.userActivation.isActive === false) {
      return Promise.reject(new Error('Enabling the local CLI requires a user gesture'));
    }
    return ipcRenderer.invoke(IPC.AGENT_SET_ENABLED, on === true);
  },
  agentState: () => ipcRenderer.invoke(IPC.AGENT_STATE),
  agentDownloadSkill: () => navigator.userActivation?.isActive
    ? ipcRenderer.invoke(IPC.AGENT_DOWNLOAD_SKILL)
    : Promise.reject(new Error('Download requires a user gesture')),
  agentSyncSessions: (rows) => ipcRenderer.send(IPC.AGENT_SYNC_SESSIONS, rows),
  agentTakeover: (id, enable) => {
    if (typeof navigator !== 'undefined' && navigator.userActivation
      && navigator.userActivation.isActive === false) {
      return Promise.reject(new Error('Takeover requires a user gesture'));
    }
    return ipcRenderer.invoke(IPC.AGENT_TAKEOVER, id, enable === true);
  },
  agentReview: (id, action) => {
    if (typeof navigator !== 'undefined' && navigator.userActivation
      && navigator.userActivation.isActive === false) {
      return Promise.reject(new Error('Review requires a user gesture'));
    }
    return ipcRenderer.invoke(IPC.AGENT_REVIEW, id, action);
  },
  agentQuickBarAccess: (enabled) => {
    if (typeof navigator !== 'undefined' && navigator.userActivation
      && navigator.userActivation.isActive === false) {
      return Promise.reject(new Error('Quick Commands access requires a user gesture'));
    }
    return ipcRenderer.invoke(IPC.AGENT_QUICKBAR_ACCESS, enabled === true);
  },
  agentHighlightAccess: (enabled) => {
    if (typeof navigator !== 'undefined' && navigator.userActivation
      && navigator.userActivation.isActive === false) {
      return Promise.reject(new Error('Highlight rule access requires a user gesture'));
    }
    return ipcRenderer.invoke(IPC.AGENT_HIGHLIGHT_ACCESS, enabled === true);
  },
  agentQuickBarWrite: (requestId, state) => ipcRenderer.invoke(IPC.AGENT_QUICKBAR_WRITE, requestId, state),
  agentQuickBarReply: (requestId, result) => ipcRenderer.send(IPC.AGENT_QUICKBAR_REPLY, requestId, result),
  onAgentQuickBarRequest: (cb) => {
    if (typeof cb !== 'function') throw new Error('callback required');
    const receive = (_event, requestId, request) => cb(requestId, request);
    ipcRenderer.on(IPC.AGENT_QUICKBAR_REQUEST, receive);
    return () => ipcRenderer.removeListener(IPC.AGENT_QUICKBAR_REQUEST, receive);
  },
  onAgentChanged: (cb) => {
    if (typeof cb !== 'function') throw new Error('callback required');
    const fn = () => cb();
    ipcRenderer.on(IPC.AGENT_CHANGED, fn);
    return () => ipcRenderer.removeListener(IPC.AGENT_CHANGED, fn);
  },
  resize: (id, cols, rows) => ipcRenderer.invoke(IPC.SESSION_RESIZE, id, cols, rows),
  close: (id) => ipcRenderer.invoke(IPC.SESSION_CLOSE, id),
  onData: (id, cb) => subscribe(IPC.SESSION_DATA, id, cb),
  onExit: (id, cb) => subscribe(IPC.SESSION_EXIT, id, cb),
  onRecovery: (id, cb) => subscribe(IPC.SESSION_RECOVERY, id, cb),
  sessionLog: (id, action) => ipcRenderer.invoke(IPC.SESSION_LOG, id, action),
  autoLog: (action) => ipcRenderer.invoke(IPC.SESSION_AUTO_LOG, action),
  scpTransfer: (id, action, remotePath) => ipcRenderer.invoke(IPC.SFTP_TRANSFER, id, action, remotePath),
  onLogState: (id, cb) => subscribe(IPC.SESSION_LOGSTATE, id, cb),
  onLogBatch: (id, cb) => subscribe(IPC.LOG_BATCH, id, cb),
  onLogsState: (id, cb) => subscribe(IPC.LOG_STATE, id, cb),
  onLogsNotesChanged: (id, cb) => subscribe(IPC.LOG_NOTES_CHANGED, id, cb),
  onLogOpenRequest: (cb) => {
    if (typeof cb !== 'function') throw new Error('callback required');
    const receive = (_event, sourceId, ticket) => cb(sourceId, ticket);
    ipcRenderer.on(IPC.LOG_OPEN_REQUEST, receive);
    return () => ipcRenderer.removeListener(IPC.LOG_OPEN_REQUEST, receive);
  },
  listSerialPorts: () => ipcRenderer.invoke(IPC.SERIAL_LIST),
  sendSerialPassword: (id, token, revision, entryId) => navigator.userActivation.isActive
    ? ipcRenderer.invoke(IPC.SERIAL_PASSWORD, id, token, revision, entryId)
    : Promise.resolve(false),
  chooseIdentity: () => ipcRenderer.invoke(IPC.ONEKEY_CHOOSE_IDENTITY),
  readOneKeys: () => ipcRenderer.invoke(IPC.ONEKEY_READ),
  readSessionStore: () => ipcRenderer.invoke(IPC.SESSIONS_READ),
  writeSessionStore: (state) => ipcRenderer.invoke(IPC.SESSIONS_WRITE, state),
  readQuickBar: () => ipcRenderer.invoke(IPC.QUICKBAR_READ),
  writeQuickBar: (state) => ipcRenderer.invoke(IPC.QUICKBAR_WRITE, state),
  highlightRead: () => ipcRenderer.invoke(IPC.HIGHLIGHT_READ),
  highlightOpen: () => {
    if (typeof navigator !== 'undefined' && navigator.userActivation
      && navigator.userActivation.isActive === false) {
      return Promise.reject(new Error('Opening highlight rules requires a user gesture'));
    }
    return ipcRenderer.invoke(IPC.HIGHLIGHT_OPEN);
  },
  onHighlightChanged: (cb) => {
    if (typeof cb !== 'function') throw new Error('callback required');
    const fn = () => cb();
    ipcRenderer.on(IPC.HIGHLIGHT_CHANGED, fn);
    return () => ipcRenderer.removeListener(IPC.HIGHLIGHT_CHANGED, fn);
  },
  saveOneKeys: (revision, store, edits) => ipcRenderer.invoke(IPC.ONEKEY_SAVE, revision, store, edits),
  revealOneKeyPassword: (revision, id) => navigator.userActivation.isActive
    ? ipcRenderer.invoke(IPC.ONEKEY_REVEAL, revision, id)
    : Promise.reject(new Error('Password reveal requires a user gesture')),
  // Clipboard reads additionally require an active user gesture where the
  // UA API exists — a background script path never reaches the IPC. When
  // no gesture is present we resolve empty so the caller opens its blank
  // editable form instead of touching the clipboard at all.
  readPaste: () => {
    if (typeof navigator !== 'undefined' && navigator.userActivation
      && navigator.userActivation.isActive === false) {
      return Promise.resolve({ text: '', noGesture: true });
    }
    return ipcRenderer.invoke(IPC.CLIPBOARD_READ_PASTE);
  },
  modemStart: (id, protocol, direction) => ipcRenderer.invoke(IPC.MODEM_START, id, protocol, direction),
  modemCancel: (id) => ipcRenderer.invoke(IPC.MODEM_CANCEL, id),
  onModemProgress: (id, cb) => subscribe(IPC.MODEM_PROGRESS, id, cb),
  onModemDone: (id, cb) => subscribe(IPC.MODEM_DONE, id, cb),
  setOpacity: (percent) => ipcRenderer.invoke(IPC.WINDOW_OPACITY, percent),
  appVersion: () => ipcRenderer.invoke(IPC.APP_VERSION),
  checkForUpdates: () => navigator.userActivation?.isActive
    ? ipcRenderer.invoke(IPC.APP_CHECK_UPDATES)
    : Promise.reject(new Error('Checking updates requires a user gesture')),
  cancelUpdate: () => navigator.userActivation?.isActive
    ? ipcRenderer.invoke(IPC.APP_CANCEL_UPDATE)
    : Promise.reject(new Error('Canceling updates requires a user gesture')),
  onUpdateProgress: (cb) => {
    if (typeof cb !== 'function') throw new Error('callback required');
    const receive = (_event, progress) => {
      if ((progress?.phase === 'checking' || progress?.phase === 'download')
        && Number.isInteger(progress.percent) && progress.percent >= 0 && progress.percent <= 100) cb(progress);
    };
    ipcRenderer.on(IPC.APP_UPDATE_PROGRESS, receive);
    return () => ipcRenderer.removeListener(IPC.APP_UPDATE_PROGRESS, receive);
  },
  lockState: () => ipcRenderer.invoke(IPC.LOCK_STATE),
  applyLock: (action, current, next) => ipcRenderer.invoke(IPC.LOCK_APPLY, action, current, next),
  onLockState: (cb) => {
    const fn = (_e, state) => cb(state);
    ipcRenderer.on(IPC.LOCK_CHANGED, fn);
    return () => ipcRenderer.removeListener(IPC.LOCK_CHANGED, fn);
  },
  // Online search opens the user's browser: require an active user gesture
  // up front (same gate as readPaste) and reject outright when absent.
  // Copy-on-select: same active-gesture requirement as searchOnline.
  copySelection: (text) => {
    if (typeof navigator !== 'undefined' && navigator.userActivation
      && navigator.userActivation.isActive === false) {
      return Promise.reject(new Error('Copy requires a user gesture'));
    }
    return ipcRenderer.invoke(IPC.CLIPBOARD_COPY_SELECTION, text);
  },
  exportOutline: (commands) => {
    if (typeof navigator !== 'undefined' && navigator.userActivation
      && navigator.userActivation.isActive === false) {
      return Promise.reject(new Error('Export requires a user gesture'));
    }
    return ipcRenderer.invoke(IPC.OUTLINE_EXPORT, commands);
  },
  searchOnline: (key, query) => {
    if (typeof navigator !== 'undefined' && navigator.userActivation
      && navigator.userActivation.isActive === false) {
      return Promise.reject(new Error('Search requires a user gesture'));
    }
    return ipcRenderer.invoke(IPC.SEARCH_ONLINE, key, query);
  },
  // Built-in SSH: one main-driven credential prompt per window; the reply
  // carries only the session id, prompt token, and answer strings.
  onSshPrompt: (id, cb) => subscribe(IPC.SSH_PROMPT, id, cb),
  onSshPromptClosed: (id, cb) => subscribe(IPC.SSH_PROMPT_CLOSED, id, cb),
  replySsh: (id, token, answers) => ipcRenderer.invoke(IPC.SSH_REPLY, id, token, answers),
  onOneKeyPasswordStatus: (cb) => {
    if (typeof cb !== 'function') throw new Error('callback required');
    const receive = (_event, id, result) => cb(id, result);
    ipcRenderer.on(IPC.ONEKEY_PASSWORD_STATUS, receive);
    return () => ipcRenderer.removeListener(IPC.ONEKEY_PASSWORD_STATUS, receive);
  },
  // SFTP transfer dock events and cancel (token-scoped, one job per window).
  onSftpTransfer: (cb) => {
    if (typeof cb !== 'function') throw new Error('callback required');
    const receive = (_event, payload) => cb(payload);
    ipcRenderer.on(IPC.SFTP_TRANSFER_STATE, receive);
    return () => ipcRenderer.removeListener(IPC.SFTP_TRANSFER_STATE, receive);
  },
  cancelSftpTransfer: (token) => ipcRenderer.invoke(IPC.SFTP_CANCEL_TRANSFER, token),
  // Automatic ZMODEM (rz/sz) state events + consent actions. Token- and
  // session-scoped; no path or file API crosses the bridge.
  // Accepted agent command published to the owning session's Outline
  // recorder after the wire write was accepted — text only, no paths.
  onAgentSent: (id, cb) => subscribe(IPC.AGENT_SENT, id, cb),
  onAgentResult: (id, cb) => subscribe(IPC.AGENT_RESULT, id, cb),
  onAutoZ: (cb) => {
    if (typeof cb !== 'function') throw new Error('callback required');
    const receive = (_event, payload) => cb(payload);
    ipcRenderer.on(IPC.ZMODEM_STATE, receive);
    return () => ipcRenderer.removeListener(IPC.ZMODEM_STATE, receive);
  },
  chooseAutoZ: (id, token, policy = 'skip') => ipcRenderer.invoke(IPC.ZMODEM_CHOOSE, id, token, policy),
  cancelAutoZ: (id, token) => ipcRenderer.invoke(IPC.ZMODEM_CANCEL_AUTO, id, token),
});
