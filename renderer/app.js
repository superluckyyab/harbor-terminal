import { buildWorkspace, parseWorkspace, WORKSPACE_STORAGE_KEY } from './workspace.mjs';
import { cleanLabel, cleanGroup, cleanDescription, metaLabel, metaGroup, metaDescription } from './session-metadata.mjs';
import { THEMES, DEFAULT_THEME, THEME_STORAGE_KEY, resolveThemeKey } from './themes.mjs';
import { entryKindFor, entryCompatible, bindingFingerprint, findBinding, identityFor, createMatcher, ARM_TIMEOUT_MS, SCAN_BOUND } from './onekeys.mjs';
import { initOneKeysUI, openManager, wireManagerControls, askAccountResponses, closeManager, refreshOneKeys, getOneKeys } from './onekeys-ui.mjs';
import terminalSettings from '../terminal-settings.cjs';
import { createQuickBar } from './quickbar-ui.mjs';
import { planSend, runSend, preparePaste, bracketWrap,
  SENDER_MAX_TEXT, SUGGEST_MAX, HISTORY_MAX } from './sender-text.mjs';
import { planSchedule, runScheduledSend, previewPayload } from './scheduled-send.mjs';
import { initAgentDock } from './agent-ui.mjs';
import { needsSendReview, interpretEscapes } from './terminal-text.mjs';
import { createSendTrigger, validateTriggerPattern, TRIGGER_REPLY_MAX } from './send-trigger.mjs';
import { initScreenLockUI } from './screen-lock-ui.mjs';
import { initSshAuth } from './ssh-auth-ui.mjs';
import { attachShellOutline } from './shell-outline.mjs';
import { parseOsc7Hint, parseOsc1337Hint, validRemotePath } from './remote-path.mjs';
import { createTypedCommandRecorder } from './typed-outline.mjs';
import { installDockResizers, fontShortcut, normalizeFontSize, DEFAULT_FONT_SIZE, TERMINAL_FONT_KEY, cleanDockTabs, DOCK_TAB_KEY } from './workbench.mjs';
import { createTransferDock } from './transfer-dock.mjs';
import { MOUSE_PREFS_KEY, MOUSE_PREFS, parseMousePrefs } from './terminal-mouse.mjs';
'use strict';

import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon } from '@xterm/addon-search';
import '@xterm/xterm/css/xterm.css';

const $ = (id) => document.getElementById(id);
const tabsEl = $('tabs');
const bottomTabsEl = $('bottom-tabs');
const areaEl = $('terminal-area');
const bottomAreaEl = $('bottom-area');
const statusEl = $('status');
const protocolEl = $('protocol');
const hostInput = $('host');
const userInput = $('user');
const portInput = $('port');
const deviceEl = $('device');
const baudEl = $('baud');
const plaintextWarning = $('plaintext-warning');
const profileSelect = $('profile-select');
const profileNameInput = $('profile-name');
const searchBar = $('search-bar');
const searchInput = $('search-input');
const splitBtn = $('btn-split');
const modalOverlay = $('modal-overlay');
const emptyState = $('empty-state');
const ctxChip = $('ctx-chip');
const ctxTarget = $('ctx-target');
const reconnectBtn = $('btn-reconnect');
const explorerList = $('explorer-list');
const explorerFilter = $('explorer-filter');
const sessionList = $('session-list');
const sessionFilter = $('session-filter');
const filerBody = $('filer-body');
const filerBox = $('filer-box');
const filerCrumbs = $('filer-crumbs');
const filerUp = $('filer-up');
const filerRefresh = $('filer-refresh');
const tunnelsOverlay = $('tunnels-overlay');
const tunnelList = $('tunnel-list');
const outlineBody = $('outline-body');
const outlineFilter = $('outline-filter');
const senderInput = $('sender-input');
const senderEnter = $('sender-enter');
const senderSend = $('sender-send');
const senderTarget = $('sender-target');
const senderScheduleBtn = $('sender-schedule');
const senderStatusEl = $('sender-status');

const centerTabs = new Map(); // center sessions
const bottomTabs = new Map(); // dedicated bottom shell zone
let activeId = null;
let splitSecondaryId = null;
let splitEnabled = false;
let splitDirection = 'columns'; // 'columns' side-by-side | 'rows' stacked
let bottomActiveId = null;
let senderTargetId = null; // last terminal the user explicitly focused
let workbenchTargetId = null; // last selected terminal, for Outline + Filer
let localFiler = null;      // { rootName, crumbs, atRoot, entries, truncated } or null
let filerMode = 'local';    // 'local' | 'remote'
let remoteFiler = null;     // { sessionId, cwd, crumbs, atRoot, entries, truncated, label, busy, source, hint, hintPaused, hintError } or null
let remoteFollow = false;   // Remote browser follows the selected terminal while the panel is visible
let remoteConnecting = null; // { id, canceled } in-flight connect attempt; prevents loops
let remoteDisconnecting = false; // explicit Disconnect IPC in flight — connect/reconcile gated
let remoteDeferred = false;
let remoteFailedId = null;  // last connect target that failed; retry needs new input
let transferRevision = 0;   // bumped on every transfer-final event
let localSel = null;        // selected entry name (local mode)
let remoteSel = null;       // selected entry name (remote mode)
let localOpBusy = false;    // local mutate in flight
let filerForm = null;       // { action, mode, sel } bound when the form opens

const BAUD_RATES = [110,300,600,1200,2400,4800,9600,14400,19200,38400,57600,115200,128000,230400,256000,460800,921600];
const PROFILE_KEY = 'harbor.profiles';
const MAX_PROFILES = 50;
const MAX_TABS = 16;
const PROTOCOLS = new Set(['local','ssh','sftp','tcp','telnet','serial','tmux']);
const PROFILE_FIELD_MAX = { host: 253, user: 64, port: 5, path: 128, baudRate: 6, jumpHost: 253, jumpUser: 64, jumpPort: 5, tmuxName: 64, tmuxAction: 20, dataBits: 2, stopBits: 2, parity: 5, flow: 9, terminalType: 14, encoding: 12, system: 12, shell: 12, sshClient: 7 };
const PROFILE_FIELDS_BY_PROTOCOL = {
  local: ['shell','terminalType','encoding','system'],
  ssh: ['host','user','port','jumpHost','jumpUser','jumpPort','sshClient','terminalType','encoding','system'],
  sftp: ['host','user','port','terminalType','encoding','system'],
  tcp: ['host','port','encoding','system'],
  telnet: ['host','port','terminalType','encoding','system'],
  serial: ['path','baudRate','dataBits','stopBits','parity','flow','encoding','system'],
  tmux: ['tmuxName','tmuxAction','terminalType','encoding','system'],
};
let quickBar = null; // assigned at init; read by sender/quickbar hooks
let dockResizers = null; // dock-edge grips; cancel() discards a live drag
let agentDock = null;    // Agent review dock; assigned at init, reset() on lock
// One terminal font size for every pane (existing + new), persisted.
let terminalFontSize = (() => {
  try { return normalizeFontSize(localStorage.getItem(TERMINAL_FONT_KEY)); }
  catch { return DEFAULT_FONT_SIZE; }
})();
// Mirrored to a CSS variable so UI surfaces that track the terminal font
// (e.g. the Sender editor) keep the same size without a re-render pass.
document.documentElement.style.setProperty('--term-font-size', `${terminalFontSize}px`);
function setTerminalFontSize(size) {
  const next = normalizeFontSize(size, terminalFontSize);
  if (next === terminalFontSize) return;
  terminalFontSize = next;
  document.documentElement.style.setProperty('--term-font-size', `${next}px`);
  try { localStorage.setItem(TERMINAL_FONT_KEY, String(next)); } catch { /* private mode */ }
  for (const t of [...centerTabs.values(), ...bottomTabs.values()]) {
    if (!t.disposed) t.term.options.fontSize = next;
  }
  layoutPanes();
}
const PASTE_CLIP_MAX = 24 * 1024;
const OPACITY_CHOICES = [100, 95, 90, 80, 70, 60, 50];
let currentOpacity = 100;
function applyWindowOpacity(percent) {
  const v = Number(percent);
  if (!OPACITY_CHOICES.includes(v)) { setStatus('Unsupported opacity value.', true); return; }
  window.harbor.setOpacity(v).then((ok) => {
    if (ok) {
      currentOpacity = v;
      try { localStorage.setItem('harbor.opacity', String(v)); } catch { /* private mode */ }
      setStatus(`Window opacity ${v}%.`);
    } else {
      setStatus('Window opacity is supported on macOS and Windows only.', true);
    }
  }).catch(() => setStatus('Window opacity is supported on macOS and Windows only.', true));
}
const PASTE_BAD_CONTROL_RE = /[\x00-\x08\x0b\x0e-\x1f\x7f-\x9f]/; // eslint-disable-line no-control-regex
const TAB_COLORS = ['red', 'orange', 'yellow', 'green', 'blue', 'purple', 'pink'];
const TAB_COLOR_CHOICES = [['', 'Default'], ...TAB_COLORS.map((c) => [c, c[0].toUpperCase() + c.slice(1)])];

function applyTabColor(t) {
  if (t.color) { t.li.dataset.tabcolor = t.color; }
  else { delete t.li.dataset.tabcolor; }
}

const PROTO_SQ = { local:'sq-green', ssh:'sq-pink', sftp:'sq-pink', tcp:'sq-blue', telnet:'sq-blue', serial:'sq-yellow', tunnel:'sq-pink', tmux:'sq-green' };

function setStatus(message, isError = false) {
  statusEl.textContent = message;
  statusEl.title = message;
  statusEl.classList.toggle('error', isError);
}

// ---------- stacked side-dock panels ----------
const dockTabDefaults = { left: 'explorer', right: 'session' };
let dockTabs = { ...dockTabDefaults };
try {
  dockTabs = cleanDockTabs(JSON.parse(localStorage.getItem(DOCK_TAB_KEY) || 'null'));
} catch { dockTabs = { ...dockTabDefaults }; }

function persistDockTabs() {
  try { localStorage.setItem(DOCK_TAB_KEY, JSON.stringify(dockTabs)); } catch { /* private mode */ }
}

function activateDockPanel(side, panel, { persist = true } = {}) {
  const valid = side === 'left' ? ['explorer', 'filer']
    : side === 'right' ? ['session', 'outline', 'agent'] : [];
  if (!valid.includes(panel)) return;
  dockTabs[side] = panel;
  for (const name of valid) {
    const box = $(`${name}-box`);
    const tab = $(`dock-tab-${name}`);
    const active = name === panel;
    if (box) box.hidden = !active;
    if (tab) {
      tab.classList.toggle('active', active);
      tab.setAttribute('aria-selected', active ? 'true' : 'false');
      tab.tabIndex = active ? 0 : -1;
    }
  }
  if (persist) persistDockTabs();
  // Either upper-tab switch rerenders the Filer surface so a remote drop
  // pin/toolbar can never linger while a different group is shown.
  if (side === 'left') rebuildFiler();
  if (panel === 'outline') rebuildOutline();
  if (panel === 'agent') agentDock?.reload();
}

function initDockTabs() {
  for (const btn of document.querySelectorAll('.panel-tab[data-dock-panel]')) {
    btn.addEventListener('click', () => {
      activateDockPanel(btn.dataset.dockSide, btn.dataset.dockPanel);
    });
    btn.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      e.preventDefault();
      const side = btn.dataset.dockSide;
      const order = side === 'left' ? ['explorer', 'filer'] : ['session', 'outline', 'agent'];
      const step = e.key === 'ArrowRight' ? 1 : -1;
      const next = order[(order.indexOf(dockTabs[side]) + step + order.length) % order.length];
      activateDockPanel(side, next);
      $(`dock-tab-${next}`)?.focus();
    });
  }
  activateDockPanel('left', dockTabs.left, { persist: false });
  activateDockPanel('right', dockTabs.right, { persist: false });
}

// ---------- profiles ----------

function loadProfiles() {
  try {
    const raw = localStorage.getItem(PROFILE_KEY);
    if (!raw) return Object.create(null);
    const parsed = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return Object.create(null);
    }
    const clean = Object.create(null);
    for (const [name, prof] of Object.entries(parsed)) {
      if (Object.keys(clean).length >= MAX_PROFILES) break;
      if (typeof name !== 'string' || name.length === 0 || name.length > 64) continue;
      if (prof === null || typeof prof !== 'object') continue;
      const proto = PROTOCOLS.has(prof.protocol) ? prof.protocol : 'local';
      const entry = Object.assign(Object.create(null), { protocol: proto });
      for (const f of PROFILE_FIELDS_BY_PROTOCOL[proto]) {
        const v = prof[f];
        if (v !== undefined && (typeof v === 'string' || typeof v === 'number')) {
          entry[f] = String(v).slice(0, PROFILE_FIELD_MAX[f] || 256);
        }
      }
      // Saved-profile metadata is independent of protocol; each value is
      // tolerated individually — a malformed one simply drops.
      const meta = { label: metaLabel(prof.label), group: metaGroup(prof.group),
        description: metaDescription(prof.description) };
      for (const [k, v] of Object.entries(meta)) if (v !== undefined) entry[k] = v;
      clean[name] = entry;
    }
    return clean;
  } catch {
    return Object.create(null);
  }
}

function storeProfiles(profiles) {
  try {
    localStorage.setItem(PROFILE_KEY, JSON.stringify(profiles));
    return true;
  } catch (err) {
    setStatus(`Could not save profile: ${err.message}`, true);
    return false;
  }
}

function refreshProfileSelect() {
  const profiles = loadProfiles();
  profileSelect.innerHTML = '';
  const empty = document.createElement('option');
  empty.value = '';
  empty.textContent = '— saved connections —';
  profileSelect.appendChild(empty);
  for (const name of Object.keys(profiles).sort()) {
    const opt = document.createElement('option');
    opt.value = name;
    opt.textContent = name;
    profileSelect.appendChild(opt);
  }
  renderSessionDock();
}

function currentFormProfile() {
  const proto = PROTOCOLS.has(protocolEl.value) ? protocolEl.value : 'local';
  const prof = Object.assign(Object.create(null), { protocol: proto });
  const formValues = {
    host: hostInput.value.trim(),
    user: userInput.value.trim(),
    port: portInput.value.trim(),
    path: deviceEl.value,
    baudRate: baudEl.value,
    jumpHost: $('jump-host').value.trim(),
    jumpUser: $('jump-user').value.trim(),
    jumpPort: $('jump-port').value.trim(),
    tmuxName: $('tmux-name').value.trim(),
    tmuxAction: $('tmux-action').value,
    dataBits: $('ser-db').value,
    stopBits: $('ser-sb').value,
    parity: $('ser-par').value,
    flow: $('ser-flow').value,
    terminalType: $('f-term').value,
    encoding: $('f-encoding').value,
    system: $('f-system').value,
    shell: $('f-shell').value,
    sshClient: $('ssh-client').value,
  };
  for (const f of PROFILE_FIELDS_BY_PROTOCOL[proto]) {
    if (formValues[f]) prof[f] = formValues[f];
  }
  const label = cleanLabel($('f-label').value);
  const group = cleanGroup($('f-group').value);
  const description = cleanDescription($('f-desc').value);
  if (label) prof.label = label;
  if (group) prof.group = group;
  if (description) prof.description = description;
  return prof;
}

// Rebuild the New Session OneKey dropdown for the current protocol: SSH
// endpoints list SSH presets, tcp/telnet/serial list Account presets,
// everything else has no OneKey. Manual selection is for the next
// connection only; persistent bindings live in the Manager.
function refreshOneKeySelect() {
  const sel = $('f-onekey');
  const kind = entryKindFor(protocolEl.value);
  const prev = sel.value;
  sel.innerHTML = '';
  const none = document.createElement('option');
  none.value = '';
  none.textContent = '(none)';
  sel.appendChild(none);
  if (kind) {
    for (const e of getOneKeys().entries) {
      if (e.kind !== kind) continue;
      const opt = document.createElement('option');
      opt.value = e.id;
      opt.textContent = e.name;
      sel.appendChild(opt);
    }
  }
  sel.value = prev;
  if (sel.selectedIndex < 0) sel.value = '';
  sel.title = kind === 'ssh'
    ? 'An SSH OneKey can auto-answer password and keyboard-interactive prompts for the built-in SSH client only.'
    : '';
}

// A OneKey selection applied automatically from a stored binding is tracked
// here; manual choices clear the marker so they apply to the next connection
// as the user visibly picked.
let autoBoundId = null;
let loadedProfileName = '';
let manualOneKey = false;
// Endpoint tuple captured when an SSH OneKey (bound or manual) is applied —
// any endpoint change must detach the preset before it can carry credentials.
let sshOneKeyTarget = null;
function sshOneKeyEndpoint() {
  return JSON.stringify([hostInput.value.trim(), portInput.value.trim(),
    userInput.value.trim(), $('jump-host').value.trim(),
    $('jump-port').value.trim(), $('jump-user').value.trim(),
    $('ssh-client').value]);
}

function currentFingerprint(profileName) {
  return bindingFingerprint(profileName || '', protocolEl.value, {
    host: hostInput.value, port: portInput.value, path: deviceEl.value,
    jumpHost: $('jump-host').value, jumpPort: $('jump-port').value,
  });
}

// After a profile is applied, resolve any exact-fingerprint OneKey binding
// and pre-select it in the dropdown (manual override stays possible).
function applyBoundOneKey(profileName) {
  refreshOneKeySelect();
  loadedProfileName = profileName || '';
  manualOneKey = false;
  const fp = loadedProfileName ? currentFingerprint(loadedProfileName) : null;
  const bound = fp ? findBinding(getOneKeys(), fp) : null;
  autoBoundId = bound;
  $('f-onekey').value = bound || '';
  sshOneKeyTarget = $('f-onekey').value ? sshOneKeyEndpoint() : null;
}

// Endpoint edits (host/port/device/jump/protocol) detach an automatically
// applied binding — a bound reply must never leak to a different endpoint.
// A manually picked preset is untouched.
function syncAutoBinding() {
  // SSH presets may carry saved credentials — an endpoint change detaches
  // even a manual selection rather than let it follow a different host.
  if (protocolEl.value === 'ssh' && $('f-onekey').value
      && sshOneKeyTarget !== sshOneKeyEndpoint()) {
    $('f-onekey').value = '';
    autoBoundId = null;
    sshOneKeyTarget = null;
    manualOneKey = true;
    return;
  }
  if (autoBoundId === null) return;
  const fp = currentFingerprint(loadedProfileName);
  const bound = fp ? findBinding(getOneKeys(), fp) : null;
  if (bound !== autoBoundId) {
    autoBoundId = null;
    sshOneKeyTarget = null;
    $('f-onekey').value = '';
  }
}

function applyProfile(prof, name = '') {
  setProtocol(prof.protocol);
  hostInput.value = prof.host || '';
  userInput.value = prof.user || '';
  portInput.value = prof.port || '';
  if (prof.path) {
    if (![...deviceEl.options].some((o) => o.value === prof.path)) {
      const opt = document.createElement('option');
      opt.value = prof.path;
      opt.textContent = `${prof.path} (saved)`;
      deviceEl.appendChild(opt);
    }
    deviceEl.value = prof.path;
  } else {
    deviceEl.value = '';
  }
  baudEl.value = BAUD_RATES.includes(Number(prof.baudRate)) ? prof.baudRate : '9600';
  $('jump-host').value = prof.jumpHost || '';
  $('jump-user').value = prof.jumpUser || '';
  $('jump-port').value = prof.jumpPort || '';
  $('tmux-name').value = prof.tmuxName || '';
  $('tmux-action').value = ['attach','create-or-attach'].includes(prof.tmuxAction) ? prof.tmuxAction : 'attach';
  // Explicit defaults for legacy profiles that predate these fields —
  // an omitted value must reset the control, never leave a stale one.
  $('ser-db').value = ['8','7','6','5'].includes(prof.dataBits) ? prof.dataBits : '8';
  $('ser-sb').value = ['1','2'].includes(prof.stopBits) ? prof.stopBits : '1';
  $('ser-par').value = ['none','even','odd'].includes(prof.parity) ? prof.parity : 'none';
  $('ser-flow').value = ['none','hardware','software'].includes(prof.flow) ? prof.flow : 'none';
  $('f-term').value = terminalSettings.TERMINAL_TYPES.includes(prof.terminalType)
    ? prof.terminalType : terminalSettings.DEFAULT_TERMINAL_TYPE;
  $('f-encoding').value = terminalSettings.ENCODINGS.includes(prof.encoding)
    ? prof.encoding : terminalSettings.DEFAULT_ENCODING;
  $('f-system').value = terminalSettings.SYSTEMS.includes(prof.system)
    ? prof.system : terminalSettings.DEFAULT_SYSTEM;
  {
    const allowed = new Set([...$('f-shell').options].map((o) => o.value));
    $('f-shell').value = allowed.has(prof.shell) ? prof.shell : 'auto';
  }
  // Built-in is the default for fresh SSH profiles; a saved legacy profile
  // that predates the field stays on System OpenSSH so its behavior and
  // config/known_hosts usage don't change under it.
  $('ssh-client').value = prof.sshClient === 'openssh' || (name && !prof.sshClient)
    ? 'openssh' : 'builtin';
  // In-schema but unsupported here: keep it visible+selected as a flagged
  // option; buildRequest refuses it inline until the user picks another.
  const platform2 = window.harbor.isMac ? 'darwin' : 'win32';
  unsupportedEncodingChoice =
    terminalSettings.ENCODINGS.includes(prof.encoding)
    && prof.encoding !== terminalSettings.DEFAULT_ENCODING
    && !terminalSettings.supportsLegacyEncoding(prof.protocol, platform2, $('ssh-client').value)
      ? prof.encoding : null;
  rebuildEncodingOptions(prof.protocol);
  $('f-encoding').value = unsupportedEncodingChoice
    || (terminalSettings.ENCODINGS.includes(prof.encoding)
      ? prof.encoding : terminalSettings.DEFAULT_ENCODING);
  $('f-label').value = prof.label || '';
  $('f-group').value = prof.group || '';
  $('f-desc').value = prof.description || '';
  applyBoundOneKey(name);
}

// ---------- form / modal ----------

// A loaded profile may carry an encoding that is valid in the schema but
// unsupported for the active protocol+platform (e.g. a legacy charset on
// ConPTY/SFTP). It stays visible as a dedicated flagged option so the user
// sees what the profile says rather than silently losing it; switching
// protocol clears it, and Connect refuses it inline until changed.
let unsupportedEncodingChoice = null;

// Rebuild the Encoding select for the active protocol: legacy encodings
// only appear where the platform can actually transcode the byte stream.
function rebuildEncodingOptions(proto) {
  const sel = $('f-encoding');
  const prev = sel.value;
  const platform = window.harbor.isMac ? 'darwin' : 'win32';
  sel.innerHTML = '';
  const sshClient = proto === 'ssh' ? $('ssh-client').value : undefined;
  for (const enc of terminalSettings.ENCODINGS) {
    if (enc !== 'utf8' && !terminalSettings.supportsLegacyEncoding(proto, platform, sshClient)) continue;
    const o = document.createElement('option');
    o.value = enc; o.textContent = enc === 'utf8' ? 'UTF-8' : enc;
    sel.appendChild(o);
  }
  if (unsupportedEncodingChoice
    && ![...sel.options].some((o) => o.value === unsupportedEncodingChoice)) {
    const o = document.createElement('option');
    o.value = unsupportedEncodingChoice;
    o.textContent = `${unsupportedEncodingChoice} (unsupported for this session)`;
    o.dataset.unsupported = '1';
    sel.appendChild(o);
  }
  sel.value = terminalSettings.ENCODINGS.includes(prev) && [...sel.options].some((o) => o.value === prev)
    ? prev : terminalSettings.DEFAULT_ENCODING;
}

function applyProtocolVisibility() {
  const proto = protocolEl.value;
  const isSerial = proto === 'serial';
  const isLocal = proto === 'local';
  const isTmux = proto === 'tmux';
  const hidesNet = isSerial || isLocal || isTmux;
  for (const el of document.querySelectorAll('.field[data-for]')) {
    const f = el.dataset.for;
    el.hidden =
      (hidesNet && (f === 'host' || f === 'user' || f === 'port')) ||
      (!isSerial && (f === 'device' || f === 'baud')) ||
      ((proto === 'tcp' || proto === 'telnet') && f === 'user') ||
      (f === 'onekey' && entryKindFor(proto) === null) ||
      (f === 'shell' && proto !== 'local') ||
      (f === 'term' && !terminalSettings.TERM_PROTOCOLS.has(proto)) ||
      (f === 'encoding' && proto === 'sftp') ||
      (f === 'sshclient' && proto !== 'ssh');
  }
  $('ssh-client-note').hidden = proto !== 'ssh';
  // Encoding options: PTY kinds only expose legacy encodings where the
  // platform can deliver raw bytes (ConPTY is UTF-8 only); tcp/telnet/
  // serial byte transports always offer the full list. Rebuilt per
  // protocol so a saved-but-unsupported choice can't hide in the select.
  rebuildEncodingOptions(proto);
  plaintextWarning.hidden = !(proto === 'tcp' || proto === 'telnet');
  portInput.placeholder = proto === 'telnet' ? '23' : proto === 'tcp' ? 'required' : '22';
  $('jump-row').hidden = proto !== 'ssh';
  $('jump-row2').hidden = proto !== 'ssh';
  $('tmux-row').hidden = !isTmux;
  $('serial-opts').hidden = !isSerial;
  refreshOneKeySelect();
}

// protocolEl remains the single state seam — the visible radio groups and
// any programmatic profile/restore writes all funnel through here.
function setProtocol(v) {
  const val = PROTOCOLS.has(v) ? v : 'local';
  if (protocolEl.value !== val) {
    autoBoundId = null;
    sshOneKeyTarget = null;
    manualOneKey = false;
    unsupportedEncodingChoice = null;
    $('f-onekey').value = '';
  }
  protocolEl.value = val;
  const r = document.querySelector(`input[name="proto"][value="${val}"]`);
  if (r) r.checked = true;
  // Shell choices are fixed per platform — built-in paths only. Idempotent:
// this helper is re-invoked whenever form fields reset.
function populateShellOptions() {
  const shellSel = $('f-shell');
  if (shellSel.options.length > 0) return;
  const opts = window.harbor.isMac
    ? [['auto', 'Auto'], ['zsh', 'zsh'], ['bash', 'bash'], ['sh', 'sh']]
    : [['auto', 'Auto'], ['powershell', 'PowerShell'], ['cmd', 'cmd']];
  for (const [v, l] of opts) {
    const o = document.createElement('option');
    o.value = v; o.textContent = l;
    shellSel.appendChild(o);
  }
}
populateShellOptions();
applyProtocolVisibility();
  // Serial and tmux controls live on the Connection page — surface them.
  if (modalOverlay.open && (val === 'serial' || val === 'tmux')) switchNsPage('connection');
}

for (const r of document.querySelectorAll('#connect-form input[name="proto"]')) {
  r.addEventListener('change', () => {
    if (!r.checked) return;
    switchNsPage('session');
    setProtocol(r.value);
    hideConnectError();
  });
}

// Endpoint edits detach an automatically applied OneKey binding (manual
// picks are untouched); re-checked again at submit inside buildRequest.
for (const el2 of [hostInput, portInput, deviceEl, userInput,
                   $('jump-host'), $('jump-port'), $('jump-user'), $('tmux-name')]) {
  el2.addEventListener('input', syncAutoBinding);
  el2.addEventListener('change', syncAutoBinding);
}
$('ssh-client').addEventListener('change', syncAutoBinding);
// Switching the SSH client changes which encodings the transport can
// transcode; flag a now-unsupported saved choice instead of silently
// switching it (buildRequest refuses it inline).
$('ssh-client').addEventListener('change', () => {
  const cur = $('f-encoding').value;
  const platform4 = window.harbor.isMac ? 'darwin' : 'win32';
  if (protocolEl.value === 'ssh'
    && cur !== terminalSettings.DEFAULT_ENCODING
    && terminalSettings.ENCODINGS.includes(cur)
    && !terminalSettings.supportsLegacyEncoding('ssh', platform4, $('ssh-client').value)) {
    unsupportedEncodingChoice = cur;
  } else if (protocolEl.value === 'ssh' && unsupportedEncodingChoice
    && terminalSettings.supportsLegacyEncoding('ssh', platform4, $('ssh-client').value)) {
    unsupportedEncodingChoice = null;
  }
  rebuildEncodingOptions('ssh');
});
$('f-onekey').addEventListener('change', () => {
  autoBoundId = null;
  manualOneKey = true;
  sshOneKeyTarget = $('f-onekey').value ? sshOneKeyEndpoint() : null;
});

// ---------- tunnels dialog ----------

let tunnelsOpener = null;
function openTunnels(opener) {
  tunnelsOpener = opener || document.activeElement;
  tunnelsOverlay.hidden = false;
  rebuildTunnelList();
  $('tun-host').focus();
}

function closeTunnels() {
  tunnelsOverlay.hidden = true;
  if (tunnelsOpener && tunnelsOpener.focus) {
    try { tunnelsOpener.focus(); } catch { /* gone */ }
    tunnelsOpener = null;
  }
}

function tunnelStateText(t) {
  if (t.exited) return 'Exited';
  if (!t.sessionReady) return 'Starting';
  return 'SSH process running — check terminal output for auth/errors';
}

