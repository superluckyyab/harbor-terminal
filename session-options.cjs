'use strict';

// Pure session descriptor resolution for local shells, SSH, SFTP, TCP,
// Telnet, and serial. Produces { executable?, args?, ... } descriptors only;
// no spawning, sockets, or credential handling here.

const net = require('node:net');
const { resolveTerminalOptions, resolveSystemChoice } = require('./terminal-settings.cjs');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const USERNAME_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
const HOSTNAME_LABEL_RE = /^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
// Anything meaningful to a shell, ssh/sftp option parsing, or IPv6 zone
// expansion ("%eth0") is rejected outright before any IP check.
const FORBIDDEN_HOST_CHARS = /[\s\x00-\x1f\x7f'"`\\|&;<>()$[\]{}!#~^*?=,%@/]/;
const MAX_HOST_LEN = 253;
const MAX_USERNAME_LEN = 64;

const SERIAL_POSIX_RE = /^\/dev\/(cu|tty)\.[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const SERIAL_WIN_RE = /^COM[1-9][0-9]{0,2}$/;
const STANDARD_BAUD_RATES = [
  110, 300, 600, 1200, 2400, 4800, 9600, 14400, 19200, 38400, 57600,
  115200, 128000, 230400, 256000, 460800, 921600,
];
const DEFAULT_BAUD_RATE = 9600;

function isValidHostname(host) {
  const labels = host.endsWith('.') ? host.slice(0, -1).split('.') : host.split('.');
  return labels.every((l) => HOSTNAME_LABEL_RE.test(l));
}

function isValidHost(host) {
  if (typeof host !== 'string' || host.length === 0 || host.length > MAX_HOST_LEN) return false;
  if (FORBIDDEN_HOST_CHARS.test(host)) return false;
  if (host.startsWith('-') || host.endsWith('-')) return net.isIP(host) !== 0;
  if (net.isIP(host) !== 0) return true;
  return isValidHostname(host);
}

function validateHost(host) {
  if (!isValidHost(host)) {
    throw new Error(`Invalid host: ${JSON.stringify(host)}`);
  }
  return host;
}

function validateUsername(user) {
  if (user === undefined || user === null || user === '') return null;
  if (typeof user !== 'string' || user.length > MAX_USERNAME_LEN || !USERNAME_RE.test(user)) {
    throw new Error(`Invalid username: ${JSON.stringify(user)}`);
  }
  return user;
}

function makePortValidator(defaultPort, required) {
  return (port) => {
    if (port === undefined || port === null || port === '') {
      if (required) throw new Error('Port is required');
      return defaultPort;
    }
    if (typeof port === 'number') {
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error(`Invalid port: ${port}`);
      }
      return port;
    }
    if (typeof port === 'string' && /^[0-9]+$/.test(port)) {
      const n = Number(port);
      if (n >= 1 && n <= 65535) return n;
    }
    throw new Error(`Invalid port: ${JSON.stringify(port)}`);
  };
}

const validatePort = makePortValidator(22, false);
const validateTelnetPort = makePortValidator(23, false);
const validateTcpPort = makePortValidator(null, true);

function validateSerialPath(value, platform = process.platform) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error('Serial device path is required');
  }
  if (platform === 'win32') {
    if (!SERIAL_WIN_RE.test(value)) {
      throw new Error(`Invalid serial port: ${JSON.stringify(value)}`);
    }
    return value;
  }
  if (!SERIAL_POSIX_RE.test(value)) {
    throw new Error(`Invalid serial device: ${JSON.stringify(value)}`);
  }
  return value;
}

function validateBaudRate(baud) {
  if (baud === undefined || baud === null || baud === '') return DEFAULT_BAUD_RATE;
  const n = typeof baud === 'string' && /^[0-9]+$/.test(baud) ? Number(baud) : baud;
  if (!STANDARD_BAUD_RATES.includes(n)) {
    throw new Error(`Invalid baud rate: ${JSON.stringify(baud)}`);
  }
  return n;
}

