'use strict';

const { app, ipcMain, shell } = require('electron');
const path = require('node:path');
const IPC = require('../../shared/ipc-channels.cjs');
const { createHighlightStore } = require('../../core/terminal/highlight-store.cjs');

function registerHighlightIpc({ isOwnFrame, getMainWindow }) {
  let store = null;

  function getHighlightStore() {
    if (!store) {
      store = createHighlightStore({
        dir: path.join(app.getPath('userData'), 'highlight'),
        onChanged() {
          const win = getMainWindow();
          if (!win || win.isDestroyed()) return;
          try { win.webContents.send(IPC.HIGHLIGHT_CHANGED); } catch { /* gone */ }
        },
      });
      store.watch();
    }
    return store;
  }

  ipcMain.handle(IPC.HIGHLIGHT_READ, async (event) => {
    if (!isOwnFrame(event)) throw new Error('Rejected sender');
    const store = getHighlightStore();
    await store.watch();
    const snapshot = await store.load();
    if (!isOwnFrame(event)) throw new Error('Rejected sender');
    return snapshot;
  });

  ipcMain.handle(IPC.HIGHLIGHT_OPEN, async (event) => {
    if (!isOwnFrame(event)) throw new Error('Rejected sender');
    const win = getMainWindow();
    if (!win || win.isDestroyed()
        || (!win.isFocused() && !event.sender.isFocused())) {
      return { ok: false, error: 'window not focused' };
    }
    const file = await getHighlightStore().ensureUserFile();
    if (!isOwnFrame(event)) throw new Error('Rejected sender');
    const openError = await shell.openPath(file);
    if (!isOwnFrame(event)) throw new Error('Rejected sender');
    if (openError) {
      shell.showItemInFolder(file);
      return { ok: true, path: file, fallback: true };
    }
    return { ok: true, path: file };
  });

  return {
    getHighlightStore,
    close() { store?.close(); },
  };
}

module.exports = { registerHighlightIpc };
