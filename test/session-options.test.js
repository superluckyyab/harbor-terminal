'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const {
  resolveLocalShell,
  resolveSsh,
  resolveSession,
  validatePort,
  validateUsername,
  isValidHost,
} = require('../session-options.cjs');

test('local shell resolves to an absolute executable on macOS', () => {
  const d = resolveLocalShell('darwin');
  assert.equal(d.kind, 'local');
  assert.ok(path.posix.isAbsolute(d.executable));
  assert.match(d.executable, /^\/(bin|usr\/bin)\//);
  assert.deepEqual(d.args, []);
});

test('local shell resolves under SystemRoot on Windows', () => {
  const d = resolveLocalShell('win32');
  assert.equal(d.kind, 'local');
  assert.match(d.executable.toLowerCase(), /system32\\(windowspowershell\\v1\.0\\powershell|cmd)\.exe$/);
  assert.deepEqual(d.args, []);
});

test('local shell rejects unsupported platforms', () => {
  assert.throws(() => resolveLocalShell('linux'), /Unsupported platform/);
});

test('ssh argv: explicit user and port', () => {
  const d = resolveSsh({ host: 'example.com', user: 'alice', port: '2222' }, 'darwin');
  assert.equal(d.executable, '/usr/bin/ssh');
  assert.deepEqual(d.args, ['-p', '2222', '-l', 'alice', '--', 'example.com']);
});

test('ssh argv: omitted user and default port keep args minimal', () => {
  const d = resolveSsh({ host: 'host.internal' }, 'darwin');
  assert.deepEqual(d.args, ['-p', '22', '--', 'host.internal']);
});

test('ssh argv: IPv6 literal host passes through after --', () => {
  const d = resolveSsh({ host: '2001:db8::42', user: 'root' }, 'darwin');
  assert.deepEqual(d.args, ['-p', '22', '-l', 'root', '--', '2001:db8::42']);
});

test('ssh argv: IPv4 host', () => {
  const d = resolveSsh({ host: '192.0.2.10', port: 22 }, 'darwin');
  assert.deepEqual(d.args, ['-p', '22', '--', '192.0.2.10']);
});

test('ssh on Windows uses SystemRoot OpenSSH path when present', () => {
  // On a mac CI/host the file check fails, which must raise the documented
  // missing-client error instead of silently producing a path.
  try {
    const d = resolveSsh({ host: 'example.com' }, 'win32');
    assert.match(d.executable, /System32\\OpenSSH\\ssh\.exe$/i);
  } catch (err) {
    assert.match(err.message, /OpenSSH client not found/);
  }
});

test('rejects flag-injection hosts', () => {
  for (const host of ['-oProxyCommand=x', '-v', '--', '-I evil']) {
    assert.throws(() => resolveSsh({ host }, 'darwin'), /Invalid host/);
  }
});

test('rejects hosts with shell metacharacters and whitespace', () => {
  for (const host of ['a;b', 'a b', 'a|b', 'a`b`', 'a$(x)', 'a\tb', '', 'a/b']) {
    assert.equal(isValidHost(host), false, host);
    assert.throws(() => resolveSsh({ host }, 'darwin'));
  }
});

test('rejects IPv6 zone identifiers and non-string usernames', () => {
  assert.equal(isValidHost('fe80::1%en0'), false);
  assert.equal(isValidHost('fe80::1%25en0'), false);
  for (const bad of [123, ['a'], { toString: () => 'x' }]) {
    assert.throws(() => validateUsername(bad), /Invalid username/);
  }
  assert.throws(() => resolveSsh({ host: 'example.com', user: 'bob ' }, 'darwin'), /Invalid username/);
});

test('accepts DNS names, trailing-dot FQDNs, IPs', () => {
  for (const host of ['example.com', 'host-name.internal.', '10.0.0.1', '::1', 'fe80::1']) {
    assert.equal(isValidHost(host), true, host);
  }
});

test('username validation', () => {
  assert.equal(validateUsername(undefined), null);
  assert.equal(validateUsername(''), null);
  assert.equal(validateUsername('bob_smith-2.x'), 'bob_smith-2.x');
  for (const bad of ['-x', 'a b', 'a;b', 'a@b', '.lead', 'bob ', ' bob', 42, ['b']]) {
    assert.throws(() => validateUsername(bad), /Invalid username/, JSON.stringify(bad));
  }
});

test('port bounds and forms', () => {
  assert.equal(validatePort(undefined), 22);
  assert.equal(validatePort(''), 22);
  assert.equal(validatePort('22'), 22);
  assert.equal(validatePort('65535'), 65535);
  assert.equal(validatePort('1'), 1);
  for (const bad of ['0', '65536', '-1', 'abc', '22x', '0x16', '22.5', ' 22', '22 ']) {
    assert.throws(() => validatePort(bad), /Invalid port/, bad);
  }
  assert.throws(() => validatePort(22.5));
  assert.throws(() => validatePort(0));
});

test('resolveSession rejects malformed requests', () => {
  for (const req of [null, 42, 'ssh', {}, { type: 'exec' }, { type: 'ssh' }, { type: 'ssh', host: '-x' }]) {
    assert.throws(() => resolveSession(req, 'darwin'), undefined, JSON.stringify(req));
  }
});

test('resolveSession returns descriptors without spawning', () => {
  const d = resolveSession({ type: 'local' }, 'darwin');
  assert.equal(d.kind, 'local');
  const s = resolveSession({ type: 'ssh', host: 'example.com' }, 'darwin');
  assert.equal(s.kind, 'ssh');
});
