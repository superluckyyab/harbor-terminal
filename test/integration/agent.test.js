// Agent control/bridge/CLI coverage: unit-level review and direct-execution
// rules with injected fakes, a real AF_UNIX socket bridge round-trip, legacy
// audit-helper file tests, and the standalone CLI over execFile. No Electron,
// no PTY.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const net = require('node:net');
const path = require('node:path');
const os = require('node:os');
const { execFile, spawn } = require('node:child_process');
const { promisify } = require('node:util');
const { createAgentControl, validCommand } = require('../../src/core/agent/control.cjs');
const { startAgentBridge } = require('../../src/core/agent/bridge.cjs');
const {
  readConnectionFile, discoverResponding, parseArgs, proposalIsValid,
  primaryDiagnosticCode, diagnosticCode, runningUnderElectron,
} = require('../../src/core/agent/index.cjs');
const { appendAudit, readAudit } = require('../../src/core/agent/audit.cjs');
const { createHighlightStore } = require('../../src/core/terminal/highlight-store.cjs');
const { handleHighlightRequest } = require('../../src/core/agent/highlight-request.cjs');

const execFileP = promisify(execFile);
const execFileStdin = (args, input) => new Promise((resolve, reject) => {
  const child = execFile(process.execPath, args, (err, stdout, stderr) => {
    if (err) reject(Object.assign(err, { stdout, stderr }));
    else resolve({ stdout, stderr });
  });
  child.stdin.end(input);
});
const CLI = path.join(__dirname, '..', '..', 'src', 'core', 'agent', 'index.cjs');
const mkTmp = () => fsp.mkdtemp(path.join(os.tmpdir(), 'harbor-agent-test-'));

function startMcpClient(connectionFile) {
  const child = spawn(process.execPath, [CLI, '--connection', connectionFile, 'mcp'], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const messages = [];
  const pending = new Map();
  let buffer = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (text) => {
    buffer += text;
    while (true) {
      const end = buffer.indexOf('\n');
      if (end < 0) break;
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      const message = JSON.parse(line);
      messages.push(message);
      const receive = pending.get(message.id);
      if (receive) {
        pending.delete(message.id);
        receive(message);
      }
    }
  });
  child.stderr.setEncoding('utf8').on('data', (text) => { stderr += text; });
  child.on('exit', () => {
    for (const [id, receive] of pending) {
      pending.delete(id);
      receive(new Error(`MCP server exited: ${stderr}`));
    }
  });
  const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);
  const request = (message, timeoutMs = 5000) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(message.id);
      reject(new Error(`Timed out waiting for MCP response ${message.id}: ${stderr}`));
    }, timeoutMs);
    pending.set(message.id, (reply) => {
      clearTimeout(timer);
      if (reply instanceof Error) reject(reply);
      else resolve(reply);
    });
    send(message);
  });
  const exited = new Promise((resolve) => child.once('exit', resolve));
  return {
    child, messages, send, request,
    notify: (message) => send(message),
    async close() {
      if (child.exitCode === null) child.kill();
      await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 1000))]);
    },
  };
}

const sid = (n) => `sess${n}aaaaaaaa`; // >=8 chars, id-legal
const liveEntry = (over = {}) => ({
  kind: 'local', label: 'local shell', remote: null, encoding: null,
  modem: null, builtinSsh: false, sshStarting: false, ...over,
});

// Wired control with fakes; exposes the writes for assertions.
function harness({ entries = {}, writes = [], locked = false, expiryMs,
    canInspect = () => false, getUpload = () => null, runResult = null,
    quickBarAccess = () => false,
    quickBarRequest = () => ({ ok: false, error: 'Quick Commands access is unavailable' }),
    highlightAccess = () => false,
    highlightRequest = () => ({ ok: false, error: 'Highlight rule access is unavailable' }),
    logOpen, logApps, logFilter, logPause, logRead, logNotes, logNotesEdit } = {}) {
  const map = new Map(Object.entries(entries));
  const ctl = createAgentControl({
    getEntry: (id) => map.get(id),
    canInspect, getUpload,
    entries: () => [...map.entries()],
    locked: () => locked,
    writeLine: (entry, text) => { writes.push([entry, text]); return true; },
    runResult,
    quickBarAccess,
    quickBarRequest,
    highlightAccess,
    highlightRequest,
    logOpen, logApps, logFilter, logPause, logRead, logNotes, logNotesEdit,
    expiryMs,
    now: () => 1700000000000,
  });
  return { ctl, map, writes };
}

const ready = (ctl, ids) => ctl.syncSessions(ids.map((id) => ({ id, title: `Tab ${id}`, ready: true })));

test('validCommand: rejects controls, bidi, surrogates, oversized, blank; keeps whitespace/Unicode', () => {
  assert.equal(validCommand('ls -la'), true);
  assert.equal(validCommand('  spaced  cmd  '), true); // preserved verbatim
  assert.equal(validCommand('echo "héllo wörld" && éè'), true);
  for (const bad of ['', '   ', 'a\nb', 'a\rb', 'a\rb\nc', 'tab\there',
    'esc\x1b[31m', 'bidi\u202e', 'para\u2029x', 'x'.repeat(4097), '\ud800lone',
    'nul\x00byte']) {
    assert.equal(validCommand(bad), false, JSON.stringify(bad));
  }
  assert.equal(validCommand('x'.repeat(4096)), true);
});

test('list: only primitive safe fields, no request/credential paths', () => {
  const entries = {
    [sid(1)]: liveEntry(),
    [sid(2)]: liveEntry({ kind: 'ssh', builtinSsh: true,
      remote: { user: 'u', host: 'fe80::1', port: 2222 } }),
    [sid(3)]: liveEntry({ kind: 'sftp' }),               // unsupported → listed false
    [sid(4)]: liveEntry({ kind: 'ssh' }),                // System OpenSSH → false
    [sid(5)]: liveEntry({ kind: 'tunnel' }),
    [sid(6)]: liveEntry({ kind: 'ssh', builtinSsh: true, sshStarting: true }), // pre-login
    [sid(7)]: liveEntry({ kind: 'serial', agentControl: 'serial',
      serialEndpoint: 'COM5 @ 115200-8N1', label: null }),
  };
  const { ctl } = harness({ entries });
  ready(ctl, Object.keys(entries));
  const rows = ctl.list();
  assert.equal(rows.length, 7);
  for (const r of rows) {
    assert.deepEqual(Object.keys(r).sort(), ['canExec', 'canInspect', 'canPropose', 'canProposeResult', 'canRun', 'endpoint', 'id', 'kind', 'takeover', 'title']);
  }
  const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
  assert.equal(byId[sid(1)].canPropose, true);
  assert.equal(byId[sid(2)].canPropose, true);
  assert.equal(byId[sid(2)].endpoint, 'u@[fe80::1]:2222');
  assert.equal(byId[sid(7)].canPropose, true);
  assert.equal(byId[sid(7)].endpoint, 'COM5 @ 115200-8N1');
  assert.equal(byId[sid(7)].canProposeResult, false,
    'serial has no separate exec channel for a reviewed pwd result');
  for (const k of [sid(3), sid(4), sid(5), sid(6)]) {
    assert.equal(byId[k].canPropose, false, k);
  }
});

test('propose never writes; wrong/unsupported/disconnected targets rejected', () => {
  const { ctl, map, writes } = harness();
  map.set(sid(1), liveEntry());
  ready(ctl, [sid(1)]);
  const r = ctl.propose(sid(1), 'pwd');
  assert.equal(r.ok, true);
  assert.equal(r.status, 'pending');
  assert.equal(writes.length, 0, 'propose must never write');
  assert.equal(ctl.propose('nosuchid!', 'pwd').ok, false);
  assert.equal(ctl.propose(sid(9), 'pwd').ok, false);        // unknown
  assert.equal(ctl.propose(sid(1), 'a\nb').ok, false);       // multiline
  assert.equal(ctl.propose(sid(1), '   ').ok, false);        // blank
  map.delete(sid(1));                                        // disconnect
  assert.equal(ctl.propose(sid(1), 'pwd').ok, false);
  ctl.destroy();
});

test('proposal status preserves pinned session attribution', () => {
  const { ctl, map } = harness();
  map.set(sid(1), liveEntry());
  ready(ctl, [sid(1)]);
  const proposal = ctl.propose(sid(1), 'pwd');
  assert.equal(ctl.status(proposal.id).sessionId, sid(1));
  ctl.destroy();
});

test('propose respects locked, busy modem, and unreadiness', () => {
  const { ctl, map } = harness({ locked: false });
  map.set(sid(1), liveEntry());
  // No ready sync yet → not proposable even though live.
  assert.equal(ctl.propose(sid(1), 'pwd').ok, false);
  ready(ctl, [sid(1)]);
  assert.equal(ctl.propose(sid(1), 'pwd').ok, true);
  map.get(sid(1)).modem = { busy: true };
  assert.equal(ctl.propose(sid(1), 'pwd').ok, false);
  map.get(sid(1)).modem = null;
  const { ctl: lockedCtl, map: lmap } = harness({ locked: true });
  lmap.set(sid(1), liveEntry());
  lockedCtl.syncSessions([{ id: sid(1), title: 't', ready: true }]);
  assert.equal(lockedCtl.propose(sid(1), 'pwd').ok, false);
  ctl.destroy(); lockedCtl.destroy();
});

test('review approve: exactly one command+CR, sent status, no persistence', async () => {
  const { ctl, map, writes } = harness();
  const entry = liveEntry();
  map.set(sid(1), entry);
  ready(ctl, [sid(1)]);
  const p = ctl.propose(sid(1), 'echo hi');
  const r = ctl.review(p.id, 'approve');
  assert.equal(r.ok, true);
  assert.equal(r.status, 'sent');
  // No audit/persistence keys leak into the reply.
  for (const k of Object.keys(r)) {
    assert.ok(!/audit|command|output|history/i.test(k), `unexpected key ${k}`);
  }
  assert.equal(writes.length, 1);
  assert.equal(writes[0][0], entry, 'writer pinned to the exact entry object');
  assert.equal(writes[0][1], 'echo hi\r');
  // status reports the bounded RAM outcome only.
  const st = ctl.status(p.id);
  assert.equal(st.ok, true);
  assert.equal(st.status, 'sent');
  for (const k of Object.keys(st)) {
    assert.ok(!/audit|command|output|history/i.test(k), `unexpected status key ${k}`);
  }
  // Repeat review is blocked — a double click can never replay.
  assert.equal(ctl.review(p.id, 'approve').ok, false);
  assert.equal(ctl.review(p.id, 'reject').ok, false);
  assert.equal(writes.length, 1);
  ctl.destroy();
});

