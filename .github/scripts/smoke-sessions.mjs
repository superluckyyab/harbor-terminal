// Restart persistence smoke for the durable Session store. One isolated
// packaged userData profile is reused across two real application launches.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { CDP_REPLY_TIMEOUT, waitForPackagedWorkbench } from './smoke-startup.mjs';

if (process.argv.length !== 3 || !process.argv[2]) {
  throw new Error('Usage: node smoke-sessions.mjs <path-to-packaged-executable>');
}
const executable = path.resolve(process.argv[2]);
const scratch = await mkdtemp(path.join(tmpdir(), 'harbor-session-smoke-'));
const profile = path.join(scratch, 'profile');
const home = path.join(scratch, 'home');
await mkdir(home);
const env = { ...process.env, HOME: home, ZDOTDIR: home };
for (const key of Object.keys(env)) if (key.toUpperCase() === 'ELECTRON_RUN_AS_NODE') delete env[key];
if (process.platform === 'win32') env.USERPROFILE = home;

async function launch() {
  const child = spawn(executable, [
    `--user-data-dir=${profile}`, '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
    ...(process.platform === 'darwin' ? ['--use-mock-keychain'] : []),
    ...(process.platform === 'linux' && process.env.HARBOR_OZONE === 'headless' ? ['--ozone-platform=headless'] : []),
    '--disable-gpu',
  ], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  let exit;
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8').on('data', (text) => { log = (log + text).slice(-12000); });
  }
  const stopped = new Promise((resolve) => {
    child.once('error', (err) => { exit = err.message; resolve(); });
    child.once('exit', (code, signal) => { exit = `code ${code}, signal ${signal}`; resolve(); });
  });
  async function waitFor(description, read, ms = 20000) {
    const end = Date.now() + ms;
    for (; Date.now() < end; await sleep(100)) {
      if (exit !== undefined) throw new Error(`App stopped before ${description}: ${exit}\n${log}`);
      const value = await read();
      if (value) return value;
    }
    throw new Error(`Timed out waiting for ${description}\n${log}`);
  }
  const pending = new Map();
  const runtimeErrors = [];
  let ws;
  let nextCall = 0;
  function cdp(method, params = {}) {
    const id = ++nextCall;
    const timeoutError = new Error(`No CDP reply: ${method}`);
    timeoutError.code = CDP_REPLY_TIMEOUT;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(timeoutError); }, 5000);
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
  const port = await waitFor('loopback CDP port', async () => {
    try {
      const text = await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8');
      const n = Number(text.split(/\r?\n/, 1)[0]);
      if (!Number.isInteger(n) || n <= 0 || n > 65535) return null;
      // Windows can expose a partially written numeric first line. Treat the
      // port as real only after the loopback CDP endpoint answers; otherwise
      // keep re-reading until the complete port arrives.
      const probe = await fetch(`http://127.0.0.1:${n}/json/version`, { signal: AbortSignal.timeout(1000) })
        .then((res) => res.ok).catch(() => false);
      return probe ? n : null;
    } catch (err) {
      if (err.code === 'ENOENT' || (err.code === 'EBUSY' && process.platform === 'win32')) return null;
      throw err;
    }
  }, 60000);
  let pageDebug = 'no response yet';
  const wsUrl = await waitFor('packaged renderer page', async () => {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) });
      if (!res.ok) { pageDebug = `HTTP ${res.status}`; return null; }
      const pages = await res.json();
      pageDebug = pages.length
        ? pages.map((item) => `${item.type}:${item.url}`).join(' | ').slice(0, 1200)
        : 'empty target list';
      const page = pages.find((item) => item.type === 'page' && /\/renderer\/index\.html$/.test(item.url));
      return page ? new URL(page.webSocketDebuggerUrl) : null;
    } catch (err) {
      pageDebug = `fetch failed: ${err?.message || err}`.slice(0, 300);
      return null;
    }
  }, 90000).catch((err) => {
    throw new Error(`${err.message}; last /json/list: ${pageDebug}`);
  });
  ws = new WebSocket(wsUrl);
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
  await waitFor('CDP connection', () => ws.readyState === WebSocket.OPEN, 5000);
  await cdp('Runtime.enable');
  await cdp('Page.enable');
  await waitForPackagedWorkbench({ evaluate, waitFor, platform: process.platform });
  async function close() {
    if (exit === undefined) {
      child.kill();
      await Promise.race([stopped, sleep(3000, undefined, { ref: false })]);
      if (exit === undefined) child.kill('SIGKILL');
      await Promise.race([stopped, sleep(1000, undefined, { ref: false })]);
    }
    try { ws?.close(); } catch { /* gone */ }
  }
  return { cdp, evaluate, waitFor, close, runtimeErrors };
}

