'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const IPC = require('../../src/shared/ipc-channels.cjs');

const handlers = new Map();
const fakeIpcMain = { handle: (name, fn) => handlers.set(name, fn) };
const originalLoad = Module._load;
Module._load = function load(request, parent, isMain) {
  if (request === 'electron') return { ipcMain: fakeIpcMain };
  return originalLoad.call(this, request, parent, isMain);
};
const { registerSessionIpc } = require('../../src/main/ipc/session.ipc.cjs');
Module._load = originalLoad;

const id = 'sessionhex001';
const event = { sender: { id: 77 } };

function harness(entry) {
  const sessions = new Map([[id, { webContentsId: 77, ...entry }]]);
  registerSessionIpc({
    isOwnFrame: () => true,
    sessions,
    validateSessionId(value) { assert.equal(value, id); },
    entryTextWrite: () => true,
    cancelModem: () => {},
    destroySession: () => {},
    maxWriteBytes: 24 * 1024,
  });
  return handlers.get(IPC.SESSION_WRITE_HEX);
}

test('session:write-hex writes exact validated bytes to a raw-capable session', async () => {
  const writes = [];
  const writeHex = harness({
    kind: 'ssh', builtinSsh: true, sshStarting: false, sshRecovering: false, modem: null,
    pty: { writeRaw: (buf) => { writes.push(buf); return true; } },
  });
  assert.equal(await writeHex(event, id, '00ff4D'), true);
  assert.equal(writes.length, 1);
  assert.deepEqual([...writes[0]], [0x00, 0xff, 0x4d]);
});

test('session:write-hex rejects malformed input before touching the transport', async () => {
  let touched = false;
  const writeHex = harness({
    kind: 'serial', builtinSsh: false, sshStarting: false, sshRecovering: false, modem: null,
    pty: { writeRaw: () => { touched = true; return true; } },
  });
  for (const bad of ['0', 'zz', '00 ff', '', null]) {
    await assert.rejects(async () => writeHex(event, id, bad), /Invalid hex/);
  }
  assert.equal(touched, false);
});

test('session:write-hex refuses unsupported or not-ready sessions without text fallback', async () => {
  for (const entry of [
    { kind: 'ssh', builtinSsh: false }, // OpenSSH stdin is text-only here
    { kind: 'telnet', builtinSsh: false },
    { kind: 'ssh', builtinSsh: true, sshStarting: true },
    { kind: 'ssh', builtinSsh: true, sshRecovering: true },
    { kind: 'tcp', builtinSsh: false, modem: { automatic: false } },
  ]) {
    let touched = false;
    const writeHex = harness({
      sshStarting: false, sshRecovering: false, modem: null,
      ...entry,
      pty: { writeRaw: () => { touched = true; return true; }, write: () => { touched = true; } },
    });
    assert.equal(await writeHex(event, id, '00ff'), false);
    assert.equal(touched, false);
  }
});