test('write false → not-sent; write throw → delivery-unknown; no persistence', () => {
  const map = new Map([[sid(1), liveEntry()]]);
  const modes = [() => false, () => { throw new Error('pty gone'); }];
  const statuses = [];
  for (const mode of modes) {
    const ctl = createAgentControl({
      getEntry: (id) => map.get(id),
      entries: () => [...map.entries()],
      writeLine: mode,
      now: () => 2,
    });
    ctl.syncSessions([{ id: sid(1), title: 't', ready: true }]);
    const p = ctl.propose(sid(1), 'whoami');
    const r = ctl.review(p.id, 'approve');
    statuses.push(r.status);
    ctl.destroy();
  }
  assert.deepEqual(statuses, ['not-sent', 'delivery-unknown']);
});

test('reentrant review cannot double-write', () => {
  const map = new Map([[sid(1), liveEntry()]]);
  let inner = null;
  const writes = [];
  const ctl = createAgentControl({
    getEntry: (id) => map.get(id),
    entries: () => [...map.entries()],
    writeLine: (entry, text) => {
      writes.push(text);
      if (inner === null) inner = ctl.review(p.id, 'approve'); // re-enter mid-write
      return true;
    },
    now: () => 5,
  });
  ctl.syncSessions([{ id: sid(1), title: 't', ready: true }]);
  const p = ctl.propose(sid(1), 'pwd');
  const r = ctl.review(p.id, 'approve');
  assert.equal(r.status, 'sent');
  assert.equal(inner.ok, false, 'reentrant review refused');
  assert.equal(writes.length, 1, 'exactly one wire write');
  ctl.destroy();
});

test('replaced entry object for the same id is target-closed, never written', () => {
  const { ctl, map, writes } = harness();
  map.set(sid(1), liveEntry());
  ready(ctl, [sid(1)]);
  const p = ctl.propose(sid(1), 'pwd');
  map.set(sid(1), liveEntry()); // session recycled under the same id
  const r = ctl.review(p.id, 'approve');
  assert.equal(r.status, 'target-closed');
  assert.equal(writes.length, 0);
  ctl.destroy();
});

test('dropSession + reject discard pending without writing', () => {
  const { ctl, map, writes } = harness();
  map.set(sid(1), liveEntry());
  map.set(sid(2), liveEntry());
  ready(ctl, [sid(1), sid(2)]);
  const a = ctl.propose(sid(1), 'a');
  const b = ctl.propose(sid(2), 'b');
  ctl.dropSession(sid(1));
  assert.equal(ctl.status(a.id).status, 'target-closed');
  const rj = ctl.review(b.id, 'reject');
  assert.equal(rj.status, 'rejected');
  assert.equal(ctl.status(b.id).status, 'rejected');
  assert.equal(writes.length, 0);
  assert.equal(ctl.review(b.id, 'approve').ok, false); // can't resurrect a rejection
  ctl.destroy();
});

test('pending cap and per-proposal expiry', async () => {
  const { ctl, map } = harness({ expiryMs: 30 });
  map.set(sid(1), liveEntry());
  ready(ctl, [sid(1)]);
  for (let i = 0; i < 24; i += 1) assert.equal(ctl.propose(sid(1), `c${i}`).ok, true);
  assert.equal(ctl.propose(sid(1), 'x').ok, false); // cap
  const p = ctl.propose(sid(1).slice(0, 8) + 'bbbbb' === sid(1) ? 'z' : 'z'); // still capped
  assert.equal(p.ok, false);
  const fast = ctl.propose(sid(1), 'y'); // capped too
  assert.equal(fast.ok, false);
  // expiry: reuse a second control with room.
  ctl.destroy();
  const { ctl: ctl2, map: m2 } = harness({ expiryMs: 30 });
  m2.set(sid(1), liveEntry());
  ctl2.syncSessions([{ id: sid(1), title: 't', ready: true }]);
  const e = ctl2.propose(sid(1), 'later');
  assert.equal(ctl2.status(e.id).status, 'pending');
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(ctl2.status(e.id).status, 'expired');
  ctl2.destroy();
});

test('handle(): privileged renderer operations are never external operations', () => {
  const { ctl } = harness();
  for (const op of ['approve', 'write', 'read', 'review', 'close']) {
    assert.equal(ctl.handle({ op }).ok, false, op);
  }
  assert.equal(ctl.handle(null).ok, false);
  ctl.destroy();
});

test('Quick Commands dsh CLI requires grant and connected takeover, validates edits, and never writes terminals', async (t) => {
  const { validateQuickBarAgentRequest, listQuickBarAgent, applyQuickBarAgentEdit } =
    await import('../../src/renderer/quickbar-agent.mjs');
  const { makeCommand, makeGroup } = await import('../../src/renderer/quickbar.mjs');
  const group = makeGroup('Network');
  group.commands.push(makeCommand({
    label: 'Route', text: 'ip route add {{route=10.0.0.0/24}} dev {{dev=eth0}}',
    appendEnter: true, template: true, scope: 'linux',
  }));
  let saved = {
    version: 1, groups: [group],
    prefs: { multi: false, groupTitle: true, alpha: false },
  };
  let granted = false;
  const ssh = liveEntry({
    kind: 'ssh', builtinSsh: true, agentControl: 'ssh', takeover: true,
    remote: { user: 'u', host: 'host', port: 22 },
  });
  const noTakeover = liveEntry({
    kind: 'ssh', builtinSsh: true, agentControl: 'ssh',
    remote: { user: 'u', host: 'other', port: 22 },
  });
  const { ctl, map, writes } = harness({
    entries: { [sid(7)]: ssh, [sid(8)]: noTakeover },
    canInspect: (entry) => entry.takeover === true,
    quickBarAccess: () => granted,
    quickBarRequest: async (request) => {
      const clean = validateQuickBarAgentRequest(request);
      if (clean.op === 'quick-list') return listQuickBarAgent(saved, clean);
      const edit = applyQuickBarAgentEdit(saved, clean.operation);
      saved = edit.state;
      return { ok: true, result: edit.result, commandCount: saved.groups.reduce((n, g) => n + g.commands.length, 0) };
    },
  });
  ready(ctl, [sid(7), sid(8)]);
  const dir = await mkTmp();
  const bridge = await startAgentBridge({
    tmpDir: dir,
    onRequest: (request) => ctl.handle(request),
  });
  t.after(async () => { ctl.destroy(); await bridge.stop(); });
  const run = (...args) => execFileP(process.execPath,
    [CLI, '--connection', bridge.connectionFile, ...args]);
  const runStdin = (args, input) => execFileStdin(
    [CLI, '--connection', bridge.connectionFile, ...args], input);

  await assert.rejects(run('quick-list', sid(7)), (error) => {
    assert.match(error.stdout, /access is disabled/);
    return true;
  });
  granted = true;
  await assert.rejects(run('quick-list', sid(8)), (error) => {
    assert.match(error.stdout, /connected takeover/);
    return true;
  });
  const summary = JSON.parse((await run('quick-list', sid(7))).stdout);
  assert.equal(summary.groups[0].commands[0].text, undefined);
  const groupSummary = JSON.parse((await run('quick-list', sid(7), '--group', group.id)).stdout);
  assert.equal(groupSummary.groups.length, 1);
  assert.equal(groupSummary.groups[0].id, group.id);
  const detail = JSON.parse((await run('quick-list', sid(7), '--command', group.commands[0].id)).stdout);
  assert.equal(detail.command.text, group.commands[0].text);
  assert.equal(detail.command.template, true);

  const update = JSON.stringify({
    op: 'command-update', commandId: group.commands[0].id,
    fields: { text: 'ip route add {{route}} dev {{dev=ens33}}', template: true },
  });
  const edited = JSON.parse((await runStdin(['quick-edit', sid(7), '--stdin'], update)).stdout);
  assert.equal(edited.ok, true);
  assert.equal(saved.groups[0].commands[0].id, group.commands[0].id);
  assert.equal(saved.groups[0].commands[0].text, 'ip route add {{route}} dev {{dev=ens33}}');
  await assert.rejects(runStdin(['quick-edit', sid(7), '--stdin'],
    JSON.stringify({ op: 'command-update', commandId: group.commands[0].id, fields: { template: 1 } })));
  assert.equal(saved.groups[0].commands[0].template, true, 'invalid edits leave saved state unchanged');
  assert.equal(writes.length, 0, 'Quick Commands editing never sends terminal input');
  await assert.rejects(run('quick-list', sid(7), '--group', 'bad/../id'));
});

