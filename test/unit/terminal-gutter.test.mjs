import test from 'node:test';
import assert from 'node:assert/strict';
import { attachTerminalGutter, formatMeasurementTooltip } from '../../src/renderer/terminal-gutter.mjs';

class FakeElement {
  constructor() {
    this.children = [];
    this.dataset = {};
    this.listeners = new Map();
    this.hidden = false;
    this.attributes = {};
    this.style = {
      setProperty: (name, value) => { this.style[name] = value; },
      removeProperty: (name) => { delete this.style[name]; },
    };
    this.classes = new Set();
    this.classList = {
      add: (name) => this.classes.add(name),
      remove: (name) => this.classes.delete(name),
      contains: (name) => this.classes.has(name),
      toggle: (name, on) => on ? this.classes.add(name) : this.classes.delete(name),
    };
  }
  set className(value) { this.classes = new Set(value.split(/\s+/).filter(Boolean)); }
  get className() { return [...this.classes].join(' '); }
  setAttribute(name, value) { this.attributes[name] = value; }
  addEventListener(name, fn) {
    if (!this.listeners.has(name)) this.listeners.set(name, new Set());
    this.listeners.get(name).add(fn);
  }
  removeEventListener(name, fn) { this.listeners.get(name)?.delete(fn); }
  dispatch(name, event = {}) {
    for (const fn of this.listeners.get(name) || []) fn({ target: this, ...event });
  }
  closest(selector) {
    const name = selector.slice(1);
    for (let node = this; node; node = node.parent) if (node.classes.has(name)) return node;
    return null;
  }
  appendChild(node) { this.children.push(node); node.parent = this; return node; }
  append(...nodes) { nodes.forEach((node) => this.appendChild(node)); }
  replaceChildren(...nodes) {
    this.children.forEach((node) => { node.parent = null; });
    this.children = nodes.flatMap((node) => node.fragment ? node.children : [node]);
    this.children.forEach((node) => { node.parent = this; });
  }
  remove() {
    if (this.parent) this.parent.children = this.parent.children.filter((node) => node !== this);
    this.parent = null;
  }
  getBoundingClientRect() {
    return this.isScreen
      ? { left: 148, top: 12, width: 252, height: 60 }
      : { left: 0, top: 0, width: 400, height: 300 };
  }
  get offsetWidth() { return 120; }
  get offsetHeight() { return 20; }
  contains(target) {
    for (let node = target; node; node = node.parent) if (node === this) return true;
    return false;
  }
  querySelectorAll(selector) {
    const matches = [];
    const name = selector.startsWith('.') ? selector.slice(1) : '';
    const visit = (node) => {
      for (const child of node.children) {
        if (child.classes.has(name)) matches.push(child);
        visit(child);
      }
    };
    visit(this);
    return matches;
  }
  querySelector(selector) {
    return selector === '.xterm-screen' ? this.screen : this.querySelectorAll(selector)[0] || null;
  }
}

function emitter() {
  const listeners = new Set();
  return {
    event: (fn) => {
      listeners.add(fn);
      return { dispose: () => listeners.delete(fn) };
    },
    fire: (value) => [...listeners].forEach((fn) => fn(value)),
    size: () => listeners.size,
  };
}

