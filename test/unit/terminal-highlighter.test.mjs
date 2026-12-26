import test from 'node:test';
import assert from 'node:assert/strict';
import { createTerminalHighlighter } from '../../src/renderer/terminal-highlighter.js';

class Element {
  constructor() { this.style = {}; this.listeners = new Map(); this.hidden = false; }
  setAttribute() {}
  addEventListener(name, fn) {
    if (!this.listeners.has(name)) this.listeners.set(name, new Set());
    this.listeners.get(name).add(fn);
  }
  removeEventListener(name, fn) { this.listeners.get(name)?.delete(fn); }
  dispatch(name, event = {}) {
    for (const fn of this.listeners.get(name) || []) fn({ clientX: 30, clientY: 20, buttons: 0, ...event });
  }
  remove() { this.removed = true; }
  get offsetWidth() { return 120; }
  get offsetHeight() { return 40; }
}

function eventSource() {
  const listeners = new Set();
  return {
    subscribe(fn) { listeners.add(fn); return { dispose: () => listeners.delete(fn) }; },
    fire(value) { [...listeners].forEach((fn) => fn(value)); },
    size() { return listeners.size; },
  };
}

function fixture(rows, cols = 12) {
  const lines = rows.map((row) => ({
    isWrapped: row.wrapped === true,
    cells: row.cells,
    getCell(col) { return this.cells[col] || cell(''); },
  }));
  const normal = {
    type: 'normal', baseY: 0, cursorY: 0, viewportY: 0, length: lines.length,
    getLine: (index) => lines[index],
  };
  const bufferChange = eventSource();
  const writeParsed = eventSource();
  const scroll = eventSource();
  const resize = eventSource();
  const markers = [];
  const decorations = [];
  const terminal = {
    rows: lines.length, cols,
    buffer: {
      normal, active: normal,
      onBufferChange: (fn) => bufferChange.subscribe(fn),
    },
    onWriteParsed: (fn) => writeParsed.subscribe(fn),
    onScroll: (fn) => scroll.subscribe(fn),
    onResize: (fn) => resize.subscribe(fn),
    getNullCell: () => cell(''),
    registerMarker(offset) {
      const marker = { line: offset, isDisposed: false, dispose() { this.isDisposed = true; } };
      markers.push(marker); return marker;
    },
    registerDecoration(options) {
      const renders = eventSource();
      const decoration = {
        options, renders, isDisposed: false,
        onRender: (fn) => renders.subscribe(fn),
        dispose() { this.isDisposed = true; },
      };
      decorations.push(decoration); return decoration;
    },
    fireWrite: () => writeParsed.fire(),
    fireScroll: () => scroll.fire(),
    fireResize: () => resize.fire(),
    switchBuffer(type) {
      terminal.buffer.active = type === 'normal' ? normal : { type };
      bufferChange.fire(terminal.buffer.active);
    },
    sources: [bufferChange, writeParsed, scroll, resize],
  };
  return { terminal, lines, markers, decorations };
}

function cell(chars, width = 1, protectedCell = false) {
  const state = typeof protectedCell === 'object'
    ? protectedCell : { fg: protectedCell, bg: protectedCell };
  return {
    getChars: () => chars,
    getWidth: () => width,
    isFgDefault: () => state.fg !== true,
    isBgDefault: () => state.bg !== true,
    isInverse: () => state.inverse === true,
  };
}

function setup(t) {
  const previous = {
    document: globalThis.document,
    raf: globalThis.requestAnimationFrame,
    cancel: globalThis.cancelAnimationFrame,
    innerWidth: globalThis.innerWidth,
    innerHeight: globalThis.innerHeight,
  };
  let id = 0;
  const frames = new Map();
  const docListeners = new Map();
  const body = { children: [], appendChild(node) { this.children.push(node); node.parent = this; } };
  globalThis.document = {
    body,
    createElement: () => new Element(),
    addEventListener(name, fn) {
      if (!docListeners.has(name)) docListeners.set(name, new Set());
      docListeners.get(name).add(fn);
    },
    removeEventListener(name, fn) { docListeners.get(name)?.delete(fn); },
  };
  globalThis.requestAnimationFrame = (fn) => { const key = ++id; frames.set(key, fn); return key; };
  globalThis.cancelAnimationFrame = (key) => frames.delete(key);
  globalThis.innerWidth = 800;
  globalThis.innerHeight = 600;
  t.after(() => Object.assign(globalThis, {
    document: previous.document, requestAnimationFrame: previous.raf,
    cancelAnimationFrame: previous.cancel, innerWidth: previous.innerWidth,
    innerHeight: previous.innerHeight,
  }));
  return {
    frames, docListeners, body,
    flush() { const queued = [...frames.values()]; frames.clear(); queued.forEach((fn) => fn()); },
  };
}

const textRow = (text, cols, wrapped = false) => ({
  wrapped,
  cells: Array.from({ length: cols }, (_, index) => cell(text[index] || '')),
});

