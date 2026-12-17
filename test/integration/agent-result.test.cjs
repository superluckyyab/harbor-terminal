'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { promisify } = require('node:util');
const { execFile } = require('node:child_process');
const path = require('node:path');
const execFileP = promisify(execFile);
const { createAgentControl } = require('../../src/core/agent/control.cjs');
const { captureExecResult, MAX_CAPTURE_BYTES } = require('../../src/core/agent/result.cjs');
const { startAgentBridge } = require('../../src/core/agent/bridge.cjs');
const { parseArgs } = require('../../src/core/agent/index.cjs');

const CLI = path.join(__dirname, '..', '..', 'src', 'core', 'agent', 'index.cjs');
const sessionId = 'session_00000001';

function makeController({ runResult = async () => ({
  stdout: '/home/test\n', stderr: '', exitCode: 0, signal: null, truncated: false,
}), locked = () => false, canInspect, resultTimeoutMs, resultTtlMs, onResult = () => {} } = {}) {
  const entry = {
    kind: 'ssh', builtinSsh: true, sshStarting: false, encoding: 'utf8',
    modem: null, label: 'Reviewed SSH', remote: { host: 'fixture.invalid', user: 'test', port: 22 },
  };
  const entries = new Map([[sessionId, entry]]);
  const writes = [];
  const ctl = createAgentControl({
    getEntry: (id) => entries.get(id),
    entries: () => [...entries],
    locked,
    canInspect,
    writeLine: (...args) => { writes.push(args); return true; },
    runResult,
    onResult,
    ...(resultTimeoutMs === undefined ? {} : { resultTimeoutMs }),
    ...(resultTtlMs === undefined ? {} : { resultTtlMs }),
  });
  ctl.syncSessions([{ id: sessionId, title: 'Reviewed SSH', ready: true }]);
  return { ctl, entry, entries, writes };
}

const waitTurn = () => new Promise((resolve) => setImmediate(resolve));

test('reviewed result: server queues only exact pwd and requires its distinct approval', () => {
  let runs = 0;
  const { ctl, writes } = makeController({ runResult: () => { runs += 1; } });
  const queued = ctl.handle({ op: 'propose-result', sessionId, command: 'pwd' });
  assert.deepEqual(Object.keys(queued).sort(), ['id', 'ok', 'receipt', 'sessionId', 'status']);
  assert.match(queued.receipt, /^[A-Za-z0-9_-]{32}$/);
  assert.equal(ctl.list()[0].canProposeResult, true);
  assert.equal(ctl.pendingList()[0].resultOnly, true);
  assert.equal('receipt' in ctl.pendingList()[0], false);
  assert.equal(ctl.result(queued.id, queued.receipt).status, 'pending');
  assert.equal('receipt' in ctl.status(queued.id), false);
  assert.equal('result' in ctl.status(queued.id), false);
  assert.deepEqual(ctl.handle({ op: 'approve-result', id: queued.id }),
    { ok: false, error: 'unsupported operation' });
  assert.equal(ctl.review(queued.id, 'approve').error, 'wrong approval action');
  assert.equal(ctl.review(queued.id, 'approve-result').status, 'running');
  assert.equal(ctl.review(queued.id, 'approve-result').error, 'already running');
  assert.equal(runs, 0, 'runner starts asynchronously, only after explicit review');
  assert.equal(writes.length, 0, 'result execution never writes to the terminal');
  assert.equal(ctl.handle({ op: 'propose-result', sessionId, command: 'id' }).ok, false);
  assert.equal(ctl.handle({ op: 'propose-result', sessionId, command: 'pwd\n' }).ok, false);
  assert.equal(ctl.handle({ op: 'propose-result', sessionId, command: 'pwd', extra: true }).ok, false);
  assert.equal(ctl.handle({ op: 'result', id: queued.id, receipt: queued.receipt, extra: true }).ok, false);
  ctl.destroy();
});

