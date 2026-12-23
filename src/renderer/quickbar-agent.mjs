import {
  validateStoredQuickBar, validateQuickBar, makeGroup, makeCommand,
  cleanGroupName, cleanLabel, cleanText, cleanIcon, cleanScope,
  MAX_GROUPS, MAX_COMMANDS, MAX_STORE_CHARS,
} from './quickbar.mjs';

const ID_PATTERN = /^[0-9a-zA-Z_-]{1,64}$/;
const SESSION_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;
const COMMAND_FIELDS = ['label', 'icon', 'text', 'appendEnter', 'escapes', 'scope', 'template'];

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function exactKeys(value, allowed) {
  return isPlainObject(value) && Object.keys(value).every((key) => allowed.includes(key));
}

function cleanId(value, what) {
  if (typeof value !== 'string' || !ID_PATTERN.test(value)) {
    throw new Error(`${what} must be a stable id`);
  }
  return value;
}

function validateOperation(operation) {
  if (!isPlainObject(operation) || typeof operation.op !== 'string') {
    throw new Error('Quick Commands edit must be one operation object');
  }
  switch (operation.op) {
    case 'group-add':
      if (!exactKeys(operation, ['op', 'name'])) throw new Error('Invalid group-add operation');
      cleanGroupName(operation.name);
      break;
    case 'group-rename':
      if (!exactKeys(operation, ['op', 'groupId', 'name'])) throw new Error('Invalid group-rename operation');
      cleanId(operation.groupId, 'Group id');
      cleanGroupName(operation.name);
      break;
    case 'group-remove':
      if (!exactKeys(operation, ['op', 'groupId'])) throw new Error('Invalid group-remove operation');
      cleanId(operation.groupId, 'Group id');
      break;
    case 'command-add':
      if (!exactKeys(operation, ['op', 'groupId', 'command'])
          || !exactKeys(operation.command, COMMAND_FIELDS)) {
        throw new Error('Invalid command-add operation');
      }
      cleanId(operation.groupId, 'Group id');
      validateCommandFields(operation.command, true);
      break;
    case 'command-update':
      if (!exactKeys(operation, ['op', 'commandId', 'fields'])
          || !exactKeys(operation.fields, COMMAND_FIELDS)
          || Object.keys(operation.fields).length === 0) {
        throw new Error('Invalid command-update operation');
      }
      cleanId(operation.commandId, 'Command id');
      validateCommandFields(operation.fields, false);
      break;
    case 'command-remove':
      if (!exactKeys(operation, ['op', 'commandId'])) throw new Error('Invalid command-remove operation');
      cleanId(operation.commandId, 'Command id');
      break;
    default:
      throw new Error('Unsupported Quick Commands edit operation');
  }
  return operation;
}

function validateCommandFields(fields, adding) {
  if (Object.hasOwn(fields, 'label')) cleanLabel(fields.label);
  else if (adding) throw new Error('A new command needs a label');
  if (Object.hasOwn(fields, 'icon')) cleanIcon(fields.icon);
  if (Object.hasOwn(fields, 'text')) cleanText(fields.text);
  else if (adding) throw new Error('A new command needs text');
  for (const key of ['appendEnter', 'escapes', 'template']) {
    if (Object.hasOwn(fields, key) && typeof fields[key] !== 'boolean') {
      throw new Error(`${key} must be a boolean`);
    }
  }
  if (Object.hasOwn(fields, 'scope')) cleanScope(fields.scope);
}

export function validateQuickBarAgentRequest(request) {
  if (!isPlainObject(request) || !SESSION_PATTERN.test(request.sessionId || '')) {
    throw new Error('Invalid Quick Commands request');
  }
  if (request.op === 'quick-list') {
    if (!exactKeys(request, ['v', 'token', 'op', 'sessionId', 'groupId', 'commandId'])) {
      throw new Error('Invalid quick-list request');
    }
    const groupId = request.groupId === undefined ? undefined : cleanId(request.groupId, 'Group id');
    const commandId = request.commandId === undefined ? undefined : cleanId(request.commandId, 'Command id');
    if (groupId && commandId) throw new Error('Select a group or a command, not both');
    return { op: 'quick-list', sessionId: request.sessionId, groupId, commandId };
  }
  if (request.op === 'quick-edit') {
    if (!exactKeys(request, ['v', 'token', 'op', 'sessionId', 'operation'])) {
      throw new Error('Invalid quick-edit request');
    }
    return {
      op: 'quick-edit',
      sessionId: request.sessionId,
      operation: validateOperation(request.operation),
    };
  }
  throw new Error('Unsupported Quick Commands request');
}