function terminalFixture(rows = 3, scrollback = 0, initialBufferType = 'normal') {
  const lines = Array.from({ length: rows }, () => ({ text: '', isWrapped: false,
    translateToString() { return this.text; } }));
  const normal = {
    type: 'normal', baseY: 0, cursorY: 0, viewportY: 0, length: rows,
    getLine(y) { return lines[y]; },
  };
  const bufferChange = emitter();
  const lineFeed = emitter();
  const writeParsed = emitter();
  const scroll = emitter();
  const resize = emitter();
  const markers = [];
  const screen = new FakeElement(); screen.isScreen = true;
  const host = new FakeElement(); host.screen = screen;
  const term = {
    rows, options: { scrollback },
    buffer: {
      normal,
      active: initialBufferType === 'normal'
        ? normal
        : { type: initialBufferType, baseY: 0, cursorY: 0, viewportY: 0, length: rows },
      onBufferChange: bufferChange.event,
    },
    onLineFeed: lineFeed.event, onWriteParsed: writeParsed.event,
    onScroll: scroll.event, onResize: resize.event,
    registerMarker(offset = 0) {
      const marker = {
        line: normal.baseY + normal.cursorY + offset, isDisposed: false, listeners: new Set(),
        onDispose(fn) { this.listeners.add(fn); return { dispose: () => this.listeners.delete(fn) }; },
        dispose() {
          this.isDisposed = true;
          for (const fn of this.listeners) fn();
        },
      };
      markers.push(marker);
      return marker;
    },
  };
  function write(text, parsed = true) {
    lines[normal.baseY + normal.cursorY].text += text;
    if (parsed) writeParsed.fire();
  }
  function feed() {
    const cursor = normal.baseY + normal.cursorY;
    if (normal.cursorY < rows - 1) normal.cursorY += 1;
    else if (scrollback > 0 && normal.length < rows + scrollback) {
      normal.baseY += 1; normal.length += 1; normal.cursorY = rows - 1;
      lines.push({ text: '', isWrapped: false, translateToString() { return this.text; } });
    } else {
      lines.shift();
      lines.push({ text: '', isWrapped: false, translateToString() { return this.text; } });
      markers.forEach((marker) => {
        if (marker.isDisposed) return;
        marker.line -= 1;
        if (marker.line < 0) marker.dispose();
      });
    }
    if (normal.baseY > 0) normal.viewportY = normal.baseY;
    lineFeed.fire();
    return cursor;
  }
  return {
    term, host, lines, markers, write, feed, events: { lineFeed, writeParsed, scroll, resize, bufferChange },
    switchBuffer(type) {
      term.buffer.active = type === 'normal' ? normal : { type, baseY: 0, cursorY: 0, viewportY: 0, length: rows };
      bufferChange.fire(term.buffer.active);
    },
    scrollTo(y) { normal.viewportY = y; scroll.fire(y); },
    resizeNow() { resize.fire({ cols: 80, rows }); },
    resizeTo(nextRows) {
      term.rows = nextRows;
      normal.cursorY = nextRows - 1;
      while (lines.length < nextRows) lines.push({ text: '', isWrapped: false,
        translateToString() { return this.text; } });
      normal.length = Math.max(normal.length, nextRows);
      resize.fire({ cols: 80, rows: nextRows });
    },
  };
}

function withBrowserGlobals(run) {
  const saved = {
    document: globalThis.document, raf: globalThis.requestAnimationFrame,
    cancel: globalThis.cancelAnimationFrame, now: Date.now,
    width: globalThis.innerWidth, height: globalThis.innerHeight,
  };
  const frames = new Map();
  let nextFrame = 0;
  globalThis.document = {
    createElement: () => new FakeElement(),
    createDocumentFragment: () => Object.assign(new FakeElement(), { fragment: true }),
    body: new FakeElement(),
  };
  globalThis.innerWidth = 800;
  globalThis.innerHeight = 600;
  globalThis.requestAnimationFrame = (fn) => { const id = ++nextFrame; frames.set(id, fn); return id; };
  globalThis.cancelAnimationFrame = (id) => frames.delete(id);
  function flush() {
    for (const [id, fn] of [...frames]) { frames.delete(id); fn(); }
  }
  return Promise.resolve().then(() => run({ frames, flush })).finally(() => {
    globalThis.document = saved.document;
    globalThis.requestAnimationFrame = saved.raf;
    globalThis.cancelAnimationFrame = saved.cancel;
    globalThis.innerWidth = saved.width;
    globalThis.innerHeight = saved.height;
    Date.now = saved.now;
  });
}

function rowsOf(gutter) {
  return gutter.children.map((row) => ({
    time: row.children[0].textContent,
    number: row.children[1].textContent,
    cursor: row.classList.contains('cursor'),
  }));
}

