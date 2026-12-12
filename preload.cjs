'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');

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
const DROP_MAX_FILES = 256; // same bound as transfer-file.cjs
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
  ipcRenderer.send('file:drop', fileDrop, dropSession, paths);
}, true);

contextBridge.exposeInMainWorld('harbor', {
  isMac: process.platform === 'darwin',
  createSession: (id, request, agentInspect) => ipcRenderer.invoke('session:create', id, request,
    agentInspect === true && navigator.userActivation?.isActive === true),
  write: (id, data) => ipcRenderer.invoke('session:write', id, data),
  scheduledWrite: (id, data) => ipcRenderer.invoke('session:scheduled-write', id, data),
  // Local agent bridge: toggle + sanitized state; the connection token
  // never crosses this bridge. Review requires an active user gesture.
  agentSetEnabled: (on) => {
    if (typeof navigator !== 'undefined' && navigator.userActivation
      && navigator.userActivation.isActive === false) {
      return Promise.reject(new Error('Enabling the local CLI requires a user gesture'));
    }
    return ipcRenderer.invoke('agent:set-enabled', on === true);
  },
  agentState: () => ipcRenderer.invoke('agent:state'),
  agentDownloadSkill: () => navigator.userActivation?.isActive
    ? ipcRenderer.invoke('agent:download-skill')
    : Promise.reject(new Error('Download requires a user gesture')),
  agentSyncSessions: (rows) => ipcRenderer.send('agent:sync-sessions', rows),
  agentTakeover: (id, enable) => {
    if (typeof navigator !== 'undefined' && navigator.userActivation
      && navigator.userActivation.isActive === false) {
      return Promise.reject(new Error('Takeover requires a user gesture'));
    }
    return ipcRenderer.invoke('agent:takeover', id, enable === true);
  },
  agentReview: (id, action) => {
    if (typeof navigator !== 'undefined' && navigator.userActivation
      && navigator.userActivation.isActive === false) {
      return Promise.reject(new Error('Review requires a user gesture'));
    }
    return ipcRenderer.invoke('agent:review', id, action);
  },
  onAgentChanged: (cb) => {
    if (typeof cb !== 'function') throw new Error('callback required');
    const fn = () => cb();
    ipcRenderer.on('agent:changed', fn);
    return () => ipcRenderer.removeListener('agent:changed', fn);
  },
  resize: (id, cols, rows) => ipcRenderer.invoke('session:resize', id, cols, rows),
  close: (id) => ipcRenderer.invoke('session:close', id),
  onData: (id, cb) => subscribe('session:data', id, cb),
  onExit: (id, cb) => subscribe('session:exit', id, cb),
  sessionLog: (id, action) => ipcRenderer.invoke('session:log', id, action),
  autoLog: (action) => ipcRenderer.invoke('session:auto-log', action),
  scpTransfer: (id, action, remotePath) => ipcRenderer.invoke('scp:transfer', id, action, remotePath),
  onLogState: (id, cb) => subscribe('session:logstate', id, cb),
  listSerialPorts: () => ipcRenderer.invoke('serial:list'),
  chooseIdentity: () => ipcRenderer.invoke('onekey:choose-identity'),
  readOneKeys: () => ipcRenderer.invoke('onekey:read'),
  readSessionStore: () => ipcRenderer.invoke('sessions:read'),
  writeSessionStore: (state) => ipcRenderer.invoke('sessions:write', state),
  saveOneKeys: (revision, store, edits) => ipcRenderer.invoke('onekey:save', revision, store, edits),
  revealOneKeyPassword: (revision, id) => navigator.userActivation.isActive
    ? ipcRenderer.invoke('onekey:reveal', revision, id)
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
    return ipcRenderer.invoke('clipboard:read-paste');
  },
  modemStart: (id, protocol, direction) => ipcRenderer.invoke('modem:start', id, protocol, direction),
  modemCancel: (id) => ipcRenderer.invoke('modem:cancel', id),
  onModemProgress: (id, cb) => subscribe('modem:progress', id, cb),
  onModemDone: (id, cb) => subscribe('modem:done', id, cb),
  setOpacity: (percent) => ipcRenderer.invoke('window:opacity', percent),
  appVersion: () => ipcRenderer.invoke('app:version'),
  lockState: () => ipcRenderer.invoke('lock:state'),
  applyLock: (action, current, next) => ipcRenderer.invoke('lock:apply', action, current, next),
  onLockState: (cb) => {
    const fn = (_e, state) => cb(state);
    ipcRenderer.on('lock:changed', fn);
    return () => ipcRenderer.removeListener('lock:changed', fn);
  },
  // Online search opens the user's browser: require an active user gesture
  // up front (same gate as readPaste) and reject outright when absent.
  // Copy-on-select: same active-gesture requirement as searchOnline.
  copySelection: (text) => {
    if (typeof navigator !== 'undefined' && navigator.userActivation
      && navigator.userActivation.isActive === false) {
      return Promise.reject(new Error('Copy requires a user gesture'));
    }
    return ipcRenderer.invoke('clipboard:copy-selection', text);
  },
  searchOnline: (key, query) => {
    if (typeof navigator !== 'undefined' && navigator.userActivation
      && navigator.userActivation.isActive === false) {
      return Promise.reject(new Error('Search requires a user gesture'));
    }
    return ipcRenderer.invoke('search:online', key, query);
  },
  // Built-in SSH: one main-driven credential prompt per window; the reply
  // carries only the session id, prompt token, and answer strings.
  onSshPrompt: (id, cb) => subscribe('ssh:prompt', id, cb),
  onSshPromptClosed: (id, cb) => subscribe('ssh:prompt-closed', id, cb),
  replySsh: (id, token, answers) => ipcRenderer.invoke('ssh:reply', id, token, answers),
  // SFTP transfer dock events and cancel (token-scoped, one job per window).
  onSftpTransfer: (cb) => {
    if (typeof cb !== 'function') throw new Error('callback required');
    const receive = (_event, payload) => cb(payload);
    ipcRenderer.on('sftp:transfer-state', receive);
    return () => ipcRenderer.removeListener('sftp:transfer-state', receive);
  },
  cancelSftpTransfer: (token) => ipcRenderer.invoke('sftp:cancel-transfer', token),
  // Automatic ZMODEM (rz/sz) state events + consent actions. Token- and
  // session-scoped; no path or file API crosses the bridge.
  // Accepted agent command published to the owning session's Outline
  // recorder after the wire write was accepted — text only, no paths.
  onAgentSent: (id, cb) => subscribe('agent:sent', id, cb),
  onAgentResult: (id, cb) => subscribe('agent:result', id, cb),
  onAutoZ: (cb) => {
    if (typeof cb !== 'function') throw new Error('callback required');
    const receive = (_event, payload) => cb(payload);
    ipcRenderer.on('zmodem:state', receive);
    return () => ipcRenderer.removeListener('zmodem:state', receive);
  },
  chooseAutoZ: (id, token, policy = 'skip') => ipcRenderer.invoke('zmodem:choose', id, token, policy),
  cancelAutoZ: (id, token) => ipcRenderer.invoke('zmodem:cancel-auto', id, token),
});
