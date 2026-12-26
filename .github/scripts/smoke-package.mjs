import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { smokeTransfers } from './smoke-transfers.mjs';
import { smokeWorkbench } from './smoke-workbench.mjs';
import { CDP_REPLY_TIMEOUT, waitForPackagedWorkbench } from './smoke-startup.mjs';

if (process.argv.length !== 3 || !process.argv[2]) {
  throw new Error('Usage: node smoke-package.mjs <path-to-packaged-executable>');
}
const executable = path.resolve(process.argv[2]);
const scratch = await mkdtemp(path.join(tmpdir(), 'harbor-package-test-'));
const profile = path.join(scratch, 'profile');
const home = path.join(scratch, 'home');
await mkdir(home);
const env = { ...process.env, HOME: home, ZDOTDIR: home };
for (const key of Object.keys(env)) {
  if (key.toUpperCase() === 'ELECTRON_RUN_AS_NODE') delete env[key];
}
if (process.platform === 'win32') env.USERPROFILE = home;

const rz = process.env.HARBOR_LRZ;
const sz = process.env.HARBOR_LSZ;
assert.equal(Boolean(rz), Boolean(sz), 'Provide both lrzsz test binaries or neither');
const child = spawn(executable, [
  `--user-data-dir=${profile}`,
  '--remote-debugging-address=127.0.0.1',
  '--remote-debugging-port=0',
  // Chromium's own keychain test double keeps the encryption path real while
  // avoiding GUI-only authorization for an unsigned CI build.
  ...(process.platform === 'darwin' ? ['--use-mock-keychain'] : []),
  '--inspect=127.0.0.1:0',
  ...(process.platform === 'linux' && process.env.HARBOR_OZONE === 'headless' ? ['--ozone-platform=headless'] : []),
  '--disable-gpu',
  '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding',
], { env, stdio: ['ignore', 'pipe', 'pipe'] });
let log = '';
let exit;
for (const stream of [child.stdout, child.stderr]) {
  stream.setEncoding('utf8').on('data', (text) => { log = (log + text).slice(-16000); });
}
const stopped = new Promise((resolve) => {
  child.once('error', (err) => { exit = err.message; resolve(); });
  child.once('exit', (code, signal) => { exit = `code ${code}, signal ${signal}`; resolve(); });
});

async function waitFor(description, read, ms = 20000) {
  const end = Date.now() + ms;
  for (; Date.now() < end; await sleep(100)) {
    if (exit !== undefined) throw new Error(`App stopped before ${description}: ${exit}`);
    const value = await read();
    if (value) return value;
  }
  throw new Error(`Timed out waiting for ${description}`);
}

const pending = new Map();
const runtimeErrors = [];
let ws;
let nextCall = 0;

function cdp(method, params = {}) {
  const id = ++nextCall;
  // Built at invocation so the rejection carries the true calling stack.
  const timeoutError = new Error(`No CDP reply: ${method}`);
  timeoutError.code = CDP_REPLY_TIMEOUT;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(timeoutError);
    }, 5000);
    pending.set(id, (message) => {
      clearTimeout(timer);
      if (message.error) reject(new Error(`${method}: ${message.error.message}`));
      else resolve(message.result);
    });
    ws.send(JSON.stringify({ id, method, params }));
  });
}

async function evaluate(expression, { awaitPromise = true } = {}) {
  const reply = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise });
  if (reply.exceptionDetails) {
    throw new Error(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text);
  }
  return reply.result.value;
}