test('reviewed result: receipt scopes pending, running, and the completed bounded result', async () => {
  let resolveRun;
  let callArgs;
  const events = [];
  const { ctl, writes } = makeController({
    runResult: (...args) => {
      callArgs = args;
      return new Promise((resolve) => { resolveRun = resolve; });
    },
    onResult: (...args) => events.push(args),
  });
  assert.equal('queueProposal' in ctl, false);
  const queued = ctl.proposeResult(sessionId, 'pwd');
  assert.equal(ctl.result(queued.id, 'A'.repeat(32)).error, 'result unavailable');
  assert.equal(ctl.result(queued.id, queued.receipt).status, 'pending');
  assert.equal(ctl.review(queued.id, 'approve-result').status, 'running');
  assert.equal(ctl.result(queued.id, queued.receipt).status, 'running');
  assert.equal(ctl.status(queued.id).status, 'running');
  assert.equal('receipt' in ctl.status(queued.id), false);
  assert.equal('result' in ctl.status(queued.id), false);
  await waitTurn();
  assert.equal(callArgs.length, 3, 'runner receives entry, command, and abort signal');
  assert.equal(callArgs[0].kind, 'ssh'); assert.equal(callArgs[1], 'pwd');
  assert.equal(typeof callArgs[2].aborted, 'boolean');
  resolveRun({ stdout: '/home/test\n', stderr: 'diagnostic', exitCode: 7,
    signal: null, truncated: true, ignored: 'not projected' });
  await waitTurn();
  const fetched = ctl.result(queued.id, queued.receipt);
  assert.deepEqual(fetched, {
    ok: true, id: queued.id, sessionId, status: 'completed',
    result: { stdout: '/home/test\n', stderr: 'diagnostic', exitCode: 7,
      signal: null, truncated: true },
  });
  assert.deepEqual(events.at(-1)[1].result, fetched.result);
  assert.strictEqual(events.at(-1)[1].result, fetched.result);
  assert.equal('receipt' in events.at(-1)[1], false);
  assert.equal('result' in ctl.status(queued.id), false);
  assert.deepEqual(writes, []);
  ctl.destroy();
});

test('reviewed result: controller clamps and whitelists injected runner output', async () => {
  const { ctl } = makeController({
    runResult: async () => ({
      stdout: 'x'.repeat(MAX_CAPTURE_BYTES), stderr: 'y', exitCode: 0,
      signal: 'SIGTERM_AND_MORE_THAN_LIMIT', truncated: false, path: '/private',
    }),
  });
  const queued = ctl.proposeResult(sessionId, 'pwd');
  ctl.review(queued.id, 'approve-result');
  await waitTurn();
  const fetched = ctl.result(queued.id, queued.receipt);
  assert.equal(Buffer.byteLength(fetched.result.stdout + fetched.result.stderr, 'utf8'), MAX_CAPTURE_BYTES);
  assert.equal(fetched.result.truncated, true);
  assert.equal(fetched.result.signal, null);
  assert.equal('path' in fetched.result, false);
  ctl.destroy();
});

test('reviewed result: normal proposals remain send-only and wrong approval is refused', () => {
  const { ctl, writes } = makeController();
  const normal = ctl.propose(sessionId, 'pwd');
  assert.equal(ctl.pendingList().find((p) => p.id === normal.id).resultOnly, false);
  assert.equal(ctl.review(normal.id, 'approve-result').ok, false);
  assert.equal(writes.length, 0);
  assert.equal(ctl.review(normal.id, 'approve').status, 'sent');
  assert.deepEqual(writes.map(([, text]) => text), ['pwd\r']);
  ctl.destroy();
});

test('reviewed result: capability is additive and limited to ready unlocked built-in SSH', () => {
  const entry = {
    kind: 'ssh', builtinSsh: true, sshStarting: false, encoding: 'utf8', modem: null,
  };
  const map = new Map([[sessionId, entry]]);
  let isLocked = false;
  const ctl = createAgentControl({
    getEntry: (id) => map.get(id), entries: () => [...map],
    locked: () => isLocked,
    runResult: async () => ({}),
  });
  assert.equal(ctl.list()[0].canProposeResult, false, 'renderer readiness is required');
  ctl.syncSessions([{ id: sessionId, ready: true }]);
  assert.equal(ctl.list()[0].canProposeResult, true);
  isLocked = true;
  assert.equal(ctl.list()[0].canProposeResult, false);
  isLocked = false;
  entry.sshStarting = true;
  assert.equal(ctl.list()[0].canProposeResult, false);
  entry.sshStarting = false;
  entry.modem = { busy: true };
  assert.equal(ctl.list()[0].canProposeResult, false);
  entry.modem = null;
  const local = { kind: 'local', encoding: 'utf8' };
  map.set('session_00000002', local);
  ctl.syncSessions([
    { id: sessionId, ready: true },
    { id: 'session_00000002', ready: true },
  ]);
  assert.equal(ctl.list().find((row) => row.id === 'session_00000002').canProposeResult, false);
  ctl.destroy();

  const withoutRunner = createAgentControl({
    getEntry: (id) => entry,
    entries: () => [[sessionId, entry]],
    runResult: null,
  });
  withoutRunner.syncSessions([{ id: sessionId, ready: true }]);
  assert.equal(withoutRunner.list()[0].canProposeResult, false);
  withoutRunner.destroy();
});