function commandSummary(command) {
  const label = Array.from(command.label);
  return {
    id: command.id,
    label: label.slice(0, 32).join('') + (label.length > 32 ? '…' : ''),
    scope: command.scope,
    appendEnter: command.appendEnter,
    template: command.template,
  };
}

export function listQuickBarAgent(store, selector = {}) {
  const clean = validateStoredQuickBar(store);
  if (selector.commandId) {
    for (const group of clean.groups) {
      const command = group.commands.find((item) => item.id === selector.commandId);
      if (command) {
        const { currentValues, history, ...publicCommand } = command;
        return { ok: true, group: { id: group.id, name: group.name }, command: publicCommand };
      }
    }
    throw new Error('No Quick Command has that id');
  }
  const groups = selector.groupId
    ? clean.groups.filter((group) => group.id === selector.groupId)
    : clean.groups;
  if (selector.groupId && groups.length === 0) throw new Error('No Quick Command group has that id');
  const rows = groups.map((group) => ({
    id: group.id,
    name: group.name,
    commands: group.commands.map(commandSummary),
  }));
  const reply = { ok: true, groups: rows };
  if (new TextEncoder().encode(JSON.stringify(reply)).byteLength > 28 * 1024) {
    throw new Error('Quick Commands list is too large; select one command by id');
  }
  return reply;
}

export function applyQuickBarAgentEdit(store, operation) {
  const clean = validateStoredQuickBar(store);
  const edit = validateOperation(operation);
  const next = JSON.parse(JSON.stringify(clean));
  let result;
  if (edit.op === 'group-add') {
    if (next.groups.length >= MAX_GROUPS) throw new Error(`At most ${MAX_GROUPS} groups`);
    const group = makeGroup(edit.name);
    next.groups.push(group);
    result = { groupId: group.id };
  } else if (edit.op === 'group-rename') {
    const group = next.groups.find((item) => item.id === edit.groupId);
    if (!group) throw new Error('No Quick Command group has that id');
    group.name = cleanGroupName(edit.name);
  } else if (edit.op === 'group-remove') {
    const index = next.groups.findIndex((item) => item.id === edit.groupId);
    if (index < 0) throw new Error('No Quick Command group has that id');
    next.groups.splice(index, 1);
  } else if (edit.op === 'command-add') {
    const group = next.groups.find((item) => item.id === edit.groupId);
    if (!group) throw new Error('No Quick Command group has that id');
    const count = next.groups.reduce((total, item) => total + item.commands.length, 0);
    if (count >= MAX_COMMANDS) throw new Error(`At most ${MAX_COMMANDS} commands`);
    const command = makeCommand(edit.command);
    group.commands.push(command);
    result = { commandId: command.id };
  } else if (edit.op === 'command-update') {
    const group = next.groups.find((item) => item.commands.some((c) => c.id === edit.commandId));
    if (!group) throw new Error('No Quick Command has that id');
    const index = group.commands.findIndex((item) => item.id === edit.commandId);
    const previous = group.commands[index];
    const updated = makeCommand({ ...previous, ...edit.fields, id: edit.commandId });
    if (['text', 'template', 'escapes', 'appendEnter'].some((key) => updated[key] !== previous[key])) {
      delete updated.currentValues;
      delete updated.history;
    }
    group.commands[index] = updated;
  } else if (edit.op === 'command-remove') {
    const group = next.groups.find((item) => item.commands.some((c) => c.id === edit.commandId));
    if (!group) throw new Error('No Quick Command has that id');
    group.commands = group.commands.filter((item) => item.id !== edit.commandId);
  }
  const validated = validateQuickBar(next);
  if (JSON.stringify(validated).length > MAX_STORE_CHARS) {
    throw new Error('Quick Commands data exceeds the size limit');
  }
  return { state: validated, result: result || {} };
}
