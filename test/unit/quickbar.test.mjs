import test from 'node:test';
import assert from 'node:assert/strict';
import {
  QUICKBAR_STORAGE_KEY, QUICKBAR_VERSION, MAX_GROUPS, MAX_COMMANDS,
  MAX_TEXT, MAX_STORE_CHARS, MAX_TEMPLATE_FIELDS, MAX_TEMPLATE_VALUE,
  loadQuickBar, saveQuickBar, sanitizeQuickBar, validateQuickBar,
  makeGroup, makeCommand, commandCount, commandsForSystem, emptyQuickBar,
  parseQuickBarTemplate, resolveQuickBarTemplate, validateStoredQuickBar,
  applyQuickBarCommandEdit, resolveQuickBarCommandText, isActiveCommandHistoryEntry,
  formatCommandHistoryLabel, detectQuickBarTemplate,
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
    const listeners = new Map();
    const classes = new Set();
    const attributes = new Map();
    return {
      tagName, children: [], hidden: false, disabled: false, value: '', checked: false,
      open: false, textContent: '', selectionStart: 0, selectionEnd: 0, listeners, dataset: {},
      addEventListener(type, callback) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(callback);
      },
      removeEventListener(type, callback) { listeners.get(type)?.delete(callback); },
      emit(type, event = {}) {
        for (const callback of listeners.get(type) || []) callback({ target: this, preventDefault() {}, stopPropagation() {}, ...event });
      },
      click() { this.emit('click'); },
      focus() {},
      getBoundingClientRect() { return { left: 31, top: 44, width: 120, height: 28 }; },
      setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; },
      classList: {
        add: (value) => classes.add(value),
        remove: (value) => classes.delete(value),
        contains: (value) => classes.has(value),
      },
      appendChild(child) { this.children.push(child); return child; },
      set innerHTML(value) { if (value === '') this.children = []; },
      get childElementCount() { return this.children.length; },
      get options() { return this.children.filter((child) => child.tagName === 'option'); },
      setAttribute(name, value) { attributes.set(name, value); },
      getAttribute(name) { return attributes.get(name); },
      removeAttribute(name) { attributes.delete(name); },
      showModal() { this.open = true; },
      close() { this.open = false; this.emit('close'); },
      contains() { return false; },
    };
  }
  function tagFor(id) {
    if (['qbm-text', 'qbf-preview'].includes(id)) return 'textarea';
    if (['qb-group', 'qbm-group', 'qbm-icon', 'qbm-type', 'qbm-scope'].includes(id)) return 'select';
    if (['qbm-label', 'qbm-multi', 'qbm-gtitle', 'qbm-alpha', 'qbm-template', 'qb-agent-access'].includes(id)) return 'input';
    if (['qbm-list'].includes(id)) return 'ul';
    if (['qbm-error', 'quickbar', 'qb-buttons', 'qb-target', 'qb-groups', 'qbf-fields'].includes(id)) return 'div';
    if (id === 'qb-options') return 'details';
    if (['qb-manager', 'qb-fields-dialog'].includes(id)) return 'dialog';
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
      if (id === 'qb-fields-dialog') {
        node.querySelectorAll = () => [];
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

test('editable template fields support defaults, required names, repetition, and literal values', () => {
  const text = 'ip route add {{route=10.0.0.0/24}} dev {{dev=eth0}} via {{route}} {{peer}}';
  assert.deepEqual(parseQuickBarTemplate(text).map(({ name, defaultValue, required }) =>
    [name, defaultValue, required]), [
    ['route', '10.0.0.0/24', false],
    ['dev', 'eth0', false],
    ['peer', '', true],
  ]);
  assert.equal(resolveQuickBarTemplate(text, { route: '10.2.0.0/24', dev: 'enp1s0', peer: 'gw' }),
    'ip route add 10.2.0.0/24 dev enp1s0 via 10.2.0.0/24 gw');
  assert.throws(() => resolveQuickBarTemplate(text, { peer: '   ' }), /required/);
  assert.equal(resolveQuickBarTemplate('echo {{value}}', { value: '\\n' }, true), 'echo \\n');
  assert.equal(resolveQuickBarTemplate('echo\\n{{value=\\n}}', { value: '\\n' }, true),
    'echo\n\\n');
});

test('template opt-in preserves literal commands and enforces field and resolved-text limits', () => {
  const literal = makeCommand({ label: 'literal', text: 'echo {{route=default}}' });
  assert.equal(literal.template, false);
  assert.equal(validateQuickBar({ version: 1, groups: [{ name: 'g', commands: [literal] }] })
    .groups[0].commands[0].text, 'echo {{route=default}}');
  assert.throws(() => parseQuickBarTemplate(Array.from({ length: MAX_TEMPLATE_FIELDS + 1 },
    (_, i) => `{{f${i}}}`).join(' ')), /at most 32/i);
  assert.throws(() => parseQuickBarTemplate(`{{value=${'x'.repeat(MAX_TEMPLATE_VALUE + 1)}}}`), /at most/);
  assert.throws(() => parseQuickBarTemplate('{{value=first\nsecond}}'), /one line/);
  assert.throws(() => parseQuickBarTemplate('{{value=first\rsecond}}'), /one line/);
  assert.throws(() => resolveQuickBarTemplate(Array(5).fill('{{value}}').join(''),
    { value: 'x'.repeat(MAX_TEMPLATE_VALUE) }), /at most 4096/);
  assert.throws(() => parseQuickBarTemplate('{{bad name}}'), /invalid field name/i);
  assert.throws(() => parseQuickBarTemplate('{{open'), /unclosed/i);
});

test('Quick Bar menu switches between empty groups and All groups mode', async () => {
  const previousDocument = globalThis.document;
  const previousStorage = globalThis.localStorage;
  const dom = fakeQuickBarDom();
  globalThis.document = dom.document;
  globalThis.localStorage = memStorage();
  const empty = makeGroup('Empty');
  const populated = makeGroup('Populated');
  populated.commands.push(makeCommand({ label: 'list', text: 'ls' }));
  const saved = {
    version: 1,
    groups: [empty, populated],
    prefs: { multi: true, groupTitle: true, alpha: false },
  };
  try {
    const quickBar = createQuickBar({
      $: dom.$,
      quickBarApi: {
        async readQuickBar() { return saved; },
        async writeQuickBar(value) { return value; },
      },
      setStatus() {},
      promptDialog: async () => null,
      target: () => null,
      effectiveSystem: () => 'generic',
      write: async () => true,
    });
    await quickBar.reload();
    quickBar.setVisible(true, { announce: false });
    const groups = dom.$('qb-groups');
    assert.deepEqual(groups.children.map((button) => button.textContent), [
      '✓ All groups', 'Empty', 'Populated',
    ]);
    groups.children[1].click();
    assert.equal(groups.children[1].textContent, '✓ Empty');
    assert.equal(dom.$('qb-buttons').childElementCount, 0);
    groups.children[0].click();
    assert.equal(groups.children[0].textContent, '✓ All groups');
    assert.equal(dom.$('qb-buttons').children.some((child) => child.textContent === 'list'), true);
  } finally {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
    if (previousStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = previousStorage;
  }
});

test('command edits keep the five newest distinct versions and survive validation', () => {
  let cmd = makeCommand({ label: 'Route', text: 'route add dev {{dev=eth0}} gw {{gw}}', template: true });
  assert.throws(() => resolveQuickBarCommandText(cmd), /"gw" is required/);
  cmd = applyQuickBarCommandEdit({ ...cmd, currentValues: { gw: '10.0.0.1' } }, { values: { dev: 'eth1', gw: '10.0.0.1' } });
  assert.equal(resolveQuickBarCommandText(cmd), 'route add dev eth1 gw 10.0.0.1');
  assert.deepEqual(cmd.history.map((h) => h.values.dev), ['eth1', 'eth0']);
  for (let i = 2; i < 8; i++) cmd = applyQuickBarCommandEdit(cmd, { values: { dev: `eth${i}`, gw: '10.0.0.1' } });
  assert.deepEqual(cmd.history.map((h) => h.values.dev), ['eth7', 'eth6', 'eth5', 'eth4', 'eth3']);
  cmd = applyQuickBarCommandEdit(cmd, cmd.history[2]);
  assert.deepEqual(cmd.history.map((h) => h.values.dev), ['eth5', 'eth7', 'eth6', 'eth4', 'eth3']);
  assert.equal(isActiveCommandHistoryEntry(cmd, cmd.history[0]), true);
  assert.equal(isActiveCommandHistoryEntry(cmd, cmd.history[1]), false);
  const store = { version: 1, groups: [{ ...makeGroup('g'), commands: [cmd] }], prefs: emptyQuickBar().prefs };
  assert.deepEqual(validateStoredQuickBar(JSON.parse(JSON.stringify(store))).groups[0].commands[0], cmd);

  const literal = applyQuickBarCommandEdit(makeCommand({ label: 'l', text: 'ping a' }), { text: 'ping b' });
  assert.equal(literal.text, 'ping b');
  assert.deepEqual(literal.history, [{ text: 'ping b' }, { text: 'ping a' }]);
  assert.throws(() => applyQuickBarCommandEdit(literal, { text: ' ' }), /needs text/);
});

test('history labels contain only fields that vary among retained versions', () => {
  let cmd = makeCommand({
    label: 'Route',
    text: 'a very long unchanged route prefix {{dev=eth0}} {{gateway=10.0.0.1}}',
    template: true,
  });
  cmd = applyQuickBarCommandEdit(cmd, { values: { dev: 'eth1', gateway: '10.0.0.1' } });
  assert.deepEqual(cmd.history.map((entry) => formatCommandHistoryLabel(cmd, entry)), [
    'dev=eth1', 'dev=eth0',
  ]);
  const single = makeCommand({
    label: 'Route', text: '{{dev=eth0}} {{gateway=10.0.0.1}}', template: true,
  });
  single.history = [{ values: { dev: 'eth0', gateway: '10.0.0.1' } }];
  assert.equal(formatCommandHistoryLabel(single, single.history[0]), 'dev=eth0, gateway=10.0.0.1');
  assert.equal(formatCommandHistoryLabel({ template: false }, { text: 'awk { print $1 }}' }), 'awk { print $1 }}');
});

test('template detection opts into valid fields but keeps a literal unmatched close', () => {
  assert.equal(detectQuickBarTemplate('echo {{name=default}}'), true);
  assert.equal(detectQuickBarTemplate('awk \'{ print $1 }}\''), false);
  assert.equal(detectQuickBarTemplate('echo {{broken'), true);
});

test('click sends saved values; right-click edits, lists history above a divider, and never sends', async () => {
  const previousDocument = globalThis.document;
  const previousStorage = globalThis.localStorage;
  const dom = fakeQuickBarDom();
  globalThis.document = dom.document;
  globalThis.localStorage = memStorage();
  const group = makeGroup('Network');
  group.commands.push(makeCommand({
    label: 'Route', text: 'route add dev {{dev=eth0}}', template: true, appendEnter: true,
  }));
  let disk = { version: 1, groups: [group], prefs: { multi: false, groupTitle: true, alpha: false } };
  const live = {
    id: 'target1234', nameSpan: { textContent: 'SSH' }, sessionReady: true,
    kind: 'ssh', disposed: false, exited: false, localMode: false, readOnly: false,
  };
  let current = live;
  const writes = [];
  let menu;
  let menuPlacement;
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  const button = () => dom.$('qb-buttons').children[0];
  const labels = () => menu.map((item) => item.label ?? item);
  try {
    const quickBar = createQuickBar({
      $: dom.$,
      quickBarApi: {
        async readQuickBar() { return disk; },
        async writeQuickBar(value) { disk = value; return value; },
      },
      setStatus() {},
      promptDialog: async () => assert.fail('Quick Bar Enter sends do not open a review'),
      showMenu: (x, y, items, options) => {
        menu = items;
        menuPlacement = { x, y, options };
      },
      target: () => current,
      effectiveSystem: () => 'generic',
      write: async (_id, text) => { writes.push(text); return true; },
    });
    await quickBar.reload();
    quickBar.setVisible(true, { announce: false });
    button().click();
    await tick();
    assert.deepEqual(writes, ['route add dev eth0\r']);
    assert.equal(dom.elements.has('qb-group'), false, 'group switching is in the options menu');

    // Editing works even while no terminal can receive the command.
    current = null;
    quickBar.renderBar();
    assert.equal(button().getAttribute('aria-disabled'), 'true');
    button().click();
    await tick();
    assert.equal(writes.length, 1, 'an invalid target cannot send');
    button().emit('contextmenu');
    assert.deepEqual(labels(), ['Edit Command…']);
    assert.deepEqual(menuPlacement, { x: 31, y: 44, options: { above: true } });
    menu[0].action();
    const input = dom.$('qbf-fields').children[0].children[1];
    assert.equal(input.value, 'eth0');
    input.value = 'eth1';
    input.emit('input');
    assert.equal(dom.$('qbf-preview').value, JSON.stringify('route add dev eth1\r'));
    dom.$('qbf-send').click();
    await tick();
    assert.equal(dom.$('qb-fields-dialog').open, false);
    assert.equal(disk.groups[0].commands[0].text, 'route add dev {{dev=eth0}}');
    assert.equal(writes.length, 1);

    current = live;
    quickBar.renderBar();
    button().click();
    await tick();
    assert.equal(writes.at(-1), 'route add dev eth1\r');
    button().emit('contextmenu');
    assert.deepEqual(labels(), ['✓ dev=eth1', 'dev=eth0', 'sep', 'Edit Command…']);
    menu[1].action();
    await tick();
    assert.equal(writes.length, 2, 'picking a version does not send');
    button().click();
    await tick();
    assert.equal(writes.at(-1), 'route add dev eth0\r');
  } finally {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
    if (previousStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = previousStorage;
  }
});

test('template editor previews fields and preserves literal user values', async () => {
  const previousDocument = globalThis.document;
  const previousStorage = globalThis.localStorage;
  const dom = fakeQuickBarDom();
  globalThis.document = dom.document;
  globalThis.localStorage = memStorage();
  const group = makeGroup('Network');
  group.commands.push(makeCommand({
    label: 'Route', text: 'echo {{value=default}}', escapes: true, template: true,
  }));
  const saved = {
    version: 1, groups: [group],
    prefs: { multi: false, groupTitle: true, alpha: false },
  };
  const target = {
    id: 'target1234', nameSpan: { textContent: 'SSH' }, sessionReady: true,
    kind: 'ssh', disposed: false, exited: false, localMode: false, readOnly: false,
  };
  const writes = [];
  try {
    const quickBar = createQuickBar({
      $: dom.$,
      quickBarApi: {
        async readQuickBar() { return saved; },
        async writeQuickBar(value) { return value; },
      },
      setStatus() {},
      promptDialog: async () => { assert.fail('no review without Enter'); },
      showMenu: (_x, _y, items) => items.at(-1).action(),
      target: () => target,
      effectiveSystem: () => 'generic',
      write: async (id, text) => { writes.push([id, text]); return true; },
    });
    await quickBar.reload();
    quickBar.setVisible(true, { announce: false });
    dom.$('qb-buttons').children[0].emit('contextmenu');
    assert.equal(dom.$('qb-fields-dialog').open, true);
    const input = dom.$('qbf-fields').children[0].children[1];
    input.value = '\\n';
    input.emit('input');
    assert.equal(dom.$('qbf-preview').value, JSON.stringify('echo \\n'));
    dom.$('qbf-send').click();
    await new Promise((resolve) => setImmediate(resolve));
    dom.$('qb-buttons').children[0].click();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(writes, [['target1234', 'echo \\n']]);
    assert.equal(dom.$('qb-fields-dialog').open, false);
  } finally {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
    if (previousStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = previousStorage;
  }
});

test('dsh Quick Commands request grant, write, busy gates, and refreshes menu', async () => {
  const previousDocument = globalThis.document;
  const previousStorage = globalThis.localStorage;
  const dom = fakeQuickBarDom();
  globalThis.document = dom.document;
  globalThis.localStorage = memStorage();
  const group = makeGroup('Network');
  group.commands.push(makeCommand({ label: 'list', text: 'ip addr' }));
  const saved = {
    version: 1, groups: [group],
    prefs: { multi: true, groupTitle: true, alpha: false },
  };
  const replies = [];
  const waiters = new Map();
  const waitForReply = (id) => new Promise((resolve) => waiters.set(id, resolve));
  let requestHandler;
  let resolveWrite;
  let markWriteStarted;
  const writeStarted = new Promise((resolve) => { markWriteStarted = resolve; });
  const agentWrites = [];
  const statuses = [];
  try {
    const quickBar = createQuickBar({
      $: dom.$,
      quickBarApi: {
        async readQuickBar() { return saved; },
        async writeQuickBar(value) { return value; },
        async agentQuickBarAccess(enabled) { return { ok: true, enabled }; },
        onAgentQuickBarRequest(callback) { requestHandler = callback; },
        async agentQuickBarReply(requestId, result) {
          replies.push({ requestId, result });
          waiters.get(requestId)?.(result);
        },
        agentQuickBarWrite(requestId, state) {
          agentWrites.push({ requestId, state });
          markWriteStarted();
          return new Promise((resolve) => { resolveWrite = resolve; });
        },
      },
      setStatus(message) { statuses.push(message); },
      promptDialog: async () => null,
      target: () => null,
      effectiveSystem: () => 'generic',
      write: async () => true,
    });
    await quickBar.reload();
    quickBar.setVisible(true, { announce: false });

    const listRequest = { op: 'quick-list', sessionId: 'session1234' };
    const denied = waitForReply('denied');
    requestHandler('denied', listRequest);
    assert.match((await denied).error, /disabled/i);
    assert.equal(agentWrites.length, 0);

    dom.$('qb-agent-access').checked = true;
    dom.$('qb-agent-access').emit('change');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(dom.$('qb-agent-access').checked, true);

    const updated = waitForReply('edit');
    requestHandler('edit', {
      op: 'quick-edit',
      sessionId: 'session1234',
      operation: { op: 'group-add', name: 'From dsh' },
    });
    await writeStarted;
    assert.equal(agentWrites.length, 1);
    assert.equal(agentWrites[0].requestId, 'edit');
    assert.equal(agentWrites[0].state.groups.some((row) => row.name === 'From dsh'), true);

    quickBar.openManager();
    assert.equal(dom.$('qb-manager').open, false);
    assert.match(statuses.at(-1), /dsh is updating/i);

    const busy = waitForReply('busy');
    requestHandler('busy', listRequest);
    assert.match((await busy).error, /busy/i);
    resolveWrite(agentWrites[0].state);
    assert.equal((await updated).ok, true);
    assert.equal(dom.$('qb-groups').children.some((button) => button.textContent.includes('From dsh')), true);
    assert.equal(replies.some(({ requestId, result }) => requestId === 'edit' && result.ok), true);
  } finally {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
    if (previousStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = previousStorage;
  }
});

test('Quick Bar sends Enter directly and refuses an invalid target', async () => {
  const previousDocument = globalThis.document;
  const previousStorage = globalThis.localStorage;
  const dom = fakeQuickBarDom();
  globalThis.document = dom.document;
  globalThis.localStorage = memStorage();
  const group = makeGroup('Network');
  group.commands.push(makeCommand({
    label: 'Route', text: 'ip route add {{route=10.0.0.0/24}}',
    appendEnter: true, template: true,
  }));
  const saved = {
    version: 1, groups: [group],
    prefs: { multi: false, groupTitle: true, alpha: false },
  };
  const target = (id) => ({
    id, nameSpan: { textContent: id }, sessionReady: true, kind: 'ssh',
    disposed: false, exited: false, localMode: false, readOnly: false,
  });
  const firstTarget = target('target1234');
  let currentTarget = firstTarget;
  const writes = [];
  try {
    const quickBar = createQuickBar({
      $: dom.$,
      quickBarApi: {
        async readQuickBar() { return saved; },
        async writeQuickBar(value) { return value; },
      },
      setStatus() {},
      promptDialog: async () => assert.fail('Quick Bar sends do not open a review'),
      target: () => currentTarget,
      effectiveSystem: () => 'generic',
      write: async (...args) => { writes.push(args); return true; },
    });
    await quickBar.reload();
    quickBar.setVisible(true, { announce: false });
    dom.$('qb-buttons').children[0].click();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(writes, [['target1234', 'ip route add 10.0.0.0/24\r']]);
    currentTarget = { ...firstTarget, disposed: true };
    quickBar.renderBar();
    assert.equal(dom.$('qb-buttons').children[0].getAttribute('aria-disabled'), 'true');
    dom.$('qb-buttons').children[0].click();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(writes.length, 1);
  } finally {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
    if (previousStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = previousStorage;
  }
});

test('a 4096-character command may still append Enter', async () => {
  const previousDocument = globalThis.document;
  const previousStorage = globalThis.localStorage;
  const dom = fakeQuickBarDom();
  globalThis.document = dom.document;
  globalThis.localStorage = memStorage();
  const group = makeGroup('Long');
  group.commands.push(makeCommand({
    label: 'Long command', text: 'x'.repeat(MAX_TEXT), appendEnter: true, escapes: false,
  }));
  const saved = {
    version: 1, groups: [group],
    prefs: { multi: false, groupTitle: true, alpha: false },
  };
  const target = {
    id: 'target1234', nameSpan: { textContent: 'SSH' }, sessionReady: true,
    kind: 'ssh', disposed: false, exited: false, localMode: false, readOnly: false,
  };
  const writes = [];
  try {
    const quickBar = createQuickBar({
      $: dom.$,
      quickBarApi: {
        async readQuickBar() { return saved; },
        async writeQuickBar(value) { return value; },
      },
      setStatus() {},
      promptDialog: async () => assert.fail('Quick Bar Enter sends do not open a review'),
      target: () => target,
      effectiveSystem: () => 'generic',
      write: async (...args) => { writes.push(args); return true; },
    });
    await quickBar.reload();
    quickBar.setVisible(true, { announce: false });
    dom.$('qb-buttons').children[0].click();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(writes.length, 1);
    assert.equal(writes[0][1].length, MAX_TEXT + 1);
    assert.equal(writes[0][1].at(-1), '\r');
  } finally {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
    if (previousStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = previousStorage;
  }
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