async function findNamedFile(root, name, depth = 0) {
  if (depth > 5) return null;
  let entries;
  try { entries = await readdir(root, { withFileTypes: true }); } catch { return null; }
  for (const entry of entries) {
    const full = path.join(root, entry.name);
    if (entry.isFile() && entry.name === name) return full;
    if (entry.isDirectory()) {
      const found = await findNamedFile(full, name, depth + 1);
      if (found) return found;
    }
  }
  return null;
}
function keysDeep(value, out = []) {
  if (!value || typeof value !== 'object') return out;
  if (Array.isArray(value)) { for (const item of value) keysDeep(item, out); return out; }
  for (const [key, child] of Object.entries(value)) { out.push(key); keysDeep(child, out); }
  return out;
}
async function point(app, selector) {
  return app.evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
    const r = el.getBoundingClientRect();
    const x = Math.round(r.x + r.width / 2), y = Math.round(r.y + r.height / 2);
    return el.contains(document.elementFromPoint(x, y)) ? { x, y } : null;
  })()`);
}
async function click(app, selector, { double = false } = {}) {
  const at = await point(app, selector);
  assert.ok(at, `${selector} hit-testable`);
  for (const clickCount of (double ? [1, 2] : [1])) {
    await app.cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: at.x, y: at.y, button: 'left', clickCount });
    await app.cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: at.x, y: at.y, button: 'left', clickCount });
    if (double && clickCount === 1) await sleep(60);
  }
}

let first;
try {
  first = await launch();
  assert.equal(await first.evaluate(`Boolean(document.getElementById('sender-suggest')
    || document.getElementById('sender-history') || document.getElementById('sender-hclear'))`), false,
    'Sender suggest/history controls are absent');
  await first.evaluate(`(() => {
    document.getElementById('btn-new-tab').click();
    document.querySelector('input[name="proto"][value="local"]').click();
    document.getElementById('connect-form').requestSubmit();
  })()`);
  await first.waitFor('manual local center tab', () => first.evaluate(
    `document.querySelectorAll('#tabs .tab').length === 1
      && Boolean(document.querySelector('#terminal-area .pane .xterm'))`));
  await first.waitFor('saved Session row', () => first.evaluate(
    `Boolean(document.querySelector('#session-list .sess-load'))`));
  await first.waitFor('durable Session snapshot', () => first.evaluate(
    `window.harbor.readSessionStore().then((s) => Object.keys(s.profiles).length === 1)`));
  const storeFile = await findNamedFile(profile, 'sessions.v1.json');
  assert.ok(storeFile, 'sessions.v1.json exists under the isolated userData profile');
  const disk = JSON.parse(await readFile(storeFile, 'utf8'));
  assert.equal(disk.version, 1);
  assert.equal(Object.keys(disk.profiles).length, 1);
  assert.ok(Array.isArray(disk.recent));
  for (const key of keysDeep(disk)) {
    assert.doesNotMatch(key, /password|privateKey|privateKeyBytes|replies|grants|secret/i,
      `secret-like key ${key} must not be persisted`);
  }
  assert.deepEqual(first.runtimeErrors, []);
} finally {
  await first?.close();
}

await sleep(400);
let second;
try {
  second = await launch();
  assert.equal(await second.evaluate(`document.querySelectorAll('#tabs .tab').length`), 0,
    'restart starts with no center tabs open');
  await second.waitFor('saved Session row after restart', () => second.evaluate(
    `Boolean(document.querySelector('#session-list .sess-load'))`));
  await click(second, '#session-list .sess-load');
  await sleep(700);
  assert.equal(await second.evaluate(`document.querySelectorAll('#tabs .tab').length`), 0,
    'single click must not open the saved session');
  await click(second, '#session-list .sess-load', { double: true });
  await second.waitFor('saved Session opened by double-click', () => second.evaluate(
    `document.querySelectorAll('#tabs .tab').length === 1
      && Boolean(document.querySelector('#terminal-area .pane .xterm'))`));
  assert.equal(await second.evaluate(
    `window.harbor.readSessionStore().then((s) => Object.keys(s.profiles).length)`), 1,
    'reopening dedupes the same endpoint instead of adding duplicate profiles');
  assert.deepEqual(second.runtimeErrors, []);
  console.log(`Packaged ${process.platform}/${process.arch}: Session userData persistence, restart restore, and double-click open passed.`);
} catch (err) {
  console.error(`Isolated Session smoke profile: ${scratch}`);
  throw err;
} finally {
  await second?.close();
}