test('log notes select rows and preserve active DOM selection during background draws', async () => {
  await withBrowserGlobals(({ flush }) => {
    const h = terminalFixture();
    const events = new Map();
    let selection = { isCollapsed: true, toString: () => '' };
    document.defaultView = {
      getSelection: () => selection,
      addEventListener() {},
      removeEventListener() {},
    };
    document.addEventListener = (name, fn) => events.set(name, fn);
    document.removeEventListener = (name) => events.delete(name);
    h.host.ownerDocument = document;
    let edits = 0;
    const provider = {
      columns: () => ({ time: true, notes: true }),
      lookup: () => ({ time: Date.now(), seq: 1, note: 'rule note', noteUser: true }),
      noteClick: () => { edits += 1; },
    };
    const control = attachTerminalGutter(h.term, h.host, true, { lineProvider: provider });
    h.write('entry');
    flush();
    const gutter = h.host.children.find((node) => node.classes.has('terminal-gutter'));
    const row = gutter.children[0];
    const note = row.children[2];
    assert.equal(note.dataset.row, '0');
    gutter.dispatch('click', { target: note });
    assert.equal(gutter.children[0], row);
    assert.equal(row.classList.contains('note-selected'), true);
    assert.equal(edits, 0);

    selection = { isCollapsed: false, anchorNode: note, focusNode: note, toString: () => 'rule' };
    h.write(' more');
    flush();
    assert.equal(gutter.children[0], row);
    selection = { isCollapsed: true, toString: () => '' };
    events.get('selectionchange')();
    flush();
    assert.notEqual(gutter.children[0], row);
    assert.equal(gutter.children[0].classList.contains('note-selected'), true);

    const nextRow = gutter.children[0];
    const nextNote = nextRow.children[2];
    selection = { isCollapsed: false, anchorNode: nextNote, focusNode: nextNote, toString: () => 'rule' };
    h.write(' again');
    flush();
    assert.equal(gutter.children[0], nextRow);
    control.refresh();
    flush();
    assert.notEqual(gutter.children[0], nextRow);
    control.reset();
    flush();
    control.dispose();
    assert.equal(events.has('selectionchange'), false);
  });
});

test('log gutter maps entry timestamps, sequences, and lazy notes only to marker rows', async () => {
  await withBrowserGlobals(({ flush }) => {
    const h = terminalFixture(3, 5);
    const start = new Date(2024, 0, 2, 3, 4, 5).getTime();
    const markers = [];
    let columns = { time: true, notes: true };
    const provider = {
      columns: () => columns,
      lookup: (row) => {
        const item = markers.find((entry) => !entry.marker.isDisposed && entry.marker.line === row);
        return item?.value || null;
      },
    };
    const control = attachTerminalGutter(h.term, h.host, true, { lineProvider: provider });
    h.write('one');
    h.events.writeParsed.fire();
    const first = h.term.registerMarker(0);
    h.feed();
    h.lines[1].isWrapped = true;
    h.write('wrapped continuation');
    h.events.writeParsed.fire();
    h.feed();
    const second = h.term.registerMarker(0);
    h.write('two');
    h.events.writeParsed.fire();
    h.feed();
    markers.push({ marker: first, value: {
      time: start, seq: 41, note: 'SSH 登录成功', noteColor: '#50fa7b', noteSource: 'default',
    } });
    markers.push({ marker: second, value: {
      time: start + 1000, seq: 42, note: '', noteColor: '', noteSource: '',
    } });
    h.scrollTo(0);
    flush();
    const gutter = h.host.children.find((node) => node.classes.has('terminal-gutter'));
    assert.equal(gutter.children[0].children.length, 3);
    assert.equal(gutter.children[0].children[0].textContent, '[03:04:05]');
    assert.equal(gutter.children[0].children[1].textContent, '41');
    assert.equal(gutter.children[0].children[2].textContent, 'SSH 登录成功');
    assert.equal(gutter.children[0].children[2].title, 'SSH 登录成功\n— default');
    assert.equal(gutter.children[1].children[1].textContent, '');
    assert.equal(gutter.children[2].children[1].textContent, '42');
    assert.equal(gutter.children[2].children[2].textContent, '');
    assert.match(h.host.style['--terminal-gutter-width'], /px$/);

    columns = { time: false, notes: true };
    control.refresh();
    flush();
    assert.equal(gutter.children[0].children[0].textContent, '');
    assert.equal(gutter.children[0].children[1].textContent, '41');

    first.dispose();
    control.refresh();
    flush();
    assert.equal(first.isDisposed, true);
    assert.equal(provider.lookup(0), null);
    second.line = 1;
    h.resizeNow();
    flush();
    assert.equal(provider.lookup(1).seq, 42);
    control.reset();
    flush();
    assert.equal(gutter.children.length, 0);
    control.dispose();
  });
});

