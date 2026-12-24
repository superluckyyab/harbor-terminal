import test from 'node:test';
import assert from 'node:assert/strict';
import { attachTerminalGutter } from '../../src/renderer/terminal-gutter.mjs';

class FakeElement {
  constructor() {
    this.children = [];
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
  appendChild(node) { this.children.push(node); node.parent = this; return node; }
  append(...nodes) { nodes.forEach((node) => this.appendChild(node)); }
  replaceChildren(...nodes) {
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
  querySelector(selector) { return selector === '.xterm-screen' ? this.screen : null; }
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

function terminalFixture(rows = 3, scrollback = 0) {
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
    rows, options: { scrollback }, buffer: { normal, active: normal, onBufferChange: bufferChange.event },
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
  };
  const frames = new Map();
  let nextFrame = 0;
  globalThis.document = {
    createElement: () => new FakeElement(),
    createDocumentFragment: () => Object.assign(new FakeElement(), { fragment: true }),
  };
  globalThis.requestAnimationFrame = (fn) => { const id = ++nextFrame; frames.set(id, fn); return id; };
  globalThis.cancelAnimationFrame = (id) => frames.delete(id);
  function flush() {
    for (const [id, fn] of [...frames]) { frames.delete(id); fn(); }
  }
  return Promise.resolve().then(() => run({ frames, flush })).finally(() => {
    globalThis.document = saved.document;
    globalThis.requestAnimationFrame = saved.raf;
    globalThis.cancelAnimationFrame = saved.cancel;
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

test('alternate buffer hides gutter and dispose removes listeners, markers, and pending frames', async () => {
  await withBrowserGlobals(({ frames, flush }) => {
    const h = terminalFixture();
    const control = attachTerminalGutter(h.term, h.host, true);
    h.write('prompt');
    flush();
    const gutter = h.host.children.at(-1);
    assert.ok(h.markers.length > 0);
    h.switchBuffer('alternate');
    assert.equal(gutter.hidden, true);
    h.switchBuffer('normal');
    flush();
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