function rebuildTunnelList() {
  tunnelList.innerHTML = '';
  const tunnels = [...centerTabs.entries()].filter(
    ([, t]) => t.kind === 'tunnel' && !t.disposed);
  if (tunnels.length === 0) {
    const li = document.createElement('li');
    li.className = 'quiet';
    li.textContent = 'No forwards';
    tunnelList.appendChild(li);
    return;
  }
  for (const [id, t] of tunnels) {
    const li = document.createElement('li');
    const label = document.createElement('span');
    label.className = 'tunnel-label';
    label.textContent = `${t.nameSpan.textContent} — ${tunnelStateText(t)}`;
    const sel = document.createElement('button');
    sel.type = 'button';
    sel.className = 'pt-btn';
    sel.textContent = 'Select';
    sel.addEventListener('click', () => { selectTab(id); closeTunnels(); });
    if (t.exited) {
      // The ssh process is already dead; the row only needs dismissal, not
      // a stop call that would fail against the gone process.
      const dismiss = document.createElement('button');
      dismiss.type = 'button';
      dismiss.className = 'pt-btn';
      dismiss.textContent = 'Dismiss';
      dismiss.addEventListener('click', () => { disposeTab(id); rebuildTunnelList(); });
      li.append(label, sel, dismiss);
    } else {
      const stop = document.createElement('button');
      stop.type = 'button';
      stop.className = 'pt-btn btn-danger';
      stop.textContent = 'Stop';
      stop.addEventListener('click', async () => {
        try {
          const ok = await window.harbor.close(id);
          if (ok) { disposeTab(id); rebuildTunnelList(); }
          else setStatus('Tunnel is already gone.', true);
        } catch (err) { setStatus(`Stop failed: ${err.message}`, true); }
      });
      li.append(label, sel, stop);
    }
    tunnelList.appendChild(li);
  }
}

let modalOpener = null;
function focusModalDefault() {
  const hostField = document.querySelector('.field[data-for="host"]');
  if (hostField && !hostField.hidden) hostInput.focus();
  else modalOverlay.querySelector('input[name="proto"]:checked')?.focus();
}
function openModal(opener, profileSelection = null) {
  if (modalOverlay.open) return;
  modalOpener = opener || document.activeElement;
  hideConnectError();
  switchNsPage('session');
  modalOverlay.showModal();
  if (profileSelection) {
    applyProfile(profileSelection.prof, profileSelection.name);
    profileNameInput.value = profileSelection.name;
    profileSelect.value = profileSelection.name;
  } else {
    applyProfile({ protocol: 'ssh' }); // Fresh dialog never reuses the last endpoint.
    profileNameInput.value = '';
    profileSelect.value = '';
  }
  focusModalDefault();
}

function closeModal() {
  if (modalOverlay.open) modalOverlay.close();
  if (modalOpener && modalOpener.focus) {
    try { modalOpener.focus(); } catch { /* gone */ }
    modalOpener = null;
  }
}

function switchNsPage(page) {
  for (const b of document.querySelectorAll('.ns-navbtn')) {
    b.classList.toggle('active', b.dataset.nspage === page);
  }
  for (const p of document.querySelectorAll('.ns-page')) {
    p.classList.toggle('active', p.dataset.nspage === page);
  }
}

function showConnectError(msg) {
  const e = $('connect-error');
  e.textContent = msg;
  e.hidden = false;
}
function hideConnectError() {
  const e = $('connect-error');
  e.hidden = true;
  e.textContent = '';
}

async function refreshDevices() {
  try {
    const ports = await window.harbor.listSerialPorts();
    const previous = deviceEl.value;
    deviceEl.innerHTML = '';
    if (ports.length === 0) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = '(no serial devices found)';
      deviceEl.appendChild(opt);
    }
    for (const p of ports) {
      const opt = document.createElement('option');
      opt.value = p.path;
      opt.textContent = p.path;
      deviceEl.appendChild(opt);
    }
    if ([...deviceEl.options].some((o) => o.value === previous)) deviceEl.value = previous;
  } catch (err) {
    setStatus(`Serial enumeration failed: ${err.message}`, true);
  }
}

function buildRequest() {
  const proto = protocolEl.value;
  syncAutoBinding(); // an automatic binding must not follow an edited endpoint
  let label;
  try { label = cleanLabel($('f-label').value); }
  catch (e) { return { error: e.message }; }
  const displayTitle = label || undefined;
  // Resolve the OneKey dropdown choice for this protocol (compatible-kind
  // entries only; an unknown/stale id is ignored, never a string).
  const okId = $('f-onekey').value;
  const onekey = okId
    ? getOneKeys().entries.find((e) => e.id === okId && entryCompatible(e, proto)) || null
    : null;
  const accountEntry = onekey && onekey.kind === 'account' ? onekey : null;
  const terminalType = $('f-term').value;
  const encoding = $('f-encoding').value;
  if (unsupportedEncodingChoice === encoding) {
    return { error: `Encoding "${encoding}" is not supported for ${proto} on this platform — choose another.` };
  }
  const system = terminalSettings.SYSTEMS.includes($('f-system').value)
    ? $('f-system').value : terminalSettings.DEFAULT_SYSTEM;
  { // shared finite guard: invalid/unsupported term+encoding+system pairs
    // fail inline here, before any OneKey prompt or session creation.
    const platform3 = window.harbor.isMac ? 'darwin' : 'win32';
    const termFields = { encoding, system };
    if (proto === 'ssh') termFields.sshClient = $('ssh-client').value;
    if (terminalSettings.TERM_PROTOCOLS.has(proto)) termFields.terminalType = terminalType;
    try {
      terminalSettings.resolveTerminalOptions(termFields, proto, platform3);
      terminalSettings.resolveSystemChoice(system);
    } catch (err) { return { error: err.message }; }
  }
  if (proto === 'local') {
    const request = { type: 'local', terminalType, encoding, system };
    const shell = $('f-shell').value;
    if (shell && shell !== 'auto') request.shell = shell;
    return { request, title: label || 'local', displayTitle };
  }
  if (proto === 'serial') {
    const path = deviceEl.value.trim();
    if (!path) return { error: 'Select a serial device (refresh the list if empty).' };
    const request = { type: 'serial', path,
      dataBits: $('ser-db').value, stopBits: $('ser-sb').value,
      parity: $('ser-par').value, flow: $('ser-flow').value, encoding, system };
    if (baudEl.value) request.baudRate = baudEl.value;
    return { request, title: label || path, displayTitle, accountEntry, endpoint: ctxLabel(request, path) };
  }
  if (proto === 'tmux') {
    const tmuxName = $('tmux-name').value.trim();
    if (!tmuxName) return { error: 'Enter a tmux session name.' };
    const tmuxAction = ['attach','create-or-attach'].includes($('tmux-action').value)
      ? $('tmux-action').value : 'attach';
    return { request: { type: 'tmux', tmuxName, tmuxAction, terminalType, encoding, system },
      title: label || `tmux ${tmuxName}`, displayTitle };
  }
  const host = hostInput.value.trim();
  if (!host) return { error: 'Enter a host.' };
  const request = { type: proto, host, encoding, system };
  // Raw TCP has no remote terminal type; ssh/sftp use PTY TERM and telnet
  // negotiates it as TTYPE — the shared validator rejects anything else.
  if (terminalSettings.TERM_PROTOCOLS.has(proto)) request.terminalType = terminalType;
  if ((proto === 'ssh' || proto === 'sftp') && userInput.value.trim()) {
    request.user = userInput.value.trim();
  }
  if (proto === 'ssh') request.sshClient = $('ssh-client').value;
  if (proto === 'ssh' && onekey) {
    // SSH OneKey preset: a nonempty preset username overrides the visible
    // manual field; identity files are per-OS *paths* (validated by main).
    // The preset id rides along only for the built-in client — saved
    // credentials never enter the request DTO.
    if (onekey.user) request.user = onekey.user;
    const identity = identityFor(onekey, window.harbor.isMac ? 'macos' : 'windows');
    if (identity) request.identityFile = identity;
    if (request.sshClient === 'builtin') request.oneKeyId = onekey.id;
  }
  const portText = portInput.value.trim();
  if (!portText && proto === 'tcp') return { error: 'Enter a port.' };
  if (portText && (!/^[0-9]{1,5}$/.test(portText) || Number(portText) < 1 || Number(portText) > 65535)) {
    return { error: 'Port must be a number between 1 and 65535.' };
  }
  if (portText) request.port = portText;
  if (proto === 'ssh') {
    const jh = $('jump-host').value.trim();
    const ju = $('jump-user').value.trim();
    const jp = $('jump-port').value.trim();
    if (jh) request.jumpHost = jh;
    if (ju) request.jumpUser = ju;
    if (jp) request.jumpPort = jp;
    if (!jh && (ju || jp)) return { error: 'Jump user/port require a jump host.' };
  }
  return { request, title: label || host, displayTitle, accountEntry, endpoint: ctxLabel(request, host) };
}


// ---------- saved-profile direct open and management ----------
let profileOpenBusy = false;

function validProfileName(name, { existing = null, profiles = null } = {}) {
  // eslint-disable-next-line no-control-regex
  if (typeof name !== 'string' || name.trim().length < 1 || name.length > 64 || /[\x00-\x1f\x7f]/.test(name)) {
    throw new Error('Name must be 1–64 characters without control characters.');
  }
  const clean = name.trim();
  if (profiles && clean !== existing && Object.prototype.hasOwnProperty.call(profiles, clean)) {
    throw new Error(`A profile named "${clean}" already exists.`);
  }
  return clean;
}

// One-click open from the Session dock. The profile is copied through the
// same validated form/build path as the modal, so endpoint validation,
// OneKey binding fingerprints, and Account reply collection cannot diverge.
async function openProfileDirect(name, prof) {
  if (profileOpenBusy) return;
  if (modalOverlay.open) {
    setStatus('Close New Session before opening a saved profile.', true);
    return;
  }
  profileOpenBusy = true;
  try {
    applyProfile(prof, name);
    profileNameInput.value = name;
    profileSelect.value = name;
    const built = buildRequest();
    if (built.error) {
      setStatus(`Profile "${name}": ${built.error}`, true);
      profileOpenBusy = false;
      return;
    }
    if (built.accountEntry) {
      const responses = await askAccountResponses(built.accountEntry, built.endpoint || built.title);
      if (!responses) { profileOpenBusy = false; return; }
      void createTab(built.request, built.title, 'center', {
        displayTitle: built.displayTitle,
        account: { rules: built.accountEntry.rules, responses },
      });
    } else {
      void createTab(built.request, built.title, 'center', { displayTitle: built.displayTitle });
    }
    setStatus(`Opening "${name}"…`);
    // createTab synchronously claims its tab slot before the async connect;
    // a short cooldown only suppresses accidental double-clicks.
    setTimeout(() => { profileOpenBusy = false; }, 600);
  } catch (err) {
    profileOpenBusy = false;
    setStatus(`Profile "${name}": ${err.message}`, true);
  }
}

async function renameProfile(name) {
  const profiles = loadProfiles();
  const prof = profiles[name];
  if (!prof) return;
  const v = await promptDialog({
    title: 'Rename Saved Session', input: true, prefill: name, okLabel: 'Rename',
    note: 'Rename the saved connection entry. Endpoint fields and group are unchanged; exact OneKey bindings may detach because the profile name is part of their fingerprint.',
  });
  if (v === null) return;
  try {
    const next = validProfileName(v, { existing: name, profiles });
    delete profiles[name];
    profiles[next] = prof;
    if (!storeProfiles(profiles)) return;
    refreshProfileSelect();
    setStatus(`Profile renamed to "${next}".`);
  } catch (err) { setStatus(err.message, true); }
}

async function moveProfileToGroup(name) {
  const profiles = loadProfiles();
  const prof = profiles[name];
  if (!prof) return;
  const v = await promptDialog({
    title: 'Move Saved Session to Group', input: true, prefill: prof.group || '', okLabel: 'Move',
    note: 'Enter one group name, or leave empty for Ungrouped.',
  });
  if (v === null) return;
  try {
    const group = cleanGroup(v);
    if (group) prof.group = group;
    else delete prof.group;
    if (!storeProfiles(profiles)) return;
    refreshProfileSelect();
    setStatus(group ? `Profile "${name}" moved to "${group}".` : `Profile "${name}" is ungrouped.`);
  } catch (err) { setStatus(err.message, true); }
}

function duplicateProfile(name) {
  const profiles = loadProfiles();
  const prof = profiles[name];
  if (!prof) return;
  if (Object.keys(profiles).length >= MAX_PROFILES) {
    setStatus(`Profile limit reached (${MAX_PROFILES}).`, true);
    return;
  }
  let base = `${name} copy`.slice(0, 64);
  let next = base;
  for (let i = 2; profiles[next] && i < 100; i += 1) next = `${base.slice(0, 58)} ${i}`;
  if (profiles[next]) { setStatus('Could not choose a unique copy name.', true); return; }
  profiles[next] = { ...prof };
  if (!storeProfiles(profiles)) return;
  refreshProfileSelect();
  setStatus(`Profile duplicated as "${next}".`);
}

async function removeProfile(name) {
  const profiles = loadProfiles();
  if (!profiles[name]) return;
  const ok = await promptDialog({
    title: 'Remove Saved Session', okLabel: 'Remove',
    note: `Remove "${name}" from the Session dock? This does not close any terminal already open.`,
  });
  if (ok !== true) return;
  delete profiles[name];
  if (!storeProfiles(profiles)) return;
  refreshProfileSelect();
  setStatus(`Profile "${name}" removed.`);
}

function profilePropertiesText(name, prof) {
  const rows = [
    `Name: ${name}`,
    `Protocol: ${prof.protocol || 'local'}`,
    prof.label ? `Label: ${prof.label}` : null,
    `Group: ${prof.group || 'Ungrouped'}`,
    prof.description ? `Description: ${prof.description}` : null,
    prof.host ? `Host: ${prof.host}${prof.port ? `:${prof.port}` : ''}` : null,
    prof.user ? `User: ${prof.user}` : null,
    prof.path ? `Device: ${prof.path}` : null,
    prof.jumpHost ? `Jump: ${prof.jumpHost}${prof.jumpPort ? `:${prof.jumpPort}` : ''}` : null,
    prof.sshClient ? `SSH client: ${prof.sshClient === 'builtin' ? 'Built-in SSH' : 'System OpenSSH'}` : null,
    prof.terminalType ? `Terminal: ${prof.terminalType}` : null,
    prof.encoding ? `Encoding: ${prof.encoding}` : null,
    'Secrets: never stored in the profile metadata',
  ].filter(Boolean);
  return rows.join('\n');
}

function showProfileProperties(name, prof) {
  void promptDialog({
    title: 'Saved Session Properties', okLabel: 'Close',
    note: profilePropertiesText(name, prof),
  });
}

function showProfileMenu(x, y, name, prof) {
  showPopupMenu(x, y, [
    { label: 'Open', action: () => void openProfileDirect(name, prof) },
    { label: 'Edit…', action: () => openModal(null, { prof, name }) },
    'sep',
    { label: 'Rename…', action: () => void renameProfile(name) },
    { label: 'Move to Group…', action: () => void moveProfileToGroup(name) },
    { label: 'Duplicate', action: () => duplicateProfile(name) },
    'sep',
    { label: 'Properties…', action: () => showProfileProperties(name, prof) },
    'sep',
    { label: 'Remove…', action: () => void removeProfile(name), danger: true },
  ]);
}

// ---------- docks ----------

function rebuildExplorer() {
  const q = explorerFilter.value.trim().toLowerCase();
  explorerList.innerHTML = '';
  for (const [id, t] of centerTabs) {
    const label = t.nameSpan.textContent;
    if (q && !label.toLowerCase().includes(q)) continue;
    const li = document.createElement('li');
    const sq = document.createElement('span');
    sq.className = `sq ${PROTO_SQ[t.kind] || 'sq-gray'}`;
    const name = document.createElement('span');
    name.textContent = label;
    const st = document.createElement('span');
    st.className = 'state';
    st.textContent = t.exited ? 'exited' : t.logActive ? 'recording' : t.sessionReady ? 'running' : 'starting';
    li.append(sq, name, st);
    if (t.color) li.dataset.tabcolor = t.color; else delete li.dataset.tabcolor;
    li.classList.toggle('selected', id === activeId);
    li.addEventListener('click', () => selectTab(id));
    explorerList.appendChild(li);
  }
  if (explorerList.children.length === 0) {
    const li = document.createElement('li');
    li.className = 'quiet';
    li.textContent = centerTabs.size === 0 ? 'No sessions' : 'No matches';
    explorerList.appendChild(li);
  }
}

function renderSessionDock() {
  const q = sessionFilter.value.trim().toLowerCase();
  sessionList.innerHTML = '';
  const profiles = loadProfiles();
  // Group by the profile's saved `group` field: ungrouped first, then named
  // groups sorted. Everything is textContent — saved text never becomes HTML.
  const groups = new Map();
  for (const name of Object.keys(profiles).sort()) {
    const prof = profiles[name];
    const hay = `${name} ${prof.label || ''} ${prof.group || ''} ${prof.description || ''}`.toLowerCase();
    if (q && !hay.includes(q)) continue;
    const g = typeof prof.group === 'string' && prof.group ? prof.group : '';
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push([name, prof]);
  }
  if (groups.size === 0) {
    const li = document.createElement('li');
    li.className = 'quiet';
    li.textContent = 'No profiles';
    sessionList.appendChild(li);
    return;
  }
  const ordered = [...groups.keys()].sort((a, b) => (a === '' ? -1 : b === '' ? 1 : a.localeCompare(b)));
  for (const g of ordered) {
    const head = document.createElement('li');
    head.className = 'group';
    head.textContent = g === '' ? 'Ungrouped' : g;
    sessionList.appendChild(head);
    for (const [name, prof] of groups.get(g)) {
      const li = document.createElement('li');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'sess-load';
      const sq = document.createElement('span');
      sq.className = `sq ${PROTO_SQ[prof.protocol] || 'sq-gray'}`;
      const span = document.createElement('span');
      span.textContent = prof.label ? `${prof.label} (${name})` : name;
      btn.append(sq, span);
      btn.title = 'Open this saved session (right-click for actions)';
      btn.addEventListener('click', (e) => {
        if (!e.isTrusted) return;
        void openProfileDirect(name, prof);
      });
      btn.addEventListener('contextmenu', (e) => {
        if (!e.isTrusted) return;
        e.preventDefault();
        showProfileMenu(e.clientX, e.clientY, name, prof);
      });
      li.appendChild(btn);
      sessionList.appendChild(li);
    }
  }
}

// Local read-only filer, remote SFTP browser, plus the live SFTP
// command-line affordance.
// Selection + action toolbar state (shared by Local and Remote modes).
// Applicability: mkdir/create whenever a listing is shown; copy only for a
// selected local file; rename only for a selected remote entry; delete for
// any selected entry in either mode.
function filerToolbar() {
  const bar = $('filer-actions');
  const remote = filerMode === 'remote';
  // The toolbar only ever acts on the browser the view can address — a
  // stale mirror on a different session must not expose mutation buttons.
  const browse = remote ? visibleRemoteFiler() : localFiler;
  const have = remote ? !!(browse && browse.entries) : !!browse;
  bar.hidden = !have;
  if (!have) { closeFilerForm(); return; }
  const sel = remote ? remoteSel : localSel;
  const selEntry = sel && (remote ? browse.entries : localFiler.entries)
    .find((e) => e.name === sel);
  const busy = remote ? browse.busy : localOpBusy;
  $('fa-mkdir').disabled = busy;
  $('fa-create').disabled = busy;
  $('fa-copy').hidden = remote || !selEntry || selEntry.kind !== 'file';
  $('fa-copy').disabled = busy;
  $('fa-rename').hidden = !remote || !selEntry || selEntry.kind === 'link';
  $('fa-rename').disabled = busy;
  $('fa-delete').hidden = !selEntry || (selEntry.kind !== 'file' && selEntry.kind !== 'dir');
  $('fa-delete').disabled = busy;
}

function markDockEmpty(body) {
  // A single quiet placeholder span means "empty" — center it like the
  // measured workbench empty panes. Real listings stay left-aligned.
  const only = body.children.length === 1 && body.firstElementChild;
  body.classList.toggle('dock-empty', !!(only && only.tagName === 'SPAN' && only.classList.contains('quiet')));
}

function rebuildFiler() {
  filerBody.innerHTML = '';
  filerBody.classList.remove('dock-empty');
  // The Filer panel is a drop surface only while a usable Remote browser is connected.
  delete filerBox.dataset.fileDrop;
  delete filerBox.dataset.dropSession;
  filerBox.removeAttribute('title');
  filerToolbar();
  if (filerMode === 'remote') {
    renderRemoteFiler();
    renderSftpLinks();
    // Reconcile on idle: a selection made while an operation was busy is
    // applied here, after the render cleared the busy flag.
    updateFilerFollow();
    return;
  }
  $('filer-remote-bar').hidden = true;
  const fq = $('filer-filter').value.trim().toLowerCase();

  if (localFiler) {
    filerCrumbs.hidden = false;
    filerCrumbs.textContent = [localFiler.rootName, ...localFiler.crumbs].join(' › ');
    filerUp.disabled = localFiler.atRoot;
    filerRefresh.disabled = false;
    const entries = fq
      ? localFiler.entries.filter((e) => e.name.toLowerCase().includes(fq))
      : localFiler.entries;
    if (entries.length === 0) {
      const span = document.createElement('span');
      span.className = 'quiet';
      span.textContent = fq ? 'No matches' : 'Empty folder';
      filerBody.appendChild(span);
    }
    for (const e of entries) {
      const div = document.createElement('div');
      div.className = 'filer-entry' + (localSel === e.name ? ' selected' : '');
      div.addEventListener('click', () => { localSel = e.name; rebuildFiler(); });
      if (e.kind === 'dir') {
        const link = document.createElement('button');
        link.type = 'button';
        link.className = 'linklike';
        link.textContent = `▸ ${e.name}`;
        link.addEventListener('click', () => filerNavigate('enter', e.name));
        div.appendChild(link);
      } else {
        const span = document.createElement('span');
        span.className = 'filer-file';
        // Files are read-only metadata — never opened, read, or launched.
        span.textContent = `${e.name} (${e.kind})`;
        div.appendChild(span);
      }
      filerBody.appendChild(div);
    }
    if (localFiler.truncated) {
      const span = document.createElement('span');
      span.className = 'quiet';
      span.textContent = 'Listing truncated (first 500 entries).';
      filerBody.appendChild(span);
    }
  } else {
    filerCrumbs.hidden = true;
    filerUp.disabled = true;
    filerRefresh.disabled = true;
    const span = document.createElement('span');
    span.className = 'quiet';
    span.textContent = 'No folder';
    span.title = 'Choose a local folder from Filer actions';
    filerBody.appendChild(span);
  }

  const sftpTabs = [...centerTabs.values()].filter(
    (t) => t.kind === 'sftp' && !t.exited && !t.disposed
      && (!fq || t.nameSpan.textContent.toLowerCase().includes(fq)));
  for (const t of sftpTabs) {
    const div = document.createElement('div');
    const link = document.createElement('a');
    link.textContent = `SFTP command line → ${t.nameSpan.textContent}`;
    link.addEventListener('click', () => {
      for (const [id, r] of centerTabs) if (r === t) selectTab(id);
    });
    div.appendChild(link);
    filerBody.appendChild(div);
  }
  markDockEmpty(filerBody);
}

async function filerNavigate(action, name) {
  try {
    const res = await window.harbor.filerNavigate(action, name);
    localSel = null;
    closeFilerForm();
    localFiler = res;
    rebuildFiler();
  } catch (err) {
    setStatus(`Filer: ${err.message}`, true);
    if (String(err.message).includes('No folder selected')) {
      localFiler = null;
      rebuildFiler();
    }
  }
}

async function filerChoose() {
  const btn = $('filer-open');
  if (btn.disabled) return;
  btn.disabled = true;
  try {
    const res = await window.harbor.filerChoose();
    if (res.canceled) return; // picker cancelled: no state change
    localFiler = res;
    rebuildFiler();
    setStatus(`Filer folder: ${res.rootName}`);
  } catch (err) {
    setStatus(`Filer: ${err.message}`, true);
  }
}

// Workbench selection is independent of the Sender pin: it tracks the last
// tab the user selected/focused in the center workbench, a split pane, or a
// bottom shell. Closed selections fall back to the currently selected
// visible session — never to a hidden arbitrary one.
function workbenchTargetRecord() {
  const picked = workbenchTargetId !== null
    ? (centerTabs.get(workbenchTargetId) ?? bottomTabs.get(workbenchTargetId))
    : null;
  if (picked && !picked.disposed) return picked;
  const active = activeId !== null ? centerTabs.get(activeId) : null;
  if (active && !active.disposed) return active;
  const bottom = bottomActiveId !== null ? bottomTabs.get(bottomActiveId) : null;
  if (bottom && !bottom.disposed) return bottom;
  return null;
}

function setWorkbenchTarget(id) {
  if (workbenchTargetId === id) return;
  workbenchTargetId = id;
  if (id !== remoteFailedId) remoteFailedId = null; // a new selection may retry
  // The old remote view clears synchronously — a mismatch never shows a
  // stale listing, drop pin, selection, toolbar row or form while a
  // connect resolves.
  remoteSel = null;
  closeFilerForm();
  rebuildFiler();
  rebuildOutline();
}

function outlineTargetRecord() {
  return workbenchTargetRecord();
}

function mergedOutlineEntries(t) {
  if (!t || t.disposed) return [];
  const shell = t.shellOutline ? t.shellOutline.entries : [];
  const typed = t.typedEntries || [];
  // Entries survive marker disposal (trim/clear): a dead marker only means
  // the scroll-to-line target is gone. Dead-marker history renders first in
  // stable order, live markers sort by buffer line after it.
  const all = [...t.bookmarks, ...shell, ...typed].filter((b) => b.marker);
  for (const b of all) {
    // OSC 133 is authoritative while both anchors are live: an adjacent
    // same-label typed echo is a proven duplicate — the flag persists even
    // after either marker scrolls off, but is never *established* on dead
    // markers so genuine repeats survive a trim.
    if (!b.typed || b.dupSuppressed || b.marker.isDisposed) continue;
    if (shell.some((x) => x.kind === 'command' && x.label === b.label
        && x.marker && !x.marker.isDisposed
        && Math.abs(x.marker.line - b.marker.line) <= 1)) {
      b.dupSuppressed = true;
    }
  }
  const gone = all.filter((b) => b.marker.isDisposed && !b.dupSuppressed);
  const live = all.filter((b) => !b.marker.isDisposed && !b.dupSuppressed)
    .sort((a, b) => a.marker.line - b.marker.line);
  return [...gone, ...live];
}

function rebuildOutline() {
  const q = outlineFilter.value.trim().toLowerCase();
  outlineBody.innerHTML = '';
  const t = outlineTargetRecord();
  const items = mergedOutlineEntries(t);
  const targetEl = $('outline-target');
  const targetTitle = t && !t.disposed ? (t.displayTitle || t.title || t.nameSpan.textContent) : '';
  targetEl.textContent = targetTitle ? `Outline · ${targetTitle}` : 'Outline';
  targetEl.title = targetTitle;
  if (!t || t.disposed) {
    const span = document.createElement('span');
    span.className = 'quiet';
    span.textContent = 'No outline';
    outlineBody.appendChild(span);
    outlineBody.classList.add('dock-empty');
    return;
  }
  if (items.length === 0) {
    const span = document.createElement('span');
    span.className = 'quiet';
    span.textContent = (t.bookmarks.length || (t.shellOutline && t.shellOutline.entries.length)
      || (t.typedEntries && t.typedEntries.length)) ? 'No matching entries' : 'No commands yet';
    outlineBody.appendChild(span);
    outlineBody.classList.add('dock-empty');
    return;
  }
  outlineBody.classList.remove('dock-empty');
  const ul = document.createElement('ul');
  ul.className = 'dock-list';
  let shown = 0;
  for (const b of items) {
    if (q && !b.label.toLowerCase().includes(q)) continue;
    shown += 1;
    const li = document.createElement('li');
    const live = b.marker && !b.marker.isDisposed;
    const sq = document.createElement('span');
    sq.className = b.kind === 'command' ? 'sq sq-pink' : 'sq sq-blue';
    const name = document.createElement('span');
    name.textContent = b.label;
    li.append(sq, name);
    if (b.kind !== 'command') {
      const del = document.createElement('span');
      del.className = 'state';
      del.textContent = '×';
      del.title = 'Remove bookmark';
      del.addEventListener('click', (e) => {
        e.stopPropagation();
        try { b.marker.dispose(); } catch { /* gone */ }
        const i = t.bookmarks.indexOf(b);
        if (i >= 0) t.bookmarks.splice(i, 1);
        rebuildOutline();
      });
      li.appendChild(del);
    }
    if (!live) {
      li.classList.add('outline-nojump');
      li.title = 'Scrollback trimmed — cannot jump';
    } else {
      li.title = 'Scroll to line';
      li.addEventListener('click', () => {
        if (t.disposed || b.marker.isDisposed) return;
        try { t.term.scrollToLine(b.marker.line); } catch { /* stale */ }
      });
    }
    ul.appendChild(li);
  }
  if (shown === 0) {
    const span = document.createElement('span');
    span.className = 'quiet';
    span.textContent = 'No matching entries';
    outlineBody.appendChild(span);
  } else {
    outlineBody.appendChild(ul);
  }
}

