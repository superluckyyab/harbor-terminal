// Scheduled-send helpers: integer bounds and 24h cap in planSchedule, and
// sequential rounds / abort / failure semantics in runScheduledSend —
// all via injected waits and writes, no real timers.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planSend, abortableSleep } from '../../src/renderer/sender-text.mjs';
import {
  planSchedule, runScheduledSend, previewPayload,
  SCHEDULE_MAX_COUNT, SCHEDULE_MAX_SECONDS, SCHEDULE_MAX_TOTAL_MS,
} from '../../src/renderer/scheduled-send.mjs';

const planOf = (text, over = {}) => planSend({ text, mode: 'all', ...over });

test('planSchedule: once vs repeated returns ms fields', () => {
  const plan = planOf('x');
  assert.deepEqual(
    planSchedule({ afterSeconds: 5, count: 1, intervalSeconds: 5 }, plan),
    { afterMs: 5000, intervalMs: 0, count: 1 });
  assert.deepEqual(
    planSchedule({ afterSeconds: '2', count: '3', intervalSeconds: '4' }, plan),
    { afterMs: 2000, intervalMs: 4000, count: 3 });
});

test('planSchedule: interval ignored for a single send', () => {
  const plan = planOf('x');
  const s = planSchedule({ afterSeconds: 1, count: 1, intervalSeconds: '' }, plan);
  assert.equal(s.intervalMs, 0);
});

test('planSchedule: rejects non-integers and out-of-range fields', () => {
  const plan = planOf('x');
  for (const bad of [
    { afterSeconds: 0, count: 1, intervalSeconds: 1 },
    { afterSeconds: 2.5, count: 1, intervalSeconds: 1 },
    { afterSeconds: -3, count: 1, intervalSeconds: 1 },
    { afterSeconds: SCHEDULE_MAX_SECONDS + 1, count: 1, intervalSeconds: 1 },
    { afterSeconds: 'abc', count: 1, intervalSeconds: 1 },
    { afterSeconds: 1, count: 0, intervalSeconds: 1 },
    { afterSeconds: 1, count: 1.5, intervalSeconds: 1 },
    { afterSeconds: 1, count: SCHEDULE_MAX_COUNT + 1, intervalSeconds: 1 },
    { afterSeconds: 1, count: 2, intervalSeconds: 0 },
    { afterSeconds: 1, count: 2, intervalSeconds: 2.5 },
    { afterSeconds: 1, count: 2, intervalSeconds: SCHEDULE_MAX_SECONDS + 1 },
  ]) {
    assert.throws(() => planSchedule(bad, plan), Error, JSON.stringify(bad));
  }
});

test('planSchedule: 24h cap includes every paced round', () => {
  const plan = planOf('x');
  // after=1s, count=3, interval=8h each is fine per-field but > 24h total.
  assert.throws(() => planSchedule(
    { afterSeconds: 1, count: 4, intervalSeconds: 8 * 3600 }, plan), /24/);
  assert.doesNotThrow(() => planSchedule(
    { afterSeconds: 1, count: 2, intervalSeconds: 8 * 3600 }, plan));
  // Paced delay counts: 3 rounds of a 60s paced plan + 1s gaps.
  const paced = planSend({ text: 'a\nb\nc', mode: 'line', delay: 5_000 }); // 10s/round
  const nearCap = Math.floor((SCHEDULE_MAX_TOTAL_MS - 1000 - 3 * 10_000) / 2 / 1000);
  assert.doesNotThrow(() => planSchedule(
    { afterSeconds: 1, count: 3, intervalSeconds: nearCap }, paced));
  assert.throws(() => planSchedule(
    { afterSeconds: 1, count: 3, intervalSeconds: nearCap + 60 }, paced), /24/);
});

// Fake clock: waits are recorded and resolved immediately unless `hold`
// keeps them pending (abort still unwinds via a manual signal check).
function harness() {
  const calls = { waits: [], writes: [], progress: [] };
  return {
    calls,
    wait: (ms) => { calls.waits.push(ms); return Promise.resolve(); },
    write: (u) => { calls.writes.push(u); return Promise.resolve(true); },
    onProgress: (p) => calls.progress.push(p),
  };
}

test('runScheduledSend: once waits then writes, no interval gap', async () => {
  const h = harness();
  const res = await runScheduledSend(planOf('echo hi\r'),
    planSchedule({ afterSeconds: 2, count: 1, intervalSeconds: 1 }, planOf('x')),
    { ...h });
  assert.deepEqual(h.calls.waits, [2000]);
  assert.deepEqual(h.calls.writes, ['echo hi\r']);
  assert.deepEqual(res, { rounds: 1, sent: 1 });
  assert.deepEqual(
    h.calls.progress.map((p) => [p.phase, p.round, p.waitMs]),
    [['waiting', 1, 2000], ['sending', 1, 0]]);
});

test('runScheduledSend: repeated rounds stay sequential with gaps between', async () => {
  const h = harness();
  const order = [];
  const wait = (ms) => { h.calls.waits.push(ms); order.push(`w${ms}`); return Promise.resolve(); };
  const write = (u) => { order.push(`s${u}`); return Promise.resolve(true); };
  const res = await runScheduledSend(planSend({ text: 'a\nb', mode: 'line', delay: 100 }),
    planSchedule({ afterSeconds: 1, count: 3, intervalSeconds: 2 }, planOf('x')),
    { wait, write });
  assert.deepEqual(order, [
    'w1000', 'sa\n', 'sb', 'w2000', 'sa\n', 'sb', 'w2000', 'sa\n', 'sb']);
  assert.deepEqual(res, { rounds: 3, sent: 6 });
});