test('gutter tracks first completed rows, keeps earliest same-line time, and omits future blanks', async () => {
  await withBrowserGlobals(({ flush }) => {
    const h = terminalFixture();
    Date.now = () => new Date(2024, 0, 2, 3, 4, 5).getTime();
    const control = attachTerminalGutter(h.term, h.host, false);
    h.write('first');
    Date.now = () => new Date(2024, 0, 2, 3, 4, 9).getTime();
    h.write('!');
    h.feed();
    Date.now = () => new Date(2024, 0, 2, 3, 4, 6).getTime();
    h.write('second');
    h.feed();
    flush();
    const gutter = h.host.children.at(-1);
    assert.equal(gutter.hidden, true);
    control.setEnabled(true);
    flush();
    assert.deepEqual(rowsOf(gutter).map((row) => row.time), ['[03:04:05]', '[03:04:06]']);
    assert.deepEqual(rowsOf(gutter).map((row) => row.number), ['1', '2']);
    assert.equal(gutter.children.length, 2);
    assert.equal(gutter.style.top, '12px');
    assert.equal(gutter.style.height, '60px');

    const firstTime = rowsOf(gutter)[0].time;
    assert.equal(firstTime, '[03:04:05]');
    h.lines[2].isWrapped = true;
    h.write(' wrapped');
    flush();
    assert.equal(rowsOf(gutter)[2].time, '[03:04:06]');
    assert.equal(h.host.style['--terminal-gutter-width'], '148px');
    control.dispose();
  });
});

test('gutter scrolls, keeps timestamps through marker reflow, and offsets trimmed physical rows', async () => {
  await withBrowserGlobals(({ flush }) => {
    const h = terminalFixture(3, 0);
    Date.now = () => new Date(2024, 0, 2, 3, 4, 5).getTime();
    const control = attachTerminalGutter(h.term, h.host, true);
    h.write('one'); h.feed();
    h.write('two'); h.feed();
    h.write('three'); h.feed();
    flush();
    const gutter = h.host.children.at(-1);
    assert.equal(gutter.children.length, 2);
    assert.equal(rowsOf(gutter)[0].number, '2');
    assert.equal(rowsOf(gutter)[1].number, '3');
    h.scrollTo(0); flush();
    assert.equal(rowsOf(gutter)[0].time, '[03:04:05]');

    h.lines[0].isWrapped = true;
    h.markers.filter((marker) => !marker.isDisposed).forEach((marker) => { marker.line = Math.max(0, marker.line - 1); });
    h.resizeNow(); flush();
    assert.equal(rowsOf(gutter)[0].time, '[03:04:05]');
    control.dispose();
  });
});

test('bulk first output across wraps timestamps the logical row start', async () => {
  await withBrowserGlobals(({ flush }) => {
    const h = terminalFixture();
    Date.now = () => new Date(2024, 0, 2, 3, 4, 5).getTime();
    const control = attachTerminalGutter(h.term, h.host, true);
    h.write('first physical row', false);
    h.lines[0].isWrapped = true;
    h.feed();
    h.write('wrapped continuation', false);
    h.lines[1].isWrapped = true;
    h.feed();
    h.write('last continuation', false);
    h.events.writeParsed.fire();
    flush();
    const gutter = h.host.children.at(-1);
    assert.deepEqual(rowsOf(gutter).map((row) => row.time), [
      '[03:04:05]', '[03:04:05]', '[03:04:05]',
    ]);
    assert.equal(h.markers.filter((marker) => !marker.isDisposed)[0].line, 0);
    control.dispose();
  });
});

test('trim fallback applies only before the first retained marker after scrolling to top', async () => {
  await withBrowserGlobals(({ flush }) => {
    const h = terminalFixture(3, 3);
    Date.now = () => new Date(2024, 0, 2, 3, 4, 5).getTime();
    const control = attachTerminalGutter(h.term, h.host, true);
    for (let line = 0; line < 3; line += 1) { h.write(`early-${line}`); h.feed(); }
    Date.now = () => new Date(2024, 0, 2, 3, 4, 6).getTime();
    for (let line = 0; line < 4; line += 1) { h.write(`later-${line}`); h.feed(); }
    flush();
    const gutter = h.host.children.at(-1);
    h.scrollTo(0);
    flush();
    assert.deepEqual(rowsOf(gutter).map((row) => row.time), [
      '[03:04:05]', '[03:04:06]', '[03:04:06]',
    ]);
    control.dispose();
  });
});