function syncWindowTitle() {
  if (!window.harbor.isMac) return;
  const t = activeId !== null ? centerTabs.get(activeId) : null;
  $('window-title-text').textContent = t && !t.disposed ? t.nameSpan.textContent : 'Harbor Terminal';
}

function refreshDocks() {
  syncWindowTitle();
  rebuildExplorer();
  rebuildFiler();
  rebuildOutline();
  updateCtxRow();
  updateSenderTarget();
  updateStatusInfo();
  syncAgentSessions();
}

// Push the bounded title/ready snapshot main uses for Agent display names.
// Only fires when the visible set actually changed — records carry no
// credentials or request details here, and main re-looks-up every id.
let agentSessionsSent = '';
function syncAgentSessions() {
  const rows = [];
  for (const t of [...centerTabs.values(), ...bottomTabs.values()]) {
    if (t.disposed) continue;
    rows.push({ id: t.id, title: t.nameSpan.textContent, ready: t.sessionReady === true && !t.exited });
  }
  const sig = JSON.stringify(rows);
  if (sig === agentSessionsSent) return;
  agentSessionsSent = sig;
  try { window.harbor.agentSyncSessions(rows); } catch { /* older preload */ }
}

// ---------- context row & status ----------

function updateCtxRow() {
  const t = centerTabs.get(activeId);
  if (!t || t.disposed) {
    ctxChip.textContent = '—';
    ctxChip.className = 'ctx-chip';
    ctxTarget.textContent = 'no session';
    reconnectBtn.disabled = true;
    $('btn-remote-filer').disabled = true;
    return;
  }
  ctxChip.textContent = t.kind;
  ctxChip.className = `ctx-chip proto-${t.kind}`;
  ctxTarget.textContent = ctxLabel(t.request, t.nameSpan.textContent);
  reconnectBtn.disabled = !t.exited;
  $('btn-remote-filer').disabled = !((t.kind === 'ssh' || t.kind === 'sftp') && t.sessionReady && !t.exited);
}

const DEFAULT_PORTS = { ssh: '22', sftp: '22', telnet: '23' };

function ctxLabel(request, fallback) {
  if (!request) return fallback;
  if (request.type === 'local' || request.type === 'tunnel' || request.type === 'tmux') return fallback;
  if (request.type === 'serial') {
    return request.baudRate ? `${request.path} @ ${request.baudRate}` : request.path;
  }
  if (!request.host) return fallback;
  const host = request.host.includes(':') ? `[${request.host}]` : request.host;
  let port = request.port || DEFAULT_PORTS[request.type];
  if (!port) {
    // TCP has no default; show the stored port only when it is valid.
    port = /^[0-9]+$/.test(request.port || '') && Number(request.port) >= 1
      && Number(request.port) <= 65535 ? request.port : null;
  }
  return port ? `${host}:${port}` : host;
}

function updateSenderTarget() {
  const target = senderTargetRecord();
  if (stagedSender) {
    const pinned = centerTabs.get(stagedSender.targetId) ?? bottomTabs.get(stagedSender.targetId);
    senderTarget.textContent = pinned
      ? `${pinned.nameSpan.textContent} (staged)`
      : '(staged draft — target gone)';
    senderSend.disabled = !pinned || pinned.disposed || pinned.exited
      || !pinned.sessionReady || pinned.localMode || pinned.readOnly || !!senderJob;
  } else {
    senderTarget.textContent = target ? target.nameSpan.textContent : '(focus a terminal to choose)';
    senderSend.disabled = !target || !!senderJob;
  }
  senderScheduleBtn.disabled = senderSend.disabled;
  if (quickBar) quickBar.updateTarget();
}

// Suggestion entries for the Sender Suggest… picker: up to SUGGEST_MAX
// system-scoped Quick Commands filtered by label/text prefix, then recent
// Sender history (opt-in only, in-memory). This is an editor-completion
// aid only — it is not terminal-wide completion and never sends.
function senderSuggestionItems() {
  const items = [];
  const target = senderTargetRecord();
  const platform = window.harbor.isMac ? 'darwin' : 'win32';
  const prefix = senderInput.value.split(/\r\n|\r|\n/)[0].trim();
  if (target && quickBar) {
    const sys = terminalSettings.effectiveSystem(
      target.request && target.request.system, target.kind, platform,
      target.request && target.request.shell);
    for (const { group, command } of quickBar.commandsFor(sys)) {
      if (items.length >= SUGGEST_MAX) break;
      if (prefix && !command.text.startsWith(prefix) && !command.label.startsWith(prefix)) continue;
      items.push({ kind: 'cmd', label: `${command.label} (${group})`, command });
    }
  }
  if ($('sender-history').checked) {
    for (const h of senderHistory) {
      if (prefix && !h.text.startsWith(prefix)) continue;
      items.push({
        kind: 'hist',
        label: h.text.length > 60 ? `${h.text.slice(0, 60)}…` : h.text,
        text: h.text, escapes: h.escapes, appendEnter: h.appendEnter,
      });
    }
  }
  return items;
}

function updateStatusInfo() {
  const t = centerTabs.get(activeId) || bottomTabs.get(bottomActiveId);
  const sessionLabel = $('st-session');
  sessionLabel.textContent = t ? t.nameSpan.textContent : '—';
  sessionLabel.title = t ? t.nameSpan.textContent : '';
  if (t && !t.disposed) {
    $('st-size').textContent = `${t.term.cols}×${t.term.rows}`;
  } else {
    $('st-size').textContent = '';
  }
}

setInterval(() => {
  const t = centerTabs.get(activeId) || bottomTabs.get(bottomActiveId);
  if (t && !t.disposed) {
    const b = t.term.buffer.active;
    $('st-cursor').textContent = `Ln ${b.cursorY + 1}, Ch ${b.cursorX + 1}`;
  } else {
    $('st-cursor').textContent = '';
  }
  const d = new Date();
  $('st-clock').textContent = `${d.getFullYear()}/${String(d.getMonth()+1).padStart(2,'0')}/${String(d.getDate()).padStart(2,'0')} ${String(d.getHours()).padStart(2,'0')}:${String(d.getMinutes()).padStart(2,'0')}`;
}, 500);

// ---------- tabs ----------

function tabsMapFor(zone) { return zone === 'bottom' ? bottomTabs : centerTabs; }

// Sender target: the terminal the user last explicitly focused. It never
// silently migrates — once chosen it stays until the user picks another.
function senderTargetRecord() {
  if (senderTargetId === null) return null;
  const t = centerTabs.get(senderTargetId) ?? bottomTabs.get(senderTargetId);
  if (t && !t.disposed && t.sessionReady && !t.exited
    && t.kind !== 'tunnel' && !t.localMode) return t;
  return null;
}

// Drop-upload eligibility: only a live SSH/SFTP pane that is currently
// visible (active tab or the split second) is a trusted drop surface. Main
// re-validates everything; these datasets only mark intent for the preload.
function refreshDropTargets() {
  for (const t of [...centerTabs.values(), ...bottomTabs.values()]) {
    const visible = t.pane.classList.contains('active')
      || t.pane.classList.contains('split-secondary');
    const ok = (t.kind === 'ssh' || t.kind === 'sftp')
      && t.sessionReady && !t.exited && !t.disposed
      && !t.readOnly && !t.localMode && visible;
    if (ok) {
      t.termHost.dataset.fileDrop = 'pane';
      t.termHost.dataset.dropSession = t.id;
      t.termHost.title = t.modemCapable
        ? 'Drop files or folders; while rz is waiting, drop files only'
        : 'Drop files or folders to upload via SFTP';
    } else if (t.termHost.dataset.fileDrop) {
      delete t.termHost.dataset.fileDrop;
      delete t.termHost.dataset.dropSession;
      t.termHost.removeAttribute('title');
    }
  }
}

// Raw record for mode toggles — unlike the sender target, a Local Mode
// session is still addressable so it can be toggled back off.
function focusedRecord() {
  if (senderTargetId !== null) {
    const t = centerTabs.get(senderTargetId) ?? bottomTabs.get(senderTargetId);
    if (t && !t.disposed) return t;
  }
  return centerTabs.get(activeId) || null;
}

function activeTarget() {
  return senderTargetRecord();
}

// Quick Bar sends only to a live, visible, writable sender target — never
// to a locked screen, a read-only pane, or a tab scrolled out of view.
function quickCommandTarget() {
  if (document.body.classList.contains('screen-is-locked')) return null;
  const t = senderTargetRecord();
  return t && !t.readOnly && t.termHost.getClientRects().length > 0 ? t : null;
}

function layoutPanes() {
  for (const [tid, t] of centerTabs) {
    const isActive = tid === activeId;
    const isSecondary = splitEnabled && tid === splitSecondaryId;
    t.tabBtn.setAttribute('aria-selected', String(isActive));
    t.pane.classList.toggle('active', isActive);
    t.pane.classList.toggle('split-secondary', isSecondary);
  }
  areaEl.classList.toggle('split', splitEnabled && splitSecondaryId !== null);
  areaEl.classList.toggle('split-rows', splitDirection === 'rows');
  emptyState.hidden = centerTabs.size > 0;
  for (const [tid, t] of centerTabs) {
    if ((tid === activeId || tid === splitSecondaryId) && !t.disposed) {
      requestAnimationFrame(() => {
        if (t.disposed) return;
        try { t.fit.fit(); } catch { /* disposed */ }
      });
    }
  }
  const bottomVisible = !document.body.classList.contains('hide-bottom')
    && !$('bottom-shell-view').hidden;
  for (const [bid, b] of bottomTabs) {
    const show = bid === bottomActiveId && bottomVisible;
    b.pane.classList.toggle('active', show);
    b.tabBtn.setAttribute('aria-selected', String(bid === bottomActiveId));
    if (show && !b.disposed) {
      requestAnimationFrame(() => {
        if (b.disposed || bid !== bottomActiveId) return;
        try { b.fit.fit(); } catch { /* disposed */ }
      });
    }
  }
  quickBar?.updateTarget(); // after bottom .active classes settle
  refreshDropTargets();
}

function selectTab(id, { asSecondary = false } = {}) {
  const t = centerTabs.get(id);
  if (!t || t.disposed) return;
  setWorkbenchTarget(id);
  if (asSecondary && id !== activeId) {
    splitSecondaryId = id;
  } else {
    const previous = activeId;
    activeId = id;
    if (splitEnabled && id === splitSecondaryId && previous !== null) {
      splitSecondaryId = previous;
    } else if (splitSecondaryId === id) {
      splitSecondaryId = null;
    }
  }
  layoutPanes();
  refreshDocks();
  requestAnimationFrame(() => {
    if (t.disposed || activeId !== id) return;
    t.term.focus();
  });
}

function disposeTab(id, zone = 'center') {
  cancelSenderJobFor(id);
  const dying = centerTabs.get(id) ?? bottomTabs.get(id);
  if (dying) cancelSendTrigger(dying, { silent: true });
  const map = tabsMapFor(zone);
  const t = map.get(id);
  if (!t || t.disposed) return;
  t.disposed = true;
  t.syncChannel = null; // channel membership never outlives the tab
  for (const fn of t.cleanupFns) {
    try { fn(); } catch { /* noop */ }
  }
  for (const b of t.bookmarks) {
    try { b.marker.dispose(); } catch { /* noop */ }
  }
  for (const b of t.typedEntries || []) {
    try { b.marker.dispose(); } catch { /* noop */ }
  }
  t.resizeObserver.disconnect();
  t.term.dispose();
  t.li.remove();
  if (zBar?.dataset?.owner === id) clearAutoZBar();
  t.pane.remove();
  map.delete(id);
  if (workbenchTargetId === id) workbenchTargetId = null;
  if (zone === 'bottom') {
    if (bottomActiveId === id) {
      bottomActiveId = map.keys().next().value ?? null;
    }
  } else {
    if (splitSecondaryId === id) splitSecondaryId = null;
    if (activeId === id) {
      activeId = splitSecondaryId !== null ? splitSecondaryId : null;
      splitSecondaryId = null;
      const next = map.keys().next().value;
      if (activeId === null && next !== undefined) activeId = next;
    }
  }
  // Deliberately no selectTab(activeId) here: it would focus the next xterm
  // and silently retarget the Sender. layoutPanes/refreshDocks update the
  // visuals; senderTargetId keeps pointing at the closed tab (dead → disabled)
  // until the user explicitly focuses another terminal.
  layoutPanes();
  refreshDocks();
}

function reconnectTab(id) {
  const t = centerTabs.get(id);
  if (!t || t.disposed || !t.exited || !t.request) return;
  const { request, title } = { request: t.request, title: t.title };
  disposeTab(id); // frees the slot so the bound is respected
  createTab(request, title, 'center', { displayTitle: t.displayTitle || t.title, color: t.color });
}

async function createTab(request, title, zone = 'center', uiOpts = {}) {
  const map = tabsMapFor(zone);
  if (centerTabs.size + bottomTabs.size >= MAX_TABS) {
    setStatus(`Tab limit reached (${MAX_TABS}); close a tab first.`, true);
    return null;
  }
  const id = crypto.randomUUID().replace(/-/g, '');
  const parentEl = zone === 'bottom' ? bottomAreaEl : areaEl;
  const listEl = zone === 'bottom' ? bottomTabsEl : tabsEl;

  const pane = document.createElement('div');
  pane.className = 'pane';
  pane.dataset.sessionId = id;
  parentEl.appendChild(pane);

  const banner = document.createElement('div');
  banner.className = 'reconnect-banner';
  banner.hidden = true;
  banner.innerHTML = '<span class="banner-dot" aria-hidden="true"></span>'
    + '<span class="banner-text"><b class="banner-title">Session ended</b>'
    + '<span class="banner-sub">The session is disconnected. Press Enter to reconnect.</span></span>'
    + '<button type="button" class="ctx-btn">Reconnect</button>'
    + '<button type="button" class="close" aria-label="Dismiss">×</button>';
  banner.querySelector('.ctx-btn').addEventListener('click', () => reconnectTab(id));
  banner.querySelector('.close').addEventListener('click', () => {
    banner.hidden = true;
    try { term.focus(); } catch { /* not ready */ }
  });
  pane.appendChild(banner);
  const termHost = document.createElement('div');
  termHost.className = 'terminal-host';
  // Sync Input channel badge — visible only while this session mirrors
  // keyboard input to peers in the same channel.
  const syncBanner = document.createElement('div');
  syncBanner.className = 'sync-banner';
  syncBanner.hidden = true;
  pane.appendChild(syncBanner);
  const lmBanner = document.createElement('div');
  lmBanner.className = 'localmode-banner';
  lmBanner.hidden = true;
  pane.appendChild(lmBanner);
  const trigBanner = document.createElement('div');
  trigBanner.className = 'trig-banner';
  trigBanner.hidden = true;
  pane.appendChild(trigBanner);
  pane.appendChild(termHost);

  const li = document.createElement('li');
  li.className = 'tab-item';
  li.dataset.sid = id; // stable session id for tests/diagnostics
  const tabBtn = document.createElement('button');
  tabBtn.type = 'button';
  tabBtn.className = 'tab';
  tabBtn.setAttribute('role', 'tab');
  tabBtn.setAttribute('aria-selected', 'false');
  const sq = document.createElement('span');
  sq.className = 'sq sq-gray';
  const nameSpan = document.createElement('span');
  nameSpan.textContent = title;
  tabBtn.append(sq, nameSpan);
  const closeBtn = document.createElement('button');
  closeBtn.className = 'close';
  closeBtn.type = 'button';
  closeBtn.setAttribute('aria-label', `Close ${title}`);
  closeBtn.textContent = '×';
  li.append(tabBtn, closeBtn);
  listEl.appendChild(li);

  const term = new Terminal({
    fontFamily: 'Menlo, Consolas, "SF Mono", monospace',
    fontSize: terminalFontSize,
    lineHeight: 1.25,
    cursorBlink: true,
    theme: THEMES[currentTheme].term,
  });
  const fit = new FitAddon();
  const search = new SearchAddon();
  term.loadAddon(fit);
  term.loadAddon(search);
  term.open(termHost);

  const record = {
    id, term, fit, search, pane, termHost, banner, syncBanner, lmBanner, li, tabBtn, nameSpan,
    localMode: false, readOnly: false, ggPending: false, sendTrigger: null, trigBanner,
    title: uiOpts.displayTitle || title, request,
    kind: request.type, zone,
    disposed: false, exited: false, sessionReady: false,
    cleanupFns: [], bookmarks: [], typedEntries: [], resizeObserver: null,
    shellOutline: null, typedOutline: null,
  };
  if (['local', 'ssh', 'tmux'].includes(record.kind)) {
    try {
      record.shellOutline = attachShellOutline(term, () => {
        if (outlineTargetRecord() === record && !record.disposed) rebuildOutline();
      });
      record.cleanupFns.push(() => { if (record.shellOutline) record.shellOutline.dispose(); });
    } catch { record.shellOutline = null; }
  }
  if (record.kind !== 'tunnel') {
    try {
      record.typedOutline = createTypedCommandRecorder({
        captureMarker: () => {
          if (record.disposed || record.exited || term.buffer.active.type !== 'normal'
              || typeof term.registerMarker !== 'function') return null;
          return term.registerMarker(0);
        },
        onCommand: (text, marker) => {
          // Echo proof already ran — keep the entry even if scrollback
          // trimming disposed the marker between submit and confirmation;
          // the marker only controls later jumpability.
          if (record.disposed) return;
          const entry = { marker, label: text, kind: 'command', typed: true };
          // Establish the OSC 133 duplicate flag eagerly while both anchors
          // are still live — a later trim then can't resurrect the dup.
          if (record.shellOutline?.entries?.some((x) => x.kind === 'command'
              && x.label === text && x.marker && !x.marker.isDisposed
              && Math.abs(x.marker.line - marker.line) <= 1)) {
            entry.dupSuppressed = true;
          }
          record.typedEntries.push(entry);
          marker.onDispose(() => {
            if (outlineTargetRecord() === record && !record.disposed) queueMicrotask(rebuildOutline);
          });
          while (record.typedEntries.length > 100) {
            const old = record.typedEntries.shift();
            try { old.marker.dispose(); } catch { /* gone */ }
          }
          if (outlineTargetRecord() === record) rebuildOutline();
        },
        onDiscard: (marker) => { try { marker?.dispose(); } catch { /* gone */ } },
      });
      record.cleanupFns.push(() => { if (record.typedOutline) record.typedOutline.dispose(); });
    } catch { record.typedOutline = null; }
  }
  // Shell cwd reporting (OSC 7 file://… and OSC 1337 CurrentDir=…) is kept
  // as an ephemeral hint on the exact SSH terminal record; the Filer may
  // list it on the pinned SFTP connection. It never identifies a host and
  // is never written to disk.
  if (['ssh', 'sftp'].includes(record.kind)) {
    try {
      const osc7 = term.parser.registerOscHandler(7, (data) => {
        const hint = parseOsc7Hint(data);
        if (hint) {
          record.cwdHint = hint;
          updateFilerFollow();
        }
        return false; // still let any other OSC 7 consumer handle it
      });
      const osc1337 = term.parser.registerOscHandler(1337, (data) => {
        if (data.startsWith('CurrentDir=')) {
          const hint = parseOsc1337Hint(data);
          if (hint) {
            record.cwdHint = hint;
            updateFilerFollow();
          }
          return true;
        }
        return false;
      });
      for (const d of [osc7, osc1337]) {
        record.cleanupFns.push(() => { try { d.dispose(); } catch { /* gone */ } });
      }
    } catch { /* parser handlers unavailable */ }
  }
  record.displayTitle = uiOpts.displayTitle || null;
  if (uiOpts.color && TAB_COLORS.includes(uiOpts.color)) {
    record.color = uiOpts.color;
    applyTabColor(record);
  }
  map.set(id, record);
  sq.className = `sq ${PROTO_SQ[request.type] || 'sq-gray'}`;

  record.cleanupFns.push(
    window.harbor.onLogState(id, (state) => {
      if (record.disposed) return;
      if (state.state === 'stopped') {
        record.logActive = false;
        setStatus(`Session output log stopped — ${state.reason || 'closed'}.`);
        refreshDocks();
      }
    }),
    window.harbor.onData(id, (data) => {
      if (record.disposed) return;
      term.write(data);
      if (record.typedOutline) record.typedOutline.output(data);
      // An armed trigger sees decoded output only — never screen content,
      // never input, never another session.
      const trig = record.sendTrigger;
      if (trig) {
        // The deadline check is monotonic, not just timer-driven — a
        // suspended/late timer must not let a stale trigger fire.
        if (performance.now() > trig.expiresAt) {
          cancelSendTrigger(record, { silent: true });
          setStatus('Send Text Trigger timed out (60s).');
        } else if (trig.feed(data)) {
          fireSendTrigger(record);
        }
      }
    }),
    window.harbor.onExit(id, (exitCode, signal) => {
      if (record.disposed) return;
      if (record.accountArm) record.accountArm.stop();
      record.exited = true;
      record.sessionReady = false;
      if (zBar.dataset.owner === id) clearAutoZBar();
      refreshDropTargets();
      if (record.syncChannel) { record.syncChannel = null; updateSyncBadge(record); }
      cancelSendTrigger(record);
      cancelSenderJobFor(id); // a dead target can't accept more paced writes
      console.info('[harbor-terminal] session exit', id, exitCode);
      term.write(`\r\n\x1b[90m[process exited: code ${exitCode}${signal ? `, signal ${signal}` : ''}]\x1b[0m\r\n`);
      setStatus(`${record.title} exited (${exitCode}).`);
      nameSpan.textContent = `${record.displayTitle || record.spawnLabel || record.title} (exited)`;
      if (zone === 'center' && record.request) {
        banner.querySelector('.banner-title').textContent = `Session ended (code ${exitCode})`;
        banner.hidden = false;
      }
      if (senderTargetId === id || (stagedSender && stagedSender.targetId === id)) {
        updateSenderTarget();
      }
      if (remoteFiler && remoteFiler.sessionId === id) {
        remoteFiler = null; // main disconnected it too; drop the stale view
      }
      refreshDocks();
    }),
  );

  // Account OneKey: armed once per connection — literal patterns, replies
  // held in memory only, cleared on stop/exit/close. Never in the session
  // request, workspace, or status. Not armed on reconnect/duplicate/restore.
  if (uiOpts.account && Array.isArray(uiOpts.account.rules) && uiOpts.account.rules.length > 0) {
    const rules = uiOpts.account.rules.map((r) => ({
      pattern: r.pattern, appendEnter: Boolean(r.appendEnter),
    }));
    // The collected replies array is consumed in place — cleared on stop so
    // no copy can outlive this connection's one-time arm.
    let responses = Array.isArray(uiOpts.account.responses)
      ? uiOpts.account.responses : null;
    const matcher = createMatcher(rules);
    const arm = { done: false, stop: null };
    const startedAt = Date.now();
    // Run state: a matched rule waits in `waitingRule` until the session is
    // ready and no write is in flight; chunks arriving mid-write queue into a
    // bounded backlog drained after the write settles.
    let waitingRule = null;
    let busy = false;
    let backlog = '';
    const free = () => {
      if (responses) { responses.fill(''); responses = null; }
      backlog = ''; waitingRule = null;
    };
    arm.stop = () => { if (!arm.done) { arm.done = true; free(); } };
    cancelSendTrigger(record, { silent: true }); // one input-automation per tab
    record.accountArm = arm;
    const alive = () => !arm.done && !record.disposed && centerTabs.get(id) === record;
    const maybeFinish = () => {
      if (matcher.done && waitingRule === null && !busy && backlog === '') arm.stop();
    };
    const flush = async () => {
      if (!alive() || busy || waitingRule === null || !record.sessionReady) return;
      if (Date.now() - startedAt > ARM_TIMEOUT_MS) { arm.stop(); return; }
      const idx = waitingRule; waitingRule = null;
      if (!responses) return;
      const resp = responses[idx];
      responses[idx] = ''; // release the reply as soon as it is claimed
      const text = resp + (rules[idx].appendEnter ? '\r' : '');
      busy = true;
      let ok = false;
      try { ok = alive() && (await window.harbor.write(id, text)) === true; }
      catch { ok = false; }
      if (!alive()) return; // stop/dispose already freed state
      busy = false;
      if (!ok) { arm.stop(); return; }
      const b = backlog; backlog = '';
      if (b) feed(b);
      maybeFinish();
    };
    const feed = (chunk) => {
      if (arm.done || record.disposed) return;
      if (Date.now() - startedAt > ARM_TIMEOUT_MS) { arm.stop(); return; }
      if (busy || waitingRule !== null) {
        backlog = (backlog + chunk).slice(-SCAN_BOUND);
        return;
      }
      const hits = matcher.feed(chunk);
      if (hits.length > 0) waitingRule = hits[0];
      flush();
      maybeFinish();
    };
    record.cleanupFns.push(
      window.harbor.onData(id, feed),
      () => arm.stop(),
    );
    record.accountFlush = flush;
    const armTimer = setTimeout(() => arm.stop(), ARM_TIMEOUT_MS);
    record.cleanupFns.push(() => clearTimeout(armTimer));
  }

  term.onData((data) => {
    if (!record.disposed && record.sessionReady && !record.exited
        && !record.localMode && !record.readOnly) {
      // Keyboard input is never recorded while a full-screen program owns
      // the alternate buffer (its own screen updates would echo garbage).
      if (record.typedOutline && term.buffer.active.type === 'normal') {
        record.typedOutline.input(data);
      }
      window.harbor.write(id, data).catch(() => {});
    }
  });
  try {
    const onBuf = term.buffer.onBufferChange((buf) => {
      if (buf.type !== 'normal' && record.typedOutline) record.typedOutline.altScreen();
    });
    record.cleanupFns.push(() => { try { onBuf.dispose(); } catch { /* gone */ } });
  } catch { /* older xterm without buffer events */ }
  // Sync Input mirroring source: ONLY trusted keyboard events via onKey
  // (xterm fires it from real keyDown/keyPress). General onData is never
  // mirrored — protocol replies (DSR/DA), paste, OneKey replies, Quick Bar
  // and Sender text must stay on the source session.
  term.onKey(({ key, domEvent }) => {
    if (!domEvent.isTrusted || record.disposed || !record.syncChannel
      || record.localMode || record.readOnly) return;
    const ch = record.syncChannel;
    for (const [pid, p] of centerTabs) {
      if (pid === id || p.syncChannel !== ch) continue;
      if (p.disposed || p.exited || !p.sessionReady || p.readOnly) continue;
      window.harbor.write(pid, key).catch(() => {});
    }
  });
  term.onResize(({ cols, rows }) => {
    if (!record.disposed && record.sessionReady) {
      window.harbor.resize(id, cols, rows).catch(() => {});
      updateStatusInfo();
    }
  });
  term.attachCustomKeyEventHandler((e) => {
    // Enter on a disconnected center session triggers reconnect; swallow it
    // so it can't leak into the dead PTY.
    if (zone === 'center' && record.exited && e.type === 'keydown' && e.key === 'Enter') {
      reconnectTab(id);
      return false;
    }
    if (record.localMode) {
      // Local Mode: unmodified keydowns scroll the buffer (arrows, j/k,
      // PgUp/PgDn, Home/End, gg/G) or leave via 'i'; every other unmodified
      // key is swallowed. Modified keys pass through for app/browser
      // shortcuts — disableStdin already keeps them off the wire.
      if (e.type !== 'keydown') return false;
      if (e.ctrlKey || e.metaKey || e.altKey) return true;
      const scroll = (n) => { try { term.scrollLines(n); } catch { /* off */ } };
      switch (e.key) {
        case 'ArrowUp': case 'k': scroll(-1); return false;
        case 'ArrowDown': case 'j': scroll(1); return false;
        case 'PageUp': try { term.scrollPages(-1); } catch { /* off */ } return false;
        case 'PageDown': try { term.scrollPages(1); } catch { /* off */ } return false;
        case 'Home': try { term.scrollToTop(); } catch { /* off */ } return false;
        case 'End': try { term.scrollToBottom(); } catch { /* off */ } return false;
        case 'G': try { term.scrollToBottom(); } catch { /* off */ } return false;
        case 'g':
          if (record.ggPending) { try { term.scrollToTop(); } catch { /* off */ } }
          record.ggPending = !record.ggPending;
          if (record.ggPending) setTimeout(() => { record.ggPending = false; }, 600);
          return false;
        case 'i': setLocalMode(record, false); return false;
        default: return false;
      }
    }
    return true;
  });

  // Trusted native paste capture on the terminal. Single-line printable
  // text within the bound uses the ordinary xterm path untouched; newlines,
  // disallowed controls, or oversized payloads route to the Paste review
  // dialog instead — nothing is written implicitly.
  // xterm's own paste handler ignores defaultPrevented — interception
  // requires stopPropagation in the capture phase, not just preventDefault.
  termHost.addEventListener('paste', (e) => {
    if (!e.isTrusted) return;
    const swallow = () => { e.preventDefault(); e.stopPropagation(); };
    if (record.localMode || record.readOnly || record.disposed) {
      swallow();
      return;
    }
    const clip = e.clipboardData && e.clipboardData.getData('text/plain');
    if (!clip) return;
    if (new TextEncoder().encode(clip).length > PASTE_CLIP_MAX) {
      swallow();
      setStatus(`Paste refused — clipboard text exceeds ${PASTE_CLIP_MAX / 1024} KiB.`, true);
      return;
    }
    if (document.querySelector('dialog[open]')) {
      swallow(); // never let a native paste slip around an open modal
      return;
    }
    // Any control content — newlines, TAB included — gets the review dialog
    // pinned to this exact pane's session, not whatever is focused later.
    if (/[\r\n\t]/.test(clip) || PASTE_BAD_CONTROL_RE.test(clip)) {
      swallow();
      openPasteDialog(clip, record);
    }
  }, true);

  wireTerminalMouse(record);

  // Sender target follows explicit user choice: real pointer presses on the
  // pane or focus entering the terminal's input both count.
  const chooseAsTarget = () => {
    if (!record.disposed) {
      senderTargetId = id;
      setWorkbenchTarget(id);
      updateSenderTarget();
      rebuildOutline();
    }
  };
  pane.addEventListener('pointerdown', chooseAsTarget);
  if (term.textarea) term.textarea.addEventListener('focusin', chooseAsTarget);

  record.resizeObserver = new ResizeObserver(() => {
    if (record.disposed) return;
    if (zone === 'center' && id !== activeId && id !== splitSecondaryId) return;
    try { fit.fit(); } catch { /* disposed */ }
  });
  record.resizeObserver.observe(termHost);

  const doClose = () => {
    window.harbor.close(id).catch(() => {});
    disposeTab(id, zone);
  };
  closeBtn.addEventListener('click', (e) => { e.stopPropagation(); doClose(); });
  tabBtn.addEventListener('click', (e) => {
    if (zone === 'bottom') {
      bottomActiveId = id;
      for (const [bid, b] of bottomTabs) b.tabBtn.setAttribute('aria-selected', String(bid === id));
      senderTargetId = id;
      setWorkbenchTarget(id);
      layoutPanes();
      try { term.focus(); } catch { /* noop */ }
      updateSenderTarget();
      updateStatusInfo();
      return;
    }
    selectTab(id, { asSecondary: splitEnabled && e.shiftKey });
  });
  tabBtn.addEventListener('contextmenu', (e) => {
    if (!e.isTrusted) return;
    e.preventDefault();
    showTerminalMenu(record, e);
  });

  // Built-in SSH prompts must be subscribed before createSession — main
  // may emit 'ssh:prompt' / 'ssh:prompt-closed' during connection setup.
  record.cleanupFns.push(
    window.harbor.onSshPrompt(id, (challenge) => {
      if (record.disposed) { sshAuth.close(id, challenge?.token); return; }
      sshAuth.show(id, challenge);
    }),
    window.harbor.onSshPromptClosed(id, (token) => {
      sshAuth.close(id, token);
    }),
    () => sshAuth.close(id, null),
  );
  try {
    const result = await window.harbor.createSession(id, request);
    if (record.disposed) {
      window.harbor.close(id).catch(() => {});
      return;
    }
    if (!record.exited) {
      record.sessionReady = true;
      record.modemCapable = result.canModem === true;
      refreshDropTargets();
      if (record.accountFlush) record.accountFlush();
      record.spawnLabel = result.label || null;
      record.title = record.displayTitle || result.label || title;
      nameSpan.textContent = record.title;
      setStatus(
        request.sshClient === 'builtin'
          ? `${result.label || title} connected.`
          : result.kind === 'ssh' || result.kind === 'sftp'
            ? `${result.label || title} started (awaiting login).`
            : `${result.label || title} started.`
      );
    } else {
      window.harbor.close(id).catch(() => {});
    }
    if (zone === 'bottom') {
      bottomActiveId = id;
      senderTargetId = id;
      setWorkbenchTarget(id);
      layoutPanes(); // marks pane .active so fit measures real geometry
      requestAnimationFrame(() => {
        if (record.disposed || bottomActiveId !== id) return;
        try {
          fit.fit();
          if (record.sessionReady) window.harbor.resize(id, term.cols, term.rows).catch(() => {});
        } catch { /* disposed */ }
      });
    } else {
      if (splitEnabled && splitSecondaryId === null) {
        for (const tid of map.keys()) {
          if (tid !== id) { splitSecondaryId = tid; break; }
        }
      }
      selectTab(id);
      requestAnimationFrame(() => {
        if (record.disposed || activeId !== id) return;
        try {
          fit.fit();
          if (record.sessionReady) window.harbor.resize(id, term.cols, term.rows).catch(() => {});
        } catch { /* disposed mid-frame */ }
      });
    }
    refreshDocks();
    return id;
  } catch (err) {
    setStatus(`Failed to start ${title}: ${err.message || err}`, true);
    window.harbor.close(id).catch(() => {});
    disposeTab(id, zone);
    return null;
  }
}

