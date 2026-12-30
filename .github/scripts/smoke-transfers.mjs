import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { withSmokeViewport } from './smoke-viewport.mjs';
import { promisify } from 'node:util';
import { smokeOnekeys } from './smoke-onekeys.mjs';
import { startSshFixture, FIXTURE_USER, FIXTURE_PASSWORD, REMOTE_HOME } from './ssh-fixture.mjs';

const payload = Buffer.from(Array.from({ length: 38_913 }, (_, i) => i & 0xff));
const ascii = Buffer.from('transfer fixture\n');
const downloadNames = ['from-sz.bin', 'from-sz.txt'];
const resumeName = 'resume-large.bin';
const CANCEL_UPLOAD_SIZE = 4 * 1024 * 1024;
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
      const updateSmoke = ${process.platform === 'win32' && process.arch === 'x64'};
      const originalFetch = globalThis.fetch;
      const latestUrl = 'https://api.github.com/repos/superluckyyab/harbor-terminal/releases/latest';
      let updateFetch = null;
      if (updateSmoke) {
        updateFetch = function(url, opts) {
          if (url !== latestUrl) {
            if (/^(?:https?:)?\\/\\/(?:api\\.github\\.com\\/repos\\/superluckyyab\\/harbor-terminal(?:\\/|$)|github\\.com\\/superluckyyab\\/harbor-terminal(?:\\/|$)|(?:release-assets|objects)\\.githubusercontent\\.com\\/)/i.test(String(url))) {
              throw Error('Unexpected update download');
            }
            return originalFetch.apply(this, arguments);
          }
          const name = 'Harbor-Terminal-999.0.0-windows-x64.zip';
          return Promise.resolve(new Response(JSON.stringify({
            tag_name: 'v999.0.0', draft: false, prerelease: false,
            assets: [{ name, state: 'uploaded', size: 1234, digest: 'sha256:' + '0'.repeat(64),
              browser_download_url: 'https://github.com/superluckyyab/harbor-terminal/releases/download/v999.0.0/' + name }],
          }), { status: 200 }));
        };
        globalThis.fetch = updateFetch;
      }
      dialog.showMessageBox = function(win, opts) {
        if (opts.title === 'Check for Updates') {
          if (globalThis.fetch === updateFetch) globalThis.fetch = originalFetch;
          if (!updateSmoke || opts.defaultId !== 0 || opts.cancelId !== 0 || opts.noLink !== true
            || opts.buttons.join('|') !== 'Cancel|Download Update'
            || !opts.detail.includes('Current: ') || !opts.detail.includes('Latest stable: 999.0.0')
            || !opts.detail.includes('SHA-256') || !opts.detail.includes('manually')) {
            throw Error('Unexpected update confirmation');
          }
          return Promise.resolve({response:0});
        }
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
        if (opts.title === 'ZMODEM upload') {
          if (opts.defaultId !== 0 || !opts.message.includes('127.0.0.1:' + expected.port)
            || !opts.detail.includes('type "rz" and press Enter in this terminal')
            || !opts.detail.includes('empty shell prompt in the destination directory')
            || !opts.detail.includes('Existing files are skipped')) throw Error('Unexpected ZMODEM consent prompt');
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
  const emptyUpload = path.join(out, 'pane-empty.txt');
  const cancelUpload = path.join(out, 'cancel-upload.bin');
  const missingRzUpload = path.join(out, 'missing-rz.bin');
  const rzDrops = ['rz-upload.bin', 'rz-empty.txt'].map((name) => path.join(out, name));
  const treeFiles = {
    'root-note.txt': ascii,
    'sub/nested.bin': payload,
  };
  let resumeDigest = null;
  if (rz) {
    const cancelPayload = Buffer.alloc(CANCEL_UPLOAD_SIZE);
    for (let i = 0; i < cancelPayload.length; i += 1) cancelPayload[i] = (i * 13) & 0xff;
    await Promise.all([
      writeFile(upload, payload),
      writeFile(emptyUpload, Buffer.alloc(0)),
      writeFile(cancelUpload, cancelPayload),
      writeFile(missingRzUpload, ascii),
      writeFile(rzDrops[0], payload),
      writeFile(rzDrops[1], Buffer.alloc(0)),
      ...downloadNames.map((name, i) => writeFile(path.join(serverDir, name), [payload, ascii][i])),
      ...Object.entries(treeFiles).map(([rel, data]) => writeFile(path.join(dropTree, rel), data)),
    ]);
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
    resumeDigest = await sha256File(path.join(serverDir, resumeName));
  }
  const fixture = await startSshFixture({
    rz, sz, serverDir, ...(rz ? { downloadNames, resumeName } : {}),
  });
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
  async function clickText(selector, wanted) {
    const at = await evaluate(`(() => {
      const el = [...document.querySelectorAll(${JSON.stringify(selector)})]
        .find((item) => item.textContent.trim() === ${JSON.stringify(wanted)});
      if (!el) return null;
      const r = el.getBoundingClientRect();
      const x = Math.round(r.x + r.width / 2), y = Math.round(r.y + r.height / 2);
      return el.contains(document.elementFromPoint(x, y)) ? { x, y } : null;
    })()`);
    assert.ok(at, `Visible ${wanted} control not found`);
    await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', ...at, button: 'left', clickCount: 1 });
    await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', ...at, button: 'left', clickCount: 1 });
  }
  async function wheel(selector, deltaY) {
    const at = await point(selector);
    await cdp('Input.dispatchMouseEvent', { type: 'mouseWheel', ...at, deltaX: 0, deltaY });
  }
  async function dragBy(selector, deltaX, deltaY = 0) {
    const at = await point(selector);
    await cdp('Input.dispatchMouseEvent', {
      type: 'mousePressed', ...at, button: 'left', clickCount: 1,
    });
    await cdp('Input.dispatchMouseEvent', {
      type: 'mouseMoved', x: at.x + deltaX, y: at.y + deltaY, button: 'left', buttons: 1,
    });
    await cdp('Input.dispatchMouseEvent', {
      type: 'mouseReleased', x: at.x + deltaX, y: at.y + deltaY, button: 'left', clickCount: 1,
    });
  }
  async function scrollTerminalToBottom() {
    for (let index = 0; index < 40; index += 1) {
      await wheel('#terminal-area .pane.active .xterm-screen', 240);
    }
  }
  async function scrollTerminalToTop() {
    for (let index = 0; index < 40; index += 1) {
      await wheel('#terminal-area .pane.active .xterm-screen', -240);
    }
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

    if (process.platform === 'win32' && process.arch === 'x64') {
      await clickText('.menu-label', 'Help');
      await clickText('.menu-drop button', 'Check for Updates…');
      await waitFor('update check canceled', () => evaluate(
        `document.getElementById('status').textContent === 'Update canceled.'`));
    }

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
    const agentCliStdin = (args, value) => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [exportedCli, ...args], {
        env: agentEnv, stdio: ['pipe', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8').on('data', (text) => { stdout += text; });
      child.stderr.setEncoding('utf8').on('data', (text) => { stderr += text; });
      child.once('error', reject);
      child.once('close', (code) => {
        if (code !== 0) {
          reject(Object.assign(new Error(`Agent CLI exited ${code}: ${stderr}`), { stdout, stderr, code }));
          return;
        }
        try { resolve(JSON.parse(stdout)); } catch (error) { reject(error); }
      });
      child.stdin.end(JSON.stringify(value));
    });
    const cliEnabled = (enabled) => () => evaluate(
      `${byId('agent-toggle')}.getAttribute('aria-checked') === ${JSON.stringify(String(enabled))}`);
    const strip = '#ctx-takeover';
    const stripBtn = '#btn-takeover';
    const openConnection = () => evaluate(`(() => {
      ${byId('btn-ctx-new')}.click();
      ${byId('host')}.value = '127.0.0.1';
      ${byId('port')}.value = ${JSON.stringify(String(fixture.port))};
      ${byId('user')}.value = ${JSON.stringify(FIXTURE_USER)};
    })()`);
    await openConnection();
    assert.equal(await evaluate(`!${byId('agent-inspect-option')}`),
      true, 'terminal control moved to the context-row takeover button');
    await evaluate(`${byId('btn-modal-cancel')}.click()`);
    await click('#agent-toggle');
    await waitFor('Local CLI enabled for SSH inspection', cliEnabled(true));
    await openConnection();
    await withSmokeViewport({ cdp, evaluate, waitFor }, { width: 480, height: 360 }, async () => {
      await point('#btn-modal-cancel');
      await point('#btn-open');
      await capture('ssh-inspect-compact');
    });
    // DOM size alone is not hit-test readiness on Windows — wait until the
    // control is physically clickable again before dispatching real clicks.
    await waitFor('hit-testable SSH connect controls after viewport restore',
      async () => Boolean(await hitPoint('#btn-open')), 5000);
    await click('#btn-open');
    // The takeover controls only render for the active pane — the session
    // must be selected before they are checked below.
    await waitFor('masked SSH password prompt', () => evaluate(
      "Boolean(document.querySelector('#ssh-auth[open] #ssh-auth-fields .auth-secret-row input[type=password]'))"));
    assert.equal(await evaluate("document.querySelector('#ssh-auth-onekey-wrap').hidden"), true,
      'picker is hidden when no saved passwords or alternate methods are offered');
    assert.equal(await evaluate("document.querySelector('#ssh-auth-fields input[aria-label=\"Username\"]').value"), FIXTURE_USER,
      'manual SSH password prompt shows the fixture username');
    assert.equal(await evaluate("document.querySelector('#ssh-auth-fields input[aria-label=\"Username\"]').disabled"), false,
      'manual SSH username remains editable');
    assert.equal(await evaluate("document.querySelector('#ssh-auth-remember-wrap').hidden"), false,
      'password Remember option remains visible without presets');
    assert.equal(await evaluate("document.getElementById('ssh-auth-remember').checked"), false,
      'password remembering is unchecked by default');
    await click('#ssh-auth-fields .auth-secret-row .auth-eye');
    assert.equal(await evaluate("document.querySelector('#ssh-auth-fields .auth-secret-row input').type"), 'text',
      'password eye reveals the field');
    await click('#ssh-auth-fields .auth-secret-row .auth-eye');
    assert.equal(await evaluate("document.querySelector('#ssh-auth-fields .auth-secret-row input').type"), 'password',
      'password eye masks the field again');
    await evaluate(`document.querySelector('#ssh-auth-fields .auth-secret-row input[type=password]').value = ${JSON.stringify(FIXTURE_PASSWORD)}`);
    await click('#ssh-auth-go');
    const id = await waitFor('connected built-in SSH pane', () => evaluate(`document.querySelector(${JSON.stringify(pane)})?.dataset.dropSession`));
    const write = (s) => evaluate(`window.harbor.write(${JSON.stringify(id)}, ${JSON.stringify(s)})`);
    assert.equal(fixture.authentications, 1);

    // The session address is ordinary selectable text: a drag selects a
    // partial substring, double-click selects only the host (not the port),
    // and trusted Ctrl+C routes through the clipboard without terminal input.
    await dragBy('#ctx-target', -18);
    assert.equal(await evaluate(`(() => {
      const sel = window.getSelection();
      const text = sel ? sel.toString() : '';
      const full = document.getElementById('ctx-target').textContent;
      return text.length > 0 && text.length < full.length
        && document.getElementById('ctx-target').contains(sel.anchorNode);
    })()`), true, 'dragging the address selects a partial substring');
    const targetAt = await point('#ctx-target');
    for (const clickCount of [1, 2]) {
      await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', ...targetAt, button: 'left', clickCount });
      await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', ...targetAt, button: 'left', clickCount });
    }
    assert.equal(await evaluate(`window.getSelection().toString()`), '127.0.0.1',
      'double-click selects exactly the host without the port');
    assert.equal(await evaluate(`document.activeElement?.id || ''`), 'ctx-target',
      'double-click leaves the session address focused');
    const copyModifier = process.platform === 'darwin' ? 4 : 2;
    await cdp('Input.dispatchKeyEvent', {
      type: 'keyDown', key: 'c', code: 'KeyC', modifiers: copyModifier,
      nativeVirtualKeyCode: 67, windowsVirtualKeyCode: 67,
    });
    await cdp('Input.dispatchKeyEvent', {
      type: 'keyUp', key: 'c', code: 'KeyC', modifiers: copyModifier,
      nativeVirtualKeyCode: 67, windowsVirtualKeyCode: 67,
    });
    try {
      await waitFor('Ctrl+C copied selected host', () => evaluate(
        `document.getElementById('status')?.textContent === 'Copied selection.'`));
    } catch (error) {
      const diagnostics = await evaluate(`(() => {
        const selection = window.getSelection();
        const status = document.getElementById('status')?.textContent || '';
        return {
          activeElement: document.activeElement?.id || '',
          documentHasFocus: document.hasFocus(),
          userActivationActive: navigator.userActivation?.isActive === true,
          hostSelectionExpected: selection?.toString() === '127.0.0.1',
          copyErrorStatus: status === 'Copy requires a focused window and a user gesture.',
        };
      })()`);
      throw new Error(`Ctrl+C copy status diagnostics: ${JSON.stringify(diagnostics)}`, { cause: error });
    }
    await cdp('Input.dispatchKeyEvent', {
      type: 'keyDown', key: 'a', code: 'KeyA', modifiers: 2, windowsVirtualKeyCode: 65,
    });
    await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', modifiers: 2, windowsVirtualKeyCode: 65 });
    assert.equal(await evaluate(`window.getSelection().toString()`), `127.0.0.1:${fixture.port}`,
      'Ctrl/Cmd+A selects the full focused address including its port');
    await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', ...targetAt, button: 'right', clickCount: 1 });
    await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', ...targetAt, button: 'right', clickCount: 1 });
    assert.deepEqual(await evaluate(`[...document.querySelectorAll('.popup-menu button')].map((b) => b.textContent)`),
      ['Copy selection', 'Copy IP', 'Copy address'], 'address context menu keeps copy actions');
    await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape' });
    await clickText('.menu-label', 'Edit');
    await clickText('.menu-drop button', 'Paste…');
    await waitFor('Paste dialog opened from Edit menu', () => evaluate(
      `document.getElementById('paste-dialog')?.open === true`));
    assert.equal(await evaluate(
      `document.getElementById('paste-text')?.value === '127.0.0.1'`), true,
    'Paste dialog reads the copied host clipboard text');
    await click('#paste-cancel');
    await waitFor('Paste dialog cancelled', () => evaluate(
      `document.getElementById('paste-dialog')?.open !== true`));
    const sessionFromCli = async (sid) => (await agentCli('list')).sessions.find((s) => s.id === sid);
    // Takeover controls on the context row: off by default, Start grants,
    // Stop revokes. They are hidden until a built-in SSH pane is active.
    assert.equal(await evaluate(`!${byId('btn-takeover')}.hidden && !${byId('ctx-takeover')}.hidden`), true,
      'built-in SSH pane shows the takeover controls');
    assert.equal(await evaluate(`!document.querySelector('${strip}').classList.contains('active')`), true,
      'takeover is off until the user presses Start');
    assert.equal((await sessionFromCli(id)).takeover, false);
    await click(stripBtn);
    await waitFor('takeover active after Start', async () =>
      (await sessionFromCli(id))?.takeover === true);
    assert.equal(await evaluate(`document.querySelector('${strip}').classList.contains('active')`), true,
      'red dot marks the dsh-controlled pane');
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

    // Stop pauses dsh control without closing the session; Start resumes it.
    await click(stripBtn);
    await waitFor('takeover off after Stop', async () =>
      (await sessionFromCli(id))?.takeover === false);
    assert.equal(await evaluate(`!document.querySelector('${strip}').classList.contains('active')`), true,
      'stopping clears the red dot');
    const blockedExec = await agentCli('exec', id, '--command', 'blocked')
      .catch((err) => JSON.parse(err.stdout || '{}'));
    assert.equal(blockedExec.ok, false,
      'stopped takeover rejects further exec writes');

    const openLogViewer = async () => {
      await clickText('.menu-label', 'Tool');
      await clickText('.menu-drop button', 'Open Log Viewer');
      return waitFor('new Log Viewer tab', () => evaluate(`
        document.querySelector('#terminal-area .pane.active .log-toolbar')
          ? document.querySelector('#terminal-area .pane.active').dataset.sessionId
          : null
      `));
    };
    let logId = await openLogViewer();
    assert.notEqual(logId, id);
    const logSession = async () => (await agentCli('list')).sessions.find((s) => s.id === logId);
    await waitFor('Log Viewer appears in Agent list', async () => (await logSession())?.kind === 'logs');
    await waitFor('initial fake journal entries collected', () => evaluate(`
      document.querySelector('#terminal-area .pane.active .log-count')?.textContent.startsWith('5 /')
        && document.querySelector('#terminal-area .pane.active .log-source-status')?.textContent === 'journal'
    `));
    await waitFor('initial fake journal batch rendered', () => evaluate(`
      document.querySelector('#terminal-area .pane.active .xterm-rows')?.textContent
        .includes('fixture note already in scrollback')
    `));
    assert.equal((await sessionFromCli(id)).takeover, false);
    assert.equal((await logSession()).takeover, false);
    assert.equal(await evaluate(`document.querySelector('#terminal-area .pane.active .log-empty')?.hidden`), true,
      'journal entries are visible without dsh on either tab');
    console.log('Manual Log Viewer rendered journal entries with both dsh grants off.');

    // Group-by-IP is a one-shot visual ordering operation. A temporary local
    // tab is independent because it has no network host, while the live SSH
    // tab and its Log Viewer share 127.0.0.1 even across the drag scramble.
    await evaluate(`(() => {
      document.getElementById('btn-ctx-new').click();
      document.querySelector('input[name="proto"][value="local"]').click();
      document.getElementById('connect-form').requestSubmit();
    })()`);
    const localId = await waitFor('temporary local tab active', () => evaluate(`(() => {
      const active = document.querySelector('#terminal-area .pane.active');
      const sid = active?.dataset.sessionId;
      return active?.querySelector('.xterm') && sid !== ${JSON.stringify(logId)} && sid !== ${JSON.stringify(id)}
        ? sid : null;
    })()`));
    assert.ok(localId && localId !== id, 'temporary local tab has a distinct center id');
    await click(`#tabs li[data-sid="${logId}"] .tab`);
    await waitFor('log selected before tab grouping', () => evaluate(
      `document.querySelector('#terminal-area .pane.active')?.dataset.sessionId === ${JSON.stringify(logId)}`));
    const beforeGroup = await evaluate(`(() => ({
      active: document.querySelector('#terminal-area .pane.active')?.dataset.sessionId || null,
      split: document.querySelector('#terminal-area .pane.split-secondary')?.dataset.sessionId || null,
      order: [...document.querySelectorAll('#tabs li[data-sid]')].map((li) => li.dataset.sid),
    }))()`);
    assert.deepEqual(beforeGroup.order, [id, logId, localId], 'new local tab starts after SSH and log');
    const dragDelta = await evaluate(`(() => {
      const ssh = document.querySelector('#tabs li[data-sid="' + ${JSON.stringify(id)} + '"]').getBoundingClientRect();
      const local = document.querySelector('#tabs li[data-sid="' + ${JSON.stringify(localId)} + '"] .tab').getBoundingClientRect();
      return ssh.left + ssh.width * 0.75 - (local.left + local.width / 2);
    })()`);
    await dragBy(`#tabs li[data-sid="${localId}"] .tab`, dragDelta);
    await waitFor('local tab dragged between SSH and log', () => evaluate(
      `[...document.querySelectorAll('#tabs li[data-sid]')].map((li) => li.dataset.sid).join(',')`
        + ` === ${JSON.stringify([id, localId, logId].join(','))}`));
    assert.equal(await evaluate(`document.querySelector('#terminal-area .pane.active')?.dataset.sessionId`), logId,
      'dragging preserves the active Log Viewer');
    await click('#btn-organize-tabs');
    await waitFor('tabs grouped by IP', () => evaluate(
      `[...document.querySelectorAll('#tabs li[data-sid]')].map((li) => li.dataset.sid).join(',')`
        + ` === ${JSON.stringify([id, logId, localId].join(','))}`));
    const afterGroup = await evaluate(`(() => ({
      active: document.querySelector('#terminal-area .pane.active')?.dataset.sessionId || null,
      split: document.querySelector('#terminal-area .pane.split-secondary')?.dataset.sessionId || null,
      modal: Boolean(document.querySelector('#modal-overlay[open]')),
    }))()`);
    assert.equal(afterGroup.active, logId, 'grouping preserves the active Log Viewer');
    assert.equal(afterGroup.split, beforeGroup.split, 'grouping preserves split state');
    assert.equal(afterGroup.modal, false, 'grouping does not open New Session');
    await click(`#tabs li[data-sid="${localId}"] .close`);
    await waitFor('temporary local tab closed', () => evaluate(
      `!document.querySelector('#tabs li[data-sid="${localId}"]')`));
    assert.equal(await evaluate(`document.querySelector('#terminal-area .pane.active')?.dataset.sessionId`), logId,
      'closing temporary local leaves the Log Viewer active');
    const splitWasEnabled = await evaluate(
      `document.querySelector('#btn-split')?.getAttribute('aria-pressed') === 'true'`);
    await click('#terminal-area .pane.active .log-sudo');
    await waitFor('sudo log reader confirmation', () => evaluate(
      `document.querySelector('#prompt-dialog[open] #prompt-select')?.value === 'journal'`));
    await click('#prompt-ok');
    await waitFor('private sudo prompt', () => evaluate(
      `document.querySelector('#ssh-auth[open] #ssh-auth-title')?.textContent === 'Log Viewer: sudo'`));
    assert.equal(await evaluate(`document.querySelector('#ssh-auth-remember-wrap').hidden
      && document.querySelector('#ssh-auth-onekey-wrap').hidden`), true);
    await evaluate(`document.querySelector('#ssh-auth-fields input[type=password]').value = 'fixture-sudo-only'`);
    await click('#ssh-auth-go');
    const sudoId = await waitFor('sudo fixture logs displayed', () => evaluate(`(() => {
      const p = document.querySelector('#terminal-area .pane.active');
      return p?.querySelector('.xterm-rows')?.textContent.includes('sudo journal visible') && p.dataset.sessionId;
    })()`));
    assert.notEqual(sudoId, logId);
    assert.equal((await sessionFromCli(sudoId)).takeover, false);
    assert.equal(await evaluate(`document.querySelector('#terminal-area .pane.active').textContent.includes('fixture-sudo-only')`), false);
    assert.equal(await evaluate(`window.harbor.write(${JSON.stringify(sudoId)}, 'ignored')`), false);
    await capture('log-viewer-sudo');
    await click(`#tabs li[data-sid="${sudoId}"] .close`);
    await waitFor('sudo viewer closed', () => evaluate(`!document.querySelector('#tabs li[data-sid="${sudoId}"]')`));
    await click(`#tabs li[data-sid="${logId}"] .tab`);
    if (splitWasEnabled && !(await evaluate(
      `document.querySelector('#terminal-area')?.classList.contains('split')`))) {
      await click('#btn-split');
      await click('#btn-split');
      await waitFor('split view restored after closing sudo viewer', () => evaluate(
        `document.querySelector('#terminal-area')?.classList.contains('split')`));
    }
    console.log('Manual sudo log viewer: isolated credential prompt, no inherited takeover, read-only fixture logs passed.');
    await click('#btn-takeover');
    await waitFor('explicit Log Viewer takeover', async () => {
      const row = await logSession();
      return row?.kind === 'logs' && row.sourceId === id && row.takeover === true && row.canRun === false;
    });
    const initialLogs = await agentCliStdin(['log-read', logId, '--stdin'], { limit: 5 });
    assert.ok(initialLogs.entries.some((entry) => entry.message.includes('Accepted publickey for fixture')),
      'initial SSH journal entry is retained for reading');
    assert.equal(await evaluate(
      `document.querySelector('#terminal-area .pane.active .log-source-status')?.textContent`),
    'journal', 'healthy journal status shows only the source');
    assert.equal(await evaluate(`window.harbor.write(${JSON.stringify(logId)}, 'must-not-reach-the-SSH-shell')`),
      false, 'Log Viewer transport rejects stdin');
    assert.equal(fixture.journalExecs.length, 1, 'Log Viewer opens a dedicated SSH exec stream');
    assert.equal(await evaluate(`[...document.querySelectorAll('#terminal-area .pane.active .terminal-gutter-note')]
      .every((note) => ['', '●'].includes(note.textContent))`), true, 'narrow split keeps note markers only');
    await capture('log-viewer-narrow-split');
    await cdp('Emulation.setDeviceMetricsOverride', {
      width: 2000, height: 1000, deviceScaleFactor: 1, mobile: false,
    });
    await waitFor('note text appears once the pane is wide', () => evaluate(`
      [...document.querySelectorAll('#terminal-area .pane.active .terminal-gutter-note')]
        .some((note) => note.textContent.includes('SSH 登录成功'))
    `));
    const firstGutterRow = await evaluate(`(() => {
      const row = [...document.querySelectorAll('#terminal-area .pane.active .terminal-gutter-row')]
        .find((item) => item.children[2]?.textContent.includes('网络接口已启用'));
      return row ? [...row.children].map((cell) => cell.textContent) : null;
    })()`);
    assert.ok(firstGutterRow, 'log row has gutter cells');
    assert.match(firstGutterRow[0], /^\[\d{2}:\d{2}:\d{2}\]$/);
    assert.match(firstGutterRow[1], /^\d+$/);
    assert.match(firstGutterRow[2], /网络接口已启用/);
    assert.equal(await evaluate(`document.querySelector('#terminal-area .pane.active .terminal-gutter-row')
      ?.children.length`), 3, 'Log Viewer gutter order is time, sequence, note');
    assert.equal(await evaluate(`Boolean(document.querySelector('#terminal-area .pane.active .terminal-gutter-row.cursor'))`),
      false, 'Log Viewer rows do not show the terminal cursor highlight');
    await scrollTerminalToBottom();
    for (let index = 0; index < 40; index += 1) {
      fixture.emitLog({
        app: 'scroll-fixture', message: `scroll history ${index}`, level: 6,
        unit: 'scroll-fixture.service',
      });
    }
    await waitFor('scroll fixture history', () => evaluate(`
      Number(document.querySelector('#terminal-area .pane.active .log-count')?.textContent
        .split('/')[1]?.replace(/\\D/g, '')) >= 45
    `));
    await waitFor('all scroll fixture lines displayed', () => evaluate(`
      document.querySelector('#terminal-area .pane.active .xterm-rows')?.textContent
        .includes('scroll history 39')
    `));
    const viewportAtBottom = await evaluate(
      `document.querySelector('#terminal-area .pane.active .xterm-rows')?.textContent`);
    await wheel('#terminal-area .pane.active .xterm-screen', -120);
    await waitFor('history viewport moved', () => evaluate(
      `document.querySelector('#terminal-area .pane.active .xterm-rows')?.textContent
        !== ${JSON.stringify(viewportAtBottom)}`));
    const viewportBeforeAppend = await evaluate(`(() => {
      return { text: document.querySelector('#terminal-area .pane.active .xterm-rows')?.textContent };
    })()`);
    assert.notEqual(viewportBeforeAppend.text, viewportAtBottom, 'test scrolled into log history');
    fixture.emitLog({
      app: 'scroll-fixture', message: 'new line while reading history', level: 6,
      unit: 'scroll-fixture.service',
    });
    await waitFor('new line collected while viewing history', () => evaluate(`
      Number(document.querySelector('#terminal-area .pane.active .log-count')?.textContent
        .split('/')[1]?.replace(/\\D/g, '')) >= 46
    `));
    const viewportAfterAppend = await evaluate(`(() => {
      return { text: document.querySelector('#terminal-area .pane.active .xterm-rows')?.textContent };
    })()`);
    assert.equal(viewportAfterAppend.text, viewportBeforeAppend.text,
      'new output does not pull the visible history away');
    await scrollTerminalToBottom();
    await click('#ctx-notes-toggle input');
    await waitFor('Notes gutter column hidden', () => evaluate(`
      [...document.querySelectorAll('#terminal-area .pane.active .terminal-gutter-row')]
        .filter((row) => row.children[1]?.textContent)
        .every((row) => row.children[2]?.textContent === '')
    `));
    await click('#ctx-notes-toggle input');
    await scrollTerminalToTop();
    await waitFor('Notes gutter column restored', () => evaluate(`
      [...document.querySelectorAll('#terminal-area .pane.active .terminal-gutter-row')]
        .some((row) => row.children[2]?.textContent.includes('SSH 登录成功'))
    `));
    await waitFor('note column widens with the pane', () => evaluate(`parseFloat(getComputedStyle(
      document.querySelector('#terminal-area .pane.active .terminal-host'))
      .getPropertyValue('--terminal-gutter-note-width')) > 180`));
    await capture('log-viewer-notes');
    await scrollTerminalToBottom();
    const noteWidthBefore = await evaluate(`parseFloat(getComputedStyle(
      document.querySelector('#terminal-area .pane.active .terminal-host'))
      .getPropertyValue('--terminal-gutter-note-width'))`);
    const minNoteWidth = 12 * 6.7;
    assert.ok(noteWidthBefore > minNoteWidth + 5, 'default note gutter starts wider than its minimum');
    await dragBy('#terminal-area .pane.active .terminal-gutter-resizer', -160);
    await waitFor('resizable note gutter shrinks', () => evaluate(`parseFloat(getComputedStyle(
      document.querySelector('#terminal-area .pane.active .terminal-host'))
      .getPropertyValue('--terminal-gutter-note-width')) < ${noteWidthBefore - 5}`));
    const narrowNoteWidth = await evaluate(`parseFloat(getComputedStyle(
      document.querySelector('#terminal-area .pane.active .terminal-host'))
      .getPropertyValue('--terminal-gutter-note-width'))`);
    await dragBy('#terminal-area .pane.active .terminal-gutter-resizer', 80);
    await waitFor('resizable note gutter expands', () => evaluate(`parseFloat(getComputedStyle(
      document.querySelector('#terminal-area .pane.active .terminal-host'))
      .getPropertyValue('--terminal-gutter-note-width')) > ${narrowNoteWidth + 5}`));
    assert.ok(Number(await evaluate(`localStorage.getItem('harbor.logs.note-width.v1')`)) > 12,
      'resized note width is persisted');

    await click('#terminal-area .pane.active .log-toolbar > button:first-child');
    await waitFor('grouped application popup', () => evaluate(`
      document.querySelector('#terminal-area .pane.active .log-apps-popup .log-app-layer')?.textContent === 'Kernel'
        && [...document.querySelectorAll('#terminal-area .pane.active .log-apps-popup .log-app-option')]
          .some((row) => row.textContent.includes('nginx'))
    `));
    await click('#terminal-area .pane.active .log-text-filter');
    await waitFor('Apps popup closes on an outside toolbar click', () => evaluate(
      `document.querySelector('#terminal-area .pane.active .log-apps-popup')?.hidden === true`));
    await click('#terminal-area .pane.active .log-toolbar > button:first-child');
    await waitFor('Apps popup reopens after outside dismissal', () => evaluate(
      `document.querySelector('#terminal-area .pane.active .log-apps-popup')?.hidden === false`));
    await capture('log-viewer-apps-popup');
    await click('#terminal-area .pane.active .log-apps-popup .log-app-layer input');
    await waitFor('layer heading toggles the Kernel layer', () => evaluate(`
      document.querySelector('#terminal-area .pane.active .log-count')?.textContent.startsWith('45 /')
        && !document.querySelector('#terminal-area .pane.active .xterm-rows')?.textContent.includes('kernel')
    `));
    await click('#terminal-area .pane.active .log-apps-popup .log-app-layer input');
    await waitFor('Kernel layer restored', () => evaluate(
      `document.querySelector('#terminal-area .pane.active .log-count')?.textContent.startsWith('46 /')`));
    await clickText('#terminal-area .pane.active .log-apps-popup .log-popup-actions button', 'None');
    await waitFor('empty application filter', () => evaluate(`
      document.querySelector('#terminal-area .pane.active .log-count')?.textContent.startsWith('0 /')
        && document.querySelector('#terminal-area .pane.active .log-empty:not([hidden])')
          ?.textContent.includes('No logs match')
    `));
    await evaluate(`(() => {
      const row = [...document.querySelectorAll('#terminal-area .pane.active .log-app-option')]
        .find((item) => item.querySelector('span')?.textContent === 'nginx');
      row?.querySelector('input')?.click();
    })()`);
    await waitFor('one-app filter', () => evaluate(`
      document.querySelector('#terminal-area .pane.active .log-count')?.textContent.startsWith('1 /')
        && document.querySelector('#terminal-area .pane.active .xterm-rows')?.textContent.includes('nginx')
        && document.querySelector('#terminal-area .pane.active .log-empty')?.hidden
    `));
    assert.equal(await evaluate(`document.querySelector('#terminal-area .pane.active .xterm-rows')
      ?.textContent.includes('Accepted publickey for fixture')`), false,
    'the filtered display contains only the selected application');
    await click('#terminal-area .pane.active .log-toolbar > button:first-child');
    await capture('log-viewer-one-app');
    await click('#terminal-area .pane.active .log-toolbar > button:first-child');
    await clickText('#terminal-area .pane.active .log-apps-popup .log-popup-actions button', 'All');
    await waitFor('all-app filter restored', () => evaluate(
      `document.querySelector('#terminal-area .pane.active .log-count')?.textContent.startsWith('46 /')`));
    await evaluate(`(() => {
      const row = document.querySelector('#terminal-area .pane.active .log-app-option[data-app="nginx"]');
      row?.querySelector('input')?.click();
    })()`);
    fixture.emitLog({
      app: 'new-fixture-app', message: 'new app remains visible with an exclusion', level: 6,
      unit: 'new-fixture-app.service',
    });
    await waitFor('new apps remain included when one app is excluded', () => evaluate(`
      document.querySelector('#terminal-area .pane.active .log-count')?.textContent.startsWith('46 /')
        && document.querySelector('#terminal-area .pane.active .xterm-rows')?.textContent
          .includes('new app remains visible with an exclusion')
        && !document.querySelector('#terminal-area .pane.active .xterm-rows')?.textContent.includes('nginx')
    `));
    await click('#terminal-area .pane.active .log-app-option[data-app="nginx"] .log-app-only');
    await waitFor('per-app Lock action', () => evaluate(`
      document.querySelector('#terminal-area .pane.active .log-count')?.textContent.startsWith('1 /')
        && document.querySelector('#terminal-area .pane.active .xterm-rows')?.textContent.includes('nginx')
    `));
    fixture.emitLog({
      app: 'locked-new-app', message: 'hidden while nginx is locked', level: 6,
      unit: 'locked-new-app.service',
    });
    await waitFor('new apps stay hidden while locked to nginx', () => evaluate(`(() => {
      const input = document.querySelector('#terminal-area .pane.active .log-app-option[data-app="locked-new-app"] input');
      return input && !input.checked
        && document.querySelector('#terminal-area .pane.active .log-apps-toggle')?.textContent === 'Apps: nginx'
        && document.querySelector('#terminal-area .pane.active .log-count')?.textContent.startsWith('1 /');
    })()`));
    await clickText('#terminal-area .pane.active .log-apps-popup .log-popup-actions button', 'All');
    await waitFor('All restores newly discovered apps', () => evaluate(
      `document.querySelector('#terminal-area .pane.active .log-count')?.textContent.startsWith('48 /')`));
    await evaluate(`(() => {
      const search = document.querySelector('#terminal-area .pane.active .log-apps-popup input[type="search"]');
      search.focus();
      search.value = 'new';
      search.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    fixture.emitLog({
      app: 'new-popup-app', message: 'popup state update preserves focus', level: 6,
      unit: 'new-popup-app.service',
    });
    await waitFor('Apps popup preserves its search while app state changes', () => evaluate(`
      document.querySelector('#terminal-area .pane.active .log-apps-popup input[type="search"]')?.value === 'new'
        && document.activeElement === document.querySelector('#terminal-area .pane.active .log-apps-popup input[type="search"]')
        && [...document.querySelectorAll('#terminal-area .pane.active .log-app-option')]
          .some((row) => row.dataset.app === 'new-popup-app')
    `));
    await click('#terminal-area .pane.active .log-toolbar > button:first-child');
    await evaluate(`(() => {
      const input = document.querySelector('#terminal-area .pane.active .log-text-filter');
      input.focus();
      input.value = 'new';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    fixture.emitLog({
      app: 'filter-state-app', message: 'new text filter stays focused', level: 6,
      unit: 'filter-state-app.service',
    });
    await waitFor('text filter keeps its pending edit during state pushes', () => evaluate(`
      document.querySelector('#terminal-area .pane.active .log-text-filter')?.value === 'new'
        && document.activeElement === document.querySelector('#terminal-area .pane.active .log-text-filter')
        && document.querySelector('#terminal-area .pane.active .log-count')?.textContent.startsWith('5 /')
        && document.querySelector('#terminal-area .pane.active .xterm-rows')?.textContent
          .includes('new text filter stays focused')
    `));
    await agentCliStdin(['log-filter', logId, '--stdin'], { apps: ['filter-state-app'] });
    await waitFor('dsh filter state does not replace focused text', () => evaluate(`
      document.querySelector('#terminal-area .pane.active .log-text-filter')?.value === 'new'
        && document.activeElement === document.querySelector('#terminal-area .pane.active .log-text-filter')
        && document.querySelector('#terminal-area .pane.active .log-count')?.textContent.startsWith('1 /')
    `));
    await evaluate(`document.querySelector('#terminal-area .pane.active .log-text-filter')?.blur()`);
    await agentCliStdin(['log-filter', logId, '--stdin'], {});
    await waitFor('text filter cleared after focus test', () => evaluate(`
      document.querySelector('#terminal-area .pane.active .log-count')?.textContent.startsWith('50 /')
        && document.querySelector('#terminal-area .pane.active .log-text-filter')?.value === ''
    `));
    await agentCli('log-pause', logId, 'on');
    fixture.emitLog({
      app: 'pause-fixture', message: 'collected while display is paused', level: 6,
      unit: 'pause-fixture.service',
    });
    await waitFor('paused collection continues without display output', () => evaluate(`
      document.querySelector('#terminal-area .pane.active .log-count')?.textContent.startsWith('51 /')
        && !document.querySelector('#terminal-area .pane.active .xterm-rows')?.textContent
          .includes('collected while display is paused')
    `));
    await agentCli('log-pause', logId, 'off');
    await waitFor('resume resets with entries collected during pause', () => evaluate(`
      document.querySelector('#terminal-area .pane.active .xterm-rows')?.textContent
        .includes('collected while display is paused')
    `));

    const createSet = await agentCliStdin(['log-notes-edit', logId, '--stdin'],
      { op: 'set-create', name: 'smoke-notes' });
    assert.equal(createSet.ok, true);
    assert.equal((await agentCliStdin(['log-notes-edit', logId, '--stdin'],
      { op: 'set-use', name: 'smoke-notes' })).ok, true);
    assert.equal((await agentCliStdin(['log-notes-edit', logId, '--stdin'], {
      op: 'note-add',
      rule: {
        app: 'fixture-daemon', pattern: 'fixture note (.+)', flags: 'iu',
        note: 'Fixture note: $1', color: '#50fa7b', priority: 80,
      },
    })).ok, true);
    await scrollTerminalToTop();
    await waitFor('note added to an already printed row', () => evaluate(`
      [...document.querySelectorAll('#terminal-area .pane.active .terminal-gutter-row')]
        .some((row) => row.children[2]?.textContent === 'Fixture note: already in scrollback')
    `));
    assert.equal(await evaluate(`Boolean(document.querySelector('#terminal-area .pane.active .log-add-note'))`), false);
    assert.equal(await evaluate(`Boolean(document.querySelector('#terminal-area .pane.active .log-command'))`), true);
    const noteSelector = '#terminal-area .pane.active .terminal-gutter-note.user-note';
    await click(noteSelector);
    assert.deepEqual(await evaluate(`(() => {
      const note = document.querySelector(${JSON.stringify(noteSelector)});
      return {
        dialog: Boolean(document.querySelector('.log-dialog[data-log-session="${logId}"][open]')),
        selected: note?.closest('.terminal-gutter-row')?.classList.contains('note-selected'),
        userSelect: note && getComputedStyle(note).userSelect,
      };
    })()`), { dialog: false, selected: true, userSelect: 'text' });
    const notePoint = await point(noteSelector);
    await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', ...notePoint, button: 'right', clickCount: 1 });
    await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', ...notePoint, button: 'right', clickCount: 1 });
    await waitFor('note context menu', () => evaluate(`(() => {
      const labels = [...document.querySelectorAll('.popup-menu button')].map((button) => button.textContent.trim());
      return labels.includes('Copy note') && labels.includes('Add remark…');
    })()`));
    await clickText('.popup-menu button', 'Add remark…');
    assert.match(await evaluate(`document.querySelector('.log-dialog[data-log-session="${logId}"][open] .log-remark-rule')?.textContent || ''`),
      /Fixture note: already in scrollback/);
    await evaluate(`(() => {
      const field = document.querySelector('.log-dialog[data-log-session="${logId}"][open] textarea');
      field.value = 'Extra smoke remark';
      field.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await clickText(`.log-dialog[data-log-session="${logId}"][open] button`, 'Add remark');
    await waitFor('extra remark updates the gutter note', () => evaluate(`
      [...document.querySelectorAll('#terminal-area .pane.active .terminal-gutter-row')]
        .some((row) => row.children[2]?.textContent === 'Fixture note: already in scrollback | Extra smoke remark')
    `));
    const notes = await agentCli('log-notes', logId);
    assert.ok(notes.rules.some((rule) => rule.note === 'Fixture note: $1'),
      'adding a remark leaves the user rule unchanged');
    const findInput = '#terminal-area .pane.active .log-note-find';
    const findCount = await evaluate(`document.querySelector('#terminal-area .pane.active .log-count')?.textContent`);
    const filterNotesValue = await evaluate(`document.querySelector('#terminal-area .pane.active .log-note-filter')?.value`);
    const visibleNoteRows = await evaluate(`document.querySelectorAll('#terminal-area .pane.active .terminal-gutter-row').length`);
    await evaluate(`(() => {
      const input = document.querySelector(${JSON.stringify(findInput)});
      input.value = 'fixture note: already in scrollback';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await waitFor('Find notes highlights without filtering other notes or counts', () => evaluate(`
      [...document.querySelectorAll('#terminal-area .pane.active .terminal-gutter-note mark')]
        .some((mark) => mark.textContent === 'Fixture note: already in scrollback')
      && [...document.querySelectorAll('#terminal-area .pane.active .terminal-gutter-note')]
        .some((note) => note.textContent.includes('SSH 登录成功'))
      && document.querySelector('#terminal-area .pane.active .log-count')?.textContent === ${JSON.stringify(findCount)}
      && document.querySelector('#terminal-area .pane.active .log-note-filter')?.value === ${JSON.stringify(filterNotesValue)}
    `));
    await evaluate(`(() => {
      const input = document.querySelector(${JSON.stringify(findInput)});
      input.value = '[.*';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await waitFor('regex punctuation stays literal and does not filter rows', () => evaluate(`
      document.querySelectorAll('#terminal-area .pane.active .terminal-gutter-note mark').length === 0
      && document.querySelectorAll('#terminal-area .pane.active .terminal-gutter-row').length === ${visibleNoteRows}
      && document.querySelector('#terminal-area .pane.active .log-count')?.textContent === ${JSON.stringify(findCount)}
    `));
    await evaluate(`(() => {
      const input = document.querySelector(${JSON.stringify(findInput)});
      input.value = 'EXTRA SMOKE REMARK';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await waitFor('Find notes highlights the extra remark case-insensitively', () => evaluate(`
      [...document.querySelectorAll('#terminal-area .pane.active .terminal-gutter-note mark')]
        .some((mark) => mark.textContent === 'Extra smoke remark')
    `));
    await evaluate(`(() => {
      const input = document.querySelector(${JSON.stringify(findInput)});
      input.value = '';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await waitFor('clearing Find notes removes all note highlights', () => evaluate(`(() =>
      document.querySelectorAll('#terminal-area .pane.active .terminal-gutter-note mark').length === 0
      && document.querySelector('#terminal-area .pane.active .log-count')?.textContent
        === ${JSON.stringify(findCount)}
      && document.querySelector('#terminal-area .pane.active .log-note-filter')?.value
        === ${JSON.stringify(filterNotesValue)}
      && [...document.querySelectorAll('#terminal-area .pane.active .terminal-gutter-note')]
        .some((note) => note.textContent.includes('SSH 登录成功'))
    )()`));

    const notesToggle = '#terminal-area .pane.active .log-notes-toggle';
    await click(notesToggle);
    await waitFor('compact Notes actions render', () => evaluate(`(() => {
      const popup = document.querySelector('#terminal-area .pane.active .log-notes-popup');
      const buttons = [...popup.querySelectorAll('.log-popup-actions button')];
      return popup && !popup.hidden
        && buttons.map((button) => button.textContent).join(',') === 'New,Rename,Open,Delete'
        && !buttons.find((button) => button.textContent === 'Rename')?.disabled
        && !buttons.find((button) => button.textContent === 'Delete')?.disabled;
    })()`));
    await click(findInput);
    await waitFor('Notes popup closes on outside click', () => evaluate(
      `document.querySelector('#terminal-area .pane.active .log-notes-popup')?.hidden === true`));
    await click(notesToggle);
    await waitFor('Notes popup reopens from its toggle', () => evaluate(
      `document.querySelector('#terminal-area .pane.active .log-notes-popup')?.hidden === false`));
    await clickText('#terminal-area .pane.active .log-notes-popup .log-popup-actions button', 'Rename');
    await waitFor('Rename dialog captures the active set name', () => evaluate(`(() => {
      const dialog = document.querySelector('.log-dialog[data-log-session="${logId}"][open]');
      return dialog?.querySelector('h3')?.textContent === 'Rename note set'
        && [...dialog.querySelectorAll('.log-field')]
          .find((field) => field.querySelector('span')?.textContent === 'Name')
          ?.querySelector('input')?.value === 'smoke-notes';
    })()`));
    await evaluate(`(() => {
      const input = [...document.querySelectorAll('.log-dialog[data-log-session="${logId}"][open] .log-field')]
        .find((field) => field.querySelector('span')?.textContent === 'Name')?.querySelector('input');
      input.value = 'smoke-renamed';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await clickText(`.log-dialog[data-log-session="${logId}"][open] button`, 'Rename');
    await waitFor('renamed set remains active with notes intact', () => evaluate(`(() => {
      const popup = document.querySelector('#terminal-area .pane.active .log-notes-popup');
      const note = [...document.querySelectorAll('#terminal-area .pane.active .terminal-gutter-note')]
        .find((cell) => cell.textContent.includes('Fixture note: already in scrollback'));
      return popup?.querySelector('select')?.value === 'smoke-renamed'
        && note?.textContent === 'Fixture note: already in scrollback | Extra smoke remark'
        && !popup.textContent.includes('[object Object]')
        && !popup.textContent.includes('overlay-');
    })()`));
    const renamedNotes = await agentCli('log-notes', logId);
    assert.ok(renamedNotes.rules.some((rule) => rule.note === 'Fixture note: $1'),
      'renaming preserves the original note rule');
    const builtInNoteColor = await evaluate(`(() => {
      const note = [...document.querySelectorAll('#terminal-area .pane.active .terminal-gutter-note')]
        .find((cell) => cell.textContent.includes('SSH 登录成功'));
      return note ? getComputedStyle(note).color : null;
    })()`);
    assert.ok(builtInNoteColor, 'built-in note cell has a theme-resolved color');
    await clickText('.menu-label', 'View');
    await clickText('.menu-drop button', 'Theme: Harbor Light');
    await waitFor('built-in note color updates for Harbor Light', () => evaluate(`(() => {
      const note = [...document.querySelectorAll('#terminal-area .pane.active .terminal-gutter-note')]
        .find((cell) => cell.textContent.includes('SSH 登录成功'));
      return note && getComputedStyle(note).color !== ${JSON.stringify(builtInNoteColor)};
    })()`));
    await clickText('.menu-label', 'View');
    await clickText('.menu-drop button', 'Theme: Workbench Dark');
    await waitFor('built-in note color restores for Workbench Dark', () => evaluate(`(() => {
      const note = [...document.querySelectorAll('#terminal-area .pane.active .terminal-gutter-note')]
        .find((cell) => cell.textContent.includes('SSH 登录成功'));
      return note && getComputedStyle(note).color === ${JSON.stringify(builtInNoteColor)};
    })()`));
    await scrollTerminalToBottom();
    const newCursor = fixture.emitLog({
      app: 'fixture-daemon', message: 'fixture note live update', level: 6,
      unit: 'fixture-daemon.service',
    });
    await waitFor('new journal line receives a note', () => evaluate(`
      document.querySelector('#terminal-area .pane.active .xterm-rows')?.textContent
        .includes('fixture note live update')
        && [...document.querySelectorAll('#terminal-area .pane.active .terminal-gutter-row')]
          .some((row) => row.children[2]?.textContent === 'Fixture note: live update')
    `));
    await capture('log-viewer-notes-live');
    fixture.disconnectJournal();
    await waitFor('journal stream resumed from its last cursor', () =>
      fixture.journalExecs.length >= 2, 10000);
    assert.ok(fixture.journalExecs[1].includes(`--after-cursor=${newCursor}`));
    assert.doesNotMatch(fixture.journalExecs[1], /"-n"/,
      'resume does not apply a tail count that could skip journal entries');
    fixture.emitLog({
      app: 'fixture-daemon', message: 'fixture note after resume', level: 6,
      unit: 'fixture-daemon.service',
    });
    await waitFor('post-resume fake journal line', () => evaluate(`
      document.querySelector('#terminal-area .pane.active .xterm-rows')?.textContent
        .includes('fixture note after resume')
    `));
    for (let index = 0; index < 10000; index += 1) {
      fixture.emitLog({
        app: 'perf-fixture', message: `perf marker ${index}`, level: 6,
        unit: 'perf-fixture.service',
      });
    }
    await waitFor('10,000 performance entries collected', () => evaluate(`(() => {
      const count = document.querySelector('#terminal-area .pane.active .log-count')?.textContent || '';
      return Number(count.split('/')[1]?.replace(/\\D/g, '')) >= 10049
        && document.querySelector('#terminal-area .pane.active .xterm-rows')?.textContent
          .includes('perf marker 9999');
    })()`));
    await evaluate(`(() => {
      const rows = document.querySelector('#terminal-area .pane.active .xterm-rows');
      const watch = { missing: false, done: false, startedAt: performance.now() };
      const update = () => {
        const present = rows.textContent.includes('perf marker 9999');
        if (!present) watch.missing = true;
        if (watch.missing && present) {
          watch.done = true;
          watch.observer.disconnect();
        }
      };
      watch.observer = new MutationObserver(update);
      watch.observer.observe(rows, { childList: true, characterData: true, subtree: true });
      window.__logResetWatch = watch;
      update();
    })()`);
    await agentCliStdin(['log-filter', logId, '--stdin'], { text: 'perf marker' });
    await waitFor('10,000-entry reset finished in the renderer', () => evaluate(`(() => {
      const watch = window.__logResetWatch;
      const count = document.querySelector('#terminal-area .pane.active .log-count')?.textContent || '';
      return watch?.done === true
        && Number(count.split('/')[0]?.replace(/\\D/g, '')) === 10000
        && document.querySelector('#terminal-area .pane.active .xterm-rows')?.textContent
          .includes('perf marker 9999');
    })()`));
    const resetMs = await evaluate('performance.now() - window.__logResetWatch.startedAt');
    assert.ok(resetMs < 2000, `10,000-entry reset took ${Math.round(resetMs)} ms (limit 2000 ms)`);
    console.log(`Packaged Log Viewer 10,000-entry reset: ${Math.round(resetMs)} ms.`);
    await agentCliStdin(['log-filter', logId, '--stdin'], {});
    await waitFor('all buffered entries restored after performance reset', () => evaluate(`(() => {
      const count = document.querySelector('#terminal-area .pane.active .log-count')?.textContent || '';
      return Number(count.split('/')[0]?.replace(/\\D/g, '')) >= 10049
        && document.querySelector('#terminal-area .pane.active .xterm-rows')?.textContent
          .includes('perf marker 9999');
    })()`));
    await scrollTerminalToBottom();
    let trimCursor = '';
    for (let index = 0; index < 10000; index += 1) {
      trimCursor = fixture.emitLog({
        app: 'trim-fixture', message: `trim marker ${index}`, level: 6,
        unit: 'trim-fixture.service',
      });
    }
    await waitFor('scrollback trim flood completed', () => evaluate(`
      document.querySelector('#terminal-area .pane.active .xterm-rows')?.textContent
        .includes('trim marker 9999')
        && Number(document.querySelector('#terminal-area .pane.active .log-count')?.textContent
          .split('/')[1]?.replace(/\\D/g, '')) === 20000
    `));
    const sequenceFromCursor = (cursor) => Number.parseInt(/;i=([0-9a-f]+);/i.exec(cursor)?.[1] || '0', 16);
    const trimSeq = sequenceFromCursor(trimCursor);
    const trimMapping = await evaluate(`(() => {
      const lines = [...document.querySelectorAll('#terminal-area .pane.active .xterm-rows > div')];
      const gutters = [...document.querySelectorAll('#terminal-area .pane.active .terminal-gutter-row')];
      const index = lines.findIndex((line) => line.textContent.includes('trim marker 9999'));
      return { text: lines[index]?.textContent || '', seq: gutters[index]?.children[1]?.textContent || '' };
    })()`);
    assert.ok(trimMapping.text.includes('trim marker 9999'));
    assert.equal(trimMapping.seq, String(trimSeq), 'gutter sequence remains aligned after scrollback trim');
    const wrapCursor = fixture.emitLog({
      app: 'wrap-fixture', message: `wrap marker ${'W'.repeat(240)}`, level: 6,
      unit: 'wrap-fixture.service',
    });
    await waitFor('wrapped row reaches the terminal', () => evaluate(`
      document.querySelector('#terminal-area .pane.active .xterm-rows')?.textContent.includes('wrap marker')
    `));
    const wrapSeq = sequenceFromCursor(wrapCursor);
    const wrapMapping = await evaluate(`(() => {
      const lines = [...document.querySelectorAll('#terminal-area .pane.active .xterm-rows > div')];
      const gutters = [...document.querySelectorAll('#terminal-area .pane.active .terminal-gutter-row')];
      const index = lines.findIndex((line) => line.textContent.includes('wrap marker'));
      return {
        seq: gutters[index]?.children[1]?.textContent || '',
        continuationText: lines[index + 1]?.textContent || '',
        continuationSeq: gutters[index + 1]?.children[1]?.textContent || '',
      };
    })()`);
    assert.equal(wrapMapping.seq, String(wrapSeq), 'wrapped log row maps to its own sequence');
    assert.ok(wrapMapping.continuationText.length > 0, 'wrapped message has a continuation row');
    assert.equal(wrapMapping.continuationSeq, '', 'wrapped continuation row has no repeated gutter entry');
    await cdp('Emulation.clearDeviceMetricsOverride');
    await waitFor('native smoke viewport restored', () => evaluate('innerWidth < 2000'));
    await withSmokeViewport({ cdp, evaluate, waitFor }, { width: 1500, height: 1000 }, async () => {
      await waitFor('gutter reflow retains the wrapped row mapping', () => evaluate(`(() => {
        const lines = [...document.querySelectorAll('#terminal-area .pane.active .xterm-rows > div')];
        const gutters = [...document.querySelectorAll('#terminal-area .pane.active .terminal-gutter-row')];
        const index = lines.findIndex((line) => line.textContent.includes('wrap marker'));
        return index >= 0 && gutters[index]?.children[1]?.textContent === ${JSON.stringify(String(wrapSeq))};
      })()`));
    });
    await withSmokeViewport({ cdp, evaluate, waitFor }, { width: 480, height: 360 }, async () => {
      await capture('log-viewer-compact');
      assert.ok(await evaluate(`
        document.querySelector('#terminal-area .pane.active .log-toolbar').clientHeight`) <= 64,
      'Log Viewer toolbar remains compact in a small window');
      assert.equal(await evaluate(`(() => {
        const host = document.querySelector('#terminal-area .pane.active .terminal-host');
        const width = parseFloat(getComputedStyle(host).getPropertyValue('--terminal-gutter-note-width'));
        return width <= host.clientWidth * 0.5;
      })()`), true, 'note gutter stays within half the pane in compact layout');
    });

    await click(`#tabs li[data-sid="${logId}"] .close`);
    await waitFor('first Log Viewer closed', () => evaluate(
      `!document.querySelector('#tabs li[data-sid="${logId}"]')`));
    await click(`#tabs li[data-sid="${id}"] .tab`);
    logId = await openLogViewer();
    await waitFor('reopened Log Viewer controls', () => evaluate(
      `Boolean(document.querySelector('#terminal-area .pane.active .log-toolbar'))`));
    await click('#terminal-area .pane.active .log-notes-toggle');
    await waitFor('saved note set restored on reopen', () => evaluate(
      `document.querySelector('#terminal-area .pane.active .log-notes-popup select')?.value === 'smoke-renamed'`));
    assert.equal(await logSession().then((row) => row?.sourceId), id);
    await capture('log-viewer-reopened');
    await click(`#tabs li[data-sid="${logId}"] .close`);
    await waitFor('reopened Log Viewer closed', () => evaluate(
      `!document.querySelector('#tabs li[data-sid="${logId}"]')`));
    await click(`#tabs li[data-sid="${id}"] .tab`);
    await click(stripBtn);
    await waitFor('takeover back on after Start', async () =>
      (await sessionFromCli(id))?.takeover === true);
    console.log('Packaged Log Viewer: separate journal exec, live filtering, gutter notes, takeover CLI edits, resume cursor, and per-host note-set restore passed.');
    if (!rz) return;

    // A page-created file/DropEvent must never trigger an upload.
    await evaluate(`(() => {
      const d = new DataTransfer();
      d.items.add(new File(['no'], 'synthetic.bin'));
      document.querySelector(${JSON.stringify(pane)}).dispatchEvent(new DragEvent('drop', {dataTransfer:d,bubbles:true,cancelable:true}));
    })()`);
    assert.equal(await evaluate(`${byId('transfer-dock')}.hidden`), true);
    assert.equal(await transferCount(), 0);
    await drop(pane, [upload, emptyUpload]);
    await waitFor('built-in SSH drop uploads through rz', has('status', /^Uploaded 2\/2.*via ZMODEM/));
    await waitFor('interactive rz receiver exits', () => fixture.peerRuns.at(-1)?.code !== undefined);
    assert.equal(fixture.execRuns.length, 0, 'drop must use the interactive shell');
    assert.equal(fixture.peerRuns.at(-1).cmd, 'rz');
    assert.equal(fixture.peerRuns.at(-1).pty, true);
    assert.equal(fixture.peerRuns.at(-1).code, 0, fixture.peerRuns.at(-1).diagnostic);
    assert.deepEqual(await readFile(path.join(serverDir, 'pane-upload.bin')), payload);
    assert.deepEqual(await readFile(path.join(serverDir, 'pane-empty.txt')), Buffer.alloc(0));
    assert.equal(await transferCount(), 0, 'successful upload rows auto-dismiss');
    assert.equal(await evaluate(`${byId('transfer-dock')}.hidden`), true);
    assert.equal(fixture.sftpRequests, 0, 'built-in SSH drops never open the available SFTP subsystem');
    await writeFile(upload, Buffer.from('must not overwrite the existing receiver file'));
    const skipIndex = fixture.peerRuns.length;
    await drop(pane, [upload]);
    await waitFor('safe-skip rz exits successfully', () =>
      fixture.peerRuns[skipIndex]?.code === 0);
    await waitFor('ZMODEM safe-skip completion', has('status', /Uploaded .*1 skipped.*via ZMODEM/));
    assert.deepEqual(await readFile(path.join(serverDir, 'pane-upload.bin')), payload,
      'a ZMODEM drop never overwrites an existing remote file');
    assert.equal(fixture.sftpRequests, 0);
    assert.equal(await transferCount(), 0, 'safe-skip success auto-dismisses before the next drop');
    assert.equal(await evaluate(`${byId('transfer-dock')}.hidden`), true);

    // The default route rejects folders before opening either transfer channel.
    const peersBeforeFolder = fixture.peerRuns.length;
    await drop(pane, [dropTree]);
    await waitFor('built-in SSH folder drop rejected', hasTransfer(/not a regular file/i));
    assert.equal(fixture.peerRuns.length, peersBeforeFolder, 'folder rejection does not start rz');
    assert.equal(fixture.sftpRequests, 0, 'folder rejection does not try SFTP');

    // Pause the loopback shell receiver after confirmed protocol bytes so
    // cancellation does not depend on timing or close the interactive shell.
    const running = '#transfer-jobs .transfer-job[data-phase=running]';
    const cancelButton = `${running} button:not([hidden]):not(:disabled)`;
    fixture.rzWriteGate.enabled = true;
    await drop(pane, [cancelUpload]);
    await waitFor('rz receiver byte gate', () => fixture.rzWriteGate.reached);
    await waitFor('confirmed ZMODEM progress with Cancel available', () => evaluate(
      `document.querySelector('${running} progress')?.value > 0 && Boolean(document.querySelector('${cancelButton}'))`));
    const activeUpload = await agentCli('inspect', id);
    assert.equal(activeUpload.upload.phase, 'running');
    assert.ok(activeUpload.upload.bytes > 0);
    assert.equal(activeUpload.upload.totalBytes, CANCEL_UPLOAD_SIZE);
    assert.equal(await transferCount(), 1);
    await drop(pane, [upload]);
    await waitFor('second upload refused while current upload is active',
      has('status', /A file transfer is already in progress/));
    assert.equal(await hasTransfer(/Preparing ZMODEM upload|Uploading .*via ZMODEM/)(), true,
      'a rejected drop cannot replace the active row');
    await capture('transfer-active');
    await click('#transfer-hide');
    assert.equal(await evaluate(`${byId('transfer-dock')}.hidden`), true);
    await toggleTransfer();
    assert.equal(await evaluate(`${byId('transfer-dock')}.hidden`), false);
    assert.equal(await transferCount(), 1, 'hiding keeps the current job');
    await click(cancelButton);
    await waitFor('ZMODEM upload canceled', hasTransfer(/^Upload canceled.*Partial files/));
    await waitFor('canceled interactive rz exits', () => fixture.peerRuns.at(-1)?.code !== undefined);
    fixture.rzWriteGate.enabled = false;
    fixture.rzWriteGate.reached = false;
    assert.deepEqual(await agentCli('inspect', id), snapshot, 'no finished upload history is exposed');
    assert.equal(await transferCount(), 1, 'only the canceled result remains');
    assert.equal(fixture.authentications, 1, 'ZMODEM reuses the authenticated terminal connection');
    assert.equal(fixture.sftpRequests, 0, 'upload cancellation never touches SFTP');
    await capture('transfer-canceled');
    await click('#transfer-hide');
    await toggleTransfer();
    assert.equal(await transferCount(), 0, 'dismissing a result does not keep history');
    await click('#transfer-hide');

    fixture.rzAvailable = false;
    await drop(pane, [missingRzUpload]);
    await waitFor('missing remote rz reports an error', hasTransfer(/No ZMODEM response.*rz is installed/), 30000);
    assert.equal(fixture.peerRuns.at(-1).code, 127);
    assert.equal(fixture.execRuns.length, 0);
    fixture.rzAvailable = true;
    assert.equal(await write('probe\r'), true, 'the SSH session remains writable after remote rz failure');
    await waitFor('interactive shell still responds after remote rz failure', () => evaluate(
      `document.querySelector(${JSON.stringify(pane)})?.closest('.pane')?.querySelector('.xterm-rows')?.textContent.includes('__fixture_shell_resumed__')`));
    assert.equal(fixture.sftpRequests, 0);
    await click('#transfer-hide');
    console.log('Packaged built-in SSH: password login, interactive rz upload, folder rejection, auto-dismiss, cancellation and missing-rz recovery passed on one SSH connection.');

    await click('#agent-toggle');
    await waitFor('Local CLI off revokes inspection', cliEnabled(false));
    await click('#agent-toggle');
    await waitFor('Local CLI restarted', cliEnabled(true));
    assert.equal((await sessionFromCli(id)).canInspect, false, 'restarting the bridge must not restore the SSH grant');
    assert.equal((await sessionFromCli(id)).canExec, false);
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

    assert.equal(await transferCount(), 0, 'successful uploads do not leave a finished row');

    const rzIndex = fixture.peerRuns.length;
    assert.equal(await write('rz\r'), true);
    await waitFor('automatic rz offer', has('zmodem-auto-text', /ZMODEM upload/));
    assert.equal(await transferCount(), 0, 'automatic rz offer starts with no finished upload row');
    assert.equal(await evaluate(`${byId('zmodem-auto-policy-row')}.hidden`), false);
    assert.equal(await evaluate(`[...${byId('zmodem-auto-policy')}.options].filter(o=>!o.disabled).length`), 7,
      'send offers 7 enabled policies (newer-and-larger hidden)');
    await capture('zmodem-offer');
    await drop(pane, [dropTree]);
    await waitFor('automatic rz refuses a folder without consuming the offer',
      has('status', /ZMODEM sends regular files only/));
    assert.equal(await evaluate(`${byId('zmodem-auto')}.dataset.phase`), 'offer');
    await drop(pane, rzDrops);
    await waitFor('rz transfer completion auto-dismisses', has('status', /^ZMODEM complete/), 30000);
    assert.equal(await evaluate(`${byId('zmodem-auto')}.hidden`), true,
      'successful automatic uploads dismiss without a button click');
    await waitFor('real rz exits', () => fixture.peerRuns[rzIndex]?.code !== undefined);
    assert.equal(fixture.peerRuns[rzIndex].code, 0, fixture.peerRuns[rzIndex].diagnostic);
    assert.deepEqual(await readFile(path.join(serverDir, 'rz-upload.bin')), payload);
    assert.deepEqual(await readFile(path.join(serverDir, 'rz-empty.txt')), Buffer.alloc(0));
    assert.equal(fixture.files.has(`${REMOTE_HOME}/rz-upload.bin`), false, 'An rz drop must not route via SFTP');

    assert.equal(await evaluate(`${byId('zmodem-auto')}.hidden`), true);

    const szIndex = fixture.peerRuns.length;
    assert.equal(await write('sz\r'), true);
    await waitFor('automatic sz offer', has('zmodem-auto-text', /ZMODEM download/));
    await click('#zmodem-auto-choose');
    await waitFor('sz transfer completion', has('zmodem-auto-text', /^ZMODEM complete/), 30000);
    assert.equal(await evaluate(`${byId('zmodem-auto')}.hidden`), false,
      'successful downloads retain their completion UI');
    assert.equal(await evaluate(`${byId('zmodem-auto-dismiss')}.hidden`), false);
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
