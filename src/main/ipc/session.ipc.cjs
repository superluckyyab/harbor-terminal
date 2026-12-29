'use strict';

// Session input/lifecycle IPC. Creation remains assembled in main because
// it binds runtime, logging, transfer policy, and window ownership; these
// handlers are the narrower live-session write/resize/close surface.

const { ipcMain } = require('electron');
const IPC = require('../../shared/ipc-channels.cjs');

function registerSessionIpc({
  isOwnFrame, sessions, validateSessionId, entryTextWrite, cancelModem, destroySession, maxWriteBytes,
}) {
  ipcMain.handle(IPC.SESSION_WRITE, (event, id, data) => {
    if (!isOwnFrame(event)) throw new Error('Rejected sender');
    validateSessionId(id);
    if (typeof data !== 'string' || data.length === 0 || Buffer.byteLength(data, 'utf8') > maxWriteBytes) {
      throw new Error('Invalid write payload');
    }
    const entry = sessions.get(id);
    if (!entry || entry.webContentsId !== event.sender.id) return false;
    // A binary transfer exclusively owns the wire: text writes are rejected
    // independently of whatever the renderer believes is active. An offered
    // or live auto-ZMODEM accepts only a control cancel — ^C or CAN pressed
    // twice within a second; every other byte is blocked, never parsed.
    if (entry.modem) {
      const st = entry.modem;
      if (st.automatic) {
        if (data === '\x03') { cancelModem(event.sender.id, st, 'canceled'); return true; }
        if (data === '\x18') {
          const now = performance.now();
          if (st.lastCancelKey > 0 && now - st.lastCancelKey < 1000) {
            st.lastCancelKey = 0;
            cancelModem(event.sender.id, st, 'canceled');
          } else st.lastCancelKey = now;
          return true;
        }
        st.lastCancelKey = 0;
      }
      return false;
    }
    // Charset-encode typed input for legacy transports; adapters report false
    // only when the write could not be accepted (closed port/process).
    return entryTextWrite(entry, data);
  });

  // Scheduled-send variant: identical ownership/encoding path as
  // session:write but a scheduled unit is never a transfer control — a live
  // modem/auto-Z wire rejects it outright (no ^C/CAN cancellation side
  // effects), and a thrown transport error surfaces to the renderer which
  // reports it as a stopped scheduled round.
  ipcMain.handle(IPC.SESSION_SCHEDULED_WRITE, (event, id, data) => {
    if (!isOwnFrame(event)) throw new Error('Rejected sender');
    validateSessionId(id);
    if (typeof data !== 'string' || data.length === 0 || Buffer.byteLength(data, 'utf8') > maxWriteBytes) {
      throw new Error('Invalid write payload');
    }
    const entry = sessions.get(id);
    if (!entry || entry.webContentsId !== event.sender.id) return false;
    if (entry.modem) return false; // a transfer owns the wire — never write through
    return entryTextWrite(entry, data);
  });

  // Hex writes are exact bytes for raw-capable transports only. Validate
  // the canonical string before allocating the output Buffer, and never
  // tunnel through text encoding/fallback paths.
  ipcMain.handle(IPC.SESSION_WRITE_HEX, (event, id, hex) => {
    if (!isOwnFrame(event)) throw new Error('Rejected sender');
    validateSessionId(id);
    if (typeof hex !== 'string' || hex.length === 0 || hex.length % 2 !== 0
      || hex.length / 2 > maxWriteBytes || !/^[0-9a-fA-F]+$/.test(hex)) {
      throw new Error('Invalid hex write payload');
    }
    const entry = sessions.get(id);
    if (!entry || entry.webContentsId !== event.sender.id) return false;
    if (entry.modem || entry.sshStarting || entry.sshRecovering) return false;
    const supported = entry.kind === 'serial' || entry.kind === 'tcp'
      || (entry.kind === 'ssh' && entry.builtinSsh === true);
    if (!supported || typeof entry.pty.writeRaw !== 'function') return false;
    entry.serialPrompt?.reset();
    const buf = Buffer.from(hex, 'hex');
    try { return entry.pty.writeRaw(buf) !== false; }
    catch { return false; }
  });

  ipcMain.handle(IPC.SESSION_RESIZE, (event, id, cols, rows) => {
    if (!isOwnFrame(event)) throw new Error('Rejected sender');
    validateSessionId(id);
    if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 1 || rows < 1 || cols > 500 || rows > 500) {
      throw new Error('Invalid dimensions');
    }
    const entry = sessions.get(id);
    if (!entry || entry.webContentsId !== event.sender.id) return false;
    try {
      entry.pty.resize(cols, rows);
    } catch {
      /* exited */
    }
    return true;
  });

  ipcMain.handle(IPC.SESSION_CLOSE, (event, id) => {
    if (!isOwnFrame(event)) throw new Error('Rejected sender');
    validateSessionId(id);
    const entry = sessions.get(id);
    if (!entry || entry.webContentsId !== event.sender.id) return false;
    destroySession(id);
    return true;
  });
}

module.exports = { registerSessionIpc };