function systemRoot() {
  return process.env.SystemRoot || 'C:\\Windows';
}

// Finite shell choices — fixed trusted paths only, never arbitrary binaries.
const SHELL_CHOICES = Object.freeze(['auto', 'zsh', 'bash', 'sh', 'powershell', 'cmd']);
const SHELL_PATHS = {
  darwin: { zsh: '/bin/zsh', bash: '/bin/bash', sh: '/bin/sh' },
};
function winShellPaths(root) {
  return {
    powershell: {
      exe: path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      label: 'powershell.exe',
    },
    cmd: { exe: path.win32.join(root, 'System32', 'cmd.exe'), label: 'cmd.exe' },
  };
}
function validateShellChoice(choice) {
  const c = (choice === undefined || choice === null || choice === '') ? 'auto' : choice;
  if (!SHELL_CHOICES.includes(c)) {
    throw new Error(`Invalid shell: ${JSON.stringify(choice)}`);
  }
  return c;
}

// Resolve the local shell descriptor for a platform ('darwin' | 'win32').
// `choice` selects a fixed built-in path; 'auto' keeps the platform default.
// An explicit choice that isn't installed is rejected, not silently remapped.
function resolveLocalShell(platform = process.platform, choice = 'auto') {
  const c = validateShellChoice(choice);
  if (platform === 'darwin') {
    if (c !== 'auto' && !Object.hasOwn(SHELL_PATHS.darwin, c)) {
      throw new Error(`Shell "${c}" is not a macOS shell choice`);
    }
    const candidates = c === 'auto'
      ? ['/bin/zsh', '/bin/sh']
      : [SHELL_PATHS.darwin[c]];
    for (const exe of candidates) {
      try {
        fs.accessSync(exe, fs.constants.X_OK);
        // No argv overrides — startup scripts run as usual.
        return { kind: 'local', executable: exe, args: [], label: path.posix.basename(exe), shell: c };
      } catch {
        /* try next */
      }
    }
    if (c !== 'auto') {
      throw new Error(`Shell "${c}" is not installed (expected ${SHELL_PATHS.darwin[c]})`);
    }
    return { kind: 'local', executable: '/bin/sh', args: [], label: 'sh', shell: c };
  }
  if (platform === 'win32') {
    if (c !== 'auto' && c !== 'powershell' && c !== 'cmd') {
      throw new Error(`Shell "${c}" is not a Windows shell choice`);
    }
    const root = systemRoot();
    const wpaths = winShellPaths(root);
    const candidates = c === 'auto' ? [wpaths.powershell, wpaths.cmd] : [wpaths[c]];
    for (const cand of candidates) {
      try {
        fs.accessSync(cand.exe);
        return { kind: 'local', executable: cand.exe, args: [], label: cand.label, shell: c };
      } catch {
        /* try next */
      }
    }
    if (c !== 'auto') {
      throw new Error(`Shell "${c}" is not installed (expected ${candidates[0].exe})`);
    }
    return { kind: 'local', executable: winShellPaths(root).cmd.exe, args: [], label: 'cmd.exe', shell: c };
  }
  throw new Error(`Unsupported platform: ${platform}`);
}

// Resolve a system OpenSSH-family executable for a platform.
// Throws a clear error when Windows has no bundled OpenSSH client.
function resolveOpenSshExecutable(name, platform = process.platform) {
  if (platform === 'darwin') return `/usr/bin/${name}`;
  if (platform === 'win32') {
    const exe = path.win32.join(systemRoot(), 'System32', 'OpenSSH', `${name}.exe`);
    try {
      fs.accessSync(exe);
      return exe;
    } catch {
      throw new Error(
        `OpenSSH client not found at %SystemRoot%\\System32\\OpenSSH\\${name}.exe. ` +
          'Install the "OpenSSH Client" optional Windows feature to use SSH/SFTP tabs.'
      );
    }
  }
  throw new Error(`Unsupported platform: ${platform}`);
}

