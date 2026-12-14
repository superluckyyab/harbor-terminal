'use strict';

// Local PowerShell result execution for an explicitly authorized pane.
// The command runs in a fresh fixed-path powershell.exe process, never in
// cmd.exe, never through the interactive PTY, and never by concatenating a
// shell command line. PowerShell's UTF-16LE EncodedCommand form preserves
// the exact single line without quoting interpretation by another shell.

const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { MAX_CAPTURE_BYTES } = require('./result.cjs');

function windowsPowerShellExecutable(root = process.env.SystemRoot || 'C:\\Windows') {
  return path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

function normalizeWindowsPath(value) {
  return typeof value === 'string'
    ? path.win32.normalize(value).replace(/[\\/]+$/, '').toLowerCase()
    : '';
}

function isWindowsPowerShellExecutable(executable, root, platform = process.platform) {
  return platform === 'win32'
    && normalizeWindowsPath(executable) === normalizeWindowsPath(windowsPowerShellExecutable(root));
}

// Exit-status wrapper: native commands use LASTEXITCODE; pure PowerShell
// commands use the success flag. A non-terminating PowerShell error is a
// failed result rather than silently becoming success.
function powerShellScript(command) {
  return [
    '$ProgressPreference = \'SilentlyContinue\'',
    '$OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
    '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
    command,
    '$__harborSucceeded = $?',
    '$__harborNativeExit = $global:LASTEXITCODE',
    'if ($null -ne $__harborNativeExit) { exit [int]$__harborNativeExit }',
    'if ($__harborSucceeded) { exit 0 } else { exit 1 }',
  ].join('\r\n');
}

function powerShellArgs(command) {
  const encoded = Buffer.from(powerShellScript(command), 'utf16le').toString('base64');
  return ['-NoLogo', '-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-EncodedCommand', encoded];
}

function decodeConsole(chunks) {
  const bytes = Buffer.concat(chunks);
  if (!bytes.length) return '';
  // Startup errors can precede the script's UTF-8 console setting on some
  // Windows PowerShell builds. Detect UTF-16 rather than corrupting text.
  let zeros = 0;
  const inspected = Math.min(bytes.length, 64);
  for (let i = 0; i < inspected; i += 1) if (bytes[i] === 0) zeros += 1;
  const encoding = (bytes[0] === 0xff && bytes[1] === 0xfe)
    || (inspected > 8 && zeros / inspected > 0.25) ? 'utf-16le' : 'utf8';
  return new TextDecoder(encoding).decode(bytes);
}

function captureChild(child, signal, resolve) {
  let settled = false;
  let aborted = false;
  let captured = 0;
  let truncated = false;
  const stdout = [];
  const stderr = [];
  const finish = (result) => {
    if (settled) return;
    settled = true;
    signal?.removeEventListener('abort', abort);
    resolve(result);
  };
  const append = (chunks, input) => {
    const bytes = Buffer.isBuffer(input) ? input : Buffer.from(input);
    const keep = Math.max(0, Math.min(bytes.length, MAX_CAPTURE_BYTES - captured));
    if (keep) chunks.push(bytes.subarray(0, keep));
    captured += keep;
    if (keep < bytes.length) truncated = true;
  };
  const abort = () => {
    aborted = true;
    try { child.kill(); } catch { /* already gone */ }
    finish(null);
  };
  child.stdout?.on('data', (data) => append(stdout, data));
  child.stderr?.on('data', (data) => append(stderr, data));
  child.on('error', () => finish(null));
  child.on('close', (exitCode, exitSignal) => {
    if (aborted) return finish(null);
    finish({
      stdout: decodeConsole(stdout),
      stderr: decodeConsole(stderr),
      exitCode: Number.isSafeInteger(exitCode) ? exitCode : null,
      signal: typeof exitSignal === 'string' ? exitSignal : null,
      truncated,
    });
  });
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
}

// Resolve to null for unavailable/canceled/failed-to-start execution; the
// agent controller turns that into outcome-unknown without exposing local
// paths or process implementation details over the bridge.
function runPowerShellResult(command, signal, {
  executable = windowsPowerShellExecutable(),
  cwd = os.homedir() || undefined,
  env = process.env,
  spawnFn = spawn,
  platform = process.platform,
} = {}) {
  if (platform !== 'win32' || !isWindowsPowerShellExecutable(executable, undefined, platform)) {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnFn(executable, powerShellArgs(command), {
        cwd,
        env,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch {
      resolve(null);
      return;
    }
    if (!child || typeof child.on !== 'function' || typeof child.kill !== 'function') {
      resolve(null);
      return;
    }
    captureChild(child, signal, resolve);
  });
}

module.exports = {
  runPowerShellResult,
  powerShellArgs,
  powerShellScript,
  windowsPowerShellExecutable,
  isWindowsPowerShellExecutable,
};
