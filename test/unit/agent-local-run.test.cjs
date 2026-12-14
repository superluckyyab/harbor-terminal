'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const {
  runPowerShellResult,
  powerShellArgs,
  powerShellScript,
  windowsPowerShellExecutable,
  isWindowsPowerShellExecutable,
} = require('../../src/core/agent/local-run.cjs');
const { MAX_CAPTURE_BYTES } = require('../../src/core/agent/result.cjs');

const waitTurn = () => new Promise((resolve) => setImmediate(resolve));

function fakeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killed = false;
  child.kill = () => { child.killed = true; return true; };
  return child;
}

test('PowerShell runner uses the fixed Windows path and exact encoded command', () => {
  const command = `Write-Output ('a' + 'b')`;
  const args = powerShellArgs(command);
  assert.deepEqual(args.slice(0, 6), ['-NoLogo', '-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-EncodedCommand']);
  const decoded = Buffer.from(args[6], 'base64').toString('utf16le');
  assert.equal(decoded, powerShellScript(command));
  assert.ok(decoded.includes('\r\n' + command + '\r\n'));
  assert.ok(decoded.includes('[Console]::OutputEncoding'));
  assert.ok(decoded.startsWith('$ProgressPreference = \'SilentlyContinue\''));
  assert.ok(decoded.indexOf('$__harborSucceeded = $?') < decoded.indexOf('if ($__harborSucceeded)'));
  assert.equal(isWindowsPowerShellExecutable(
    windowsPowerShellExecutable().toUpperCase(), undefined, 'win32'), true);
  assert.equal(isWindowsPowerShellExecutable('C:\\Windows\\System32\\cmd.exe', undefined, 'win32'), false);
  assert.equal(isWindowsPowerShellExecutable(windowsPowerShellExecutable(), undefined, 'darwin'), false);
});

test('PowerShell runner spawns without a shell and captures bounded stdout/stderr/exit', async () => {
  const child = fakeChild();
  const calls = [];
  const promise = runPowerShellResult('Write-Output x', null, {
    platform: 'win32',
    cwd: 'C:\\Users\\fixture',
    env: { FIXTURE: '1' },
    spawnFn: (exe, args, options) => {
      calls.push([exe, args, options]);
      return child;
    },
  });
  assert.equal(calls.length, 1);
  assert.match(calls[0][0].toLowerCase(), /windowspowershell\\v1\.0\\powershell\.exe$/);
  assert.deepEqual(calls[0][1].slice(0, 6), ['-NoLogo', '-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-EncodedCommand']);
  assert.equal(calls[0][2].windowsHide, true);
  assert.deepEqual(calls[0][2].stdio, ['ignore', 'pipe', 'pipe']);
  child.stdout.emit('data', Buffer.from('out-ok\n', 'utf8'));
  child.stderr.emit('data', Buffer.from('err-ok\n', 'utf8'));
  child.emit('close', 7, null);
  assert.deepEqual(await promise, {
    stdout: 'out-ok\n', stderr: 'err-ok\n', exitCode: 7, signal: null, truncated: false,
  });
});

test('PowerShell runner caps combined output and decodes UTF-16 fallback', async () => {
  const child = fakeChild();
  const promise = runPowerShellResult('x', null, {
    platform: 'win32', spawnFn: () => child,
  });
  child.stdout.emit('data', Buffer.alloc(MAX_CAPTURE_BYTES - 4, 0x61));
  child.stderr.emit('data', Buffer.alloc(32, 0x62));
  child.emit('close', 0, null);
  const result = await promise;
  assert.equal(Buffer.byteLength(result.stdout + result.stderr, 'utf8'), MAX_CAPTURE_BYTES);
  assert.equal(result.truncated, true);

  const utf16 = fakeChild();
  const utf16Promise = runPowerShellResult('x', null, {
    platform: 'win32', spawnFn: () => utf16,
  });
  utf16.stdout.emit('data', Buffer.from('héllo\r\n', 'utf16le'));
  utf16.emit('close', 0, null);
  assert.equal((await utf16Promise).stdout, 'héllo\r\n');
});

test('PowerShell runner abort kills the child and resolves unknown', async () => {
  const child = fakeChild();
  const controller = new AbortController();
  const promise = runPowerShellResult('x', controller.signal, {
    platform: 'win32', spawnFn: () => child,
  });
  controller.abort();
  assert.equal(child.killed, true);
  assert.equal(await promise, null);
  child.stdout.emit('data', 'late');
  child.emit('close', 0, null);
  await waitTurn();
});

test('PowerShell runner fails closed outside Windows or for a bad spawn', async () => {
  assert.equal(await runPowerShellResult('x', null, {
    platform: 'darwin', spawnFn: () => { throw new Error('must not spawn'); },
  }), null);
  assert.equal(await runPowerShellResult('x', null, {
    platform: 'win32', executable: 'C:\\Windows\\System32\\cmd.exe',
    spawnFn: () => { throw new Error('must not spawn'); },
  }), null);
  assert.equal(await runPowerShellResult('x', null, {
    platform: 'win32', spawnFn: () => { throw new Error('spawn failed'); },
  }), null);
});
