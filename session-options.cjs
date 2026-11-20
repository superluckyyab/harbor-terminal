'use strict';

// Pure session descriptor resolution for local shells, SSH, SFTP, TCP,
// Telnet, and serial. Produces { executable?, args?, ... } descriptors only;
// no spawning, sockets, or credential handling here.

const net = require('node:net');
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

// Resolve the local shell descriptor for a platform ('darwin' | 'win32').
function resolveLocalShell(platform = process.platform) {
  if (platform === 'darwin') {
    const candidates = ['/bin/zsh', '/bin/sh'];
    for (const exe of candidates) {
      try {
        fs.accessSync(exe, fs.constants.X_OK);
        return { kind: 'local', executable: exe, args: [], label: path.posix.basename(exe) };
      } catch {
        /* try next */
      }
    }
    return { kind: 'local', executable: '/bin/sh', args: [], label: 'sh' };
  }
  if (platform === 'win32') {
    const root = systemRoot();
    const candidates = [
      { exe: path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), label: 'powershell.exe' },
      { exe: path.win32.join(root, 'System32', 'cmd.exe'), label: 'cmd.exe' },
    ];
    for (const c of candidates) {
      try {
        fs.accessSync(c.exe);
        return { kind: 'local', executable: c.exe, args: [], label: c.label };
      } catch {
        /* try next */
      }
    }
    return { kind: 'local', executable: candidates[1].exe, args: [], label: 'cmd.exe' };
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

// Build an SSH session descriptor: ssh -p port [-l user] -- host
function resolveSsh(options, platform = process.platform) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new Error('SSH target options are required');
  }
  const host = validateHost(options.host);
  const user = validateUsername(options.user);
  const port = validatePort(options.port);
  const executable = resolveOpenSshExecutable('ssh', platform);
  const args = ['-p', String(port)];
  if (user !== null) args.push('-l', user);
  args.push('--', host);
  return {
    kind: 'ssh',
    executable,
    args,
    label: user ? `${user}@${host}` : host,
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

// SSH local port forward: a PTY-backed `ssh -N -L` process so password, key
// passphrase, and host-authenticity prompts appear in the terminal.
//   ssh -F none -N -o ExitOnForwardFailure=yes -o GatewayPorts=no \
//       -p <port> [-l <user>] -L 127.0.0.1:<localPort>:<rhost>:<rport> -- <host>
// -F none bypasses user/system ssh_config (no extra forwards, binds, or
// proxies leak in); the local bind is fixed to 127.0.0.1; remote target host
// validation rejects option-shaped input; IPv6 literals are bracketed.
function resolveTunnel(options, platform = process.platform) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new Error('Tunnel options are required');
  }
  const host = validateHost(options.host);
  const user = validateUsername(options.user);
  const port = validatePort(options.port);
  const localPort = validateTcpPort(options.localPort);
  const remoteHost = validateHost(options.remoteHost);
  const remotePort = validateTcpPort(options.remotePort);
  const executable = resolveOpenSshExecutable('ssh', platform);
  const fwdHost = net.isIP(remoteHost) === 6 ? `[${remoteHost}]` : remoteHost;
  const args = [
    '-F', 'none',
    '-N',
    '-o', 'ExitOnForwardFailure=yes',
    '-o', 'GatewayPorts=no',
    '-p', String(port),
  ];
  if (user !== null) args.push('-l', user);
  args.push('-L', `127.0.0.1:${localPort}:${fwdHost}:${remotePort}`, '--', host);
  return {
    kind: 'tunnel',
    executable,
    args,
    label: `127.0.0.1:${localPort} → ${fwdHost}:${remotePort} via ${user ? `${user}@` : ''}${host}`,
  };
}

// Serial descriptor; path must still be re-checked against live enumeration
// by the caller before opening.
function resolveSerial(options, platform = process.platform) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new Error('Serial options are required');
  }
  const device = validateSerialPath(options.path, platform);
  const baudRate = validateBaudRate(options.baudRate);
  return {
    kind: 'serial',
    path: device,
    baudRate,
    dataBits: 8,
    stopBits: 1,
    parity: 'none',
    label: `${device} @ ${baudRate}`,
  };
}

// Resolve an incoming create request into a session descriptor.
function resolveSession(request, platform = process.platform) {
  if (request === null || typeof request !== 'object' || Array.isArray(request)) {
    throw new Error('Session request must be an object');
  }
  switch (request.type) {
    case 'local': return resolveLocalShell(platform);
    case 'ssh': return resolveSsh(request, platform);
    case 'sftp': return resolveSftp(request, platform);
    case 'tcp': return resolveTcp(request);
    case 'tunnel': return resolveTunnel(request, platform);
    case 'telnet': return resolveTelnet(request);
    case 'serial': return resolveSerial(request, platform);
    default: throw new Error(`Unknown session type: ${JSON.stringify(request.type)}`);
  }
}

function defaultEnv() {
  return { ...process.env, TERM: 'xterm-256color', COLORTERM: 'truecolor' };
}

function defaultCwd() {
  return os.homedir() || process.env.HOME || process.env.USERPROFILE || process.cwd();
}

module.exports = {
  resolveSession,
  resolveLocalShell,
  resolveSsh,
  resolveSftp,
  resolveTcp,
  resolveTelnet,
  resolveTunnel,
  resolveSerial,
  resolveOpenSshExecutable,
  validateHost,
  validateUsername,
  validatePort,
  validateTcpPort,
  validateTelnetPort,
  validateSerialPath,
  validateBaudRate,
  isValidHost,
  STANDARD_BAUD_RATES,
  DEFAULT_BAUD_RATE,
  defaultEnv,
  defaultCwd,
};
