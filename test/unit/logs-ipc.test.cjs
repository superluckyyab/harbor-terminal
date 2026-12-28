'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fsp = require('node:fs/promises');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const IPC = require('../../src/shared/ipc-channels.cjs');
const originalLoad = Module._load;
Module._load = function load(request, parent, isMain) {
  if (request === 'electron') return { app: {}, ipcMain: {}, shell: {} };
  return originalLoad.call(this, request, parent, isMain);
};
const { registerLogsIpc, MAX_AGENT_REPLY_BYTES } = require('../../src/main/ipc/logs.ipc.cjs');
Module._load = originalLoad;

const sourceId = 'sourceaaaaaaaa';
const logId = 'logsbbbbbbbbbb';
const ownerId = 4242;

function harness({ maxSessions = 10, userData = '/tmp/harbor-log-ipc-test' } = {}) {
  const handlers = new Map();
  const sessions = new Map();
  const sent = [];
  let epoch = 1;
  let owned = true;
  let locked = false;
  let focused = true;
  let created = 0;
  let offlinePath = null;
  let offlineCreated = null;
  const win = {
    webContents: { id: ownerId, send: (...args) => sent.push(args) },
    isDestroyed: () => false,
    isFocused: () => focused,
  };
  const ipcMain = { handle: (name, handler) => handlers.set(name, handler) };
  const feed = () => {
    const events = new EventEmitter();
    events.exited = false;
    events.state = () => ({ filter: {}, apps: [], source: 'journal', total: 0, buffered: 0 });
    events.setFilter = (filter) => ({ ok: true, filter });
    events.setPaused = (paused) => ({ ok: true, paused });
    events.ack = () => true;
    events.queryPage = () => ({
      entries: [{
        seq: 1, time: 1, app: 'daemon', unit: 'daemon.service', pid: '1', level: 3,
        message: 'x'.repeat(600),
      }],
      more: true,
    });
    events.query = () => events.queryPage().entries;
    events.kill = () => { events.exited = true; };
    return events;
  };
  const source = {
    id: sourceId, webContentsId: ownerId, kind: 'ssh', builtinSsh: true, sshStarting: false,
    pty: { openExec: async () => ({ destroy() {} }) },
    agentInspectEpoch: 1,
    remote: { host: 'fixture.example', user: 'test', port: 22 },
  };
  sessions.set(sourceId, source);
  const ipc = registerLogsIpc({
    ipcMain,
    app: { getPath: () => userData },
    shell: { openPath: async () => '', showItemInFolder() {} },
    isOwnFrame: () => owned,
    sessions,
    validateSessionId(id) {
      if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(id)) throw new Error('invalid session id');
    },
    maxSessions,
    getMainWindow: () => win,
    getScreenLock: () => ({ state: () => ({ locked }) }),
    isTakeover: (_id, entry) => entry.agentInspectEpoch === epoch,
    agentEpoch: () => epoch,
    getEndpoint: () => 'fixture:test@fixture.example:22',
    createEntry: async (id, linkedSourceId, linkedSource, {
      inheritedEpoch, sudoSource = null, sudoOwner = null, customCommand = null, defaultApp = '',
    }) => {
      created += 1;
      const session = feed();
      const entry = {
        id, webContentsId: ownerId, kind: 'logs', agentControl: 'logs',
        sourceId: linkedSourceId, remote: linkedSource.remote, pty: session, logSession: session,
        ...(inheritedEpoch === null ? {} : { agentInspectEpoch: inheritedEpoch }),
        ...(sudoSource !== null ? { sudoSource, sudoOwner } : {}),
        ...(customCommand !== null ? { customCommand, defaultApp } : {}),
      };
      sessions.set(id, entry);
      return entry;
    },
    pickOfflineFile: async () => offlinePath,
    createOfflineEntry: async (id, details) => {
      offlineCreated = details;
      const session = feed();
      const entry = {
        id, webContentsId: ownerId, kind: 'logs', agentControl: 'logs',
        sourceId: null, pty: session, logSession: session,
      };
      sessions.set(id, entry);
      return entry;
    },
  });
  const event = { sender: { id: ownerId, isFocused: () => focused } };
  const handler = (channel) => handlers.get(channel);
  return {
    ipc, sessions, sent, source, event, handler,
    setEpoch: (value) => { epoch = value; },
    setOwned: (value) => { owned = value; },
    setLocked: (value) => { locked = value; },
    setFocused: (value) => { focused = value; },
    setOfflinePath: (value) => { offlinePath = value; },
    get offlineCreated() { return offlineCreated; },
    get created() { return created; },
  };
}