test('runScheduledSend: abort before the first write sends nothing', async () => {
  const ac = new AbortController();
  const h = harness();
  const wait = (ms) => { h.calls.waits.push(ms); ac.abort(); return Promise.resolve(); };
  const res = await runScheduledSend(planOf('x'),
    planSchedule({ afterSeconds: 5, count: 2, intervalSeconds: 5 }, planOf('x')),
    { wait, write: h.write, signal: ac.signal, onProgress: h.onProgress });
  assert.deepEqual(h.calls.writes, []);
  assert.deepEqual(res, { rounds: 0, sent: 0, aborted: true });
});

test('runScheduledSend: abort during the inter-round interval stops later rounds', async () => {
  const ac = new AbortController();
  const waits = [];
  const wait = (ms) => {
    waits.push(ms);
    if (waits.length === 2) ac.abort(); // abort inside the first gap
    return Promise.resolve();
  };
  const writes = [];
  const res = await runScheduledSend(planOf('k\r'),
    planSchedule({ afterSeconds: 1, count: 3, intervalSeconds: 2 }, planOf('x')),
    { wait, write: (u) => { writes.push(u); return Promise.resolve(true); }, signal: ac.signal });
  assert.deepEqual(writes, ['k\r']);
  assert.deepEqual(res, { rounds: 1, sent: 1, aborted: true });
});

test('runScheduledSend: abort mid-round counts the partial round', async () => {
  const ac = new AbortController();
  const writes = [];
  const plan = planSend({ text: 'a\nb\nc', mode: 'line', delay: 100 });
  const res = await runScheduledSend(plan,
    planSchedule({ afterSeconds: 1, count: 1, intervalSeconds: 1 }, planOf('x')),
    {
      wait: () => Promise.resolve(),
      write: (u) => {
        writes.push(u);
        if (u === 'b\n') ac.abort();
        return Promise.resolve(true);
      },
      signal: ac.signal,
    });
  assert.deepEqual(writes, ['a\n', 'b\n']);
  assert.deepEqual(res, { rounds: 0, sent: 2, aborted: true });
});

test('runScheduledSend: a false write stops before retries or another round', async () => {
  const writes = [];
  let fail = false;
  const res = await runScheduledSend(planOf('z\r'),
    planSchedule({ afterSeconds: 1, count: 3, intervalSeconds: 1 }, planOf('x')),
    {
      wait: () => Promise.resolve(),
      write: (u) => {
        writes.push(u);
        if (fail) return Promise.resolve(false);
        fail = true; // second round's first write fails
        return Promise.resolve(true);
      },
    });
  assert.deepEqual(writes, ['z\r', 'z\r']); // exactly one failed attempt
  assert.deepEqual(res, { rounds: 1, sent: 1, failed: true });
});

test('abortableSleep: resolves immediately on an already-aborted signal', async () => {
  const abort = new AbortController();
  abort.abort();
  const t0 = Date.now();
  await abortableSleep(60_000, abort.signal);
  assert.ok(Date.now() - t0 < 1000, 'sleep must not wait the full ms');
});

test('runScheduledSend: a fully sent last round counts despite a late cancel', async () => {
  // Cancellation lands after the final unit was accepted — the round is
  // still reported as completed.
  const abort = new AbortController();
  const res = await runScheduledSend(planOf('ab'), { afterMs: 1, intervalMs: 0, count: 1 }, {
    write: async () => { abort.abort(); return true; },
    signal: abort.signal,
    wait: async () => {},
  });
  assert.equal(res.rounds, 1);
  assert.equal(res.sent, 1);
  assert.equal(res.aborted, true);
});

test('previewPayload: escapes controls, preserves true content', () => {
  const p = planSend({ text: 'a\\tb', mode: 'all', escapes: true, appendEnter: true });
  assert.deepEqual(p.units, ['a\tb\r']);
  assert.equal(previewPayload(p), 'a\\tb\\r');
  const lit = planOf('x\\ry\x01');
  assert.equal(previewPayload(lit), 'x\\\\ry\\x01');
});

test('planSchedule: explicit immediate and fractional repeat interval opt-in', () => {
  const plan = planOf('x');
  assert.deepEqual(
    planSchedule({ afterSeconds: 0, count: 2, intervalSeconds: 1.25 }, plan,
      { allowImmediate: true, fractionalInterval: true }),
    { afterMs: 0, intervalMs: 1250, count: 2 });
  assert.throws(() => planSchedule({ afterSeconds: 0, count: 1, intervalSeconds: 1 }, plan));
  assert.throws(() => planSchedule({ afterSeconds: 1, count: 2, intervalSeconds: 1.25 }, plan));
  assert.throws(() => planSchedule({ afterSeconds: 0, count: 2, intervalSeconds: 0.99 }, plan,
    { allowImmediate: true, fractionalInterval: true }));
  assert.doesNotThrow(() => planSchedule({ afterSeconds: 0, count: 2, intervalSeconds: 1.01 }, plan,
    { allowImmediate: true, fractionalInterval: true }));
});

test('runScheduledSend: immediate starts without an initial waiting gap', async () => {
  const h = harness();
  const res = await runScheduledSend(planOf('x'),
    { afterMs: 0, intervalMs: 1000, count: 2 }, { ...h });
  assert.deepEqual(h.calls.writes, ['x', 'x']);
  assert.deepEqual(h.calls.waits, [1000]);
  assert.deepEqual(res, { rounds: 2, sent: 2 });
});