const inspectorUrl = () => log.match(/Debugger listening on (ws:\/\/127\.0\.0\.1:\d+\/[a-f0-9-]+)/)?.[1];
async function isolateMainInput() {
  const main = new WebSocket(await waitFor('main-process inspector', inspectorUrl));
  try {
    await new Promise((resolve, reject) => { main.onopen = resolve; main.onerror = reject; });
    const reply = await new Promise((resolve) => {
      main.onmessage = ({ data }) => { const m = JSON.parse(data); if (m.id === 1) resolve(m); };
      main.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: {
        expression: `process.mainModule.require('electron').BrowserWindow.getAllWindows()
          .map((win) => {
            win.setIgnoreMouseEvents(true);
            win.isFocused = () => true;
            return win.isFocused();
          }).join()`,
        returnByValue: true,
      } }));
    });
    assert.equal(reply.result?.result?.value, 'true', 'main window input isolated');
  } finally { main.close(); }
}

// Optional visual evidence: set HARBOR_CAPTURE_DIR to an absolute path (the
// caller precreates it) and each named capture lands as a PNG there.
const captureDir = process.env.HARBOR_CAPTURE_DIR;
const capture = typeof captureDir === 'string' && path.isAbsolute(captureDir)
  ? async (name) => {
    if (!/^[a-z0-9-]+$/i.test(name)) throw new Error(`Bad capture name: ${name}`);
    const shot = await cdp('Page.captureScreenshot', { format: 'png' });
    await writeFile(path.join(captureDir, `${name}.png`), Buffer.from(shot.data, 'base64'));
  }
  : async () => {};