test('resize reflows the last output row before a trailing blank row', async () => {
  await withBrowserGlobals(({ flush }) => {
    const h = terminalFixture();
    Date.now = () => new Date(2024, 0, 2, 3, 4, 5).getTime();
    const control = attachTerminalGutter(h.term, h.host, true);
    h.write('one'); h.feed();
    h.write('two'); h.feed();
    flush();
    h.resizeTo(5);
    flush();
    assert.equal(h.host.children.at(-1).children.length, 4);
    control.dispose();
  });
});

test('alternate buffer hides the gutter, restores normal timestamps, and dispose cleans up', async () => {
  await withBrowserGlobals(({ frames, flush }) => {
    const h = terminalFixture();
    const start = new Date(2024, 0, 2, 3, 4, 5).getTime();
    Date.now = () => start;
    const control = attachTerminalGutter(h.term, h.host, true);
    h.write('prompt');
    flush();
    const gutter = h.host.children.at(-1);
    assert.ok(h.markers.length > 0);
    assert.deepEqual(rowsOf(gutter).map((row) => row.number), ['1']);
    assert.equal(gutter.hidden, false);
    assert.equal(h.host.classList.contains('has-terminal-gutter'), true);
    assert.equal(h.host.style['--terminal-gutter-width'], '148px');

    h.write(' pending');
    assert.ok(frames.size > 0);
    h.switchBuffer('alternate');
    assert.equal(gutter.hidden, true);
    assert.equal(gutter.children.length, 0);
    assert.equal(h.host.classList.contains('has-terminal-gutter'), false);
    assert.equal(h.host.style['--terminal-gutter-width'], undefined);
    assert.equal(gutter.style.width, undefined);
    assert.equal(frames.size, 0);
    flush();

    h.term.buffer.active.cursorY = 2;
    h.events.writeParsed.fire();
    h.events.lineFeed.fire();
    h.term.rows = 5;
    h.events.resize.fire({ cols: 80, rows: 5 });
    assert.equal(frames.size, 0);
    assert.equal(gutter.children.length, 0);
    h.term.rows = 3;

    h.switchBuffer('normal');
    flush();
    assert.equal(gutter.hidden, false);
    assert.deepEqual(rowsOf(gutter).map((row) => row.number), ['1']);
    assert.deepEqual(rowsOf(gutter).map((row) => row.time), ['[03:04:05]']);

    Date.now = () => start + 4000;
    h.events.writeParsed.fire();
    flush();
    assert.deepEqual(rowsOf(gutter).map((row) => row.time), ['[03:04:05]']);

    control.setEnabled(true);
    h.write('next');
    assert.ok(frames.size > 0);
    control.dispose();
    assert.equal(frames.size, 0);
    assert.equal(gutter.parent, null);
    assert.equal(h.markers.every((marker) => marker.isDisposed), true);
    assert.equal(h.events.lineFeed.size(), 0);
    assert.equal(h.events.writeParsed.size(), 0);
    assert.equal(h.events.scroll.size(), 0);
    assert.equal(h.events.resize.size(), 0);
    assert.equal(h.events.bufferChange.size(), 0);
  });
});

test('gutter preference toggles do not expose it while alternate and remain effective on exit', async () => {
  await withBrowserGlobals(({ flush }) => {
    const h = terminalFixture();
    const control = attachTerminalGutter(h.term, h.host, true);
    h.switchBuffer('alternate');
    const gutter = h.host.children.at(-1);
    control.setEnabled(false);
    control.setEnabled(true);
    assert.equal(gutter.hidden, true);
    assert.equal(gutter.children.length, 0);
    assert.equal(h.host.classList.contains('has-terminal-gutter'), false);
    assert.equal(h.host.style['--terminal-gutter-width'], undefined);

    h.switchBuffer('normal');
    flush();
    assert.equal(gutter.hidden, false);
    assert.equal(h.host.classList.contains('has-terminal-gutter'), true);
    assert.equal(h.host.style['--terminal-gutter-width'], '148px');

    h.switchBuffer('alternate');
    control.setEnabled(false);
    h.switchBuffer('normal');
    flush();
    assert.equal(gutter.hidden, true);
    assert.equal(gutter.children.length, 0);
    assert.equal(h.host.classList.contains('has-terminal-gutter'), false);
    assert.equal(h.host.style['--terminal-gutter-width'], undefined);

    control.setEnabled(true);
    flush();
    assert.equal(gutter.hidden, false);
    assert.equal(h.host.classList.contains('has-terminal-gutter'), true);
    assert.equal(h.host.style['--terminal-gutter-width'], '148px');
    control.dispose();
  });
});