test('wraps physical ranges, retains spaces, trims unwritten cells, and reuses unchanged rows', (t) => {
  const env = setup(t);
  const first = textRow('錯誤 ERROR', 12);
  const f = fixture([first, textRow('', 12)], 12);
  const highlighter = createTerminalHighlighter();
  highlighter.attach(f.terminal);
  f.terminal.fireWrite(); f.terminal.fireScroll(); f.terminal.fireResize();
  assert.equal(env.frames.size, 1);
  env.flush();
  assert.equal(f.decorations.length, 1);
  assert.equal(f.decorations[0].options.x, 3);
  assert.equal(f.decorations[0].options.width, 5);
  const marker = f.markers[0];
  f.lines[1] = { ...f.lines[0] };
  f.lines[0].cells = textRow('', 12).cells;
  f.terminal.buffer.normal.baseY = 1;
  f.terminal.buffer.normal.viewportY = 1;
  marker.line = 1;
  f.terminal.fireScroll(); env.flush();
  assert.equal(f.markers.length, 1);
  assert.equal(f.decorations.length, 1);
  f.terminal.fireWrite(); env.flush();
  assert.equal(f.decorations.length, 1);
  assert.equal(f.markers[0], marker);
  highlighter.dispose();

  const long = fixture([textRow('failed', 2501)], 2501);
  const longHighlighter = createTerminalHighlighter();
  longHighlighter.reloadRules([{ id: 'trailing-dollar', pattern: 'failed$', fg: 'green' }]);
  longHighlighter.attach(long.terminal); env.flush();
  assert.equal(long.decorations.length, 1);
  assert.equal(long.decorations[0].options.width, 6);
  longHighlighter.dispose();
});

test('handles soft wraps, wide and combining cells, wide filler, and emoji columns', (t) => {
  const env = setup(t);
  const row0 = { wrapped: false, cells: [cell('錯'), cell('誤'), cell(' '), cell('E'), cell('R'), cell('R'), cell('O'), cell('')] };
  const row1 = { wrapped: true, cells: [cell('R'), cell(''), cell(''), cell(''), cell(''), cell(''), cell(''), cell('')] };
  const f = fixture([row0, row1], 8);
  const highlighter = createTerminalHighlighter();
  highlighter.attach(f.terminal); env.flush();
  assert.deepEqual(f.decorations.map((decoration) => [decoration.options.x, decoration.options.width]),
    [[3, 4], [0, 1]]);
  highlighter.dispose();

  const wide = { wrapped: false, cells: [cell('😀', 2), cell('', 0), cell('e\u0301'), cell('E'), cell('R'), cell('R'), cell('O'), cell('R')] };
  const fw = fixture([wide], 8);
  const hw = createTerminalHighlighter();
  hw.attach(fw.terminal); env.flush();
  const error = fw.decorations.find((decoration) => decoration.options.width === 5);
  assert.equal(error.options.x, 3);
  hw.dispose();
});

test('ANSI cells are protected, including color-only changes with identical text', (t) => {
  const env = setup(t);
  const row = textRow('ERROR', 12);
  const f = fixture([row], 12);
  const highlighter = createTerminalHighlighter();
  highlighter.attach(f.terminal); env.flush();
  assert.equal(f.decorations.length, 1);
  for (const state of [{ fg: true }, { bg: true }, { inverse: true }]) {
    const before = f.decorations.length;
    row.cells[0] = cell('E', 1, state);
    f.terminal.fireWrite(); env.flush();
    assert.equal(f.decorations[before - 1].isDisposed, true);
    assert.equal(f.decorations.length, before);
    row.cells[0] = cell('E');
    f.terminal.fireWrite(); env.flush();
    assert.ok(f.decorations.length > before);
  }
  highlighter.dispose();
});

test('alternate buffer, disabled state, tooltip lifecycle, rAF coalescing, and disposal', async (t) => {
  const env = setup(t);
  const f = fixture([textRow('ERROR', 12)], 12);
  const highlighter = createTerminalHighlighter();
  highlighter.attach(f.terminal);
  f.terminal.fireWrite(); f.terminal.fireResize();
  assert.equal(env.frames.size, 1);
  env.flush();
  const decoration = f.decorations[0];
  const element = new Element();
  decoration.renders.fire(element);
  element.dispatch('pointerenter');
  await new Promise((resolve) => setTimeout(resolve, 175));
  const tip = env.body.children[0];
  assert.equal(tip.hidden, false);
  element.dispatch('pointerleave');
  assert.equal(tip.hidden, true);
  f.terminal.switchBuffer('alternate');
  assert.equal(decoration.isDisposed, true);
  f.terminal.switchBuffer('normal'); env.flush();
  assert.ok(f.decorations.length > 1);
  highlighter.setEnabled(false);
  assert.ok(f.decorations.every((item) => item.isDisposed));
  highlighter.setEnabled(true); env.flush();
  highlighter.dispose();
  assert.equal(env.frames.size, 0);
  assert.ok(f.markers.every((marker) => marker.isDisposed));
  assert.ok(f.decorations.every((item) => item.isDisposed));
  assert.equal(tip.removed, true);
  assert.equal([...element.listeners.values()].reduce((count, set) => count + set.size, 0), 0);
  assert.equal(env.docListeners.get('pointerdown')?.size || 0, 0);
  assert.ok(f.decorations.every((item) => item.renders.size() === 0));
  assert.ok(f.terminal.sources.every((source) => source.size() === 0));
});
