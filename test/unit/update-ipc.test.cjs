'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const IPC = require('../../src/shared/ipc-channels.cjs');
const { registerUpdateIpc } = require('../../src/main/ipc/update.ipc.cjs');

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function expectStart(promise, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} did not start`)), 500);
  });
  try { return await Promise.race([promise, timeout]); }
  finally { clearTimeout(timer); }
}

function codedError(code) {
  const err = new Error('secret internal detail');
  err.code = code;
  return err;
}

function harness(options = {}) {
  const handlers = new Map();
  const calls = {
    checks: 0, downloads: 0, dialogs: [], reveals: [], progress: [],
    own: true, focused: true, destroyed: false,
  };
  const sender = {
    isDestroyed: () => calls.destroyed,
    isFocused: () => calls.focused,
    send: (channel, payload) => calls.progress.push([channel, payload]),
  };
  const win = { isDestroyed: () => calls.destroyed, isFocused: () => calls.focused, webContents: sender };
  const app = { getVersion: () => '1.0.0', getPath: () => '/downloads' };
  const result = { status: 'available', version: '1.0.1', asset: { size: 1024 } };
  const api = registerUpdateIpc({
    ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
    app, getMainWindow: () => win,
    isOwnFrame: (event) => calls.own && event.sender === sender,
    platform: options.platform || 'win32', arch: 'x64',
    shell: { showItemInFolder: (file) => {
      if (options.revealThrows) throw new Error('secret reveal detail');
      calls.reveals.push(file);
    } },
    dialog: { showMessageBox: async (_win, spec) => {
      calls.dialogs.push(spec);
      return options.prompt ? options.prompt(spec) : { response: 0 };
    } },
    check: async (...args) => {
      calls.checks += 1;
      return options.check ? options.check(...args) : result;
    },
    download: async (...args) => {
      calls.downloads += 1;
      return options.download ? options.download(...args) : '/downloads/update.zip';
    },
  });
  const event = { sender };
  return {
    calls, api, event,
    invoke: (ev = event) => handlers.get(IPC.APP_CHECK_UPDATES)(ev),
    cancel: (ev = event) => handlers.get(IPC.APP_CANCEL_UPDATE)(ev),
  };
}

test('registration is inert and declining has safe default with no download', async () => {
  const h = harness();
  assert.equal(h.calls.checks, 0);
  assert.equal(h.calls.dialogs.length, 0);
  assert.deepEqual(await h.invoke(), { status: 'canceled' });
  const [prompt] = h.calls.dialogs;
  assert.deepEqual(prompt.buttons, ['Cancel', 'Download Update']);
  assert.equal(prompt.defaultId, 0);
  assert.equal(prompt.cancelId, 0);
  assert.equal(prompt.noLink, true);
  assert.match(prompt.detail, /Current: 1\.0\.0/);
  assert.match(prompt.detail, /Latest stable: 1\.0\.1/);
  assert.match(prompt.detail, /SHA-256/);
  assert.equal(h.calls.downloads, 0);
  assert.deepEqual(h.calls.reveals, []);
});

test('current, ahead and missing stable releases show a notice without a download', async () => {
  for (const status of ['current', 'ahead', 'none']) {
    const h = harness({ check: async () => ({ status, version: '1.0.0' }) });
    assert.deepEqual(await h.invoke(), { status });
    assert.equal(h.calls.downloads, 0);
    assert.deepEqual(h.calls.reveals, []);
  }
});

test('explicit approval downloads once and reveals the verified leaf while focused', async () => {
  const h = harness({ prompt: async () => ({ response: 1 }),
    download: async (_asset, opts) => {
      assert.equal(opts.directory, '/downloads');
      opts.onProgress(42);
      return '/downloads/verified.zip';
    } });
  assert.deepEqual(await h.invoke(), { status: 'downloaded', name: 'verified.zip' });
  assert.equal(h.calls.downloads, 1);
  assert.deepEqual(h.calls.reveals, ['/downloads/verified.zip']);
  assert.ok(h.calls.progress.some(([ch, p]) => ch === IPC.APP_UPDATE_PROGRESS && p.percent === 42));
});

test('approval remains valid when focus is lost and background success is not revealed', async () => {
  let h;
  h = harness({
    prompt: async () => {
      h.calls.focused = false;
      return { response: 1 };
    },
    download: async (_asset, opts) => {
      opts.onProgress(42);
      return '/downloads/verified.zip';
    },
  });
  assert.deepEqual(await h.invoke(), { status: 'downloaded', name: 'verified.zip' });
  assert.equal(h.calls.downloads, 1);
  assert.deepEqual(h.calls.reveals, []);
  assert.ok(h.calls.progress.some(([ch, p]) => ch === IPC.APP_UPDATE_PROGRESS && p.percent === 42));
});

test('a reveal failure does not turn a verified download into a failure', async () => {
  const h = harness({ prompt: async () => ({ response: 1 }), revealThrows: true });
  assert.deepEqual(await h.invoke(), { status: 'downloaded', name: 'update.zip' });
  assert.equal(h.calls.dialogs.length, 1);
  assert.deepEqual(h.calls.reveals, []);
});


test('focus loss before the consent prompt cancels without showing it', async () => {
  let h;
  h = harness({ check: async () => {
    h.calls.focused = false;
    return { status: 'available', version: '1.0.1', asset: { size: 1024 } };
  } });
  assert.equal((await h.invoke()).status, 'canceled');
  assert.equal(h.calls.dialogs.length, 0);
  assert.equal(h.calls.downloads, 0);
});

test('invalid ownership, focus, unsupported platforms and download failure never reveal', async () => {
  const h = harness();
  h.calls.own = false;
  assert.equal((await h.invoke()).status, 'unavailable');
  h.calls.own = true;
  h.calls.focused = false;
  assert.equal((await h.invoke()).status, 'unavailable');
  assert.equal(h.calls.checks, 0);
  const unsupported = harness({ platform: 'darwin' });
  assert.equal((await unsupported.invoke()).status, 'unsupported');
  assert.equal(unsupported.calls.downloads, 0);
  const failed = harness({ prompt: async () => ({ response: 1 }), download: async () => { throw codedError('network'); } });
  assert.equal((await failed.invoke()).status, 'unavailable');
  assert.deepEqual(failed.calls.reveals, []);
  assert.doesNotMatch(JSON.stringify(failed.calls.dialogs), /secret internal detail/);
});

test('disk, network, rate-limit and integrity failures use distinct safe notices', async () => {
  const cases = [
    ['disk', /free space and permissions in Downloads.*hard links/],
    ['network', /check your connection/i],
    ['rate', /limiting requests/i],
    ['integrity', /failed verification/i],
  ];
  for (const [code, pattern] of cases) {
    const h = harness({ prompt: async () => ({ response: 1 }), download: async () => { throw codedError(code); } });
    assert.equal((await h.invoke()).status, 'unavailable');
    const notice = h.calls.dialogs.at(-1);
    assert.equal(notice.message, 'Update unavailable.');
    assert.match(notice.detail, pattern);
    assert.doesNotMatch(notice.detail, /secret internal detail/);
  }
});

test('duplicate requests are single flight and cancel aborts the pending check', async () => {
  const checkStarted = deferred();
  const finish = deferred();
  const h = harness({ check: async (_version, opts) => {
    checkStarted.resolve(opts.signal);
    return finish.promise;
  } });
  const first = h.invoke();
  const signal = await expectStart(checkStarted.promise, 'update check');
  assert.equal((await h.invoke()).status, 'busy');
  assert.equal(h.cancel({ sender: {} }), false);
  h.calls.focused = false;
  assert.equal(h.cancel(), false);
  h.calls.focused = true;
  assert.equal(h.cancel(), true);
  assert.equal(signal.aborted, true);
  finish.resolve({ status: 'available', version: '1.0.1', asset: { size: 1 } });
  assert.equal((await first).status, 'canceled');
  assert.equal(h.calls.dialogs.length, 0);
  assert.equal(h.calls.downloads, 0);
});

test('lock during consent prevents a late approval from downloading', async () => {
  const promptStarted = deferred();
  const answer = deferred();
  const h = harness({ prompt: async () => {
    promptStarted.resolve();
    return answer.promise;
  } });
  const op = h.invoke();
  await expectStart(promptStarted.promise, 'update consent');
  h.calls.own = false;
  h.api.cancel();
  answer.resolve({ response: 1 });
  assert.equal((await op).status, 'canceled');
  assert.equal(h.calls.downloads, 0);
});

test('lock or renderer loss cancels a pending download without reveal', async () => {
  for (const reason of ['lock', 'renderer']) {
    const started = deferred();
    const finish = deferred();
    const h = harness({
      prompt: async () => ({ response: 1 }),
      download: async () => {
        started.resolve();
        return finish.promise;
      },
    });
    const op = h.invoke();
    await expectStart(started.promise, `${reason} download`);
    if (reason === 'lock') h.calls.own = false;
    else h.calls.destroyed = true;
    h.api.cancel();
    finish.resolve('/downloads/verified.zip');
    assert.equal((await op).status, 'canceled');
    assert.deepEqual(h.calls.reveals, []);
  }
});