test('initial alternate buffer stays hidden through writes and resizes', async () => {
  await withBrowserGlobals(({ frames, flush }) => {
    const h = terminalFixture(3, 0, 'alternate');
    Date.now = () => new Date(2024, 0, 2, 3, 4, 5).getTime();
    const control = attachTerminalGutter(h.term, h.host, true);
    const gutter = h.host.children.at(-1);
    assert.equal(gutter.hidden, true);
    assert.equal(gutter.children.length, 0);
    assert.equal(h.host.classList.contains('has-terminal-gutter'), false);
    assert.equal(h.host.style['--terminal-gutter-width'], undefined);

    h.events.writeParsed.fire();
    h.events.lineFeed.fire();
    h.term.rows = 5;
    h.events.resize.fire({ cols: 80, rows: 5 });
    assert.equal(frames.size, 0);
    assert.equal(gutter.children.length, 0);

    control.setEnabled(false);
    control.setEnabled(true);
    assert.equal(gutter.hidden, true);
    assert.equal(h.host.classList.contains('has-terminal-gutter'), false);
    assert.equal(h.host.style['--terminal-gutter-width'], undefined);

    h.term.rows = 3;
    h.switchBuffer('normal');
    h.write('normal');
    h.events.writeParsed.fire();
    flush();
    assert.equal(gutter.hidden, false);
    assert.equal(h.host.classList.contains('has-terminal-gutter'), true);
    assert.deepEqual(rowsOf(gutter).map((row) => row.time), ['[03:04:05]']);
    control.dispose();
  });
});

test('measurement clicks and hover stay inert in the alternate buffer', async () => {
  await withBrowserGlobals(({ flush }) => {
    const h = terminalFixture();
    Date.now = () => new Date(2024, 0, 2, 3, 4, 5).getTime();
    const control = attachTerminalGutter(h.term, h.host, true);
    h.write('normal');
    flush();
    control.setMeasuring(true);
    flush();
    const gutter = h.host.children.at(-1);
    const time = gutter.children[0].children[0];
    gutter.dispatch('click', { target: time });
    flush();
    h.host.dispatch('pointermove', { clientX: 200, clientY: 22 });
    const tooltip = globalThis.document.body.children[0];
    assert.equal(tooltip.hidden, false);
    const markerCount = h.markers.length;

    h.switchBuffer('alternate');
    assert.equal(gutter.hidden, true);
    assert.equal(gutter.children.length, 0);
    assert.equal(tooltip.hidden, true);
    gutter.dispatch('click', { target: time });
    assert.equal(h.markers.length, markerCount);
    h.host.dispatch('pointermove', { clientX: 200, clientY: 22 });
    assert.equal(tooltip.hidden, true);
    control.dispose();
  });
});

test('measurement tooltip formats signed durations across midnight and beyond 24 hours', () => {
  const start = new Date(2024, 0, 2, 23, 59, 59).getTime();
  assert.equal(formatMeasurementTooltip(start, start + 2000),
    'Start 2024-01-02 23:59:59 Δ +00:00:02');
  assert.equal(formatMeasurementTooltip(start + 4 * 3600_000, start),
    'Start 2024-01-03 03:59:59 Δ -04:00:00');
  assert.equal(formatMeasurementTooltip(start, start + 26 * 3600_000),
    'Start 2024-01-02 23:59:59 Δ +26:00:00');
  assert.equal(formatMeasurementTooltip(NaN, start), null);
});

