'use strict';

// Transfer IPC boundary. The coordinator/state machines remain in core and
// the window-specific transfer assembly remains in main; this module owns
// the channel contracts, sender checks, token matching, and forwarding.

const { ipcMain } = require('electron');
const IPC = require('../../shared/ipc-channels.cjs');

function registerTransferIpc({
  isOwnFrame, validateSessionId, sftpTransfers, abortSftpTransfer, handleFileDrop,
  modemStates, chooseZ, cancelModem, validZPolicy, lockEpoch,
}) {
  ipcMain.handle(IPC.SFTP_CANCEL_TRANSFER, (event, token) => {
    if (!isOwnFrame(event)) return false;
    const st = sftpTransfers.get(event.sender.id);
    return Boolean(st && st.token === token && st.display.cancelable
      && abortSftpTransfer(event.sender.id));
  });

  ipcMain.on(IPC.FILE_DROP, (event, surface, id, paths) => {
    void handleFileDrop(event, surface, id, paths);
  });

  ipcMain.handle(IPC.ZMODEM_CHOOSE, async (event, id, token, policy) => {
    if (!isOwnFrame(event)) return false;
    validateSessionId(id);
    const st = modemStates.get(event.sender.id);
    if (!st?.automatic || st.sessionId !== id || st.token !== token
      || st.owner !== event.senderFrame || st.epoch !== lockEpoch()
      || st.phase !== 'offer' || st.busy) return false;
    if (policy !== undefined && !validZPolicy(policy, st.direction)) return false;
    await chooseZ(st, event, policy || 'skip');
    return true;
  });

  ipcMain.handle(IPC.ZMODEM_CANCEL_AUTO, (event, id, token) => {
    if (!isOwnFrame(event)) return false;
    validateSessionId(id);
    const st = modemStates.get(event.sender.id);
    if (!st?.automatic || st.sessionId !== id || st.token !== token
      || st.owner !== event.senderFrame || st.epoch !== lockEpoch()) return false;
    cancelModem(event.sender.id, st, 'canceled');
    return true;
  });

  ipcMain.handle(IPC.MODEM_CANCEL, (event, id) => {
    if (!isOwnFrame(event)) throw new Error('Rejected sender');
    validateSessionId(id);
    const st = modemStates.get(event.sender.id);
    if (!st || st.sessionId !== id) return false;
    // Only a live wire can be canceled this way — a picker in 'choosing' is
    // dismissed by its own Cancel and a 'saving' transfer must finalize.
    if (st.phase !== 'wire') return false;
    cancelModem(event.sender.id, st, 'canceled');
    return true;
  });
}

module.exports = { registerTransferIpc };
