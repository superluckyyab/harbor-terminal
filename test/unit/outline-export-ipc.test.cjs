'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const IPC = require('../../src/shared/ipc-channels.cjs');
const { registerOutlineExportIpc } = require('../../src/main/ipc/outline-export.ipc.cjs');

function harness({ focused = true, afterPickerOwn = true, target = { leaf: 'harbor-outline.txt' } } = {}) {
  const handlers = new Map();
  const calls = { picked: 0, saved: 0, data: null, options: null, own: true };
  const ipcMain = { handle: (channel, handler) => handlers.set(channel, handler) };
  const win = { isFocused: () => focused };
  registerOutlineExportIpc({
    ipcMain,
    isOwnFrame: () => calls.own,
    getMainWindow: () => win,
    pickSaveTarget: async (_win, options, ownsGrant) => {
      calls.picked += 1;
      calls.options = options;
      calls.own = afterPickerOwn;
      if (!ownsGrant()) throw new Error('Save grant expired');
      return target;
    },
    savePickedFile: async (_target, data, ownsGrant) => {
      calls.saved += 1;
      calls.data = data.toString('utf8');
      assert.equal(ownsGrant(), true);
    },
  });
  const event = { sender: { isFocused: () => focused } };
  return { calls, invoke: (commands) => handlers.get(IPC.OUTLINE_EXPORT)(event, commands) };
}

test('Outline export is owned, focused, picker-only path, UTF-8, and saved with bounded data', async () => {
  const h = harness();
  const result = await h.invoke(['echo one', 'echo two']);
  assert.deepEqual(result, { saved: true, name: 'harbor-outline.txt', count: 2 });
  assert.equal(h.calls.data, 'echo one\necho two\n');
  assert.equal(h.calls.options.defaultPath, 'harbor-outline.txt');
  assert.equal(h.calls.picked, 1);
  assert.equal(h.calls.saved, 1);
});

test('Outline export rejects unowned, unfocused, and invalid requests before the picker', async () => {
  const unowned = harness();
  unowned.calls.own = false;
  await assert.rejects(unowned.invoke(['cmd']), /Rejected sender/);
  assert.equal(unowned.calls.picked, 0);

  const unfocused = harness({ focused: false });
  await assert.rejects(unfocused.invoke(['cmd']), /not focused/);
  assert.equal(unfocused.calls.picked, 0);

  const invalid = harness();
  await assert.rejects(invalid.invoke(['cmd\r\nother']), /Invalid Outline command/);
  assert.equal(invalid.calls.picked, 0);
});

test('Outline export rechecks ownership after picker and handles empty and canceled requests', async () => {
  const locked = harness({ afterPickerOwn: false });
  await assert.rejects(locked.invoke(['cmd']), /Save grant expired/);
  assert.equal(locked.calls.saved, 0);

  const empty = harness();
  assert.deepEqual(await empty.invoke([]), { empty: true });
  assert.equal(empty.calls.picked, 0);

  const canceled = harness({ target: null });
  assert.deepEqual(await canceled.invoke(['cmd']), { canceled: true });
  assert.equal(canceled.calls.saved, 0);
});
