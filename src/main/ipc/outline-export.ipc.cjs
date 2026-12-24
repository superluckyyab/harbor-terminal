'use strict';

const IPC = require('../../shared/ipc-channels.cjs');
const { formatOutlineExport, validateOutlineCommands } = require('../../shared/outline-export.cjs');

function registerOutlineExportIpc({
  ipcMain, isOwnFrame, getMainWindow, pickSaveTarget, savePickedFile,
}) {
  ipcMain.handle(IPC.OUTLINE_EXPORT, async (event, input) => {
    if (!isOwnFrame(event)) throw new Error('Rejected sender');
    const commands = validateOutlineCommands(input);
    const win = getMainWindow();
    if (!(win?.isFocused?.() || event.sender?.isFocused?.())) {
      throw new Error('Window not focused');
    }
    if (commands.length === 0) return { empty: true };
    const target = await pickSaveTarget(win, {
      defaultPath: 'harbor-outline.txt',
      filters: [{ name: 'Text files', extensions: ['txt'] }],
    }, () => isOwnFrame(event));
    if (!isOwnFrame(event)) throw new Error('Rejected sender');
    if (!target) return { canceled: true };
    const data = Buffer.from(formatOutlineExport(commands), 'utf8');
    await savePickedFile(target, data, () => isOwnFrame(event));
    if (!isOwnFrame(event)) throw new Error('Rejected sender');
    return { saved: true, name: target.leaf, count: commands.length };
  });
}

module.exports = { registerOutlineExportIpc };