test('highlight CLI uses the real store, requires grant and takeover, and never writes terminals', async (t) => {
  let granted = false;
  const dir = await mkTmp();
  const store = createHighlightStore({ dir: path.join(dir, 'highlight') });
  const owned = liveEntry({
    kind: 'ssh', builtinSsh: true, agentControl: 'ssh', takeover: true,
    remote: { user: 'u', host: 'host', port: 22 },
  });
  const noTakeover = liveEntry({
    kind: 'ssh', builtinSsh: true, agentControl: 'ssh',
    remote: { user: 'u', host: 'other', port: 22 },
  });
  const writes = [];
  const { ctl } = harness({
    entries: { [sid(21)]: owned, [sid(22)]: noTakeover },
    canInspect: (entry) => entry.takeover === true,
    highlightAccess: () => granted,
    highlightRequest: (request) => handleHighlightRequest(store, request),
    writes,
  });
  ready(ctl, [sid(21), sid(22)]);
  const bridge = await startAgentBridge({ tmpDir: dir, onRequest: (request) => ctl.handle(request) });
  t.after(async () => { store.close(); ctl.destroy(); await bridge.stop(); });
  const run = (...args) => execFileP(process.execPath,
    [CLI, '--connection', bridge.connectionFile, ...args]).catch((error) => {
    error.message += `\nstdout=${error.stdout}\nstderr=${error.stderr}`;
    throw error;
  });
  const runStdin = (args, input) => execFileStdin(
    [CLI, '--connection', bridge.connectionFile, ...args], input);
  const rejectedWith = (pattern) => (error) => {
    assert.match(`${error.stdout || ''}\n${error.stderr || ''}`, pattern);
    assert.equal(error.code, 1);
    return true;
  };

  await assert.rejects(run('highlight-list', sid(21)), rejectedWith(/access is disabled/));
  granted = true;
  await assert.rejects(run('highlight-list', sid(22)), rejectedWith(/connected takeover/));
  const listed = JSON.parse((await run('highlight-list', sid(21))).stdout);
  assert.equal(listed.ok, true);
  assert.ok(listed.rules.some((rule) => rule.id === 'timestamp-iso'));
  const detail = JSON.parse((await run('highlight-list', sid(21), '--rule', 'timestamp-iso')).stdout);
  assert.equal(detail.rules[0].id, 'timestamp-iso');
  assert.equal(typeof detail.rules[0].pattern, 'string');
  await assert.rejects(run('highlight-list', sid(21), '--rule', 'no-such-rule'),
    rejectedWith(/no highlight rule has that id/));
  const added = JSON.parse((await runStdin(['highlight-edit', sid(21), '--stdin'],
    JSON.stringify({ op: 'rule-add', rule: { pattern: 'CUSTOM', fg: 'cyan' } }))).stdout);
  assert.equal(added.ok, true);
  const id = added.rule.id;
  const updated = JSON.parse((await runStdin(['highlight-edit', sid(21), '--stdin'],
    JSON.stringify({ op: 'rule-update', ruleId: id, fields: { pattern: 'UPDATED' } }))).stdout);
  assert.equal(updated.rule.pattern, 'UPDATED');
  await assert.rejects(runStdin(['highlight-edit', sid(21), '--stdin'],
    JSON.stringify({ op: 'rule-update', ruleId: 'timestamp-iso', fields: { enabled: false } })),
  rejectedWith(/built-in rules are read-only for dsh/));
  await assert.rejects(runStdin(['highlight-edit', sid(21), '--stdin'],
    JSON.stringify({ op: 'rule-add', rule: { pattern: 'HIGH', fg: 'red', priority: 50 } })),
  rejectedWith(/priority must be from 0 to 49/));
  const removed = JSON.parse((await runStdin(['highlight-edit', sid(21), '--stdin'],
    JSON.stringify({ op: 'rule-remove', ruleId: id }))).stdout);
  assert.equal(removed.ok, true);
  assert.equal(writes.length, 0);
});

// ---------- legacy audit-helper file tests (agent-audit.cjs is no longer
// wired into the control path; these cover the retained pure helpers only) ----------

test('legacy audit helper: persists Unicode, skips torn lines, reload merges outcome', async () => {
  const dir = await mkTmp();
  const auditPath = path.join(dir, 'agent-audit.v1.jsonl');
  const rec = {
    v: 1, type: 'dispatch', id: 'req-1', at: new Date(1).toISOString(),
    session: { id: 's', title: 'Täb ünïcode 标签', kind: 'local', endpoint: '' },
    command: 'echo "héllo" && éè', state: 'dispatching',
  };
  appendAudit(auditPath, rec);
  appendAudit(auditPath, { v: 1, type: 'outcome', id: 'req-1', at: new Date(2).toISOString(), status: 'sent' });
  appendAudit(auditPath, { ...rec, id: 'req-2' }); // no outcome → unconfirmed
  fs.appendFileSync(auditPath, '{"v":1,"type":"dispatch","id":"torn','utf8'); // torn tail
  appendAudit(auditPath, { ...rec, id: 'req-3' });
  appendAudit(auditPath, { v: 1, type: 'outcome', id: 'req-3', status: 'sent' });
  const rows = await readAudit(auditPath);
  assert.equal(rows.length, 3);
  assert.equal(rows[0].id, 'req-1');
  assert.equal(rows[0].status, 'sent');
  assert.equal(rows[0].command, 'echo "héllo" && éè');
  assert.equal(rows[0].session.title, 'Täb ünïcode 标签');
  assert.equal(rows[1].status, 'delivery-unknown');
  assert.equal(rows[2].id, 'req-3');
  assert.equal(rows[2].status, 'sent');
});

// ---------- real bridge socket (POSIX AF_UNIX) ----------

if (process.platform !== 'win32') {
  test('bridge: token gate, op allowlist, framing/limit, teardown', async (t) => {
    const dir = await mkTmp();
    const seen = [];
    const bridge = await startAgentBridge({
      tmpDir: dir,
      onRequest: (req) => {
        seen.push(req.op);
        if (req.op === 'list') return { ok: true, sessions: [] };
        return { ok: false, error: 'unsupported operation' };
      },
    });
    t.after(() => bridge.stop());
    const call = (payload) => new Promise((resolve, reject) => {
      const s = net.createConnection(bridge.endpoint);
      let buf = '';
      s.on('connect', () => s.write(typeof payload === 'string' ? payload : `${JSON.stringify(payload)}\n`));
      s.on('data', (d) => { buf += d.toString('utf8'); });
      s.on('close', () => { try { resolve(JSON.parse(buf.trim())); } catch (e) { reject(new Error(`no reply: ${buf.slice(0, 80)}`)); } });
      s.on('error', reject);
    });
    const { token } = await readConnectionFile(bridge.connectionFile);
    const good = await call({ v: 1, token, op: 'list' });
    assert.equal(good.ok, true);
    const bad = await call({ v: 1, token: 'wrong', op: 'list' });
    assert.equal(bad.ok, false);
    assert.equal(bad.error, 'unauthorized');
    assert.deepEqual(seen, ['list'], 'bad token must not reach the handler');
    const line = JSON.stringify({ v: 1, token, op: 'list' }) + '\n';
    assert.equal((await call(line + line)).ok, false);
    assert.deepEqual(seen, ['list'], 'co-buffered trailing frames must not dispatch');
    const appr = await call({ v: 1, token, op: 'approve', id: 'x' });
    assert.equal(appr.ok, false, 'approve can never be a bridge op');
    const big = await call('x'.repeat(20 * 1024) + '\n');
    assert.equal(big.ok, false);
    // descriptor validation: endpoint must be a socket sibling.
    await assert.rejects(readConnectionFile(path.join(dir, 'missing.json')));
    const bogus = path.join(dir, 'bogus.json');
    await fsp.writeFile(bogus, JSON.stringify({ v: 1, endpoint: '/tmp/elsewhere/x.sock', token }));
    await assert.rejects(readConnectionFile(bogus), /sibling/);
    await bridge.stop();
    assert.equal(fs.existsSync(bridge.connectionFile), false, 'descriptor removed on stop');
    assert.equal(fs.existsSync(bridge.endpoint), false, 'socket file removed on stop');
    assert.equal(fs.existsSync(bridge.dir), false, 'private dir removed on stop');
    // Post-stop connections are refused.
    await assert.rejects(new Promise((res, rej) => {
      const s = net.createConnection(bridge.endpoint);
      s.on('connect', res); s.on('error', rej);
    }));
  });

  test('bridge ignores later chunks while the dispatched request replies asynchronously', async (t) => {
    const dir = await mkTmp();
    const seen = [];
    let releaseReply;
    let markDispatched;
    const dispatched = new Promise((resolve) => { markDispatched = resolve; });
    const bridge = await startAgentBridge({
      tmpDir: dir,
      onRequest: (req) => {
        seen.push(req.op);
        markDispatched();
        return new Promise((resolve) => { releaseReply = resolve; });
      },
    });
    t.after(() => bridge.stop());
    const { token } = await readConnectionFile(bridge.connectionFile);
    const socket = net.createConnection(bridge.endpoint);
    let response = '';
    const received = new Promise((resolve, reject) => {
      socket.setEncoding('utf8');
      socket.on('data', (chunk) => { response += chunk; });
      socket.on('close', () => resolve(response));
      socket.on('error', reject);
    });
    await new Promise((resolve, reject) => {
      socket.once('connect', () => {
        socket.write(`${JSON.stringify({ v: 1, token, op: 'first' })}\n`, (error) => {
          if (error) reject(error);
          else resolve();
        });
      });
      socket.once('error', reject);
    });
    await dispatched;
    socket.write(`${JSON.stringify({ v: 1, token, op: 'second' })}\n`);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(seen, ['first']);
    releaseReply({ ok: true, op: 'first' });
    assert.deepEqual(JSON.parse((await received).trim()), { ok: true, op: 'first' });
    assert.deepEqual(seen, ['first']);
  });
}

// ---------- standalone CLI over a real bridge ----------

