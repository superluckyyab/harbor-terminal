import test from 'node:test';
import assert from 'node:assert/strict';
import {
  QUICKBAR_STORAGE_KEY, QUICKBAR_VERSION, MAX_GROUPS, MAX_COMMANDS,
  MAX_TEXT, MAX_STORE_CHARS,
  loadQuickBar, saveQuickBar, sanitizeQuickBar, validateQuickBar,
  makeGroup, makeCommand, commandCount, commandsForSystem, emptyQuickBar,
} from '../../src/renderer/quickbar.mjs';
import { createQuickBar, initializeQuickBarStore } from '../../src/renderer/quickbar-ui.mjs';

function memStorage(seed) {
  const m = new Map(seed ? [[QUICKBAR_STORAGE_KEY, seed]] : []);
  return {
    getItem: (k) => m.has(k) ? m.get(k) : null,
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
    _map: m,
  };
}

function fakeQuickBarDom() {
  const elements = new Map();
  function element(tagName) {
    return {
      tagName, children: [], hidden: false, disabled: false, value: '', checked: false,
      open: false, textContent: '', addEventListener() {},
      appendChild(child) { this.children.push(child); return child; },
      set innerHTML(value) { if (value === '') this.children = []; },
      get childElementCount() { return this.children.length; },
      get options() { return this.children.filter((child) => child.tagName === 'option'); },
      setAttribute() {}, removeAttribute() {},
      showModal() { this.open = true; }, close() { this.open = false; }, contains() { return false; },
    };
  }
  function tagFor(id) {
    if (id === 'qbm-text') return 'textarea';
    if (['qb-group', 'qbm-group', 'qbm-icon', 'qbm-type', 'qbm-scope'].includes(id)) return 'select';
    if (['qbm-label', 'qbm-multi', 'qbm-gtitle', 'qbm-alpha'].includes(id)) return 'input';
    if (['qbm-list'].includes(id)) return 'ul';
    if (['qbm-error', 'quickbar', 'qb-buttons', 'qb-target'].includes(id)) return 'div';
    if (id === 'qb-options') return 'details';
    if (id === 'qb-manager') return 'dialog';
    return 'button';
  }
  const $ = (id) => {
    if (!elements.has(id)) {
      const node = element(tagFor(id));
      if (id === 'quickbar') node.hidden = true;
      if (id === 'qb-manager') {
        node.querySelectorAll = () => [...elements.entries()]
          .filter(([key, child]) => key.startsWith('qbm-')
            && ['button', 'input', 'select', 'textarea'].includes(child.tagName))
          .map(([, child]) => child);
      }
      elements.set(id, node);
    }
    return elements.get(id);
  };
  const locked = new Set();
  const body = { classList: {
    add: (name) => locked.add(name),
    remove: (name) => locked.delete(name),
    contains: (name) => locked.has(name),
  } };
  return {
    $,
    elements,
    document: {
      body,
      addEventListener() {},
      createElement: element,
    },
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

test('Quick Bar disk state takes precedence over legacy storage, including empty state', async () => {
  const legacy = memStorage(JSON.stringify({
    version: 1,
    groups: [makeGroup('Legacy')],
    prefs: { multi: false, groupTitle: true, alpha: false },
  }));
  let writes = 0;
  const loaded = await initializeQuickBarStore({
    read: async () => emptyQuickBar(),
    write: async () => { writes++; },
    storage: legacy,
  });
  assert.deepEqual(loaded, emptyQuickBar());
  assert.equal(writes, 0);
  assert.equal(legacy.getItem(QUICKBAR_STORAGE_KEY) !== null, true);
});

test('Quick Bar migrates valid legacy data once and removes it only after disk write', async () => {
  const group = makeGroup('Legacy');
  group.commands.push(makeCommand({ label: 'list', text: 'ls' }));
  const legacy = memStorage(JSON.stringify({
    version: QUICKBAR_VERSION,
    groups: [group],
    prefs: { multi: true, groupTitle: false, alpha: true },
  }));
  let written;
  const loaded = await initializeQuickBarStore({
    read: async () => null,
    write: async (state) => { written = state; return state; },
    storage: legacy,
  });
  assert.deepEqual(loaded, written);
  assert.equal(loaded.groups[0].name, 'Legacy');
  assert.deepEqual(loaded.prefs, { multi: true, groupTitle: false, alpha: true });
  assert.equal(legacy.getItem(QUICKBAR_STORAGE_KEY), null);

  const empty = await initializeQuickBarStore({
    read: async () => null,
    write: async () => assert.fail('must not write without legacy data'),
    storage: memStorage(),
  });
  assert.deepEqual(empty, emptyQuickBar());
});

test('failed Quick Bar migration preserves the legacy value for retry', async () => {
  const legacyValue = JSON.stringify({
    version: 1,
    groups: [makeGroup('Keep')],
    prefs: { multi: false, groupTitle: true, alpha: false },
  });
  const legacy = memStorage(legacyValue);
  await assert.rejects(() => initializeQuickBarStore({
    read: async () => null,
    write: async () => { throw new Error('disk unavailable'); },
    storage: legacy,
  }), /disk unavailable/);
  assert.equal(legacy.getItem(QUICKBAR_STORAGE_KEY), legacyValue);
});

test('Quick Bar resumes after lock loading and supports failed save retry and reopen', async () => {
  const previousDocument = globalThis.document;
  const previousStorage = globalThis.localStorage;
  const dom = fakeQuickBarDom();
  const { body } = dom.document;
  body.classList.add('lock-loading');
  globalThis.document = dom.document;
  globalThis.localStorage = memStorage();

  let reads = 0;
  let writes = 0;
  let saved = emptyQuickBar();
  const statuses = [];
  const api = {
    async readQuickBar() {
      assert.equal(body.classList.contains('lock-loading'), false);
      reads++;
      return JSON.parse(JSON.stringify(saved));
    },
    async writeQuickBar(state) {
      writes++;
      if (writes === 1) throw new Error('disk unavailable');
      saved = JSON.parse(JSON.stringify(state));
      return saved;
    },
  };
  let quickBar;
  try {
    quickBar = createQuickBar({
      $: dom.$,
      quickBarApi: api,
      isLocked: () => body.classList.contains('lock-loading')
        || body.classList.contains('screen-is-locked'),
      setStatus: (...args) => statuses.push(args),
      promptDialog: async () => null,
      target: () => null,
      effectiveSystem: () => 'generic',
      write: async () => true,
    });
    assert.equal(reads, 0);
    const firstResume = quickBar.resume();
    assert.equal(reads, 0);
    body.classList.remove('lock-loading');
    assert.equal(await firstResume, true);
    assert.equal(reads, 1);

    quickBar.openManager();
    const ok = dom.$('qbm-ok');
    const cancel = dom.$('qbm-cancel');
    assert.equal(ok.disabled, false);
    await quickBar.closeManager(true);
    assert.match(dom.$('qbm-error').textContent, /disk unavailable/);
    assert.equal(ok.disabled, false);
    assert.equal(cancel.disabled, false);

    await quickBar.closeManager(true);
    assert.equal(writes, 2);
    assert.equal(dom.$('qb-manager').open, false);
    assert.equal(ok.disabled, false);
    quickBar.openManager();
    assert.equal(dom.$('qb-manager').open, true);
    assert.equal(ok.disabled, false);
    await quickBar.closeManager(false);
    assert.equal(statuses.some(([message]) => /could not be saved/i.test(message)), true);
  } finally {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
    if (previousStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = previousStorage;
  }
});
