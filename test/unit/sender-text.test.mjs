import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  planSend, runSend, preparePaste, bracketWrap,
  SENDER_MAX_TEXT, SENDER_MAX_UNITS, SENDER_MAX_TOTAL_MS,
  PASTE_MAX_BYTES,
} from '../../src/renderer/sender-text.mjs';

const big = (n) => 'x'.repeat(n);

test('planSend all-at-once appends Enter as one unit', () => {
  const p = planSend({ text: 'ls', mode: 'all', appendEnter: true });
  assert.deepEqual(p.units, ['ls\r']);
});

test('planSend line mode preserves terminators and final segment', () => {
  const p = planSend({ text: 'a\r\nb\nc', mode: 'line', delay: 100 });
  assert.deepEqual(p.units, ['a\r\n', 'b\n', 'c']);
});

test('planSend line mode append Enter only fills missing terminator', () => {
  const p = planSend({ text: 'a\nb', mode: 'line', delay: 100, appendEnter: true });
  assert.deepEqual(p.units, ['a\n', 'b\r']);
});

test('planSend char mode splits by code point and keeps CRLF one unit', () => {
  const p = planSend({ text: 'é\r\n🎉x', mode: 'char', delay: 20 });
  assert.deepEqual(p.units, ['é', '\r\n', '🎉', 'x']);
});

test('planSend enforces delay bounds per mode', () => {
  assert.throws(() => planSend({ text: 'a\nb', mode: 'line', delay: 99 }), /Interval/);
  assert.throws(() => planSend({ text: 'ab', mode: 'char', delay: 19 }), /Interval/);
  assert.throws(() => planSend({ text: 'ab', mode: 'char', delay: 5001 }), /Interval/);
  assert.throws(() => planSend({ text: 'a\nb', mode: 'line', delay: 5001 }), /Interval/);
});

test('planSend enforces text, unit, and total-duration caps', () => {
  assert.throws(() => planSend({ text: big(SENDER_MAX_TEXT + 1), mode: 'all' }), /limited/);
  const many = Array.from({ length: SENDER_MAX_UNITS + 1 }, () => 'x').join('\n');
  assert.throws(() => planSend({ text: many, mode: 'line', delay: 100 }), /units/);
  const units = Array.from({ length: 300 }, () => 'x').join('\n');
  assert.throws(
    () => planSend({ text: units, mode: 'line', delay: 500 }), /120|s\b/);
});

test('planSend strict escapes expand then count as sent chars', () => {
  const p = planSend({ text: 'a\\nb', mode: 'line', delay: 100, escapes: true });
  assert.deepEqual(p.units, ['a\n', 'b']);
  assert.throws(() => planSend({ text: 'bad\\q', mode: 'all', escapes: true }));
});

test('planSend rejects empty input', () => {
  assert.throws(() => planSend({ text: '', mode: 'all' }), /Nothing/);
});

test('runSend writes sequentially and injects delay', async () => {
  const log = [];
  const waits = [];
  const plan = planSend({ text: 'a\nb\nc', mode: 'line', delay: 100 });
  const res = await runSend(plan, {
    write: (u) => { log.push(u); return Promise.resolve(true); },
    delay: (ms) => { waits.push(ms); return Promise.resolve(); },
  });
  assert.deepEqual(log, ['a\n', 'b\n', 'c']);
  assert.deepEqual(waits, [100, 100]);
  assert.deepEqual(res, { sent: 3 });
});

test('runSend aborts before the next unit, writes never overlap', async () => {
  const plan = planSend({ text: 'a\nb\nc', mode: 'line', delay: 100 });
  const ac = new AbortController();
  const log = [];
  const res = await runSend(plan, {
    write: (u) => { log.push(u); if (u === 'b\n') ac.abort(); return Promise.resolve(true); },
    signal: ac.signal,
    delay: () => Promise.resolve(),
  });
  assert.deepEqual(log, ['a\n', 'b\n']);
  assert.deepEqual(res, { sent: 2, aborted: true });
});

test('runSend stops on a false write without retrying', async () => {
  const plan = planSend({ text: 'a\nb\nc', mode: 'line', delay: 100 });
  const log = [];
  const res = await runSend(plan, {
    write: (u) => { log.push(u); return Promise.resolve(u !== 'b\n'); },
    delay: () => Promise.resolve(),
  });
  assert.deepEqual(log, ['a\n', 'b\n']);
  assert.deepEqual(res, { sent: 1, failed: true });
});

test('runSend stops on a rejected write', async () => {
  const plan = planSend({ text: 'a\nb', mode: 'line', delay: 100 });
  const log = [];
  await assert.rejects(runSend(plan, {
    write: (u) => {
      log.push(u);
      return u === 'a\n' ? Promise.reject(new Error('gone')) : Promise.resolve(true);
    },
    delay: () => Promise.resolve(),
  }), /gone/);
  assert.deepEqual(log, ['a\n']);
});