test('measurement selects and clears independent rows, and hover uses drawn timestamps', async () => {
  await withBrowserGlobals(({ flush }) => {
    const h = terminalFixture();
    const start = new Date(2024, 0, 2, 23, 59, 59).getTime();
    Date.now = () => start;
    const control = attachTerminalGutter(h.term, h.host, true);
    h.write('first'); h.feed();
    Date.now = () => start + 2000;
    h.write('second'); h.feed();
    flush();
    const gutter = h.host.children.at(-1);
    control.setMeasuring(true);
    gutter.dispatch('click', { target: gutter.children[0].children[0] });
    flush();
    assert.equal(gutter.children[0].classList.contains('selected'), true);
    h.host.dispatch('pointermove', { clientX: 200, clientY: 42 });
    assert.equal(globalThis.document.body.children[0].textContent,
      'Start 2024-01-02 23:59:59 Δ +00:00:02');
    gutter.dispatch('click', { target: gutter.children[1].children[0] });
    flush();
    assert.equal(gutter.children[0].classList.contains('selected'), false);
    assert.equal(gutter.children[1].classList.contains('selected'), true);
    gutter.dispatch('click', { target: gutter.children[1].children[0] });
    flush();
    assert.equal(gutter.children.some((row) => row.classList.contains('selected')), false);
    control.dispose();
    assert.equal(globalThis.document.body.children.length, 0);
  });
});

test('measurement selection clears on scrollback trim and when disabled', async () => {
  await withBrowserGlobals(({ flush }) => {
    const h = terminalFixture(3, 0);
    Date.now = () => new Date(2024, 0, 2, 3, 4, 5).getTime();
    const control = attachTerminalGutter(h.term, h.host, true);
    h.write('first'); h.feed(); h.write('second'); h.feed(); h.write('third');
    flush();
    const gutter = h.host.children.at(-1);
    control.setMeasuring(true);
    gutter.dispatch('click', { target: gutter.children[0].children[0] });
    flush();
    h.feed();
    flush();
    assert.equal(gutter.children.some((row) => row.classList.contains('selected')), false);
    h.host.dispatch('pointermove', { clientX: 200, clientY: 22 });
    assert.equal(globalThis.document.body.children[0].hidden, true);
    control.setMeasuring(true);
    gutter.dispatch('click', { target: gutter.children[0].children[0] });
    control.setEnabled(false);
    assert.equal(gutter.classList.contains('measuring'), false);
    assert.equal(gutter.children.some((row) => row.classList.contains('selected')), false);
    assert.equal(globalThis.document.body.children[0].hidden, true);
    control.setEnabled(true);
    flush();
    control.setMeasuring(true);
    gutter.dispatch('click', { target: gutter.children[0].children[0] });
    flush();
    assert.equal(gutter.children.some((row) => row.classList.contains('selected')), true);
    control.setMeasuring(false);
    flush();
    assert.equal(gutter.classList.contains('measuring'), false);
    assert.equal(gutter.children.some((row) => row.classList.contains('selected')), false);
    control.dispose();
  });
});

test('selected snapshot survives anchor eviction and can still be deselected', async () => {
  await withBrowserGlobals(({ flush }) => {
    const h = terminalFixture(3, 600);
    const start = new Date(2024, 0, 2, 3, 4, 5).getTime();
    Date.now = () => start;
    const control = attachTerminalGutter(h.term, h.host, true);
    control.setMeasuring(true);
    h.write('oldest'); h.feed();
    flush();
    const gutter = h.host.children.at(-1);
    gutter.dispatch('click', { target: gutter.children[0].children[0] });
    flush();
    assert.equal(gutter.children[0].classList.contains('selected'), true);
    for (let i = 1; i <= 512; i += 1) {
      Date.now = () => start + i * 1000;
      h.write(`row-${i}`);
      h.feed();
    }
    h.scrollTo(0);
    flush();
    assert.equal(h.markers.filter((marker) => !marker.isDisposed).length, 513);
    assert.equal(rowsOf(gutter)[0].time, '[03:04:05]');
    assert.equal(gutter.children[0].classList.contains('selected'), true);
    gutter.dispatch('click', { target: gutter.children[0].children[0] });
    flush();
    assert.equal(gutter.children[0].classList.contains('selected'), false);
    assert.equal(rowsOf(gutter)[0].time, '');
    control.dispose();
  });
});