test('CLI: list/exec/propose/status/inspect JSON end-to-end with real bridge', async (t) => {
  const sshOk = sshEntry();
  const sshDenied = sshEntry();
  const granted = new Set([sshOk]);
  const { ctl, map, writes } = harness({
    canInspect: (e) => granted.has(e),
    getUpload: () => ({ phase: 'waiting', bytes: 0, total: null, text: 'x', token: 'T' }),
  });
  map.set(sid(1), liveEntry());
  map.set(sid(2), liveEntry({ kind: 'sftp' }));
  map.set(sid(7), sshOk);
  map.set(sid(8), sshDenied);
  ready(ctl, [sid(1), sid(2), sid(7), sid(8)]);
  const bridge = await startAgentBridge({
    onRequest: (req) => ctl.handle(req),
  });
  t.after(() => bridge.stop());
  const run = (...args) => execFileP(process.execPath,
    [CLI, '--connection', bridge.connectionFile, ...args]);

  const { stdout: listOut } = await run('list');
  const list = JSON.parse(listOut);
  assert.equal(list.ok, true);
  const ids = list.sessions.map((s) => s.id);
  assert.deepEqual(ids.sort(), [sid(1), sid(2), sid(7), sid(8)].sort());
  assert.equal(list.sessions.find((s) => s.id === sid(1)).canPropose, true);
  assert.equal(list.sessions.find((s) => s.id === sid(2)).canPropose, false);
  assert.equal(list.sessions.find((s) => s.id === sid(7)).canInspect, true);
  assert.equal(list.sessions.find((s) => s.id === sid(8)).canInspect, false);
  assert.equal(list.sessions.find((s) => s.id === sid(7)).canExec, true);
  assert.equal(list.sessions.find((s) => s.id === sid(8)).canExec, false);
  assert.equal(list.sessions.find((s) => s.id === sid(1)).canExec, false);

  const { stdout: execOut } = await run('exec', sid(7), '--command', 'echo hi && pwd');
  assert.deepEqual(JSON.parse(execOut), { ok: true, sessionId: sid(7), status: 'sent' });
  assert.deepEqual(writes.at(-1), [sshOk, 'echo hi && pwd\r']);
  assert.equal(ctl.pendingList().length, 0, 'exec bypasses the proposal queue');
  const { stdout: execStdinOut } = await execFileStdin(
    [CLI, '--connection', bridge.connectionFile, 'exec', sid(7), '--stdin'],
    '  echo spaced  \n');
  assert.deepEqual(JSON.parse(execStdinOut), { ok: true, sessionId: sid(7), status: 'sent' });
  assert.deepEqual(writes.at(-1), [sshOk, '  echo spaced  \r']);
  await assert.rejects(run('exec', sid(8), '--command', 'pwd'));
  await assert.rejects(run('exec', sid(1), '--command', 'pwd'));
  await assert.rejects(run('exec', sid(7), '--command', 'a\nb'));
  await assert.rejects(run('exec', sid(7), '--command', 'pwd', 'extra'));

  const { stdout: propOut } = await run('propose', sid(1), '--command', 'echo hi');
  const prop = JSON.parse(propOut);
  assert.equal(prop.ok, true);
  assert.equal(prop.status, 'pending');
  assert.equal(prop.sessionId, sid(1));

  const { stdout: stOut } = await run('status', prop.id);
  const st = JSON.parse(stOut);
  assert.equal(st.ok, true);
  assert.equal(st.status, 'pending');
  assert.ok(st.expiresAt);

  // --stdin: one trailing LF is stripped, other whitespace preserved.
  const { stdout: stdinOut } = await execFileStdin(
    [CLI, '--connection', bridge.connectionFile, 'propose', sid(1), '--stdin'],
    '  echo spaced  \n');
  const sp = JSON.parse(stdinOut);
  assert.equal(sp.ok, true);
  assert.equal(ctl.pendingList().find((p) => p.id === sp.id).command, '  echo spaced  ');

  // inspect: granted session returns the strict whitelist; ungranted
  // builtin SSH is denied with a nonzero exit and JSON error.
  const { stdout: inspOut } = await run('inspect', sid(7));
  const insp = JSON.parse(inspOut);
  assert.deepEqual(insp, { ok: true, sessionId: sid(7), connection: 'connected',
    upload: { phase: 'waiting', bytes: 0, totalBytes: null } });
  await assert.rejects(run('inspect', sid(8)));
  await assert.rejects(run('inspect', sid(1))); // local — never inspectable
  await assert.rejects(run('inspect', sid(7), 'extra')); // arity rejected
  await assert.rejects(run('inspect', sid(7), '--command', 'pwd'));

  // A rejected command comes back nonzero with a JSON error.
  await assert.rejects(run('propose', sid(1), '--command', 'a\nb'));
  await assert.rejects(run('list', 'extra'));
  ctl.destroy();
  await bridge.stop();
});

test('MCP stdio: tool validation, result polling, and cancellation', async (t) => {
  const sshGranted = sshEntry();
  const sshDenied = sshEntry();
  const logEntry = {
    kind: 'logs', agentControl: 'logs', sourceId: sid(7), label: 'Logs: host',
    remote: { host: 'host.example', user: 'user', port: 22 }, logSession: {},
  };
  const granted = new Set([sshGranted]);
  granted.add(logEntry);
  const logCalls = [];
  let runCount = 0;
  let requestCount = 0;
  let holdRun = false;
  let releaseRun;
  let heldRunSignal;
  let markRunStarted;
  const runStarted = new Promise((resolve) => { markRunStarted = resolve; });
  const { ctl, map } = harness({
    canInspect: (entry) => granted.has(entry),
    runResult: (_entry, _command, signal) => {
      runCount += 1;
      if (holdRun) {
        heldRunSignal = signal;
        markRunStarted();
        return new Promise((resolve) => { releaseRun = resolve; });
      }
      return { stdout: 'command output\n', stderr: '', exitCode: 0 };
    },
    logOpen: async (entry, id) => { logCalls.push(['open', id]); return { ok: true, status: 'opening' }; },
    logApps: async (entry) => { logCalls.push(['apps', entry]); return { ok: true, apps: [{ app: 'sshd', count: 2 }] }; },
    logFilter: async (_entry, filter) => { logCalls.push(['filter', filter]); return { ok: true, filter: filter || {} }; },
    logPause: async (_entry, paused) => { logCalls.push(['pause', paused]); return { ok: true, paused }; },
    logRead: async (_entry, query) => { logCalls.push(['read', query]); return { ok: true, entries: [{ seq: 1, message: 'untrusted line' }] }; },
    logNotes: async (_entry, set) => { logCalls.push(['notes', set]); return { ok: true, activeSet: 'default', rules: [] }; },
    logNotesEdit: async (_entry, operation) => { logCalls.push(['notes-edit', operation]); return { ok: true }; },
  });
  map.set(sid(7), sshGranted);
  map.set(sid(8), sshDenied);
  map.set(sid(9), logEntry);
  ready(ctl, [sid(7), sid(8), sid(9)]);
  const bridge = await startAgentBridge({
    onRequest: (req) => { requestCount += 1; return ctl.handle(req); },
  });
  const client = startMcpClient(bridge.connectionFile);
  t.after(async () => {
    ctl.destroy();
    await bridge.stop();
    await client.close();
  });

  const beforeInitialize = await client.request({
    jsonrpc: '2.0', id: 'before-init', method: 'tools/call',
    params: { name: 'list_sessions', arguments: {} },
  });
  assert.equal(beforeInitialize.error.code, -32002);
  const initialized = await client.request({
    jsonrpc: '2.0', id: 'initialize', method: 'initialize',
    params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
  });
  assert.equal(initialized.result.protocolVersion, '2025-11-25');
  client.notify({ jsonrpc: '2.0', method: 'notifications/initialized' });

  const tools = await client.request({ jsonrpc: '2.0', id: 'tools', method: 'tools/list' });
  assert.deepEqual(tools.result.tools.map((tool) => tool.name).sort(), [
    'inspect_session', 'list_sessions', 'log_apps', 'log_filter', 'log_notes',
    'log_notes_edit', 'log_open', 'log_pause', 'log_read',
    'proposal_status', 'propose_command', 'run_command',
  ]);
  for (const tool of tools.result.tools) {
    assert.equal(tool.inputSchema.additionalProperties, false);
  }
  assert.equal(tools.result.tools.find((tool) => tool.name === 'log_pause')
    .inputSchema.properties.paused.type, 'boolean');
  assert.equal(tools.result.tools.find((tool) => tool.name === 'log_read')
    .inputSchema.properties.query.type, 'object');

  const listed = await client.request({
    jsonrpc: '2.0', id: 'list-sessions', method: 'tools/call',
    params: { name: 'list_sessions', arguments: {} },
  });
  const listedRows = listed.result.structuredContent.sessions;
  assert.equal(listedRows.find((row) => row.id === sid(9)).sourceId, sid(7));
  assert.equal(listedRows.find((row) => row.id === sid(9)).canRun, false);
  assert.equal(Object.hasOwn(listedRows.find((row) => row.id === sid(7)), 'sourceId'), false);

  const openedLog = await client.request({
    jsonrpc: '2.0', id: 'log-open', method: 'tools/call',
    params: { name: 'log_open', arguments: { sessionId: sid(7) } },
  });
  assert.equal(openedLog.result.isError, false);
  assert.equal(openedLog.result.structuredContent.status, 'opening');
  const logApps = await client.request({
    jsonrpc: '2.0', id: 'log-apps', method: 'tools/call',
    params: { name: 'log_apps', arguments: { sessionId: sid(9) } },
  });
  assert.equal(logApps.result.isError, false);
  const logFilter = await client.request({
    jsonrpc: '2.0', id: 'log-filter', method: 'tools/call',
    params: { name: 'log_filter', arguments: { sessionId: sid(9), filter: { apps: ['sshd'] } } },
  });
  assert.equal(logFilter.result.isError, false);
  const logRead = await client.request({
    jsonrpc: '2.0', id: 'log-read', method: 'tools/call',
    params: { name: 'log_read', arguments: { sessionId: sid(9), query: { limit: 3, after: 0 } } },
  });
  assert.equal(logRead.result.isError, false);
  assert.match(logRead.result.content[0].text, /untrusted line/);
  const logPause = await client.request({
    jsonrpc: '2.0', id: 'log-pause', method: 'tools/call',
    params: { name: 'log_pause', arguments: { sessionId: sid(9), paused: true } },
  });
  assert.equal(logPause.result.isError, false);
  const logNotes = await client.request({
    jsonrpc: '2.0', id: 'log-notes', method: 'tools/call',
    params: { name: 'log_notes', arguments: { sessionId: sid(9) } },
  });
  assert.equal(logNotes.result.isError, false);
  const logNotesEdit = await client.request({
    jsonrpc: '2.0', id: 'log-notes-edit', method: 'tools/call',
    params: { name: 'log_notes_edit', arguments: {
      sessionId: sid(9), operation: { op: 'builtin', enabled: false },
    } },
  });
  assert.equal(logNotesEdit.result.isError, false);
  assert.deepEqual(logCalls.map(([name]) => name),
    ['open', 'apps', 'filter', 'read', 'pause', 'notes', 'notes-edit']);
  const badLogBoolean = await client.request({
    jsonrpc: '2.0', id: 'bad-log-boolean', method: 'tools/call',
    params: { name: 'log_pause', arguments: { sessionId: sid(9), paused: 'true' } },
  });
  assert.equal(badLogBoolean.error.code, -32602);
  const badLogFilter = await client.request({
    jsonrpc: '2.0', id: 'bad-log-filter', method: 'tools/call',
    params: { name: 'log_filter', arguments: { sessionId: sid(9), filter: { notAFilter: true } } },
  });
  assert.equal(badLogFilter.error.code, -32602);
  const badLogOperation = await client.request({
    jsonrpc: '2.0', id: 'bad-log-operation', method: 'tools/call',
    params: { name: 'log_notes_edit', arguments: {
      sessionId: sid(9), operation: { op: 'builtin', enabled: false, unexpected: true },
    } },
  });
  assert.equal(badLogOperation.error.code, -32602);

  const grantedReply = await client.request({
    jsonrpc: '2.0', id: 'granted-run', method: 'tools/call',
    params: { name: 'run_command', arguments: { sessionId: sid(7), command: 'printf safe' } },
  });
  const grantedResult = grantedReply.result;
  assert.equal(grantedResult.isError, false);
  assert.deepEqual(grantedResult.structuredContent, JSON.parse(grantedResult.content[0].text));
  assert.equal(grantedResult.structuredContent.status, 'completed');
  assert.equal(grantedResult.structuredContent.result.stdout, 'command output\n');
  assert.doesNotMatch(JSON.stringify(grantedResult), /receipt/i);

  const deniedReply = await client.request({
    jsonrpc: '2.0', id: 'denied-run', method: 'tools/call',
    params: { name: 'run_command', arguments: { sessionId: sid(8), command: 'printf denied' } },
  });
  assert.equal(deniedReply.result.isError, true);
  assert.equal(deniedReply.result.structuredContent.ok, false);
  assert.equal(Object.hasOwn(deniedReply.result.structuredContent, 'stdout'), false);

  const countBeforeInvalid = requestCount;
  const extraArgument = await client.request({
    jsonrpc: '2.0', id: 'extra-argument', method: 'tools/call',
    params: { name: 'list_sessions', arguments: { unexpected: 'no' } },
  });
  assert.equal(extraArgument.error.code, -32602);
  const invalidCommand = await client.request({
    jsonrpc: '2.0', id: 'multiline', method: 'tools/call',
    params: { name: 'run_command', arguments: { sessionId: sid(7), command: 'first\nsecond' } },
  });
  assert.equal(invalidCommand.result.isError, true);
  assert.equal(invalidCommand.result.structuredContent.ok, false);
  assert.equal(runCount, 1);
  assert.equal(requestCount, countBeforeInvalid, 'invalid command is rejected before connecting');

  holdRun = true;
  client.send({
    jsonrpc: '2.0', id: 'cancelled-run', method: 'tools/call',
    params: { name: 'run_command', arguments: { sessionId: sid(7), command: 'printf still-running' } },
  });
  await Promise.race([
    runStarted,
    new Promise((_, reject) => setTimeout(() => reject(new Error('run did not start')), 2000)),
  ]);
  client.notify({
    jsonrpc: '2.0', method: 'notifications/cancelled',
    params: { requestId: 'cancelled-run', reason: 'test cancellation' },
  });
  const ping = await client.request({ jsonrpc: '2.0', id: 'ping-after-cancel', method: 'ping' });
  assert.deepEqual(ping.result, {});
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(client.messages.some((message) => message.id === 'cancelled-run'), false);
  assert.equal(heldRunSignal.aborted, false, 'cancelling MCP only stops waiting for the remote command');
  holdRun = false;
  releaseRun({ stdout: 'finished after cancellation', stderr: '', exitCode: 0 });

  assert.deepEqual(parseArgs(['--connection', '/tmp/bridge.json', 'mcp']), {
    connectionFile: '/tmp/bridge.json', mcp: true,
  });
  assert.deepEqual(parseArgs(['mcp']), { connectionFile: null, mcp: true });
  assert.throws(() => parseArgs(['mcp', 'extra']));
  assert.throws(() => parseArgs(['--connection', '/tmp/bridge.json', 'mcp', 'extra']));
  assert.deepEqual(parseArgs(['log-pause', sid(9), 'off']).req,
    { op: 'log-pause', sessionId: sid(9), paused: false });
  assert.deepEqual(parseArgs(['log-filter', sid(9), '--clear']).req,
    { op: 'log-filter', sessionId: sid(9), filter: {} });
  assert.equal(parseArgs(['log-read', sid(9), '--stdin']).jsonField, 'query');
  assert.throws(() => parseArgs(['log-pause', sid(9), 'maybe']));
});