// Identity file preset (OneKey SSH): a literal filesystem path passed to
// `ssh -i`. Absolute only — POSIX `/...` on unix, drive-absolute
// `X:\...`/`X:/...` on Windows. No UNC, tilde/percent/dollar expansion,
// quotes, or control characters; length bounded. Spaces are legal.
function validateIdentityFile(value, platform = process.platform) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error('Identity file must be a non-empty path');
  }
  if (value.length > 1024) throw new Error('Identity file path is too long');
  if (/[\x00-\x1f\x7f]/.test(value)) throw new Error('Identity file path contains control characters');
  if (/[~%$"'`]/.test(value)) throw new Error('Identity file path contains expansion or quote characters');
  if (platform === 'win32') {
    if (!/^[A-Za-z]:[\\/]/.test(value)) {
      throw new Error('Identity file must be a drive-absolute path (e.g. C:\\keys\\id_ed25519)');
    }
    // No ADS/device colons past the drive letter, no wildcard/reserved chars.
    if (value.slice(2).includes(':')) throw new Error('Identity file path contains an extra colon');
    if (/[*?"<>|]/.test(value)) throw new Error('Identity file path contains reserved characters');
    const base = value.split(/[\\/]/).pop().replace(/\.+$/, '');
    if (/^(con|nul|aux|prn|com[1-9]|lpt[1-9])(\..*)?$/i.test(base)) {
      throw new Error('Identity file must not be a DOS device name');
    }
    if (/[\\/]$/.test(value)) throw new Error('Identity file must be a file, not a directory');
  } else {
    if (!value.startsWith('/')) throw new Error('Identity file must be an absolute POSIX path');
    if (value.endsWith('/')) throw new Error('Identity file must be a file, not a directory');
  }
  return value;
}

// Build an SSH session descriptor:
//   ssh -p port [-l user] [-i file -o IdentitiesOnly=yes] [-J hop] -- host
// The optional ProxyJump hop is structured input only (never a
// ProxyCommand string); a jump user/port without a jump host is rejected.
function resolveSsh(options, platform = process.platform) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new Error('SSH target options are required');
  }
  const host = validateHost(options.host);
  const user = validateUsername(options.user);
  const port = validatePort(options.port);
  const identity = options.identityFile !== undefined && options.identityFile !== null
    && options.identityFile !== ''
    ? validateIdentityFile(options.identityFile, platform) : null;
  if (options.sshClient !== undefined && !['builtin', 'openssh'].includes(options.sshClient)) {
    throw new Error('Invalid SSH client');
  }
  const remote = { host, user, port, jump: null };
  if (identity !== null) remote.identityFile = identity;
  const label = user ? `${user}@${host}` : host;
  // Jump is normalized once for both clients; system OpenSSH renders the
  // same structure back into a `-J user@host:port` argv element.
  const hasJumpBits = options.jumpPort || options.jumpUser;
  if (options.jumpHost !== undefined && options.jumpHost !== null && options.jumpHost !== '') {
    remote.jump = {
      host: validateHost(options.jumpHost),
      port: validatePort(options.jumpPort),
      user: validateUsername(options.jumpUser),
    };
  } else if (hasJumpBits) {
    throw new Error('Jump user/port require a jump host');
  }
  if (options.sshClient === 'builtin') {
    // Built-in ssh2 transport: no system OpenSSH executable is resolved.
    return { kind: 'ssh', builtinSsh: true, remote, label };
  }
  const executable = resolveOpenSshExecutable('ssh', platform);
  const args = ['-p', String(port)];
  if (user !== null) args.push('-l', user);
  if (identity !== null) args.push('-i', identity, '-o', 'IdentitiesOnly=yes');
  if (remote.jump) {
    const jHostPart = net.isIP(remote.jump.host) === 6 ? `[${remote.jump.host}]` : remote.jump.host;
    args.push('-J', `${remote.jump.user ? `${remote.jump.user}@` : ''}${jHostPart}:${remote.jump.port}`);
  }
  args.push('--', host);
  // Normalized remote info for the remote filer IPC; only present on
  // validated ssh/sftp descriptors so the filer can never pick its own
  // host. `jump` lets the SFTP subsystem follow the same ProxyJump. The
  // identity path (when supplied) rides along so shared argv — SFTP
  // subsystem, SCP — carries the same `-i` for this SSH tab.
  return {
    kind: 'ssh',
    executable,
    args,
    label,
    remote: { ...remote, executable },
  };
}

// Build an SFTP descriptor: sftp -P port -- [user@]host
// IPv6 literals are bracketed so sftp does not misread host:path colons.
function resolveSftp(options, platform = process.platform) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new Error('SFTP target options are required');
  }
  const host = validateHost(options.host);
  const user = validateUsername(options.user);
  const port = validatePort(options.port);
  const executable = resolveOpenSshExecutable('sftp', platform);
  const hostPart = net.isIP(host) === 6 ? `[${host}]` : host;
  const target = user ? `${user}@${hostPart}` : hostPart;
  return {
    kind: 'sftp',
    executable,
    args: ['-P', String(port), '--', target],
    label: `sftp ${target}`,
    hint: 'SFTP shell: use ls, cd, get, put, etc. (interactive sftp client).',
    // The remote filer spawns the sftp *subsystem* through `ssh -s`, so its
    // normalized remote info always carries the ssh executable, not sftp.
    remote: { host, user, port, executable: resolveOpenSshExecutable('ssh', platform) },
  };
}

