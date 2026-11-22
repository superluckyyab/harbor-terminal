'use strict';

const { contextBridge, ipcRenderer } = require('electron');

function subscribe(channel, id, callback) {
  if (typeof callback !== 'function') throw new Error('callback required');
  const listener = (_event, sessionId, ...rest) => {
    if (sessionId === id) callback(...rest);
  };
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('harbor', {
  isMac: process.platform === 'darwin',
  createSession: (id, request) => ipcRenderer.invoke('session:create', id, request),
  write: (id, data) => ipcRenderer.invoke('session:write', id, data),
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
  filerChoose: () => ipcRenderer.invoke('filer:choose'),
  filerNavigate: (action, name) => ipcRenderer.invoke('filer:navigate', action, name),
  filerMutate: (action, name, newName) => ipcRenderer.invoke('filer:mutate', action, name, newName),
  sftpConnect: (id) => ipcRenderer.invoke('sftp:connect', id),
  sftpDisconnect: () => ipcRenderer.invoke('sftp:disconnect'),
  sftpNav: (action, name) => ipcRenderer.invoke('sftp:nav', action, name),
  sftpUpload: () => ipcRenderer.invoke('sftp:upload'),
  sftpDownload: (name) => ipcRenderer.invoke('sftp:download', name),
  sftpMutate: (action, name, newName) => ipcRenderer.invoke('sftp:mutate', action, name, newName),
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
});
