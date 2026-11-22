import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  startSshFixture, FIXTURE_USER, FIXTURE_PASSWORD, REMOTE_HOME, REMOTE_INBOX,
} from './ssh-fixture.mjs';

const payload = Buffer.from(Array.from({ length: 38_913 }, (_, i) => i & 0xff));
const ascii = Buffer.from('transfer fixture\n');
const downloadNames = ['from-sz.bin', 'from-sz.txt'];
const pane = '.terminal-host[data-file-drop="pane"]';
const filer = '#filer-body[data-file-drop="filer"]';

// Replace only the OS-modal responses. The app's ownership checks, rendered
// password prompt, native DropEvent, IPC handlers and on-disk writes are real.
async function installFixtureDialogs(inspector, { fingerprint, localDir, port }) {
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
      const {dialog} = process.mainModule.require('electron');
      const expected = ${JSON.stringify({ fingerprint, localDir, port })};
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

export async function smokeTransfers({ rz, sz, scratch, cdp, evaluate, waitFor, inspector }) {
  const out = path.join(scratch, 'outbound');
  const received = path.join(scratch, 'received');
  const serverDir = path.join(scratch, 'peer-files');
  await Promise.all([out, received, serverDir].map((dir) => mkdir(dir)));
  const drops = ['pane-upload.bin', 'filer-upload.bin', 'rz-upload.bin', 'rz-empty.txt'].map((name) => path.join(out, name));
  await Promise.all([
    ...drops.map((p, i) => writeFile(p, [payload, ascii, payload, Buffer.alloc(0)][i])),
    ...downloadNames.map((name, i) => writeFile(path.join(serverDir, name), [payload, ascii][i])),
  ]);
  const fixture = await startSshFixture({ rz, sz, serverDir, downloadNames });
  const byId = (id) => `document.getElementById(${JSON.stringify(id)})`;
  const text = (id) => evaluate(`${byId(id)}.textContent`);
  async function point(selector) {
    const at = await evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      const r = el.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) return null;
      return {x:Math.round(r.x + r.width / 2), y:Math.round(r.y + r.height / 2)};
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
  try {
    const ws = await waitFor('loopback Node inspector', inspector);
    const fingerprint = `SHA256:${createHash('sha256').update(fixture.hostKey).digest('base64').replace(/=+$/, '')}`;
    await installFixtureDialogs(ws, { fingerprint, localDir: received, port: fixture.port });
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
    assert.equal(await evaluate(`${byId('drop-upload')}.hidden`), true);
    await drop(pane, [drops[0]]);
    await waitFor('SSH pane drop upload in SFTP home', has('drop-upload-text', /^Uploaded 1\/1/));
    assert.deepEqual(fixture.files.get(`${REMOTE_HOME}/pane-upload.bin`), payload);
    await drop(pane, [drops[0]]);
    await waitFor('SFTP rejects existing file', has('drop-upload-text', /file already exists/i));
    assert.deepEqual(fixture.files.get(`${REMOTE_HOME}/pane-upload.bin`), payload);

    await evaluate(`${byId('filer-mode-remote')}.click(); ${byId('rf-connect')}.click()`);
    await waitFor('SFTP inbox row', () => evaluate(`[...document.querySelectorAll('#filer-body button')].some(b=>b.textContent.includes('inbox'))`));
    await evaluate(`[...document.querySelectorAll('#filer-body button')].find(b=>b.textContent.includes('inbox')).click()`);
    await waitFor('Remote Filer pins inbox', () => evaluate(`Boolean(document.querySelector(${JSON.stringify(filer)}) && ${byId('filer-crumbs')}.textContent.includes('inbox'))`));
    await drop(filer, [drops[1]]);
    await waitFor('Remote Filer native file drop completes', has('drop-upload-text', /^Uploaded 1\/1.*\/inbox/));
    assert.deepEqual(fixture.files.get(`${REMOTE_INBOX}/filer-upload.bin`), ascii);
    assert.equal(fixture.files.has(`${REMOTE_HOME}/filer-upload.bin`), false);
    assert.equal(fixture.authentications, 1, 'SFTP reuses the authenticated terminal connection');
    console.log('Packaged built-in SSH: password login, trusted pane and Filer drops, same-connection SFTP and exclusive creation passed.');

    assert.equal(await write('rz\r'), true);
    await waitFor('automatic rz offer', has('zmodem-auto-text', /ZMODEM upload/));
    await drop(pane, drops.slice(2));
    await waitFor('rz transfer completion', has('zmodem-auto-text', /^ZMODEM complete/), 30000);
    await waitFor('real rz exits', () => fixture.peerRuns[0]?.code !== undefined);
    assert.equal(fixture.peerRuns[0].code, 0, fixture.peerRuns[0].diagnostic);
    assert.deepEqual(await readFile(path.join(serverDir, 'rz-upload.bin')), payload);
    assert.deepEqual(await readFile(path.join(serverDir, 'rz-empty.txt')), Buffer.alloc(0));
    assert.equal(fixture.files.has(`${REMOTE_INBOX}/rz-upload.bin`), false, 'An rz drop must not route via SFTP');

    assert.equal(await write('sz\r'), true);
    await waitFor('automatic sz offer', has('zmodem-auto-text', /ZMODEM download/));
    await click('#zmodem-auto-choose');
    await waitFor('sz transfer completion', has('zmodem-auto-text', /^ZMODEM complete/), 30000);
    await waitFor('real sz exits', () => fixture.peerRuns[1]?.code !== undefined);
    assert.equal(fixture.peerRuns[1].code, 0, fixture.peerRuns[1].diagnostic);
    assert.deepEqual(await readFile(path.join(received, downloadNames[0])), payload);
    assert.deepEqual(await readFile(path.join(received, downloadNames[1])), ascii);

    assert.equal(await write('rz\r'), true);
    await waitFor('second rz offer', has('zmodem-auto-text', /ZMODEM upload/));
    assert.equal(await write('\x03'), true);
    await waitFor('rz canceled by Ctrl+C', has('zmodem-auto-text', /canceled/i));
    await waitFor('canceled rz exits', () => fixture.peerRuns[2]?.code !== undefined);
    await sleep(350); // bounded protocol tail drain after cancellation
    assert.equal(await write('probe\r'), true);
    await waitFor('SSH shell usable after transfer and cancel', () => evaluate(`
      [...document.querySelectorAll('#terminal-area .xterm-rows > div')]
        .some(row=>row.textContent.includes('__fixture_shell_resumed__'))
    `));
    assert.equal(fixture.authentications, 1);
    console.log('Packaged automatic ZMODEM: real rz and sz, multi-file byte equality, cancellation and resumed SSH shell passed.');
  } catch (err) {
    console.error('Transfer status:', await text('drop-upload-text').catch(() => ''), await text('zmodem-auto-text').catch(() => ''));
    console.error('lrzsz peers:', fixture.peerRuns);
    throw err;
  } finally {
    await fixture.close();
  }
}
