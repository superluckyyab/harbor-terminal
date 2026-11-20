'use strict';

// Pure session descriptor resolution for local shells and SSH.
// Produces { executable, args } only; no spawning or credential handling here.

const net = require('node:net');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const USERNAME_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
const HOSTNAME_LABEL_RE = /^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
// Anything that could be meaningful to a shell, ssh option parsing, or
// IPv6 zone expansion ("%eth0") is rejected outright before any IP check.
const FORBIDDEN_HOST_CHARS = /[\s\x00-\x1f\x7f'"`\\|&;<>()$[\]{}!#~^*?=,%@/]/;
const MAX_HOST_LEN = 253;
const MAX_USERNAME_LEN = 64;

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

function validatePort(port) {
  if (port === undefined || port === null || port === '') return 22;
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

// Resolve the system OpenSSH client executable for a platform.
// Throws a clear error when Windows has no bundled SSH client.
function resolveSshExecutable(platform = process.platform) {
  if (platform === 'darwin') return '/usr/bin/ssh';
  if (platform === 'win32') {
    const exe = path.win32.join(systemRoot(), 'System32', 'OpenSSH', 'ssh.exe');
    try {
      fs.accessSync(exe);
      return exe;
    } catch {
      throw new Error(
        'OpenSSH client not found at %SystemRoot%\\System32\\OpenSSH\\ssh.exe. ' +
          'Install the "OpenSSH Client" optional Windows feature to use SSH tabs.'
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
  const executable = resolveSshExecutable(platform);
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

// Resolve an incoming create request into a session descriptor.
function resolveSession(request, platform = process.platform) {
  if (request === null || typeof request !== 'object' || Array.isArray(request)) {
    throw new Error('Session request must be an object');
  }
  if (request.type === 'local') return resolveLocalShell(platform);
  if (request.type === 'ssh') return resolveSsh(request, platform);
  throw new Error(`Unknown session type: ${JSON.stringify(request.type)}`);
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
  resolveSshExecutable,
  validateHost,
  validateUsername,
  validatePort,
  isValidHost,
  defaultEnv,
  defaultCwd,
};