test('reviewed result: revoke and replacement discard late output and events', async () => {
  let resolveRun;
  let locked = false;
  const events = [];
  const { ctl, entry, entries } = makeController({
    locked: () => locked,
    runResult: () => new Promise((resolve) => { resolveRun = resolve; }),
    onResult: (...args) => events.push(args),
  });
  const queued = ctl.proposeResult(sessionId, 'pwd');
  ctl.review(queued.id, 'approve-result');
  await waitTurn();
  assert.equal(events.at(-1)[1].status, 'running');
  locked = true;
  ctl.clearPending();
  assert.equal(events.at(-1)[1].clear, true);
  assert.equal(ctl.result(queued.id, queued.receipt).ok, false);
  resolveRun({ stdout: 'late secret', stderr: '', exitCode: 0, signal: null, truncated: false });
  await waitTurn();
  assert.equal(events.some(([, p]) => p.result?.stdout === 'late secret'), false);
  assert.equal(ctl.status(queued.id).ok, false);

  locked = false;
  const next = ctl.proposeResult(sessionId, 'pwd');
  ctl.review(next.id, 'approve-result');
  await waitTurn();
  const replacement = { ...entry };
  entries.set(sessionId, replacement);
  ctl.dropSession(sessionId);
  assert.equal(ctl.result(next.id, next.receipt).ok, false);
  ctl.destroy();
});

test('reviewed result: timeout is outcome-unknown and late runner resolution is ignored', async () => {
  let resolveRun;
  let signal;
  const events = [];
  const { ctl } = makeController({
    resultTimeoutMs: 5,
    runResult: (_entry, _command, abortSignal) => {
      signal = abortSignal;
      return new Promise((resolve) => { resolveRun = resolve; });
    },
    onResult: (...args) => events.push(args),
  });
  const queued = ctl.proposeResult(sessionId, 'pwd');
  ctl.review(queued.id, 'approve-result');
  await waitTurn();
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(signal.aborted, true);
  assert.equal(ctl.result(queued.id, queued.receipt).status, 'outcome-unknown');
  const count = events.length;
  resolveRun({ stdout: 'late', stderr: '', exitCode: 0, signal: null, truncated: false });
  await waitTurn();
  assert.equal(events.length, count);
  ctl.destroy();
});

test('reviewed result: result material expires and concurrent runs stay bounded', async () => {
  let resolveRun;
  const events = [];
  const { ctl } = makeController({
    resultTtlMs: 10,
    runResult: () => new Promise((resolve) => { resolveRun = resolve; }),
    onResult: (...args) => events.push(args),
  });
  const queued = ctl.proposeResult(sessionId, 'pwd');
  ctl.review(queued.id, 'approve-result');
  await waitTurn();
  resolveRun({ stdout: 'path', stderr: '', exitCode: 0, signal: null, truncated: false });
  await waitTurn();
  assert.equal(ctl.result(queued.id, queued.receipt).status, 'completed');
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(ctl.result(queued.id, queued.receipt).error, 'result unavailable');
  assert.equal(events.some(([, payload]) => payload.clear === true), true);
  ctl.destroy();

  const entries = new Map();
  for (let i = 1; i <= 5; i += 1) {
    entries.set(`session_${String(i).padStart(8, '0')}`, {
      kind: 'ssh', builtinSsh: true, sshStarting: false, encoding: 'utf8', modem: null,
    });
  }
  const resolvers = [];
  let calls = 0;
  const bounded = createAgentControl({
    getEntry: (id) => entries.get(id), entries: () => [...entries],
    runResult: () => { calls += 1; return new Promise((resolve) => resolvers.push(resolve)); },
  });
  const ids = [...entries.keys()];
  bounded.syncSessions(ids.map((id) => ({ id, ready: true })));
  const first = bounded.proposeResult(ids[0], 'pwd');
  assert.equal(bounded.review(first.id, 'approve-result').status, 'running');
  const duplicate = bounded.proposeResult(ids[0], 'pwd');
  assert.equal(bounded.review(duplicate.id, 'approve-result').error, 'result capacity is busy');
  for (const id of ids.slice(1, 5)) {
    const proposal = bounded.proposeResult(id, 'pwd');
    const response = bounded.review(proposal.id, 'approve-result');
    if (id === ids[4]) assert.equal(response.error, 'result capacity is busy');
    else assert.equal(response.status, 'running');
  }
  await waitTurn();
  assert.equal(calls, 4);
  bounded.clearPending();
  for (const resolve of resolvers) {
    resolve({ stdout: '', stderr: '', exitCode: 0, signal: null, truncated: false });
  }
  await waitTurn();
  bounded.destroy();
});

