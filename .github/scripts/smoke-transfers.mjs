import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { withMcpClient } from './smoke-mcp.cjs';
import { setTimeout as sleep } from 'node:timers/promises';
import { withSmokeViewport } from './smoke-viewport.mjs';
import { promisify } from 'node:util';
import { smokeOnekeys } from './smoke-onekeys.mjs';
import { startSshFixture, FIXTURE_USER, FIXTURE_PASSWORD, REMOTE_HOME } from './ssh-fixture.mjs';

const payload = Buffer.from(Array.from({ length: 38_913 }, (_, i) => i & 0xff));
const ascii = Buffer.from('transfer fixture\n');
const downloadNames = ['from-sz.bin', 'from-sz.txt'];
const resumeName = 'resume-large.bin';
const RESUME_SIZE = 65 * 1024 * 1024 + 257;
const execFileP = promisify(execFile);
const pane = '.terminal-host[data-file-drop="pane"]';

async function sha256File(p) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(p)) hash.update(chunk);
  return hash.digest('hex');
}

// Replace only the OS-modal responses. The app's ownership checks, rendered
// password prompt, native DropEvent, IPC handlers and on-disk writes are real.
async function installFixtureDialogs(inspector, { fingerprint, localDir, port, skillParent }) {
  const url = new URL(inspector);
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.protocol, 'ws:');
  const ws = new WebSocket(url);
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Inspector did not open')), 5000);
      ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('Inspector open failed')); }, { once: true });
    });
    const expression = `(() => {
      const {BrowserWindow, dialog} = process.mainModule.require('electron');
      BrowserWindow.getAllWindows()[0].setSize(1024, 650);
      const expected = ${JSON.stringify({ fingerprint, localDir, port, skillParent, remoteHome: REMOTE_HOME })};
      const message = dialog.showMessageBox;
      const open = dialog.showOpenDialog;
      dialog.showMessageBox = function(win, opts) {
        if (opts.title === 'SSH Host Key') {
          if (opts.defaultId !== 0 || !opts.detail.includes(expected.fingerprint)
            || !opts.message.includes('127.0.0.1:' + expected.port)) throw Error('Unexpected SSH trust prompt');
          return Promise.resolve({response:1});
        }
        if (opts.title === 'Upload files') {
          if (opts.defaultId !== 0 || !opts.detail.includes('will not be overwritten')
            || !opts.detail.startsWith(expected.remoteHome + '\\n\\n')
            || !opts.message.includes('127.0.0.1:' + expected.port)) throw Error('Unexpected SFTP consent prompt');
          return Promise.resolve({response:1});
        }
        return message.apply(this, arguments);
      };
      dialog.showOpenDialog = function(win, opts) {
        if (opts.title?.startsWith('Save ZMODEM files from ')) {
          if (!opts.properties.includes('openDirectory')
            || !opts.title.includes('127.0.0.1:' + expected.port)) throw Error('Unexpected ZMODEM destination picker');
          return Promise.resolve({canceled:false,filePaths:[expected.localDir]});
        }
        if (opts.title === 'Choose where to save the Harbor skill') {
          if (!opts.properties.includes('openDirectory')) throw Error('Unexpected skill destination picker');
          return Promise.resolve({canceled:false,filePaths:[expected.skillParent]});
        }
        return open.apply(this, arguments);
      };
      return true;
    })()`;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Inspector did not reply')), 5000);
      ws.addEventListener('message', ({ data }) => {
        const msg = JSON.parse(data);
        if (msg.id !== 1) return;
        clearTimeout(timer);
        if (msg.result?.result?.value === true) resolve();
        else reject(new Error(JSON.stringify(msg)));
      });
      ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, returnByValue: true } }));
    });
  } finally {
    ws.close();
  }
}

