import test from 'node:test';
import assert from 'node:assert/strict';
import { finishAutoZProgress, isAutoZEventCurrent } from '../../src/renderer/auto-z-progress.mjs';

const state = { token: 'send-1', sessionId: 'session-a', direction: 'send' };
const done = (extra = {}) => ({
  token: state.token, sessionId: state.sessionId, direction: 'send', phase: 'done', ok: true, ...extra,
});

test('successful warning-free send completes with immediate dismissal', () => {
  const events = [];
  const result = finishAutoZProgress(state, done({ count: 1, bytes: 12 }), {
    setText: (text) => events.push(['text', text]),
    setStatus: (text) => events.push(['status', text]),
    dismiss: () => events.push(['dismiss']),
  });
  assert.equal(result.action, 'dismiss');
  assert.match(result.text, /^ZMODEM complete/);
  assert.deepEqual(events, [
    ['text', result.text],
    ['status', result.text],
    ['dismiss'],
  ]);
});

test('failed, canceled and warning sends remain reviewable', () => {
  for (const message of [
    done({ ok: false, error: 'canceled' }),
    done({ ok: true, warning: 'Receiver warning' }),
  ]) {
    const events = [];
    const result = finishAutoZProgress(state, message, {
      setText: () => events.push('text'),
      setStatus: () => events.push('status'),
      dismiss: () => events.push('dismiss'),
    });
    assert.equal(result.action, 'review');
    assert.deepEqual(events, ['text']);
  }
});

test('successful downloads retain their completion UI', () => {
  const receive = { ...state, direction: 'receive' };
  const events = [];
  const result = finishAutoZProgress(receive, done({ direction: 'receive' }), {
    setText: () => events.push('text'), dismiss: () => events.push('dismiss'),
  });
  assert.equal(result.action, 'review');
  assert.deepEqual(events, ['text']);
});

test('stale completion after dismissal or during a newer offer is ignored', () => {
  const old = done();
  assert.equal(finishAutoZProgress(null, old).action, 'ignore');
  const newer = { token: 'send-2', sessionId: 'session-b', direction: 'send' };
  assert.equal(isAutoZEventCurrent(newer, old), false);
  assert.equal(finishAutoZProgress(newer, old).action, 'ignore');
  assert.equal(finishAutoZProgress(state, done({ sessionId: 'session-other' })).action, 'ignore');
});
