import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatOutlineTime, isSafeOutlineCommand, orderOutlineEntries, outlineBookmarkLabel,
  outlineFollowScrollTop, outlineReplayDecision, pairOutlineEntries,
  readOutlineTimePreference, writeOutlineTimePreference,
} from '../../src/renderer/outline-ux.mjs';

const target = { sessionReady: true, kind: 'ssh' };
const replay = (entry, options = {}) => {
  const expected = options.target ?? target;
  return outlineReplayDecision({
    entry, resend: true, trusted: true, target: expected, currentTarget: expected, ...options,
  });
};

test('bookmark labels use trimmed names and preserve the fallback', () => {
  assert.equal(outlineBookmarkLabel('  Deploy  ', 12, 3), 'Deploy');
  assert.equal(outlineBookmarkLabel(' \t ', 12, 3), 'Mark 3 — line 12');
  assert.equal(outlineBookmarkLabel('x'.repeat(80), 12, 3), 'x'.repeat(64));
});

test('Outline rows keep creation order across unanchored, live and paired entries', () => {
  const olderBookmark = { kind: 'bookmark', sequence: 1 };
  const olderUnanchored = { kind: 'command', sequence: 2, marker: null };
  const shell = { kind: 'command', label: 'pwd', sequence: 9, createdAt: 9000, marker: { isDisposed: false } };
  const typed = { kind: 'command', label: 'pwd', source: 'manual', sequence: 5, createdAt: 5000, marker: { isDisposed: false } };
  const newerLive = { kind: 'command', sequence: 10, marker: { isDisposed: false } };
  pairOutlineEntries(shell, typed);
  assert.equal(shell.sequence, 5, 'paired shell row takes the earlier sequence');
  assert.equal(shell.createdAt, 5000, 'paired shell row takes the earlier timestamp');
  assert.equal(typed.dupSuppressed, true);
  assert.deepEqual(
    orderOutlineEntries([olderBookmark], [olderUnanchored, shell], [typed, newerLive]),
    [olderBookmark, olderUnanchored, shell, newerLive],
  );
});

test('Outline time formats local midnight and rotates color by calendar day', () => {
  const beforeYearEnd = new Date(2024, 11, 31, 23, 59, 59).getTime();
  const afterYearStart = new Date(2025, 0, 1, 0, 0, 0).getTime();
  const before = formatOutlineTime(beforeYearEnd);
  const after = formatOutlineTime(afterYearStart);
  assert.deepEqual(
    { text: before.text, title: before.title },
    { text: '23:59:59', title: '2024-12-31 23:59:59' },
  );
  assert.deepEqual(
    { text: after.text, title: after.title },
    { text: '00:00:00', title: '2025-01-01 00:00:00' },
  );
  const dayIndex = (year, month, day) => {
    const dayNumber = Math.floor(Date.UTC(year, month, day) / 86400000);
    return ((dayNumber % 6) + 6) % 6;
  };
  assert.equal(before.colorIndex, dayIndex(2024, 11, 31));
  assert.equal(after.colorIndex, dayIndex(2025, 0, 1));
  assert.notEqual(before.colorIndex, after.colorIndex);
});

test('Outline time uses one color for the local calendar day and rejects invalid timestamps', () => {
  const morning = formatOutlineTime(new Date(2031, 6, 10, 9, 0, 0).getTime());
  const evening = formatOutlineTime(new Date(2031, 6, 10, 21, 55, 0).getTime());
  assert.equal(morning.colorIndex, evening.colorIndex);
  assert.notEqual(morning.text, evening.text);
  for (const invalid of [NaN, Infinity, -Infinity, Number.MAX_VALUE, null, undefined, '2031-07-10']) {
    assert.equal(formatOutlineTime(invalid), null);
  }
});

test('Outline Time persists only its checked state and fails safely without storage', () => {
  const values = new Map();
  const storage = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
  };
  assert.equal(readOutlineTimePreference(storage), false);
  writeOutlineTimePreference(storage, true);
  assert.equal(values.get('harbor.outline.time.v1'), '1');
  assert.equal(readOutlineTimePreference(storage), true);
  writeOutlineTimePreference(storage, false);
  assert.equal(values.get('harbor.outline.time.v1'), '0');
  assert.equal(readOutlineTimePreference(storage), false);
  assert.equal(readOutlineTimePreference({ getItem: () => 'true' }), false);
  assert.equal(readOutlineTimePreference({ getItem: () => { throw new Error('blocked'); } }), false);
  assert.doesNotThrow(() => writeOutlineTimePreference({ setItem: () => { throw new Error('blocked'); } }, true));
});

test('paired entries keep the only valid timestamp when the other is invalid', () => {
  const shell = { sequence: 1, createdAt: NaN };
  const typed = { sequence: 2, createdAt: 1234 };
  pairOutlineEntries(shell, typed);
  assert.equal(shell.createdAt, 1234);
});

test('Outline commands jump by default and replay only trusted, valid command entries', () => {
  const command = { kind: 'command', label: '  echo hi  ', marker: { isDisposed: true } };
  assert.equal(outlineReplayDecision({ entry: command, resend: false, trusted: true, target, currentTarget: target }), 'jump');
  assert.equal(replay(command), 'review');
  assert.equal(replay({ ...command, source: 'manual' }), 'send', 'trimmed marker does not invalidate replay');
  assert.equal(replay({ ...command, source: 'dsh' }), 'send');
  assert.equal(replay({ ...command, paired: true }), 'send');
  assert.equal(replay(command, { approved: true }), 'send');
  assert.equal(replay(command, { trusted: false }), 'ignore');
});

test('bookmarks never send and bad shell-only rows only jump', () => {
  assert.equal(replay({ kind: 'bookmark', label: 'Release' }), 'jump');
  assert.equal(replay({ kind: 'command', label: '   ' }), 'jump');
  assert.equal(replay({ kind: 'command', label: 'echo\rshutdown' }), 'jump');
  assert.equal(replay({ kind: 'command', label: 'echo\u202e' }), 'jump');
  assert.equal(replay({ kind: 'command', label: 'echo\x00', source: 'manual' }), 'invalid');
  assert.equal(isSafeOutlineCommand('  echo hi  '), true);
  assert.equal(isSafeOutlineCommand('echo\nnext'), false);
});

test('resend rejects stale, locked, busy, unavailable and unsupported targets', () => {
  const command = { kind: 'command', label: 'echo hi', source: 'manual' };
  assert.equal(replay(command, { currentTarget: {} }), 'blocked');
  for (const options of [
    { locked: true }, { busy: true }, { bufferType: 'alternate' },
    { target: { ...target, disposed: true } }, { target: { ...target, exited: true } },
    { target: { ...target, sessionReady: false } }, { target: { ...target, localMode: true } },
    { target: { ...target, readOnly: true } }, { target: { ...target, kind: 'tunnel' } },
  ]) assert.equal(replay(command, options), 'blocked');
});

test('Follow selects bottom; disabled Follow preserves the prior scroll offset', () => {
  assert.equal(outlineFollowScrollTop(true, 30, 900, 240), 660);
  assert.equal(outlineFollowScrollTop(false, 30, 900, 240), 30);
  assert.equal(outlineFollowScrollTop(false, -1, 900, 240), 0);
});