test('custom log commands require a focused owner and never inherit takeover', async () => {
  const h = harness();
  try {
    const open = h.handler(IPC.LOG_OPEN_COMMAND);
    h.setFocused(false);
    await assert.rejects(open(h.event, logId, sourceId, 'tail app.log'), /focused/);
    h.setFocused(true);
    h.setLocked(true);
    await assert.rejects(open(h.event, logId, sourceId, 'tail app.log'), /Rejected/);
    h.setLocked(false);
    h.setOwned(false);
    await assert.rejects(open(h.event, logId, sourceId, 'tail app.log'), /Rejected/);
    h.setOwned(true);
    await assert.rejects(open(h.event, logId, sourceId, 'bad\ncommand'), /Invalid custom log command/);
    await assert.rejects(open(h.event, logId, sourceId, 'x'.repeat(4097)), /Invalid custom log command/);
    await assert.rejects(open(h.event, logId, sourceId, 'tail app.log', 'x'.repeat(65)),
      /Invalid default application name/);
    const result = await open(h.event, logId, sourceId, ' tail app.log | grep error ', ' app\u202e ');
    assert.equal(result.takeover, false);
    assert.equal(h.sessions.get(logId).customCommand, 'tail app.log | grep error');
    assert.equal(h.sessions.get(logId).defaultApp, 'app');
    assert.equal(h.sessions.get(logId).agentInspectEpoch, undefined);
  } finally { h.ipc.close(); }
});

test('offline picker issues sender-bound one-use tokens and never grants takeover', async () => {
  const h = harness();
  try {
    const pick = h.handler(IPC.LOG_PICK_OFFLINE);
    const open = h.handler(IPC.LOG_OPEN_OFFLINE);
    h.setFocused(false);
    await assert.rejects(pick(h.event), /focused/);
    h.setFocused(true);
    h.setOwned(false);
    await assert.rejects(pick(h.event), /Rejected/);
    h.setOwned(true);
    h.setLocked(true);
    await assert.rejects(pick(h.event), /Rejected/);
    h.setLocked(false);
    assert.deepEqual(await pick(h.event), { ok: false, canceled: true });
    h.setOfflinePath(path.join('/tmp', 'offline.log'));
    const picked = await pick(h.event);
    assert.equal(picked.name, 'offline.log');
    assert.equal(picked.filePath, undefined);
    await assert.rejects(open({ sender: { id: ownerId + 1 } }, logId, picked.token), /revoked or expired/);
    await assert.rejects(open(h.event, logId, picked.token), /revoked or expired/);
    const next = await pick(h.event);
    h.setLocked(true);
    await assert.rejects(open(h.event, logId, next.token), /Rejected/);
    h.setLocked(false);
    const result = await open(h.event, logId, next.token);
    assert.equal(result.takeover, false);
    assert.equal(result.sourceId, null);
    assert.deepEqual(h.offlineCreated, { filePath: path.join('/tmp', 'offline.log'), name: 'offline.log' });
    assert.equal(h.sessions.get(logId).agentInspectEpoch, undefined);
    await assert.rejects(open(h.event, 'logscccccccccc', next.token), /revoked or expired/);
  } finally { h.ipc.close(); }
});