test('reviewed result: capture drains, caps raw bytes, waits for close, and decodes nonfatally', async () => {
  const channel = new EventEmitter();
  channel.stderr = new EventEmitter();
  channel.end = () => {};
  channel.destroy = () => channel.emit('close');
  const resultPromise = captureExecResult(channel);
  channel.emit('data', Buffer.alloc(MAX_CAPTURE_BYTES - 3, 0x61));
  channel.stderr.emit('data', Buffer.from([0xff, 0x62, 0x63, 0x64]));
  channel.emit('exit', 9, null);
  channel.emit('data', Buffer.from('late'));
  channel.emit('close');
  const result = await resultPromise;
  assert.equal(result.stdout, 'a'.repeat(MAX_CAPTURE_BYTES - 3));
  assert.equal(result.stderr, '�bc', 'invalid UTF-8 decodes non-fatally after raw-byte capping');
  assert.equal(result.exitCode, 9);
  assert.equal(result.truncated, true);
});

test('reviewed result: close without exit and abort produce no result material', async () => {
  const channel = new EventEmitter();
  channel.stderr = new EventEmitter();
  channel.end = () => {};
  channel.destroy = () => channel.emit('close');
  const closed = captureExecResult(channel);
  channel.emit('close');
  assert.deepEqual(await closed, { stdout: '', stderr: '', exitCode: null, signal: null, truncated: false });

  let reviewedChannel;
  const { ctl } = makeController({
    runResult: async () => {
      reviewedChannel = new EventEmitter();
      reviewedChannel.stderr = new EventEmitter();
      reviewedChannel.end = () => {};
      reviewedChannel.destroy = () => {};
      const result = captureExecResult(reviewedChannel);
      reviewedChannel.emit('data', Buffer.from('discarded after error'));
      reviewedChannel.emit('exit', 0, null);
      reviewedChannel.emit('error', new Error('transport failed'));
      reviewedChannel.emit('close');
      return result;
    },
  });
  const queued = ctl.proposeResult(sessionId, 'pwd');
  ctl.review(queued.id, 'approve-result');
  await waitTurn();
  assert.equal(ctl.result(queued.id, queued.receipt).status, 'outcome-unknown');
  assert.equal('result' in ctl.result(queued.id, queued.receipt), false);
  ctl.destroy();

  let abortedChannel;
  let destroyed = 0;
  const abortedEvents = [];
  const { ctl: abortCtl } = makeController({
    resultTimeoutMs: 5,
    runResult: (_entry, _command, signal) => {
      abortedChannel = new EventEmitter();
      abortedChannel.stderr = new EventEmitter();
      abortedChannel.end = () => {};
      abortedChannel.destroy = () => { destroyed += 1; abortedChannel.emit('close'); };
      return captureExecResult(abortedChannel, signal);
    },
    onResult: (...args) => abortedEvents.push(args),
  });
  const abortQueued = abortCtl.proposeResult(sessionId, 'pwd');
  abortCtl.review(abortQueued.id, 'approve-result');
  await waitTurn();
  await new Promise((resolve) => setTimeout(resolve, 15));
  const abortResult = abortCtl.result(abortQueued.id, abortQueued.receipt);
  assert.equal(abortResult.status, 'outcome-unknown');
  assert.equal('result' in abortResult, false);
  assert.equal(abortedEvents.some(([, payload]) => payload.result?.stdout), false);
  assert.equal(destroyed, 1);
  abortCtl.destroy();

  const abortChannel = new EventEmitter();
  abortChannel.stderr = new EventEmitter();
  abortChannel.end = () => {};
  destroyed = 0;
  abortChannel.destroy = () => { destroyed += 1; };
  const controller = new AbortController();
  const aborted = captureExecResult(abortChannel, controller.signal);
  controller.abort();
  assert.equal(await aborted, null);
  assert.equal(destroyed, 1);
  assert.doesNotThrow(() => abortChannel.emit('error', new Error('late abort error')));
  abortChannel.emit('close');
  assert.equal(abortChannel.listenerCount('error'), 0);
  assert.equal(abortChannel.listenerCount('close'), 0);
  assert.equal(abortChannel.listenerCount('data'), 0);
  assert.equal(abortChannel.listenerCount('exit'), 0);
  assert.equal(abortChannel.stderr.listenerCount('data'), 0);
});

