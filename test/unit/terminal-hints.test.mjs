import test from 'node:test';
import assert from 'node:assert/strict';
import xterm from '@xterm/xterm';
import { createTypedCommandRecorder } from '../../src/renderer/typed-outline.mjs';
import { matchingCommands, timestampAt, timestampInBuffer, wireTerminalHints } from '../../src/renderer/terminal-hints.mjs';
import { createSerialPrompt, sendSerialPassword } from '../../src/core/terminal/serial-password.cjs';

test('serial password requires a current device prompt and is consumed once', async () => {
  const prompt = createSerialPrompt();
  assert.equal(prompt.feed('login: '), null);
  assert.equal(prompt.feed('\r\n\x1b[32mPass'), null);
  const token = prompt.feed('word:\x1b[0m ');
  assert.ok(token);
  assert.equal(prompt.feed(' '), token);
  const writes = [];
  const request = { prompt, token, owns: () => true, read: async () => 'sample',
    write: value => { writes.push(value); return true; } };
  assert.equal(await sendSerialPassword(request), true);
  assert.equal(await sendSerialPassword(request), false);
  assert.deepEqual(writes, ['sample\r']);
  request.token = prompt.feed('请输入密码：');
  assert.ok(request.token);
  request.read = async () => { prompt.feed('\r\nshell> '); return 'sample'; };
  assert.equal(await sendSerialPassword(request), false);
  assert.equal(writes.length, 1);
});

test('serial prompt cannot authorize a different connection or multi-line input', async () => {
  const prompt = createSerialPrompt();
  const token = prompt.feed('Password:');
  const request = { prompt, token, owns: () => false, read: () => assert.fail(), write: () => assert.fail() };
  assert.equal(await sendSerialPassword(request), false);
  request.owns = () => true;
  request.read = async () => 'one\rtwo';
  assert.equal(await sendSerialPassword(request), false);
  prompt.reset();
  assert.equal(await sendSerialPassword(request), false);
});

test('command candidates require echo, ignore uncertain edits and prefer recent distinct entries', () => {
  const recorder = createTypedCommandRecorder({ onCommand() {}, captureMarker: () => null });
  recorder.input('git');
  assert.equal(recorder.echoedPrefix(), '');
  recorder.output('\x1b[32mgit\x1b[0m');
  const entries = ['git log', 'ls', 'git status', 'git log', 'git', 'git bad\r'].map(label => ({ label }));
  assert.deepEqual(matchingCommands(entries, recorder.echoedPrefix()), ['git log', 'git status']);
  recorder.input(' ');
  recorder.output(' ');
  assert.equal(recorder.echoedPrefix(), 'git ');
  recorder.input('\x1b[D');
  assert.equal(recorder.echoedPrefix(), '');
  recorder.input('\x1b[A');
  assert.equal(recorder.echoedPrefix(), '');
  recorder.dispose();
});

