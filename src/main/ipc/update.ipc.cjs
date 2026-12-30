'use strict';

const path = require('node:path');
const IPC = require('../../shared/ipc-channels.cjs');
const { checkStableRelease, downloadRelease } = require('../../core/workspace/release-update.cjs');

function registerUpdateIpc({
  ipcMain, app, dialog, shell, isOwnFrame, getMainWindow,
  platform = process.platform, arch = process.arch,
  check = checkStableRelease, download = downloadRelease,
}) {
  let active = null;
  const cancel = () => { active?.abort.abort(); };

  ipcMain.handle(IPC.APP_CANCEL_UPDATE, (event) => {
    const win = getMainWindow();
    if (!isOwnFrame(event) || !win || win.isDestroyed() || win.webContents.isDestroyed()
      || !(win.isFocused() || event.sender.isFocused?.())) return false;
    if (!active || active.sender !== event.sender) return false;
    cancel();
    return true;
  });

  ipcMain.handle(IPC.APP_CHECK_UPDATES, async (event) => {
    const win = getMainWindow();
    if (!isOwnFrame(event) || !win || win.isDestroyed() || win.webContents.isDestroyed()
      || !(win.isFocused() || event.sender.isFocused?.())) return { status: 'unavailable' };
    if (active) return { status: 'busy' };
    const abort = new AbortController();
    const op = { abort, sender: event.sender };
    active = op;
    const live = () => active === op && !abort.signal.aborted && getMainWindow() === win
      && !win.isDestroyed() && !win.webContents.isDestroyed() && isOwnFrame(event);
    const focused = () => win.isFocused() || event.sender.isFocused?.();
    const progress = (phase, percent) => {
      if (!live()) return;
      try { win.webContents.send(IPC.APP_UPDATE_PROGRESS, { phase, percent }); } catch { /* renderer gone */ }
    };
    const notice = async (message, detail = '') => {
      if (!live() || !focused()) return;
      await dialog.showMessageBox(win, {
        type: 'info', title: 'Check for Updates', message, detail,
        buttons: ['OK'], defaultId: 0, cancelId: 0, noLink: true, signal: abort.signal,
      });
    };
    try {
      progress('checking', 0);
      const current = app.getVersion();
      const result = await check(current, { signal: abort.signal });
      if (!live()) return { status: 'canceled' };
      if (result.status === 'none') {
        await notice('No stable release has been published.', 'Please try again later.');
        return { status: live() ? 'none' : 'canceled' };
      }
      if (result.status === 'current' || result.status === 'ahead') {
        await notice(result.status === 'current' ? 'Harbor Terminal is up to date.'
          : 'No newer stable version is available.', `Current: ${current}\nLatest stable: ${result.version}`);
        return { status: live() ? result.status : 'canceled' };
      }
      if (result.status !== 'available' || !result.asset) throw new Error('invalid result');
      if (platform !== 'win32' || arch !== 'x64') {
        await notice('A newer stable release is available.',
          `Current: ${current}\nLatest stable: ${result.version}\n\nThe portable download is available only for Windows x64.`);
        return { status: live() ? 'unsupported' : 'canceled' };
      }
      const sizeMiB = (result.asset.size / (1024 * 1024)).toFixed(1);
      if (!live() || !focused()) return { status: 'canceled' };
      const answer = await dialog.showMessageBox(win, {
        type: 'question', title: 'Check for Updates',
        message: `Stable version ${result.version} is available.`,
        detail: `Current: ${current}\nLatest stable: ${result.version}\n\nDownload the Windows x64 portable ZIP (${sizeMiB} MiB) from GitHub? SHA-256 will be verified. Extract it manually; Harbor Terminal will not install, overwrite files, restart, or close sessions.`,
        buttons: ['Cancel', 'Download Update'], defaultId: 0, cancelId: 0, noLink: true, signal: abort.signal,
      });
      if (!live()) return { status: 'canceled' };
      if (answer.response !== 1) return { status: 'canceled' };
      progress('download', 0);
      const file = await download(result.asset, {
        directory: app.getPath('downloads'), signal: abort.signal,
        onProgress: (percent) => {
          if (Number.isInteger(percent) && percent >= 0 && percent <= 100) progress('download', percent);
        },
      });
      if (!live()) return { status: 'canceled' };
      if (focused()) {
        try { shell.showItemInFolder(file); } catch { /* saved, but not revealed */ }
      }
      return { status: 'downloaded', name: path.basename(file) };
    } catch (err) {
      if (!live()) return { status: 'canceled' };
      const detail = err?.code === 'rate'
        ? 'GitHub is limiting requests. Please try again later.'
        : err?.code === 'asset' || err?.code === 'integrity'
          ? 'The portable update is unavailable or failed verification. Please try again later.'
          : err?.code === 'disk'
            ? 'Could not save the update. Check free space and permissions in Downloads. A filesystem that supports hard links is required.'
            : 'The update could not be checked or downloaded. Please check your connection and try again.';
      try { await notice('Update unavailable.', detail); } catch { /* canceled */ }
      return { status: live() ? 'unavailable' : 'canceled' };
    } finally {
      if (active === op) active = null;
    }
  });
  return { cancel };
}

module.exports = { registerUpdateIpc };
