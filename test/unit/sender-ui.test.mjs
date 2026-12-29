import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveSenderTargets, writeSenderTargetsSequential } from '../../src/renderer/sender-ui.mjs';

const rec = (id, extra = {}) => ({ id, ...extra });
const allEligible = () => true;

test('resolveSenderTargets pins current and never expands staged paste drafts', () => {
  const a = rec('a', { group: 'ops' });
  const b = rec('b', { group: 'ops' });
  assert.deepEqual(resolveSenderTargets({
    records: [a, b], current: a, scope: 'window', eligible: allEligible, pinned: true,
  }), [a]);
  assert.deepEqual(resolveSenderTargets({
    records: [a, b], current: a, scope: 'current', eligible: allEligible,
  }), [a]);
});

test('resolveSenderTargets filters group, window, and explicit selections', () => {
  const a = rec('a', { group: 'ops' });
  const b = rec('b', { group: 'ops' });
  const c = rec('c', { group: 'other' });
  const eligible = (t) => t !== c;
  assert.deepEqual(resolveSenderTargets({
    records: [a, b, c], current: a, scope: 'group', eligible,
  }), [a, b]);
  assert.deepEqual(resolveSenderTargets({
    records: [a, b, c], current: a, scope: 'window', eligible,
  }), [a, b]);
  assert.deepEqual(resolveSenderTargets({
    records: [a, b, c], current: a, scope: 'selected', selectedIds: ['b', 'c'], eligible,
  }), [b]);
  assert.throws(() => resolveSenderTargets({
    records: [a, b, c], current: a, scope: 'selected', selectedIds: ['c'], eligible,
  }), /Select at least one/);
});

test('resolveSenderTargets fails closed for missing group or ineligible pinned target', () => {
  const a = rec('a');
  assert.throws(() => resolveSenderTargets({
    records: [a], current: a, scope: 'group', eligible: allEligible,
  }), /no group/);
  assert.throws(() => resolveSenderTargets({
    records: [a], current: a, scope: 'current', eligible: () => false, pinned: true,
  }), /Staged target/);
});


test('window and selected scopes do not require a focused current session', () => {
  const a = rec('a');
  const b = rec('b');
  assert.deepEqual(resolveSenderTargets({
    records: [a, b], current: null, scope: 'window', eligible: allEligible,
  }), [a, b]);
  assert.deepEqual(resolveSenderTargets({
    records: [a, b], current: null, scope: 'selected', selectedIds: ['b'], eligible: allEligible,
  }), [b]);
});

test('writeSenderTargetsSequential stops between targets when the first write aborts', async () => {
  const abort = new AbortController();
  const calls = [];
  const ok = await writeSenderTargetsSequential([{ id: 'a' }, { id: 'b' }], 'x', {
    signal: abort.signal,
    canWrite: () => true,
    write: async (target) => {
      calls.push(target.id);
      abort.abort();
      return true;
    },
  });
  assert.equal(ok, false);
  assert.deepEqual(calls, ['a']);
});

test('writeSenderTargetsSequential refuses the next target when eligibility changes', async () => {
  const calls = [];
  const ok = await writeSenderTargetsSequential([{ id: 'a' }, { id: 'b' }], 'x', {
    canWrite: (target) => target.id === 'a',
    write: async (target) => { calls.push(target.id); return true; },
  });
  assert.equal(ok, false);
  assert.deepEqual(calls, ['a']);
});