test('terminal hints require Enter selection and let Tab pass through while dismissing', () => {
  const previousDocument = globalThis.document;
  class FakeElement {
    constructor() {
      this.children = [];
      this.hidden = false;
      this.style = {};
      this.parentElement = null;
      this.clientWidth = 800;
      this.clientHeight = 600;
      this.offsetWidth = 120;
      this.offsetHeight = 40;
    }
    setAttribute(name, value) { this[name] = value; }
    addEventListener() {}
    append(...nodes) { nodes.forEach(node => this.appendChild(node)); }
    appendChild(node) {
      this.children.push(node);
      node.parentElement = this;
      return node;
    }
    replaceChildren() { this.children = []; }
    scrollIntoView() {}
  }
  globalThis.document = { activeElement: null, createElement: () => new FakeElement() };
  function createHarness() {
    const screen = new FakeElement();
    screen.getBoundingClientRect = () => ({ left: 0, top: 0, width: 800, height: 600 });
    const termHost = new FakeElement();
    termHost.querySelector = () => screen;
    const textarea = new FakeElement();
    document.activeElement = textarea;
    const inputs = [];
    let refresh;
    const term = {
      textarea,
      rows: 24,
      cols: 80,
      buffer: { active: { type: 'normal', viewportY: 0, baseY: 0, cursorX: 0, cursorY: 0 } },
      onWriteParsed(callback) { refresh = callback; },
      onResize() {},
      onScroll() {},
      input(...args) { inputs.push(args); },
    };
    const record = {
      term,
      termHost,
      disposed: false,
      exited: false,
      sessionReady: true,
      readOnly: false,
      localMode: false,
      syncChannel: null,
      serialToken: null,
      typedOutline: { echoedPrefix: () => 'gi' },
      typedEntries: [{ label: 'git status' }, { label: 'git log' }],
    };
    const hints = wireTerminalHints(record);
    refresh();
    return { inputs, list: termHost.children[1], hints, refresh };
  }
  function keyEvent(key) {
    return {
      type: 'keydown',
      key,
      isComposing: false,
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      prevented: 0,
      stopped: 0,
      preventDefault() { this.prevented++; },
      stopPropagation() { this.stopped++; },
    };
  }
  try {
    const unselected = createHarness();
    const enter = keyEvent('Enter');
    assert.equal(unselected.hints.handleKey(enter), false);
    assert.equal(enter.prevented, 0);
    assert.equal(enter.stopped, 0);
    assert.equal(unselected.list.hidden, false);
    assert.deepEqual(unselected.inputs, []);

    const tabBeforeArrow = createHarness();
    const tab = keyEvent('Tab');
    assert.equal(tabBeforeArrow.hints.handleKey(tab), false);
    assert.equal(tab.prevented, 0);
    assert.equal(tab.stopped, 0);
    assert.equal(tabBeforeArrow.list.hidden, true);
    assert.deepEqual(tabBeforeArrow.inputs, []);
    tabBeforeArrow.refresh();
    assert.equal(tabBeforeArrow.list.hidden, true);

    const tabAfterArrow = createHarness();
    const arrow = keyEvent('ArrowDown');
    assert.equal(tabAfterArrow.hints.handleKey(arrow), true);
    const tabAfterSelection = keyEvent('Tab');
    assert.equal(tabAfterArrow.hints.handleKey(tabAfterSelection), false);
    assert.equal(tabAfterSelection.prevented, 0);
    assert.equal(tabAfterSelection.stopped, 0);
    assert.equal(tabAfterArrow.list.hidden, true);
    assert.deepEqual(tabAfterArrow.inputs, []);

    const selected = createHarness();
    assert.equal(selected.hints.handleKey(keyEvent('ArrowDown')), true);
    assert.equal(selected.hints.handleKey(keyEvent('Enter')), true);
    assert.equal(selected.list.hidden, true);
    assert.deepEqual(selected.inputs, [['t log', true]]);
  } finally {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
  }
});

test('timestamp hover handles Unix units, wide cells and wrapped numbers', async () => {
  const seconds = '1700000000';
  const local = timestampAt(seconds, 0);
  assert.match(local, /^2023-11-\d\d \d\d:\d\d:\d\d GMT[+-]\d{4}$/);
  for (const suffix of ['123', '123456', '123456789']) {
    assert.equal(timestampAt(seconds + suffix, 4), local.replace(' GMT', '.' + suffix + ' GMT'));
  }
  assert.equal(timestampAt('x1700000000', 4), '');
  assert.equal(timestampAt('17000000000', 4), '');
  const term = new xterm.Terminal({ cols: 12, rows: 3 });
  await new Promise(done => term.write('时间=' + seconds, done));
  assert.equal(timestampInBuffer(term.buffer.active, 0, 4, term.cols), '');
  assert.equal(timestampInBuffer(term.buffer.active, 0, 5, term.cols), local);
  assert.equal(timestampInBuffer(term.buffer.active, 1, 1, term.cols), local);
  term.dispose();
});