// ---------- search ----------

function activeSearch() {
  const t = centerTabs.get(activeId);
  return t && !t.disposed ? t.search : null;
}

function toggleSearch(show) {
  const visible = show ?? searchBar.hidden;
  searchBar.hidden = !visible;
  if (visible) {
    searchInput.focus();
    searchInput.select();
  } else {
    const t = centerTabs.get(activeId);
    if (t && !t.disposed) t.term.focus();
  }
}

function doSearch(direction) {
  const s = activeSearch();
  const q = searchInput.value;
  if (!s || !q) return;
  try {
    if (direction === 'next') s.findNext(q); else s.findPrevious(q);
  } catch { /* no match */ }
}

// ---------- menus ----------

function activeTerm() {
  const t = centerTabs.get(activeId) || bottomTabs.get(bottomActiveId);
  return t && !t.disposed ? t : null;
}

// ---------- Local Mode (per tab, read-only browsing; never persisted) ----------

function setLocalMode(record, on) {
  if (!record || record.disposed || record.zone !== 'center') return;
  if (on) {
    record.localMode = true;
    refreshDropTargets();
    try { record.term.options.disableStdin = true; } catch { /* old xterm */ }
    // Entering read-only browsing leaves any sync channel and disarms the
    // account arm — input paths are shut, not just hidden.
    if (record.syncChannel) { record.syncChannel = null; updateSyncBadge(record); }
    if (record.accountArm) record.accountArm.stop();
    cancelSendTrigger(record);
    cancelSenderJobFor(record.id);
    if (autoZState?.sessionId === record.id) {
      window.harbor.cancelAutoZ(record.id, autoZState.token).catch(() => {});
    }
    const b = record.lmBanner;
    b.hidden = false;
    b.innerHTML = '';
    const t = document.createElement('span');
    t.textContent = 'Local Mode — browsing only (arrows/j/k scroll, i to resume)';
    const off = document.createElement('button');
    off.type = 'button';
    off.className = 'pt-btn';
    off.textContent = 'Remote Mode';
    off.addEventListener('click', () => setLocalMode(record, false));
    b.append(t, off);
    if (senderTargetId === record.id) updateSenderTarget();
    setStatus(`${record.nameSpan.textContent}: Local Mode on — input suspended, browse only.`);
  } else {
    record.localMode = false;
    refreshDropTargets();
    try { record.term.options.disableStdin = false; } catch { /* old xterm */ }
    record.lmBanner.hidden = true;
    if (senderTargetId === record.id) updateSenderTarget();
    setStatus(`${record.nameSpan.textContent}: Remote Mode resumed.`);
  }
}

// ---------- paced Sender job (one per window, snapshot target) ----------

let senderJob = null; // { abort: AbortController, targetId }
let stagedSender = null; // { targetId, text, normalized } — pinned staged paste draft
let senderFromPaste = false; // draft came from the paste path — never history

function cancelSenderJobFor(targetId) {
  if (senderJob && senderJob.targetId === targetId) senderJob.abort.abort();
}
function cancelSenderJob() {
  if (senderJob) senderJob.abort.abort();
}

// ---------- Paste dialog ----------

const pasteDlg = $('paste-dialog');
const pasteText = $('paste-text');
const pasteErrorEl = $('paste-error');
let pasteRaw = null; // untrusted original clipboard text, kept only while open
let pasteTarget = null; // tab record pinned when the dialog opened
let pasteGen = 0; // bumped on open/close — stale completions never touch a newer form
let pasteBusy = false; // one in-flight write

function pasteErr(msg) {
  pasteErrorEl.textContent = msg || '';
  pasteErrorEl.hidden = !msg;
}

function pasteCount() {
  const v = pasteText.value;
  const lines = v === '' ? 0 : v.split(/\r\n|\r|\n/).length;
  $('paste-count').textContent =
    `${v.length} characters, ${new TextEncoder().encode(v).length} bytes, ${lines} line(s)`;
}

// Returns the payload to send, honoring "unchanged raw" passthrough when
// the user didn't edit and conversions are off (textarea DOM normalizes
// CRLF to LF, so the pristine clipboard text is preserved separately).
// Canonical payload: preparePaste always runs — untouched originals still
// get control-char/bounds validation. When nothing was edited and both
// conversions are off we validate the pristine clipboard text itself so
// original CRLF survives (the textarea DOM normalizes it to LF).
function pastePayload() {
  const convertTabs = $('paste-tabs').checked;
  const tabWidth = Number($('paste-tabwidth').value) || 8;
  const convertEol = $('paste-eol').checked;
  const v = pasteText.value;
  if (pasteRaw !== null && v === pasteRaw.replace(/\r\n|\r/g, '\n')) {
    // Unedited: transform the pristine clipboard text — original CRLF is
    // preserved when EOL conversion is off, and tab expansion (if asked)
    // still applies to the original, not the DOM-normalized copy.
    return preparePaste(pasteRaw, { convertTabs, tabWidth, convertEol });
  }
  return preparePaste(v, { convertTabs, tabWidth, convertEol });
}

// The pinned record must still be the same live, writable session.
function pasteTargetOk(t) {
  return t && t === pasteTarget && !t.disposed && !t.exited
    && t.sessionReady && !t.localMode && !t.readOnly;
}

async function openPasteDialog(initial, record, { quick = false } = {}) {
  if (pasteDlg.open) return;
  // Pin the destination BEFORE any await: whatever happens to focus or the
  // clipboard afterward can never retarget this form.
  const t = record || senderTargetRecord();
  if (!t || t.disposed || t.exited || !t.sessionReady || t.localMode || t.readOnly) {
    setStatus('No live target for Paste — focus a terminal first.', true);
    return;
  }
  const gen = ++pasteGen;
  let text = initial;
  if (text === undefined || text === null) {
    try {
      const res = await window.harbor.readPaste();
      if (res && res.tooLarge) {
        setStatus(`Clipboard text exceeds ${PASTE_CLIP_MAX / 1024} KiB — paste refused.`, true);
        return;
      }
      text = res && typeof res.text === 'string' ? res.text : '';
    } catch {
      text = ''; // no clipboard access — still offer the blank editable form
    }
  }
  // Re-verify after the await: same record, still live/writable, and no
  // other modal stole the foreground while the clipboard was read.
  if (gen !== pasteGen || pasteDlg.open || document.querySelector('dialog[open]')
    || t.disposed || t.exited || !t.sessionReady || t.localMode || t.readOnly) {
    return; // superseded or invalidated while awaiting
  }
  // Opt-in quick paste (right/middle click): single-line printable text
  // goes straight on the wire honoring bracketed paste — no Enter, no
  // dialog. Anything with controls falls through to the review form.
  if (quick && text && !/[\x00-\x1f\x7f-\x9f]/.test(text)) {
    const out = t.term && t.term.modes && t.term.modes.bracketedPasteMode
      ? bracketWrap(text) : text;
    try {
      const ok = await window.harbor.write(t.id, out);
      if (gen === pasteGen) setStatus(ok ? 'Pasted.' : 'Paste could not be sent.', !ok);
    } catch {
      if (gen === pasteGen) setStatus('Paste could not be sent.', true);
    }
    return;
  }
  setPasteBusy(false);
  pasteTarget = t;
  pasteRaw = text;
  pasteText.value = text;
  pasteErr('');
  pasteCount();
  $('paste-target').textContent =
    `→ ${t.nameSpan.textContent} (${describeEndpoint(t.request) || 'session'})`;
  pasteDlg.showModal();
  pasteText.focus();
}

// ---------- terminal mouse prefs ----------
const mousePrefs = (() => {
  try { return parseMousePrefs(localStorage.getItem(MOUSE_PREFS_KEY)); }
  catch { return parseMousePrefs(null); }
})();
let mouseCopyRecord = null; // {record, before:{start,end}|null} pinned at trusted left-mousedown

async function copyTerminalSelection(t) {
  if (!t || t.disposed) return;
  const sel = t.term.getSelection();
  if (!sel) return;
  try {
    await window.harbor.copySelection(sel);
    setStatus('Copied selection.');
  } catch {
    setStatus('Copy requires a focused window and a user gesture.', true);
  }
}

// Opt-in mouse behaviors on a terminal host. Only trusted real pointer
// events count; a pane under app mouse-tracking (tmux/vim) is untouched.
function wireTerminalMouse(record) {
  const host = record.termHost;

  host.addEventListener('mousedown', (e) => {
    if (e.isTrusted && e.button === 0 && !e.altKey && !e.ctrlKey && !e.metaKey
      && record.term.modes.mouseTrackingMode === 'none') {
      // Snapshot the pre-drag selection: a plain click that doesn't change
      // it must never re-copy stale text.
      let before = null;
      try { before = record.term.getSelectionPosition(); } catch { /* no selection API */ }
      mouseCopyRecord = { record, before };
    }
    if (e.button === 1) mousePaste(e, record, 'pasteOnMiddle');
  }, true);

  host.addEventListener('contextmenu', (e) => {
    if (!e.isTrusted || (e.button !== 2 && e.button !== -1)) return;
    if (mousePrefs.pasteOnRight && e.altKey) {
      mousePaste(e, record, 'pasteOnRight', { allowAlt: true });
      return;
    }
    showTerminalMenu(record, e);
  }, true);

  const clearPin = () => {
    if (mouseCopyRecord && mouseCopyRecord.record === record) mouseCopyRecord = null;
  };
  host.addEventListener('blur', clearPin, true);
  record.cleanupFns.push(() => {
    if (mouseCopyRecord && mouseCopyRecord.record === record) mouseCopyRecord = null;
  });

  const hideKeys = (e) => {
    if (!mousePrefs.hideWhileTyping) { host.classList.remove('typing-hide-pointer'); return; }
    if (e.isTrusted && e.type === 'keydown' && !e.ctrlKey && !e.altKey && !e.metaKey
      && (e.key.length === 1 || e.key === 'Enter' || e.key === 'Backspace')) {
      host.classList.add('typing-hide-pointer');
    }
  };
  const showPointer = () => host.classList.remove('typing-hide-pointer');
  host.addEventListener('keydown', hideKeys);
  host.addEventListener('pointermove', showPointer);
  host.addEventListener('pointerleave', showPointer);
  host.addEventListener('blur', showPointer, true);
}

document.addEventListener('mouseup', (e) => {
  if (!e.isTrusted || e.button !== 0) return;
  const pending = mouseCopyRecord;
  mouseCopyRecord = null;
  if (!pending) return;
  queueMicrotask(() => {
    const t = pending.record;
    if (!e.isTrusted || !mousePrefs.copyOnSelect || anyDialogOpen()
      || !document.hasFocus() || t.disposed
      || !(t.pane.classList.contains('active')
        || t.pane.classList.contains('split-secondary'))
      || !t.termHost.contains(e.target)) return;
    let now = null;
    try { now = t.term.getSelectionPosition(); } catch { /* gone */ }
    if (!now) return;
    const b = pending.before;
    if (b && now.start.x === b.start.x && now.start.y === b.start.y
      && now.end.x === b.end.x && now.end.y === b.end.y) return; // unchanged: plain click
    void copyTerminalSelection(t);
  });
}, true);
window.addEventListener('blur', () => { mouseCopyRecord = null; });

// Right/middle-click paste: only for the opt-in pref, trusted button, no
// modifiers, live writable target not under remote mouse tracking.
function mousePaste(e, record, pref, { allowAlt = false } = {}) {
  if (!e.isTrusted || !mousePrefs[pref] || anyDialogOpen()) return;
  if ((e.altKey && !allowAlt) || e.ctrlKey || e.metaKey || e.shiftKey) return;
  if (record.disposed || record.exited || record.readOnly || record.localMode
    || !record.sessionReady || record.term.modes.mouseTrackingMode !== 'none') return;
  e.preventDefault();
  e.stopImmediatePropagation();
  record.term.focus();
  void openPasteDialog(undefined, record, { quick: true });
}

const mouseDlg = $('mouse-dialog');
function openMouseDialog() {
  if (anyDialogOpen()) return;
  for (const k of MOUSE_PREFS) $(`mouse-${k}`).checked = mousePrefs[k];
  mouseDlg.showModal();
}
function closeMouseDialog() { if (mouseDlg.open) mouseDlg.close(); }
$('mouse-close').addEventListener('click', closeMouseDialog);
$('mouse-cancel').addEventListener('click', closeMouseDialog);
mouseDlg.addEventListener('cancel', (e) => { e.preventDefault(); closeMouseDialog(); });
$('mouse-apply').addEventListener('click', () => {
  for (const k of MOUSE_PREFS) mousePrefs[k] = $(`mouse-${k}`).checked === true;
  try { localStorage.setItem(MOUSE_PREFS_KEY, JSON.stringify(mousePrefs)); } catch { /* private */ }
  if (!mousePrefs.hideWhileTyping) {
    for (const el of document.querySelectorAll('.typing-hide-pointer')) el.classList.remove('typing-hide-pointer');
  }
  closeMouseDialog();
  setStatus('Terminal mouse preferences applied.');
});

function describeEndpoint(req) {
  if (!req) return '';
  if (req.type === 'local') return 'local shell';
  if (req.type === 'tcp') return `tcp ${req.host}:${req.port}`;
  if (req.type === 'telnet') return `telnet ${req.host}:${req.port}`;
  if (req.type === 'serial') return `${req.path}`;
  const h = req.host ? `${req.user ? `${req.user}@` : ''}${req.host}${req.port ? `:${req.port}` : ''}` : '';
  return req.type ? `${req.type} ${h}`.trim() : h;
}


function terminalPropertiesText(t) {
  const rows = [
    `Title: ${t.nameSpan.textContent}`,
    `Protocol: ${t.kind}`,
    `Endpoint: ${describeEndpoint(t.request) || ctxLabel(t.request, t.title)}`,
    `State: ${t.disposed ? 'closed' : t.exited ? 'exited' : t.sessionReady ? 'running' : 'starting'}`,
    `Zone: ${t.zone === 'bottom' ? 'bottom Shell dock' : 'center workbench'}`,
    `Terminal size: ${t.term.cols}×${t.term.rows}`,
    t.request?.terminalType ? `Terminal type: ${t.request.terminalType}` : null,
    t.request?.encoding ? `Encoding: ${t.request.encoding}` : null,
    t.request?.system ? `System hint: ${t.request.system}` : null,
    t.request?.sshClient ? `SSH client: ${t.request.sshClient === 'builtin' ? 'Built-in SSH' : 'System OpenSSH'}` : null,
    `Outline commands: ${(t.typedEntries || []).length + (t.shellOutline ? t.shellOutline.entries.length : 0)}`,
    `Session log: ${t.logActive ? 'recording' : 'off'}`,
    'Credential secrets are never shown in properties.',
  ].filter(Boolean);
  return rows.join('\n');
}

function showTerminalProperties(t) {
  void promptDialog({
    title: 'Terminal Properties', okLabel: 'Close',
    note: terminalPropertiesText(t),
  });
}

function closeTerminalRecord(t) {
  if (!t || t.disposed) return;
  window.harbor.close(t.id).catch(() => {});
  disposeTab(t.id, t.zone || 'center');
}

// Right-click properties/actions menu for the exact terminal under the
// pointer. Nothing in this menu is target-recomputed after it opens.
function showTerminalMenu(t, e) {
  if (!t || t.disposed || anyDialogOpen()) return;
  if (t.term.modes.mouseTrackingMode !== 'none') return; // tmux/vim owns right-clicks
  e.preventDefault();
  e.stopImmediatePropagation();
  let hasSelection = false;
  try { hasSelection = t.term.hasSelection(); } catch { hasSelection = false; }
  const writable = !t.exited && t.sessionReady && !t.readOnly && !t.localMode;
  const remoteOk = (t.kind === 'ssh' || t.kind === 'sftp') && writable;
  showPopupMenu(e.clientX, e.clientY, [
    { label: 'Copy', disabled: !hasSelection, action: () => void copyTerminalSelection(t) },
    { label: 'Paste…', disabled: !writable, action: () => void openPasteDialog(undefined, t, { quick: true }) },
    { label: 'Select All', action: () => { try { t.term.selectAll(); t.term.focus(); } catch { /* gone */ } } },
    'sep',
    { label: 'Open Remote Filer', disabled: !remoteOk, action: () => void openRemoteFilerFor(t) },
    'sep',
    { label: 'Rename…', action: () => void renameTabRecord(t) },
    { label: 'Duplicate', disabled: t.kind === 'tunnel', action: () => duplicateTabRecord(t) },
    { label: 'Reconnect', disabled: !(t.zone === 'center' && t.exited), action: () => reconnectTab(t.id) },
    { label: 'Properties…', action: () => showTerminalProperties(t) },
    'sep',
    { label: 'Close', action: () => closeTerminalRecord(t), danger: true },
  ]);
}

function closePasteDialog() {
  if (!pasteDlg.open) return;
  pasteGen += 1;
  setPasteBusy(false);
  pasteBusy = false;
  pasteTarget = null;
  pasteText.value = '';
  pasteRaw = null;
  pasteErr('');
  pasteDlg.close();
}

function setPasteBusy(b) {
  pasteBusy = b;
  for (const id of ['paste-send', 'paste-lines']) $(id).disabled = b;
}

$('paste-close').addEventListener('click', (e) => { e.preventDefault(); closePasteDialog(); });
$('paste-cancel').addEventListener('click', (e) => { e.preventDefault(); closePasteDialog(); });
pasteDlg.addEventListener('cancel', (e) => { e.preventDefault(); closePasteDialog(); });
pasteText.addEventListener('input', () => { pasteCount(); pasteErr(''); });
for (const id of ['paste-tabs', 'paste-tabwidth', 'paste-eol']) {
  $(id).addEventListener('change', pasteErr.bind(null, ''));
}

$('paste-send').addEventListener('click', () => {
  if (!pasteDlg.open || pasteBusy) return;
  const target = pasteTarget;
  if (!pasteTargetOk(target)) {
    pasteErr('Pinned target is gone, exited, or read-only — close and reopen.');
    return;
  }
  let payload;
  try { payload = pastePayload(); }
  catch (err) { pasteErr(err.message); return; }
  if (payload.length === 0) { closePasteDialog(); return; }
  const gen = pasteGen;
  const targetId = target.id;
  const targetName = target.nameSpan.textContent;
  // Bracketed-paste markers wrap once when the remote advertised support —
  // the exact requested EOLs are sent (term.paste always normalizes).
  const out = target.term.modes && target.term.modes.bracketedPasteMode
    ? bracketWrap(payload) : payload;
  setPasteBusy(true);
  window.harbor.write(targetId, out)
    .then((ok) => {
      if (gen !== pasteGen || !pasteDlg.open) return; // stale completion
      if (ok === true) {
        closePasteDialog();
        setStatus(`Pasted ${payload.length} char(s) to ${targetName}.`);
      } else {
        setPasteBusy(false);
        pasteErr('Target is no longer live — nothing sent.');
      }
    })
    .catch((err) => {
      if (gen !== pasteGen || !pasteDlg.open) return;
      setPasteBusy(false);
      pasteErr(`Paste failed: ${err.message || err}`);
    });
});

$('paste-lines').addEventListener('click', () => {
  if (!pasteDlg.open || pasteBusy) return;
  // Stage into the Sender editor — never sends, never changes the session.
  const target = pasteTarget;
  if (!pasteTargetOk(target)) {
    pasteErr('Pinned target is gone, exited, or read-only — close and reopen.');
    return;
  }
  let staged;
  try {
    // Canonical payload (controls + 24 KiB bound already validated); keep
    // the exact requested EOLs — the Sender sends what it holds verbatim.
    staged = pastePayload();
  } catch (err) { pasteErr(err.message); return; }
  if (staged.length > SENDER_MAX_TEXT) {
    pasteErr(`Text is longer than the Sender limit (${SENDER_MAX_TEXT} chars).`);
    return;
  }
  const targetId = target.id;
  senderInput.value = staged;
  stagedSender = {
    targetId,
    text: staged,
    normalized: senderInput.value, // DOM-normalized value of what we just set
  };
  senderFromPaste = true; // clipboard-origin draft — never enters history
  $('sender-escapes').checked = false;
  $('sender-enter').checked = false;
  $('sender-mode').value = 'line';
  // Switch the bottom dock to the Sender view.
  $('dock-tab-sender').click();
  closePasteDialog();
  updateSenderTarget();
  setStatus('Staged into Sender (pinned target) — review then Send.');
  senderInput.focus();
});

// ---------- Send Text Trigger (one armed trigger per tab, RAM only) ----------

const TRIGGER_TTL_MS = 60_000;
const trigDlg = $('trigger-dialog');
let trigArmTarget = null; // record the dialog will arm

function cancelSendTrigger(record, { silent = false } = {}) {
  const trig = record && record.sendTrigger;
  if (!trig) return;
  record.sendTrigger = null;
  clearTimeout(trig.timer);
  // drop the pattern/payload immediately — a canceled trigger holds nothing
  trig.feed = () => false;
  trig.pattern = null;
  trig.payload = null;
  record.trigBanner.hidden = true;
  if (!silent && !record.disposed) {
    setStatus(`Send Text Trigger off for ${record.nameSpan.textContent}.`);
  }
}

function showTrigBanner(record) {
  const b = record.trigBanner;
  b.hidden = false;
  b.innerHTML = '';
  const span = document.createElement('span');
  span.textContent = 'Send Text Trigger armed — watching for the match criterion (60s)';
  const stop = document.createElement('button');
  stop.type = 'button';
  stop.className = 'pt-btn';
  stop.textContent = 'Stop';
  stop.addEventListener('click', () => cancelSendTrigger(record));
  b.append(span, stop);
}

function fireSendTrigger(record) {
  const trig = record.sendTrigger;
  if (!trig) return;
  // Capture then clear BEFORE awaiting — a re-checked or concurrent path
  // can never reuse the payload, and nothing sensitive stays in memory.
  const payload = trig.payload;
  const targetId = trig.targetId;
  cancelSendTrigger(record, { silent: true });
  setStatus(`Trigger fired — sending reply to ${record.nameSpan.textContent}.`);
  window.harbor.write(targetId, payload)
    .then((ok) => {
      if (ok !== true && !record.disposed) {
        setStatus('Trigger reply failed — target no longer accepting input.', true);
      }
    })
    .catch((err) => {
      if (!record.disposed) setStatus(`Trigger reply failed: ${err.message || err}`, true);
    });
}

function openTriggerDialog() {
  if (trigDlg.open) return;
  const t = focusedRecord();
  if (!t || t.zone !== 'center' || t.disposed) {
    setStatus('No focused terminal for a trigger.', true);
    return;
  }
  trigArmTarget = t;
  // Fresh fields every open — a stale pattern/reply must never carry over,
  // and the exact target is shown so the arm can't be ambiguous.
  $('trigger-pattern').value = '';
  $('trigger-reply').value = '';
  $('trigger-escapes').checked = false;
  $('trigger-enter').checked = false;
  $('trigger-mode').value = 'match';
  $('trigger-error').hidden = true;
  $('trigger-title').textContent =
    `Send Text Trigger — ${t.nameSpan.textContent}`;
  $('trigger-dialog').showModal();
  $('trigger-pattern').focus();
}
function closeTriggerDialog() {
  if (!trigDlg.open) return;
  trigArmTarget = null;
  $('trigger-title').textContent = 'Send Text Trigger';
  $('trigger-pattern').value = '';
  $('trigger-reply').value = '';
  trigDlg.close();
}
$('trigger-close').addEventListener('click', closeTriggerDialog);
$('trigger-cancel').addEventListener('click', closeTriggerDialog);
trigDlg.addEventListener('cancel', (e) => { e.preventDefault(); closeTriggerDialog(); });
$('trigger-arm').addEventListener('click', () => {
  const t = trigArmTarget;
  const err = (m) => { const e2 = $('trigger-error'); e2.textContent = m; e2.hidden = false; };
  if (!t || t.disposed) { err('No terminal selected.'); return; }
  if (t.exited || !t.sessionReady) { err('Session is not live.'); return; }
  if (t.kind === 'tunnel' || t.kind === 'sftp' || t.zone !== 'center') {
    err('Triggers arm on local, SSH, TCP, Telnet, serial, or tmux terminal tabs only.');
    return;
  }
  if (t.localMode || t.readOnly) { err('Tab is read-only — leave Local Mode first.'); return; }
  if (t.sendTrigger) { err('A trigger is already armed on this tab.'); return; }
  if (senderJob && senderJob.targetId === t.id) { err('A paced Sender job is running on this tab.'); return; }
  if (t.accountArm && !t.accountArm.done) { err('An Account OneKey is armed on this tab.'); return; }
  if (t.syncChannel) { err('Tab is in a Sync Input channel — leave it first.'); return; }
  let pattern;
  try { pattern = validateTriggerPattern($('trigger-pattern').value); }
  catch (e2) { err(e2.message); return; }
  const replyText = $('trigger-reply').value;
  if (!replyText || replyText.length === 0) { err('Reply text is required.'); return; }
  if (replyText.length > TRIGGER_REPLY_MAX) { err(`Reply is limited to ${TRIGGER_REPLY_MAX} characters.`); return; }
  let payload;
  try {
    payload = $('trigger-escapes').checked ? interpretEscapes(replyText) : replyText;
  } catch (e2) { err(`Reply: ${e2.message}`); return; }
  if ($('trigger-enter').checked) payload += '\r';
  const mode = $('trigger-mode').value;
  let matcher;
  try { matcher = createSendTrigger(pattern, mode); }
  catch (e2) { err(e2.message); return; }
  t.sendTrigger = {
    feed: matcher.feed,
    pattern,
    payload,
    targetId: t.id,
    expiresAt: performance.now() + TRIGGER_TTL_MS,
    timer: setTimeout(() => {
      if (t.sendTrigger) {
        cancelSendTrigger(t, { silent: true });
        if (!t.disposed) setStatus('Send Text Trigger timed out (60s).');
      }
    }, TRIGGER_TTL_MS),
  };
  showTrigBanner(t);
  closeTriggerDialog();
  setStatus(`Send Text Trigger armed on ${t.nameSpan.textContent} for 60s.`);
});

