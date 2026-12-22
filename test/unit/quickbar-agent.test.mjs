import test from 'node:test';
import assert from 'node:assert/strict';
import { makeCommand, makeGroup, emptyQuickBar } from '../../src/renderer/quickbar.mjs';
import {
  applyQuickBarAgentEdit, listQuickBarAgent, validateQuickBarAgentRequest,
} from '../../src/renderer/quickbar-agent.mjs';

const sessionId = 'session1234';

function storeWithCommand() {
  const group = makeGroup('Network');
  group.commands.push(makeCommand({
    label: 'Route',
    text: 'ip route add {{route=10.0.0.0/24}} dev {{dev=eth0}}',
    template: true,
    appendEnter: true,
    scope: 'linux',
  }));
  return { version: 1, groups: [group], prefs: { multi: false, groupTitle: true, alpha: false } };
}

test('dsh Quick Commands request validation accepts only bounded, typed selectors and edits', () => {
  assert.deepEqual(validateQuickBarAgentRequest({
    v: 1, token: 'private-token', op: 'quick-list', sessionId,
    groupId: 'group_1',
  }), { op: 'quick-list', sessionId, groupId: 'group_1', commandId: undefined });
  assert.throws(() => validateQuickBarAgentRequest({
    v: 1, token: 'private-token', op: 'quick-list', sessionId, extra: true,
  }), /invalid quick-list/i);
  assert.throws(() => validateQuickBarAgentRequest({
    op: 'quick-list', sessionId, groupId: 'group_1', commandId: 'command_1',
  }), /select a group or a command/i);
  assert.throws(() => validateQuickBarAgentRequest({
    op: 'quick-edit', sessionId,
    operation: { op: 'command-update', commandId: 'cmd_1', fields: { text: 4 } },
  }), /command text must be text/i);
  assert.throws(() => validateQuickBarAgentRequest({
    op: 'quick-edit', sessionId,
    operation: { op: 'group-remove', groupId: '../other' },
  }), /stable id/i);
});

test('dsh Quick Commands edits use stable ids, validate data, and list bounded detail', () => {
  let store = storeWithCommand();
  const group = store.groups[0];
  const command = group.commands[0];
  const list = listQuickBarAgent(store);
  assert.deepEqual(list.groups.map((row) => [row.id, row.name]), [[group.id, 'Network']]);
  assert.equal(list.groups[0].commands[0].text, undefined);
  const detail = listQuickBarAgent(store, { commandId: command.id });
  assert.equal(detail.command.id, command.id);
  assert.equal(detail.command.template, true);
  assert.equal(detail.command.text, command.text);

  const updated = applyQuickBarAgentEdit(store, {
    op: 'command-update', commandId: command.id,
    fields: { text: 'ip route add {{route}} dev {{dev=eth0}}', template: true },
  });
  store = updated.state;
  assert.equal(store.groups[0].commands[0].id, command.id);
  assert.equal(store.groups[0].commands[0].template, true);
  assert.equal(store.groups[0].commands[0].text, 'ip route add {{route}} dev {{dev=eth0}}');

  const added = applyQuickBarAgentEdit(store, { op: 'group-add', name: 'Debug' });
  const groupId = added.result.groupId;
  assert.ok(groupId);
  store = added.state;
  const commandAdd = applyQuickBarAgentEdit(store, {
    op: 'command-add', groupId,
    command: { label: 'Check', text: 'ip addr', appendEnter: true, template: false },
  });
  const addedCommandId = commandAdd.result.commandId;
  assert.ok(addedCommandId);
  store = commandAdd.state;
  const groupRemoved = applyQuickBarAgentEdit(store, { op: 'group-remove', groupId });
  assert.equal(groupRemoved.state.groups.some((row) => row.id === groupId), false);
  const commandRemoved = applyQuickBarAgentEdit(store, {
    op: 'command-remove', commandId: addedCommandId,
  });
  assert.equal(commandRemoved.state.groups.find((row) => row.id === groupId).commands.length, 0);
  assert.deepEqual(listQuickBarAgent(emptyQuickBar()), { ok: true, groups: [] });
  assert.throws(() => applyQuickBarAgentEdit(store, {
    op: 'command-update', commandId: command.id, fields: { template: 'yes' },
  }), /must be a boolean/);
  assert.throws(() => applyQuickBarAgentEdit(store, {
    op: 'command-update', commandId: command.id, fields: { text: '{{broken' , template: true },
  }), /unclosed/i);
});