// Raw TCP / Telnet socket descriptors (no executable; transport adapter).
function resolveTcp(options) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new Error('TCP target options are required');
  }
  const host = validateHost(options.host);
  const port = validateTcpPort(options.port);
  return { kind: 'tcp', host, port, label: `tcp://${host}:${port}`, plaintext: true };
}

function resolveTelnet(options) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new Error('Telnet target options are required');
  }
  const host = validateHost(options.host);
  const port = validateTelnetPort(options.port);
  return { kind: 'telnet', host, port, label: `telnet://${host}:${port}`, plaintext: true };
}

// SSH port forward: a PTY-backed `ssh -N -L|-R|-D` process so password, key
// passphrase, and host-authenticity prompts appear in the terminal.
//   local:   -L 127.0.0.1:<bindPort>:<rhost>:<rport>   (client-side bind)
//   remote:  -R 127.0.0.1:<bindPort>:<thost>:<tport>   (server-side bind;
//            sshd GatewayPorts policy decides the real bind address — the
//            127.0.0.1 request is a hint, only use trusted servers)
//   dynamic: -D 127.0.0.1:<bindPort>                   (local SOCKS proxy)
// -F none bypasses user/system ssh_config; binds are fixed to 127.0.0.1 on
// whichever side listens; IPv6 literals are bracketed; unknown modes are
// rejected outright.
const TUNNEL_MODES = new Set(['local', 'remote', 'dynamic']);
function resolveTunnel(options, platform = process.platform) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new Error('Tunnel options are required');
  }
  const mode = options.mode === undefined || options.mode === null || options.mode === ''
    ? 'local' : options.mode;
  if (!TUNNEL_MODES.has(mode)) {
    throw new Error(`Unknown tunnel mode: ${JSON.stringify(options.mode)}`);
  }
  const host = validateHost(options.host);
  const user = validateUsername(options.user);
  const port = validatePort(options.port);
  const localPort = validateTcpPort(options.localPort);
  // Validate every renderer-controlled field before resolving a platform
  // executable, so invalid input reports the input error on every platform.
  let remoteHost = null;
  let remotePort = null;
  if (mode !== 'dynamic') {
    remoteHost = validateHost(options.remoteHost);
    remotePort = validateTcpPort(options.remotePort);
  }
  const executable = resolveOpenSshExecutable('ssh', platform);
  const args = [
    '-F', 'none',
    '-N',
    '-o', 'ExitOnForwardFailure=yes',
    '-o', 'GatewayPorts=no',
    '-p', String(port),
  ];
  if (user !== null) args.push('-l', user);
  const via = ` via ${user ? `${user}@` : ''}${host}`;
  let label;
  if (mode === 'dynamic') {
    args.push('-D', `127.0.0.1:${localPort}`);
    label = `SOCKS 127.0.0.1:${localPort}${via}`;
  } else {
    const fwdHost = net.isIP(remoteHost) === 6 ? `[${remoteHost}]` : remoteHost;
    if (mode === 'local') {
      args.push('-L', `127.0.0.1:${localPort}:${fwdHost}:${remotePort}`);
      label = `127.0.0.1:${localPort} → ${fwdHost}:${remotePort}${via}`;
    } else {
      // localPort is the *server-side* bind port; the target is reached
      // from this client back through the sshd.
      args.push('-R', `127.0.0.1:${localPort}:${fwdHost}:${remotePort}`);
      label = `server 127.0.0.1:${localPort} ← ${fwdHost}:${remotePort}${via}`;
    }
  }
  args.push('--', host);
  return { kind: 'tunnel', executable, args, label };
}

