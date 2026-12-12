import test from 'node:test';
import assert from 'node:assert/strict';
import {
  QUICKBAR_STORAGE_KEY, QUICKBAR_VERSION, MAX_GROUPS, MAX_COMMANDS,
  MAX_TEXT, MAX_STORE_CHARS,
  loadQuickBar, saveQuickBar, sanitizeQuickBar, validateQuickBar,
  makeGroup, makeCommand, commandCount, commandsForSystem, emptyQuickBar,
} from '../../src/renderer/quickbar.mjs';

function memStorage(seed) {
  const m = new Map(seed ? [[QUICKBAR_STORAGE_KEY, seed]] : []);
  return {
    getItem: (k) => m.has(k) ? m.get(k) : null,
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
    _map: m,
  };
}

test('draft save + reload round trip', () => {
  const st = memStorage();
  const g = makeGroup('Shell');
  g.commands.push(makeCommand({ label: 'ps', text: 'ps\\n', appendEnter: false, escapes: true, scope: 'linux', icon: '▶' }));
  const draft = { version: QUICKBAR_VERSION, groups: [g], prefs: { multi: true, groupTitle: true, alpha: false } };
  assert.equal(saveQuickBar(draft, st), true);
  const loaded = loadQuickBar(st);
  assert.equal(loaded.groups.length, 1);
  assert.equal(loaded.groups[0].name, 'Shell');
  const c = loaded.groups[0].commands[0];
  assert.equal(c.label, 'ps');
  assert.equal(c.text, 'ps\\n');
  assert.equal(c.escapes, true);
  assert.equal(c.scope, 'linux');
  assert.equal(loaded.prefs.multi, true);
});

test('oversized save preserves existing stored data', () => {
  const good = { version: QUICKBAR_VERSION, groups: [makeGroup('Keep')] };
  const st = memStorage(JSON.stringify(good));
  const huge = makeGroup('Big');
  huge.commands.push(makeCommand({ label: 'x', text: 'y'.repeat(MAX_TEXT) }));
  // force aggregate over the cap
  const groups = [huge];
  let i = 0;
  while (JSON.stringify({ version: 1, groups }).length <= MAX_STORE_CHARS) {
    i += 1; groups.push(makeGroup(`g${i}`));
    groups[groups.length - 1].commands.push(makeCommand({ label: 'x', text: 'y'.repeat(MAX_TEXT) }));
  }
  assert.ok(groups.length > MAX_GROUPS);
  const draft = { version: 1, groups };
  assert.equal(saveQuickBar(draft, st), false);
  // old value intact and still parses back to the original group
  const loaded = loadQuickBar(st);
  assert.equal(loaded.groups.length, 1);
  assert.equal(loaded.groups[0].name, 'Keep');
});

test('caps: groups, commands, field lengths, unknown keys dropped', () => {
  const draft = { version: 1, groups: [] };
  for (let i = 0; i < MAX_GROUPS + 1; i++) draft.groups.push(makeGroup(`g${i}`));
  assert.throws(() => validateQuickBar(draft), /at most 12/i);
  const g = makeGroup('g');
  for (let i = 0; i < MAX_COMMANDS + 1; i++) g.commands.push(makeCommand({ label: `c${i}`, text: 'x' }));
  assert.throws(() => validateQuickBar({ version: 1, groups: [g] }), /at most 80/i);
  assert.throws(() => makeGroup(''), /1–64/);
  assert.throws(() => makeCommand({ label: 'x', text: 'a'.repeat(MAX_TEXT + 1) }), /at most/);
  assert.throws(() => makeCommand({ label: 'x', text: 'a\0b' }), /NUL/);
  const clean = sanitizeQuickBar({
    version: 1, evil: true,
    groups: [{ name: 'g', junk: 1, commands: [{ label: 'l', text: 't', icon: '💣', scope: 'bogus', extra: 1 }] }],
  });
  assert.equal(clean.groups[0].commands[0].icon, '');
  assert.equal(clean.groups[0].commands[0].scope, 'any');
  assert.equal('junk' in clean.groups[0], false);
});

test('system scope filter', () => {
  const g = makeGroup('g');
  g.commands.push(makeCommand({ label: 'all', text: 'a', scope: 'any' }));
  g.commands.push(makeCommand({ label: 'lx', text: 'b', scope: 'linux' }));
  g.commands.push(makeCommand({ label: 'mc', text: 'c', scope: 'macos' }));
  const store = { version: 1, groups: [g] };
  assert.deepEqual(commandsForSystem(store, 'linux').map((x) => x.command.label), ['all', 'lx']);
  assert.deepEqual(commandsForSystem(store, 'generic').map((x) => x.command.label), ['all']);
});

test('malformed raw storage loads empty; strict booleans', () => {
  assert.deepEqual(loadQuickBar(memStorage('{"version":9}')), emptyQuickBar());
  assert.deepEqual(loadQuickBar(memStorage('not json')), emptyQuickBar());
  const s = sanitizeQuickBar({ version: 1, groups: [{ name: 'g', commands: [{ label: 'l', text: 't', appendEnter: 'yes', escapes: '1' }] }] });
  assert.equal(s.groups[0].commands[0].appendEnter, false);
  assert.equal(s.groups[0].commands[0].escapes, false);
});
