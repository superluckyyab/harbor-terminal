// Workspace save/restore serialization — pure, dependency-free.
//
// Only a strict whitelist of session types and per-type fields may cross
// the boundary: no credentials, commands, output, or arbitrary keys can be
// serialized because objects are rebuilt field-by-field. Restoring never
// happens automatically — this module produces and parses descriptors only.

export const WORKSPACE_VERSION = 1;
export const MAX_WORKSPACE_TABS = 15; // bottom shell is reserved, not saved
export const MAX_WORKSPACE_BYTES = 16 * 1024;
export const WORKSPACE_STORAGE_KEY = 'harbor.workspace.v1';

const MAX_TITLE = 64;
const SHELL_SET = new Set(['auto', 'zsh', 'bash', 'sh', 'powershell', 'cmd']);
const MAX_FIELD = 255;
const MAX_HOST = 255;
const CONTROL_RE = /[\x00-\x1f\x7f]/;

// Per-type request fields that may be serialized. Tunnels are excluded by
// omission (a restore must never rebind a loopback listener).
const FIELDS = {
  local: ['shell', 'terminalType', 'encoding', 'system'],
  ssh: ['host', 'user', 'port', 'jumpHost', 'jumpUser', 'jumpPort', 'sshClient', 'terminalType', 'encoding', 'system'],
  sftp: ['host', 'user', 'port', 'terminalType', 'encoding', 'system'],
  tcp: ['host', 'port', 'encoding', 'system'],
  telnet: ['host', 'port', 'terminalType', 'encoding', 'system'],
  serial: ['path', 'baudRate', 'dataBits', 'stopBits', 'parity', 'flow', 'encoding', 'system'],
  tmux: ['tmuxName', 'tmuxAction', 'terminalType', 'encoding', 'system'],
};
const TYPES = new Set(Object.keys(FIELDS));

// Prefs may only be these booleans.
const PREFS = ['hideLeft', 'hideRight', 'hideBottom', 'focusMode'];
// Finite named tab-color palette — mirrors renderer/app.js TAB_COLORS.
// Cosmetic only; never part of the session request's protocol fields.
const TAB_COLORS = new Set(['red', 'orange', 'yellow', 'green', 'blue', 'purple', 'pink']);

// Terminal enums are validated against the same shared list main uses —
// an invalid stored enum fails the parse rather than being reinterpreted.
import terminalSettings from '../core/terminal/settings.cjs';
const TERM_SET = new Set(terminalSettings.TERMINAL_TYPES);
const SYS_SET = new Set(terminalSettings.SYSTEMS);
const ENC_SET = new Set(terminalSettings.ENCODINGS);

function fail(msg) { throw new Error(`workspace: ${msg}`); }

function cleanStr(v, what, max = MAX_FIELD) {
  if (typeof v !== 'string' || v.length === 0 || v.length > max || CONTROL_RE.test(v)) {
    fail(`${what} must be 1..${max} chars without control characters`);
  }
  return v;
}

function cleanPort(v, what) {
  if (v === undefined || v === null || v === '') return undefined;
  const s = String(v);
  if (!/^[0-9]{1,5}$/.test(s) || Number(s) < 1 || Number(s) > 65535) {
    fail(`${what} must be a port 1..65535`);
  }
  return s;
}

// Build one sanitized tab record from a live session's request+title.
function buildTab(request, title, color) {
  if (request === null || typeof request !== 'object' || Array.isArray(request)) {
    fail('tab request must be an object');
  }
  if (!TYPES.has(request.type)) fail(`unsupported session type ${JSON.stringify(request.type)}`);
  const req = { type: request.type };
  for (const f of FIELDS[request.type]) {
    const v = request[f];
    if (v === undefined || v === null || v === '') continue;
    req[f] = f === 'port' ? cleanPort(v, `port`)
      : f === 'baudRate' ? (() => {
        const s = String(v);
        if (!/^[0-9]{1,7}$/.test(s)) fail('baudRate must be numeric');
        return s;
      })()
      : f === 'terminalType' ? (() => {
        const v2 = cleanStr(v, f);
        if (!TERM_SET.has(v2)) fail(`terminalType must be a known TERM name`);
        return v2;
      })()
      : f === 'encoding' ? (() => {
        const v2 = cleanStr(v, f);
        if (!ENC_SET.has(v2)) fail(`encoding must be a supported charset name`);
        return v2;
      })()
      : f === 'shell' ? (() => {
        const v2 = cleanStr(v, f);
        if (!SHELL_SET.has(v2)) fail(`shell must be a known shell name`);
        return v2;
      })()
      : f === 'sshClient' ? (() => {
        const v2 = cleanStr(v, f);
        if (!['builtin', 'openssh'].includes(v2)) fail(`sshClient must be 'builtin' or 'openssh'`);
        return v2;
      })()
      : f === 'system' ? (() => {
        const v2 = cleanStr(v, f);
        if (!SYS_SET.has(v2)) fail(`system must be a known system name`);
        return v2;
      })()
      : cleanStr(v, f, f === 'host' ? MAX_HOST : MAX_FIELD);
  }
  // Required fields per type.
  if (['ssh', 'sftp', 'tcp', 'telnet'].includes(request.type) && !req.host) {
    fail(`${request.type} requires a host`);
  }
  // TCP has no default port (telnet falls back to 23) — a persisted record
  // without a port is malformed.
  if (request.type === 'tcp' && !req.port) fail('tcp requires a port');
  if (request.type === 'serial' && !req.path) fail('serial requires a path');
  if (request.type === 'tmux') {
    if (!req.tmuxName || !/^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/.test(req.tmuxName)) {
      fail('tmux requires a valid session name');
    }
    // Restore must never create a tmux session — a create-or-attach
    // descriptor is persisted as plain attach.
    req.tmuxAction = 'attach';
  }
  const t = { type: req.type, request: req };
  t.title = tabTitle(req, title);
  if (color !== undefined && color !== null) {
    if (typeof color !== 'string' || !TAB_COLORS.has(color)) {
      fail('tab color must be a named palette color');
    }
    t.color = color;
  }
  return t;
}