// tmux client attach — macOS only. The renderer supplies a session name and
// an action enum only; the executable comes from fixed trusted paths, and
// the argv array is built here so no flags, sockets, or shell commands can
// ever be injected.
const TMUX_NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/;
const TMUX_ACTIONS = new Set(['attach', 'create-or-attach']);
const TMUX_CANDIDATES = [
  '/opt/homebrew/bin/tmux',
  '/usr/local/bin/tmux',
  '/usr/bin/tmux',
];
function resolveTmux(options, platform = process.platform, candidates = TMUX_CANDIDATES) {
  if (platform !== 'darwin') {
    throw new Error('tmux sessions are supported on macOS only');
  }
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new Error('tmux options are required');
  }
  const name = options.tmuxName;
  if (typeof name !== 'string' || !TMUX_NAME_RE.test(name)) {
    throw new Error(`Invalid tmux session name: ${JSON.stringify(name)}`);
  }
  const action = options.tmuxAction === undefined || options.tmuxAction === null || options.tmuxAction === ''
    ? 'attach' : options.tmuxAction;
  if (!TMUX_ACTIONS.has(action)) {
    throw new Error(`Unknown tmux action: ${JSON.stringify(options.tmuxAction)}`);
  }
  let executable = null;
  for (const c of candidates) {
    try {
      fs.accessSync(c, fs.constants.X_OK);
      executable = c;
      break;
    } catch { /* next candidate */ }
  }
  if (!executable) {
    throw new Error('tmux not found — install tmux (e.g. via Homebrew) to use tmux sessions');
  }
  // '=' selects the session name exactly (no prefix/collision matching);
  // no -d, no server or session management flags.
  const args = action === 'attach'
    ? ['attach-session', '-t', `=${name}`]
    : ['new-session', '-A', '-s', name];
  return { kind: 'tmux', executable, args, label: `tmux ${name}` };
}

// Serial descriptor; path must still be re-checked against live enumeration
// by the caller before opening. Line settings are enum-validated against
// exactly what serialport's OpenOptions support cross-platform:
// dataBits 5-8, stopBits 1 or 2 (1.5 is not portable), parity none/even/odd,
// flow none | hardware (rtscts) | software (xon/xoff). 8-N-1/no flow default.
const SERIAL_DATA_BITS = new Set([5, 6, 7, 8]);
const SERIAL_STOP_BITS = new Set([1, 2]);
const SERIAL_PARITIES = new Set(['none', 'even', 'odd']);
const SERIAL_FLOWS = new Set(['none', 'hardware', 'software']);

function enumOpt(v, set, what, def) {
  if (v === undefined || v === null || v === '') return def;
  const n = typeof v === 'string' && /^[0-9]+$/.test(v) ? Number(v) : v;
  if (!set.has(n)) throw new Error(`Invalid ${what}: ${JSON.stringify(v)}`);
  return n;
}

