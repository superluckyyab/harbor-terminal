'use strict';

// Complete renderer ↔ main IPC surface. These constants are data only:
// adding a channel here does not expose it; preload and main must both
// opt in explicitly.
module.exports = Object.freeze({
  SESSION_CREATE: 'session:create',
  SESSION_WRITE: 'session:write',
  SESSION_SCHEDULED_WRITE: 'session:scheduled-write',
  SESSION_RESIZE: 'session:resize',
  SESSION_CLOSE: 'session:close',
  SESSION_LOG: 'session:log',
  SESSION_AUTO_LOG: 'session:auto-log',
  SESSION_DATA: 'session:data',
  SESSION_EXIT: 'session:exit',
  SESSION_RECOVERY: 'session:recovery',
  SESSION_LOGSTATE: 'session:logstate',

  CLIPBOARD_COPY_SELECTION: 'clipboard:copy-selection',
  CLIPBOARD_READ_PASTE: 'clipboard:read-paste',
  WINDOW_OPACITY: 'window:opacity',
  APP_VERSION: 'app:version',
  SEARCH_ONLINE: 'search:online',

  LOCK_STATE: 'lock:state',
  LOCK_APPLY: 'lock:apply',
  LOCK_CHANGED: 'lock:changed',

  SERIAL_LIST: 'serial:list',
  SERIAL_PASSWORD_STATE: 'serial-password:state',
  SERIAL_PASSWORD_PROMPT: 'serial-password:prompt',
  SERIAL_PASSWORD_REPLY: 'serial-password:reply',
  SERIAL_PASSWORD_RESULT: 'serial-password:result',
  ONEKEY_PASSWORD_STATUS: 'onekey:password-status',
  SSH_REPLY: 'ssh:reply',
  SSH_PROMPT: 'ssh:prompt',
  SSH_PROMPT_CLOSED: 'ssh:prompt-closed',

  FILE_DROP: 'file:drop',
  SFTP_TRANSFER: 'scp:transfer',
  SFTP_TRANSFER_STATE: 'sftp:transfer-state',
  SFTP_CANCEL_TRANSFER: 'sftp:cancel-transfer',
  MODEM_START: 'modem:start',
  MODEM_CANCEL: 'modem:cancel',
  MODEM_PROGRESS: 'modem:progress',
  MODEM_DONE: 'modem:done',
  ZMODEM_STATE: 'zmodem:state',
  ZMODEM_CHOOSE: 'zmodem:choose',
  ZMODEM_CANCEL_AUTO: 'zmodem:cancel-auto',

  SESSIONS_READ: 'sessions:read',
  SESSIONS_WRITE: 'sessions:write',
  ONEKEY_READ: 'onekey:read',
  ONEKEY_SAVE: 'onekey:save',
  ONEKEY_REVEAL: 'onekey:reveal',
  ONEKEY_CHOOSE_IDENTITY: 'onekey:choose-identity',

  AGENT_SET_ENABLED: 'agent:set-enabled',
  AGENT_STATE: 'agent:state',
  AGENT_DOWNLOAD_SKILL: 'agent:download-skill',
  AGENT_SYNC_SESSIONS: 'agent:sync-sessions',
  AGENT_TAKEOVER: 'agent:takeover',
  AGENT_REVIEW: 'agent:review',
  AGENT_CHANGED: 'agent:changed',
  AGENT_SENT: 'agent:sent',
  AGENT_RESULT: 'agent:result',
});