// ---------- sync input channels (runtime only, never persisted) ----------

const SYNC_CHANNELS = ['A', 'B', 'C', 'D'];
// Center terminal kinds that can mirror keys. Bottom shells, tunnels and
// interactive SFTP are excluded.
const SYNC_KINDS = new Set(['local', 'ssh', 'telnet', 'tcp', 'serial', 'tmux']);

function updateSyncBadge(t) {
  const b = t.syncBanner;
  if (!b) return;
  if (!t.syncChannel || t.disposed) { b.hidden = true; return; }
  b.hidden = false;
  b.innerHTML = '';
  const dot = document.createElement('span');
  dot.className = 'dot';
  dot.textContent = '●';
  const label = document.createElement('span');
  label.textContent = `Synchronizing input in channel ${t.syncChannel}`;
  const leave = document.createElement('button');
  leave.type = 'button';
  leave.className = 'pt-btn';
  leave.textContent = 'Leave Channel';
  leave.addEventListener('click', () => {
    t.syncChannel = null;
    updateSyncBadge(t);
    setStatus(`${t.nameSpan.textContent} left the sync channel.`);
  });
  const stop = document.createElement('button');
  stop.type = 'button';
  stop.className = 'pt-btn';
  stop.textContent = 'Stop All';
  stop.addEventListener('click', () => stopAllSync());
  b.append(dot, label, leave, stop);
}

function stopAllSync() {
  let n = 0;
  for (const t of centerTabs.values()) {
    if (t.syncChannel) { t.syncChannel = null; updateSyncBadge(t); n += 1; }
  }
  setStatus(n ? `Sync stopped on ${n} session(s).` : 'No sync channels were active.');
}

function openSyncDialog() {
  const dlg = $('sync-dialog');
  if (dlg.open) return;
  const rows = $('sync-rows');
  rows.innerHTML = '';
  const live = [...centerTabs.values()].filter(
    (t) => SYNC_KINDS.has(t.kind) && !t.disposed && !t.exited && t.sessionReady);
  $('sync-apply').disabled = live.length === 0;
  if (live.length === 0) {
    const d = document.createElement('div');
    d.className = 'sync-empty';
    d.textContent = 'No live sessions — connect a session first.';
    rows.appendChild(d);
  }
  for (const t of live) {
    const row = document.createElement('div');
    row.className = 'sync-row';
    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = `${t.nameSpan.textContent} (${t.kind})`;
    name.title = name.textContent;
    const sel = document.createElement('select');
    sel.dataset.id = t.id;
    sel.setAttribute('aria-label', `Sync channel for ${t.nameSpan.textContent}`);
    const none = document.createElement('option');
    none.value = ''; none.textContent = 'None';
    sel.appendChild(none);
    for (const ch of SYNC_CHANNELS) {
      const o = document.createElement('option');
      o.value = ch; o.textContent = `Channel ${ch}`;
      sel.appendChild(o);
    }
    sel.value = t.syncChannel || '';
    row.append(name, sel);
    rows.appendChild(row);
  }
  dlg.showModal();
}

let syncApplying = false;
async function applySyncDialog() {
  const dlg = $('sync-dialog');
  if (!dlg.open || syncApplying) return;
  syncApplying = true;
  try {
  const pending = [...$('sync-rows').querySelectorAll('select')]
    .map((sel) => [sel.dataset.id, sel.value]);
  // Defense for wide channels: >2 members requires an explicit confirm —
  // every keystroke will be copied to all of them.
  const counts = {};
  for (const [, ch] of pending) if (ch) counts[ch] = (counts[ch] || 0) + 1;
  for (const [ch, n] of Object.entries(counts)) {
    if (n > 2) {
      const go = await promptDialog({
        title: 'Sync Input',
        note: `Channel ${ch} will mirror keys to ${n} sessions — every typed character, including passwords, is copied to all of them.`,
        okLabel: 'Apply anyway',
      });
      if (go === null) return;
      break;
    }
  }
  if (!dlg.open) return; // dialog closed while confirming — apply nothing
  for (const [tid, ch] of pending) {
    const t = centerTabs.get(tid);
    if (!t || t.disposed) continue;
    // Still the same row for this exact session object — a stale Apply can
    // never reattach a channel to a recycled id.
    if (ch) {
      cancelSendTrigger(t, { silent: true }); // sync + trigger can conflict
      // Joining Sync stops a scheduled send on this tab — mirrored input
      // must never interleave with a timed write.
      if (senderJob && senderJob.scheduled && senderJob.targetId === t.id) {
        senderJob.abort.abort();
      }
    }
    t.syncChannel = ch || null;
    updateSyncBadge(t);
  }
  dlg.close();
  setStatus('Sync channels updated.');
  } finally { syncApplying = false; }
}

$('sync-apply').addEventListener('click', () => { void applySyncDialog(); });
$('sync-stop').addEventListener('click', () => { stopAllSync(); if ($('sync-dialog').open) $('sync-dialog').close(); });
$('sync-cancel').addEventListener('click', () => { if ($('sync-dialog').open) $('sync-dialog').close(); });
$('sync-close').addEventListener('click', () => { if ($('sync-dialog').open) $('sync-dialog').close(); });
$('sync-dialog').addEventListener('keydown', (e) => {
  if (e.key === 'Escape') $('sync-dialog').close();
});

// Compact reusable modal for one input or a confirm — never window.prompt
// (unsupported in Electron). Resolves the input value, true for a plain
// confirm, or null on cancel/close/Escape.
// Native <dialog> — showModal() blocks all background clicks and keeps
// focus inside the modal, so a keyboard shortcut cannot reach the workbench.
function promptDialog({ title, note = '', input = false, choices = null, prefill = '', okLabel = 'OK', maxLength = 64, secret = false }) {
  return new Promise((resolve) => {
    const dlg = $('prompt-dialog');
    $('prompt-title').textContent = title;
    $('prompt-note').textContent = note;
    $('prompt-note').hidden = !note;
    const inp = $('prompt-input');
    const sel = $('prompt-select');
    inp.hidden = !input || !!choices;
    sel.hidden = !choices;
    inp.maxLength = maxLength;
    inp.type = secret ? 'password' : 'text';
    inp.value = prefill;
    if (choices) {
      sel.innerHTML = '';
      for (const [value, label] of choices) {
        const o = document.createElement('option');
        o.value = value; o.textContent = label;
        sel.appendChild(o);
      }
      sel.value = prefill;
    }
    const okBtn = $('prompt-ok');
    okBtn.textContent = okLabel;
    const cancelBtn = $('prompt-cancel');
    const closeBtn = $('prompt-close');
    let result = null;
    const cleanup = () => {
      okBtn.removeEventListener('click', onOk);
      cancelBtn.removeEventListener('click', onCancel);
      closeBtn.removeEventListener('click', onCancel);
      inp.removeEventListener('keydown', onKey);
      sel.removeEventListener('keydown', onKey);
      dlg.removeEventListener('close', onClose);
    };
    const onClose = () => {
      cleanup();
      inp.value = '';      // never let a typed secret outlive the dialog
      inp.type = 'text';
      resolve(result);
    };
    const onOk = () => { result = choices ? sel.value : input ? inp.value : true; dlg.close(); };
    const onCancel = () => dlg.close();
    const onKey = (e) => {
      if (e.key === 'Enter') { e.preventDefault(); onOk(); }
    };
    okBtn.addEventListener('click', onOk);
    cancelBtn.addEventListener('click', onCancel);
    closeBtn.addEventListener('click', onCancel);
    inp.addEventListener('keydown', onKey);
    sel.addEventListener('keydown', onKey);
    dlg.addEventListener('close', onClose);
    dlg.showModal();
    if (choices) sel.focus(); else if (input) inp.focus(); else okBtn.focus();
  });
}

// ---------- session management: rename / duplicate / workspace ----------

async function renameTabRecord(t) {
  if (!t || t.disposed) { setStatus('No live tab to rename.', true); return; }
  const v = await promptDialog({
    title: 'Rename Tab', input: true, prefill: t.title, okLabel: 'Rename',
    note: `Display name only — the endpoint (${ctxLabel(t.request, t.title)}) is unchanged.`,
  });
  if (v === null) return; // canceled
  if (t.disposed || (centerTabs.get(t.id) !== t && bottomTabs.get(t.id) !== t)) return;
  const name = v.trim();
  // eslint-disable-next-line no-control-regex
  if (name.length < 1 || name.length > 64 || /[\x00-\x1f\x7f]/.test(name)) {
    setStatus('Name must be 1–64 characters without control characters.', true);
    return;
  }
  t.title = name;
  t.displayTitle = name;
  t.nameSpan.textContent = t.exited ? `${name} (exited)` : name;
  setStatus(`Tab renamed to "${name}".`);
  refreshDocks();
}

async function renameActiveTab() {
  const t = activeId !== null ? centerTabs.get(activeId) : null;
  if (!t || t.disposed) { setStatus('No active center tab to rename.', true); return; }
  await renameTabRecord(t);
}

function duplicateTabRecord(t) {
  if (!t || t.disposed || !t.request) { setStatus('No live tab to duplicate.', true); return; }
  if (t.request.type === 'tunnel') {
    setStatus('Tunnels cannot be duplicated — each would bind the same port.', true);
    return;
  }
  const title = `${t.title} (copy)`.slice(0, 64);
  createTab({ ...t.request }, title, t.zone || 'center', { displayTitle: title, color: t.color });
}

function duplicateActiveTab() {
  const t = activeId !== null ? centerTabs.get(activeId) : null;
  if (!t || t.disposed) { setStatus('No active center tab to duplicate.', true); return; }
  duplicateTabRecord(t);
}

function saveWorkspace() {
  try {
    // Tunnels are never serialized — a restore would rebind the same port.
    const ids = [...centerTabs.keys()].filter((id) => {
      const t = centerTabs.get(id);
      return t && !t.disposed && t.request && t.request.type !== 'tunnel';
    });
    const skipped = centerTabs.size - ids.length;
    const tabs = ids.map((id) => {
      const t = centerTabs.get(id);
      return { request: t.request, title: t.title, color: t.color || null };
    });
    const json = buildWorkspace({
      tabs,
      active: ids.indexOf(activeId) >= 0 ? ids.indexOf(activeId) : null,
      secondary: splitEnabled && ids.indexOf(splitSecondaryId) >= 0 ? ids.indexOf(splitSecondaryId) : null,
      direction: splitDirection,
      prefs: {
        hideLeft: document.body.classList.contains('hide-left'),
        hideRight: document.body.classList.contains('hide-right'),
        hideBottom: document.body.classList.contains('hide-bottom'),
        focusMode: document.body.classList.contains('focus-mode'),
      },
    });
    localStorage.setItem(WORKSPACE_STORAGE_KEY, json);
    const suffix = skipped > 0 ? ` (${skipped} tunnel${skipped === 1 ? '' : 's'} skipped)` : '';
    setStatus(`Workspace saved${suffix} — ${tabs.length} tab${tabs.length === 1 ? '' : 's'}.`);
  } catch (err) {
    setStatus(`Workspace not saved: ${err.message}`, true);
  }
}

let restoringWorkspace = false;

async function restoreWorkspace() {
  if (restoringWorkspace) return;
  if (centerTabs.size > 0) {
    setStatus('Close all center tabs before restoring a workspace.', true);
    return;
  }
  const raw = localStorage.getItem(WORKSPACE_STORAGE_KEY);
  if (!raw) { setStatus('No saved workspace.', true); return; }
  let ws;
  try { ws = parseWorkspace(raw); }
  catch (err) { setStatus(`Saved workspace is invalid: ${err.message}`, true); return; }
  if (ws.tabs.length === 0) { setStatus('Saved workspace is empty.', true); return; }
  const go = await promptDialog({
    title: 'Restore Workspace', okLabel: 'Restore',
    note: `Recreate ${ws.tabs.length} tab${ws.tabs.length === 1 ? '' : 's'}? Remote sessions will attempt to connect now. No output, history, or credentials are restored.`,
  });
  if (!go) return;
  // A tab may have opened while the confirmation was displayed.
  if (centerTabs.size > 0) {
    setStatus('Close all center tabs before restoring a workspace.', true);
    return;
  }
  restoringWorkspace = true;
  try {
    const resultIds = [];
    const failures = [];
    for (const t of ws.tabs) {
      const id = await createTab({ ...t.request }, t.title, 'center',
        { displayTitle: t.title, color: t.color }); // sequential, may connect
      if (id === null) failures.push(t.title);
      resultIds.push(id);
    }
    // Restore split + active selection against the ids that actually came up.
    // Active first, then secondary; if the saved active failed, pick another
    // successful id that is not the secondary pane.
    splitEnabled = false;
    splitSecondaryId = null;
    splitDirection = ws.layout.direction === 'rows' ? 'rows' : 'columns';
    splitBtn.setAttribute('aria-pressed', 'false');
    const okIds = resultIds.filter((id) => id !== null);
    let actId = (ws.layout.active !== null && resultIds[ws.layout.active] !== null)
      ? resultIds[ws.layout.active] : null;
    let secId = (ws.layout.secondary !== null && resultIds[ws.layout.secondary] !== null)
      ? resultIds[ws.layout.secondary] : null;
    if (secId !== null && secId === actId) secId = null;
    if (actId === null) actId = okIds.find((id) => id !== secId) ?? null;
    if (actId !== null) selectTab(actId);
    if (secId !== null && actId !== null && okIds.length > 1) {
      splitEnabled = true;
      selectTab(secId, { asSecondary: true });
      splitBtn.setAttribute('aria-pressed', String(splitSecondaryId !== null));
    }
    for (const [key, cls] of [
      ['hideLeft', 'hide-left'], ['hideRight', 'hide-right'],
      ['hideBottom', 'hide-bottom'], ['focusMode', 'focus-mode'],
    ]) {
      document.body.classList.toggle(cls, ws.prefs[key] === true);
    }
    $('btn-focus').setAttribute('aria-pressed', String(document.body.classList.contains('focus-mode')));
    layoutPanes();
    // A resolved createTab only means the session was spawned — connection
    // may still be in flight for remote types.
    const ok = okIds.length;
    setStatus(failures.length
      ? `Workspace restored: ${ok} tab${ok === 1 ? '' : 's'} started; failed: ${failures.join(', ')}.`
      : `Workspace restored: ${ok} tab${ok === 1 ? '' : 's'} started.`);
  } finally {
    restoringWorkspace = false;
  }
}

// ---------- command palette / open tabs ----------

// Safe subset only: nothing destructive, nothing that sends terminal
// input, no Quit/close/restore (restore launches remote connections).
const PALETTE_ACTIONS = [
  ['New Session…', 'newSession', '⌘N'],
  ['New Local Tab', 'newLocalTab'],
  ['Find in Current Terminal', 'find'],
  ['Rename Active Tab…', 'renameTab'],
  ['Duplicate Active Tab', 'duplicateTab'],
  ['Reconnect Exited Tab', 'reconnect'],
  ['Save Workspace', 'saveWorkspace'],
  ['Session Output Log…', 'toggleLog'],
  ['Toggle Explorer/Filer (upper)', 'toggleLeft'],
  ['Toggle Session/Outline/Agent (lower)', 'toggleRight'],
  ['Toggle Sender/Shell Dock', 'toggleBottom'],
  ['Toggle Transfer Dock', 'toggleTransfer'],
  ['Focus Mode', 'toggleFocus', '⌥⏎'],
  ['OneKeys Manager…', 'onekeys'],
];

function paletteItems(mode, query) {
  const q = query.trim().toLowerCase();
  if (mode === 'tabs') {
    const items = [];
    for (const [id, t] of centerTabs) {
      if (t.disposed) continue;
      const endpoint = ctxLabel(t.request, '');
      const hay = `${t.nameSpan.textContent} ${endpoint}`.toLowerCase();
      if (q && !hay.includes(q)) continue;
      items.push({
        id,
        label: t.nameSpan.textContent,
        detail: `${t.kind}${endpoint && endpoint !== t.nameSpan.textContent ? ` · ${endpoint}` : ''}${t.exited ? ' · exited' : ''}`,
      });
    }
    return items;
  }
  return PALETTE_ACTIONS
    .filter(([label]) => !q || label.toLowerCase().includes(q))
    .map(([label, action]) => ({ action, label, detail: 'action' }));
}

function runPicker(mode) {
  const dlg = $('palette-dialog');
  const input = $('palette-input');
  const list = $('palette-list');
  $('palette-title').textContent = mode === 'tabs' ? 'Open Tabs' : 'Command Palette';
  input.value = '';
  input.placeholder = mode === 'tabs' ? 'Filter tabs by name or endpoint…' : 'Type a command…';
  let sel = 0;

  const render = () => {
    const items = paletteItems(mode, input.value);
    list.innerHTML = '';
    if (items.length === 0) {
      const li = document.createElement('li');
      li.className = 'quiet';
      li.textContent = 'No matches';
      list.appendChild(li);
      return items;
    }
    sel = Math.min(sel, items.length - 1);
    items.forEach((it, i) => {
      const li = document.createElement('li');
      li.setAttribute('role', 'option');
      li.setAttribute('aria-selected', String(i === sel));
      li.classList.toggle('sel', i === sel);
      const name = document.createElement('span');
      name.textContent = it.label;
      const det = document.createElement('span');
      det.className = 'quiet';
      det.textContent = it.detail;
      li.append(name, det);
      li.addEventListener('click', () => { invoke(items[i]); });
      list.appendChild(li);
    });
    return items;
  };

  let items = render();
  const invoke = (it) => {
    if (!it) return;
    dlg.close();
    if (mode === 'tabs') {
      if (centerTabs.has(it.id)) selectTab(it.id);
    } else if (menuActions[it.action]) {
      menuActions[it.action]();
    }
  };
  const refresh = () => { sel = 0; items = render(); };
  const onKey = (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); sel = (sel + 1) % Math.max(items.length, 1); items = render(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); sel = (sel - 1 + Math.max(items.length, 1)) % Math.max(items.length, 1); items = render(); }
    else if (e.key === 'Enter') { e.preventDefault(); if (items.length) invoke(items[sel]); }
  };
  const onInput = () => refresh();
  input.addEventListener('keydown', onKey);
  input.addEventListener('input', onInput);
  dlg.addEventListener('close', () => {
    input.removeEventListener('keydown', onKey);
    input.removeEventListener('input', onInput);
  }, { once: true });
  dlg.showModal();
  input.focus();
}

// ---------- close tabs to the right ----------

async function closeTabsRight() {
  const anchorId = activeId;
  const anchor = anchorId !== null ? centerTabs.get(anchorId) : null;
  if (!anchor || anchor.disposed) { setStatus('No active center tab.', true); return; }
  const order = [...centerTabs.keys()];
  const idx = order.indexOf(anchorId);
  // Snapshot the original right-of-active tabs in insertion order.
  const victims = order.slice(idx + 1)
    .map((id) => ({ id, t: centerTabs.get(id) }))
    .filter(({ t }) => t && !t.disposed);
  if (victims.length === 0) { setStatus('No tabs to the right.'); return; }
  const running = victims.filter(({ t }) => !t.exited).length;
  const go = await promptDialog({
    title: 'Close Tabs to Right', okLabel: 'Close tabs',
    note: `Close ${victims.length} tab${victims.length === 1 ? '' : 's'} to the right of "${anchor.nameSpan.textContent}"?` +
      (running ? ` ${running} running session${running === 1 ? '' : 's'} will be terminated.` : ' All are already exited.'),
  });
  if (!go) return;
  let closed = 0;
  const skipped = [];
  for (const { id, t } of victims) {
    // Re-verify: same record still live, and still to the right of the
    // original anchor's position (nothing may have been reordered in).
    if (t.disposed || centerTabs.get(id) !== t || centerTabs.get(anchorId) !== anchor) {
      skipped.push(t.nameSpan.textContent); continue;
    }
    const pos = [...centerTabs.keys()];
    if (!(pos.indexOf(anchorId) >= 0 && pos.indexOf(id) > pos.indexOf(anchorId))) {
      skipped.push(t.nameSpan.textContent); continue;
    }
    if (t.exited) {
      disposeTab(id);
      closed += 1;
    } else {
      try {
        if (await window.harbor.close(id) && centerTabs.get(id) === t) {
          disposeTab(id);
          closed += 1;
        } else {
          skipped.push(t.nameSpan.textContent);
        }
      } catch { skipped.push(t.nameSpan.textContent); }
    }
  }
  setStatus(skipped.length
    ? `Closed ${closed} tab${closed === 1 ? '' : 's'}; skipped: ${skipped.join(', ')}.`
    : `Closed ${closed} tab${closed === 1 ? '' : 's'} to the right.`);
}

// ---------- themes ----------

let currentTheme = DEFAULT_THEME;

function applyTheme(key, { announce = true } = {}) {
  const k = resolveThemeKey(key);
  const t = THEMES[k];
  for (const [name, value] of Object.entries(t.vars)) {
    document.documentElement.style.setProperty(`--${name}`, value);
  }
  for (const [, tab] of centerTabs) tab.term.options.theme = t.term;
  for (const [, tab] of bottomTabs) tab.term.options.theme = t.term;
  currentTheme = k;
  try { localStorage.setItem(THEME_STORAGE_KEY, k); } catch { /* storage unavailable */ }
  if (announce) setStatus(`Theme: ${t.name}`);
}

function storedThemeKey() {
  try { return resolveThemeKey(localStorage.getItem(THEME_STORAGE_KEY)); }
  catch { return DEFAULT_THEME; }
}

// ---------- legacy SCP transfer dialog ----------
let scpBusy = false;
function openScpDialog() {
  const t = activeId !== null ? centerTabs.get(activeId) : null;
  if (!t || t.disposed) { setStatus('No active tab for SCP.', true); return; }
  if (!t.request || !['ssh', 'sftp'].includes(t.request.type)) {
    setStatus('SCP needs an active SSH or SFTP tab.', true); return;
  }
  if (t.exited) { setStatus('Session has exited — reconnect first.', true); return; }
  if (scpBusy) { setStatus('An SCP transfer is already running.', true); return; }
  const dlg = $('scp-dialog');
  $('scp-target').textContent = `${t.request.type} → ${t.ctxLabel || t.title}`;
  $('scp-path').value = '';
  let ok = false;
  const okBtn = $('scp-ok');
  const cancelBtn = $('scp-cancel');
  const closeBtn = $('scp-close');
  const onOk = () => { ok = true; dlg.close(); };
  const onCancel = () => { ok = false; dlg.close(); };
  okBtn.addEventListener('click', onOk);
  cancelBtn.addEventListener('click', onCancel);
  closeBtn.addEventListener('click', onCancel);
  const onClose = async () => {
    dlg.removeEventListener('close', onClose);
    okBtn.removeEventListener('click', onOk);
    cancelBtn.removeEventListener('click', onCancel);
    closeBtn.removeEventListener('click', onCancel);
    if (!ok) return; // Escape / Cancel — silent
    const live = centerTabs.get(t.id);
    if (live !== t || t.disposed) { setStatus('Tab changed — SCP cancelled.', true); return; }
    const path = $('scp-path').value.trim();
    const action = $('scp-action').value;
    if (!path) return; // cancelled before typing — silent
    // Client-side sanity mirrors the main validator (UX only; main re-checks).
    if (!/^\/[A-Za-z0-9_.\-\/]{1,511}$/.test(path)
      || path.split('/').some((c) => c === '.' || c === '..')
      || path.endsWith('/') || path.includes('//')) {
      setStatus('Remote path must be absolute POSIX — ASCII letters, digits, dots, underscores, hyphens; no . or .. components.', true);
      return;
    }
    scpBusy = true;
    setStatus(`SCP ${action}: ${path}…`);
    try {
      const r = await window.harbor.scpTransfer(t.id, action, path);
      if (r && r.canceled) { setStatus('SCP cancelled.'); return; }
      setStatus(`SCP ${action} complete — ${r.bytes} bytes.`);
    } catch (err) {
      setStatus(`SCP ${action} failed: ${err.message}`, true);
    } finally {
      scpBusy = false;
    }
  };
  dlg.addEventListener('close', onClose);
  dlg.showModal();
  $('scp-path').focus();
}

