import test from 'node:test';
import assert from 'node:assert/strict';
import { groupTabsByHost, moveTabBefore } from '../../src/renderer/session-tabs.mjs';

const rec = (id, host, extra = {}) => ({
  id,
  title: extra.title || id,
  request: {
    type: extra.type || 'ssh', host, user: extra.user || 'u', port: extra.port || '22',
    jumpHost: extra.jumpHost || '', jumpPort: extra.jumpPort || '',
  },
});

test('groupTabsByHost groups repeated addresses in first-seen bucket order', () => {
  const a1 = rec('a1', '10.32.155.200', { title: 'first' });
  const b1 = rec('b1', '10.32.152.44');
  const a2 = rec('a2', '10.32.155.200', { title: 'first:2 custom', type: 'tcp', user: 'other', port: '2200', jumpHost: 'jump.example' });
  assert.deepEqual(groupTabsByHost([a1, b1, a2]), [a1, a2, b1]);
});

test('groupTabsByHost normalizes hostname case and IPv6 spelling', () => {
  const upper = rec('upper', 'EXAMPLE.COM');
  const lower = rec('lower', 'example.com', { type: 'sftp', port: '2022' });
  const long6 = rec('long6', '2001:0db8:0:0:0:0:0:1');
  const short6 = rec('short6', '2001:db8::1', { user: 'other' });
  assert.deepEqual(groupTabsByHost([upper, long6, lower, short6]), [upper, lower, long6, short6]);
  assert.deepEqual(groupTabsByHost([long6, upper, short6]), [long6, short6, upper]);
});

test('groupTabsByHost keeps missing-host records independent and is idempotent', () => {
  const ssh = rec('ssh', 'host.example');
  const local1 = { id: 'local1', title: 'local', request: { type: 'local' } };
  const local2 = { id: 'local2', title: 'local copy', request: { type: 'local' } };
  const input = [local1, ssh, local2];
  const grouped = groupTabsByHost(input);
  assert.deepEqual(grouped, [local1, ssh, local2]);
  assert.deepEqual(groupTabsByHost(grouped), grouped);
  const ssh2 = rec('ssh2', 'host.example', { user: 'other', port: '2202' });
  const regrouped = groupTabsByHost([ssh, local1, ssh2, local2]);
  assert.deepEqual(regrouped, [ssh, ssh2, local1, local2]);
  assert.deepEqual(groupTabsByHost(regrouped), regrouped);
  assert.deepEqual(input, [local1, ssh, local2]);
  assert.notEqual(grouped, input);
});

test('moveTabBefore moves left, right, and to the end without mutating', () => {
  const a = rec('a', 'a');
  const b = rec('b', 'b');
  const c = rec('c', 'c');
  const input = [a, b, c];
  assert.deepEqual(moveTabBefore(input, c, a), [c, a, b]);
  assert.deepEqual(moveTabBefore(input, a, c), [b, a, c]);
  assert.deepEqual(moveTabBefore(input, a, null), [b, c, a]);
  assert.deepEqual(input, [a, b, c]);
});

test('moveTabBefore stale or same targets are copies of the existing order', () => {
  const a = rec('a', 'a');
  const b = rec('b', 'b');
  const input = [a, b];
  const stale = rec('stale', 'stale');
  for (const result of [
    moveTabBefore(input, stale, b),
    moveTabBefore(input, a, stale),
    moveTabBefore(input, a, a),
  ]) {
    assert.deepEqual(result, input);
    assert.notEqual(result, input);
  }
});