try {
  // Windows CI cold starts can spend tens of seconds in Defender/first-run
  // scanning before Chromium exposes the page; keep the bound explicit.
  const port = await waitFor('loopback CDP port', async () => {
    try {
      const contents = await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8');
      const number = Number(contents.split(/\r?\n/, 1)[0]);
      return Number.isInteger(number) && number > 0 && number <= 65535 ? number : null;
    } catch (err) {
      // Windows can briefly hold a lock while Chromium creates the file.
      const transient = err.code === 'ENOENT'
        || (err.code === 'EBUSY' && process.platform === 'win32');
      if (!transient) throw err;
      return null;
    }
  }, 60000);
  const url = await waitFor('packaged index.html', async () => {
    let pages;
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) });
      if (!response.ok) return null;
      pages = await response.json();
    } catch { return null; }
    const page = pages.find((item) => item.type === 'page' && /\/app\.asar\/src\/renderer\/index\.html$/.test(item.url));
    if (!page) return null;
    const endpoint = new URL(page.webSocketDebuggerUrl);
    assert.equal(endpoint.origin, `ws://127.0.0.1:${port}`);
    return endpoint;
  }, 60000);

  ws = new WebSocket(url);
  ws.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data);
    if (message.id) {
      const receive = pending.get(message.id);
      pending.delete(message.id);
      receive?.(message);
    }
    if (message.method === 'Runtime.exceptionThrown') {
      runtimeErrors.push(message.params.exceptionDetails.exception?.description ?? message.params.exceptionDetails.text);
    }
  });
  await waitFor('CDP connection', () => {
    if (ws.readyState === WebSocket.CLOSED) throw new Error('CDP connection closed');
    return ws.readyState === WebSocket.OPEN;
  }, 5000);
  console.log('CDP connected to packaged workbench');
  await cdp('Runtime.enable');
  await cdp('Page.enable');
  // Local runs on a desk in use: the real pointer or another app taking focus
  // breaks drags and the main-process focus gates. CI keeps the real checks.
  if (process.env.HARBOR_SMOKE_ISOLATE_INPUT === '1') {
    await cdp('Emulation.setFocusEmulationEnabled', { enabled: true });
    await isolateMainInput();
  }
  await waitForPackagedWorkbench({
    evaluate,
    waitFor,
    platform: process.platform,
    onProbeTimeout: () => console.log(
      `Startup probe hit a CDP reply timeout on ${process.platform}; still waiting for the interactive workbench`),
  });
  await capture('workbench');
  // Visual evidence of the rendered dialogs — only when a capture dir is
  // set, so the smoke does not wiggle UI needlessly otherwise.
  if (typeof captureDir === 'string' && path.isAbsolute(captureDir)) {
    await evaluate(`document.getElementById('btn-new-tab').click()`);
    await capture('new-session');
    await evaluate(`document.getElementById('btn-modal-cancel').click()`);
    await evaluate(`(() => {
      const $ = (id) => document.getElementById(id);
      $('btn-new-tab').click(); $('btn-onekey-manager').click();
    })()`);
    await capture('onekeys');
    await evaluate(`(() => {
      const $ = (id) => document.getElementById(id);
      $('okm-cancel').click(); $('btn-modal-cancel').click();
    })()`);
  }
  assert.deepEqual(await evaluate(`[...document.querySelectorAll('dialog')].filter(d => d.getClientRects().length).map(d => d.id)`), []);
  assert.equal(await evaluate(`(async () => {
    document.getElementById('btn-new-tab').click();
    const form = document.getElementById('modal-overlay');
    const open = form.open;
    document.getElementById('btn-modal-cancel').click();
    return open && !form.open;
  })()`), true, 'New Session opens and cancels in the package');
  assert.equal(await evaluate(`(async () => {
    const $ = (id) => document.getElementById(id);
    $('btn-new-tab').click();
    $('btn-onekey-manager').click();
    const mgr = $('onekey-manager');
    const pages = [...mgr.querySelectorAll('[data-okm]')].map((n) => n.textContent.trim());
    const open = mgr.open;
    $('okm-cancel').click();
    $('btn-modal-cancel').click();
    return open && pages.includes('SSH') && pages.includes('Account')
      && pages.includes('Sessions') && !mgr.open && !$('modal-overlay').open;
  })()`), true, 'OneKeys Manager and connection form open/cancel');
  assert.equal(await evaluate(`(async () => {
    const $ = (id) => document.getElementById(id);
    const state = await window.harbor.lockState();
    $('st-lock').click();
    const open = $('screen-lock').open;
    $('lock-opt-cancel').click();
    return state.configured === false && state.locked === false
      && open && !$('screen-lock').open;
  })()`), true, 'Screen Lock options open/cancel on a fresh profile');

  const command = process.platform === 'win32'
    ? "Write-Output ('__harbor_' + 'packaged_ok__')"
    : "printf '%s%s\\n' '__harbor_' 'packaged_ok__'";
  await evaluate(`document.querySelector('#bottom-area .pane.active .xterm textarea').focus()`);
  for (const key of command) {
    await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key, text: key });
    await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key });
  }
  await cdp('Input.dispatchKeyEvent', {
    type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13,
  });
  await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter' });
  await waitFor('output from the packaged local PTY', () => evaluate(`
    [...document.querySelectorAll('#bottom-area .pane.active .xterm-rows > div')]
      .some(row => row.textContent.trim() === '__harbor_packaged_ok__')
  `));
  assert.deepEqual(runtimeErrors, []);
  console.log(`Packaged ${process.platform}/${process.arch}: renderer, New Session, OneKeys Manager, Screen Lock, and local PTY passed.`);
  // agentEnv carries the isolated HOME/USERPROFILE so the Agent CLI's
  // auto-discovery scans only this run's private registry.
  await smokeWorkbench({ cdp, evaluate, waitFor, capture, profile, agentEnv: env });
  assert.deepEqual(runtimeErrors, []);
  console.log(`Packaged ${process.platform}/${process.arch}: dock resize, font zoom, scheduled Sender, Agent CLI review, Quick Commands and readable compact chrome passed.`);
  await smokeTransfers({
    rz, sz, scratch, cdp, evaluate, waitFor, capture, profile, agentEnv: env,
    inspector: inspectorUrl,
  });
  assert.deepEqual(runtimeErrors, []);
} catch (err) {
  if (log) console.error(log);
  console.error(`Isolated smoke profile: ${scratch}`);
  throw err;
} finally {
  ws?.close();
  if (exit === undefined) {
    child.kill();
    await Promise.race([stopped, sleep(3000, undefined, { ref: false })]);
    if (exit === undefined) child.kill('SIGKILL');
  }
}