const menuActions = {
  newSession: () => openModal(),
  newLocalTab: () => createTab({ type: 'local' }, 'local'),
  splitColumns: () => setSplit(true, 'columns'),
  splitRows: () => setSplit(true, 'rows'),
  splitClose: () => setSplit(false),
  reconnect: () => { if (activeId !== null) reconnectTab(activeId); },
  sendTrigger: () => openTriggerDialog(),
  cancelTrigger: () => {
    const t = focusedRecord();
    if (t && t.sendTrigger) cancelSendTrigger(t);
    else setStatus('No armed trigger on the focused tab.', true);
  },
  closeTab: () => {
    if (activeId === null) return;
    window.harbor.close(activeId).catch(() => {});
    disposeTab(activeId);
  },
  renameTab: () => renameActiveTab(),
  duplicateTab: () => duplicateActiveTab(),
  saveWorkspace: () => saveWorkspace(),
  restoreWorkspace: () => restoreWorkspace(),
  quit: () => window.close(),
  copy: () => copyTerminalSelection(focusedRecord()),
  pasteDialog: () => { void openPasteDialog(); },
  localMode: () => {
    const t = focusedRecord();
    if (!t || t.zone !== 'center') { setStatus('No focused terminal for Local Mode.', true); return; }
    setLocalMode(t, !t.localMode);
  },
  windowOpacity: async () => {
    const v = await promptDialog({
      title: 'Window Opacity', okLabel: 'Apply',
      choices: OPACITY_CHOICES.map((n) => [String(n), `${n}%`]),
      prefill: String(currentOpacity),
      note: 'Whole window only — applies on Apply; Cancel changes nothing.',
    });
    if (v === null) return;
    applyWindowOpacity(Number(v));
  },
  selectAll: () => { const t = activeTerm(); if (t) t.term.selectAll(); },
  clearSelection: () => { const t = activeTerm(); if (t) t.term.clearSelection(); },
  clearBuffer: () => { const t = activeTerm(); if (t) t.term.clear(); },
  find: () => toggleSearch(true),
  findNext: () => { toggleSearch(true); doSearch('next'); },
  findPrev: () => { toggleSearch(true); doSearch('prev'); },
  searchOnline: () => openSearchDialog(),
  terminalMouse: () => openMouseDialog(),
  lockScreen: () => { if (!anyDialogOpen()) screenLockUI.open(); },
  bookmark: () => {
    const t = centerTabs.get(activeId);
    if (!t || t.disposed) { setStatus('No active center session to bookmark.', true); return; }
    if (t.term.buffer.active.type !== 'normal') { setStatus('Cannot bookmark in alternate buffer.', true); return; }
    try {
      if (typeof t.term.registerMarker !== 'function') throw new Error('no marker');
      const marker = t.term.registerMarker(0);
      if (!marker) throw new Error('no marker');
      const n = t.bookmarks.length + 1;
      const entry = { marker, label: `Mark ${n} — line ${t.term.buffer.active.cursorY + 1}`, kind: 'bookmark' };
      t.bookmarks.push(entry);
      marker.onDispose(() => {
        const i = t.bookmarks.indexOf(entry);
        if (i >= 0) t.bookmarks.splice(i, 1);
        if (t.id === activeId && !t.disposed) queueMicrotask(rebuildOutline);
      });
      while (t.bookmarks.length > 100) t.bookmarks.shift().marker.dispose();
      rebuildOutline();
      setStatus('Bookmark added to Outline.');
    } catch { setStatus('Could not place bookmark.', true); }
  },
  gotoTop: () => { const t = activeTerm(); if (t) t.term.scrollToTop(); },
  gotoBottom: () => { const t = activeTerm(); if (t) t.term.scrollToBottom(); },
  toggleLeft: () => {
    document.body.classList.toggle('hide-left');
    rebuildFiler();
    layoutPanes();
  },
  toggleRight: () => {
    document.body.classList.toggle('hide-right');
    layoutPanes();
  },
  toggleBottom: () => {
    document.body.classList.toggle('hide-bottom');
    layoutPanes();
  },
  toggleTransfer: () => transferDock.toggle(),
  toggleFocus: () => {
    const on = !document.body.classList.contains('focus-mode');
    document.body.classList.toggle('focus-mode', on);
    $('btn-focus').setAttribute('aria-pressed', String(on));
    rebuildFiler();
    layoutPanes();
  },
  zoomIn: () => setTerminalFontSize(terminalFontSize + 1),
  zoomOut: () => setTerminalFontSize(terminalFontSize - 1),
  zoomReset: () => setTerminalFontSize(DEFAULT_FONT_SIZE),
  refreshSerial: () => refreshDevices(),
  tunnels: () => openTunnels(),
  modemTransfer: () => openModemDialog(),
  onekeys: () => openManager(),
  quickCommands: () => quickBar.openManager(),
  toggleQuickBar: () => quickBar.setVisible(!quickBar.visible()),
  syncInput: () => openSyncDialog(),
  syncStopAll: () => stopAllSync(),
  cancelAccount: () => {
    const t = activeId !== null ? centerTabs.get(activeId) : null;
    if (t && t.accountArm && !t.accountArm.done) {
      t.accountArm.stop();
      setStatus('Account OneKey replies stopped for this tab.');
    } else {
      setStatus('No armed Account OneKey on the active tab.', true);
    }
  },
  palette: () => runPicker('actions'),
  themeDark: () => applyTheme('dark'),
  themeLight: () => applyTheme('light'),
  themeContrast: () => applyTheme('contrast'),
  openTabs: () => runPicker('tabs'),
  closeTabsRight: () => closeTabsRight(),
  toggleAutoLog: async () => {
    try {
      const st = await window.harbor.autoLog('status');
      if (st.enabled) {
        const r = await window.harbor.autoLog('disable');
        setStatus(r.disabled
          ? 'Auto-logging off — files already recording keep going until the session ends or you stop their log.'
          : 'Auto-logging was already off.');
      } else {
        const r = await window.harbor.autoLog('enable');
        if (r.canceled) return;
        setStatus(`Auto-logging on — new sessions record to ${r.directory}.`);
      }
    } catch (err) {
      setStatus(`Auto-logging: ${err.message}`, true);
    }
  },
  toggleLog: async () => {
    const t = activeId !== null ? centerTabs.get(activeId) : null;
    if (!t || t.disposed) { setStatus('No active center tab to log.', true); return; }
    try {
      if (t.logActive) {
        await window.harbor.sessionLog(t.id, 'stop');
        t.logActive = false;
        setStatus('Session output log stopped.');
        refreshDocks();
      } else {
        const r = await window.harbor.sessionLog(t.id, 'start');
        if (r.canceled) return;
        if (centerTabs.get(t.id) !== t) return;
        t.logActive = true;
        setStatus('Session output is being recorded to the chosen file (16 MiB cap).');
        refreshDocks();
      }
    } catch (err) {
      setStatus(`Session log: ${err.message}`, true);
    }
  },
  tabColor: async () => {
    const t = activeId !== null ? centerTabs.get(activeId) : null;
    if (!t || t.disposed) { setStatus('No active center tab to color.', true); return; }
    const v = await promptDialog({
      title: 'Tab Color', okLabel: 'Apply',
      choices: TAB_COLOR_CHOICES,
      prefill: t.color || '',
      note: 'Appearance only — colors never change the session protocol or endpoint.',
    });
    if (v === null) return;
    if (centerTabs.get(t.id) !== t) return; // replaced during the dialog
    t.color = v || null;
    applyTabColor(t);
    rebuildExplorer();
    setStatus(v ? `Tab color set to ${v}.` : 'Tab color reset to default.');
  },
  scpTransfer: () => openScpDialog(),
  modeInfo: () => setStatus('Display modes are not configurable in Harbor Terminal.'),
  about: async () => {
    let ver = '';
    try { ver = ` ${await window.harbor.appVersion()}`; } catch { /* pre-package */ }
    setStatus(`Harbor Terminal${ver || ''} — independent tabbed terminal (local, SSH, SFTP, TCP, Telnet, serial).`);
  },
};

const MENUS = [
  ['Session', [
    ['New Session…', 'newSession', '⌘N'],
    ['New Local Tab', 'newLocalTab'],
    ['sep'],
    ['Send Text Trigger…', 'sendTrigger'],
    ['Cancel Send Text Trigger', 'cancelTrigger'],
    ['sep'],
    ['Reconnect', 'reconnect'],
    ['Close Active Tab', 'closeTab'],
    ['Rename Active Tab…', 'renameTab'],
    ['Duplicate Active Tab', 'duplicateTab'],
    ['sep'],
    ['Open Tabs…', 'openTabs', '⌘⇧O'],
    ['Close Tabs to Right', 'closeTabsRight'],
    ['Tab Color…', 'tabColor'],
    ['sep'],
    ['SCP Transfer…', 'scpTransfer'],
    ['sep'],
    ['Save Workspace', 'saveWorkspace'],
    ['Restore Workspace…', 'restoreWorkspace'],
    ['sep'],
    ['Session Output Log…', 'toggleLog'],
    ['Auto-Logging…', 'toggleAutoLog'],
    ['sep'],
    ['Quit', 'quit'],
  ]],
  ['Edit', [
    ['Copy', 'copy'],
    ['Paste…', 'pasteDialog'],
    ['sep'],
    ['Select All', 'selectAll'],
    ['Clear Selection', 'clearSelection'],
    ['Clear Buffer', 'clearBuffer'],
    ['sep'],
    ['Terminal Mouse…', 'terminalMouse'],
  ]],
  ['Search', [
    ['Command Palette…', 'palette', '⌘⇧P / ⌥;'],
    ['sep'],
    ['Find…', 'find', '⌘F'],
    ['Find Next', 'findNext', '⌥F3'],
    ['Find Previous', 'findPrev', '⌥⇧F3'],
    ['sep'],
    ['Search Online…', 'searchOnline'],
  ]],
  ['Selection', [
    ['Bookmark Cursor Line', 'bookmark'],
    ['sep'],
    ['Select All', 'selectAll'],
    ['Clear Selection', 'clearSelection'],
  ]],
  ['Goto', [
    ['Scroll to Top', 'gotoTop'],
    ['Scroll to Bottom', 'gotoBottom'],
  ]],
  ['View', [
    ['Toggle Explorer/Filer (upper)', 'toggleLeft'],
    ['Toggle Session/Outline/Agent (lower)', 'toggleRight'],
    ['Toggle Sender/Shell Dock', 'toggleBottom'],
    ['Transfer', 'toggleTransfer'],
    ['Quick Bar', 'toggleQuickBar'],
    ['sep'],
    ['Focus Mode', 'toggleFocus', '⌥⏎'],
    ['sep'],
    ['Theme: Workbench Dark', 'themeDark'],
    ['Theme: Harbor Light', 'themeLight'],
    ['Theme: Harbor Contrast', 'themeContrast'],
    ['sep'],
    ['Zoom In', 'zoomIn', window.harbor.isMac ? '⌘+' : 'Ctrl++'],
    ['Zoom Out', 'zoomOut', window.harbor.isMac ? '⌘−' : 'Ctrl+-'],
    ['Reset Zoom', 'zoomReset', window.harbor.isMac ? '⌘0' : 'Ctrl+0'],
    ['sep'],
    ['Window Opacity…', 'windowOpacity'],
  ]],
  ['Mode', [
    ['Local Mode', 'localMode', '⌥⇧⏎'],
    ['sep'],
    ['Lock Screen…', 'lockScreen', 'Ctrl+Alt+L'],
    ['sep'],
    ['Alternate display modes — unavailable', null],
  ]],
  ['Tool', [
    ['Refresh Serial Devices', 'refreshSerial'],
    ['sep'],
    ['Tunnels…', 'tunnels', '⌘⇧U'],
    ['Modem Transfer…', 'modemTransfer'],
    ['sep'],
    ['OneKeys…', 'onekeys', window.harbor.isMac ? '⌘T ⌘K' : 'Ctrl+Shift+K'],
    ['Cancel Account OneKey', 'cancelAccount'],
    ['sep'],
    ['Quick Commands…', 'quickCommands'],
    ['Sync Input…', 'syncInput'],
    ['Stop All Sync Channels', 'syncStopAll'],
  ]],
  ['Window', [
    ['New Local Tab', 'newLocalTab'],
    ['sep'],
    ['Split Side by Side', 'splitColumns'],
    ['Split Stacked', 'splitRows'],
    ['Close Split', 'splitClose'],
    ['sep'],
    ['Close Window', 'quit'],
  ]],
  ['Help', [
    ['About Harbor Terminal', 'about'],
  ]],
];

let openMenuEl = null;

function closeMenus() {
  if (openMenuEl) {
    openMenuEl.classList.remove('open');
    const drop = openMenuEl.querySelector('.menu-drop');
    if (drop) drop.remove();
    openMenuEl = null;
  }
}

// ---------- transient context menus ----------
let popupMenu = null; // { el, cleanups[] }
function closePopupMenu() {
  if (!popupMenu) return;
  const cur = popupMenu;
  popupMenu = null;
  for (const fn of cur.cleanups) { try { fn(); } catch { /* gone */ } }
  cur.el.remove();
}

// Small trusted-click popup used by saved sessions and terminals. Every
// label is textContent; the exact record/profile is captured by the caller,
// so later focus changes cannot retarget the action.
function showPopupMenu(x, y, items) {
  closePopupMenu();
  closeMenus();
  const el = document.createElement('div');
  el.className = 'popup-menu';
  el.setAttribute('role', 'menu');
  const cleanups = [];
  const add = (target, type, fn, opts) => {
    target.addEventListener(type, fn, opts);
    cleanups.push(() => target.removeEventListener(type, fn, opts));
  };
  for (const item of items) {
    if (item === 'sep' || item?.sep) {
      const sep = document.createElement('div');
      sep.className = 'sep';
      el.appendChild(sep);
      continue;
    }
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = item.label;
    b.disabled = !!item.disabled;
    if (item.danger) b.className = 'danger';
    b.setAttribute('role', 'menuitem');
    b.addEventListener('click', (e) => {
      if (!e.isTrusted || b.disabled) return;
      closePopupMenu();
      item.action?.();
    });
    el.appendChild(b);
  }
  document.body.appendChild(el);
  popupMenu = { el, cleanups };
  const closeOutside = (e) => { if (!el.contains(e.target)) closePopupMenu(); };
  const key = (e) => {
    if (e.key === 'Escape') { e.preventDefault(); closePopupMenu(); return; }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
    const buttons = [...el.querySelectorAll('button:not(:disabled)')];
    if (buttons.length === 0) return;
    e.preventDefault();
    const at = buttons.indexOf(document.activeElement);
    const next = e.key === 'Home' ? 0
      : e.key === 'End' ? buttons.length - 1
      : e.key === 'ArrowDown' ? (at + 1 + buttons.length) % buttons.length
      : (at - 1 + buttons.length) % buttons.length;
    buttons[next].focus();
  };
  // Capture phase: a terminal/pane handler must not swallow the outside close.
  add(document, 'pointerdown', closeOutside, true);
  add(document, 'keydown', key, true);
  add(window, 'blur', closePopupMenu);
  add(window, 'resize', closePopupMenu);
  const r = el.getBoundingClientRect();
  el.style.left = `${Math.max(2, Math.min(x, window.innerWidth - r.width - 2))}px`;
  el.style.top = `${Math.max(2, Math.min(y, window.innerHeight - r.height - 2))}px`;
  const first = el.querySelector('button:not(:disabled)');
  if (first) first.focus();
  return closePopupMenu;
}

function buildMenus() {
  const host = $('menu-items');
  for (const [label, items] of MENUS) {
    const wrap = document.createElement('div');
    wrap.className = 'menu-item';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'menu-label';
    btn.textContent = label;
    btn.setAttribute('role', 'menuitem');
    btn.setAttribute('aria-haspopup', 'true');
    const open = () => {
      closeMenus();
      const drop = document.createElement('div');
      drop.className = 'menu-drop';
      drop.setAttribute('role', 'menu');
      for (const item of items) {
        if (item[0] === 'sep') {
          const sep = document.createElement('div');
          sep.className = 'sep';
          drop.appendChild(sep);
          continue;
        }
        const b = document.createElement('button');
        b.type = 'button';
        const [text, action, hint] = item;
        b.innerHTML = hint ? `${text}<span class="hint">${hint}</span>` : text;
        if (!action) {
          b.disabled = true;
        } else {
          b.addEventListener('click', () => {
            closeMenus();
            menuActions[action]();
          });
        }
        drop.appendChild(b);
      }
      wrap.appendChild(drop);
      wrap.classList.add('open');
      openMenuEl = wrap;
    };
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (openMenuEl === wrap) closeMenus(); else open();
    });
    btn.addEventListener('mouseenter', () => {
      if (openMenuEl && openMenuEl !== wrap) open();
    });
    wrap.appendChild(btn);
    host.appendChild(wrap);
  }
  document.addEventListener('click', (e) => {
    if (openMenuEl && !openMenuEl.contains(e.target)) closeMenus();
  });
}

// ---------- event wiring ----------

protocolEl.addEventListener('change', applyProtocolVisibility);

for (const b of BAUD_RATES) {
  const opt = document.createElement('option');
  opt.value = String(b);
  opt.textContent = String(b);
  if (b === 9600) opt.selected = true;
  baudEl.appendChild(opt);
}

$('btn-refresh-devices').addEventListener('click', refreshDevices);

// Filer actions disclosure — closes on choice, Escape (only when open),
// or outside click; focus returns to the summary, never stolen.
const filerMenu = $('filer-menu');
const filerMenuSummary = filerMenu.querySelector('summary');
for (const id of ['filer-mode-local', 'filer-mode-remote', 'filer-open']) {
  $(id).addEventListener('click', () => {
    const refocus = filerMenu.contains(document.activeElement);
    filerMenu.removeAttribute('open');
    if (refocus) filerMenuSummary.focus();
  });
}
filerMenu.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && filerMenu.open) {
    filerMenu.removeAttribute('open');
    filerMenuSummary.focus();
    e.stopPropagation();
  }
});
document.addEventListener('click', (e) => {
  if (filerMenu.open && !filerMenu.contains(e.target)) filerMenu.removeAttribute('open');
});

$('connect-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  // Never submit through a stacked modal — guard duplicate/misrouted events.
  if ($('onekey-manager').open || $('account-dialog').open) return;
  const { request, title, displayTitle, error, accountEntry, endpoint } = buildRequest();
  if (error) {
    showConnectError(error);
    setStatus(error, true);
    return;
  }
  hideConnectError();
  if (accountEntry) {
    // Collect per-connection replies BEFORE spawning; Cancel returns to
    // this dialog, nothing is created.
    const responses = await askAccountResponses(accountEntry, endpoint || title);
    if (!responses) return; // still inside New Session — no spawn
    if (!modalOverlay.open) { responses.fill(''); return; } // modal vanished — drop replies
    closeModal(); // close first so the replies can never linger in an open form
    createTab(request, title, 'center', {
      displayTitle,
      account: { rules: accountEntry.rules, responses },
    });
    return;
  }
  closeModal();
  createTab(request, title, 'center', { displayTitle });
});

$('profile-select').addEventListener('change', () => { /* selection only; Load applies */ });
$('btn-profile-load').addEventListener('click', () => {
  const profiles = loadProfiles();
  const prof = profiles[profileSelect.value];
  if (!prof) {
    setStatus('Select a saved profile first.', true);
    return;
  }
  applyProfile(prof, profileSelect.value);
  profileNameInput.value = profileSelect.value;
  setStatus(`Profile "${profileSelect.value}" loaded into the form.`);
});
$('btn-profile-save').addEventListener('click', () => {
  const name = profileNameInput.value.trim().slice(0, 64);
  if (!name) {
    setStatus('Enter a profile name to save.', true);
    return;
  }
  const profiles = loadProfiles();
  if (!profiles[name] && Object.keys(profiles).length >= MAX_PROFILES) {
    setStatus(`Profile limit reached (${MAX_PROFILES}).`, true);
    return;
  }
  let prof;
  try { prof = currentFormProfile(); }
  catch (err) { setStatus(`Profile not saved: ${err.message}`, true); return; }
  profiles[name] = prof;
  if (storeProfiles(profiles)) {
    refreshProfileSelect();
    profileSelect.value = name;
    setStatus(`Profile "${name}" saved.`);
  }
});
$('btn-profile-delete').addEventListener('click', () => {
  const name = profileSelect.value;
  const profiles = loadProfiles();
  if (!name || !profiles[name]) {
    setStatus('Select a saved profile to delete.', true);
    return;
  }
  delete profiles[name];
  if (storeProfiles(profiles)) {
    refreshProfileSelect();
    profileNameInput.value = '';
    setStatus(`Profile "${name}" deleted.`);
  }
});

// modal (native <dialog>: Escape fires 'cancel'; backdrop clicks target the
// dialog element itself)
$('modal-close').addEventListener('click', closeModal);
$('btn-modal-cancel').addEventListener('click', closeModal);
modalOverlay.addEventListener('cancel', () => closeModal());
modalOverlay.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || $('account-dialog').open) return;
  e.preventDefault(); e.stopPropagation();
  closeModal();
});
modalOverlay.addEventListener('click', (e) => { if (e.target === modalOverlay) closeModal(); });
for (const b of document.querySelectorAll('.ns-navbtn')) {
  b.addEventListener('click', () => switchNsPage(b.dataset.nspage));
}
for (const id of ['btn-new-tab', 'btn-new-session-dock', 'btn-empty-new', 'btn-ctx-new']) {
  $(id).addEventListener('click', (e) => openModal(e.currentTarget));
}

// split / find tools
// One split, two directions. Enabling (or re-picking a direction) keeps the
// active pane and selects an alternate live session as the secondary.
function setSplit(on, direction = 'columns') {
  splitDirection = direction === 'rows' ? 'rows' : 'columns';
  splitEnabled = on;
  splitBtn.setAttribute('aria-pressed', String(splitEnabled));
  if (!splitEnabled) {
    // Closing the split hides the secondary pane — if it was the selected
    // workbench target, fall back to the active center tab (Sender pin
    // untouched).
    if (splitSecondaryId !== null && workbenchTargetId === splitSecondaryId) setWorkbenchTarget(activeId);
    splitSecondaryId = null;
  } else if (splitSecondaryId === null || splitSecondaryId === activeId
    || !centerTabs.has(splitSecondaryId)) {
    splitSecondaryId = null;
    for (const tid of centerTabs.keys()) {
      if (tid !== activeId) { splitSecondaryId = tid; break; }
    }
    if (splitSecondaryId === null) {
      setStatus('Split enabled — open a second tab.', false);
    }
  }
  layoutPanes();
}

splitBtn.addEventListener('click', () => setSplit(!splitEnabled, 'columns'));

$('btn-search').addEventListener('click', () => toggleSearch());
$('btn-find2').addEventListener('click', () => toggleSearch());
$('btn-remote-filer').addEventListener('click', () => {
  const t = centerTabs.get(activeId);
  if (t) void openRemoteFilerFor(t);
});
$('search-close').addEventListener('click', () => toggleSearch(false));
$('search-next').addEventListener('click', () => doSearch('next'));
$('search-prev').addEventListener('click', () => doSearch('prev'));
searchInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') doSearch(e.shiftKey ? 'prev' : 'next');
  if (e.key === 'Escape') toggleSearch(false);
});

reconnectBtn.addEventListener('click', () => { if (activeId !== null) reconnectTab(activeId); });

// --- Shared filer mutations (Local and Remote modes) ---

// A mutation's success is reported on its own; a following refresh is a
// separate step so a refresh failure is never misread as the action
// failing.
async function filerDoMutate(action, name, newName) {
  const remote = filerMode === 'remote';
  // Capture the exact browser state this mutation targets; refresh and
  // busy release may only ever touch that same snapshot — never a
  // replacement connection.
  const rf = remote ? visibleRemoteFiler() : null;
  const refresh = async () => {
    if (remote) {
      if (visibleRemoteFiler() !== rf || !rf) return;
      const res = await window.harbor.sftpNav('refresh', undefined, rf.sessionId);
      if (remoteFiler === rf) { remoteSel = null; Object.assign(rf, res); rebuildFiler(); }
    } else {
      const res = await window.harbor.filerNavigate('refresh');
      localSel = null;
      localFiler = res;
      rebuildFiler();
    }
  };
  const verbs = {
    mkdir: 'Created folder', create: 'Created file', touch: 'Created file',
    copy: 'Copied', rename: 'Renamed', trash: 'Moved to Trash',
    remove: 'Removed file', rmdir: 'Removed folder',
  };
  const done = `${verbs[action]} ${newName ? `"${name}" → "${newName}"` : `"${name}"`}`;
  if (remote) {
    if (!rf || rf.busy) return;
    rf.busy = true;
  } else {
    localOpBusy = true;
  }
  rebuildFiler();
  try {
    const res = remote
      ? await window.harbor.sftpMutate(action, name, newName, rf.sessionId)
      : await window.harbor.filerMutate(action, name, newName);
    // Stale completion: this browser was replaced meanwhile — emit nothing.
    if (remote && remoteFiler !== rf) return;
    if (res.canceled) { setStatus('Canceled.'); return; }
    try {
      await refresh();
      if (remote && remoteFiler !== rf) return;
      setStatus(`${done}.`);
    } catch (e) {
      if (remote && remoteFiler !== rf) return;
      // Action succeeded; only the refresh failed — say so explicitly.
      setStatus(`${done} — refresh failed: ${e.message}`, true);
    }
  } catch (err) {
    if (remote && remoteFiler !== rf) return; // stale: don't touch successor
    setStatus(`${remote ? 'Remote' : 'Filer'}: ${err.message}`, true);
    if (remote && String(err.message).includes('No remote connection')) {
      remoteDrop();
      return;
    }
  } finally {
    if (remote) { if (remoteFiler === rf) rf.busy = false; }
    else { localOpBusy = false; }
    rebuildFiler();
  }
}

function closeFilerForm() {
  $('filer-form').hidden = true;
  filerForm = null;
}

// Bind action, mode, and the source selection when the form is opened —
// the values can't drift if the user switches mode or re-navigates while
// the input is up.
function openFilerForm(action, prefill) {
  const sel = filerMode === 'remote' ? remoteSel : localSel;
  filerForm = { action, mode: filerMode, sel };
  const form = $('filer-form');
  const input = $('filer-form-name');
  form.hidden = false;
  input.value = prefill || '';
  input.placeholder = action === 'rename' || action === 'copy' ? 'new name' : 'name';
  input.focus();
  input.select();
}

$('filer-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const bound = filerForm;
  const value = $('filer-form-name').value;
  closeFilerForm();
  if (!bound || bound.mode !== filerMode) return; // mode changed while editing
  if (bound.action === 'mkdir' || bound.action === 'create' || bound.action === 'touch') {
    filerDoMutate(bound.action, value);
  } else if (bound.sel) { // copy / rename: bound source + new name
    filerDoMutate(bound.action, bound.sel, value);
  }
});
$('filer-form-cancel').addEventListener('click', closeFilerForm);
$('fa-mkdir').addEventListener('click', () => openFilerForm('mkdir'));
$('fa-create').addEventListener('click', () => openFilerForm(filerMode === 'remote' ? 'touch' : 'create'));
$('fa-copy').addEventListener('click', () => {
  if (localSel) openFilerForm('copy', `copy-${localSel}`);
});
$('fa-rename').addEventListener('click', () => {
  if (remoteSel) openFilerForm('rename', remoteSel);
});
$('fa-delete').addEventListener('click', () => {
  if (filerMode === 'remote') {
    const e = remoteFiler && remoteFiler.entries.find((x) => x.name === remoteSel);
    if (e) filerDoMutate(e.kind === 'dir' ? 'rmdir' : 'remove', e.name);
  } else if (localSel) {
    filerDoMutate('trash', localSel);
  }
});

// --- Remote SFTP browser (Filer dock, Remote mode) ---

// The remote browser can only attach to a live center ssh/sftp tab that the
// user already opened; the main process revalidates ownership.
// The remote browser follows the selected workbench record only — never a
// guessed scan of other tabs, so a local/dead/connecting selection can
// never surface a different host's listing.
function remoteTarget(preferred) {
  const t = preferred ?? workbenchTargetRecord();
  if (t && !t.disposed && !t.exited && t.sessionReady
      && (t.kind === 'ssh' || t.kind === 'sftp')) {
    return { id: t.id, label: t.nameSpan.textContent,
      builtin: t.request?.sshClient === 'builtin', record: t };
  }
  return null;
}

// Filer-follows-terminal: while opted in (Remote/Connect/Open Remote Filer)
// and the panel is visible and unlocked, a different selected live SSH owns
// the browser; a distinct new cwd hint on the pinned session navigates.
// Async identity guards make the newest selection win.
function updateFilerFollow() {
  if (filerMode !== 'remote' || !remoteFollow) return;
  if (document.body.classList.contains('hide-left')
      || dockTabs.left !== 'filer'
      || document.body.matches('.screen-is-locked, .lock-error, .focus-mode')) return;
  if (remoteConnecting || remoteDisconnecting || remoteDeferred || remoteFiler?.busy) return;
  const t = workbenchTargetRecord();
  const wanted = t && !t.disposed && !t.exited && t.sessionReady
    && (t.kind === 'ssh' || t.kind === 'sftp') ? t : null;
  if (!wanted) return; // non-SSH selection: view cleared by render, no job
  if (remoteFiler && remoteFiler.sessionId === wanted.id) {
    if (remoteFiler.busy) return;
    if (wanted.cwdHint && !remoteFiler.hintPaused && wanted.cwdHint !== remoteFiler.hint) {
      remoteFiler.hint = wanted.cwdHint;
      remoteNav('path', wanted.cwdHint, { follow: true });
    }
    return;
  }
  // Ordinary connect failures are retried only on a new selection or an
  // explicit request — never in a loop.
  if (remoteFailedId === wanted.id) return;
  void remoteConnect(wanted);
}

// The remote browser is only addressable through the Filer view when it is
// owned by the currently selected terminal — every op gate runs this check
// again after each await/dialog boundary.
function visibleRemoteFiler() {
  if (filerMode !== 'remote' || !remoteFiler || remoteConnecting || remoteDisconnecting
      || document.body.matches('.screen-is-locked, .lock-error, .hide-left, .focus-mode')
      || dockTabs.left !== 'filer' || remoteTarget()?.id !== remoteFiler.sessionId) return null;
  return remoteFiler;
}

function renderRemoteFiler() {
  $('filer-remote-bar').hidden = false;
  const fq = $('filer-filter').value.trim().toLowerCase();
  const rf = visibleRemoteFiler();
  const conn = !!rf;
  const busy = !!(rf && rf.busy);
  $('rf-connect').hidden = conn || Boolean(remoteConnecting);
  $('rf-disconnect').hidden = !remoteFiler && !remoteConnecting;
  $('rf-upload').hidden = !conn;
  $('rf-goto').hidden = !conn;
  $('rf-terminal').hidden = !conn;
  $('rf-connect').disabled = busy;
  $('rf-disconnect').disabled = false; // disconnect always allowed
  $('rf-upload').disabled = busy;
  $('rf-goto').disabled = busy;
  $('rf-terminal').disabled = busy;

  // The Filer panel is a drop surface only while a usable Remote browser is
  // connected; any other state clears the pin.
  if (conn && !busy) {
    filerBox.dataset.fileDrop = 'filer';
    filerBox.dataset.dropSession = rf.sessionId;
    filerBox.title = 'Drop files or folders to upload via SFTP';
  } else {
    delete filerBox.dataset.fileDrop;
    delete filerBox.dataset.dropSession;
    filerBox.removeAttribute('title');
  }

  if (!rf) {
    const target = remoteTarget();
    $('rf-status').textContent = remoteConnecting ? 'Connecting…'
      : remoteDeferred ? 'Waiting for the transfer to finish…'
      : target
      ? `Not connected — Connect browses this SSH connection${target.builtin ? '' : ' via its OpenSSH agent/keys (no prompts, nothing stored)'}`
      : 'Select a live SSH or SFTP tab, then Connect — existing OpenSSH agent/keys/known_hosts only, no prompts in this panel';
    filerCrumbs.hidden = true;
    filerUp.disabled = true;
    filerRefresh.disabled = true;
    return;
  }

  const origin = rf.source === 'terminal' ? 'terminal cwd'
    : rf.source === 'manual' ? 'manual path' : 'login directory';
  $('rf-status').textContent = `${rf.label} — ${origin}${rf.hintError ? ' (terminal folder unavailable)' : ''}`
    + ` — drop files or folders here to upload via SFTP${rf.busy ? ' — busy…' : ''}`;
  filerCrumbs.hidden = false;
  filerCrumbs.textContent = rf.cwd;
  filerUp.disabled = busy || rf.atRoot;
  filerRefresh.disabled = busy;

  if (!rf.entries) {
    const span = document.createElement('span');
    span.className = 'quiet';
    span.textContent = 'Loading…';
    filerBody.appendChild(span);
    return;
  }
  const entries = fq
    ? rf.entries.filter((e) => e.name.toLowerCase().includes(fq))
    : rf.entries;
  if (entries.length === 0) {
    const span = document.createElement('span');
    span.className = 'quiet';
    span.textContent = fq ? 'No matches' : 'Empty folder';
    filerBody.appendChild(span);
  }
  for (const e of entries) {
    const div = document.createElement('div');
    div.className = 'filer-entry' + (remoteSel === e.name ? ' selected' : '');
    div.addEventListener('click', () => { remoteSel = e.name; rebuildFiler(); });
    if (e.kind === 'dir') {
      const link = document.createElement('button');
      link.type = 'button';
      link.className = 'linklike';
      link.textContent = `▸ ${e.name}`;
      link.disabled = busy;
      link.addEventListener('click', () => remoteNav('enter', e.name));
      div.appendChild(link);
    } else {
      const span = document.createElement('span');
      span.className = 'filer-file';
      span.textContent = typeof e.size === 'number'
        ? `${e.name} (${e.kind}, ${e.size} B)` : `${e.name} (${e.kind})`;
      div.appendChild(span);
      if (e.kind === 'file') {
        const dl = document.createElement('button');
        dl.type = 'button';
        dl.className = 'linklike';
        dl.textContent = 'Download';
        dl.disabled = busy;
        dl.addEventListener('click', () => remoteDownload(e.name));
        div.appendChild(dl);
      }
    }
    filerBody.appendChild(div);
  }
  if (rf.truncated) {
    const span = document.createElement('span');
    span.className = 'quiet';
    span.textContent = 'Listing truncated (first 500 entries).';
    filerBody.appendChild(span);
  }
}

