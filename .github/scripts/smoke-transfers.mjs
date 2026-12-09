import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { smokeOnekeys } from './smoke-onekeys.mjs';
import {
  startSshFixture, FIXTURE_USER, FIXTURE_PASSWORD, REMOTE_HOME, REMOTE_INBOX, REMOTE_OTHER,
} from './ssh-fixture.mjs';

const payload = Buffer.from(Array.from({ length: 38_913 }, (_, i) => i & 0xff));
const ascii = Buffer.from('transfer fixture\n');
const downloadNames = ['from-sz.bin', 'from-sz.txt'];
const resumeName = 'resume-large.bin';
const RESUME_SIZE = 65 * 1024 * 1024 + 257;
const execFileP = promisify(execFile);
const pane = '.terminal-host[data-file-drop="pane"]';
const filer = '#filer-box[data-file-drop="filer"]';

async function sha256File(p) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(p)) hash.update(chunk);
  return hash.digest('hex');
}

// Replace only the OS-modal responses. The app's ownership checks, rendered
// password prompt, native DropEvent, IPC handlers and on-disk writes are real.
async function installFixtureDialogs(inspector, { fingerprint, localDir, port, pickerPath, savePaths, skillParent }) {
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
      const expected = ${JSON.stringify({ fingerprint, localDir, port, pickerPath, savePaths, skillParent })};
      const message = dialog.showMessageBox;
      const open = dialog.showOpenDialog;
      const save = dialog.showSaveDialog;
      dialog.showMessageBox = function(win, opts) {
        if (opts.title === 'SSH Host Key') {
          if (opts.defaultId !== 0 || !opts.detail.includes(expected.fingerprint)
            || !opts.message.includes('127.0.0.1:' + expected.port)) throw Error('Unexpected SSH trust prompt');
          return Promise.resolve({response:1});
        }
        if (opts.title === 'Upload files') {
          if (opts.defaultId !== 0 || !opts.detail.includes('will not be overwritten')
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
        if (opts.title === 'Upload file via SFTP') {
          if (!opts.properties.includes('openFile')) throw Error('Unexpected SFTP upload picker');
          return Promise.resolve({canceled:false,filePaths:[expected.pickerPath]});
        }
        if (opts.title === 'Choose where to save the Harbor skill') {
          if (!opts.properties.includes('openDirectory')) throw Error('Unexpected skill destination picker');
          return Promise.resolve({canceled:false,filePaths:[expected.skillParent]});
        }
        return open.apply(this, arguments);
      };
      dialog.showSaveDialog = function(win, opts) {
        if (opts.title === 'Save SFTP download') {
          const target = expected.savePaths[opts.defaultPath];
          if (!target) throw Error('Unexpected SFTP save picker: ' + opts.defaultPath);
          return Promise.resolve({canceled:false,filePath:target});
        }
        return save.apply(this, arguments);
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

export async function smokeTransfers({ rz, sz, scratch, cdp, evaluate, waitFor, inspector, capture = async () => {}, profile }) {
  const out = path.join(scratch, 'outbound');
  const received = path.join(scratch, 'received');
  const serverDir = path.join(scratch, 'peer-files');
  const dropTree = path.join(out, 'drop-dir');
  const skillParent = path.join(scratch, 'skill-dest');
  await Promise.all([
    out, received, serverDir, skillParent,
    path.join(dropTree, 'sub'), path.join(dropTree, 'empty-sub'),
  ].map((dir) => mkdir(dir, { recursive: true })));
  const drops = ['pane-upload.bin', 'filer-upload.bin', 'rz-upload.bin', 'rz-empty.txt'].map((name) => path.join(out, name));
  const pickerPath = path.join(out, 'picker-upload.bin');
  const treeFiles = {
    'root-note.txt': ascii,
    'sub/nested.bin': payload,
  };
  await Promise.all([
    ...drops.map((p, i) => writeFile(p, [payload, ascii, payload, Buffer.alloc(0)][i])),
    writeFile(pickerPath, payload),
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
  async function point(selector) {
    const at = await evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
      const r = el.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) return null;
      const x = Math.round(r.x + r.width / 2);
      const y = Math.round(r.y + r.height / 2);
      return el.contains(document.elementFromPoint(x, y)) ? { x, y } : null;
    })()`);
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
  const stageDir = path.join(received, '.harbor-zmodem');
  const singlePart = async () => {
    const names = await readdir(stageDir).catch(() => []);
    const parts = names.filter((n) => n.endsWith('.part'));
    return parts.length === 1 ? parts[0] : null;
  };
  try {
    const ws = await waitFor('loopback Node inspector', inspector);
    const fingerprint = `SHA256:${createHash('sha256').update(fixture.hostKey).digest('base64').replace(/=+$/, '')}`;
    await installFixtureDialogs(ws, {
      fingerprint, localDir: received, port: fixture.port, pickerPath, skillParent,
      savePaths: {
        'picker-upload.bin': path.join(received, 'picker-upload.bin'),
        'cancel-download.bin': path.join(received, 'cancel-download.bin'),
      },
    });

    // Download Skill… — the fixture dialog answers only the exact
    // directory picker; the exported folder holds the static SKILL.md and
    // the standalone CLI, nothing else.
    await evaluate(`${byId('dock-tab-agent')}.click()`);
    await waitFor('agent panel visible', () => evaluate(
      `!document.getElementById('agent-box').hidden`));
    await click('#agent-download');
    await waitFor('skill folder saved', () => evaluate(
      `document.getElementById('agent-msg').textContent.includes('harbor-terminal skill folder')`));
    const skillDir = path.join(skillParent, 'harbor-terminal');
    assert.deepEqual((await readdir(skillDir)).sort(), ['SKILL.md', 'harbor-agent.cjs'],
      'exactly the two skill files are exported');
    const skillText = await readFile(path.join(skillDir, 'SKILL.md'), 'utf8');
    assert.match(skillText, /^---\r?\n[\s\S]*name:\s*harbor-terminal[\s\S]*---/,
      'SKILL.md carries its frontmatter');
    const exportedCli = path.join(skillDir, 'harbor-agent.cjs');
    const { stdout: helpOut } = await execFileP(process.execPath, [exportedCli, '--help']);
    assert.match(helpOut, /propose SESSION_ID/, 'exported CLI runs standalone');
    for (const name of ['SKILL.md', 'harbor-agent.cjs']) {
      const text = await readFile(path.join(skillDir, name), 'utf8');
      assert.equal(/"token"\s*:\s*"[A-Za-z0-9_-]{16,}"/.test(text), false,
        `${name} ships no credentials`);
      assert.equal(/BEGIN (RSA |OPENSSH |)PRIVATE KEY/.test(text), false,
        `${name} ships no private keys`);
    }
    console.log('Packaged Agent skill download: picker, exclusive folder export, standalone CLI passed.');
    await evaluate(`(() => {
      ${byId('btn-new-tab')}.click();
      ${byId('host')}.value = '127.0.0.1';
      ${byId('port')}.value = ${JSON.stringify(String(fixture.port))};
      ${byId('user')}.value = ${JSON.stringify(FIXTURE_USER)};
      ${byId('connect-form')}.requestSubmit();
    })()`);
    await waitFor('masked SSH password prompt', () => evaluate("Boolean(document.querySelector('#ssh-auth[open] input[type=password]'))"));
    await evaluate(`document.querySelector('#ssh-auth input[type=password]').value = ${JSON.stringify(FIXTURE_PASSWORD)}`);
    await click('#ssh-auth-go');
    const id = await waitFor('connected built-in SSH pane', () => evaluate(`document.querySelector(${JSON.stringify(pane)})?.dataset.dropSession`));
    const write = (s) => evaluate(`window.harbor.write(${JSON.stringify(id)}, ${JSON.stringify(s)})`);
    assert.equal(fixture.authentications, 1);

    // A page-created file/DropEvent must never trigger an upload.
    await evaluate(`(() => {
      const d = new DataTransfer();
      d.items.add(new File(['no'], 'synthetic.bin'));
      document.querySelector(${JSON.stringify(pane)}).dispatchEvent(new DragEvent('drop', {dataTransfer:d,bubbles:true,cancelable:true}));
    })()`);
    assert.equal(await evaluate(`${byId('transfer-dock')}.hidden`), true);
    assert.equal(await evaluate(`${byId('transfer-jobs')}.childElementCount`), 0);
    await drop(pane, [drops[0]]);
    await waitFor('SSH pane drop upload in SFTP home', hasTransfer(/^Uploaded 1\/1/));
    assert.deepEqual(fixture.files.get(`${REMOTE_HOME}/pane-upload.bin`), payload);
    await drop(pane, [drops[0]]);
    await waitFor('SFTP rejects existing file', hasTransfer(/file already exists/i));
    assert.deepEqual(fixture.files.get(`${REMOTE_HOME}/pane-upload.bin`), payload);

    // Native folder drop: nested files plus an empty subdirectory.
    await drop(pane, [dropTree]);
    await waitFor('SSH pane folder drop completes', hasTransfer(/^Uploaded 2\/2/));
    assert.equal(fixture.directories.has(`${REMOTE_HOME}/drop-dir`), true);
    assert.equal(fixture.directories.has(`${REMOTE_HOME}/drop-dir/sub`), true);
    assert.equal(fixture.directories.has(`${REMOTE_HOME}/drop-dir/empty-sub`), true);
    assert.deepEqual(fixture.files.get(`${REMOTE_HOME}/drop-dir/root-note.txt`), ascii);
    assert.deepEqual(fixture.files.get(`${REMOTE_HOME}/drop-dir/sub/nested.bin`), payload);

    // Shell cwd reporting: the fixture emits an OSC 7 hint split across
    // channel writes; Connect must land in the reported folder on this same
    // pinned SSH connection, not the login directory. The fixture prints a
    // marker right after the OSC — wait for it, never the echoed command.
    const paneRows = (sid) => `[...document.querySelectorAll('.pane[data-session-id=${JSON.stringify(sid)}]` +
      ` .xterm-rows > div')].map((r) => r.textContent).join(' ')`;
    const listedNames = `[...document.querySelectorAll('#filer-body .filer-entry')].map((e) => e.textContent)`;
    const selectTab = (sid) => evaluate(
      `document.querySelector(${JSON.stringify(`#tabs .tab-item[data-sid="${sid}"] .tab`)})?.click()`);
    await write(`cwd-split ${REMOTE_INBOX}\r`);
    await waitFor('first OSC 7 report emitted', () => evaluate(
      `${paneRows(id)}.includes('__fixture_cwd_reported_cwd-split__')`));
    await evaluate(`${byId('dock-tab-filer')}.click()`);
    await waitFor('Filer tab visible', () => evaluate(`!${byId('filer-box')}.hidden`));
    await evaluate(`${byId('filer-mode-remote')}.click(); ${byId('rf-connect')}.click()`);
    await waitFor('Filer follows terminal cwd on connect', () => evaluate(
      `${byId('filer-crumbs')}.textContent === ${JSON.stringify(REMOTE_INBOX)}`));
    await waitFor('visible crumb and drop pin on A', () => evaluate(
      `!${byId('filer-crumbs')}.hidden && document.querySelector(${JSON.stringify(filer)})?.dataset.dropSession === ${JSON.stringify(id)}`));
    await waitFor('inbox sentinel listed', () => evaluate(
      `${listedNames}.some((n) => n.includes('inbox-sentinel.bin'))`));

    // A second fixture SSH tab with its own distinct cwd: selecting it
    // swaps the whole remote view — exact session pin, no stale listing.
    await evaluate(`(() => {
      ${byId('btn-new-tab')}.click();
      ${byId('host')}.value = '127.0.0.1';
      ${byId('port')}.value = ${JSON.stringify(String(fixture.port))};
      ${byId('user')}.value = ${JSON.stringify(FIXTURE_USER)};
      ${byId('connect-form')}.requestSubmit();
    })()`);
    await waitFor('second masked SSH password prompt', () => evaluate("Boolean(document.querySelector('#ssh-auth[open] input[type=password]'))"));
    await evaluate(`document.querySelector('#ssh-auth input[type=password]').value = ${JSON.stringify(FIXTURE_PASSWORD)}`);
    await click('#ssh-auth-go');
    const id2 = await waitFor('second connected SSH pane', () => evaluate(
      `[...document.querySelectorAll(${JSON.stringify(pane)})].map((p) => p.dataset.dropSession).find((x) => x !== ${JSON.stringify(id)})`));
    assert.equal(fixture.authentications, 2);
    // B has reported no cwd yet — following it must land on the login
    // directory (remote cwd unknown), then move once it reports.
    await waitFor('B login-directory fallback', () => evaluate(
      `${byId('filer-crumbs')}.textContent === ${JSON.stringify(REMOTE_HOME)}`));
    assert.equal(await evaluate(`document.querySelector(${JSON.stringify(filer)})?.dataset.dropSession`), id2);
    await evaluate(`window.harbor.write(${JSON.stringify(id2)}, ${JSON.stringify(`cwd1337 ${REMOTE_OTHER}\r`)})`);
    await waitFor('OSC 1337 report emitted', () => evaluate(
      `${paneRows(id2)}.includes('__fixture_cwd_reported_cwd1337__')`));
    await waitFor('Filer follows B to its reported folder', () => evaluate(
      `${byId('filer-crumbs')}.textContent === ${JSON.stringify(REMOTE_OTHER)}`));
    await waitFor("B's own sentinel listed, no A row", () => evaluate(
      `${listedNames}.some((n) => n.includes('other-sentinel.bin'))
        && !${listedNames}.some((n) => n.includes('inbox-sentinel.bin'))`));

    // Back to A before arming the gate — a plain selection swap lists A
    // again from its own browser.
    await selectTab(id);
    await waitFor('Filer back on A inbox', () => evaluate(
      `${byId('filer-crumbs')}.textContent === ${JSON.stringify(REMOTE_INBOX)}`));
    await waitFor('A sentinel re-listed', () => evaluate(
      `${listedNames}.some((n) => n.includes('inbox-sentinel.bin'))`));

    // A→B→A selection race: arm the gate so B's follow-connect READDIR is
    // deterministically held while the user switches back — the view must
    // clear synchronously, then A is genuinely re-listed (never a replay
    // of its destroyed browser's DOM).
    fixture.listGate.enabled = true;
    await selectTab(id2);
    await waitFor('B connect READDIR held at the fixture', () => fixture.listGate.held > 0);
    assert.equal(await evaluate(`document.querySelector(${JSON.stringify(filer)})?.dataset.dropSession`), undefined,
      'a pending held connect exposes no drop pin');
    await selectTab(id);
    assert.equal(await evaluate(`[...document.querySelectorAll('#filer-body .filer-entry')].length`), 0,
      'no stale listing may linger across the rapid switch');
    assert.equal(await evaluate(`${byId('filer-actions')}.hidden`), true,
      'mutation toolbar hides while the new target resolves');
    assert.equal(await evaluate(`${byId('filer-crumbs')}.hidden`), true,
      'stale crumbs hide while the new target resolves');
    assert.equal(await evaluate(`document.querySelector(${JSON.stringify(filer)})?.dataset.dropSession`), undefined,
      'no drop pin while the new target resolves');
    // B's reply flushes; the reconcile connects A and re-lists it — a
    // file added after the switch must appear, proving a fresh listing.
    fixture.files.set(`${REMOTE_INBOX}/fresh-a.bin`, Buffer.from('fresh a'));
    fixture.releaseListGate();
    await waitFor('Filer follows selection back to A', () => evaluate(
      `${byId('filer-crumbs')}.textContent === ${JSON.stringify(REMOTE_INBOX)}`));
    await waitFor('fresh A file genuinely re-listed', () => evaluate(
      `${listedNames}.some((n) => n.includes('fresh-a.bin'))`));
    assert.equal(await evaluate(`document.querySelector(${JSON.stringify(filer)})?.dataset.dropSession`), id);

    // Explicit Disconnect stops cwd following until Remote is chosen
    // again — a selection change alone must not reconnect.
    await evaluate(`${byId('rf-disconnect')}.click()`);
    await waitFor('disconnect settles', () => evaluate(
      `${byId('rf-disconnect')}.hidden && !${byId('rf-connect')}.hidden`));
    await selectTab(id2);
    await sleep(400);
    assert.equal(await evaluate(`${byId('filer-crumbs')}.hidden`), true,
      'disconnect stops cwd following on selection change');
    await evaluate(`${byId('filer-mode-remote')}.click()`);
    await waitFor('Remote choice resumes following B', () => evaluate(
      `${byId('filer-crumbs')}.textContent === ${JSON.stringify(REMOTE_OTHER)}`));
    await selectTab(id);
    await waitFor('Filer resumes on A inbox', () => evaluate(
      `${byId('filer-crumbs')}.textContent === ${JSON.stringify(REMOTE_INBOX)}`));
    await waitFor('A listing restored after resume', () => evaluate(
      `${listedNames}.some((n) => n.includes('inbox-sentinel.bin'))`));

    // Explicit absolute-path navigation drives sftp:nav 'path' — no PTY
    // writes involved; 'Terminal folder' resumes cwd following.
    await evaluate(`${byId('rf-goto')}.click()`);
    await evaluate(`${byId('prompt-input')}.value = ${JSON.stringify(REMOTE_HOME)}`);
    await evaluate(`${byId('prompt-ok')}.click()`);
    await waitFor('Go to path lands on home', () => evaluate(
      `${byId('filer-crumbs')}.textContent === ${JSON.stringify(REMOTE_HOME)}`));
    await evaluate(`${byId('rf-terminal')}.click()`);
    await waitFor('Terminal folder resumes inbox', () => evaluate(
      `${byId('filer-crumbs')}.textContent === ${JSON.stringify(REMOTE_INBOX)}`));
    await drop(filer, [drops[1]]);
    await waitFor('Remote Filer native file drop completes', hasTransfer(/^Uploaded 1\/1.*\/inbox/));
    assert.deepEqual(fixture.files.get(`${REMOTE_INBOX}/filer-upload.bin`), ascii);
    assert.equal(fixture.files.has(`${REMOTE_HOME}/filer-upload.bin`), false);
    await waitFor('Remote Filer refresh after native drop', () => evaluate(`Boolean(document.querySelector(${JSON.stringify(filer)}) && [...document.querySelectorAll('#filer-body .filer-file')].some(e => e.textContent.startsWith('filer-upload.bin (')))`));
    // Folder drop into the pinned filer directory as well. The list must
    // not overflow into Shell — a real hit-test on a visible file row.
    await point('#filer-body .filer-file');
    await drop(filer, [dropTree]);
    await waitFor('Remote Filer folder drop completes', hasTransfer(/^Uploaded 2\/2.*\/inbox/));
    assert.equal(fixture.directories.has(`${REMOTE_INBOX}/drop-dir/sub`), true);
    assert.equal(fixture.directories.has(`${REMOTE_INBOX}/drop-dir/empty-sub`), true);
    assert.deepEqual(fixture.files.get(`${REMOTE_INBOX}/drop-dir/sub/nested.bin`), payload);
    assert.equal(fixture.authentications, 2, 'SFTP reuses the authenticated terminal connection');

    // Remote Filer picker upload → picker download → mid-flight cancel.
    await waitFor('Filer released after upload', () => evaluate(`!${byId('rf-upload')}.disabled`));
    await click('#rf-upload');
    await waitFor('picker upload completes', hasTransfer(/^Uploaded picker-upload\.bin/));
    assert.deepEqual(fixture.files.get(`${REMOTE_INBOX}/picker-upload.bin`), payload);
    const dlButton = (name) => `(() => [...document.querySelectorAll('#filer-body .filer-entry')].find(e =>
      e.querySelector('.filer-file')?.textContent.startsWith(${JSON.stringify(`${name} (`)}))?.querySelector('button:not(:disabled)'))()`;
    await waitFor('Filer refreshes after picker upload', () => evaluate(`Boolean(${dlButton('picker-upload.bin')})`));
    await evaluate(`${dlButton('picker-upload.bin')}.click()`);
    await waitFor('picker download completes', hasTransfer(/^Downloaded picker-upload\.bin/));
    assert.deepEqual(await readFile(path.join(received, 'picker-upload.bin')), payload);
    await waitFor('Filer released after download', () => evaluate(`!${byId('filer-refresh')}.disabled`));
    fixture.files.set(`${REMOTE_INBOX}/cancel-download.bin`, payload);
    await click('#filer-refresh');
    await waitFor('cancel fixture is visible', () => evaluate(`Boolean(${dlButton('cancel-download.bin')})`));
    await evaluate(`${dlButton('cancel-download.bin')}.click()`);
    await waitFor('SFTP READ pending after confirmed progress', () => fixture.readGate.reached);
    await waitFor('active transfer row', () => evaluate("Boolean(document.querySelector('#transfer-jobs .transfer-job[data-phase=running] button:not([hidden])'))"));
    await waitFor('confirmed progress row', () => evaluate("document.querySelector('#transfer-jobs .transfer-job[data-phase=running] progress')?.value > 0"));
    assert.equal(await evaluate(`(async () => {
      try { await window.harbor.sftpUpload(${JSON.stringify(id)}); return false; }
      catch (error) { return error.message.includes('An SFTP transfer is already in progress'); }
    })()`), true);
    assert.equal(await evaluate(`(async () => {
      try { await window.harbor.sftpUpload(${JSON.stringify(id2)}); return false; }
      catch (error) { return error.message.includes('Remote browser changed'); }
    })()`), true, 'an upload pinned to another session is refused while A owns the Filer');
    await capture('transfer-active');
    await click('#transfer-hide');
    assert.equal(await evaluate(`${byId('transfer-dock')}.hidden`), true);
    await evaluate(`(() => {
      [...document.querySelectorAll('.menu-label')].find(b => b.textContent === 'View').click();
      [...document.querySelectorAll('.menu-item.open .menu-drop button')].find(b => b.textContent === 'Transfer').click();
    })()`);
    assert.equal(await evaluate(`${byId('transfer-dock')}.hidden`), false);
    await click('#transfer-jobs .transfer-job[data-phase=running] button');
    await waitFor('SFTP download canceled', hasTransfer(/^Download canceled/));
    await assert.rejects(stat(path.join(received, 'cancel-download.bin')), { code: 'ENOENT' });
    assert.equal(await evaluate(`${byId('filer-crumbs')}.textContent`), REMOTE_INBOX);
    assert.equal(fixture.authentications, 2);
    await capture('transfer-history');
    await click('#transfer-clear');
    assert.equal(await evaluate(`${byId('transfer-jobs')}.childElementCount`), 0);
    await click('#transfer-hide');
    console.log('Packaged built-in SSH and SFTP: password login, file/folder drops, exclusive creation, picker upload/download, dock history and cancellation passed on one SSH connection.');

    const rzIndex = fixture.peerRuns.length;
    assert.equal(await write('rz\r'), true);
    await waitFor('automatic rz offer', has('zmodem-auto-text', /ZMODEM upload/));
    assert.equal(await evaluate(`${byId('zmodem-auto-policy-row')}.hidden`), false);
    assert.equal(await evaluate(`[...${byId('zmodem-auto-policy')}.options].filter(o=>!o.disabled).length`), 7,
      'send offers 7 enabled policies (newer-and-larger hidden)');
    await capture('zmodem-offer');
    await drop(pane, drops.slice(2));
    await waitFor('rz transfer completion', has('zmodem-auto-text', /^ZMODEM complete/), 30000);
    await waitFor('real rz exits', () => fixture.peerRuns[rzIndex]?.code !== undefined);
    assert.equal(fixture.peerRuns[rzIndex].code, 0, fixture.peerRuns[rzIndex].diagnostic);
    assert.deepEqual(await readFile(path.join(serverDir, 'rz-upload.bin')), payload);
    assert.deepEqual(await readFile(path.join(serverDir, 'rz-empty.txt')), Buffer.alloc(0));
    assert.equal(fixture.files.has(`${REMOTE_INBOX}/rz-upload.bin`), false, 'An rz drop must not route via SFTP');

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
    assert.equal(fixture.authentications, 2);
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
