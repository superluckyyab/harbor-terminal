'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { resolveTunnel, resolveSession } = require('../../src/core/storage/options.cjs');

const BASE = { host: 'gw.example.com', localPort: '8080', remoteHost: 'db.internal', remotePort: '5432' };

test('tunnel argv is exact safe -F none -N -L form with 127.0.0.1 bind', () => {
  const d = resolveTunnel({ ...BASE, user: 'ops', port: '2222' }, 'darwin');
  assert.equal(d.kind, 'tunnel');
  assert.equal(d.executable, '/usr/bin/ssh');
  assert.deepEqual(d.args, [
    '-F', 'none',
    '-N',
    '-o', 'ExitOnForwardFailure=yes',
    '-o', 'GatewayPorts=no',
    '-p', '2222',
    '-l', 'ops',
    '-L', '127.0.0.1:8080:db.internal:5432',
    '--', 'gw.example.com',
  ]);
});

test('tunnel: user optional, port defaults to 22', () => {
  const d = resolveTunnel(BASE, 'darwin');
  assert.deepEqual(d.args, [
    '-F', 'none', '-N',
    '-o', 'ExitOnForwardFailure=yes',
    '-o', 'GatewayPorts=no',
    '-p', '22',
    '-L', '127.0.0.1:8080:db.internal:5432',
    '--', 'gw.example.com',
  ]);
  assert.ok(!d.args.includes('-l'));
  assert.match(d.label, /127\.0\.0\.1:8080/);
  assert.match(d.label, /gw\.example\.com/);
});

test('tunnel: IPv6 remote target is bracketed inside -L spec', () => {
  const d = resolveTunnel({ ...BASE, remoteHost: '2001:db8::10' }, 'darwin');
  assert.ok(d.args.includes('127.0.0.1:8080:[2001:db8::10]:5432'));
});

test('tunnel: local and remote ports are required and range-validated', () => {
  for (const p of [undefined, '', '0', '65536', '-1', 'abc', '8;rm']) {
    assert.throws(() => resolveTunnel({ ...BASE, localPort: p }), /port/i);
    assert.throws(() => resolveTunnel({ ...BASE, remotePort: p }), /port/i);
  }
});

test('tunnel: option-shaped and injection hosts rejected', () => {
  for (const h of ['-oProxyJump=x', '-L1:x', 'h;id', 'h|id', 'h x', 'a%b', 'h@v']) {
    assert.throws(() => resolveTunnel({ ...BASE, host: h }), /Invalid host/);
    assert.throws(() => resolveTunnel({ ...BASE, remoteHost: h }), /Invalid host/);
  }
  assert.throws(() => resolveTunnel({ ...BASE, user: 'bad;user' }), /Invalid username/);
  assert.throws(() => resolveTunnel({ ...BASE, user: '-oBad' }), /Invalid username/);
});

test('resolveSession dispatches tunnel requests', () => {
  const d = resolveSession({ type: 'tunnel', ...BASE }, 'darwin');
  assert.equal(d.kind, 'tunnel');
  assert.ok(Array.isArray(d.args));
});


test('tunnel remote mode uses -R with server-side bind and client-side target', () => {
  const d = resolveTunnel({ ...BASE, mode: 'remote', user: 'ops' }, 'darwin');
  assert.equal(d.kind, 'tunnel');
  assert.deepEqual(d.args, [
    '-F', 'none', '-N',
    '-o', 'ExitOnForwardFailure=yes',
    '-o', 'GatewayPorts=no',
    '-p', '22',
    '-l', 'ops',
    '-R', '127.0.0.1:8080:db.internal:5432',
    '--', 'gw.example.com',
  ]);
});

test('tunnel remote mode brackets IPv6 target', () => {
  const d = resolveTunnel({ ...BASE, mode: 'remote', remoteHost: '2001:db8::10' }, 'darwin');
  assert.ok(d.args.includes('127.0.0.1:8080:[2001:db8::10]:5432'));
});

test('tunnel dynamic mode is -D SOCKS with no destination fields', () => {
  const d = resolveTunnel({ ...BASE, mode: 'dynamic' }, 'darwin');
  assert.deepEqual(d.args, [
    '-F', 'none', '-N',
    '-o', 'ExitOnForwardFailure=yes',
    '-o', 'GatewayPorts=no',
    '-p', '22',
    '-D', '127.0.0.1:8080',
    '--', 'gw.example.com',
  ]);
  assert.match(d.label, /SOCKS/);
});

test('tunnel: unknown mode rejected; remote/dynamic still validate bind port', () => {
  assert.throws(() => resolveTunnel({ ...BASE, mode: 'sock4' }), /Unknown tunnel mode/);
  assert.throws(() => resolveTunnel({ ...BASE, mode: '-oBad' }), /Unknown tunnel mode/);
  for (const p of ['0', '65536', 'x']) {
    assert.throws(() => resolveTunnel({ ...BASE, mode: 'remote', localPort: p }), /port/i);
    assert.throws(() => resolveTunnel({ ...BASE, mode: 'dynamic', localPort: p }), /port/i);
  }
  // remote mode still requires its (client-side) target
  assert.throws(() => resolveTunnel({ ...BASE, mode: 'remote', remoteHost: '' }), /Invalid host/);
  assert.throws(() => resolveTunnel({ ...BASE, mode: 'remote', remotePort: '' }), /port/i);
});