// ---------- SFTP Transfer dock ----------
// Main owns the job, channel, and paths; the dock mirrors bounded
// transfer-state events only (one live job per window, history of 20).
const transferDock = createTransferDock({
  $, api: window.harbor, fmtBytes, setStatus, layout: layoutPanes,
  refreshFiler: (m) => {
    if (filerMode === 'remote' && remoteFiler?.sessionId === m.sessionId
      && remoteFiler.cwd === m.cwd) remoteNav('refresh');
  },
});
window.harbor.onSftpTransfer((m) => {
  if (!['done', 'failed', 'canceled'].includes(m?.phase)) return;
  transferRevision += 1;
  remoteDeferred = false;
  updateFilerFollow();
});

// Hover highlight: purely cosmetic — the preload's native dropEffect is the
// authoritative affordance and main re-validates the real drop.
let dropHoverEl = null;
function dropHoverClear() {
  dropHoverEl?.classList.remove('drop-hover');
  dropHoverEl = null;
}
document.addEventListener('dragenter', (e) => {
  if (!Array.from(e.dataTransfer?.types || []).includes('Files')) return;
  const el = e.target?.closest?.('[data-file-drop]') || null;
  if (el !== dropHoverEl) dropHoverClear();
  dropHoverEl = el;
  el?.classList.add('drop-hover');
}, true);
document.addEventListener('drop', dropHoverClear, true);
document.addEventListener('dragend', dropHoverClear, true);
document.addEventListener('dragleave', (e) => {
  if (!e.relatedTarget) dropHoverClear();
}, true);

// ---------- automatic ZMODEM (rz/sz) bar ----------
// Same wire rules as the manual modem dialog: detection alone shows an
// offer; only a real user gesture (Choose… click or a file drop) consents.
const zBar = $('zmodem-auto');
const zBarText = $('zmodem-auto-text');
const zBarProg = $('zmodem-auto-progress');
const zBarChoose = $('zmodem-auto-choose');
const zBarCancel = $('zmodem-auto-cancel');
const zBarDismiss = $('zmodem-auto-dismiss');
const zBarPolicyRow = $('zmodem-auto-policy-row');
const zBarPolicy = $('zmodem-auto-policy');
// Fixed English byte formatter for the transfer track (KiB/MiB/GiB, 2dp).
function fmtBytes(n) {
  if (n >= 1 << 30) return `${(n / (1 << 30)).toFixed(2)} GiB`;
  if (n >= 1 << 20) return `${(n / (1 << 20)).toFixed(2)} MiB`;
  if (n >= 1 << 10) return `${(n / (1 << 10)).toFixed(2)} KiB`;
  return `${n} B`;
}
const dockBottom = $('dock-bottom');
let autoZState = null; // {token, sessionId, direction}

function clearAutoZBar() {
  autoZState = null;
  zBar.hidden = true;
  delete zBar.dataset.phase;
  delete zBar.dataset.owner;
  // The bar may have been appended inside a pane; park it back at its
  // fixed DOM position above the bottom dock.
  if (zBar.parentElement !== document.body) {
    document.body.insertBefore(zBar, dockBottom);
  }
  zBarText.textContent = '';
  zBarProg.removeAttribute('value');
  zBarPolicyRow.hidden = true;
  zBarPolicy.value = 'skip';
}

function autoZRecord(id) {
  const t = centerTabs.get(id) ?? bottomTabs.get(id);
  if (!t || t.disposed || t.exited || !t.sessionReady || t.localMode || t.readOnly) return null;
  return t;
}

// Offer display is looser: the pane exists as soon as the shell does, even
// before sessionReady — only a dead/read-only surface hides the offer.
function autoZOfferable(id) {
  const t = centerTabs.get(id) ?? bottomTabs.get(id);
  if (!t || t.disposed || t.exited || t.localMode || t.readOnly) return null;
  return t;
}

function setZProgress(bytes, total) {
  if (typeof total === 'number') {
    zBarProg.max = Math.max(total, 1);
    zBarProg.value = total === 0 ? 1 : (typeof bytes === 'number' ? bytes : 0);
  } else {
    zBarProg.removeAttribute('value');
  }
}

zBarChoose.addEventListener('click', (e) => {
  if (!e.isTrusted) return;
  const st = autoZState;
  if (!st || anyDialogOpen() || !autoZRecord(st.sessionId)) return;
  if (typeof navigator !== 'undefined' && navigator.userActivation
    && navigator.userActivation.isActive === false) return; // real gesture only
  zBarChoose.disabled = true;
  window.harbor.chooseAutoZ(st.sessionId, st.token, zBarPolicy.value).then((ok) => {
    if (ok === false && autoZState === st) {
      zBarChoose.disabled = false;
      setStatus('Transfer no longer waiting for a selection.', true);
    }
  }).catch(() => { if (autoZState === st) zBarChoose.disabled = false; });
});
zBarCancel.addEventListener('click', () => {
  const st = autoZState;
  if (st) window.harbor.cancelAutoZ(st.sessionId, st.token).catch(() => {});
  zBarCancel.disabled = true;
});
zBarDismiss.addEventListener('click', clearAutoZBar);

window.harbor.onAutoZ((m) => {
  if (!m || typeof m !== 'object') return;
  if (autoZState && m.token !== autoZState.token) return; // stale state event
  if (m.phase === 'offer') {
    const t = autoZOfferable(m.sessionId);
    if (!t) return; // no eligible live pane — leave the offer to expire quietly
    // Same interlocks as a manual transfer: no armed trigger/arm/sender/sync.
    if (t.sendTrigger) cancelSendTrigger(t);
    if (t.accountArm && !t.accountArm.done) t.accountArm.stop();
    if (senderJob && senderJob.targetId === t.id) cancelSenderJobFor(t.id);
    if (t.syncChannel) { t.syncChannel = null; updateSyncBadge(t); }
    autoZState = { token: m.token, sessionId: m.sessionId, direction: m.direction };
    zBarText.textContent = m.direction === 'send'
      ? `${m.endpoint} requests a ZMODEM upload: drop files (Skip) or choose files.`
      : `${m.endpoint} offers a ZMODEM download: choose a folder.`;
    setZProgress(0, undefined);
    zBarChoose.hidden = false;
    zBarChoose.disabled = false;
    zBarChoose.textContent = m.direction === 'send' ? 'Choose files…' : 'Choose folder…';
    zBarCancel.hidden = false;
    zBarCancel.disabled = false;
    zBarDismiss.hidden = true;
    zBarPolicyRow.hidden = false;
    zBarPolicy.value = 'skip';
    // 'newer-or-larger' is a wire (send) policy; 'newer-and-larger' is a
    // local receive-only policy — the other direction never sees it.
    for (const option of zBarPolicy.options) {
      const off = (option.value === 'newer-or-larger' && m.direction === 'receive')
        || (option.value === 'newer-and-larger' && m.direction === 'send');
      option.hidden = option.disabled = off;
    }
    zBar.dataset.phase = 'offer';
    // The track lives at the bottom of the offering pane, not the window.
    zBar.dataset.owner = m.sessionId;
    t.pane.append(zBar);
    zBar.hidden = false;
    return;
  }
  if (m.phase === 'wire') {
    if (!autoZState) return;
    const n = m.sent !== undefined ? m.sent : (m.received !== undefined ? m.received : null);
    const verb = m.direction === 'send' ? 'Uploading' : 'Downloading';
    const pct = typeof n === 'number' && typeof m.of === 'number' && m.of > 0
      ? `${Math.min(100, Math.round((n / m.of) * 100))}% ` : '';
    const detail = typeof n === 'number' && typeof m.of === 'number'
      ? `${fmtBytes(n)} / ${fmtBytes(m.of)}`
      : (n !== null ? `${n} bytes` : '…');
    const fileNo = m.index !== undefined ? `file ${m.index + 1}` : null;
    zBarText.textContent = `${pct}${verb}`
      + `${m.file || fileNo || detail ? ` (${[m.file ? `${m.file}: ${detail}` : detail, fileNo].filter(Boolean).join(', ')})` : ''}`;
    setZProgress(n, m.of);
    zBarChoose.hidden = true;
    zBarDismiss.hidden = true;
    zBarCancel.hidden = false;
    // Do NOT re-enable Cancel here — the user may already have clicked it.
    zBarPolicyRow.hidden = true;
    zBar.dataset.phase = 'wire';
    zBar.hidden = false;
    return;
  }
  if (m.phase === 'done') {
    autoZState = null;
    delete zBar.dataset.phase;
    // dataset.owner stays until clearAutoZBar so disposeTab can find it.
    zBarPolicyRow.hidden = true;
    const extras = [
      m.skipped ? `${m.skipped} skipped` : null,
      m.resumed ? `${m.resumed} resumed` : null,
      m.warning ? `${m.warning}` : null,
    ].filter(Boolean);
    zBarText.textContent = m.ok
      ? `ZMODEM complete — ${m.count != null ? `${m.count} file(s), ` : ''}${m.bytes ?? 0} bytes.${extras.length ? ` (${extras.join(', ')})` : ''}`
      : `ZMODEM failed: ${m.error || 'transfer failed'}`;
    zBarChoose.hidden = true;
    zBarCancel.hidden = true;
    zBarDismiss.hidden = false;
    zBar.hidden = false;
  }
});

// Keep the live command-line sftp tab affordance visible in Remote mode too.
function renderSftpLinks() {
  const fq = $('filer-filter').value.trim().toLowerCase();
  const sftpTabs = [...centerTabs.values()].filter(
    (t) => t.kind === 'sftp' && !t.exited && !t.disposed
      && (!fq || t.nameSpan.textContent.toLowerCase().includes(fq)));
  for (const t of sftpTabs) {
    const div = document.createElement('div');
    const link = document.createElement('button');
    link.type = 'button';
    link.className = 'linklike';
    link.textContent = `SFTP command line → ${t.nameSpan.textContent}`;
    link.addEventListener('click', () => {
      for (const [id, r] of centerTabs) if (r === t) selectTab(id);
    });
    div.appendChild(link);
    filerBody.appendChild(div);
  }
  markDockEmpty(filerBody);
}

function remoteDrop(message) {
  remoteFiler = null;
  remoteDeferred = false; // a dropped mirror can never strand the deferred wait
  if (message) setStatus(`Remote: ${message}`, true);
  rebuildFiler();
}

async function remoteConnect(preferred) {
  if (remoteConnecting || remoteDisconnecting || remoteDeferred || remoteFiler?.busy
      || document.body.matches('.screen-is-locked, .lock-error')) return;
  const target = remoteTarget(preferred);
  if (!target) {
    setStatus('Remote: select a live SSH or SFTP tab first.', true);
    rebuildFiler();
    return;
  }
  remoteFollow = true; // Connect/Remote opts into following the selection
  remoteFailedId = null;
  const attempt = { id: target.id, canceled: false };
  remoteConnecting = attempt;
  // If a pinned transfer finishes while the handshake runs, its final
  // event bumps the revision — a deferred reply after that must not
  // re-arm a wait that the final already ended.
  const revisionAtStart = transferRevision;
  rebuildFiler();
  try {
    // A terminal-reported cwd (OSC 7/1337) becomes the initial directory on
    // this same pinned connection; without a hint main uses the SFTP login
    // directory. The hint is captured now — a newer report may arrive while
    // the handshake runs and is picked up by reconcile instead.
    const hint = target.record.cwdHint || null;
    const res = await window.harbor.sftpConnect(target.id, hint);
    if (res.deferred) {
      // Main kept the busy pinned browser; the transfer-final event or the
      // next idle reconcile retries — nothing is retried in a loop and no
      // old listing is shown meanwhile (mismatch render hides it). A final
      // that raced this reply already cleared the wait.
      if (transferRevision === revisionAtStart) remoteDeferred = true;
      return;
    }
    // Main now owns this browser. Mirror the successful result even when
    // the selection moved on or Disconnect landed mid-flight — skipping
    // the update is what let a destroyed session's stale mirror resurface.
    // visibleRemoteFiler() decides whether it is addressable now.
    remoteFiler = attempt.canceled ? null : {
      sessionId: target.id, label: target.label, busy: false, ...res,
      source: hint && !res.hintFailed ? 'terminal' : 'login',
      hint,
      hintPaused: false,
      hintError: res.hintFailed === true,
    };
    rebuildFiler();
  } catch (err) {
    remoteFiler = null;
    if (remoteFollow && remoteTarget()?.id === target.id) {
      remoteFailedId = target.id;
      setStatus(`Remote connect: ${err.message}`, true);
    }
  } finally {
    if (remoteConnecting === attempt) remoteConnecting = null;
    // A selection made while this connect was in flight reconciles now.
    if (filerMode === 'remote') rebuildFiler();
  }
}


// Direct terminal → Remote Filer handoff: reveal the stacked Filer panel,
// pin the exact terminal record supplied by the user's click (never whatever
// happens to become active later), make it the workbench selection, and
// browse its authenticated SSH/SFTP connection. Main replaces any previous
// browser atomically for this window.
async function openRemoteFilerFor(record) {
  const target = remoteTarget(record);
  if (!target || target.id !== record?.id) {
    setStatus('Remote Filer requires a live SSH or SFTP terminal.', true);
    return;
  }
  if (record.zone === 'bottom') {
    bottomActiveId = record.id;
    for (const [bid, b] of bottomTabs) b.tabBtn.setAttribute('aria-selected', String(bid === record.id));
    setWorkbenchTarget(record.id);
    layoutPanes();
  } else {
    selectTab(record.id);
  }
  document.body.classList.remove('hide-left', 'focus-mode');
  $('btn-focus')?.setAttribute('aria-pressed', 'false');
  closeFilerForm();
  remoteSel = null;
  remoteFollow = true; // the explicit open opts into following
  remoteFailedId = null;
  filerMode = 'remote';
  $('filer-mode-remote').classList.add('active');
  $('filer-mode-local').classList.remove('active');
  activateDockPanel('left', 'filer');
  rebuildFiler();
  await remoteConnect(record);
}

async function remoteDisconnect() {
  // Synchronous cut first: follow off, mirror/selection/form cleared, any
  // in-flight connect attempt canceled so its late success can only clear
  // the mirror — never repopulate. The gate then holds until the IPC
  // settles; a newer connect started after this can never be wiped by it.
  remoteFollow = false; // explicit Disconnect stops auto-reconnect
  remoteDeferred = false;
  remoteSel = null;
  closeFilerForm();
  if (remoteConnecting) remoteConnecting.canceled = true;
  remoteFiler = null;
  remoteDisconnecting = true;
  rebuildFiler();
  try { await window.harbor.sftpDisconnect(); } catch { /* already gone */ }
  remoteDisconnecting = false;
  rebuildFiler();
}

// follow: driven by terminal selection/cwd hints rather than a manual
// click — it must not pause terminal-cwd following on the pinned session.
async function remoteNav(action, name, { follow = false } = {}) {
  const rf = visibleRemoteFiler();
  if (!rf || rf.busy) return;
  rf.busy = true;
  if (!follow && (action === 'enter' || action === 'up' || action === 'path')) {
    rf.hintPaused = true; // manual browsing pauses cwd following
  }
  rebuildFiler();
  try {
    const res = await window.harbor.sftpNav(action, name, rf.sessionId);
    if (remoteFiler !== rf) return; // stale
    if (visibleRemoteFiler() === rf) {
      remoteSel = null;
      closeFilerForm();
    }
    Object.assign(rf, res);
    if (action === 'path') {
      rf.source = follow ? 'terminal' : 'manual';
      rf.hintError = false;
    } else if (action !== 'refresh') {
      rf.source = 'manual';
    }
    rf.busy = false;
    rebuildFiler();
    return true;
  } catch (err) {
    if (remoteFiler !== rf) return false;
    rf.busy = false;
    if (action === 'path' && follow) {
      // The reported terminal folder cannot be listed — keep the current
      // listing (and its real source label) and say so; the recorded hint
      // prevents endless retries.
      rf.hintError = true;
      setStatus(`Remote: terminal folder unavailable — ${err.message}`, true);
    } else {
      setStatus(`Remote: ${err.message}`, true);
    }
    if (String(err.message).includes('No remote connection')
        || String(err.message).includes('Remote browser changed')) remoteDrop();
    else rebuildFiler();
    return false;
  }
}

async function remoteGotoPath() {
  const rf = visibleRemoteFiler();
  if (!rf || rf.busy) return;
  const t = workbenchTargetRecord();
  const note = t?.cwdHint
    ? 'Enter an absolute path on this SSH connection.'
    : 'Enter an absolute path on this SSH connection. This terminal has not reported its directory — run pwd yourself and paste the path here.';
  const v = await promptDialog({
    title: 'Go to path', note, input: true,
    prefill: t?.cwdHint || rf.cwd || '/', okLabel: 'Go', maxLength: 1024,
  });
  if (v === null || visibleRemoteFiler() !== rf) return;
  const path = validRemotePath(v);
  if (!path) { setStatus('Remote: path must be absolute and contain no controls.', true); return; }
  remoteNav('path', path);
}

// 'Terminal folder' resumes following the shell's reported cwd after
// manual browsing paused it; without a hint it points the user at Go to
// path / pwd instead of silently refreshing.
// A deferred connect (main kept the busy browser) or any stale remote view
// reconciles once the pinned transfer reports its final phase.
function remoteTerminalFolder() {
  const rf = visibleRemoteFiler();
  if (!rf || rf.busy) return;
  const t = workbenchTargetRecord();
  rf.hintPaused = false;
  if (t && t.id === rf.sessionId && t.cwdHint && t.cwdHint !== rf.cwd) {
    rf.hint = t.cwdHint;
    remoteNav('path', t.cwdHint, { follow: true });
  } else if (t?.cwdHint) {
    // Already in the terminal's folder — the refresh restores the
    // 'terminal cwd' source label and resumes following on success.
    void remoteNav('refresh', undefined, { follow: true }).then((ok) => {
      if (ok === true && visibleRemoteFiler() === rf && t.cwdHint === rf.cwd) {
        rf.source = 'terminal';
        rf.hintError = false;
        rebuildFiler();
      }
    });
  } else {
    setStatus('Remote: terminal has not reported a directory — use Go to path… (run pwd in the terminal).', true);
  }
}

async function remoteUpload() {
  const rf = visibleRemoteFiler();
  if (!rf || rf.busy) return;
  rf.busy = true;
  rebuildFiler();
  try {
    const res = await window.harbor.sftpUpload(rf.sessionId);
    if (remoteFiler !== rf) return; // stale
    rf.busy = false;
    if (!res.canceled && !res.failed && visibleRemoteFiler() === rf) {
      remoteNav('refresh');
      return;
    }
    rebuildFiler();
  } catch (err) {
    if (remoteFiler !== rf) return; // a successor owns the view — touch nothing
    rf.busy = false;
    setStatus(`Remote upload: ${err.message}`, true);
    if (String(err.message).includes('No remote connection') || String(err.message).includes('Remote browser changed')) remoteDrop();
    else rebuildFiler();
  }
}

async function remoteDownload(name) {
  const rf = visibleRemoteFiler();
  if (!rf || rf.busy) return;
  rf.busy = true;
  rebuildFiler();
  try {
    await window.harbor.sftpDownload(name, rf.sessionId);
    if (remoteFiler !== rf) return; // stale
    rf.busy = false;
    rebuildFiler();
  } catch (err) {
    if (remoteFiler !== rf) return; // a successor owns the view — touch nothing
    rf.busy = false;
    setStatus(`Remote download: ${err.message}`, true);
    if (String(err.message).includes('No remote connection') || String(err.message).includes('Remote browser changed')) remoteDrop();
    else rebuildFiler();
  }
}

// ---- Modem Transfer dialog ----
// One transfer per window; the pinned session is snapshotted at Start and
// the codec lives in main. `modemRun` owns subscriptions + phase for the
// live attempt; every async continuation checks `modemRun === run` so a
// stale callback can never touch a newer form or the wrong session.

const modemDlg = $('modem-dialog');
const modemProgress = $('modem-progress');
const modemErr = $('modem-error');
let modemRun = null; // { target, phase:'choosing'|'wire'|'finalizing', unsubs:[] }
let modemTarget = null; // record pinned at dialog open — never re-looked up

function modemErrShow(m) { modemErr.textContent = m; modemErr.hidden = !m; }

function modemSetButtons() {
  const running = !!modemRun;
  $('modem-start').disabled = running;
  $('modem-protocol').disabled = running;
  $('modem-send').disabled = running;
  $('modem-recv').disabled = running;
  // Cancel Transfer only while the wire is live; the native picker has its
  // own Cancel and 'saving' must finalize.
  $('modem-cancel').disabled = !(modemRun && modemRun.phase === 'wire');
  $('modem-close').disabled = running;
  $('modem-done-close').disabled = running;
}

function modemRecordOk(t) {
  return t && !t.disposed && !t.exited && t.sessionReady
    && !t.localMode && !t.readOnly && t.zone === 'center';
}

function modemEndRun(run) {
  if (modemRun !== run) return;
  for (const u of run.unsubs.splice(0)) { try { u(); } catch { /* gone */ } }
  modemRun = null;
  modemSetButtons();
}

function closeModemDialog() {
  if (!modemDlg.open || modemRun) return; // a live run must cancel/finish first
  modemDlg.close();
  modemTarget = null;
  modemErrShow('');
}

async function openModemDialog() {
  if (modemDlg.open) return;
  const t = senderTargetRecord();
  if (!modemRecordOk(t)) {
    setStatus('No eligible live target for a modem transfer.', true);
    return;
  }
  modemRun = null;
  modemTarget = t;
  $('modem-target').textContent = `Target: ${t.nameSpan ? t.nameSpan.textContent : t.title || 'session'} [${t.kind || '?'}] — pinned`;
  modemProgress.textContent = 'Idle — start the remote counterpart first, then Start.';
  modemErrShow('');
  modemSetButtons();
  modemDlg.showModal();
}

async function modemStart() {
  if (modemRun || !modemDlg.open) return; // no leaked run on double Start
  const t = modemTarget;
  if (!modemRecordOk(t)) { modemErrShow('pinned target is no longer live — reopen the dialog'); return; }
  if (t.modemCapable !== true) {
    modemErrShow('this session cannot carry binary transfers (Telnet, SFTP, tunnels, and Windows ConPTY are unsupported)');
    return;
  }
  // Interlocks on the pinned tab: stop conflicting in-memory streams before
  // the codec owns the wire.
  if (t.sendTrigger) cancelSendTrigger(t);
  if (t.accountArm && !t.accountArm.done) t.accountArm.stop();
  if (senderJob && senderJob.targetId === t.id) cancelSenderJobFor(t.id);
  if (t.syncChannel) { t.syncChannel = null; updateSyncBadge(t); }
  modemErrShow('');

  const run = { target: t, phase: 'choosing', unsubs: [] };
  modemRun = run;
  modemSetButtons();
  modemProgress.textContent = 'Waiting for the native file dialog…';
  // Subscribe BEFORE calling modemStart so no progress/done event is lost.
  run.unsubs.push(
    window.harbor.onModemProgress(t.id, (ev) => {
      if (modemRun !== run) return;
      const pct = ev && ev.of ? ` / ${ev.of} bytes` : ' bytes';
      if (ev && (ev.sent !== undefined)) modemProgress.textContent = `Sent ${ev.sent}${pct}`;
      else if (ev && (ev.received !== undefined)) modemProgress.textContent = `Received ${ev.received}${pct}`;
      else if (ev && ev.started) modemProgress.textContent = 'Transfer running…';
    }),
    window.harbor.onModemDone(t.id, (result) => {
      if (modemRun !== run) return;
      if (result && result.ok) {
        modemProgress.textContent = `Complete — ${result.bytes ?? '?'} bytes transferred.${result.warning ? ` (${result.warning})` : ''}`;
      } else {
        modemProgress.textContent = 'Transfer ended.';
        modemErrShow(result && result.error ? result.error : 'transfer failed');
      }
      modemEndRun(run);
    }),
  );
  const proto = $('modem-protocol').value;
  const direction = $('modem-send').checked ? 'send' : 'receive';
  let res;
  try {
    res = await window.harbor.modemStart(t.id, proto, direction);
  } catch (err) {
    if (modemRun !== run) return;
    modemErrShow(String(err && err.message ? err.message : err).replace(/^.*?Error: /, ''));
    modemProgress.textContent = 'Not started.';
    modemEndRun(run);
    return;
  }
  if (modemRun !== run) return;
  if (!res || !res.started) {
    modemProgress.textContent = res && res.canceled ? 'Canceled at file dialog — nothing was sent.' : 'Not started.';
    modemEndRun(run);
    return;
  }
  run.phase = 'wire';
  modemSetButtons();
  modemProgress.textContent = `${proto.toUpperCase()} ${direction} running — peer counterpart (${direction === 'send' ? 'rx <file>/rb/rz' : 'sx <file>/sb/sz'}) must already be active on the far end.`;
}

$('modem-start').addEventListener('click', (e) => { e.preventDefault(); void modemStart(); });
$('modem-cancel').addEventListener('click', async (e) => {
  e.preventDefault();
  const run = modemRun;
  if (!run || run.phase !== 'wire') return;
  run.phase = 'finalizing';
  modemSetButtons();
  try {
    const ok = await window.harbor.modemCancel(run.target.id);
    if (ok === false && modemRun === run) {
      modemProgress.textContent = 'Finalizing…'; // save/flush in progress
    }
  } catch { /* gone — done event or done-error follows */ }
});
$('modem-close').addEventListener('click', (e) => { e.preventDefault(); closeModemDialog(); });
$('modem-done-close').addEventListener('click', (e) => { e.preventDefault(); closeModemDialog(); });
modemDlg.addEventListener('cancel', (e) => {
  e.preventDefault();
  if (!modemRun) closeModemDialog(); // Escape never abandons a live run
});

// menubar tools
$('btn-tunnels').addEventListener('click', (e) => openTunnels(e.currentTarget));
$('btn-focus').addEventListener('click', () => menuActions.toggleFocus());

// dock filters + bookmark + bottom hide
explorerFilter.addEventListener('input', rebuildExplorer);
sessionFilter.addEventListener('input', renderSessionDock);
outlineFilter.addEventListener('input', rebuildOutline);
$('filer-filter').addEventListener('input', rebuildFiler);
$('filer-open').addEventListener('click', () => {
  if (filerMode === 'remote') remoteConnect(); else filerChoose();
});
$('filer-up').addEventListener('click', () => {
  if (filerMode === 'remote') remoteNav('up'); else filerNavigate('up');
});
$('filer-refresh').addEventListener('click', () => {
  if (filerMode === 'remote') remoteNav('refresh'); else filerNavigate('refresh');
});
$('filer-mode-local').addEventListener('click', () => {
  closeFilerForm();
  localSel = null;
  filerMode = 'local';
  $('filer-mode-local').classList.add('active');
  $('filer-mode-remote').classList.remove('active');
  rebuildFiler();
});
$('filer-mode-remote').addEventListener('click', () => {
  closeFilerForm();
  remoteSel = null;
  remoteFailedId = null; // explicit choice retries a failed target once
  remoteFollow = true; // choosing Remote opts into following the selection
  filerMode = 'remote';
  $('filer-mode-remote').classList.add('active');
  $('filer-mode-local').classList.remove('active');
  rebuildFiler();
});
$('rf-connect').addEventListener('click', () => remoteConnect());
$('rf-disconnect').addEventListener('click', remoteDisconnect);
$('rf-upload').addEventListener('click', remoteUpload);
$('rf-goto').addEventListener('click', remoteGotoPath);
$('rf-terminal').addEventListener('click', remoteTerminalFolder);
$('btn-bookmark').addEventListener('click', () => menuActions.bookmark());
$('btn-hide-bottom').addEventListener('click', () => menuActions.toggleBottom());
$('explorer-gear').addEventListener('click', () => setStatus('Explorer lists open center sessions.'));
$('btn-bottom-new').addEventListener('click', () => {
  // One bottom shell by design: focus the live one, replace an exited one,
  // reopen if it was closed.
  const live = [...bottomTabs.values()].find((t) => !t.disposed && !t.exited);
  if (live) {
    $('dock-tab-shell').click();
    bottomActiveId = live.id;
    senderTargetId = live.id;
    layoutPanes();
    updateSenderTarget();
    try { live.term.focus(); } catch { /* noop */ }
    return;
  }
  for (const [id, t] of bottomTabs) {
    if (t.exited && !t.disposed) disposeTab(id, 'bottom');
  }
  createTab({ type: 'local', auto: true }, 'Shell', 'bottom');
});