test('reviewed result: channel error after exit discards output and drains listeners on close', async () => {
  const channel = new EventEmitter();
  channel.stderr = new EventEmitter();
  channel.end = () => {};
  let destroyed = 0;
  channel.destroy = () => { destroyed += 1; };
  const captured = captureExecResult(channel);
  channel.emit('data', Buffer.from('partial output'));
  channel.emit('exit', 0, null);
  channel.emit('error', new Error('transport failed'));
  assert.equal(await captured, null);
  assert.equal(destroyed, 1);
  assert.doesNotThrow(() => channel.emit('error', new Error('secondary channel error')));
  channel.emit('close');
  assert.equal(channel.listenerCount('error'), 0);
  assert.equal(channel.listenerCount('close'), 0);
  assert.equal(channel.listenerCount('data'), 0);
  assert.equal(channel.listenerCount('exit'), 0);
  assert.equal(channel.stderr.listenerCount('data'), 0);
});

test('reviewed result: CLI parser accepts single-line commands and the result receipt form', () => {
  assert.deepEqual(parseArgs(['propose-result', sessionId, '--command', 'pwd']).req,
    { op: 'propose-result', sessionId, command: 'pwd' });
  assert.deepEqual(parseArgs(['propose-result', sessionId, '--command', 'id']).req,
    { op: 'propose-result', sessionId, command: 'id' });
  assert.deepEqual(parseArgs(['run', sessionId, '--command', 'uname -a']).req,
    { op: 'propose-result', sessionId, command: 'uname -a' });
  assert.equal(parseArgs(['run', sessionId, '--command', 'id']).wait, true);
  assert.equal(parseArgs(['propose-result', sessionId, '--command', 'pwd']).wait, false);
  assert.deepEqual(parseArgs(['propose-result', sessionId, '--stdin']).req,
    { op: 'propose-result', sessionId });
  assert.deepEqual(parseArgs(['result', 'proposal_00001', '--receipt', 'A'.repeat(32)]).req,
    { op: 'result', id: 'proposal_00001', receipt: 'A'.repeat(32) });
  for (const argv of [
    ['propose-result', sessionId, '--command', 'pwd\n'],
    ['propose-result', sessionId, '--command', 'pwd', 'extra'],
    ['run', sessionId, '--command', 'a\tb'],
    ['result', 'proposal_00001', '--receipt', 'token', 'extra'],
  ]) assert.throws(() => parseArgs(argv));
});

test('reviewed result: CLI round trip returns the same fake result shown by the scoped event', async (t) => {
  const events = [];
  const { ctl } = makeController({
    runResult: async () => ({ stdout: '/home/test\n', stderr: '', exitCode: 0, signal: null, truncated: false }),
    onResult: (...args) => events.push(args),
  });
  const bridge = await startAgentBridge({ onRequest: (req) => ctl.handle(req) });
  t.after(async () => { ctl.destroy(); await bridge.stop(); });
  const run = (...args) => execFileP(process.execPath,
    [CLI, '--connection', bridge.connectionFile, ...args]);
  const list = JSON.parse((await run('list')).stdout);
  assert.equal(list.sessions.find((s) => s.id === sessionId).canProposeResult, true);
  const queued = JSON.parse((await run('propose-result', sessionId, '--command', 'pwd')).stdout);
  assert.deepEqual(Object.keys(queued).sort(), ['id', 'ok', 'receipt', 'sessionId', 'status']);
  ctl.review(queued.id, 'approve-result');
  await waitTurn();
  const status = JSON.parse((await run('status', queued.id)).stdout);
  assert.equal('receipt' in status, false);
  assert.equal('result' in status, false);
  const fetched = JSON.parse((await run('result', queued.id, '--receipt', queued.receipt)).stdout);
  assert.deepEqual(events.at(-1)[1].result, fetched.result);
  assert.deepEqual(fetched.result, { stdout: '/home/test\n', stderr: '',
    exitCode: 0, signal: null, truncated: false });
});

