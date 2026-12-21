'use strict';

// Storage IPC boundary: session metadata, OneKey vault access, and the
// native identity-file picker. Stores live in core/storage; this module
// only validates frame ownership across async boundaries and forwards.

const { app, dialog, ipcMain, safeStorage } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const IPC = require('../../shared/ipc-channels.cjs');
const { createSessionStore } = require('../../core/storage/sessions.cjs');
const { createQuickBarStore } = require('../../core/storage/quickbar.cjs');
const { createOneKeyStore } = require('../../core/storage/onekey.cjs');
const { validateIdentityFile } = require('../../core/storage/options.cjs');

function registerStorageIpc({ isOwnFrame, getMainWindow }) {
  // Session/Recent metadata store: an independent atomic userData file next
  // to — never merged into — the OneKey credential vault. It contains endpoint
  // metadata and optional OneKey references only; no passwords, key material,
  // challenge responses, or terminal output cross this IPC surface.
  let sessionStore = null;
  function getSessionStore() {
    if (!sessionStore) {
      sessionStore = createSessionStore(
        path.join(app.getPath('userData'), 'sessions.v1.json'));
    }
    return sessionStore;
  }

  let quickBarStore = null;
  function getQuickBarStore() {
    if (!quickBarStore) {
      quickBarStore = createQuickBarStore(
        path.join(app.getPath('userData'), 'quickbar.v1.json'));
    }
    return quickBarStore;
  }

  // OneKey credential vault: one atomic userData file mixing sanitized
  // metadata with safeStorage-encrypted credential rows. Lazily created;
  // every grant re-checks frame ownership across each async boundary.
  let oneKeyStore = null;
  function getOneKeyStore() {
    if (!oneKeyStore) {
      oneKeyStore = createOneKeyStore(
        path.join(app.getPath('userData'), 'onekeys.v1.json'), {
          async encrypt(text) {
            const available = ['darwin', 'win32'].includes(process.platform)
              && await safeStorage.isAsyncEncryptionAvailable();
            if (!available) {
              throw new Error('OS credential storage is unavailable');
            }
            return safeStorage.encryptStringAsync(text);
          },
          async decrypt(buffer) {
            const { result } = await safeStorage.decryptStringAsync(buffer);
            return result;
          },
        });
    }
    return oneKeyStore;
  }

  ipcMain.handle(IPC.SESSIONS_READ, async (event) => {
    if (!isOwnFrame(event)) throw new Error('Rejected sender');
    const snapshot = await getSessionStore().read();
    if (!isOwnFrame(event)) throw new Error('Rejected sender');
    return snapshot;
  });

  ipcMain.handle(IPC.SESSIONS_WRITE, async (event, state) => {
    if (!isOwnFrame(event)) throw new Error('Rejected sender');
    return getSessionStore().write(state, () => isOwnFrame(event));
  });

  ipcMain.handle(IPC.QUICKBAR_READ, async (event) => {
    if (!isOwnFrame(event)) throw new Error('Rejected sender');
    const snapshot = await getQuickBarStore().read();
    if (!isOwnFrame(event)) throw new Error('Rejected sender');
    return snapshot;
  });

  ipcMain.handle(IPC.QUICKBAR_WRITE, async (event, state) => {
    if (!isOwnFrame(event)) throw new Error('Rejected sender');
    return getQuickBarStore().write(state, () => isOwnFrame(event));
  });

  ipcMain.handle(IPC.ONEKEY_READ, async (event) => {
    if (!isOwnFrame(event)) throw new Error('Rejected sender');
    const snapshot = await getOneKeyStore().snapshot();
    if (!isOwnFrame(event)) throw new Error('Rejected sender');
    return snapshot;
  });

  ipcMain.handle(IPC.ONEKEY_SAVE, async (event, revision, store, edits) => {
    if (!isOwnFrame(event)) throw new Error('Rejected sender');
    return getOneKeyStore().save(revision, store, edits, () => isOwnFrame(event));
  });

  ipcMain.handle(IPC.ONEKEY_REVEAL, async (event, revision, id) => {
    if (!isOwnFrame(event)) throw new Error('Rejected sender');
    return getOneKeyStore().reveal(revision, id, () => isOwnFrame(event));
  });

  // OneKey SSH identity picker: native open-file dialog, returns a validated
  // path only — key bytes are read by the transport later as before.
  ipcMain.handle(IPC.ONEKEY_CHOOSE_IDENTITY, async (event) => {
    if (!isOwnFrame(event)) throw new Error('Rejected sender');
    const res = await dialog.showOpenDialog(getMainWindow(), {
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

  return { getSessionStore, getQuickBarStore, getOneKeyStore };
}

module.exports = { registerStorageIpc };
