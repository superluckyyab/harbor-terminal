// Agent control/bridge/CLI coverage: unit-level review + audit rules with
// injected fakes, a real AF_UNIX socket bridge round-trip, a real temp
// audit file, and the standalone CLI over execFile. No Electron, no PTY.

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
const { appendAudit, readAudit, AUDIT_MAX_BYTES } = require('../agent-audit.cjs');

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

// Wired control with fakes; exposes the writes/audit for assertions.
function harness({ entries = {}, auditDir, writes = [], locked = false, expiryMs } = {}) {
  const map = new Map(Object.entries(entries));
  const auditPath = path.join(auditDir || fs.mkdtempSync(path.join(os.tmpdir(), 'ha-audit-')), 'audit.jsonl');
  const ctl = createAgentControl({
    auditPath,
    getEntry: (id) => map.get(id),
    entries: () => [...map.entries()],
    locked: () => locked,
    writeLine: (entry, text) => { writes.push([entry, text]); return true; },
    expiryMs,
    now: () => 1700000000000,
  });
  return { ctl, map, auditPath, writes };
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
    assert.deepEqual(Object.keys(r).sort(), ['canPropose', 'endpoint', 'id', 'kind', 'title']);
  }
  const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
  assert.equal(byId[sid(1)].canPropose, true);
  assert.equal(byId[sid(2)].canPropose, true);
  assert.equal(byId[sid(2)].endpoint, 'u@[fe80::1]:2222');
  for (const k of [sid(3), sid(4), sid(5), sid(6)]) {
    assert.equal(byId[k].canPropose, false, k);
  }
});

test('propose never writes or audits; wrong/unsupported/disconnected targets rejected', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ha-prop-'));
  const { ctl, map, auditPath, writes } = harness({ auditDir: dir });
  map.set(sid(1), liveEntry());
  ready(ctl, [sid(1)]);
  const r = ctl.propose(sid(1), 'pwd');
  assert.equal(r.ok, true);
  assert.equal(r.status, 'pending');
  assert.equal(writes.length, 0, 'propose must never write');
  assert.equal(fs.existsSync(auditPath), false, 'propose must never audit');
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

test('review approve: audit-before-write, exactly one command+CR, sent status', async () => {
  const { ctl, map, auditPath, writes } = harness();
  const entry = liveEntry();
  map.set(sid(1), entry);
  ready(ctl, [sid(1)]);
  const p = ctl.propose(sid(1), 'echo hi');
  const r = ctl.review(p.id, 'approve');
  assert.equal(r.ok, true);
  assert.equal(r.status, 'sent');
  assert.equal(writes.length, 1);
  assert.equal(writes[0][0], entry, 'writer pinned to the exact entry object');
  assert.equal(writes[0][1], 'echo hi\r');
  const lines = fs.readFileSync(auditPath, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(lines.length, 2);
  assert.equal(lines[0].type, 'dispatch');
  assert.equal(lines[0].command, 'echo hi');
  assert.equal(lines[0].session.id, sid(1));
  assert.equal(lines[1].type, 'outcome');
  assert.equal(lines[1].status, 'sent');
  assert.equal(lines[1].id, p.id);
  // Repeat review is blocked — a double click can never replay.
  assert.equal(ctl.review(p.id, 'approve').ok, false);
  assert.equal(writes.length, 1);
  ctl.destroy();
});

test('audit records exist before the wire write runs', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ha-order-'));
  const auditPath = path.join(dir, 'audit.jsonl');
  const map = new Map([[sid(1), liveEntry()]]);
  let sawAudit = false;
  const ctl = createAgentControl({
    auditPath,
    getEntry: (id) => map.get(id),
    entries: () => [...map.entries()],
    writeLine: () => {
      sawAudit = fs.existsSync(auditPath)
        && fs.readFileSync(auditPath, 'utf8').includes('"dispatching"');
      return true;
    },
    now: () => 1,
  });
  ctl.syncSessions([{ id: sid(1), title: 't', ready: true }]);
  const p = ctl.propose(sid(1), 'id');
  assert.equal(ctl.review(p.id, 'approve').status, 'sent');
  assert.equal(sawAudit, true, 'dispatch record must be flushed before writeLine');
  ctl.destroy();
});

test('audit append failure → fail closed, no write at all', () => {
  // auditPath inside a nonexistent directory: appendAudit throws.
  const { ctl, map, writes } = harness({ auditDir: '/nonexistent-dir-harbor-x' });
  map.set(sid(1), liveEntry());
  ready(ctl, [sid(1)]);
  const p = ctl.propose(sid(1), 'pwd');
  const r = ctl.review(p.id, 'approve');
  assert.equal(r.ok, true);
  assert.equal(r.status, 'not-sent');
  assert.equal(writes.length, 0);
  ctl.destroy();
});

test('write false → not-sent; write throw → delivery-unknown; outcomes recorded', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ha-out-'));
  const auditPath = path.join(dir, 'audit.jsonl');
  const map = new Map([[sid(1), liveEntry()]]);
  const modes = [() => false, () => { throw new Error('pty gone'); }];
  const statuses = [];
  for (const mode of modes) {
    const ctl = createAgentControl({
      auditPath,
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
  const lines = fs.readFileSync(auditPath, 'utf8').trim().split('\n').map(JSON.parse);
  const outcomes = lines.filter((l) => l.type === 'outcome').map((l) => l.status);
  assert.deepEqual(outcomes, ['not-sent', 'delivery-unknown']);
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

test('handle(): approve is never an external operation', () => {
  const { ctl } = harness();
  for (const op of ['approve', 'write', 'exec', 'read', 'close']) {
    assert.equal(ctl.handle({ op }).ok, false, op);
  }
  assert.equal(ctl.handle(null).ok, false);
  ctl.destroy();
});

// ---------- real audit file ----------

test('audit file: persists Unicode, skips torn lines, reload merges outcome', async () => {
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

test('audit cap: no room → dispatch refuses before any write', async () => {
  const dir = await mkTmp();
  const auditPath = path.join(dir, 'agent-audit.v1.jsonl');
  fs.writeFileSync(auditPath, Buffer.alloc(AUDIT_MAX_BYTES - 10, 0x20), { mode: 0o600 });
  const { ctl, map, writes } = harness({ auditDir: dir });
  // Point control at the nearly-full file.
  const audit2 = path.join(dir, 'agent-audit.v1.jsonl');
  const map2 = new Map([[sid(1), liveEntry()]]);
  const ctl2 = require('../agent-control.cjs').createAgentControl({
    auditPath: audit2,
    getEntry: (id) => map2.get(id),
    entries: () => [...map2.entries()],
    writeLine: (e, t) => { writes.push(t); return true; },
    now: () => 3,
  });
  ctl2.syncSessions([{ id: sid(1), title: 't', ready: true }]);
  const p = ctl2.propose(sid(1), 'pwd');
  assert.equal(ctl2.review(p.id, 'approve').status, 'not-sent');
  assert.equal(writes.length, 0, 'full audit must fail closed');
  ctl.destroy(); ctl2.destroy();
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

test('CLI: list/propose/status JSON end-to-end with real bridge', async (t) => {
  const { ctl, map } = harness();
  map.set(sid(1), liveEntry());
  map.set(sid(2), liveEntry({ kind: 'sftp' }));
  ready(ctl, [sid(1), sid(2)]);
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
  assert.deepEqual(ids.sort(), [sid(1), sid(2)].sort());
  assert.equal(list.sessions.find((s) => s.id === sid(1)).canPropose, true);
  assert.equal(list.sessions.find((s) => s.id === sid(2)).canPropose, false);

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
