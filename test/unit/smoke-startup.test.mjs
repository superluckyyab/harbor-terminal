import test from 'node:test';
import assert from 'node:assert/strict';
import { CDP_REPLY_TIMEOUT, waitForPackagedWorkbench } from '../../.github/scripts/smoke-startup.mjs';

// Minimal stand-in for smoke-package's waitFor: same contract (poll read()
// until truthy or the supplied budget runs out), fast loop for tests.
function fakeWaitFor(budgetLog) {
  return async (description, read, ms) => {
    budgetLog.push({ description, ms });
    const end = Date.now() + ms;
    for (let i = 0; i < 50 && Date.now() < end; i += 1) {
      const value = await read();
      if (value) return value;
    }
    throw new Error(`Timed out waiting for ${description}`);
  };
}

const timeoutError = () => {
  const err = new Error('No CDP reply: Runtime.evaluate');
  err.code = CDP_REPLY_TIMEOUT;
  return err;
};

test('startup probe retries reply timeouts and succeeds within the Windows budget', async () => {
  const budgets = [];
  const calls = [];
  const probeTimeouts = [];
  let step = 0;
  const evaluate = async (expression, opts) => {
    calls.push({ expression, opts });
    step += 1;
    if (step === 1) throw timeoutError();
    if (step === 2) return false; // page up, workbench not ready yet
    return true;
  };
  const result = await waitForPackagedWorkbench({
    evaluate,
    waitFor: fakeWaitFor(budgets),
    platform: 'win32',
    onProbeTimeout: (err) => probeTimeouts.push(err),
  });
  assert.equal(result, true);
  assert.equal(calls.length, 3);
  assert.ok(calls.every((c) => c.opts && c.opts.awaitPromise === false),
    'startup probe never awaits promises');
  assert.deepEqual(budgets.map((b) => b.ms), [60000], 'Windows gets the 60s budget');
  assert.equal(probeTimeouts.length, 1);
});

test('probe timeout callback fires once across repeated timeouts', async () => {
  const budgets = [];
  const probeTimeouts = [];
  let step = 0;
  const evaluate = async () => {
    step += 1;
    if (step <= 3) throw timeoutError();
    return true;
  };
  await waitForPackagedWorkbench({
    evaluate,
    waitFor: fakeWaitFor(budgets),
    platform: 'linux',
    onProbeTimeout: () => probeTimeouts.push(step),
  });
  assert.equal(probeTimeouts.length, 1, 'callback reported only once');
  assert.deepEqual(budgets.map((b) => b.ms), [20000], 'non-Windows gets the 20s budget');
});

test('non-timeout errors propagate immediately without retry', async () => {
  const budgets = [];
  let calls = 0;
  const evaluate = async () => {
    calls += 1;
    const err = new Error('Runtime.evaluate: SyntaxError');
    err.code = 'HARBOR_OTHER';
    throw err;
  };
  await assert.rejects(
    waitForPackagedWorkbench({ evaluate, waitFor: fakeWaitFor(budgets), platform: 'win32' }),
    /SyntaxError/);
  assert.equal(calls, 1, 'protocol/JS errors are not retried');
});

test('waitFor exhausting its budget still throws', async () => {
  const budgets = [];
  const evaluate = async () => false;
  await assert.rejects(
    waitForPackagedWorkbench({ evaluate, waitFor: fakeWaitFor(budgets), platform: 'linux' }),
    /Timed out waiting for interactive packaged workbench/);
  assert.deepEqual(budgets.map((b) => b.ms), [20000]);
});
