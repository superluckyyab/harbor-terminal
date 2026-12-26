'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createAgentControl } = require('../../src/core/agent/control.cjs');

const sourceId = 'sourceaaaaaaaa';
const logsId = 'logsbbbbbbbbbb';

function setup({ grant = true, revokeDuringApps = false } = {}) {
  const source = {
    kind: 'ssh', builtinSsh: true, agentControl: 'ssh', sshStarting: false,
    remote: { host: 'host.example', user: 'user', port: 22 }, label: 'SSH host',
  };
  const feed = {
    state: () => ({ source: 'journal', status: null, paused: false, filter: {}, total: 3, buffered: 3, apps: [] }),
    setFilter: (filter) => ({ ok: true, filter }),
    setPaused: (paused) => ({ ok: true, paused }),
    query: (query) => [{ seq: 1, message: 'untrusted log output', ...query }],
  };
  const logs = {
    kind: 'logs', agentControl: 'logs', sourceId, sshStarting: false,
    remote: source.remote, label: 'Logs: host.example', logSession: feed,
  };
  const entries = new Map([[sourceId, source], [logsId, logs]]);
  const calls = [];
  const writes = [];
  const ctl = createAgentControl({
    getEntry: (id) => entries.get(id),
    entries: () => [...entries.entries()],
    locked: () => false,
    canInspect: (entry) => entry.takeover === true,
    writeLine: (...args) => { writes.push(args); return true; },
    runResult: async () => ({ stdout: '', stderr: '', exitCode: 0 }),
    logOpen: async (_entry, id) => { calls.push(['open', id]); return { ok: true, status: 'opening' }; },
    logApps: async (entry) => {
      calls.push(['apps', entry]);
      if (revokeDuringApps) entry.takeover = false;
      return { ok: true, apps: [{ app: 'sshd', count: 3 }] };
    },
    logFilter: async (entry, filter) => { calls.push(['filter', filter]); return { ok: true, filter: filter || {} }; },
    logPause: async (_entry, paused) => { calls.push(['pause', paused]); return { ok: true, paused }; },
    logRead: async (_entry, query) => { calls.push(['read', query]); return { ok: true, entries: [{ seq: 1 }] }; },
    logNotes: async (_entry, set) => { calls.push(['notes', set]); return { ok: true, rules: [] }; },
    logNotesEdit: async (_entry, operation) => { calls.push(['notes-edit', operation]); return { ok: true }; },
  });
  ctl.syncSessions([
    { id: sourceId, title: 'SSH host', ready: true },
    { id: logsId, title: 'Logs: host.example', ready: true },
  ]);
  source.takeover = grant;
  logs.takeover = grant;
  return { ctl, source, logs, calls, writes };
}

test('Log Viewer control is takeover-only, read-only, and listed with its source', async () => {
  const { ctl, source, logs, calls, writes } = setup();
  try {
    const rows = ctl.list();
    const sourceRow = rows.find((row) => row.id === sourceId);
    const logsRow = rows.find((row) => row.id === logsId);
    assert.equal(sourceRow.canRun, true);
    assert.equal(Object.hasOwn(sourceRow, 'sourceId'), false);
    assert.equal(logsRow.kind, 'logs');
    assert.equal(logsRow.sourceId, sourceId);
    assert.equal(logsRow.canPropose, false);
    assert.equal(logsRow.canExec, false);
    assert.equal(logsRow.canProposeResult, false);
    assert.equal(logsRow.canRun, false);
    assert.equal(ctl.exec(logsId, 'pwd').ok, false);
    assert.equal(ctl.proposeResult(logsId, 'pwd').ok, false);

    assert.deepEqual(await ctl.handle({ op: 'log-open', sessionId: sourceId }),
      { ok: true, status: 'opening' });
    assert.deepEqual(await ctl.handle({ op: 'log-apps', sessionId: logsId }),
      { ok: true, apps: [{ app: 'sshd', count: 3 }] });
    assert.deepEqual(await ctl.handle({ op: 'log-filter', sessionId: logsId, filter: {} }),
      { ok: true, filter: {} });
    assert.deepEqual(await ctl.handle({ op: 'log-pause', sessionId: logsId, paused: true }),
      { ok: true, paused: true });
    assert.deepEqual(await ctl.handle({ op: 'log-read', sessionId: logsId, query: { limit: 1 } }),
      { ok: true, entries: [{ seq: 1 }] });
    assert.deepEqual(await ctl.handle({ op: 'log-notes', sessionId: logsId }),
      { ok: true, rules: [] });
    assert.deepEqual(await ctl.handle({
      op: 'log-notes-edit', sessionId: logsId, operation: { op: 'builtin', enabled: false },
    }), { ok: true });
    assert.deepEqual(calls.map(([name]) => name),
      ['open', 'apps', 'filter', 'pause', 'read', 'notes', 'notes-edit']);
    assert.deepEqual(writes, []);
    assert.equal((await ctl.handle({ op: 'log-read', sessionId: logsId, unexpected: true })).ok, false);
  } finally {
    ctl.destroy();
  }
});

test('Log Viewer control denies missing grants and rechecks takeover after awaits', async () => {
  const denied = setup({ grant: false });
  try {
    assert.equal((await denied.ctl.handle({ op: 'log-apps', sessionId: logsId })).ok, false);
    assert.equal((await denied.ctl.handle({ op: 'log-open', sessionId: sourceId })).ok, false);
    assert.equal(denied.calls.length, 0);
  } finally {
    denied.ctl.destroy();
  }

  const revoked = setup({ revokeDuringApps: true });
  try {
    const result = await revoked.ctl.handle({ op: 'log-apps', sessionId: logsId });
    assert.deepEqual(result, { ok: false, error: 'takeover revoked' });
  } finally {
    revoked.ctl.destroy();
  }
});