test('CLI Log Viewer commands pass bounded JSON operations through the authorized bridge', async (t) => {
  const source = sshEntry();
  const logEntry = {
    kind: 'logs', agentControl: 'logs', sourceId: sid(31), label: 'Logs: host',
    remote: { host: 'host.example', user: 'user', port: 22 }, logSession: {},
  };
  const granted = new Set([source, logEntry]);
  const calls = [];
  const writes = [];
  const { ctl } = harness({
    entries: { [sid(31)]: source, [sid(32)]: logEntry },
    canInspect: (entry) => granted.has(entry),
    runResult: async () => ({ stdout: '', stderr: '', exitCode: 0 }),
    logOpen: async (_entry, id) => { calls.push(['open', id]); return { ok: true, status: 'opening' }; },
    logApps: async () => ({ ok: true, apps: [{ app: 'sshd', count: 4 }] }),
    logFilter: async (_entry, filter) => { calls.push(['filter', filter]); return { ok: true, filter: filter || {} }; },
    logPause: async (_entry, paused) => { calls.push(['pause', paused]); return { ok: true, paused }; },
    logRead: async (_entry, query) => { calls.push(['read', query]); return { ok: true, entries: [{ seq: 2 }] }; },
    logNotes: async (_entry, set) => { calls.push(['notes', set]); return { ok: true, activeSet: set || null, rules: [] }; },
    logNotesEdit: async (_entry, operation) => { calls.push(['notes-edit', operation]); return { ok: true }; },
    writes,
  });
  ready(ctl, [sid(31), sid(32)]);
  const bridge = await startAgentBridge({ onRequest: (request) => ctl.handle(request) });
  t.after(async () => { ctl.destroy(); await bridge.stop(); });
  const run = (...args) => execFileP(process.execPath, [CLI, '--connection', bridge.connectionFile, ...args]);
  const runStdin = (args, value) => execFileStdin(
    [CLI, '--connection', bridge.connectionFile, ...args], JSON.stringify(value));

  assert.equal(ctl.list().find((row) => row.id === sid(32)).canRun, false);
  assert.deepEqual(JSON.parse((await run('log-open', sid(31))).stdout),
    { ok: true, status: 'opening' });
  assert.deepEqual(JSON.parse((await run('log-apps', sid(32))).stdout).apps[0],
    { app: 'sshd', count: 4 });
  assert.deepEqual(JSON.parse((await run('log-notes', sid(32))).stdout),
    { ok: true, activeSet: null, rules: [] });
  assert.deepEqual(JSON.parse((await runStdin(['log-read', sid(32), '--stdin'], { after: 1, limit: 2 })).stdout).entries,
    [{ seq: 2 }]);
  assert.deepEqual(JSON.parse((await run('log-filter', sid(32), '--clear')).stdout).filter, {});
  assert.deepEqual(JSON.parse((await runStdin(['log-filter', sid(32), '--stdin'], { apps: ['sshd'] })).stdout).filter,
    { apps: ['sshd'] });
  assert.equal(JSON.parse((await run('log-pause', sid(32), 'on')).stdout).paused, true);
  assert.equal(JSON.parse((await run('log-pause', sid(32), 'off')).stdout).paused, false);
  assert.equal(JSON.parse((await runStdin(['log-notes-edit', sid(32), '--stdin'], {
    op: 'note-add', rule: { pattern: 'failed', note: '登录失败', color: 'red' },
  })).stdout).ok, true);
  assert.deepEqual(calls.map(([name]) => name), [
    'open', 'notes', 'read', 'filter', 'filter', 'pause', 'pause', 'notes-edit',
  ]);
  assert.deepEqual(writes, []);
  await assert.rejects(run('log-apps', sid(33)));
});

test('CLI: stale/invalid descriptor never reaches a bridge', { skip: process.platform === 'win32' }, async () => {
  const dir = await mkTmp();
  const bogus = path.join(dir, 'connection.json');
  await fsp.writeFile(bogus, JSON.stringify({ v: 1, endpoint: '/tmp/nope.sock', token: 'abcdefghijklmnop' }));
  await assert.rejects(execFileP(process.execPath, [CLI, '--connection', bogus, 'list']));
});

// ---------- discovery registry + auto-discovery CLI ----------

test('bridge publishes and removes its discovery registration', async (t) => {
  const dir = await mkTmp();
  await fsp.mkdir(path.join(dir, 'home'), { recursive: true, mode: 0o700 });
  const registry = path.join(dir, 'home', '.harbor-terminal', 'agent-v1');
  const bridge = await startAgentBridge({
    tmpDir: dir,
    discoveryDir: registry,
    onRequest: () => ({ ok: true, sessions: [] }),
  });
  t.after(() => bridge.stop().catch(() => {}));
  assert.equal(typeof bridge.discoveryFile, 'string');
  const regs = await fsp.readdir(registry);
  assert.deepEqual(regs, [path.basename(bridge.discoveryFile)]);
  const reg = JSON.parse(await fsp.readFile(bridge.discoveryFile, 'utf8'));
  assert.deepEqual(reg, { v: 1, connectionFile: bridge.connectionFile });
  const st = await fsp.stat(bridge.discoveryFile);
  if (process.platform !== 'win32') {
    assert.equal(st.mode & 0o777, 0o600, 'registration is owner-only');
  }
  await bridge.stop();
  assert.equal(fs.existsSync(bridge.discoveryFile), false, 'registration removed on stop');
  assert.equal(fs.existsSync(bridge.connectionFile), false);
});

test('bridge fails closed on a non-private discovery directory', { skip: process.platform === 'win32' }, async (t) => {
  const dir = await mkTmp();
  const registry = path.join(dir, 'agent-v1');
  await fsp.mkdir(registry);
  await fsp.chmod(registry, 0o777); // group/other access → refuse
  await assert.rejects(startAgentBridge({
    tmpDir: dir, discoveryDir: registry,
    onRequest: () => ({ ok: true, sessions: [] }),
  }), /private|owned/);
  assert.deepEqual(await fsp.readdir(registry), [], 'nothing published');
});

