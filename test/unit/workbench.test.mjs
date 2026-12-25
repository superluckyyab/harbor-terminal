// Pure workbench helpers: dock-size sanitize, edge bounds, font zoom
// shortcut classification, font size normalization.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cleanDockSizes, cleanDockTabs, dockBounds, fontShortcut, normalizeFontSize, nextDuplicateTitle,
  DEFAULT_FONT_SIZE,
} from '../../src/renderer/workbench.mjs';

const key = (over) => ({ isComposing: false, altKey: false, metaKey: false,
  ctrlKey: false, shiftKey: false, getModifierState: () => false, ...over });

test('fontShortcut: Cmd(mac)/Ctrl +/- /0 accepted; wrong combos rejected', () => {
  assert.equal(fontShortcut(key({ key: '=', metaKey: true }), true), 'zoomIn');
  assert.equal(fontShortcut(key({ key: '+', metaKey: true, shiftKey: true }), true), 'zoomIn');
  assert.equal(fontShortcut(key({ code: 'NumpadAdd', metaKey: true, key: '+' }), true), 'zoomIn');
  assert.equal(fontShortcut(key({ key: '-', metaKey: true }), true), 'zoomOut');
  assert.equal(fontShortcut(key({ code: 'NumpadSubtract', ctrlKey: true, key: '-' }), false), 'zoomOut');
  assert.equal(fontShortcut(key({ key: '0', metaKey: true }), true), 'zoomReset');
  assert.equal(fontShortcut(key({ code: 'Numpad0', ctrlKey: true, key: '0' }), false), 'zoomReset');
  // Ctrl works on mac too; meta does not on win.
  assert.equal(fontShortcut(key({ key: '=', ctrlKey: true }), true), 'zoomIn');
  assert.equal(fontShortcut(key({ key: '=', metaKey: true }), false), null);
  // Alt / AltGraph / dual modifiers / IME / bare key all rejected.
  assert.equal(fontShortcut(key({ key: '=', metaKey: true, altKey: true }), true), null);
  assert.equal(fontShortcut(key({ key: '=', metaKey: true,
    getModifierState: (k) => k === 'AltGraph' }), true), null);
  assert.equal(fontShortcut(key({ key: '=', metaKey: true, ctrlKey: true }), true), null);
  assert.equal(fontShortcut(key({ key: '=', metaKey: true, isComposing: true }), true), null);
  assert.equal(fontShortcut(key({ key: '=' }), true), null);
  assert.equal(fontShortcut(key({ key: 'x', metaKey: true }), true), null);
  // shift+'-' (i.e. '_') must not zoom out
  assert.equal(fontShortcut(key({ key: '-', metaKey: true, shiftKey: true }), true), null);
  assert.equal(fontShortcut(key({ key: '0', metaKey: true, shiftKey: true }), true), null);
});

test('cleanDockSizes: object only, integer px, per-edge bounds, unknown dropped', () => {
  assert.deepEqual(cleanDockSizes(null), {});
  assert.deepEqual(cleanDockSizes('x'), {});
  assert.deepEqual(cleanDockSizes({ left: 200, lower: 120, right: 96, bottom: 90, evil: 500 }), { left: 200, lower: 120, bottom: 90 });
  assert.deepEqual(cleanDockSizes({ left: 95.5, right: 95, bottom: 79, other: 1 }), {});
  assert.deepEqual(cleanDockSizes({ left: 2000 }), {});
  // Short-viewport floor: 80 is a legitimate stored bottom size.
  assert.deepEqual(cleanDockSizes({ bottom: 80 }), { bottom: 80 });
  assert.deepEqual(cleanDockSizes({ bottom: 79 }), {});
});

test('cleanDockTabs: pair allowlist with safe defaults', () => {
  assert.deepEqual(cleanDockTabs(null), { left: 'explorer', right: 'session' });
  assert.deepEqual(cleanDockTabs({ left: 'filer', right: 'outline', extra: 'x' }), { left: 'explorer', right: 'outline' });
  assert.deepEqual(cleanDockTabs({ left: 'explorer', right: 'agent' }), { left: 'explorer', right: 'agent' });
  assert.deepEqual(cleanDockTabs({ left: 'outline', right: 'filer' }), { left: 'explorer', right: 'session' });
  assert.deepEqual(cleanDockTabs('filer'), { left: 'explorer', right: 'session' });
});

test('dockBounds: side/bottom clamps vs compact + modal bars', () => {
  // 1024x566: side max = 512-112=400; bottom max = min(311, 566-124=442) = 311
  assert.deepEqual(dockBounds('left', { width: 1024, height: 566, compact: false, modem: false }), [248, 400]);
  assert.deepEqual(dockBounds('left', { width: 680, height: 500, compact: true, modem: false }), [248, 248]);
  assert.deepEqual(dockBounds('lower', { sideHeight: 301 }), [76, 220]);
  assert.deepEqual(dockBounds('lower', { sideHeight: 125 }), [60, 60]);
  assert.deepEqual(dockBounds('bottom', { width: 1024, height: 566, compact: false, modem: false }), [112, 311]);
  // At 300px, the 180px ZMODEM reserve limits the dock to 120px (below the 165px percentage cap).
  assert.deepEqual(dockBounds('bottom', { width: 640, height: 300, compact: true, modem: true }), [112, 120]);
  // Short viewport (<=390px stack): bottom floor drops to 80 and the reserve
  // to 133 unless the ZMODEM bar is visible (then 112/180 stand).
  assert.deepEqual(dockBounds('bottom', { width: 640, height: 227, compact: true, modem: false, short: true }), [80, 94]);
  assert.deepEqual(dockBounds('bottom', { width: 640, height: 227, compact: true, modem: true, short: true }), [112, 112]);
});

test('nextDuplicateTitle increments unique copy suffixes without exceeding title limit', () => {
  assert.equal(nextDuplicateTitle('host:22', ['host:22', 'host:22:2']), 'host:22:3');
  assert.equal(nextDuplicateTitle('2001:db8::1', ['2001:db8::1']), '2001:db8::1:2');
  assert.equal(nextDuplicateTitle('x'.repeat(64), []), `${'x'.repeat(62)}:2`);
  assert.equal(nextDuplicateTitle('base', ['base:2']), 'base:3');
});

test('normalizeFontSize: clamp, integers, empty/bad → fallback (never 6)', () => {
  assert.equal(normalizeFontSize(10), 10);
  assert.equal(normalizeFontSize('12'), 12);
  assert.equal(normalizeFontSize('9'), 9);
  assert.equal(normalizeFontSize(100), 32);
  assert.equal(normalizeFontSize(1), 6);
  assert.equal(normalizeFontSize(null), DEFAULT_FONT_SIZE);
  assert.equal(normalizeFontSize(''), DEFAULT_FONT_SIZE);
  assert.equal(normalizeFontSize('abc', 11), 11);
});