function resolveSerial(options, platform = process.platform) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new Error('Serial options are required');
  }
  const device = validateSerialPath(options.path, platform);
  const baudRate = validateBaudRate(options.baudRate);
  const dataBits = enumOpt(options.dataBits, SERIAL_DATA_BITS, 'data bits', 8);
  const stopBits = enumOpt(options.stopBits, SERIAL_STOP_BITS, 'stop bits', 1);
  const parity = enumOpt(options.parity, SERIAL_PARITIES, 'parity', 'none');
  const flow = enumOpt(options.flow, SERIAL_FLOWS, 'flow control', 'none');
  // Windows DCB rule: 5 data bits cannot pair with 2 stop bits — rejected
  // consistently on every platform rather than only on win32.
  if (dataBits === 5 && stopBits === 2) {
    throw new Error('5 data bits cannot be used with 2 stop bits');
  }
  return {
    kind: 'serial',
    path: device,
    baudRate,
    dataBits,
    stopBits,
    parity,
    rtscts: flow === 'hardware',
    xon: flow === 'software',
    xoff: flow === 'software',
    label: `${device} @ ${baudRate}-${dataBits}${parity[0].toUpperCase()}${stopBits}`,
  };
}

// Resolve an incoming create request into a session descriptor.
// Terminal type / encoding are validated once here, centrally — an explicit
// value the protocol or platform can't honor is rejected, never silently
// reinterpreted.
function resolveSession(request, platform = process.platform) {
  if (request === null || typeof request !== 'object' || Array.isArray(request)) {
    throw new Error('Session request must be an object');
  }
  let d;
  switch (request.type) {
    case 'local': d = resolveLocalShell(platform, request.shell); break;
    case 'ssh': d = resolveSsh(request, platform); break;
    case 'sftp': d = resolveSftp(request, platform); break;
    case 'tcp': d = resolveTcp(request); break;
    case 'tunnel': d = resolveTunnel(request, platform); break;
    case 'telnet': d = resolveTelnet(request); break;
    case 'serial': d = resolveSerial(request, platform); break;
    case 'tmux': d = resolveTmux(request, platform); break;
    default: throw new Error(`Unknown session type: ${JSON.stringify(request.type)}`);
  }
  const topts = resolveTerminalOptions(request, request.type, platform);
  if (topts.terminalType !== undefined) d.terminalType = topts.terminalType;
  d.encoding = topts.encoding;
  // Finite enum only; renderer-scoped metadata, never reaches the remote.
  if (request.shell !== undefined && request.shell !== '' && request.type !== 'local') {
    throw new Error('Shell selection only applies to local sessions');
  }
  const system = resolveSystemChoice(request.system);
  if (system !== 'auto') d.system = system;
  return d;
}

function defaultEnv(terminalType = 'xterm-256color') {
  return { ...process.env, TERM: terminalType, COLORTERM: 'truecolor' };
}

function defaultCwd() {
  return os.homedir() || process.env.HOME || process.env.USERPROFILE || process.cwd();
}

module.exports = {
  SHELL_CHOICES,
  resolveSession,
  resolveLocalShell,
  resolveSsh,
  resolveSftp,
  resolveTcp,
  resolveTelnet,
  resolveTunnel,
  resolveSerial,
  SERIAL_PARITIES,
  SERIAL_FLOWS,
  resolveTmux,
  TMUX_ACTIONS,
  TMUX_CANDIDATES,
  resolveOpenSshExecutable,
  validateHost,
  validateUsername,
  validatePort,
  validateTcpPort,
  validateTelnetPort,
  validateSerialPath,
  validateIdentityFile,
  validateBaudRate,
  isValidHost,
  STANDARD_BAUD_RATES,
  DEFAULT_BAUD_RATE,
  defaultEnv,
  defaultCwd,
};
