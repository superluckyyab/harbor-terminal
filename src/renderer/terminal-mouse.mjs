// Terminal mouse prefs: opt-in copy-on-select / right|middle paste /
// hide-pointer-while-typing. Defaults all off; stored as booleans only —
// never clipboard content.

export const MOUSE_PREFS_KEY = 'harbor.terminalMouse.v1';
export const MOUSE_PREFS = Object.freeze(['copyOnSelect', 'pasteOnRight', 'pasteOnMiddle', 'hideWhileTyping']);

export function parseMousePrefs(raw) {
  let parsed;
  try { parsed = JSON.parse(raw); } catch { /* keep defaults */ }
  return Object.fromEntries(MOUSE_PREFS.map((k) => [k, parsed?.[k] === true]));
}
