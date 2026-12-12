import test from 'node:test';
import assert from 'node:assert/strict';
import { withSmokeViewport } from '../../.github/scripts/smoke-viewport.mjs';

// Fake harness: `sizes` is the renderer's reported [innerWidth, innerHeight];
// cdp calls mutate it like a real emulation override would (asynchronously
// observed on the next evaluate, like the Windows hit-test lag being fixed).
function harness({ orig = [1024, 650], delay = 1 } = {}) {
  const events = [];
  let size = [...orig];
  let pendingSettle = 0;
  const settle = () => { pendingSettle -= 1; };
  const cdp = async (method, params) => {
    events.push(['cdp', method, params]);
    if (method === 'Emulation.setDeviceMetricsOverride') {
      // Native resize lands a tick later — DOM size read catches up after.
      pendingSettle += delay;
      setTimeout(() => { size = [params.width, params.height]; settle(); }, 0);
    }
    if (method === 'Emulation.clearDeviceMetricsOverride') {
      pendingSettle += delay;
      setTimeout(() => { size = [...orig]; settle(); }, 0);
    }
  };
  const evaluate = async (expr) => {
    events.push(['evaluate', expr]);
    if (expr === '[innerWidth, innerHeight]') return [...size];
    const m = expr.match(/innerWidth === (\d+) && innerHeight === (\d+)/);
    if (m) return size[0] === Number(m[1]) && size[1] === Number(m[2]);
    throw new Error(`unexpected evaluate: ${expr}`);
  };
  const waitFor = async (desc, read, ms = 20000) => {
    events.push(['waitFor', desc, ms]);
    const end = Date.now() + ms;
    for (;;) {
      if (await read()) return true;
      if (Date.now() > end) throw new Error(`Timed out waiting for ${desc}`);
      await new Promise((r) => setTimeout(r, 5));
    }
  };
  return { events, cdp, evaluate, waitFor, get size() { return size; } };
}

test('emulates exact size, runs check, clears and waits for original restore', async () => {
  const h = harness();
  const order = [];
  const result = await withSmokeViewport(h, { width: 480, height: 360 }, async () => {
    order.push(['check', h.size[0], h.size[1]]);
    return 'done';
  });
  assert.equal(result, 'done');
  // Check ran only after the emulated size was observed.
  assert.deepEqual(order, [['check', 480, 360]]);
  const cdpCalls = h.events.filter((e) => e[0] === 'cdp').map((e) => e[1]);
  assert.deepEqual(cdpCalls, [
    'Emulation.setDeviceMetricsOverride',
    'Emulation.clearDeviceMetricsOverride',
  ]);
  const setParams = h.events.find((e) => e[1] === 'Emulation.setDeviceMetricsOverride')[2];
  assert.deepEqual(setParams, { width: 480, height: 360, deviceScaleFactor: 1, mobile: false });
  const waits = h.events.filter((e) => e[0] === 'waitFor').map((e) => e[1]);
  assert.deepEqual(waits, ['emulated 480x360 viewport', 'restored 1024x650 viewport']);
  // Original size was measured before any CDP call.
  const firstEval = h.events.findIndex((e) => e[0] === 'evaluate');
  const firstCdp = h.events.findIndex((e) => e[0] === 'cdp');
  assert.ok(firstEval < firstCdp, 'original size read precedes override');
  assert.deepEqual(h.events[firstEval][1], '[innerWidth, innerHeight]');
});

test('check throwing still clears and waits for restore; original error propagates', async () => {
  const h = harness();
  const boom = new Error('check blew up');
  await assert.rejects(
    withSmokeViewport(h, { width: 480, height: 360 }, async () => { throw boom; }),
    (err) => err === boom,
  );
  const cdpCalls = h.events.filter((e) => e[0] === 'cdp').map((e) => e[1]);
  assert.deepEqual(cdpCalls, [
    'Emulation.setDeviceMetricsOverride',
    'Emulation.clearDeviceMetricsOverride',
  ]);
  assert.ok(h.events.some((e) => e[0] === 'waitFor' && e[1] === 'restored 1024x650 viewport'));
});

test('persistent failure to restore surfaces a named timeout, not a silent pass', async () => {
  const h = harness();
  // Native viewport never returns: clear reports success but size stays 480.
  h.cdp = async (method, params) => {
    h.events.push(['cdp', method, params]);
    if (method === 'Emulation.setDeviceMetricsOverride') {
      setTimeout(() => { /* size stays via evaluate closure below */ }, 0);
    }
  };
  let fakeSize = [1024, 650];
  h.evaluate = async (expr) => {
    if (expr === '[innerWidth, innerHeight]') return [...fakeSize];
    const m = expr.match(/innerWidth === (\d+) && innerHeight === (\d+)/);
    if (m) return fakeSize[0] === Number(m[1]) && fakeSize[1] === Number(m[2]);
    throw new Error(`unexpected evaluate: ${expr}`);
  };
  h.waitFor = async (desc, read, ms = 50) => {
    const end = Date.now() + ms;
    for (;;) {
      if (await read()) return true;
      if (Date.now() > end) throw new Error(`Timed out waiting for ${desc}`);
      await new Promise((r) => setTimeout(r, 2));
    }
  };
  // Simulate: set makes size 480x360 permanently (restore never lands).
  const realCdp = h.cdp;
  h.cdp = async (method, params) => {
    if (method === 'Emulation.setDeviceMetricsOverride') fakeSize = [params.width, params.height];
    return realCdp(method, params);
  };
  await assert.rejects(
    withSmokeViewport(h, { width: 480, height: 360 }, async () => 'ok'),
    /Timed out waiting for restored 1024x650 viewport/,
  );
});
