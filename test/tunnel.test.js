'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { resolveTunnel, resolveSession } = require('../session-options.cjs');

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