test('reviewed result: view renders untrusted output literally and clear removes it', async () => {
  const { createAgentResultView } = await import('../../src/renderer/agent-result-view.mjs');
  class FakeElement {
    constructor(tag) { this.tag = tag; this.children = []; this.textContent = ''; }
    append(...children) { this.children.push(...children); }
  }
  const view = createAgentResultView({ createElement: (tag) => new FakeElement(tag) });
  view.show({ id: 'proposal_00001', command: 'pwd', status: 'completed', result: {
    stdout: '<script>not markup</script>', stderr: 'warning', exitCode: 3, signal: null, truncated: false,
  } });
  assert.equal(view.element.hidden, false);
  assert.equal(view.element.children[0].textContent, 'dsh run · pwd · completed');
  assert.equal(view.element.children[1].children[2].textContent, '<script>not markup</script>');
  view.clear('proposal_00002');
  assert.equal(view.element.hidden, false, 'an old result clear cannot hide a newer pane result');
  view.show({ id: 'proposal_00001', command: 'pwd', status: 'running', result: null });
  assert.equal(view.element.children[1].children[2].textContent, '');
  view.clear('proposal_00001');
  assert.equal(view.element.hidden, true);
  assert.equal(view.element.children[0].textContent, '');

  const collapsed = createAgentResultView({ createElement: (tag) => new FakeElement(tag) }, { autoOpen: false });
  collapsed.show({ id: 'proposal_00003', command: 'pwd', status: 'completed', result: {
    stdout: 'kept in the collapsed bottom pane', stderr: '', exitCode: 0, signal: null, truncated: false,
  } });
  assert.equal(collapsed.element.open, false, 'bottom-pane results do not consume terminal rows by default');
  assert.equal(collapsed.element.hidden, false);
  assert.equal(collapsed.element.children[1].children[2].textContent, 'kept in the collapsed bottom pane');
});


test('takeover: granted pane auto-runs arbitrary commands without review', async () => {
  const calls = [];
  const events = [];
  const { ctl, writes } = makeController({
    canInspect: () => true,
    runResult: (entry, command, signal) => {
      calls.push(command);
      return Promise.resolve({ stdout: `ran ${command}\n`, stderr: '', exitCode: 0, signal: null, truncated: false });
    },
    onResult: (...args) => events.push(args),
  });
  const started = ctl.handle({ op: 'propose-result', sessionId, command: 'uname -a' });
  assert.equal(started.ok, true);
  assert.equal(started.status, 'running');
  assert.match(started.receipt, /^[A-Za-z0-9_-]{32}$/);
  assert.equal(ctl.pendingList().length, 0, 'no review card under takeover');
  await waitTurn();
  assert.deepEqual(calls, ['uname -a']);
  assert.deepEqual(writes, [], 'takeover run never writes the interactive shell');
  const fetched = ctl.result(started.id, started.receipt);
  assert.equal(fetched.status, 'completed');
  assert.equal(fetched.result.stdout, 'ran uname -a\n');
  assert.equal(events.at(-1)[1].command, 'uname -a');
  ctl.destroy();
});

test('takeover: without a grant arbitrary commands and exec are refused', async () => {
  let ran = 0;
  const { ctl, writes } = makeController({
    runResult: () => { ran += 1; },
  });
  assert.equal(ctl.list()[0].takeover, false);
  assert.equal(ctl.list()[0].canRun, false);
  const denied = ctl.handle({ op: 'propose-result', sessionId, command: 'uname -a' });
  assert.equal(denied.ok, false);
  assert.match(denied.error, /only pwd/);
  const execDenied = ctl.handle({ op: 'exec', sessionId, command: 'id' });
  assert.equal(execDenied.ok, false);
  assert.equal(ran, 0);
  assert.deepEqual(writes, []);
  ctl.destroy();
});


