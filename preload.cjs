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
  createSession: (id, request) => ipcRenderer.invoke('session:create', id, request),
  write: (id, data) => ipcRenderer.invoke('session:write', id, data),
  resize: (id, cols, rows) => ipcRenderer.invoke('session:resize', id, cols, rows),
  close: (id) => ipcRenderer.invoke('session:close', id),
  onData: (id, cb) => subscribe('session:data', id, cb),
  onExit: (id, cb) => subscribe('session:exit', id, cb),
  listSerialPorts: () => ipcRenderer.invoke('serial:list'),
  filerChoose: () => ipcRenderer.invoke('filer:choose'),
  filerNavigate: (action, name) => ipcRenderer.invoke('filer:navigate', action, name),
});