export async function smokeTransfers({ rz, sz, scratch, cdp, evaluate, waitFor, inspector, capture = async () => {}, profile, agentEnv }) {
  const out = path.join(scratch, 'outbound');
  const received = path.join(scratch, 'received');
  const serverDir = path.join(scratch, 'peer-files');
  const dropTree = path.join(out, 'drop-dir');
  const skillParent = path.join(scratch, 'skill-dest');
  await Promise.all([
    out, received, serverDir, skillParent,
    path.join(dropTree, 'sub'), path.join(dropTree, 'empty-sub'),
  ].map((dir) => mkdir(dir, { recursive: true })));
  const upload = path.join(out, 'pane-upload.bin');
  const cancelUpload = path.join(out, 'cancel-upload.bin');
  const rzDrops = ['rz-upload.bin', 'rz-empty.txt'].map((name) => path.join(out, name));
  const treeFiles = {
    'root-note.txt': ascii,
    'sub/nested.bin': payload,
  };
  await Promise.all([
    writeFile(upload, payload),
    writeFile(cancelUpload, payload),
    writeFile(rzDrops[0], payload),
    writeFile(rzDrops[1], Buffer.alloc(0)),
    ...downloadNames.map((name, i) => writeFile(path.join(serverDir, name), [payload, ascii][i])),
    ...Object.entries(treeFiles).map(([rel, data]) => writeFile(path.join(dropTree, rel), data)),
  ]);
  // Large resume fixture: patterned head + ascii tail, exclusive create.
  {
    const fh = await open(path.join(serverDir, resumeName), 'wx', 0o600);
    try {
      await fh.truncate(0);
      const chunk = Buffer.alloc(256 * 1024);
      for (let i = 0; i < chunk.length; i += 1) chunk[i] = (i * 7) & 0xff;
      let left = RESUME_SIZE;
      while (left > ascii.length) {
        const n = Math.min(chunk.length, left - ascii.length);
        await fh.write(chunk.subarray(0, n));
        left -= n;
      }
      await fh.write(ascii);
    } finally { await fh.close(); }
  }
  const resumeDigest = await sha256File(path.join(serverDir, resumeName));
  const fixture = await startSshFixture({ rz, sz, serverDir, downloadNames, resumeName });
  const byId = (id) => `document.getElementById(${JSON.stringify(id)})`;
  const text = (id) => evaluate(`${byId(id)}.textContent`);
  const hitPoint = (selector) => evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return null;
    const x = Math.round(r.x + r.width / 2);
    const y = Math.round(r.y + r.height / 2);
    return el.contains(document.elementFromPoint(x, y)) ? { x, y } : null;
  })()`);
  async function point(selector) {
    const at = await hitPoint(selector);
    assert.ok(at, `Visible control not found: ${selector}`);
    return at;
  }
  async function click(selector) {
    const at = await point(selector);
    await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', ...at, button: 'left', clickCount: 1 });
    await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', ...at, button: 'left', clickCount: 1 });
  }
  async function drop(selector, files) {
    const at = await point(selector);
    const data = { items: [], files, dragOperationsMask: 1 };
    for (const type of ['dragEnter', 'dragOver', 'drop']) {
      await cdp('Input.dispatchDragEvent', { type, ...at, data });
    }
  }
  const has = (id, pattern) => async () => pattern.test(await text(id));
  const hasTransfer = (pattern) => async () => pattern.test(
    await evaluate("document.querySelector('#transfer-jobs .transfer-summary')?.textContent ?? ''"));
  const transferCount = () => evaluate(`${byId('transfer-jobs')}.childElementCount`);
  const toggleTransfer = () => evaluate(`(() => {
    const view = [...document.querySelectorAll('.menu-label')].find(b => b.textContent === 'View');
    view.click();
    [...view.parentElement.querySelectorAll('.menu-drop button')].find(b => b.textContent === 'Transfer').click();
  })()`);
  const stageDir = path.join(received, '.harbor-zmodem');
  const singlePart = async () => {
    const names = await readdir(stageDir).catch(() => []);
    const parts = names.filter((n) => n.endsWith('.part'));
    return parts.length === 1 ? parts[0] : null;
  };
  try {
    const ws = await waitFor('loopback Node inspector', inspector);
    const fingerprint = `SHA256:${createHash('sha256').update(fixture.hostKey).digest('base64').replace(/=+$/, '')}`;
    await installFixtureDialogs(ws, { fingerprint, localDir: received, port: fixture.port, skillParent });

    // Download Skill… — the fixture dialog answers only the exact
    // directory picker; the exported folder holds the static SKILL.md and
    // the standalone CLI, nothing else.
    await evaluate(`${byId('dock-tab-agent')}.click()`);
    await waitFor('agent panel visible', () => evaluate(
      `!document.getElementById('agent-box').hidden`));
    await click('#agent-download');
    await waitFor('skill folder saved', has('status', /Saved the harbor-terminal skill folder/));
    const skillDir = path.join(skillParent, 'harbor-terminal');
    assert.deepEqual((await readdir(skillDir)).sort(), ['SKILL.md', 'harbor-agent.cjs'],
      'exactly the two skill files are exported');
    const skillText = await readFile(path.join(skillDir, 'SKILL.md'), 'utf8');
    assert.match(skillText, /^---\r?\n[\s\S]*name:\s*harbor-terminal[\s\S]*---/,
      'SKILL.md carries its frontmatter');
    const exportedCli = path.join(skillDir, 'harbor-agent.cjs');
    const { stdout: helpOut } = await execFileP(process.execPath, [exportedCli, '--help']);
    assert.match(helpOut, /exec SESSION_ID/, 'exported CLI runs standalone');
    assert.match(helpOut, /propose SESSION_ID/);
    assert.match(helpOut, /inspect SESSION_ID/);
    for (const name of ['SKILL.md', 'harbor-agent.cjs']) {
      const text = await readFile(path.join(skillDir, name), 'utf8');
      assert.equal(/"token"\s*:\s*"[A-Za-z0-9_-]{16,}"/.test(text), false,
        `${name} ships no credentials`);
      assert.equal(/BEGIN (RSA |OPENSSH |)PRIVATE KEY/.test(text), false,
        `${name} ships no private keys`);
    }
    console.log('Packaged Agent skill download: picker, exclusive folder export, standalone CLI passed.');
    const agentCli = (...args) => execFileP(process.execPath, [exportedCli, ...args], { env: agentEnv })
      .then(({ stdout }) => JSON.parse(stdout));
    const cliEnabled = (enabled) => () => evaluate(
      `${byId('agent-toggle')}.getAttribute('aria-checked') === ${JSON.stringify(String(enabled))}`);
    const consent = byId('agent-inspect-consent');
    const consentRow = byId('agent-inspect-option');
    const openConnection = () => evaluate(`(() => {
      ${byId('btn-new-tab')}.click();
      ${byId('host')}.value = '127.0.0.1';
      ${byId('port')}.value = ${JSON.stringify(String(fixture.port))};
      ${byId('user')}.value = ${JSON.stringify(FIXTURE_USER)};
    })()`);
    await openConnection();
    assert.equal(await evaluate(`!${consentRow}.hidden && ${consent}.disabled && !${consent}.checked`),
      true, 'authorization requires the Local CLI switch to be on');
    await evaluate(`${byId('btn-modal-cancel')}.click()`);
    await click('#agent-toggle');
    await waitFor('Local CLI enabled for SSH inspection', cliEnabled(true));
    await openConnection();
    assert.equal(await evaluate(`!${consentRow}.hidden && !${consent}.disabled && !${consent}.checked`),
      true, 'new built-in SSH sessions show unchecked terminal-control authorization');
    assert.equal(await evaluate(`${consentRow}.textContent.includes('Allow Local CLI to control this terminal')`),
      true, 'the connection grant explicitly discloses terminal control');
    await click('#agent-inspect-consent');
    await evaluate(`${byId('host')}.dispatchEvent(new Event('input', { bubbles: true }))`);
    assert.equal(await evaluate(`${consent}.checked`), false, 'editing an endpoint clears the grant');
    await click('#agent-inspect-consent');
    await evaluate(`${byId('btn-modal-cancel')}.click()`);
    await openConnection();
    assert.equal(await evaluate(`${consent}.checked`), false, 'canceling and reopening clears the grant');
    await withSmokeViewport({ cdp, evaluate, waitFor }, { width: 480, height: 360 }, async () => {
      await point('#agent-inspect-consent');
      await point('#btn-open');
      await capture('ssh-inspect-compact');
    });
    // DOM size alone is not hit-test readiness on Windows — wait until both
    // controls are physically clickable again before dispatching real clicks.
    await waitFor('hit-testable SSH connect controls after viewport restore',
      async () => Boolean(await hitPoint('#agent-inspect-consent') && await hitPoint('#btn-open')), 5000);
    await click('#agent-inspect-consent');
    await click('#btn-open');
    await waitFor('masked SSH password prompt', () => evaluate("Boolean(document.querySelector('#ssh-auth[open] input[type=password]'))"));
    await evaluate(`document.querySelector('#ssh-auth input[type=password]').value = ${JSON.stringify(FIXTURE_PASSWORD)}`);
    await click('#ssh-auth-go');
    const id = await waitFor('connected built-in SSH pane', () => evaluate(`document.querySelector(${JSON.stringify(pane)})?.dataset.dropSession`));
    const write = (s) => evaluate(`window.harbor.write(${JSON.stringify(id)}, ${JSON.stringify(s)})`);
    assert.equal(fixture.authentications, 1);
    const sessionFromCli = async (sid) => (await agentCli('list')).sessions.find((s) => s.id === sid);
    assert.equal((await sessionFromCli(id)).canInspect, true);
    await waitFor('CLI reports direct SSH terminal control', async () =>
      (await sessionFromCli(id)).canExec === true);
    const snapshot = { ok: true, sessionId: id, connection: 'connected', upload: null };
    assert.deepEqual(await agentCli('inspect', id), snapshot);
    assert.deepEqual(await agentCli('exec', id, '--command', 'probe'),
      { ok: true, sessionId: id, status: 'sent' });
    await waitFor('direct agent command reached the authorized SSH terminal', () => evaluate(
      `document.querySelector(${JSON.stringify(pane)})?.textContent.includes('__fixture_shell_resumed__')`));
    assert.equal(await evaluate(`!document.querySelector('dialog[open]') && ${byId('agent-pending')}.hidden`),
      true, 'inspection and direct execution must not prompt or queue a proposal');

    // MCP stdio server from the exported script: real protocol exchange,
    // run returns the exec channel's own captured output.
    await withMcpClient(exportedCli, [], { env: agentEnv }, async (call) => {
      const listed = await call('tools/list', {});
      assert.ok(listed.result.tools.some((tool) => tool.name === 'run_ssh_command'),
        'tools/list advertises run_ssh_command');
      const sessionsCall = await call('tools/call', { name: 'list_sessions', arguments: {} });
      const listedSessions = JSON.parse(sessionsCall.result.content[0].text);
      assert.equal(listedSessions.sessions.find((s) => s.id === id)?.canRun, true);
      const ran = await call('tools/call', {
        name: 'run_ssh_command',
        arguments: { sessionId: id, command: 'agent-result-probe' },
      });
      assert.equal(ran.result.isError, false);
      const expected = { ok: true, sessionId: id, status: 'completed',
        stdout: 'fixture stdout\n', stderr: 'fixture stderr\n',
        exitCode: 7, signal: null, truncated: false };
      assert.deepEqual(ran.result.structuredContent, expected);
      assert.deepEqual(JSON.parse(ran.result.content[0].text), expected);
      assert.equal(fixture.authentications, 1, 'run reuses the authenticated connection');
      assert.equal(await evaluate(
        `document.querySelector(${JSON.stringify(pane)})?.textContent.includes('fixture stdout')`),
        false, 'exec channel output never reaches the interactive pane');
      assert.deepEqual(await agentCli('run', id, '--command', 'agent-result-probe'), expected);
    });

    // A page-created file/DropEvent must never trigger an upload.
    await evaluate(`(() => {
      const d = new DataTransfer();
      d.items.add(new File(['no'], 'synthetic.bin'));
      document.querySelector(${JSON.stringify(pane)}).dispatchEvent(new DragEvent('drop', {dataTransfer:d,bubbles:true,cancelable:true}));
    })()`);
    assert.equal(await evaluate(`${byId('transfer-dock')}.hidden`), true);
    assert.equal(await transferCount(), 0);
    await drop(pane, [upload]);
    await waitFor('SSH pane drop upload in SFTP home', hasTransfer(/^Uploaded 1\/1/));
    assert.equal(await transferCount(), 1);
    assert.deepEqual(fixture.files.get(`${REMOTE_HOME}/pane-upload.bin`), payload);
    await drop(pane, [upload]);
    await waitFor('SFTP rejects existing file', hasTransfer(/file already exists/i));
    assert.equal(await transferCount(), 1, 'failure replaces success instead of adding a row');
    assert.deepEqual(fixture.files.get(`${REMOTE_HOME}/pane-upload.bin`), payload);

    // Native folder drop: nested files plus an empty subdirectory.
    await drop(pane, [dropTree]);
    await waitFor('SSH pane folder drop completes', hasTransfer(/^Uploaded 2\/2/));
    assert.equal(await transferCount(), 1, 'success replaces the previous failure');
    assert.equal(fixture.directories.has(`${REMOTE_HOME}/drop-dir`), true);
    assert.equal(fixture.directories.has(`${REMOTE_HOME}/drop-dir/sub`), true);
    assert.equal(fixture.directories.has(`${REMOTE_HOME}/drop-dir/empty-sub`), true);
    assert.deepEqual(fixture.files.get(`${REMOTE_HOME}/drop-dir/root-note.txt`), ascii);
    assert.deepEqual(fixture.files.get(`${REMOTE_HOME}/drop-dir/sub/nested.bin`), payload);

    // Hold the second WRITE so cancellation is tested after real, confirmed
    // progress without relying on timing or touching the SSH shell channel.
    const running = '#transfer-jobs .transfer-job[data-phase=running]';
    const cancelButton = `${running} button:not([hidden]):not(:disabled)`;
    await drop(pane, [cancelUpload]);
    await waitFor('SFTP second WRITE held', () => fixture.writeGate.reached);
    await waitFor('confirmed upload progress with Cancel available', () => evaluate(
      `document.querySelector('${running} progress')?.value > 0 && Boolean(document.querySelector('${cancelButton}'))`));
    const confirmed = fixture.files.get(`${REMOTE_HOME}/cancel-upload.bin`).length;
    assert.ok(confirmed > 0 && confirmed < payload.length);
    assert.deepEqual(await agentCli('inspect', id), {
      ...snapshot,
      upload: { phase: 'running', bytes: confirmed, totalBytes: payload.length },
    });
    assert.equal(await transferCount(), 1);
    await drop(pane, [upload]);
    await waitFor('second upload refused while current upload is active',
      has('status', /An SFTP transfer is already in progress/));
    assert.equal(await hasTransfer(/cancel-upload\.bin/)(), true, 'a rejected drop cannot replace the active row');
    await capture('transfer-active');
    await click('#transfer-hide');
    assert.equal(await evaluate(`${byId('transfer-dock')}.hidden`), true);
    await toggleTransfer();
    assert.equal(await evaluate(`${byId('transfer-dock')}.hidden`), false);
    assert.equal(await transferCount(), 1, 'hiding keeps the current job');
    await click(cancelButton);
    await waitFor('SFTP upload canceled', hasTransfer(/^Upload canceled.*Partial files/));
    assert.deepEqual(await agentCli('inspect', id), snapshot, 'no finished upload history is exposed');
    const partial = fixture.files.get(`${REMOTE_HOME}/cancel-upload.bin`);
    assert.ok(partial && partial.length > 0 && partial.length < payload.length);
    assert.deepEqual(partial, payload.subarray(0, partial.length));
    assert.equal(await transferCount(), 1, 'only the canceled result remains');
    assert.equal(fixture.authentications, 1, 'SFTP reuses the authenticated terminal connection');
    await capture('transfer-canceled');
    await click('#transfer-hide');
    await toggleTransfer();
    assert.equal(await transferCount(), 0, 'dismissing a result does not keep history');
    await click('#transfer-hide');
    console.log('Packaged built-in SSH and SFTP: password login, file/folder drops, exclusive creation, single current row and cancellation passed on one SSH connection.');

    await click('#agent-toggle');
    await waitFor('Local CLI off revokes inspection', cliEnabled(false));
    await click('#agent-toggle');
    await waitFor('Local CLI restarted', cliEnabled(true));
    assert.equal((await sessionFromCli(id)).canInspect, false, 'restarting the bridge must not restore the SSH grant');
    assert.equal((await sessionFromCli(id)).canExec, false);
    assert.equal((await sessionFromCli(id)).canRun, false);
    await withMcpClient(exportedCli, [], { env: agentEnv }, async (call) => {
      const denied = await call('tools/call', {
        name: 'run_ssh_command',
        arguments: { sessionId: id, command: 'agent-result-probe' },
      });
      assert.equal(denied.result.isError, true);
      assert.equal(denied.result.structuredContent.ok, false);
      assert.equal(denied.result.structuredContent.stdout, undefined,
        'a denied run never carries remote output');
    });
    await assert.rejects(agentCli('inspect', id), (err) => {
      assert.equal(err.code, 1);
      assert.deepEqual(JSON.parse(err.stdout), { ok: false, error: 'session is not authorized for inspection' });
      return true;
    });
    await assert.rejects(agentCli('exec', id, '--command', 'probe'), (err) => {
      assert.equal(err.code, 1);
      assert.deepEqual(JSON.parse(err.stdout), { ok: false, error: 'session cannot accept direct execution' });
      return true;
    });
    await click('#agent-toggle');
    await waitFor('Local CLI restored to off', cliEnabled(false));
    console.log('Packaged Agent SSH control: once-per-connection opt-in, direct exec without confirmation, live upload counters, and revocation passed.');

    // Starting automatic ZMODEM replaces a finished SFTP display.
    await drop(pane, [upload]);
    await waitFor('finished SFTP row before automatic rz', hasTransfer(/file already exists/i));

    const rzIndex = fixture.peerRuns.length;
    assert.equal(await write('rz\r'), true);
    await waitFor('automatic rz offer', has('zmodem-auto-text', /ZMODEM upload/));
    assert.equal(await transferCount(), 0, 'automatic rz offer dismisses the finished SFTP row');
    assert.equal(await evaluate(`${byId('zmodem-auto-policy-row')}.hidden`), false);
    assert.equal(await evaluate(`[...${byId('zmodem-auto-policy')}.options].filter(o=>!o.disabled).length`), 7,
      'send offers 7 enabled policies (newer-and-larger hidden)');
    await capture('zmodem-offer');
    await drop(pane, [dropTree]);
    await waitFor('automatic rz refuses a folder without consuming the offer',
      has('status', /ZMODEM sends files only/));
    assert.equal(await evaluate(`${byId('zmodem-auto')}.dataset.phase`), 'offer');
    await drop(pane, rzDrops);
    await waitFor('rz transfer completion', has('zmodem-auto-text', /^ZMODEM complete/), 30000);
    await waitFor('real rz exits', () => fixture.peerRuns[rzIndex]?.code !== undefined);
    assert.equal(fixture.peerRuns[rzIndex].code, 0, fixture.peerRuns[rzIndex].diagnostic);
    assert.deepEqual(await readFile(path.join(serverDir, 'rz-upload.bin')), payload);
    assert.deepEqual(await readFile(path.join(serverDir, 'rz-empty.txt')), Buffer.alloc(0));
    assert.equal(fixture.files.has(`${REMOTE_HOME}/rz-upload.bin`), false, 'An rz drop must not route via SFTP');

    await drop(pane, [upload]);
    await waitFor('terminal drop returns to SFTP after automatic rz', hasTransfer(/file already exists/i));
    assert.equal(await evaluate(`${byId('zmodem-auto')}.hidden`), true,
      'new SFTP transfer dismisses the finished ZMODEM result');

    const szIndex = fixture.peerRuns.length;
    assert.equal(await write('sz\r'), true);
    await waitFor('automatic sz offer', has('zmodem-auto-text', /ZMODEM download/));
    await click('#zmodem-auto-choose');
    await waitFor('sz transfer completion', has('zmodem-auto-text', /^ZMODEM complete/), 30000);
    await waitFor('real sz exits', () => fixture.peerRuns[szIndex]?.code !== undefined);
    assert.equal(fixture.peerRuns[szIndex].code, 0, fixture.peerRuns[szIndex].diagnostic);
    assert.deepEqual(await readFile(path.join(received, downloadNames[0])), payload);
    assert.deepEqual(await readFile(path.join(received, downloadNames[1])), ascii);

    const czIndex = fixture.peerRuns.length;
    assert.equal(await write('rz\r'), true);
    await waitFor('second rz offer', has('zmodem-auto-text', /ZMODEM upload/));
    assert.equal(await write('\x03'), true);
    await waitFor('rz canceled by Ctrl+C', has('zmodem-auto-text', /canceled/i));
    await waitFor('canceled rz exits', () => fixture.peerRuns[czIndex]?.code !== undefined);
    await sleep(350); // bounded protocol tail drain after cancellation
    await sleep(1800); // documented arbiter suppression window after a cancel

    // >64 MiB staged download, canceled mid-flight, then resumed.
    const r1Index = fixture.peerRuns.length;
    assert.equal(await write('sz-resume\r'), true);
    await waitFor('resume sz offer', has('zmodem-auto-text', /ZMODEM download/));
    assert.equal(await evaluate(`${byId('zmodem-auto-policy-row')}.hidden`), false);
    assert.equal(await evaluate(`[...${byId('zmodem-auto-policy')}.options].filter(o=>!o.disabled).length`), 7,
      'receive offers 7 enabled policies (newer-or-larger hidden)');
    // Default policy (Skip) — a fresh stage with no destination file.
    await click('#zmodem-auto-choose');
    const partName = await waitFor('staged .part receiving ≥64 KiB', async () => {
      const name = await singlePart();
      if (!name) return null;
      const st = await stat(path.join(stageDir, name)).catch(() => null);
      return st && st.size >= 64 * 1024 ? name : null;
    }, 60000);
    await waitFor('wire phase progress', () => evaluate(`${byId('zmodem-auto')}.dataset.phase === 'wire'`));
    await waitFor('wire bytes in transfer bar', () => evaluate(`${byId('zmodem-auto-progress')}.value > 0`));
    await capture('zmodem-transfer');
    // The in-flow bar is pinned inside the offering pane; exactly one
    // progress control on wire and no policy row.
    assert.equal(await evaluate(`(() => {
      const p = ${byId('zmodem-auto')}.parentElement;
      return p?.classList.contains('pane')
        && Boolean(p.querySelector('.terminal-host[data-file-drop="pane"]'));
    })()`), true, 'zmodem bar pinned inside the offering pane');
    assert.equal(await evaluate(`document.querySelectorAll('#zmodem-auto:not([hidden]) progress').length`), 1);
    assert.equal(await evaluate(`${byId('zmodem-auto-policy-row')}.hidden`), true);
    await click('#zmodem-auto-cancel');
    await waitFor('canceled sz-resume peer exits', () => fixture.peerRuns[r1Index]?.code !== undefined, 30000);
    assert.equal(await stat(path.join(received, resumeName)).then(() => true, () => false), false,
      'no visible final while partial');
    {
      const st = await stat(path.join(stageDir, partName));
      assert.ok(st.size > 0 && st.size < RESUME_SIZE, `partial staged at ${st.size}`);
    }
    await sleep(1800); // arbiter suppression window after a cancel

    const r2Index = fixture.peerRuns.length;
    assert.equal(await write('sz-resume\r'), true);
    await waitFor('second resume sz offer', has('zmodem-auto-text', /ZMODEM download/));
    await evaluate(`${byId('zmodem-auto-policy')}.value = 'resume'`);
    await click('#zmodem-auto-choose');
    await waitFor('resumed sz completion', has('zmodem-auto-text', /^ZMODEM complete.*1 resumed/), 120000);
    await waitFor('resumed sz peer exits', () => fixture.peerRuns[r2Index]?.code !== undefined, 30000);
    assert.equal(fixture.peerRuns[r2Index].code, 0, fixture.peerRuns[r2Index].diagnostic);
    {
      const finalPath = path.join(received, resumeName);
      const st = await stat(finalPath);
      assert.equal(st.size, RESUME_SIZE);
      assert.equal(await sha256File(finalPath), resumeDigest);
      assert.deepEqual(await readdir(stageDir), [], 'no leftover entries after publish');
    }

    await sleep(350);
    assert.equal(await write('probe\r'), true);
    await waitFor('SSH shell usable after transfer and cancel', () => evaluate(`
      [...document.querySelectorAll('#terminal-area .xterm-rows > div')]
        .some(row=>row.textContent.includes('__fixture_shell_resumed__'))
    `));
    assert.equal(fixture.authentications, 1);
    console.log('Packaged automatic ZMODEM: real rz and sz, multi-file byte equality, cancellation, >64 MiB staged resume and resumed SSH shell passed.');
    await smokeOnekeys({ cdp, evaluate, waitFor, capture, fixture, profile });
    console.log('Packaged OneKeys: locked Manager, vault save/reveal/cancel, endpoint detach and saved-password SSH login passed.');
  } catch (err) {
    console.error('Transfer status:', await evaluate("document.querySelector('#transfer-jobs .transfer-summary')?.textContent ?? ''").catch(() => ''), await text('zmodem-auto-text').catch(() => ''));
    console.error('lrzsz peers:', fixture.peerRuns);
    throw err;
  } finally {
    await fixture.close();
  }
}