test('note set rename is focused renderer-only IPC and respects ownership and screen lock', async (t) => {
  const userData = await fsp.mkdtemp(path.join(os.tmpdir(), 'harbor-log-rename-ipc-'));
  const h = harness({ userData });
  t.after(async () => {
    h.ipc.close();
    await fsp.rm(userData, { recursive: true, force: true });
  });
  const opened = await h.handler(IPC.LOG_OPEN)(h.event, logId, sourceId);
  assert.equal(opened.ok, true);
  const entry = h.sessions.get(logId);
  const edit = h.handler(IPC.LOG_NOTES_EDIT);
  await edit(h.event, logId, { op: 'set-create', name: 'renderer-set' });
  await edit(h.event, logId, { op: 'set-use', name: 'renderer-set' });
  const rename = h.handler(IPC.LOG_NOTES_RENAME_SET);

  await assert.rejects(rename({ sender: { id: ownerId + 1, isFocused: () => true } },
    logId, 'renderer-set', 'renamed'), /Rejected sender/);
  h.setFocused(false);
  await assert.rejects(rename(h.event, logId, 'renderer-set', 'renamed'), /focused/);
  h.setFocused(true);
  h.setLocked(true);
  await assert.rejects(rename(h.event, logId, 'renderer-set', 'renamed'), /Rejected/);
  h.setLocked(false);
  h.setOwned(false);
  await assert.rejects(rename(h.event, logId, 'renderer-set', 'renamed'), /Rejected/);
  h.setOwned(true);

  await assert.rejects(h.ipc.agentNotesEdit(entry, {
    op: 'set-rename', name: 'renderer-set', newName: 'agent-set',
  }), /unsupported notes operation/);
  const result = await rename(h.event, logId, 'renderer-set', 'renamed');
  assert.deepEqual(result, { ok: true, name: 'renamed' });
  const state = await h.handler(IPC.LOG_NOTES_STATE)(h.event, logId);
  assert.equal(state.activeSet, 'renamed');
  assert.equal(state.sets.some((set) => set.name === 'renderer-set'), false);
  assert.equal(state.sets.some((set) => set.name === 'renamed'), true);
});

test('sudo logs require a focused owner and fixed source; never inherit a dsh ticket', async () => {
  const h = harness();
  try {
    const open = h.handler(IPC.LOG_OPEN_SUDO);
    h.setFocused(false);
    await assert.rejects(open(h.event, logId, sourceId, 'journal'), /focused/);
    h.setFocused(true);
    h.setLocked(true);
    await assert.rejects(open(h.event, logId, sourceId, 'journal'), /Rejected/);
    h.setLocked(false);
    await assert.rejects(open(h.event, logId, sourceId, 'journal; id'), /Invalid/);
    h.setOwned(false);
    await assert.rejects(open(h.event, logId, sourceId, 'journal'), /Rejected/);
    h.setOwned(true);
    assert.equal(h.created, 0);
    const opened = await open(h.event, logId, sourceId, 'journal');
    assert.equal(opened.takeover, false);
    assert.equal(h.sessions.get(logId).sudoSource, 'journal');
    assert.equal(h.sessions.get(logId).sudoOwner, h.event);
  } finally { h.ipc.close(); }
});

test('Log open ticket is source-bound, one-use, and inherits only its epoch', async () => {
  const h = harness();
  try {
    assert.deepEqual(h.ipc.requestOpen(h.source, sourceId), { ok: true, status: 'opening' });
    const request = h.sent.find(([channel]) => channel === IPC.LOG_OPEN_REQUEST);
    assert.equal(request[1], sourceId);
    assert.match(request[2], /^[A-Za-z0-9_-]{32}$/);
    const opened = await h.handler(IPC.LOG_OPEN)(h.event, logId, sourceId, request[2]);
    assert.equal(opened.ok, true);
    assert.equal(opened.takeover, true);
    assert.equal(h.sessions.get(logId).agentInspectEpoch, 1);
    assert.equal(h.created, 1);
    await assert.rejects(h.handler(IPC.LOG_OPEN)(h.event, 'logscccccccccc', sourceId, request[2]),
      /revoked or expired/);
    assert.equal(h.created, 1, 'a consumed ticket cannot open another feed');

    const next = h.ipc.requestOpen(h.source, sourceId);
    const nextToken = h.sent.filter(([channel]) => channel === IPC.LOG_OPEN_REQUEST).at(-1)[2];
    h.setEpoch(2);
    await assert.rejects(h.handler(IPC.LOG_OPEN)(h.event, 'logsdddddddddd', sourceId, nextToken),
      /revoked or expired/);
    assert.equal(next.ok, true);
    assert.equal(h.created, 1, 'revoked epochs cannot create a feed');
  } finally {
    h.ipc.close();
  }
});

