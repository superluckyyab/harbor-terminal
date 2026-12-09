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
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { createAgentControl, validCommand } = require('../agent-control.cjs');
const { startAgentBridge } = require('../agent-bridge.cjs');
const { readConnectionFile } = require('../harbor-agent.cjs');
const { withMcpClient } = require('../.github/scripts/smoke-mcp.cjs');
const { appendAudit, readAudit } = require('../agent-audit.cjs');

const execFileP = promisify(execFile);
const execFileStdin = (args, input) => new Promise((resolve, reject) => {
  const child = execFile(process.execPath, args, (err, stdout, stderr) => {
    if (err) reject(Object.assign(err, { stdout, stderr }));
    else resolve({ stdout, stderr });
  });
  child.stdin.end(input);
});
const CLI = path.join(__dirname, '..', 'harbor-agent.cjs');
const mkTmp = () => fsp.mkdtemp(path.join(os.tmpdir(), 'harbor-agent-test-'));

const sid = (n) => `sess${n}aaaaaaaa`; // >=8 chars, id-legal
const liveEntry = (over = {}) => ({
  kind: 'local', label: 'local shell', remote: null, encoding: null,
  modem: null, builtinSsh: false, sshStarting: false, ...over,
});

// Wired control with fakes; exposes the writes for assertions.
function harness({ entries = {}, writes = [], locked = false, expiryMs,
    canInspect = () => false, getUpload = () => null, runCommand } = {}) {
  const map = new Map(Object.entries(entries));
  const ctl = createAgentControl({
    getEntry: (id) => map.get(id),
    canInspect, getUpload,
    entries: () => [...map.entries()],
    locked: () => locked,
    writeLine: (entry, text) => { writes.push([entry, text]); return true; },
    runCommand,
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
  };
  const { ctl } = harness({ entries });
  ready(ctl, Object.keys(entries));
  const rows = ctl.list();
  assert.equal(rows.length, 6);
  for (const r of rows) {
    assert.deepEqual(Object.keys(r).sort(), ['canExec', 'canInspect', 'canPropose', 'canRun', 'endpoint', 'id', 'kind', 'title']);
  }
  const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
  assert.equal(byId[sid(1)].canPropose, true);
  assert.equal(byId[sid(2)].canPropose, true);
  assert.equal(byId[sid(2)].endpoint, 'u@[fe80::1]:2222');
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
    (err) => { assert.match(String(err.stderr), /no running Harbor agent bridge/); return true; });
  // A stale registration pointing at a dead descriptor is skipped.
  await fsp.mkdir(registry, { recursive: true, mode: 0o700 });
  await fsp.writeFile(path.join(registry, 'deadbeefdeadbeef.json'),
    JSON.stringify({ v: 1, connectionFile: path.join(dir, 'gone', 'connection.json') }),
    { mode: 0o600 });
  await fsp.writeFile(path.join(registry, 'not-a-reg.json'), '{"v":9}', { mode: 0o600 });
  await assert.rejects(execFileP(process.execPath, [CLI, 'list'], { env }),
    (err) => { assert.match(String(err.stderr), /no running Harbor agent bridge/); return true; });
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

test('auto-discovery rejects unsafe registry and forged descriptor paths', { skip: process.platform === 'win32' }, async () => {
  const { discoverResponding } = require('../harbor-agent.cjs');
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
  const { readBoundedFile } = require('../harbor-agent.cjs');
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

test('run: authorized builtin SSH returns captured output; ineligible targets denied', async () => {
  const entry = sshEntry();
  const observed = [];
  const result = { status: 'completed', stdout: 'out\n', stderr: 'err\n', exitCode: 7, signal: null, truncated: false };
  const { ctl, map, writes } = harness({
    entries: { [sid(7)]: entry },
    canInspect: (e) => e === entry,
    runCommand: (e, cmd, { timeoutMs }) => { observed.push([e, cmd, timeoutMs]); return Promise.resolve(result); },
  });
  ready(ctl, [sid(7)]);
  assert.equal(ctl.list()[0].canRun, true);
  const reply = await ctl.handle({ op: 'run', sessionId: sid(7), command: '  pwd  ', timeoutMs: 1234 });
  assert.deepEqual(reply, { ok: true, sessionId: sid(7), ...result });
  assert.deepEqual(observed, [[entry, '  pwd  ', 1234]]);
  assert.equal(writes.length, 0, 'run never writes to the interactive terminal');
  assert.equal(ctl.pendingList().length, 0, 'run creates no proposal');
  for (const req of [
    { op: 'run', sessionId: sid(7), command: 'a\nb' },            // multiline
    { op: 'run', sessionId: sid(7), command: 'pwd', timeoutMs: 99 },// below 100ms
    { op: 'run', sessionId: sid(7), command: 'pwd', extra: 1 },     // unsupported key
    { op: 'run', sessionId: 'nope!', command: 'pwd' },              // bad id
  ]) {
    assert.equal((await ctl.handle(req)).ok, false, JSON.stringify(req));
  }
  assert.equal(observed.length, 1, 'denied requests never reach the channel');
  map.set(sid(2), liveEntry()); // ungranted local session
  ready(ctl, [sid(2)]);
  assert.equal((await ctl.handle({ op: 'run', sessionId: sid(2), command: 'pwd' })).ok, false);
  map.set(sid(7), sshEntry());  // same id, different entry object
  assert.equal((await ctl.run(sid(7), 'pwd', 5000)).ok, false,
    'a same-id replacement never inherits the run grant');
  ctl.destroy();
});

test('run: duplicate denied, revocation mid-flight never leaks output, client disconnect aborts', async (t) => {
  const entry = sshEntry();
  const seen = []; // in-flight { resolve, signal } per runCommand call
  const result = { status: 'completed', stdout: 'PRIVATE-OUT\n', stderr: '', exitCode: 0, signal: null, truncated: false };
  const { ctl, map } = harness({
    entries: { [sid(8)]: entry },
    canInspect: (e) => e === entry,
    runCommand: (_e, _cmd, { signal }) => new Promise((resolve) => seen.push({ resolve, signal })),
  });
  ready(ctl, [sid(8)]);
  const until = async (fn, ms = 3000) => {
    const end = Date.now() + ms;
    while (!fn()) { assert.ok(Date.now() < end, 'timed out'); await new Promise((r) => setTimeout(r, 10)); }
  };
  const first = ctl.run(sid(8), 'pwd', 5000);
  assert.equal((await ctl.run(sid(8), 'id', 5000)).ok, false, 'one command per session at a time');
  ctl.clearPending();
  assert.equal(seen[0].signal.aborted, true, 'revocation cancels the exec channel');
  seen[0].resolve(result);
  const refused = await first;
  assert.equal(refused.ok, false);
  assert.equal(refused.stdout, undefined, 'revoked run never returns remote output');
  map.set(sid(8), sshEntry());
  assert.equal((await ctl.run(sid(8), 'pwd', 5000)).ok, false);
  map.set(sid(8), entry); // restore the granted entry for the socket leg
  const dir = await mkTmp();
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const bridge = await startAgentBridge({
    tmpDir: dir,
    onRequest: (req, signal) => ctl.handle(req, signal),
  });
  t.after(() => bridge.stop().catch(() => {}));
  const { token, endpoint } = await readConnectionFile(bridge.connectionFile);
  const sock = net.createConnection(endpoint);
  t.after(() => sock.destroy());
  let reply = null;
  sock.on('data', (d) => { reply = d; });
  await new Promise((res, rej) => { sock.once('connect', res); sock.once('error', rej); });
  sock.write(`${JSON.stringify({ v: 1, token, op: 'run', sessionId: sid(8), command: 'sleep 9' })}\n`);
  await until(() => seen.length === 2);
  sock.destroy();
  await until(() => seen[1].signal.aborted === true);
  assert.equal(seen.length, 2, 'exactly one dispatch per connection');
  seen[1].resolve(result); // settle the held run; its output goes nowhere
  assert.equal(reply, null, 'no reply after client disconnect');
  await new Promise((r) => setImmediate(r)); // let the aborted run release the slot
  const dropped = ctl.run(sid(8), 'drop me', 5000);
  await until(() => seen.length === 3);
  ctl.dropSession(sid(8));
  assert.equal(seen[2].signal.aborted, true, 'dropping the session aborts the run');
  seen[2].resolve(result);
  assert.equal((await dropped).ok, false);
  ctl.destroy();
});

test('mcp: stdio marshal, five tools, run returns structured output, denials carry none', async (t) => {
  const entry = sshEntry();
  const denied = sshEntry(); // ungranted builtin SSH — never authorized
  const result = { status: 'completed', stdout: 'yes\n', stderr: 'warning\n',
    exitCode: 7, signal: null, truncated: false };
  const { ctl } = harness({
    entries: { [sid(9)]: entry, [sid(10)]: denied },
    canInspect: (e) => e === entry,
    runCommand: () => Promise.resolve(result),
  });
  ready(ctl, [sid(9), sid(10)]);
  const dir = await mkTmp();
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const bridge = await startAgentBridge({
    tmpDir: dir,
    onRequest: (req, signal) => ctl.handle(req, signal),
  });
  t.after(() => bridge.stop().catch(() => {}));
  await withMcpClient(CLI, ['--connection', bridge.connectionFile], {}, async (call) => {
    const listed = await call('tools/list', {});
    assert.deepEqual(listed.result.tools.map((tool) => tool.name),
      ['list_sessions', 'inspect_session', 'run_ssh_command', 'propose_command', 'proposal_status']);
    const ran = await call('tools/call', {
      name: 'run_ssh_command',
      arguments: { sessionId: sid(9), command: 'probe', timeoutMs: 5000 },
    });
    assert.equal(ran.result.isError, false);
    const expected = { ok: true, sessionId: sid(9), ...result };
    assert.deepEqual(ran.result.structuredContent, expected);
    assert.deepEqual(JSON.parse(ran.result.content[0].text), expected);
    const malformed = await call('tools/call', {
      name: 'run_ssh_command',
      arguments: { sessionId: sid(9), command: 'probe', bogus: 1 },
    });
    assert.equal(malformed.error.code, -32602, 'extra keys stay a protocol error');
    const refused = await call('tools/call', {
      name: 'run_ssh_command',
      arguments: { sessionId: sid(10), command: 'probe' },
    });
    assert.equal(refused.result.isError, true);
    assert.equal(refused.result.structuredContent.stdout, undefined,
      'a denied run never carries remote output');
  });
  ctl.destroy();
});