// A display title is cosmetic — a malformed or overlong value must not
// fail the whole save, so fall back to a bounded host/type label. A
// non-string title in persisted input is rejected outright.
function tabTitle(req, title) {
  const fallback = String(req.host ?? req.path ?? req.type).slice(0, MAX_TITLE) || 'tab';
  if (title === undefined || title === null || title === '') {
    return cleanStr(fallback, 'title', MAX_TITLE);
  }
  if (typeof title !== 'string') fail('title must be a string');
  const v = title.trim().slice(0, MAX_TITLE);
  if (v.length === 0 || CONTROL_RE.test(v)) return cleanStr(fallback, 'title', MAX_TITLE);
  return v;
}

// Serialize a workspace: { tabs:[{request,title}], active, secondary, prefs }
// → bounded JSON string. Throws on anything outside the whitelist.
export function buildWorkspace({ tabs, active = null, secondary = null, direction = 'columns', prefs = {} }) {
  if (!Array.isArray(tabs)) fail('tabs must be an array');
  if (tabs.length > MAX_WORKSPACE_TABS) fail(`more than ${MAX_WORKSPACE_TABS} tabs`);
  const recs = tabs.map((t) => buildTab(t.request, t.title, t.color));
  const idx = (v, what) => {
    if (v === null || v === undefined) return null;
    if (!Number.isInteger(v) || v < 0 || v >= recs.length) fail(`${what} index out of range`);
    return v;
  };
  if (direction !== 'columns' && direction !== 'rows') {
    fail(`direction must be 'columns' or 'rows'`);
  }
  const layout = {
    active: idx(active, 'active'),
    secondary: idx(secondary, 'secondary'),
    direction,
  };
  if (layout.active !== null && layout.secondary !== null && layout.active === layout.secondary) {
    fail('active and secondary must be distinct');
  }
  const p = {};
  for (const k of PREFS) {
    if (prefs[k] !== undefined) {
      if (typeof prefs[k] !== 'boolean') fail(`pref ${k} must be boolean`);
      p[k] = prefs[k];
    }
  }
  const json = JSON.stringify({
    version: WORKSPACE_VERSION,
    savedAt: Date.now(),
    tabs: recs,
    layout,
    prefs: p,
  });
  if (new TextEncoder().encode(json).length > MAX_WORKSPACE_BYTES) fail('snapshot too large');
  return json;
}

// Parse and strictly validate a workspace JSON string back into sanitized
// records. Everything is rebuilt from whitelists — unexpected keys (incl.
// __proto__/constructor) can never reach the result.
export function parseWorkspace(json) {
  if (typeof json !== 'string' || json.length === 0) fail('empty snapshot');
  if (new TextEncoder().encode(json).length > MAX_WORKSPACE_BYTES) fail('snapshot too large');
  let data;
  try { data = JSON.parse(json); } catch { fail('not valid JSON'); }
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    fail('snapshot must be an object');
  }
  if (data.version !== WORKSPACE_VERSION) fail(`unsupported version ${JSON.stringify(data.version)}`);
  if (!Array.isArray(data.tabs)) fail('missing tabs array');
  if (data.tabs.length > MAX_WORKSPACE_TABS) fail(`more than ${MAX_WORKSPACE_TABS} tabs`);
  const recs = data.tabs.map((t) => {
    if (t === null || typeof t !== 'object' || Array.isArray(t)) fail('tab must be an object');
    return buildTab(t.request, t.title, t.color);
  });
  const lay = data.layout && typeof data.layout === 'object' ? data.layout : {};
  const idx = (v, what) => {
    if (v === null || v === undefined) return null;
    if (!Number.isInteger(v) || v < 0 || v >= recs.length) fail(`${what} index out of range`);
    return v;
  };
  if (lay.direction !== undefined && lay.direction !== 'columns' && lay.direction !== 'rows') {
    fail(`direction must be 'columns' or 'rows'`);
  }
  const layout = {
    active: idx(lay.active, 'active'),
    secondary: idx(lay.secondary, 'secondary'),
    direction: lay.direction === 'rows' ? 'rows' : 'columns', // v1 saves default
  };
  if (layout.active !== null && layout.secondary !== null && layout.active === layout.secondary) {
    fail('active and secondary must be distinct');
  }
  const prefs = {};
  const src = data.prefs && typeof data.prefs === 'object' ? data.prefs : {};
  for (const k of PREFS) {
    if (src[k] !== undefined) {
      if (typeof src[k] !== 'boolean') fail(`pref ${k} must be boolean`);
      prefs[k] = src[k];
    }
  }
  return { version: WORKSPACE_VERSION, tabs: recs, layout, prefs };
}