test('CLI auto-discovery: one responding bridge, no --connection needed', async (t) => {
  const dir = await mkTmp();
  const home = path.join(dir, 'home');
  await fsp.mkdir(home, { recursive: true, mode: 0o700 });
  const registry = path.join(home, '.harbor-terminal', 'agent-v1');
  const { ctl, map } = harness();
  map.set(sid(1), liveEntry());
  ready(ctl, [sid(1)]);
  const bridge = await startAgentBridge({
    tmpDir: dir, discoveryDir: registry,
    onRequest: (req) => ctl.handle(req),
  });
  t.after(() => bridge.stop().catch(() => {}));
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  const { stdout } = await execFileP(process.execPath, [CLI, 'list'], { env });
  const list = JSON.parse(stdout);
  assert.equal(list.ok, true);
  assert.deepEqual(list.sessions.map((s) => s.id), [sid(1)]);
  const { stdout: propOut } = await execFileP(process.execPath,
    [CLI, 'propose', sid(1), '--command', 'echo disc'], { env });
  const prop = JSON.parse(propOut);
  assert.equal(prop.ok, true);
  assert.equal(prop.sessionId, sid(1));
  const { stdout: stOut } = await execFileP(process.execPath,
    [CLI, 'status', prop.id], { env });
  assert.equal(JSON.parse(stOut).status, 'pending');
  ctl.destroy();
});

test('CLI auto-discovery fails closed on zero or multiple bridges', async (t) => {
  const dir = await mkTmp();
  const home = path.join(dir, 'home');
  await fsp.mkdir(home, { recursive: true, mode: 0o700 });
  const registry = path.join(home, '.harbor-terminal', 'agent-v1');
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  // Nothing registered yet.
  await assert.rejects(execFileP(process.execPath, [CLI, 'list'], { env }),
    (err) => { assert.match(String(err.stderr), /no Local CLI registrations found/); return true; });
  // A stale registration pointing at a dead descriptor is skipped.
  await fsp.mkdir(registry, { recursive: true, mode: 0o700 });
  await fsp.writeFile(path.join(registry, 'deadbeefdeadbeef.json'),
    JSON.stringify({ v: 1, connectionFile: path.join(dir, 'gone', 'connection.json') }),
    { mode: 0o600 });
  await fsp.writeFile(path.join(registry, 'not-a-reg.json'), '{"v":9}', { mode: 0o600 });
  await assert.rejects(execFileP(process.execPath, [CLI, 'list'], { env }),
    (err) => { assert.match(String(err.stderr), /registrations found, but no bridge responded \(EDESCRIPTOR\)/); return true; });
  // One live bridge answers even with stale neighbors.
  const one = await startAgentBridge({
    tmpDir: dir, discoveryDir: registry,
    onRequest: () => ({ ok: true, sessions: [{ id: 'a' }] }),
  });
  t.after(() => one.stop().catch(() => {}));
  const { stdout } = await execFileP(process.execPath, [CLI, 'list'], { env });
  assert.equal(JSON.parse(stdout).ok, true);
  // Two live bridges: refuse to pick one.
  const two = await startAgentBridge({
    tmpDir: dir, discoveryDir: registry,
    onRequest: () => ({ ok: true, sessions: [] }),
  });
  t.after(() => two.stop().catch(() => {}));
  await assert.rejects(execFileP(process.execPath, [CLI, 'list'], { env }),
    (err) => { assert.match(String(err.stderr), /2 Harbor agent bridges are running/); return true; });
});

test('CLI --diagnose list keeps stdout JSON-only and stderr sanitized', async (t) => {
  const dir = await mkTmp();
  const home = path.join(dir, 'home');
  await fsp.mkdir(home, { recursive: true, mode: 0o700 });
  const registry = path.join(home, '.harbor-terminal', 'agent-v1');
  const bridge = await startAgentBridge({
    tmpDir: dir,
    discoveryDir: registry,
    onRequest: () => ({ ok: true, sessions: [] }),
  });
  t.after(() => bridge.stop().catch(() => {}));
  const malformedName = '0000000000000001.json';
  const staleName = '0000000000000002.json';
  const staleDescriptor = path.join(dir, 'harbor-ag-abcdef', 'connection.json');
  await fsp.writeFile(path.join(registry, malformedName), '{bad json', { mode: 0o600 });
  await fsp.writeFile(path.join(registry, staleName),
    JSON.stringify({ v: 1, connectionFile: staleDescriptor }), { mode: 0o600 });
  const { token, endpoint } = await readConnectionFile(bridge.connectionFile);
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  const { stdout, stderr } = await execFileP(process.execPath, [CLI, '--diagnose', 'list'], { env });
  assert.deepEqual(JSON.parse(stdout), { ok: true, sessions: [] });
  assert.match(stderr, /0000000000000001\.json registration EREGISTRATION/);
  assert.match(stderr, /0000000000000002\.json descriptor ENOENT/);
  assert.match(stderr, /registration OK/);
  assert.match(stderr, /descriptor OK/);
  assert.match(stderr, /probe OK/);
  assert.match(stderr, /one bridge responded; 3 registration\(s\) checked/);
  for (const secret of [token, endpoint, home, staleDescriptor]) {
    assert.equal(stderr.includes(secret), false, `diagnostic leaked ${secret}`);
  }
  assert.equal(stdout.includes('diagnostic'), false, 'stdout remains one JSON result');
  await bridge.stop();
});

test('CLI --diagnose list reports an unsafe registry with failure exit and no stdout', async () => {
  const dir = await mkTmp();
  const home = path.join(dir, 'home');
  const appDir = path.join(home, '.harbor-terminal');
  await fsp.mkdir(appDir, { recursive: true, mode: 0o700 });
  const registry = path.join(appDir, 'agent-v1');
  await fsp.writeFile(registry, 'not a directory', { mode: 0o600 });
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  await assert.rejects(
    execFileP(process.execPath, [CLI, '--diagnose', 'list'], { env }),
    (err) => {
      assert.equal(err.code, 1);
      assert.equal(err.stdout, '');
      assert.match(err.stderr, /diagnostic summary: discovery failed \(EDISCOVERY\)/);
      assert.equal(err.stderr.includes(registry), false, 'unsafe path is not disclosed');
      return true;
    },
  );
});

test('discoverResponding probe diagnostics are sanitized and primary code is stable', async (t) => {
  const dir = await mkTmp();
  const bridgeDir = path.join(dir, 'bridges');
  const appDir = path.join(dir, 'private-app');
  const registry = path.join(appDir, 'agent-v1');
  await fsp.mkdir(bridgeDir, { recursive: true, mode: 0o700 });
  await fsp.mkdir(registry, { recursive: true, mode: 0o700 });
  const bridges = [];
  for (let i = 0; i < 4; i += 1) {
    bridges.push(await startAgentBridge({
      tmpDir: bridgeDir,
      onRequest: () => ({ ok: true, sessions: [] }),
    }));
  }
  t.after(async () => { await Promise.all(bridges.map((b) => b.stop().catch(() => {}))); });
  const names = [
    '0000000000000001.json',
    '0000000000000002.json',
    '0000000000000003.json',
    '0000000000000004.json',
  ];
  const descriptors = [];
  for (let i = 0; i < bridges.length; i += 1) {
    const desc = await readConnectionFile(bridges[i].connectionFile);
    descriptors.push(desc);
    await fsp.writeFile(path.join(registry, names[i]),
      JSON.stringify({ v: 1, connectionFile: bridges[i].connectionFile }), { mode: 0o600 });
  }
  await fsp.writeFile(path.join(registry, '0000000000000000.json'), '{broken', { mode: 0o600 });
  const failures = new Map([
    [descriptors[0].endpoint, Object.assign(new Error('do not leak'), { code: 'EPERM' })],
    [descriptors[1].endpoint, Object.assign(new Error('do not leak'), { code: 'EACCES' })],
    [descriptors[2].endpoint, Object.assign(new Error('do not leak'), { code: 'ECONNREFUSED' })],
    [descriptors[3].endpoint, Object.assign(new Error('do not leak'), { code: 'EBRIDGE_CLOSED' })],
  ]);
  const events = [];
  const probe = async (endpoint) => { throw failures.get(endpoint); };
  assert.deepEqual(await discoverResponding(registry, {
    probe, onDiagnostic: (e) => events.push(e),
  }), []);
  assert.deepEqual(events.filter((e) => e.stage === 'probe'), [
    { name: names[0], stage: 'probe', code: 'EPERM' },
    { name: names[1], stage: 'probe', code: 'EACCES' },
    { name: names[2], stage: 'probe', code: 'ECONNREFUSED' },
    { name: names[3], stage: 'probe', code: 'EBRIDGE_CLOSED' },
  ]);
  assert.equal(primaryDiagnosticCode(events), 'EPERM',
    'permission errors win; the first sorted registration breaks ties');
  assert.deepEqual(events[0], {
    name: '0000000000000000.json', stage: 'registration', code: 'EREGISTRATION',
  }, 'invalid neighbor diagnostics sort before probes but do not become primary');
  const serialized = JSON.stringify(events);
  for (const secret of [...descriptors.map((d) => d.token), ...descriptors.map((d) => d.endpoint), dir]) {
    assert.equal(serialized.includes(secret), false);
  }

  events.length = 0;
  const reply = await discoverResponding(registry, {
    probe: async (endpoint) => {
      if (endpoint === descriptors[0].endpoint) return { ok: true, sessions: [] };
      if (endpoint === descriptors[1].endpoint) return { ok: true, sessions: 'malformed' };
      if (endpoint === descriptors[2].endpoint) throw Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' });
      throw Object.assign(new Error('closed'), { code: 'EBRIDGE_CLOSED' });
    },
    onDiagnostic: (e) => events.push(e),
  });
  assert.equal(reply.length, 1);
  assert.deepEqual(events.filter((e) => e.stage === 'probe'), [
    { name: names[0], stage: 'probe', code: 'OK' },
    { name: names[1], stage: 'probe', code: 'EPROTOCOL' },
    { name: names[2], stage: 'probe', code: 'ETIMEDOUT' },
    { name: names[3], stage: 'probe', code: 'EBRIDGE_CLOSED' },
  ]);
  assert.equal(primaryDiagnosticCode(events), 'EPROTOCOL',
    'probe failures outrank invalid neighbors; sorted filename breaks probe ties');
  await Promise.all(bridges.map((b) => b.stop()));
});