test('preparePaste converts EOLs and tabs within the byte cap', () => {
  assert.equal(preparePaste('a\r\nb\nc', { convertEol: true }), 'a\rb\rc');
  assert.equal(preparePaste('a\tb', { convertTabs: true, tabWidth: 4 }), 'a    b');
  assert.equal(preparePaste('a\r\nb', { convertEol: false }), 'a\r\nb');
});

test('preparePaste rejects disallowed controls including ESC/C1/DEL', () => {
  assert.throws(() => preparePaste('x\x1b[31m'), /control/);
  assert.throws(() => preparePaste('x\x85y'), /control/);
  assert.throws(() => preparePaste('x\x7f'), /control/);
  assert.throws(() => preparePaste('x\x01'), /control/);
  assert.equal(preparePaste('ok\t\r\n'), 'ok\t\r');
});

test('preparePaste enforces the 24 KiB cap before and after expansion', () => {
  assert.throws(() => preparePaste('é'.repeat(PASTE_MAX_BYTES / 2 + 2)), /KiB/);
  // 24KiB of tabs is valid in, oversized out after 8-space expansion.
  assert.throws(() => preparePaste('\t'.repeat(3000), { convertTabs: true, tabWidth: 16 }), /KiB/);
});

test('bracketWrap wraps exactly once', () => {
  assert.equal(bracketWrap('payload'), '\x1b[200~payload\x1b[201~');
});

test('runSend default sleep honors abort during a long delay', async () => {
  const plan = planSend({ text: 'a\nb\nc', mode: 'line', delay: 5000 });
  const ac = new AbortController();
  const log = [];
  const p = runSend(plan, {
    write: (u) => { log.push(u); return Promise.resolve(true); },
    signal: ac.signal,
  });
  await new Promise((r) => setTimeout(r, 40));
  ac.abort(); // must break the 5s sleep promptly
  const res = await Promise.race([p, new Promise((r) => setTimeout(() => r('timeout'), 1000))]);
  assert.notEqual(res, 'timeout');
  assert.deepEqual(log, ['a\n']);
  assert.deepEqual(res, { sent: 1, aborted: true });
});

test('char append Enter is its own paced unit; no unit after abort', async () => {
  const plan = planSend({ text: 'ab', mode: 'char', delay: 20, appendEnter: true });
  assert.deepEqual(plan.units, ['a', 'b', '\r']);
  const ac = new AbortController();
  const log = [];
  const res = await runSend(plan, {
    write: (u) => { log.push(u); if (u === 'b') ac.abort(); return Promise.resolve(true); },
    signal: ac.signal,
    delay: () => Promise.resolve(),
  });
  assert.deepEqual(log, ['a', 'b']); // the \r unit never left after abort
  assert.deepEqual(res, { sent: 2, aborted: true });
});

test('Enter alone works in every mode', () => {
  for (const mode of ['all', 'line', 'char']) {
    const d = mode === 'all' ? 0 : (mode === 'line' ? 100 : 20);
    const p = planSend({ text: '', mode, delay: d, appendEnter: true });
    assert.deepEqual(p.units, ['\r']);
  }
});

test('fractional delay rounds to integer', () => {
  const p = planSend({ text: 'a\nb', mode: 'line', delay: 100.6 });
  assert.equal(p.delay, 101);
});

test('injected sleep override is honored', async () => {
  const plan = planSend({ text: 'a\nb\nc', mode: 'line', delay: 100 });
  const waits = [];
  let n = 0;
  const res = await runSend(plan, {
    write: () => Promise.resolve(true),
    delay: (ms) => { waits.push(ms); n += 1; return Promise.resolve(); },
  });
  assert.equal(n, 2);
  assert.deepEqual(res, { sent: 3 });
});

test('hex mode canonicalizes whitespace and sends exact bytes', () => {
  const p = planSend({ text: ' 0a ff\n42 ', hex: true, mode: 'char', delay: 20 });
  assert.deepEqual(p.units, ['0A', 'FF', '42']);
  assert.equal(planSend({ text: '0a ff', hex: true, mode: 'all', appendEnter: true }).units[0], '0AFF0D');
  assert.equal(planSend({ text: '', hex: true, mode: 'all', appendEnter: true }).units[0], '0D');
});

test('hex mode rejects malformed, odd-length, and control input before writes', () => {
  for (const bad of ['0', 'zz', '0g00', '0A12-34', '0A\tff', '0A\x01ff']) {
    assert.throws(() => planSend({ text: bad, hex: true, mode: 'all' }), /hex|Nothing/i, bad);
  }
  for (const mode of ['all', 'line', 'char']) {
    for (const bad of ['0 A', 'A\nB']) {
      assert.throws(() => planSend({ text: bad, hex: true, mode, delay: 100 }), /complete byte pairs/i, `${mode}:${bad}`);
    }
  }
});

test('hex line mode groups each line and append Enter only when absent', () => {
  assert.deepEqual(planSend({ text: '01 02\n0d', hex: true, mode: 'line', delay: 100, appendEnter: true }).units, ['0102', '0D']);
  assert.deepEqual(planSend({ text: '01 02\nff', hex: true, mode: 'line', delay: 100, appendEnter: true }).units, ['0102', 'FF0D']);
});