// bottom dock view tabs
$('dock-tab-sender').addEventListener('click', () => {
  $('dock-tab-sender').classList.add('active');
  $('dock-tab-shell').classList.remove('active');
  $('sender-view').hidden = false;
  $('bottom-shell-view').hidden = true;
  updateSenderTarget();
});
$('dock-tab-shell').addEventListener('click', () => {
  $('dock-tab-shell').classList.add('active');
  $('dock-tab-sender').classList.remove('active');
  $('sender-view').hidden = true;
  $('bottom-shell-view').hidden = false;
  layoutPanes(); // sets .active on the visible bottom pane before fit
});

// sender
const senderHistory = [];
let historyGen = 0; // bump on off/clear — in-flight sends can never repopulate

function pushSenderHistory(snapshot, gen) {
  if (!$('sender-history').checked || gen !== historyGen) return;
  if (!snapshot || snapshot.fromPaste || !snapshot.text.trim()) return; // nonblank only
  senderHistory.unshift({
    text: snapshot.text, escapes: snapshot.escapes, appendEnter: snapshot.appendEnter,
  });
  if (senderHistory.length > HISTORY_MAX) senderHistory.length = HISTORY_MAX;
}
$('sender-history').addEventListener('change', () => {
  if (!$('sender-history').checked) {
    senderHistory.length = 0;
    historyGen += 1;
  }
});
$('sender-hclear').addEventListener('click', () => {
  senderHistory.length = 0;
  historyGen += 1;
  setStatus('Sender history cleared.');
});

$('sender-mode').addEventListener('change', () => {
  const m = $('sender-mode').value;
  $('sender-delay').value = m === 'char' ? '20' : '100';
});

function senderInputs() {
  // An unedited staged draft sends the canonical payload (exact EOLs) —
  // the DOM-normalized editor value is only a preview of it.
  const text = (stagedSender && senderInput.value === stagedSender.normalized)
    ? stagedSender.text
    : senderInput.value;
  return {
    text,
    mode: $('sender-mode').value,
    delay: Number($('sender-delay').value),
    appendEnter: $('sender-enter').checked,
    escapes: $('sender-escapes').checked,
  };
}

async function senderDoSend() {
  // A staged paste draft pins its original target — focus changes since
  // staging can never redirect it; the pin dies if that session isn't live.
  const target = stagedSender
    ? (centerTabs.get(stagedSender.targetId) ?? bottomTabs.get(stagedSender.targetId))
    : senderTargetRecord();
  if (!target || target.disposed || target.exited || !target.sessionReady
    || target.localMode || target.readOnly) {
    setStatus(stagedSender
      ? 'Staged target is no longer live — clear the draft or re-stage.'
      : 'No live target for Sender.', true);
    return;
  }
  if (senderJob) { setStatus('A paced send is already running.', true); return; }
  const draft = stagedSender;
  const opts = senderInputs();
  let plan;
  try { plan = planSend(opts); }
  catch (err) { setStatus(err.message, true); return; }
  const id = target.id; // bound now; focus changes can never retarget a job
  const label = target.nameSpan.textContent;
  // History snapshot: the exact text+flags being sent, captured now — a
  // user edit mid-flight must not rewrite what was recorded.
  const histSnap = {
    text: opts.text, escapes: opts.escapes, appendEnter: opts.appendEnter,
    fromPaste: senderFromPaste,
  };
  const histGen = historyGen;
  const abort = new AbortController();
  cancelSendTrigger(target, { silent: true }); // a paced job owns the tab while running
  senderJob = { abort, targetId: id };
  senderSend.disabled = true;
  senderScheduleBtn.disabled = true;
  $('sender-cancel').disabled = false;
  try {
    const res = await runSend(plan, {
      write: (unit) => window.harbor.write(id, unit),
      signal: abort.signal,
    });
    if (res.failed) {
      setStatus(`Send to ${label} stopped — target no longer accepting input (${res.sent}/${plan.units.length} sent).`, true);
    } else if (res.aborted) {
      setStatus(`Send canceled after ${res.sent}/${plan.units.length} unit(s).`);
    } else {
      setStatus(`Sent ${plan.units.length} unit(s) to ${label}.`);
      pushSenderHistory(histSnap, histGen);
      // Clear the pin only when it's still the same staged draft the send
      // used — same record, unedited editor, unedited options. Anything
      // else keeps the pin so no clipboard text floats around unpinned.
      const now = senderInputs();
      if (draft && stagedSender === draft && senderInput.value === draft.normalized
        && Object.keys(opts).every((key) => opts[key] === now[key])) {
        stagedSender = null;
        senderFromPaste = false;
        senderInput.value = '';
      }
    }
  } catch (err) {
    setStatus(`Send failed: ${err.message || err}`, true);
  } finally {
    if (senderJob && senderJob.abort === abort) senderJob = null;
    updateSenderTarget();
    $('sender-cancel').disabled = true;
  }
}
senderSend.addEventListener('click', () => { void senderDoSend(); });
// Clearing the editor releases the staged-draft pin; edits keep it (and
// stay out of history) — only a replace/other-source fill un-pins.
senderInput.addEventListener('input', () => {
  if (senderInput.value === '') {
    const had = !!stagedSender;
    stagedSender = null;
    senderFromPaste = false;
    if (had) updateSenderTarget();
  }
});
senderInput.addEventListener('paste', () => {
  // Text pasted straight into the editor is clipboard-origin too.
  senderFromPaste = true;
});
$('sender-cancel').addEventListener('click', cancelSenderJob);

// ---------- scheduled Sender job (dialog pins target + exact plan) ----------

const schedDlg = $('sched-dialog');
const schedErrorEl = $('sched-error');
const schedAfter = $('sched-after');
const schedCount = $('sched-count');
const schedInterval = $('sched-interval');
let schedArm = null; // { record, id, plan, opts, histSnap, draft } — pinned at open

function schedErr(msg) {
  schedErrorEl.textContent = msg || '';
  schedErrorEl.hidden = !msg;
}

// Arming eligibility: a live, writable terminal with no competing input
// stream (trigger, Account OneKey arm, Sync channel, modem/autoZ
// transfer), no unsupported tunnel, and no locked screen. Re-checked on
// confirm; the same predicate is re-checked before every scheduled unit
// for whatever can change while a job waits.
function schedEligible(t) {
  return t && !t.disposed && !t.exited && t.sessionReady
    && t.kind !== 'tunnel' && !t.localMode && !t.readOnly
    && !t.sendTrigger && !t.syncChannel
    && !(t.accountArm && !t.accountArm.done)
    && !(modemRun && modemRun.target === t)
    && !(autoZState && autoZState.sessionId === t.id)
    && !document.body.classList.contains('screen-is-locked');
}

function closeScheduleDialog() {
  if (schedDlg.open) schedDlg.close();
}

schedCount.addEventListener('input', () => {
  schedInterval.disabled = !(Number(schedCount.value) > 1);
});

senderScheduleBtn.addEventListener('click', (e) => {
  if (!e.isTrusted || schedDlg.open) return;
  const target = stagedSender
    ? (centerTabs.get(stagedSender.targetId) ?? bottomTabs.get(stagedSender.targetId))
    : senderTargetRecord();
  if (!schedEligible(target)) {
    setStatus('No eligible live writable target for a scheduled send.', true);
    return;
  }
  if (senderJob) { setStatus('A send is already running.', true); return; }
  const opts = senderInputs();
  let plan;
  try { plan = planSend(opts); }
  catch (err) { setStatus(err.message, true); return; }
  // Pin at open: the exact record object + id, the built plan, the draft
  // and flags it came from, and the history snapshot. Focus or editor
  // changes afterwards can never retarget or resnapshot this job.
  schedArm = {
    record: target, id: target.id, plan, opts,
    histSnap: {
      text: opts.text, escapes: opts.escapes,
      appendEnter: opts.appendEnter, fromPaste: senderFromPaste,
    },
    draft: stagedSender,
  };
  $('sched-target').textContent = `${target.nameSpan.textContent} [${target.kind}] — pinned`;
  $('sched-preview').value = previewPayload(plan);
  schedAfter.value = '5';
  schedCount.value = '1';
  schedInterval.value = '5';
  schedInterval.disabled = true;
  schedErr('');
  schedDlg.showModal();
});

$('sched-confirm').addEventListener('click', (e) => {
  if (!e.isTrusted || !schedDlg.open) return;
  const arm = schedArm;
  if (!arm || !schedEligible(arm.record)) {
    schedErr('The pinned target is no longer available — close and reopen.');
    return;
  }
  if (senderJob) { schedErr('A send is already running.'); return; }
  let schedule;
  try {
    schedule = planSchedule({
      afterSeconds: schedAfter.value,
      count: schedCount.value,
      intervalSeconds: schedInterval.value,
    }, arm.plan);
  } catch (err) { schedErr(err.message); return; }
  closeScheduleDialog(); // wipes schedArm; `arm` still holds the pinned data
  void runScheduledJob(arm, schedule);
});
$('sched-cancel').addEventListener('click', closeScheduleDialog);
$('sched-close').addEventListener('click', closeScheduleDialog);
schedDlg.addEventListener('cancel', (e) => { e.preventDefault(); closeScheduleDialog(); });
schedDlg.addEventListener('close', () => {
  schedArm = null; // closing without confirming (or on lock) wipes the pin
  $('sched-preview').value = '';
  schedErr('');
});

async function runScheduledJob(arm, schedule) {
  const { record: target, id, plan } = arm;
  const label = target.nameSpan.textContent;
  const histGen = historyGen;
  const abort = new AbortController();
  senderJob = { abort, targetId: id, scheduled: true };
  senderSend.disabled = true;
  senderScheduleBtn.disabled = true;
  $('sender-cancel').disabled = false;
  try {
    const res = await runScheduledSend(plan, schedule, {
      // The writer stays bound to the exact pinned session id — never
      // re-resolved through focus or the workbench. Before every unit the
      // same map record must still be there with full arming eligibility
      // (incl. no competing stream), and no modal or locked screen may be
      // up — anything else stops the job without retrying. A rejected IPC
      // write is converted to a stopped round, not a thrown job.
      write: async (unit) => {
        const same = (centerTabs.get(target.id) ?? bottomTabs.get(target.id)) === target;
        if (!same || !schedEligible(target) || anyDialogOpen()) return false;
        try {
          return (await window.harbor.scheduledWrite(id, unit)) === true;
        } catch { return false; }
      },
      signal: abort.signal,
      onProgress: (p) => {
        const text = p.phase === 'waiting'
          ? `Scheduled → ${label}: waiting ${Math.ceil(p.waitMs / 1000)}s before round ${p.round}/${p.count}`
          : `Scheduled → ${label}: sending round ${p.round}/${p.count}`;
        senderStatusEl.textContent = text;
        senderStatusEl.title = text;
      },
    });
    if (res.failed) {
      setStatus(`Scheduled send to ${label} stopped — target or window busy (${res.rounds}/${schedule.count} round(s), ${res.sent} unit(s) sent).`, true);
    } else if (res.aborted) {
      setStatus(`Scheduled send canceled after ${res.rounds}/${schedule.count} round(s), ${res.sent} unit(s).`);
    } else {
      setStatus(`Scheduled send complete: ${res.rounds} round(s), ${res.sent} unit(s) to ${label}.`);
      pushSenderHistory(arm.histSnap, histGen);
      // Same unchanged-draft release as a direct send — a draft edited
      // while the job waited is never silently cleared.
      const now = senderInputs();
      if (arm.draft && stagedSender === arm.draft && senderInput.value === arm.draft.normalized
        && Object.keys(arm.opts).every((key) => arm.opts[key] === now[key])) {
        stagedSender = null;
        senderFromPaste = false;
        senderInput.value = '';
      }
    }
  } catch (err) {
    setStatus(`Scheduled send failed: ${err.message || err}`, true);
  } finally {
    if (senderJob && senderJob.abort === abort) senderJob = null;
    senderStatusEl.textContent = '';
    senderStatusEl.title = '';
    updateSenderTarget();
    $('sender-cancel').disabled = true;
  }
}

// Ctrl/Cmd+Enter sends; a plain Enter inserts a newline in the editor.
senderInput.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !e.shiftKey && !e.altKey) {
    e.preventDefault();
    if (!senderSend.disabled) void senderDoSend();
  }
});

$('sender-suggest').addEventListener('click', async () => {
  const items = senderSuggestionItems();
  if (items.length === 0) { setStatus('No suggestions for this draft.', true); return; }
  const choices = items.slice(0, SUGGEST_MAX).map((it, i) => [String(i),
    it.kind === 'cmd' ? `${it.label} — ${it.command.text.slice(0, 60)}` : it.label]);
  const v = await promptDialog({
    title: 'Sender Suggestions',
    note: 'Fills the editor only — nothing is sent. Covers this dock’s system-scoped Quick Commands and opt-in Sender history, not terminal-wide completion.',
    choices,
    okLabel: 'Use',
  });
  if (v === null) return;
  const it = items[Number(v)];
  if (!it) return;
  stagedSender = null; // a fresh suggestion replaces any staged draft pin
  if (it.kind === 'cmd') {
    senderInput.value = it.command.text;
    $('sender-escapes').checked = it.command.escapes;
    $('sender-enter').checked = it.command.appendEnter;
  } else {
    senderInput.value = it.text;
    $('sender-escapes').checked = it.escapes === true;
    $('sender-enter').checked = it.appendEnter === true;
  }
});

$('tunnels-close').addEventListener('click', closeTunnels);
tunnelsOverlay.addEventListener('click', (e) => { if (e.target === tunnelsOverlay) closeTunnels(); });
$('tun-mode').addEventListener('change', () => {
  const m = $('tun-mode').value;
  $('tun-target-row').hidden = m === 'dynamic';
  $('tun-bind-label').textContent = m === 'remote' ? 'Bind (SSH server loopback)' : 'Bind (this machine)';
  $('tun-rhost-label').textContent = m === 'remote' ? 'Target host (from this machine)' : 'Target host (from SSH server)';
});

$('tunnel-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const mode = ['local','remote','dynamic'].includes($('tun-mode').value) ? $('tun-mode').value : 'local';
  const host = $('tun-host').value.trim();
  const localPort = $('tun-lport').value.trim();
  const remoteHost = $('tun-rhost').value.trim();
  const remotePort = $('tun-rport').value.trim();
  if (!host) { setStatus('Tunnel requires an SSH server host.', true); return; }
  if (!localPort) { setStatus('Tunnel requires a bind port.', true); return; }
  const request = { type: 'tunnel', mode, host, localPort };
  if (mode !== 'dynamic') {
    if (!remotePort) { setStatus('Tunnel requires a target port.', true); return; }
    if (!remoteHost) { setStatus('Tunnel requires a target host.', true); return; }
    request.remoteHost = remoteHost;
    request.remotePort = remotePort;
  }
  const user = $('tun-user').value.trim();
  if (user) request.user = user;
  const port = $('tun-port').value.trim();
  if (port) request.port = port;
  closeTunnels();
  const title = mode === 'dynamic' ? `SOCKS ${localPort}`
    : mode === 'remote' ? `fwd :${localPort}←${remoteHost}:${remotePort}`
    : `fwd ${localPort}→${remoteHost}:${remotePort}`;
  createTab(request, title, 'center');
});

// Centralized modal guard — every global shortcut consults this. Any open
// native <dialog> (New Session, OneKeys, Account, Quick Commands, Sync,
// Paste, SCP, picker, prompt) or the tunnels overlay blocks accelerators.
const anyDialogOpen = () => document.querySelector('dialog[open]') !== null
  || !tunnelsOverlay.hidden;

// WindTerm-observed accelerators (capture phase so xterm never sees them;
// preventDefault only for accepted shortcuts, never on key repeat).
let onekeyChordAt = 0; // pending ⌘T prefix timestamp for the mac ⌘T→⌘K chord
window.addEventListener('blur', () => { onekeyChordAt = 0; });
document.addEventListener('keydown', (e) => {
  // Bare modifier keydowns are not keys for the chord — they neither
  // complete nor reset it (releasing ⌘ then pressing ⌘K must still work).
  if (e.key === 'Meta' || e.key === 'Control' || e.key === 'Shift' || e.key === 'Alt') return;
  const mod = e.metaKey || e.ctrlKey;
  const run = (fn) => { e.preventDefault(); e.stopPropagation(); closeMenus(); fn(); };
  // Terminal font zoom — Cmd(mac)/Ctrl +/- /0. Real text fields keep their
  // own editing keys; the xterm helper textarea does not count as editing.
  // Matched zoom is detected before the repeat early-out so a held combo
  // keeps stepping (clamped) instead of leaking keys into the PTY.
  const zoom = fontShortcut(e, window.harbor.isMac);
  const zoomEl = e.target;
  const editingText = zoomEl instanceof Element
    && !zoomEl.matches('.xterm-helper-textarea')
    && !!zoomEl.closest('input,textarea,select,[contenteditable]:not([contenteditable="false"])');
  const zoomBlocked = () => editingText || anyDialogOpen()
    || document.body.classList.contains('screen-is-locked')
    || document.body.classList.contains('lock-loading');
  if (e.repeat || anyDialogOpen()) {
    if (e.repeat && !zoomBlocked() && zoom && !e.defaultPrevented) {
      run(() => menuActions[zoom]());
    }
    if (!e.repeat) onekeyChordAt = 0; // an intervening dialog key resets
    return;
  }
  if (zoom && !zoomBlocked() && !e.defaultPrevented) { run(() => menuActions[zoom]()); return; }
  if (mod && !e.shiftKey && !e.altKey && (e.key === 'n' || e.key === 'N')) { run(() => menuActions.newSession()); return; }
  if (mod && e.shiftKey && !e.altKey && (e.key === 'u' || e.key === 'U')) { run(() => menuActions.tunnels()); return; }
  // OneKeys: mac chord is the two-key sequence ⌘T then ⌘K within 1s (⌘T is
  // never consumed; any non-matching key resets). Ctrl+Shift+K elsewhere.
  if (window.harbor.isMac) {
    const metaOnly = e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey;
    if (onekeyChordAt !== 0) {
      const within = Date.now() - onekeyChordAt <= 1000;
      onekeyChordAt = 0;
      if (within && metaOnly && (e.key === 'k' || e.key === 'K')) {
        run(() => menuActions.onekeys());
        return;
      }
    }
    if (metaOnly && (e.key === 't' || e.key === 'T')) {
      onekeyChordAt = Date.now(); // prefix only — never consumed
      return;
    }
  } else if (e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey
      && (e.key === 'k' || e.key === 'K')) {
    run(() => menuActions.onekeys());
    return;
  }
  if (e.ctrlKey && e.altKey && !e.metaKey && !e.shiftKey && e.code === 'KeyL') {
    run(() => menuActions.lockScreen());
    return;
  }
  if (e.altKey && !mod && !e.shiftKey && e.key === 'Enter') { run(() => menuActions.toggleFocus()); return; }
  if (e.altKey && !mod && e.shiftKey && e.key === 'Enter') { run(() => menuActions.localMode()); return; }
  if (e.altKey && !mod && !e.shiftKey && (e.code === 'Semicolon' || e.key === ';')) { run(() => menuActions.palette()); return; }
  if (e.altKey && !mod && e.shiftKey && e.key === 'F3') { run(() => menuActions.findPrev()); return; }
  if (e.altKey && !mod && !e.shiftKey && e.key === 'F3') { run(() => menuActions.findNext()); return; }
}, true);

// global keys
document.addEventListener('keydown', (e) => {
  const promptOpen = $('prompt-dialog').open;
  const paletteOpen = $('palette-dialog').open;
  const pickerBlocked = anyDialogOpen();
  if ((e.metaKey || e.ctrlKey) && e.shiftKey && (e.key === 'p' || e.key === 'P')) {
    if (!pickerBlocked) { e.preventDefault(); closeMenus(); runPicker('actions'); }
    return;
  }
  if ((e.metaKey || e.ctrlKey) && e.shiftKey && (e.key === 'o' || e.key === 'O')) {
    if (!pickerBlocked) { e.preventDefault(); closeMenus(); runPicker('tabs'); }
    return;
  }
  if (e.key === 'Escape') {
    if (document.querySelector('dialog[open]')) return; // <dialog> handles its own cancel
    if (!tunnelsOverlay.hidden) { closeTunnels(); return; }
    if (openMenuEl) { closeMenus(); return; }
    if (!searchBar.hidden) { toggleSearch(false); return; }
  }
  if ((e.metaKey || e.ctrlKey) && (e.key === 'f' || e.key === 'F')) {
    if (anyDialogOpen()) return; // don't steal focus from a dialog
    e.preventDefault();
    toggleSearch(true);
  }
});

// ---------- init ----------

initOneKeysUI({
  $, api: window.harbor, promptDialog, setStatus, loadProfiles,
  chooseIdentity: () => window.harbor.chooseIdentity(),
  // A Manager save while New Session is open re-resolves the exact binding
  // unless the user already made an explicit manual choice.
  onSaved: () => {
    if (modalOverlay.open && !manualOneKey && loadedProfileName) applyBoundOneKey(loadedProfileName);
    else refreshOneKeySelect();
  },
});
wireManagerControls();
$('btn-onekey-manager').addEventListener('click', (e) => openManager(e.currentTarget));
quickBar = createQuickBar({
  $, setStatus, promptDialog, target: quickCommandTarget,
  effectiveSystem: (t) => terminalSettings.effectiveSystem(
    t.request && t.request.system, t.kind,
    window.harbor.isMac ? 'darwin' : 'win32',
    t.request && t.request.shell),
  write: (id, text) => window.harbor.write(id, text),
});
$('st-lock').addEventListener('click', () => { if (!anyDialogOpen()) screenLockUI.open(); });

// ---------- Search Online ----------
const searchDlg = $('search-dialog');
const searchQuery = $('search-query');
const searchEngine = $('search-engine');
const searchError = $('search-error');

let searchGeneration = 0;
const searchForm = $('search-online-form');
const searchGo = $('search-go');

function openSearchDialog() {
  if (anyDialogOpen()) return;
  searchGeneration += 1;
  searchError.textContent = '';
  searchQuery.value = '';
  searchEngine.value = 'google';
  searchGo.disabled = false;
  // Prefill from the focused terminal's selection only — no mutation or
  // auto-send; overlong/control selections stay blank.
  const t = focusedRecord();
  let sel = '';
  try { sel = t && t.term ? (t.term.getSelection() || '') : ''; } catch { sel = ''; }
  if (sel && sel.length <= 1024
    && new TextEncoder().encode(sel).length <= 1024
    && !/[\x00-\x1f\x7f-\x9f]/.test(sel)) {
    searchQuery.value = sel;
  }
  searchDlg.showModal();
  searchQuery.focus();
}

function closeSearchDialog() {
  if (!searchDlg.open) return;
  searchGeneration += 1;
  searchQuery.value = '';
  searchError.textContent = '';
  searchGo.disabled = false;
  searchDlg.close();
}
$('search-dlg-close').addEventListener('click', closeSearchDialog);
$('search-cancel').addEventListener('click', closeSearchDialog);
searchDlg.addEventListener('cancel', (e) => {
  e.preventDefault();
  closeSearchDialog();
});

// Only a trusted submit (real button/Enter) reaches the provider; the
// preload additionally requires an active user gesture.
searchForm.addEventListener('submit', (e) => {
  e.preventDefault();
  if (!e.isTrusted || !searchDlg.open || searchGo.disabled) return;
  const gen = searchGeneration;
  searchGo.disabled = true;
  window.harbor.searchOnline(searchEngine.value, searchQuery.value)
    .then(() => { if (gen === searchGeneration) closeSearchDialog(); })
    .catch((err) => {
      if (gen === searchGeneration) {
        searchError.textContent = err && err.message ? err.message : 'Search failed';
      }
    })
    .finally(() => { if (gen === searchGeneration) searchGo.disabled = false; });
});

// ---------- Screen Lock ----------
// Last init: owns its own dialog; onLocked tears down every stateful
// interactive surface so no queued action writes while locked.
const sshAuth = initSshAuth({ $, api: window.harbor, blocked: anyDialogOpen });
const screenLockUI = initScreenLockUI({
  $, api: window.harbor, setStatus,
  onLocked: () => {
    mouseCopyRecord = null;
    closeMenus();
    closePopupMenu();
    pasteGen += 1;
    closePasteDialog();
    closeTriggerDialog();
    closeScheduleDialog(); // dropping the pin wipes an unconfirmed schedule
    if (searchDlg.open) closeSearchDialog();
    if ($('ssh-auth').open) $('ssh-auth').close(); // wipe + reply(null) via the close handler
    if ($('prompt-dialog').open) $('prompt-dialog').close(); // wipe via its close handler
    closeManager(); // OneKey Manager: drop draft + any revealed value
    quickBar?.closeManager(false);
    { const qbo = $('qb-options'); if (qbo) qbo.open = false; }
    dockResizers?.cancel();
    transferDock.reset();
    remoteDeferred = false; // lock clears any pending deferred-connect wait
    dropHoverClear();
    clearAutoZBar();
    if ($('account-dialog').open) $('acc-cancel').click();
    cancelSenderJob();
    agentDock?.reset(); // wipe pending/history view; disk audit stays
    stagedSender = null;
    senderInput.value = '';
    senderFromPaste = false;
    senderHistory.length = 0;
    historyGen += 1;
    for (const rec of [...centerTabs.values(), ...bottomTabs.values()]) {
      if (rec.accountArm) rec.accountArm.stop();
      cancelSendTrigger(rec, { silent: true });
      if (rec.syncChannel) { rec.syncChannel = null; updateSyncBadge(rec); }
      if (rec.termHost?.dataset.fileDrop) {
        delete rec.termHost.dataset.fileDrop;
        delete rec.termHost.dataset.dropSession;
      }
    }
    delete filerBox.dataset.fileDrop;
    delete filerBox.dataset.dropSession;
    updateSenderTarget();
  },
  onUnlocked: () => {
    // Sync snapshots sent while locked were dropped main-side — reset the
    // signature so the current names/ready state is re-pushed, then reload.
    agentSessionsSent = '';
    layoutPanes();
    refreshDocks();
    agentDock?.reload(); // bridge stayed off — state view just refreshes
    void refreshOneKeys();
  },
  onReady: () => {
    try {
      const savedOp = Number(localStorage.getItem('harbor.opacity'));
      if (OPACITY_CHOICES.includes(savedOp) && savedOp !== 100) applyWindowOpacity(savedOp);
    } catch { /* private mode */ }
    refreshDevices();
    // One dedicated bottom shell; center starts empty.
    if (!centerTabs.size && !bottomTabs.size) createTab({ type: 'local', auto: true }, 'Shell', 'bottom');
    layoutPanes();
    refreshDocks();
    void refreshOneKeys();
  },
});

agentDock = initAgentDock({
  $, api: window.harbor,
  hooks: {
    findRecord: (id) => centerTabs.get(id) ?? bottomTabs.get(id) ?? null,
    // Focus the exact tab the user selected — never a nearest substitute.
    focusRecord: (id) => {
      const c = centerTabs.get(id);
      if (c && !c.disposed) { selectTab(id); return true; }
      const b = bottomTabs.get(id);
      if (b && !b.disposed) {
        // Reveal the bottom dock and the Shell view — a target hidden
        // behind a collapsed dock or the Sender view can never be "shown".
        document.body.classList.remove('hide-bottom');
        if ($('bottom-shell-view').hidden) $('dock-tab-shell').click();
        b.tabBtn.click();
        return true;
      }
      return false;
    },
    senderJobFor: (id) => (senderJob && senderJob.targetId === id ? senderJob : null),
    modemBusy: (t) => Boolean(
      (modemRun && modemRun.target === t)
      || (autoZState && autoZState.sessionId === t.id)),
    anyDialogOpen,
    isLocked: () => document.body.classList.contains('screen-is-locked'),
    setStatus,
  },
});
initDockTabs();
quickBar.setVisible(
  (() => { try { return localStorage.getItem('harbor.quickbar.visible') !== '0'; } catch { return true; } })(),
  { announce: false });
dockResizers = installDockResizers({
  $,
  blocked: () => document.body.classList.contains('screen-is-locked')
    || document.body.classList.contains('lock-loading') || anyDialogOpen(),
});
$('acc-close').addEventListener('click', () => { if ($('account-dialog').open) $('account-dialog').close(); });
buildMenus();
if (window.harbor.isMac) $('window-title').hidden = false;
applyTheme(storedThemeKey(), { announce: false });
for (const t of terminalSettings.TERMINAL_TYPES) {
  const o = document.createElement('option');
  o.value = t; o.textContent = t;
  $('f-term').appendChild(o);
}
$('f-term').value = terminalSettings.DEFAULT_TERMINAL_TYPE;
applyProtocolVisibility();
refreshProfileSelect();
// refreshDevices + first bottom shell + layout run inside screen-lock
// onReady above (after the authoritative state check resolves).