test('takeover: PowerShell pane supports direct input and unattended bounded output', async () => {
  const id = 'session_ps000001';
  const entry = {
    kind: 'local', label: 'PowerShell', remote: null, encoding: null,
    modem: null, builtinSsh: false, sshStarting: false, agentControl: 'powershell',
  };
  const entries = new Map([[id, entry]]);
  const writes = [];
  const calls = [];
  let granted = false;
  const ctl = createAgentControl({
    getEntry: (x) => entries.get(x),
    entries: () => [...entries],
    canInspect: () => granted,
    writeLine: (...args) => { writes.push(args); return true; },
    runResult: async (target, command) => {
      calls.push([target, command]);
      return { stdout: 'ps-out\n', stderr: 'ps-err\n', exitCode: 0, signal: null, truncated: false };
    },
  });
  ctl.syncSessions([{ id, title: 'PowerShell', ready: true }]);
  assert.equal(ctl.list()[0].takeover, false);
  assert.equal(ctl.list()[0].canExec, false);
  assert.equal(ctl.list()[0].canRun, false);
  assert.equal(ctl.list()[0].canProposeResult, true, 'reviewed pwd is available before takeover');
  assert.equal(ctl.exec(id, 'Write-Output no').ok, false);

  granted = true;
  assert.deepEqual(ctl.inspect(id), { ok: true, sessionId: id, connection: 'connected', upload: null });
  assert.equal(ctl.list()[0].takeover, true);
  assert.equal(ctl.list()[0].canExec, true);
  assert.equal(ctl.list()[0].canRun, true);
  assert.deepEqual(ctl.exec(id, 'Write-Input yes'), { ok: true, sessionId: id, status: 'sent' });
  assert.deepEqual(writes.map(([, text]) => text), ['Write-Input yes\r'], 'exec writes terminal input');

  const started = ctl.proposeResult(id, 'Write-Output yes');
  assert.equal(started.ok, true);
  assert.equal(started.status, 'running');
  await waitTurn();
  assert.equal(calls.length, 1);
  assert.strictEqual(calls[0][0], entry);
  assert.equal(calls[0][1], 'Write-Output yes');
  const fetched = ctl.result(started.id, started.receipt);
  assert.equal(fetched.status, 'completed');
  assert.deepEqual(fetched.result, {
    stdout: 'ps-out\n', stderr: 'ps-err\n', exitCode: 0, signal: null, truncated: false,
  });
  assert.equal(writes.length, 1, 'run uses the separate executor, not terminal input');
  ctl.destroy();
});

test('takeover: plain local and cmd panes never gain result execution', () => {
  const plain = { kind: 'local', encoding: null, modem: null, agentControl: null };
  const cmd = { kind: 'local', encoding: null, modem: null, agentControl: 'cmd' };
  const entries = new Map([['session_plain01', plain], ['session_cmd0001', cmd]]);
  const ctl = createAgentControl({
    getEntry: (id) => entries.get(id),
    entries: () => [...entries],
    canInspect: () => true,
    runResult: async () => ({ stdout: '', stderr: '', exitCode: 0, signal: null, truncated: false }),
  });
  ctl.syncSessions([
    { id: 'session_plain01', title: 'local', ready: true },
    { id: 'session_cmd0001', title: 'cmd', ready: true },
  ]);
  for (const row of ctl.list()) {
    assert.equal(row.canPropose, true);
    assert.equal(row.takeover, false);
    assert.equal(row.canExec, false);
    assert.equal(row.canRun, false);
    assert.equal(row.canProposeResult, false);
    assert.equal(ctl.inspect(row.id).ok, false);
  }
  ctl.destroy();
});

test('takeover: Serial pane accepts direct input and bounded response capture', async () => {
  const id = 'session_ser0001';
  const entry = {
    kind: 'serial', label: 'COM5 @ 115200-8N1', remote: null, encoding: null,
    modem: null, builtinSsh: false, sshStarting: false, agentControl: 'serial',
    serialEndpoint: 'COM5 @ 115200-8N1',
  };
  const entries = new Map([[id, entry]]);
  const writes = [];
  const calls = [];
  let granted = false;
  const ctl = createAgentControl({
    getEntry: (x) => entries.get(x),
    entries: () => [...entries],
    canInspect: () => granted,
    writeLine: (...args) => { writes.push(args); return true; },
    runResult: async (target, command) => {
      calls.push([target, command]);
      return { stdout: 'OK\r\n', stderr: '', exitCode: null, signal: null, truncated: false };
    },
  });
  ctl.syncSessions([{ id, title: 'COM5', ready: true }]);
  const row = ctl.list()[0];
  assert.equal(row.endpoint, 'COM5 @ 115200-8N1');
  assert.equal(row.canPropose, true);
  assert.equal(row.canProposeResult, false,
    'serial offers no reviewed out-of-band pwd result');
  assert.equal(row.takeover, false);
  assert.equal(ctl.exec(id, 'AT').ok, false);

  granted = true;
  assert.deepEqual(ctl.inspect(id), { ok: true, sessionId: id, connection: 'connected', upload: null });
  assert.equal(ctl.list()[0].takeover, true);
  assert.equal(ctl.list()[0].canExec, true);
  assert.equal(ctl.list()[0].canRun, true);
  assert.deepEqual(ctl.exec(id, 'AT+CGMR'), { ok: true, sessionId: id, status: 'sent' });
  assert.deepEqual(writes.map(([, text]) => text), ['AT+CGMR\r']);

  const started = ctl.proposeResult(id, 'AT+CGMR');
  assert.equal(started.ok, true);
  assert.equal(started.status, 'running');
  await waitTurn();
  assert.equal(calls.length, 1);
  assert.strictEqual(calls[0][0], entry);
  const fetched = ctl.result(started.id, started.receipt);
  assert.equal(fetched.status, 'completed');
  assert.deepEqual(fetched.result, {
    stdout: 'OK\r\n', stderr: '', exitCode: null, signal: null, truncated: false,
  });
  ctl.destroy();
});

