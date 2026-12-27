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
      inheritedEpoch, sudoSource = null, sudoOwner = null,
    }) => {
      created += 1;
      const session = feed();
      const entry = {
        id, webContentsId: ownerId, kind: 'logs', agentControl: 'logs',
        sourceId: linkedSourceId, remote: linkedSource.remote, pty: session, logSession: session,
        ...(inheritedEpoch === null ? {} : { agentInspectEpoch: inheritedEpoch }),
        ...(sudoSource !== null ? { sudoSource, sudoOwner } : {}),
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
    get created() { return created; },
  };
}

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