test('Log IPC enforces frame ownership, exact session owner, lock, and session limit', async () => {
  const h = harness({ maxSessions: 2 });
  try {
    h.setOwned(false);
    await assert.rejects(h.handler(IPC.LOG_OPEN)(h.event, logId, sourceId), /Rejected sender/);
    assert.equal(h.created, 0);
    h.setOwned(true);
    h.setLocked(true);
    assert.deepEqual(h.ipc.requestOpen(h.source, sourceId),
      { ok: false, error: 'source takeover was revoked' });
    h.setLocked(false);
    h.source.agentInspectEpoch = 2;
    h.setEpoch(2);
    const opened = await h.handler(IPC.LOG_OPEN)(h.event, logId, sourceId);
    assert.equal(opened.takeover, false, 'user-opened feeds do not inherit a takeover');
    assert.equal(h.handler(IPC.LOG_ACK)({ sender: { id: ownerId + 1 } }, logId, 1), false);
    assert.equal(h.handler(IPC.LOG_ACK)(h.event, logId, 1), true);
    assert.equal(h.handler(IPC.LOG_FILTER)(h.event, logId, { apps: ['sshd'] }).ok, true);
    assert.equal(h.handler(IPC.LOG_PAUSE)(h.event, logId, true).ok, true);
    assert.equal(h.handler(IPC.LOG_FILTER)(h.event, 'otherid1', {}).ok, false);
    await assert.rejects(h.handler(IPC.LOG_OPEN)(h.event, 'logseeeeeeeeee', sourceId),
      /limit reached/);
  } finally {
    h.ipc.close();
  }
});

test('agent log reads expose paging/truncation and note writes recheck takeover at commit', async (t) => {
  const userData = await fsp.mkdtemp(path.join(os.tmpdir(), 'harbor-log-ipc-'));
  const h = harness({ userData });
  t.after(async () => {
    h.ipc.close();
    await fsp.rm(userData, { recursive: true, force: true });
  });
  const opened = await h.handler(IPC.LOG_OPEN)(h.event, logId, sourceId);
  assert.equal(opened.takeover, false);
  const entry = h.sessions.get(logId);
  const userEdit = await h.handler(IPC.LOG_NOTES_EDIT)(h.event, logId,
    { op: 'set-create', name: 'manual-edit' });
  assert.equal(userEdit.ok, true, 'user note editing does not require dsh takeover');

  const page = await h.ipc.agentRead(entry, { limit: 1 });
  assert.equal(page.more, true);
  assert.equal(page.entries.length, 1);
  assert.equal(page.entries[0].message.length, 500);
  assert.equal(page.entries[0].messageTruncated, true);
  assert.equal(page.continueBefore, 1);
  entry.logSession.queryPage = () => ({
    entries: Array.from({ length: 100 }, (_, index) => ({
      seq: index + 1, time: index, app: 'daemon', unit: 'daemon.service',
      pid: '1', level: 3, message: 'x'.repeat(600),
    })),
    more: false,
  });
  const bounded = await h.ipc.agentRead(entry, { limit: 100 });
  assert.ok(Buffer.byteLength(JSON.stringify(bounded)) <= MAX_AGENT_REPLY_BYTES);
  assert.equal(bounded.truncated, true);
  assert.equal(bounded.more, true);
  assert.equal(bounded.continueBefore, bounded.entries[0].seq);

  entry.agentInspectEpoch = 1;
  const pending = h.ipc.agentNotesEdit(entry, { op: 'set-create', name: 'revoked-edit' });
  h.setEpoch(2);
  await assert.rejects(pending, /Log notes edit was revoked/);
  await assert.rejects(
    fsp.access(path.join(userData, 'log-notes', 'revoked-edit.json')),
    /ENOENT/,
  );
});
