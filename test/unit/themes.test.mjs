import test from 'node:test';
import assert from 'node:assert/strict';
import { THEMES, DEFAULT_THEME, resolveThemeKey, THEME_STORAGE_KEY } from '../../src/renderer/themes.mjs';

test('theme key enum: only exact keys accepted, malformed falls back', () => {
  for (const v of [null, undefined, 42, '', 'darkness', '__proto__', 'constructor', 'Dark', { k: 1 }]) {
    assert.equal(resolveThemeKey(v), DEFAULT_THEME);
  }
  for (const k of Object.keys(THEMES)) assert.equal(resolveThemeKey(k), k);
});

test('every theme supplies the full var + terminal surface', () => {
  const needVars = ['bg', 'dock', 'bar', 'bar2', 'border', 'text', 'muted',
    'accent', 'accent-text', 'warn', 'warn-bg', 'sel-bg', 'sel-text',
    'input-bg', 'input-border', 'input-text', 'blue', 'pink', 'green', 'yellow', 'danger', 'shadow'];
  const needTerm = ['background', 'foreground', 'cursor', 'selectionBackground',
    'black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white',
    'brightBlack', 'brightRed', 'brightGreen', 'brightYellow', 'brightBlue',
    'brightMagenta', 'brightCyan', 'brightWhite'];
  for (const [k, t] of Object.entries(THEMES)) {
    for (const v of needVars) assert.ok(t.vars[v], `${k} missing --${v}`);
    for (const v of needTerm) assert.ok(t.term[v], `${k} missing term ${v}`);
    for (const v of Object.values(t.vars)) assert.match(v, /^#[0-9a-f]{3,8}$|^rgba?\(/i, `${k} var not a color: ${v}`);
  }
  assert.equal(Object.keys(THEMES).length, 3);
  assert.ok(THEME_STORAGE_KEY);
});
