'use strict';

// Pure terminal settings shared by the renderer (ESM default import),
// main.cjs, and transports (CJS require). Enumerations and validation only —
// no codec dependency, no spawning.

// Remote terminal type: PTY `TERM` for local/ssh/sftp/tmux, Telnet `TTYPE`
// for telnet. These advertise the TERM name only — they are not distinct
// emulators. Raw tcp and serial have no remote terminal type at all.
const TERMINAL_TYPES = Object.freeze([
  'xterm-256color', 'xterm', 'vt100', 'vt220', 'vt340', 'vt420', 'vt520',
]);
const TERM_PROTOCOLS = new Set(['local', 'ssh', 'sftp', 'tmux', 'telnet']);
const DEFAULT_TERMINAL_TYPE = 'xterm-256color';

// Bidirectional byte encoding. Byte transports (tcp/telnet/serial) always
// support the full list. PTY-backed kinds (local/ssh/tmux) decode/encode
// through raw node-pty on macOS; Windows ConPTY is UTF-8 only. Interactive
// SFTP and SSH tunnels stay UTF-8 (path handling/binary protocol are
// encoding-independent), so a non-UTF-8 choice is rejected there rather
// than silently reinterpreted.
const ENCODINGS = Object.freeze([
  'utf8', 'iso-8859-1', 'windows-1252', 'gb18030', 'shift_jis', 'big5', 'euc-kr',
]);
const BYTE_PROTOCOLS = new Set(['tcp', 'telnet', 'serial']);
const PTY_PROTOCOLS = new Set(['local', 'ssh', 'sftp', 'tmux', 'tunnel']);
const UTF8_ONLY_PROTOCOLS = new Set(['sftp', 'tunnel']);
const DEFAULT_ENCODING = 'utf8';

function validateTerminalType(value, what = 'terminal type') {
  if (typeof value !== 'string' || !TERMINAL_TYPES.includes(value)) {
    throw new Error(`Invalid ${what}: ${JSON.stringify(value)}`);
  }
  return value;
}

function validateEncoding(value) {
  if (typeof value !== 'string' || !ENCODINGS.includes(value)) {
    throw new Error(`Invalid encoding: ${JSON.stringify(value)}`);
  }
  return value;
}

// Whether a session kind can take a non-UTF-8 encoding on this platform.
// The built-in SSH transport streams raw bytes on every platform, so an
// ssh+builtin session can transcode even where ConPTY cannot.
function supportsLegacyEncoding(type, platform = process.platform, sshClient) {
  if (type === 'ssh' && sshClient === 'builtin') return true;
  if (BYTE_PROTOCOLS.has(type)) return true;
  if (UTF8_ONLY_PROTOCOLS.has(type)) return false;
  if (PTY_PROTOCOLS.has(type)) return platform !== 'win32'; // ConPTY is UTF-8
  return false;
}

// Resolve the terminal-related fields of a session request once, centrally.
// Explicit but unsupported values throw — a saved alternate encoding or a
// stray terminal type is never silently reinterpreted. Returns
// { terminalType?, encoding } for the caller to merge into the descriptor.
function resolveTerminalOptions(request, type, platform = process.platform) {
  const fields = request === null || typeof request === 'object' ? request || {} : {};
  const givenTerm = fields.terminalType !== undefined
    && fields.terminalType !== null && fields.terminalType !== '';
  let terminalType;
  if (TERM_PROTOCOLS.has(type)) {
    terminalType = givenTerm
      ? validateTerminalType(fields.terminalType) : DEFAULT_TERMINAL_TYPE;
  } else if (givenTerm) {
    throw new Error(`Terminal type is not meaningful for ${JSON.stringify(type)}`);
  }
  const givenEnc = fields.encoding !== undefined
    && fields.encoding !== null && fields.encoding !== '';
  let encoding = DEFAULT_ENCODING;
  if (givenEnc) {
    validateEncoding(fields.encoding); // enum check first, then applicability
    if (!supportsLegacyEncoding(type, platform, fields.sshClient) && fields.encoding !== DEFAULT_ENCODING) {
      throw new Error(`Encoding ${JSON.stringify(fields.encoding)} is not supported for ${JSON.stringify(type)} on this platform`);
    }
    if (!BYTE_PROTOCOLS.has(type) && !PTY_PROTOCOLS.has(type)) {
      throw new Error(`Encoding is not meaningful for ${JSON.stringify(type)}`);
    }
    encoding = fields.encoding;
  }
  const out = { encoding };
  if (terminalType !== undefined) out.terminalType = terminalType;
  return out;
}

// Recorded system hint for the session endpoint. 'auto' means Harbor picks
// at connect time: a local shell maps to macOS on darwin and PowerShell on
// Windows; a remote endpoint can't be assumed, so it resolves to 'generic'.
// The value drives renderer-side scope (Quick Commands, Sender
// suggestions) only — it is never sent to the remote or used to pick
// remote environment behavior.
const SYSTEMS = Object.freeze(['auto', 'linux', 'macos', 'cmd', 'powershell', 'generic']);
const DEFAULT_SYSTEM = 'auto';

// Finite validation for an explicit system choice. '' / absent -> 'auto'.
function resolveSystemChoice(value) {
  if (value === undefined || value === null || value === '') return DEFAULT_SYSTEM;
  if (!SYSTEMS.includes(value)) {
    throw new Error(`Invalid system: ${JSON.stringify(value)}`);
  }
  return value;
}

// What 'auto' actually means for a given request on this platform.
function effectiveSystem(system, kind, platform = process.platform, shell) {
  const s = resolveSystemChoice(system);
  if (s !== 'auto') return s;
  if (kind === 'local' || kind === 'tmux') {
    if (platform === 'win32') return shell === 'cmd' ? 'cmd' : 'powershell';
    return 'macos';
  }
  return 'generic'; // never guess a remote's system
}

module.exports = {
  TERMINAL_TYPES,
  TERM_PROTOCOLS,
  DEFAULT_TERMINAL_TYPE,
  ENCODINGS,
  BYTE_PROTOCOLS,
  PTY_PROTOCOLS,
  DEFAULT_ENCODING,
  validateTerminalType,
  validateEncoding,
  supportsLegacyEncoding,
  resolveTerminalOptions,
  SYSTEMS,
  DEFAULT_SYSTEM,
  resolveSystemChoice,
  effectiveSystem,
};