test('takeover: serial run is refused while a modem owns the wire', async () => {
  const id = 'session_ser0002';
  const entry = {
    kind: 'serial', label: 'COM6 @ 9600-8N1', remote: null, encoding: null,
    modem: null, builtinSsh: false, sshStarting: false, agentControl: 'serial',
    serialEndpoint: 'COM6 @ 9600-8N1',
  };
  const entries = new Map([[id, entry]]);
  let granted = true;
  let ran = 0;
  const ctl = createAgentControl({
    getEntry: (x) => entries.get(x),
    entries: () => [...entries],
    canInspect: () => granted,
    writeLine: () => true,
    runResult: async () => { ran += 1; return { stdout: '', stderr: '', exitCode: null, signal: null, truncated: false }; },
  });
  ctl.syncSessions([{ id, title: 'COM6', ready: true }]);
  entry.modem = { busy: true };
  const row = ctl.list()[0];
  assert.equal(row.canPropose, false);
  assert.equal(row.canExec, false);
  assert.equal(row.canRun, false);
  assert.equal(ctl.exec(id, 'AT').ok, false);
  const denied = ctl.proposeResult(id, 'AT');
  assert.equal(denied.ok, false);
  entry.modem = null;
  assert.equal(ctl.list()[0].canRun, true);
  assert.equal(ran, 0);
  ctl.destroy();
});

test('takeover: abortRuns cancels an in-flight serial run but keeps the grant', async () => {
  const id = 'session_ser0003';
  const entry = {
    kind: 'serial', label: 'COM7 @ 9600-8N1', remote: null, encoding: null,
    modem: null, builtinSsh: false, sshStarting: false, agentControl: 'serial',
    serialEndpoint: 'COM7 @ 9600-8N1',
  };
  const entries = new Map([[id, entry]]);
  let granted = true;
  let abortedSignal;
  const ctl = createAgentControl({
    getEntry: (x) => entries.get(x),
    entries: () => [...entries],
    canInspect: () => granted,
    writeLine: () => true,
    runResult: (_e, _c, signal) => {
      abortedSignal = signal;
      return new Promise(() => {});
    },
  });
  ctl.syncSessions([{ id, title: 'COM7', ready: true }]);
  const started = ctl.proposeResult(id, 'AT');
  assert.equal(started.status, 'running');
  await waitTurn();
  ctl.abortRuns(id);
  assert.equal(abortedSignal.aborted, true);
  const st = ctl.status(started.id);
  assert.equal(st.status, 'canceled');
  assert.equal(ctl.result(started.id, started.receipt).ok, false);
  assert.equal(ctl.list()[0].takeover, true, 'grant survives for post-transfer runs');
  ctl.destroy();
});

test('takeover: stop aborts the run and wipes result access; start re-enables', async () => {
  let granted = true;
  let resolveRun;
  let abortedSignal;
  const { ctl } = makeController({
    canInspect: () => granted,
    runResult: (_e, _c, signal) => {
      abortedSignal = signal;
      return new Promise((resolve) => { resolveRun = resolve; });
    },
  });
  const started = ctl.proposeResult(sessionId, 'sleep 30');
  assert.equal(started.status, 'running');
  await waitTurn();
  ctl.revokeGrants(sessionId);
  assert.equal(abortedSignal.aborted, true);
  assert.equal(ctl.result(started.id, started.receipt).ok, false);
  // Late remote output after Stop can never be fetched or published.
  resolveRun({ stdout: 'late secret', stderr: '', exitCode: 0, signal: null, truncated: false });
  await waitTurn();
  granted = false;
  const denied = ctl.proposeResult(sessionId, 'id');
  assert.equal(denied.ok, false);
  ctl.destroy();
});