test('stopSync removes only its temporary registration and descriptor', async () => {
  const dir = await mkTmp();
  await fsp.mkdir(path.join(dir, 'home'), { recursive: true, mode: 0o700 });
  const registry = path.join(dir, 'home', '.harbor-terminal', 'agent-v1');
  const bridge = await startAgentBridge({
    tmpDir: dir, discoveryDir: registry,
    onRequest: () => ({ ok: true, sessions: [] }),
  });
  assert.equal(fs.existsSync(bridge.discoveryFile), true);
  bridge.stopSync();
  assert.equal(fs.existsSync(bridge.discoveryFile), false);
  assert.equal(fs.existsSync(bridge.connectionFile), false);
  assert.equal(fs.existsSync(bridge.dir), false);
});

test('proposal validation mirrors server limits before discovery and diagnoses host/argv use', async (t) => {
  assert.equal(proposalIsValid('x'.repeat(4096)), true);
  assert.equal(proposalIsValid('é'.repeat(2048)), true); // exactly 4 KiB UTF-8
  assert.equal(proposalIsValid('🙂'), true);
  assert.equal(parseArgs(['propose', sid(1), '--command', 'x'.repeat(4096)]).req.command.length, 4096);
  for (const bad of ['', ' \t', 'a\nb', 'a\rb', 'a\x1bb', 'a\u0085b',
    'a\u202eb', '\ud800', '\udc00', 'x'.repeat(4097)]) {
    assert.equal(proposalIsValid(bad), false, JSON.stringify(bad));
    assert.throws(() => parseArgs(['propose', sid(1), '--command', bad]));
  }
  assert.deepEqual(parseArgs(['--diagnose', 'list']), {
    diagnose: true, req: { op: 'list' },
  });
  assert.throws(() => parseArgs(['--diagnose', 'list', 'extra']));
  assert.throws(() => parseArgs(['--diagnose', '--connection', '/tmp/secret', 'list']));
  assert.throws(() => parseArgs(['propose', sid(1), '--command', 'echo', 'hi']),
    /Pass the command with --stdin when shell quoting splits it/);
  assert.equal(runningUnderElectron({ electron: '1.0' }, { name: 'electron' }), true);
  assert.equal(runningUnderElectron({}, { name: 'node' }), false);
  assert.equal(diagnosticCode({ code: 'EACCES' }, 'EOTHER'), 'EACCES');
  assert.equal(diagnosticCode({ code: 'eacces' }, 'EOTHER'), 'EOTHER');
  assert.equal(diagnosticCode({ code: 'E'.repeat(40) }, 'EOTHER'), 'EOTHER');

  const dir = await mkTmp();
  const home = path.join(dir, 'empty-home');
  await fsp.mkdir(home, { recursive: true, mode: 0o700 });
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  await assert.rejects(execFileP(process.execPath,
    [CLI, 'propose', sid(1), '--command', 'bad\nline'], { env }),
  (err) => {
    assert.match(String(err.stderr), /printable, nonblank line/);
    assert.doesNotMatch(String(err.stderr), /registrations found|no Local CLI registrations/);
    return true;
  });
  const cliStdinInvalid = await new Promise((resolve, reject) => {
    const child = execFile(process.execPath,
      [CLI, 'propose', sid(1), '--stdin'], { env }, (err, stdout, stderr) => {
        if (!err) reject(new Error('expected malformed stdin proposal to fail'));
        else resolve({ stdout, stderr });
      });
    child.stdin.end('bad\rline');
  });
  assert.match(cliStdinInvalid.stderr, /printable, nonblank line/);
  assert.doesNotMatch(cliStdinInvalid.stderr, /registrations found|no Local CLI registrations/);
  const cliStdinUtf8 = await new Promise((resolve, reject) => {
    const child = execFile(process.execPath,
      [CLI, 'propose', sid(1), '--stdin'], { env }, (err, stdout, stderr) => {
        if (!err) reject(new Error('expected malformed UTF-8 proposal to fail'));
        else resolve({ stdout, stderr });
      });
    child.stdin.end(Buffer.from([0xff, 0xfe]));
  });
  assert.match(cliStdinUtf8.stderr, /stdin is not valid UTF-8/);
  assert.doesNotMatch(cliStdinUtf8.stderr, /registrations found|no Local CLI registrations/);
});

test('auto-discovery rejects unsafe registry and forged descriptor paths', { skip: process.platform === 'win32' }, async () => {
  const { discoverResponding } = require('../../src/core/agent/index.cjs');
  const dir = await mkTmp();
  const appRoot = path.join(dir, '.harbor-terminal');
  const registry = path.join(appRoot, 'agent-v1');
  await fsp.mkdir(registry, { recursive: true, mode: 0o700 });

  // A registration naming a descriptor outside the bridge-private
  // `harbor-ag-XXXXXX/connection.json` shape is ignored, not followed.
  const foreign = path.join(dir, 'foreign.json');
  await fsp.writeFile(foreign, JSON.stringify({ v: 1, endpoint: '/tmp/x.sock', token: 'aaaaaaaaaaaaaaaa' }));
  await fsp.writeFile(path.join(registry, 'cafebabecafebabe.json'),
    JSON.stringify({ v: 1, connectionFile: foreign }));
  assert.deepEqual(await discoverResponding(registry), []);

  // A symlinked registry dir is refused outright (fail closed).
  const linkApp = path.join(dir, 'linked');
  await fsp.symlink(registry, linkApp);
  await assert.rejects(discoverResponding(linkApp), /private|directory/);

  // World-accessible registry dir is refused.
  await fsp.chmod(registry, 0o777);
  await assert.rejects(discoverResponding(registry), /private|owned/);
  await fsp.chmod(registry, 0o700);

  // A registry that overflows the bounded scan fails closed.
  for (let i = 0; i < 65; i += 1) {
    await fsp.writeFile(path.join(registry, `f${i.toString(16).padStart(15, '0')}.json`), '{}');
  }
  await assert.rejects(discoverResponding(registry), /exceeds/);
});

test('readBoundedFile never blocks on a FIFO', { skip: process.platform === 'win32' }, async () => {
  const { readBoundedFile } = require('../../src/core/agent/index.cjs');
  const dir = await mkTmp();
  const fifo = path.join(dir, 'fifo.json');
  require('node:child_process').execFileSync('mkfifo', [fifo]);
  // O_RDONLY on a FIFO would block forever without O_NONBLOCK; assert the
  // rejection arrives quickly instead.
  const started = Date.now();
  await assert.rejects(readBoundedFile(fifo, 4096));
  assert.ok(Date.now() - started < 2000, 'FIFO open must not block');
});


// ---------- scoped inspect (read-only metadata) ----------

const sshEntry = (over = {}) => liveEntry({ kind: 'ssh', builtinSsh: true, sshStarting: false, ...over });
const INSPECT_DENIED = { ok: false, error: 'session is not authorized for inspection' };

test('inspect: authorized builtin SSH returns whitelisted status only', () => {
  const entry = sshEntry();
  const granted = new Set([entry]); // exact object — a replacement never matches
  const writes = [];
  const { ctl } = harness({
    entries: { [sid(1)]: entry }, writes,
    canInspect: (e) => granted.has(e),
    getUpload: () => ({ phase: 'running', bytes: 1234, total: 5000,
      text: 'Uploading x', token: 'SECRET', cwd: '/home/u', endpoint: 'h' }),
  });
  ready(ctl, [sid(1)]);
  const r = ctl.handle({ op: 'inspect', sessionId: sid(1) });
  assert.deepEqual(r, { ok: true, sessionId: sid(1), connection: 'connected',
    upload: { phase: 'running', bytes: 1234, totalBytes: 5000 } });
  // list carries additive canInspect; propose/status/review unchanged.
  const row = ctl.list().find((x) => x.id === sid(1));
  assert.equal(row.canInspect, true);
  assert.equal(row.canPropose, true);
  // inspect itself never writes or proposes; the explicit propose operation
  // still queues for review even when the connection also allows exec.
  assert.equal(writes.length, 0);
  assert.equal(ctl.pendingList().length, 0);
  const p = ctl.propose(sid(1), 'pwd');
  assert.equal(p.ok, true);
  assert.equal(p.status, 'pending');
  assert.equal(writes.length, 0, 'propose must not write');
  ctl.destroy();
});

test('inspect: denied without grant, wrong kind, locked, or bad id', () => {
  const entry = sshEntry();
  const { ctl, map } = harness({ entries: { [sid(1)]: entry } });
  ready(ctl, [sid(1)]);
  assert.deepEqual(ctl.handle({ op: 'inspect', sessionId: sid(1) }), INSPECT_DENIED);
  assert.deepEqual(ctl.handle({ op: 'inspect', sessionId: 'bad!' }),
    { ok: false, error: 'invalid session id' });
  map.set(sid(2), sshEntry({ sshStarting: true }));
  assert.deepEqual(ctl.handle({ op: 'inspect', sessionId: sid(2) }), INSPECT_DENIED);
  const { ctl: c2 } = harness({
    entries: { [sid(3)]: liveEntry({ kind: 'ssh', builtinSsh: false }),
               [sid(4)]: liveEntry({ kind: 'local' }),
               [sid(5)]: sshEntry() },
    canInspect: () => true, // grant exists but kinds are wrong / ungranted entry
  });
  c2.syncSessions([{ id: sid(3), title: 't', ready: true },
                   { id: sid(4), title: 't', ready: true },
                   { id: sid(5), title: 't', ready: true }]);
  assert.deepEqual(c2.handle({ op: 'inspect', sessionId: sid(3) }), INSPECT_DENIED);
  assert.deepEqual(c2.handle({ op: 'inspect', sessionId: sid(4) }), INSPECT_DENIED);
  // sid(5) IS builtin ssh and canInspect grants — but this harness's
  // entries map differs; grant via exact entry only.
  ctl.destroy(); c2.destroy();
});

test('inspect: locked denies even with a live grant; getUpload not consulted', () => {
  const entry = sshEntry();
  let uploadCalls = 0;
  const { ctl } = harness({
    entries: { [sid(1)]: entry }, locked: true,
    canInspect: (e) => e === entry,
    getUpload: () => { uploadCalls += 1; return { phase: 'running', bytes: 1, total: 2 }; },
  });
  ready(ctl, [sid(1)]);
  assert.deepEqual(ctl.handle({ op: 'inspect', sessionId: sid(1) }), INSPECT_DENIED);
  assert.equal(uploadCalls, 0, 'locked must short-circuit before upload lookup');
  ctl.destroy();
});

test('inspect: same-id replacement never inherits the grant', () => {
  const first = sshEntry();
  const second = sshEntry(); // same session id, different live entry object
  const granted = new Set([first]);
  const map = new Map([[sid(1), first]]);
  const ctl = createAgentControl({
    getEntry: (id) => map.get(id),
    entries: () => [...map.entries()],
    canInspect: (e) => granted.has(e),
    getUpload: () => null,
    now: () => 9,
  });
  ctl.syncSessions([{ id: sid(1), title: 't', ready: true }]);
  assert.equal(ctl.handle({ op: 'inspect', sessionId: sid(1) }).ok, true);
  map.set(sid(1), second); // reconnect/replacement — old grant must not follow
  assert.deepEqual(ctl.handle({ op: 'inspect', sessionId: sid(1) }), INSPECT_DENIED);
  ctl.destroy();
});

test('inspect: epoch lifecycle — connecting, connected, revoke dead', () => {
  const entry = sshEntry({ sshStarting: true });
  let epoch = 1;
  const { ctl } = harness({
    entries: { [sid(1)]: entry },
    canInspect: (e) => e.agentInspectEpoch === epoch,
    getUpload: () => null,
  });
  entry.agentInspectEpoch = 1;
  ready(ctl, [sid(1)]);
  const r1 = ctl.handle({ op: 'inspect', sessionId: sid(1) });
  assert.equal(r1.connection, 'connecting');
  entry.sshStarting = false; // auth finished — same grant, now connected
  const r2 = ctl.handle({ op: 'inspect', sessionId: sid(1) });
  assert.equal(r2.connection, 'connected');
  epoch = 2; // bridge re-enable bumps epoch — old grant dead
  assert.deepEqual(ctl.handle({ op: 'inspect', sessionId: sid(1) }), INSPECT_DENIED);
  ctl.destroy();
});

test('reconnect gates SSH execution and Stop remains final during outage', async () => {
  const entry = sshEntry({ agentInspectEpoch: 7 });
  let runs = 0;
  const { ctl } = harness({
    entries: { [sid(1)]: entry },
    canInspect: (e) => e.agentInspectEpoch === 7,
    getUpload: () => null,
    runResult: async () => { runs += 1; return { stdout: 'ok', stderr: '', exitCode: 0 }; },
  });
  ready(ctl, [sid(1)]);
  assert.equal(ctl.list()[0].canRun, true);
  assert.equal(ctl.proposeResult(sid(1), 'uname -a').ok, true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(runs, 1);
  entry.sshStarting = true;
  assert.equal(ctl.handle({ op: 'inspect', sessionId: sid(1) }).connection, 'connecting');
  assert.equal(ctl.list()[0].canRun, false);
  assert.equal(ctl.exec(sid(1), 'id').ok, false);
  assert.equal(ctl.proposeResult(sid(1), 'uname -a').ok, false);
  ctl.dropSession(sid(1));
  assert.equal(entry.agentInspectEpoch, 7);
  assert.equal(ctl.pendingList().length, 0);
  assert.equal(ctl.handle({ op: 'inspect', sessionId: sid(1) }).connection, 'connecting');
  entry.sshStarting = false;
  assert.equal(ctl.handle({ op: 'inspect', sessionId: sid(1) }).connection, 'connected');
  assert.equal(ctl.list()[0].canRun, true);
  assert.equal(ctl.exec(sid(1), 'id').status, 'sent');
  entry.sshStarting = true;
  delete entry.agentInspectEpoch; // Stop pressed during the outage.
  ctl.dropSession(sid(1));
  entry.sshStarting = false;
  assert.equal(ctl.list()[0].canRun, false);
  assert.deepEqual(ctl.handle({ op: 'inspect', sessionId: sid(1) }), INSPECT_DENIED);
  ctl.destroy();
});

test('inspect: upload projection — invalid phase/final null, counters clamp', () => {
  const entry = sshEntry();
  const cases = [
    [{ phase: 'done', bytes: 5, total: 9 }, null],
    [{ phase: 'running', bytes: -1, total: 'x' }, { phase: 'running', bytes: 0, totalBytes: null }],
    [{ phase: 'waiting', bytes: 3.5, total: null }, { phase: 'waiting', bytes: 0, totalBytes: null }],
    [null, null],
    ['running', null],
  ];
  for (const [display, want] of cases) {
    const { ctl } = harness({
      entries: { [sid(1)]: entry },
      canInspect: (e) => e === entry,
      getUpload: () => display,
    });
    ready(ctl, [sid(1)]);
    const r = ctl.handle({ op: 'inspect', sessionId: sid(1) });
    assert.equal(r.ok, true);
    assert.deepEqual(r.upload, want, JSON.stringify(display));
    ctl.destroy();
  }
});

test('inspect rejects extra keys and never writes by itself', () => {
  const entry = sshEntry();
  const writes = [];
  const { ctl } = harness({
    entries: { [sid(1)]: entry }, writes,
    canInspect: (e) => e === entry,
  });
  entry.agentInspectEpoch = 1;
  ready(ctl, [sid(1)]);
  assert.equal(ctl.handle({ op: 'inspect', sessionId: sid(1), command: 'pwd' }).ok, false);
  assert.equal(ctl.handle({ op: 'inspect', sessionId: sid(1), path: '/etc' }).ok, false);
  for (const op of ['read', 'write', 'approve', 'review', 'close']) {
    assert.equal(ctl.handle({ op, sessionId: sid(1) }).ok, false, op);
  }
  assert.equal(writes.length, 0);
  assert.equal(ctl.pendingList().length, 0);
  ctl.destroy();
});

// ---------- connection-scoped direct SSH execution ----------

test('exec: authorized builtin SSH writes arbitrary shell lines immediately without review', () => {
  const entry = sshEntry();
  const { ctl, writes } = harness({
    entries: { [sid(1)]: entry },
    canInspect: (e) => e === entry,
  });
  ready(ctl, [sid(1)]);
  assert.equal(ctl.list()[0].canExec, true);
  for (const command of ['pwd', 'id && printf "%s" "$HOME" | cat', 'sh -c \'exit 0\'']) {
    const r = ctl.handle({ op: 'exec', sessionId: sid(1), command });
    assert.deepEqual(r, { ok: true, sessionId: sid(1), status: 'sent' });
  }
  assert.deepEqual(writes.map(([, text]) => text), [
    'pwd\r',
    'id && printf "%s" "$HOME" | cat\r',
    'sh -c \'exit 0\'\r',
  ]);
  assert.equal(ctl.pendingList().length, 0, 'direct execution creates no approval card');
  ctl.destroy();
});

test('exec: requires the exact live connection grant and a writable SSH shell', () => {
  const entry = sshEntry();
  const { ctl, map, writes } = harness({ entries: { [sid(1)]: entry } });
  ready(ctl, [sid(1)]);
  assert.equal(ctl.list()[0].canExec, false);
  assert.equal(ctl.exec(sid(1), 'pwd').ok, false, 'no connection grant');
  map.set(sid(2), liveEntry());
  map.set(sid(3), liveEntry({ kind: 'ssh', builtinSsh: false }));
  map.set(sid(4), sshEntry({ sshStarting: true }));
  ready(ctl, [sid(2), sid(3), sid(4)]);
  for (const id of [sid(2), sid(3), sid(4)]) {
    assert.equal(ctl.exec(id, 'pwd').ok, false, id);
  }
  const { ctl: granted, map: grantedMap, writes: grantedWrites } = harness({
    entries: { [sid(1)]: entry }, canInspect: (e) => e === entry,
  });
  assert.equal(granted.exec(sid(1), 'pwd').ok, false, 'renderer not ready');
  ready(granted, [sid(1)]);
  entry.modem = { busy: true };
  assert.equal(granted.exec(sid(1), 'pwd').ok, false, 'transfer owns the wire');
  entry.modem = null;
  assert.equal(granted.exec(sid(1), 'a\nb').ok, false, 'multiline input rejected');
  grantedMap.set(sid(1), sshEntry());
  assert.equal(granted.exec(sid(1), 'pwd').ok, false, 'same-id replacement does not inherit grant');
  assert.equal(writes.length + grantedWrites.length, 0);
  ctl.destroy(); granted.destroy();
});

test('exec: lock and bridge epoch revoke execution; failures report delivery state', () => {
  const entry = sshEntry({ agentInspectEpoch: 1 });
  let epoch = 1;
  let locked = false;
  let mode = () => true;
  const map = new Map([[sid(1), entry]]);
  const ctl = createAgentControl({
    getEntry: (id) => map.get(id),
    entries: () => [...map.entries()],
    locked: () => locked,
    canInspect: (e) => e.agentInspectEpoch === epoch,
    writeLine: (...args) => mode(...args),
  });
  ready(ctl, [sid(1)]);
  assert.equal(ctl.exec(sid(1), 'pwd').status, 'sent');
  locked = true;
  assert.equal(ctl.exec(sid(1), 'pwd').ok, false);
  locked = false;
  epoch = 2;
  assert.equal(ctl.exec(sid(1), 'pwd').ok, false);
  epoch = 1;
  mode = () => false;
  assert.equal(ctl.exec(sid(1), 'pwd').status, 'not-sent');
  mode = () => { throw new Error('closed'); };
  assert.equal(ctl.exec(sid(1), 'pwd').status, 'delivery-unknown');
  ctl.destroy();
});
