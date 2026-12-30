import { buildWorkspace, parseWorkspace, WORKSPACE_STORAGE_KEY } from './workspace.mjs';
import { cleanLabel, cleanGroup, cleanDescription } from './session-metadata.mjs';
import {
  PROFILE_FIELDS_BY_PROTOCOL, cleanStoredProfiles,
  cleanRecentSessions, mergeRecentProfiles, profileConnectionKey,
  profileFromRequest, planSessionProfile,
} from './session-profiles.mjs';
import { THEMES, DEFAULT_THEME, THEME_STORAGE_KEY, resolveThemeKey } from './themes.mjs';
import { entryKindFor, entryCompatible, bindingFingerprint, findBinding, setBinding, makeSshEntry, identityFor, createMatcher, ARM_TIMEOUT_MS, SCAN_BOUND } from './onekeys.mjs';
import { initOneKeysUI, openManager, wireManagerControls, askAccountResponses, closeManager, refreshOneKeys, getOneKeys } from './onekeys-ui.mjs';
import terminalSettings from '../core/terminal/settings.cjs';
import highlightEngine from '../core/terminal/highlight-engine.cjs';
import { createQuickBar } from './quickbar-ui.mjs';
import { createPinnedSearches, normalizePinnedSearchTerm, searchDecorationsForSwatch } from './pinned-search.mjs';
import { planSend, runSend, preparePaste, bracketWrap,
  SENDER_MAX_TEXT } from './sender-text.mjs';
import { planSchedule, runScheduledSend, previewPayload } from './scheduled-send.mjs';
import { installSenderEditor, resolveSenderTargets, writeSenderTargetsSequential } from './sender-ui.mjs';
import { initAgentDock } from './agent-ui.mjs';
import { needsSendReview, interpretEscapes } from './terminal-text.mjs';
import { createSendTrigger, validateTriggerPattern, TRIGGER_REPLY_MAX } from './send-trigger.mjs';
import { initScreenLockUI } from './screen-lock-ui.mjs';
import { initSshAuth } from './ssh-auth-ui.mjs';
import { attachShellOutline, pastedCommandMarker } from './shell-outline.mjs';
import {
  formatOutlineTime, isSafeOutlineCommand, orderOutlineEntries, outlineBookmarkLabel,
  outlineFollowScrollTop, outlineReplayDecision, pairOutlineEntries,
  readOutlineTimePreference, writeOutlineTimePreference,
} from './outline-ux.mjs';
import { copyHostValue, outlineCommandsForExport } from './context-actions.mjs';
import { attachTerminalGutter } from './terminal-gutter.mjs';
import { createTerminalHighlighter } from './terminal-highlighter.js';
import { createLogViewer } from './log-viewer.mjs';
import { createTypedCommandRecorder } from './typed-outline.mjs';
import { wireTerminalHints } from './terminal-hints.mjs';
import { createAgentSentView } from './agent-sent-view.mjs';
import { createAgentResultView } from './agent-result-view.mjs';
import { installDockResizers, fontShortcut, normalizeFontSize, DEFAULT_FONT_SIZE, TERMINAL_FONT_KEY, cleanDockTabs, DOCK_TAB_KEY, nextDuplicateTitle } from './workbench.mjs';
import { installSessionTabs } from './session-tabs.mjs';
import { createTransferDock } from './transfer-dock.mjs';
import { finishAutoZProgress, isAutoZEventCurrent } from './auto-z-progress.mjs';
import { MOUSE_PREFS_KEY, MOUSE_PREFS, parseMousePrefs } from './terminal-mouse.mjs';
'use strict';

import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon } from '@xterm/addon-search';
import '@xterm/xterm/css/xterm.css';

const $ = (id) => document.getElementById(id);
const DEFAULT_HIGHLIGHT_RULES = highlightEngine.DEFAULT_RULES;
const HIGHLIGHT_ENABLED_KEY = 'harbor.highlight.enabled';
let highlightRules = DEFAULT_HIGHLIGHT_RULES;
let highlightEnabled = (() => {
  try { return localStorage.getItem(HIGHLIGHT_ENABLED_KEY) !== '0'; } catch { return true; }
})();
let highlightAccessEnabled = true;
let highlightLoadGeneration = 0;
let lastHighlightWarning = '';

function reportHighlightWarnings(warnings) {
  if (!warnings.length) {
    lastHighlightWarning = '';
    return;
  }
  const first = warnings[0];
  const message = `Log highlighting: ${first.message}${warnings.length > 1
    ? ` (${warnings.length} warnings)` : ''}`;
  if (message === lastHighlightWarning) return;
  lastHighlightWarning = message;
  setStatus(message, true);
}

async function reloadHighlightRules() {
  const generation = ++highlightLoadGeneration;
  try {
    const result = await window.harbor.highlightRead();
    if (generation !== highlightLoadGeneration) return;
    highlightRules = Array.isArray(result?.rules) ? result.rules : DEFAULT_HIGHLIGHT_RULES;
    for (const record of [...centerTabs.values(), ...bottomTabs.values()]) {
      record.terminalHighlighter?.reloadRules(highlightRules);
    }
    reportHighlightWarnings(Array.isArray(result?.warnings) ? result.warnings : []);
  } catch (error) {
    if (generation !== highlightLoadGeneration) return;
    reportHighlightWarnings([{
      message: `rules could not be loaded: ${String(error?.message || error).slice(0, 120)}`,
    }]);
  }
}

function setHighlightingEnabled(value) {
  highlightEnabled = value === true;
  try { localStorage.setItem(HIGHLIGHT_ENABLED_KEY, highlightEnabled ? '1' : '0'); } catch { /* private mode */ }
  for (const record of [...centerTabs.values(), ...bottomTabs.values()]) {
    record.terminalHighlighter?.setEnabled(highlightEnabled);
  }
}

async function setHighlightAccess(value) {
  const requested = value === true;
  try {
    const result = await window.harbor.agentHighlightAccess(requested);
    if (!result || result.ok !== true) throw new Error(result?.error || 'access is unavailable');
    highlightAccessEnabled = result.enabled === true;
    setStatus(highlightAccessEnabled
      ? 'dsh may add log highlight rules when takeover is active.'
      : 'dsh log highlight rule access disabled.');
  } catch (error) {
    setStatus(`Highlight rule access was not changed: ${String(error?.message || error)}.`, true);
  }
}

async function openHighlightRules() {
  try {
    const result = await window.harbor.highlightOpen();
    if (!result?.ok) setStatus(`Could not open highlight rules: ${result?.error || 'unavailable'}.`, true);
    else setStatus(`Highlight rules: ${result.path}`);
  } catch (error) {
    setStatus(`Could not open highlight rules: ${String(error?.message || error)}.`, true);
  }
}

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
const searchRegex = $('search-regex');
const searchCount = $('search-count');
const searchLimit = 5000;
let searchTarget = null;
let searchTimer;
let searchTermsShown = '';
const pinnedSearches = createPinnedSearches({
  createAddon: createPinnedHighlighter,
  onChange: () => { updateSearchHits(); renderSearchTerms(); },
});
const splitBtn = $('btn-split');
const modalOverlay = $('modal-overlay');
const emptyState = $('empty-state');
const ctxChip = $('ctx-chip');
const ctxTarget = $('ctx-target');
const ctxRail = document.querySelector('.ctx-rail');
const ctxTimeGutter = $('ctx-time-gutter');
const ctxNotesToggle = $('ctx-notes-toggle');
const measureTimeBtn = $('btn-measure-time');
const reconnectBtn = $('btn-reconnect');
const ctxTakeover = $('ctx-takeover');
const takeoverBtn = $('btn-takeover');
const bottomTakeover = $('bottom-takeover');
const bottomTakeoverBtn = $('btn-bottom-takeover');
const explorerList = $('explorer-list');
const explorerFilter = $('explorer-filter');
const sessionList = $('session-list');
const sessionFilter = $('session-filter');
const tunnelsOverlay = $('tunnels-overlay');
const tunnelList = $('tunnel-list');
const outlineBody = $('outline-body');
const outlineFilter = $('outline-filter');
const outlineMarkName = $('outline-mark-name');
const outlineResend = $('outline-resend');
const outlineFollow = $('outline-follow');
const outlineTime = $('outline-time');
const outlineOptions = $('outline-options');
try { outlineTime.checked = readOutlineTimePreference(localStorage); }
catch { outlineTime.checked = false; }
const senderInput = $('sender-input');
const senderSend = $('sender-send');
const senderTarget = $('sender-target');
const senderStatusEl = $('sender-status');

const centerTabs = new Map(); // center sessions
const bottomTabs = new Map(); // dedicated bottom shell zone
let activeId = null;
let splitSecondaryId = null;
let terminalGutterEnabled = false;
let terminalTimeMeasuring = false;
const LOG_GUTTER_KEY = 'harbor.logs.gutter.v1';
let logGutterPrefs = (() => {
  try {
    const raw = JSON.parse(localStorage.getItem(LOG_GUTTER_KEY) || 'null');
    return { time: raw?.time !== false, notes: raw?.notes !== false };
  } catch { return { time: true, notes: true }; }
})();
let splitEnabled = false;
let splitDirection = 'columns'; // 'columns' side-by-side | 'rows' stacked
let bottomActiveId = null;
let senderTargetId = null; // last terminal the user explicitly focused
let workbenchTargetId = null; // last selected terminal, for Outline

const BAUD_RATES = [110,300,600,1200,2400,4800,9600,14400,19200,38400,57600,115200,128000,230400,256000,460800,921600];
const LEGACY_PROFILE_KEY = 'harbor.profiles';
const LEGACY_RECENT_KEY = 'harbor.recentSessions';
const MAX_PROFILES = 50;
const MAX_RECENT = 16;
const MAX_TABS = 16;
const PROTOCOLS = new Set(Object.keys(PROFILE_FIELDS_BY_PROTOCOL));
let quickBar = null; // assigned at init; read by sender/quickbar hooks
let dockResizers = null; // dock-edge grips; cancel() discards a live drag
let cancelSessionTabDrag = null; // center-tab pointer drag; cancel() discards it without reordering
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
  const valid = side === 'left' ? ['explorer']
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
      const order = side === 'left' ? ['explorer'] : ['session', 'outline', 'agent'];
      const step = e.key === 'ArrowRight' ? 1 : -1;
      const next = order[(order.indexOf(dockTabs[side]) + step + order.length) % order.length];
      activateDockPanel(side, next);
      $(`dock-tab-${next}`)?.focus();
    });
  }
  activateDockPanel('left', dockTabs.left, { persist: false });
  activateDockPanel('right', dockTabs.right, { persist: false });
}

// ---------- durable Session/Recent metadata ----------
// Endpoint metadata is kept in a bounded userData file beside the OneKey
// vault. It is not a credential store: cleaners above allow only protocol,
// endpoint, display metadata, and a non-secret OneKey entry reference.

function readLegacyStorageJson(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return { present: false, value: fallback, error: null };
    return { present: true, value: JSON.parse(raw), error: null };
  } catch (error) {
    return { present: true, value: fallback, error };
  }
}

const sessionStoreState = {
  loaded: false,
  exists: false,
  readError: null,   // corrupt/unreadable on-disk state — writes prohibited
  writeError: null,  // last persistence failure — memory state is retained
  profiles: Object.create(null),
  recent: [],
  writeChain: Promise.resolve(),
  writeSeq: 0,
};
let sessionStoreInitPromise = null;

function cloneProfiles(profiles) {
  const copy = Object.create(null);
  for (const [name, prof] of Object.entries(profiles || {})) {
    copy[name] = Object.assign(Object.create(null), prof);
  }
  return copy;
}

function cloneRecent(list) {
  return (Array.isArray(list) ? list : []).map((item) => {
    const row = {
      title: item.title,
      prof: Object.assign(Object.create(null), item.prof),
    };
    if (item.entryId) row.entryId = item.entryId;
    return row;
  });
}

function sessionSnapshot() {
  return {
    version: 1,
    profiles: cleanStoredProfiles(cloneProfiles(sessionStoreState.profiles), MAX_PROFILES),
    recent: cleanRecentSessions(cloneRecent(sessionStoreState.recent), MAX_RECENT),
  };
}

function sessionStoreWritable() {
  return sessionStoreState.loaded && !sessionStoreState.readError;
}

// Serial persistence queue: each job carries a complete immutable snapshot.
// A failure never rolls back the in-memory state; the user is told, and a
// later write retries with the latest complete snapshot.
function queueSessionStoreWrite() {
  if (!sessionStoreWritable()) return false;
  const snapshot = sessionSnapshot();
  const seq = ++sessionStoreState.writeSeq;
  const job = sessionStoreState.writeChain
    .then(() => window.harbor.writeSessionStore(snapshot));
  sessionStoreState.writeChain = job.then(
    () => {
      sessionStoreState.exists = true;
      if (seq === sessionStoreState.writeSeq) sessionStoreState.writeError = null;
    },
    (err) => {
      const detail = String(err && err.message ? err.message : err).slice(0, 180);
      sessionStoreState.writeError = detail;
      setStatus(`Session metadata could not be written to disk: ${detail}. Changes remain in memory and will be retried by the next save.`, true);
    },
  );
  return true;
}

// Testable idle/flush hook. It resolves true once initialization and all
// currently queued writes have settled; with a timeout it resolves false
// instead of blocking the UI path for longer than the caller's budget.
function flushSessionStoreWrites(timeoutMs = 0) {
  const idle = initializeSessionStore().then(() => sessionStoreState.writeChain);
  if (!timeoutMs) return idle.then(() => true);
  return Promise.race([
    idle.then(() => true),
    new Promise((resolve) => setTimeout(() => resolve(false), timeoutMs)),
  ]);
}
Object.defineProperty(window, '__harborSessionStoreFlush', {
  value: flushSessionStoreWrites,
  configurable: false,
  enumerable: false,
  writable: false,
});

// Synchronous readers return defensive copies so callers can edit a planned
// profile set without mutating the durable cache before storeProfiles accepts
// the change (and without later cleanup mutating objects already queued).
function loadProfiles() {
  return cloneProfiles(sessionStoreState.profiles);
}

function loadRecent() {
  return cloneRecent(sessionStoreState.recent);
}

function storeRecent(list) {
  if (!sessionStoreState.loaded) return false;
  if (sessionStoreState.readError) {
    setStatus(`Session storage is unavailable: ${sessionStoreState.readError}`, true);
    return false;
  }
  sessionStoreState.recent = cleanRecentSessions(list, MAX_RECENT);
  return queueSessionStoreWrite();
}

// Called after a center session is ready: keep the endpoint at the front of
// Recent history. Permanent entries are maintained independently in profiles.
function recordRecentSession(record) {
  if (!record || record.kind === 'local' || record.zone !== 'center') return;
  const prof = profileFromRequest(record.request);
  if (!prof) return;
  const entryId = record.request?.oneKeyId || record.serialOneKeyId || record.accountEntryId || null;
  const title = (record.nameSpan?.textContent || record.title || 'session').slice(0, 64);
  const key = profileConnectionKey(prof);
  const list = loadRecent().filter((r) => profileConnectionKey(r.prof) !== key);
  const item = { title, prof };
  if (entryId) item.entryId = entryId;
  list.unshift(item);
  if (storeRecent(list)) renderSessionDock();
}

function storeProfiles(profiles) {
  if (!sessionStoreState.loaded) {
    setStatus('Session storage is still loading; try again in a moment.', true);
    return false;
  }
  if (sessionStoreState.readError) {
    setStatus(`Session storage is unavailable: ${sessionStoreState.readError}`, true);
    return false;
  }
  sessionStoreState.profiles = cleanStoredProfiles(profiles, MAX_PROFILES);
  return queueSessionStoreWrite();
}

function legacyStorageErrorDetail(error) {
  return String(error && error.message ? error.message : error).slice(0, 180);
}

function initializeSessionStore() {
  if (sessionStoreInitPromise) return sessionStoreInitPromise;
  sessionStoreInitPromise = (async () => {
    let snapshot;
    try {
      snapshot = await window.harbor.readSessionStore();
    } catch (err) {
      sessionStoreState.loaded = true;
      sessionStoreState.readError = String(err && err.message ? err.message : err).slice(0, 180);
      refreshProfileSelect();
      setStatus(`Session metadata could not be read; saved sessions are unavailable: ${sessionStoreState.readError}`, true);
      return false;
    }

    let profiles = cleanStoredProfiles(snapshot.profiles, MAX_PROFILES);
    let recent = cleanRecentSessions(snapshot.recent, MAX_RECENT);
    let overflow = 0;
    let needsInitialWrite = false;
    if (!snapshot.exists) {
      // File creation is the migration marker. The import happens only while
      // sessions.v1.json is absent; once a file exists — even an empty one —
      // deletions are authoritative and legacy entries can never resurrect.
      const legacyProfilesRead = readLegacyStorageJson(LEGACY_PROFILE_KEY, Object.create(null));
      const legacyRecentRead = readLegacyStorageJson(LEGACY_RECENT_KEY, []);
      const legacyError = legacyProfilesRead.error || legacyRecentRead.error;
      if (legacyError) {
        sessionStoreState.loaded = true;
        sessionStoreState.readError = `legacy localStorage could not be parsed: ${legacyStorageErrorDetail(legacyError)}`;
        refreshProfileSelect();
        setStatus(`Session metadata migration is paused: ${sessionStoreState.readError}. Existing legacy keys were left untouched.`, true);
        return false;
      }
      const legacyProfiles = cleanStoredProfiles(legacyProfilesRead.value, MAX_PROFILES);
      const legacyRecent = cleanRecentSessions(legacyRecentRead.value, MAX_RECENT);
      const merged = mergeRecentProfiles(legacyProfiles, legacyRecent, MAX_PROFILES);
      profiles = merged.profiles;
      recent = legacyRecent;
      overflow = merged.overflow;
      needsInitialWrite = legacyProfilesRead.present || legacyRecentRead.present;
    }

    sessionStoreState.profiles = cleanStoredProfiles(profiles, MAX_PROFILES);
    sessionStoreState.recent = cleanRecentSessions(recent, MAX_RECENT);
    sessionStoreState.exists = snapshot.exists;
    // Keep `loaded` false across the migration commit: public store* calls
    // stay locked out, so no later snapshot can race ahead of the file-create
    // write that is the one-time migration marker.
    if (!snapshot.exists && needsInitialWrite) {
      try {
        const initialWrite = sessionStoreState.writeChain
          .then(() => window.harbor.writeSessionStore(sessionSnapshot()));
        sessionStoreState.writeChain = initialWrite.then(() => {}, () => {});
        await initialWrite;
        sessionStoreState.exists = true;
        try {
          localStorage.removeItem(LEGACY_PROFILE_KEY);
          localStorage.removeItem(LEGACY_RECENT_KEY);
          localStorage.removeItem('harbor.sessionProfilesMigration.v1');
        } catch { /* file exists, so failed cleanup cannot resurrect entries */ }
      } catch (err) {
        const detail = String(err && err.message ? err.message : err).slice(0, 180);
        sessionStoreState.loaded = true;
        sessionStoreState.writeError = detail;
        refreshProfileSelect();
        setStatus(`Session metadata could not be migrated to disk: ${detail}. Legacy localStorage was left untouched for the next retry.`, true);
        return false;
      }
    }

    sessionStoreState.loaded = true;
    refreshProfileSelect();
    if (overflow) {
      setStatus(`Some Recent sessions could not be saved: Session is full (${MAX_PROFILES}). Remove a saved session to make room.`, true);
    }
    return true;
  })();
  return sessionStoreInitPromise;
}

function saveSuccessfulSessionProfile(record) {
  if (!record || record.zone !== 'center' || record.request?.auto === true) return;
  const profile = profileFromRequest(record.request);
  if (!profile) return;
  if (record.displayTitle) profile.label = record.displayTitle;
  const profiles = loadProfiles();
  const plan = planSessionProfile(profiles, profile, record.title, MAX_PROFILES);
  if (plan.full) {
    setStatus(`Could not save "${record.title}" to Session: the list is full (${MAX_PROFILES}). Remove a saved session and reconnect to keep it.`, true);
    return;
  }
  if (!plan.added) return;
  if (storeProfiles(plan.profiles)) refreshProfileSelect();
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
// endpoints list SSH presets; serial lists both kinds; tcp/telnet list
// Account presets. Everything else has no OneKey. Manual selection is for the next
// connection only; persistent bindings live in the Manager.
function refreshOneKeySelect() {
  const sel = $('f-onekey');
  const proto = protocolEl.value;
  const prev = sel.value;
  sel.innerHTML = '';
  const none = document.createElement('option');
  none.value = '';
  none.textContent = '(none)';
  sel.appendChild(none);
  for (const e of getOneKeys().entries) {
    if (!entryCompatible(e, proto)) continue;
    const opt = document.createElement('option');
    opt.value = e.id;
    opt.textContent = proto === 'serial' ? `${e.name} (${e.kind === 'ssh' ? 'SSH' : 'Account'})` : e.name;
    sel.appendChild(opt);
  }
  sel.value = prev;
  if (sel.selectedIndex < 0) sel.value = '';
  sel.title = proto === 'ssh'
    ? 'An SSH OneKey can auto-answer password and keyboard-interactive prompts for the built-in SSH client only.'
    : proto === 'serial'
      ? 'An SSH OneKey only preselects a saved password after a serial password prompt. Confirm each send.'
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
  const proto = protocolEl.value;
  return proto === 'serial'
    ? JSON.stringify([proto, deviceEl.value.trim(), portInput.value.trim()])
    : JSON.stringify([hostInput.value.trim(), portInput.value.trim(),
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

// Endpoint edits detach automatic bindings; saved-credential SSH selections
// also detach when manually selected so they cannot follow another endpoint.
function syncAutoBinding() {
  // SSH presets may carry saved credentials — an endpoint change detaches
  // even a manual selection rather than let it follow a different host/device.
  const selected = getOneKeys().entries.find((entry) => entry.id === $('f-onekey').value);
  if ((protocolEl.value === 'ssh' || protocolEl.value === 'serial')
      && selected?.kind === 'ssh' && $('f-onekey').value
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

function serialModemEligible() {
  return $('ser-db').value === '8' && $('ser-flow').value !== 'software';
}

function refreshSerialChrome() {
  const par = { none: 'N', even: 'E', odd: 'O' }[$('ser-par').value] || 'N';
  $('serial-framing').textContent =
    `Current framing: ${$('ser-db').value}-${par}-${$('ser-sb').value}`;
  const ok = serialModemEligible();
  const leaf = document.querySelector('.ns-navbtn[data-nspage="serialmodem"]');
  if (leaf) leaf.disabled = !ok;
  $('serial-modem-note').hidden = !ok;
  $('serial-modem-deny').hidden = ok;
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
  $('ns-serial-tree').hidden = !isSerial;
  if (isSerial) refreshSerialChrome();
  else if (document.querySelector('.ns-page.active[data-nspage^="serial"]')) {
    switchNsPage('session');
  }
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
  // tmux controls live on the Connection page — surface them. Serial stays
  // on Session (device + baud live there now) and refreshes its device list.
  if (modalOverlay.open && val === 'tmux') switchNsPage('connection');
  if (modalOverlay.open && val === 'serial') {
    switchNsPage('session');
    void refreshDevices();
    try { deviceEl.focus(); } catch { /* not ready */ }
  }
}

for (const el3 of [$('ser-db'), $('ser-sb'), $('ser-par'), $('ser-flow')]) {
  el3.addEventListener('change', refreshSerialChrome);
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
  const deviceField = document.querySelector('.field[data-for="device"]');
  if (deviceField && !deviceField.hidden) deviceEl.focus();
  else if (hostField && !hostField.hidden) hostInput.focus();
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
    if (protocolEl.value === 'serial') syncAutoBinding();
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
    return {
      request, title: label || path, displayTitle, accountEntry,
      serialOneKeyId: onekey?.kind === 'ssh' ? onekey.id : null,
      endpoint: ctxLabel(request, path),
    };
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

// Open from the Session dock. The profile is copied through the
// same validated form/build path as the modal, so endpoint validation,
// OneKey binding fingerprints, and Account reply collection cannot diverge.
async function openProfileDirect(name, prof, entryId = null) {
  if (profileOpenBusy) return;
  if (modalOverlay.open) {
    setStatus('Close New Session before opening a saved profile.', true);
    return;
  }
  profileOpenBusy = true;
  try {
    applyProfile(prof, name);
    // A recent-session entry may carry the OneKey id it used — apply it as
    // a manual selection so stored credentials answer prompts on reconnect.
    if (entryId) {
      autoBoundId = null;
      $('f-onekey').value = '';
      sshOneKeyTarget = null;
      const entry = getOneKeys().entries.find((e) => e.id === entryId
        && entryCompatible(e, prof.protocol || 'local'));
      if (entry) {
        $('f-onekey').value = entry.id;
        manualOneKey = true;
        sshOneKeyTarget = entry.kind === 'ssh' ? sshOneKeyEndpoint() : null;
      }
    }
    if (loadProfiles()[name]) {
      profileNameInput.value = name;
      profileSelect.value = name;
    }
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
        account: { entryId: built.accountEntry.id, rules: built.accountEntry.rules, responses },
        serialOneKeyId: built.serialOneKeyId,
        group: prof.group || null,
      });
    } else {
      void createTab(built.request, built.title, 'center', {
        displayTitle: built.displayTitle, serialOneKeyId: built.serialOneKeyId,
        group: prof.group || null,
      });
    }
    setStatus(`Opening "${name}"…`);
    // profileOpenBusy spans the asynchronous createTab startup; a short
    // cooldown also suppresses overlapping open gestures after handoff.
    setTimeout(() => { profileOpenBusy = false; }, 600);
  } catch (err) {
    profileOpenBusy = false;
    setStatus(`Profile "${name}": ${err.message}`, true);
  }
}

// Persist a OneKey binding so the saved profile auto-answers auth on open.
// The fingerprint ties the binding to the exact profile name + endpoint, the
// same rule the New Session dialog uses when it resolves bound OneKeys.
async function bindOneKeyToProfile(finalName, prof, entryId) {
  const fp = bindingFingerprint(finalName, prof.protocol, {
    host: prof.host || '', port: prof.port || '', path: prof.path || '',
    jumpHost: prof.jumpHost || '', jumpPort: prof.jumpPort || '',
  });
  if (!fp) return false;
  const snap = await window.harbor.readOneKeys();
  if (!snap || !snap.store) return false;
  setBinding(snap.store, fp, entryId);
  await window.harbor.saveOneKeys(snap.revision, snap.store, []);
  void refreshOneKeys();
  return true;
}

// Create a fresh SSH OneKey holding the given password and bind it to the
// profile so future opens never prompt. The secret goes straight into the
// OS credential store via onekey:save — it never enters profile metadata.
async function savePasswordAsBoundOneKey(finalName, prof, password) {
  const fp = bindingFingerprint(finalName, prof.protocol, {
    host: prof.host || '', port: prof.port || '', path: prof.path || '',
    jumpHost: prof.jumpHost || '', jumpPort: prof.jumpPort || '',
  });
  if (!fp) return false;
  const snap = await window.harbor.readOneKeys();
  if (!snap || !snap.store) return false;
  const entry = makeSshEntry({ name: `Harbor ${finalName}`.slice(0, 64), user: prof.user || '' });
  snap.store.entries.push(entry);
  setBinding(snap.store, fp, entry.id);
  await window.harbor.saveOneKeys(snap.revision, snap.store,
    [{ id: entry.id, password }]);
  void refreshOneKeys();
  return true;
}

// Save a live session's endpoint as a persistent Session-dock profile.
async function saveSessionAsProfile(record) {
  const prof = profileFromRequest(record.request);
  if (!prof) {
    setStatus(`"${record.title}" cannot be saved as a profile.`, true);
    return;
  }
  const profiles = loadProfiles();
  const name = await promptDialog({
    title: 'Save to Session Dock', input: true,
    prefill: (record.nameSpan?.textContent || '').slice(0, 64), okLabel: 'Save',
    note: 'Saves this connection under Session so it survives restarts.',
  });
  if (name === null) return;
  let finalName;
  try {
    finalName = validProfileName(name, { profiles });
    if (!profiles[finalName] && Object.keys(profiles).length >= MAX_PROFILES) {
      setStatus(`Profile limit reached (${MAX_PROFILES}).`, true);
      return;
    }
  } catch (err) { setStatus(err.message, true); return; }

  // Decide the credential path before writing the profile: reuse the
  // session's own OneKey when it has one; otherwise offer to store a
  // password for SSH endpoints so reopening never prompts.
  const knownEntryId = record.request?.oneKeyId || record.serialOneKeyId || record.accountEntryId || null;
  let password = '';
  if (!knownEntryId && (prof.protocol === 'ssh' || prof.protocol === 'sftp')) {
    const v = await promptDialog({
      title: 'Save Password', input: true, secret: true, okLabel: 'Save',
      note: `Store a password for "${finalName}" so it connects without prompting? Leave empty to be asked on every connect.`,
    });
    if (v === null) return; // cancelled — keep the profile unsaved too
    password = v;
  }

  profiles[finalName] = prof;
  if (!storeProfiles(profiles)) return;
  refreshProfileSelect();

  try {
    if (knownEntryId) {
      await bindOneKeyToProfile(finalName, prof, knownEntryId);
      setStatus(`Saved "${finalName}" to Session with its sign-in — double-click or press Enter to reconnect.`);
    } else if (password) {
      await savePasswordAsBoundOneKey(finalName, prof, password);
      setStatus(`Saved "${finalName}" to Session with the stored password.`);
    } else {
      setStatus(`Saved "${finalName}" to Session — it will ask for credentials on connect.`);
    }
  } catch (err) {
    setStatus(`Profile "${finalName}" saved, but its sign-in could not be stored: ${err.message}`, true);
  }
}

// Open a Recent list entry: same direct-open path as a profile, with the
// recorded OneKey id as a credential hint when it still exists.
function openRecentDirect(item) {
  void openProfileDirect(item.title, item.prof, item.entryId || null);
}

function wireSessionEntry(btn, open) {
  btn.setAttribute('aria-keyshortcuts', 'Enter');
  btn.title = 'Double-click or press Enter to open; right-click for actions';
  btn.addEventListener('dblclick', (e) => {
    if (!e.isTrusted) return;
    e.preventDefault();
    open();
  });
  btn.addEventListener('keydown', (e) => {
    if (!e.isTrusted || e.key !== 'Enter' || e.repeat) return;
    e.preventDefault();
    open();
  });
}

// Promote a Recent entry to a permanent Session profile; when it carried a
// OneKey reference, bind that entry so the profile reconnects unattended.
async function promoteRecentEntry(item) {
  const profiles = loadProfiles();
  const name = await promptDialog({
    title: 'Save to Session Dock', input: true,
    prefill: item.title, okLabel: 'Save',
    note: 'Saves this connection under Session so it survives restarts.',
  });
  if (name === null) return;
  try {
    const finalName = validProfileName(name, { profiles });
    if (!profiles[finalName] && Object.keys(profiles).length >= MAX_PROFILES) {
      setStatus(`Profile limit reached (${MAX_PROFILES}).`, true);
      return;
    }
    profiles[finalName] = item.prof;
    if (!storeProfiles(profiles)) return;
    if (item.entryId) {
      try {
        await bindOneKeyToProfile(finalName, item.prof, item.entryId);
      } catch (err) {
        setStatus(`Saved "${finalName}", but its sign-in could not be bound: ${err.message}`, true);
        refreshProfileSelect();
        return;
      }
    }
    refreshProfileSelect();
    setStatus(`Saved "${finalName}" to Session.`);
  } catch (err) { setStatus(err.message, true); }
}

function showRecentMenu(x, y, item) {
  showPopupMenu(x, y, [
    { label: 'Open', action: () => openRecentDirect(item) },
    'sep',
    { label: 'Save to Session Dock…', action: () => void promoteRecentEntry(item) },
    'sep',
    { label: 'Remove from Recent', action: () => {
      const key = JSON.stringify(item.prof);
      storeRecent(loadRecent().filter((r) => JSON.stringify(r.prof) !== key));
      renderSessionDock();
    }, danger: true },
  ]);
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

async function renameProfileGroup(group) {
  const profiles = loadProfiles();
  const members = Object.keys(profiles).filter((n) => profiles[n].group === group);
  if (!members.length) return;
  const v = await promptDialog({
    title: 'Rename Group', input: true, prefill: group, okLabel: 'Rename',
    note: `Renames "${group}" for ${members.length} saved session(s). Leave empty to move them to Ungrouped.`,
  });
  if (v === null) return;
  try {
    const next = cleanGroup(v);
    for (const n of members) {
      if (next) profiles[n].group = next;
      else delete profiles[n].group;
    }
    if (!storeProfiles(profiles)) return;
    refreshProfileSelect();
    setStatus(next ? `Group "${group}" renamed to "${next}".` : `Group "${group}" dissolved.`);
  } catch (err) { setStatus(err.message, true); }
}

async function dissolveProfileGroup(group) {
  const profiles = loadProfiles();
  const members = Object.keys(profiles).filter((n) => profiles[n].group === group);
  if (!members.length) return;
  const ok = await promptDialog({
    title: 'Dissolve Group', okLabel: 'Dissolve',
    note: `Move ${members.length} saved session(s) in "${group}" to Ungrouped? Sessions themselves are kept.`,
  });
  if (ok !== true) return;
  for (const n of members) delete profiles[n].group;
  if (!storeProfiles(profiles)) return;
  refreshProfileSelect();
  setStatus(`Group "${group}" dissolved.`);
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
    st.textContent = t.exited ? 'exited' : t.logViewer?.phase
      || (t.logActive ? 'recording' : t.sessionReady ? 'running' : 'starting');
    li.append(sq, name, st);
    if (t.color) li.dataset.tabcolor = t.color; else delete li.dataset.tabcolor;
    li.classList.toggle('selected', id === activeId);
    li.addEventListener('click', () => selectTab(id));
    li.addEventListener('contextmenu', (e) => {
      if (!e.isTrusted) return;
      e.preventDefault();
      const items = [
        { label: 'Focus', action: () => selectTab(id) },
        'sep',
      ];
      if (profileFromRequest(t.request)) {
        items.push({ label: 'Save to Session Dock…', action: () => void saveSessionAsProfile(t) });
        items.push('sep');
      }
      showPopupMenu(e.clientX, e.clientY, items);
    });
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
  const savedKeys = new Set(Object.values(profiles).map(profileConnectionKey));
  // Recent entries already represented by any saved name are omitted.
  const recents = loadRecent().filter((r) => {
    if (savedKeys.has(profileConnectionKey(r.prof))) return false;
    if (!q) return true;
    const hay = `${r.title} ${r.prof.label || ''} ${r.prof.host || ''} ${r.prof.path || ''}`.toLowerCase();
    return hay.includes(q);
  });
  if (recents.length) {
    const head = document.createElement('li');
    head.className = 'group';
    head.textContent = 'Recent';
    sessionList.appendChild(head);
    for (const item of recents) {
      const li = document.createElement('li');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'sess-load';
      const sq = document.createElement('span');
      sq.className = `sq ${PROTO_SQ[item.prof.protocol] || 'sq-gray'}`;
      const span = document.createElement('span');
      span.textContent = item.title;
      btn.append(sq, span);
      wireSessionEntry(btn, () => openRecentDirect(item));
      btn.addEventListener('contextmenu', (e) => {
        if (!e.isTrusted) return;
        e.preventDefault();
        showRecentMenu(e.clientX, e.clientY, item);
      });
      li.appendChild(btn);
      sessionList.appendChild(li);
    }
  }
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
    if (!recents.length) {
      const li = document.createElement('li');
      li.className = 'quiet';
      li.textContent = 'No profiles';
      sessionList.appendChild(li);
    }
    return;
  }
  const ordered = [...groups.keys()].sort((a, b) => (a === '' ? -1 : b === '' ? 1 : a.localeCompare(b)));
  for (const g of ordered) {
    const head = document.createElement('li');
    head.className = 'group';
    head.textContent = g === '' ? 'Ungrouped' : g;
    if (g !== '') {
      head.addEventListener('contextmenu', (e) => {
        if (!e.isTrusted) return;
        e.preventDefault();
        showPopupMenu(e.clientX, e.clientY, [
          { label: 'Rename Group…', action: () => void renameProfileGroup(g) },
          'sep',
          { label: 'Dissolve Group', action: () => void dissolveProfileGroup(g), danger: true },
        ]);
      });
    }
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
      wireSessionEntry(btn, () => { void openProfileDirect(name, prof); });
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

sessionList.addEventListener('contextmenu', (e) => {
  if (!e.isTrusted || e.target !== sessionList) return;
  e.preventDefault();
  showPopupMenu(e.clientX, e.clientY, [
    { label: 'New Session…', action: () => openModal(null) },
  ]);
});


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
  syncSearchTarget();
  rebuildOutline();
}

function outlineTargetRecord() {
  return workbenchTargetRecord();
}

let outlineFollowGeneration = 0;
let outlineReplayBusy = false;
let outlineObservedList = null;

function scheduleOutlineFollow(target = outlineTargetRecord()) {
  const generation = ++outlineFollowGeneration;
  requestAnimationFrame(() => {
    if (generation !== outlineFollowGeneration || !outlineFollow.checked
      || outlineTargetRecord() !== target || !outlineBody.getClientRects().length) return;
    outlineBody.scrollTop = outlineFollowScrollTop(
      true, outlineBody.scrollTop, outlineBody.scrollHeight, outlineBody.clientHeight,
    );
  });
}

function settleOutlineRebuild(target, previousScrollTop) {
  if (outlineFollow.checked) {
    scheduleOutlineFollow(target);
    return;
  }
  outlineFollowGeneration += 1;
  outlineBody.scrollTop = outlineFollowScrollTop(
    false, previousScrollTop, outlineBody.scrollHeight, outlineBody.clientHeight,
  );
}

const outlineBodyResize = new ResizeObserver(() => {
  if (outlineFollow.checked) scheduleOutlineFollow();
});
outlineBodyResize.observe(outlineBody);

function outlineReplayBusyFor(t) {
  return !!senderJob || pasteBusy || scpBusy || !!modemRun || !!autoZState
    || !!transferDock?.isBusy?.() || !!t?.sendTrigger || !!t?.syncChannel
    || !!(t?.accountArm && !t.accountArm.done);
}

function outlineReplayAction(entry, t, trusted, approved = false) {
  return outlineReplayDecision({
    entry,
    resend: outlineResend.checked,
    trusted,
    target: t,
    currentTarget: outlineTargetRecord(),
    locked: document.body.classList.contains('screen-is-locked'),
    busy: outlineReplayBusyFor(t),
    bufferType: t?.term?.buffer?.active?.type,
    approved,
  });
}

function outlineJump(entry, t) {
  if (!t || t !== outlineTargetRecord() || t.disposed) {
    setStatus('Outline target changed — no action taken.', true);
    return;
  }
  if (!entry.marker || entry.marker.isDisposed) {
    setStatus(entry.marker ? 'Scrollback trimmed — cannot jump to this Outline entry.'
      : 'This Outline entry has no terminal line to jump to.', true);
    return;
  }
  try { t.term.scrollToLine(entry.marker.line); }
  catch { setStatus('Could not jump to this Outline entry.', true); }
}

async function activateOutlineEntry(event, entry, t) {
  if (!event.isTrusted) return;
  if (entry.kind !== 'command') {
    outlineJump(entry, t);
    return;
  }
  if (outlineReplayBusy) {
    setStatus('Outline resend is busy — wait for the current command to finish.', true);
    return;
  }
  const action = outlineReplayAction(entry, t, event.isTrusted);
  if (action === 'jump') { outlineJump(entry, t); return; }
  if (action === 'ignore') return;
  if (action === 'invalid') {
    setStatus('Outline command contains no usable text, controls, or bidirectional formatting — not sent.', true);
    return;
  }
  if (action === 'blocked') {
    setStatus('Outline resend blocked — target is stale, locked, read-only, busy, or unavailable.', true);
    return;
  }

  outlineReplayBusy = true;
  try {
    let approved = false;
    if (action === 'review') {
      const result = await promptDialog({
        title: 'Review Outline command',
        note: entry.label,
        okLabel: 'Send command',
      });
      if (result === null) return;
      approved = true;
    }
    if (outlineReplayAction(entry, t, true, approved) !== 'send') {
      setStatus('Outline resend blocked — target or permissions changed before sending.', true);
      return;
    }
    const ok = await writePaste(t, `${entry.label}\r`);
    if (ok === true) setStatus(`Resent Outline command to ${t.nameSpan.textContent}.`);
    else setStatus('Outline command could not be sent — target is no longer accepting input.', true);
  } catch {
    setStatus('Outline command could not be sent.', true);
  } finally {
    outlineReplayBusy = false;
  }
}

function addOutlineBookmark(useDraftName = false) {
  const t = outlineTargetRecord();
  if (!t || t.disposed) { setStatus('No live Outline target to bookmark.', true); return false; }
  if (t.term.buffer.active.type !== 'normal') {
    setStatus('Cannot bookmark in alternate buffer.', true);
    return false;
  }
  try {
    if (typeof t.term.registerMarker !== 'function') throw new Error('no marker');
    const marker = t.term.registerMarker(0);
    if (!marker || marker.isDisposed) throw new Error('no marker');
    const line = t.term.buffer.active.cursorY + 1;
    const entry = {
      marker,
      label: outlineBookmarkLabel(useDraftName ? outlineMarkName.value : '', line, t.bookmarks.length + 1),
      kind: 'bookmark',
      sequence: ++t.outlineSequence,
      createdAt: Date.now(),
    };
    t.bookmarks.push(entry);
    marker.onDispose(() => {
      const i = t.bookmarks.indexOf(entry);
      if (i >= 0) t.bookmarks.splice(i, 1);
      if (outlineTargetRecord() === t && !t.disposed) queueMicrotask(rebuildOutline);
    });
    while (t.bookmarks.length > 100) t.bookmarks.shift().marker.dispose();
    rebuildOutline();
    if (useDraftName) outlineMarkName.value = '';
    setStatus('Bookmark added to Outline.');
    return true;
  } catch {
    setStatus('Could not place bookmark.', true);
    return false;
  }
}

// Match each OSC 133 execution to at most one interactive send, while
// both anchors are live. Keep the source even after scrollback is trimmed.
function pairOutlineCommand(entry, shell) {
  if (entry.dupSuppressed || !entry.marker || entry.marker.isDisposed || entry.source === 'dsh-result') return;
  const match = shell.find((x) => !x.paired && x.kind === 'command' && x.label === entry.label
    && x.marker && !x.marker.isDisposed && Math.abs(x.marker.line - entry.marker.line) <= 1);
  if (!match) return;
  pairOutlineEntries(match, entry);
}

function mergedOutlineEntries(t) {
  if (!t || t.disposed) return [];
  const shell = t.shellOutline ? t.shellOutline.entries : [];
  const typed = t.typedEntries || [];
  for (const entry of typed) pairOutlineCommand(entry, shell);
  return orderOutlineEntries(t.bookmarks, shell, typed);
}

async function exportOutlineCommands(t = outlineTargetRecord()) {
  if (!t || t.disposed || t !== outlineTargetRecord()) {
    setStatus('Outline target changed — export not started.', true);
    return;
  }
  const commands = outlineCommandsForExport(mergedOutlineEntries(t));
  if (commands.length === 0) {
    setStatus('No commands to export.');
    return;
  }
  try {
    const result = await window.harbor.exportOutline(commands);
    if (result?.canceled) setStatus('Outline export canceled.');
    else if (result?.empty) setStatus('No commands to export.');
    else if (result?.saved) setStatus(`Exported ${result.count} commands to ${result.name}.`);
    else setStatus('Could not export Outline commands.', true);
  } catch {
    setStatus('Could not export Outline commands.', true);
  }
}

function rebuildOutline() {
  const q = outlineFilter.value.trim().toLowerCase();
  const previousScrollTop = outlineBody.scrollTop;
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
    if (outlineObservedList) outlineBodyResize.unobserve(outlineObservedList);
    outlineObservedList = null;
    settleOutlineRebuild(t, previousScrollTop);
    return;
  }
  if (items.length === 0) {
    const span = document.createElement('span');
    span.className = 'quiet';
    span.textContent = (t.bookmarks.length || (t.shellOutline && t.shellOutline.entries.length)
      || (t.typedEntries && t.typedEntries.length)) ? 'No matching entries' : 'No commands yet';
    outlineBody.appendChild(span);
    outlineBody.classList.add('dock-empty');
    if (outlineObservedList) outlineBodyResize.unobserve(outlineObservedList);
    outlineObservedList = null;
    settleOutlineRebuild(t, previousScrollTop);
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
    if (b.kind === 'command') {
      const agent = b.source === 'dsh' || b.source === 'dsh-result';
      sq.className = 'outline-source ' + (agent ? 'outline-dsh' : 'outline-manual');
      sq.title = agent ? 'dsh' : 'Manual input';
      sq.setAttribute('role', 'img');
      sq.setAttribute('aria-label', sq.title);
    } else sq.className = 'sq sq-blue';
    const name = document.createElement('span');
    name.className = 'outline-label';
    name.textContent = b.label;
    name.title = b.label;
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
    if (outlineTime.checked) {
      const formatted = formatOutlineTime(b.createdAt);
      if (formatted) {
        const time = document.createElement('time');
        time.className = 'outline-time';
        time.dataset.color = String(formatted.colorIndex);
        time.dateTime = new Date(b.createdAt).toISOString();
        time.textContent = formatted.text;
        time.title = formatted.title;
        li.appendChild(time);
      }
    }
    if (!live) {
      if (b.kind !== 'command' || !outlineResend.checked) li.classList.add('outline-nojump');
      li.title = b.marker ? 'Scrollback trimmed — cannot jump' : 'No terminal line to jump to';
    } else li.title = 'Scroll to line';
    if (b.kind === 'command' && outlineResend.checked) {
      li.title = isSafeOutlineCommand(b.label)
        ? (!b.paired && !['manual', 'dsh', 'dsh-result'].includes(b.source)
          ? `Review before sending: ${b.label}` : `Send command: ${b.label}`)
        : 'Command is not safe to resend; click to jump if possible.';
    }
    li.addEventListener('click', (event) => { void activateOutlineEntry(event, b, t); });
    if (b.kind === 'command') {
      li.addEventListener('contextmenu', (event) => {
        if (!event.isTrusted) return;
        event.preventDefault();
        event.stopPropagation();
        showPopupMenu(event.clientX, event.clientY, [
          { label: 'Copy Command', action: () => void copyContextText(b.label) },
          'sep',
          { label: 'Export All Commands…', action: () => void exportOutlineCommands(t) },
        ]);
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
  if (outlineObservedList) outlineBodyResize.unobserve(outlineObservedList);
  outlineObservedList = outlineBody.querySelector('.dock-list');
  if (outlineObservedList) outlineBodyResize.observe(outlineObservedList);
  settleOutlineRebuild(t, previousScrollTop);
}

function syncWindowTitle() {
  if (!window.harbor.isMac) return;
  const t = activeId !== null ? centerTabs.get(activeId) : null;
  $('window-title-text').textContent = t && !t.disposed ? t.nameSpan.textContent : 'Harbor Terminal';
}

function refreshDocks() {
  syncWindowTitle();
  rebuildExplorer();
  rebuildOutline();
  updateCtxRow();
  updateBottomTakeover();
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

function powerShellRequest(request) {
  const hostPlatform = window.harbor.platform || (window.harbor.isMac ? 'darwin' : 'win32');
  return request?.type === 'local' && hostPlatform === 'win32'
    && (!request.shell || request.shell === 'auto' || request.shell === 'powershell');
}

function requestAgentControl(request) {
  if (request?.type === 'logs') return 'logs';
  if (request?.type === 'ssh' && request?.sshClient === 'builtin') return 'ssh';
  if (powerShellRequest(request)) return 'powershell';
  if (request?.type === 'serial') return 'serial';
  return null;
}

function updateBottomTakeover() {
  const t = bottomActiveId !== null ? bottomTabs.get(bottomActiveId) : null;
  const canTake = Boolean(t && !t.disposed && !t.exited && t.agentControl === 'powershell');
  bottomTakeover.hidden = !canTake;
  bottomTakeoverBtn.hidden = !canTake;
  if (!canTake) return;
  const on = t.takeoverActive === true;
  bottomTakeover.classList.toggle('active', on);
  bottomTakeoverBtn.classList.toggle('active', on);
  bottomTakeover.querySelector('.takeover-label').textContent = on
    ? 'dsh takeover' : 'dsh control off';
  bottomTakeoverBtn.textContent = on ? 'Stop' : 'Start';
}

function updateCtxRow() {
  const t = centerTabs.get(activeId);
  if (!t || t.disposed) {
    if (ctxChip.textContent !== '—') ctxChip.textContent = '—';
    ctxChip.className = 'ctx-chip';
    if (ctxTarget.textContent !== 'no session') ctxTarget.textContent = 'no session';
    reconnectBtn.disabled = true;
    ctxTakeover.hidden = true;
    takeoverBtn.hidden = true;
    ctxNotesToggle.hidden = true;
    measureTimeBtn.hidden = false;
    ctxTimeGutter.checked = terminalGutterEnabled;
    return;
  }
  if (ctxChip.textContent !== t.kind) ctxChip.textContent = t.kind;
  ctxChip.className = `ctx-chip proto-${t.kind}`;
  const address = ctxLabel(t.request, t.nameSpan.textContent);
  if (ctxTarget.textContent !== address) ctxTarget.textContent = address;
  reconnectBtn.disabled = !t.exited;
  const isLogs = t.kind === 'logs';
  ctxNotesToggle.hidden = !isLogs;
  measureTimeBtn.hidden = isLogs;
  ctxTimeGutter.checked = isLogs ? t.logTimeEnabled === true : terminalGutterEnabled;
  if (isLogs) ctxNotesToggle.querySelector('input').checked = t.notesColumnEnabled === true;
  // dsh takeover controls live on this same row for built-in SSH, Windows
  // PowerShell, and Serial panes. Main still re-verifies the exact resolved
  // transport/executable before accepting the grant.
  const canTake = Boolean(t.agentControl && !t.exited);
  ctxTakeover.hidden = !canTake;
  takeoverBtn.hidden = !canTake;
  if (canTake) {
    const on = t.takeoverActive === true;
    ctxTakeover.classList.toggle('active', on);
    takeoverBtn.classList.toggle('active', on);
    ctxTakeover.querySelector('.takeover-label').textContent = on
      ? 'dsh takeover' : 'dsh control off';
    takeoverBtn.textContent = isLogs ? (on ? 'Stop dsh' : 'Start dsh') : (on ? 'Stop' : 'Start');
  }
}

async function copyContextText(text) {
  if (!text) return;
  try {
    await window.harbor.copySelection(text);
    setStatus('Copied selection.');
  } catch {
    setStatus('Copy requires a focused window and a user gesture.', true);
  }
}

function contextCopyMenu(event) {
  if (!event.isTrusted) return;
  event.preventDefault();
  const t = centerTabs.get(activeId);
  const selection = window.getSelection();
  const selected = selection && ctxRail.contains(selection.anchorNode)
    && ctxRail.contains(selection.focusNode) ? ctxRailSelectionText(selection) : '';
  const host = copyHostValue(t?.request?.host);
  const address = t && !t.disposed ? ctxLabel(t.request, t.nameSpan.textContent) : '';
  showPopupMenu(event.clientX, event.clientY, [
    { label: 'Copy selection', disabled: !selected, action: () => void copyContextText(selected) },
    'sep',
    { label: 'Copy IP', disabled: !host, action: () => void copyContextText(host) },
    { label: 'Copy address', disabled: !address, action: () => void copyContextText(address) },
  ]);
}

// The rail lays its spans out as flex items, so a drag across chip, separator
// and target serializes with newlines between them even though the rail is a
// single visual line — flatten those breaks back to the spaces the user sees.
function ctxRailSelectionText(selection) {
  return selection ? selection.toString().replace(/\n/g, ' ') : '';
}

function copyContextSelectionOnKey(event) {
  if (!event.isTrusted || !(event.ctrlKey || event.metaKey)
    || typeof event.key !== 'string' || event.key.toLowerCase() !== 'c') return;
  const selection = window.getSelection();
  if (selection && !selection.isCollapsed) {
    const gutter = selection.anchorNode instanceof Element
      ? selection.anchorNode.closest('.terminal-gutter')
      : selection.anchorNode?.parentElement?.closest?.('.terminal-gutter');
    if (gutter && gutter.contains(selection.focusNode)) {
      event.preventDefault();
      void copyContextText(selection.toString());
      return;
    }
  }
  if (!selection || selection.isCollapsed || !ctxRail.contains(selection.anchorNode)
    || !ctxRail.contains(selection.focusNode)) return;
  const target = event.target instanceof Element ? event.target : null;
  const editableKeyTarget = target?.closest('input,textarea,select,[contenteditable]:not([contenteditable="false"])');
  if (editableKeyTarget || anyDialogOpen() || document.body.classList.contains('screen-is-locked')
    || document.body.classList.contains('lock-loading')) return;
  event.preventDefault();
  event.stopPropagation();
  void copyContextText(ctxRailSelectionText(selection));
}

function selectCtxTargetRange(start, end) {
  const textNode = ctxTarget.firstChild;
  if (!textNode || textNode.nodeType !== Node.TEXT_NODE) return;
  const selection = window.getSelection();
  selection.setBaseAndExtent(textNode, start, textNode, end);
}

function selectCtxTargetHost() {
  const text = ctxTarget.textContent;
  if (!text || text === 'no session') return;
  const request = centerTabs.get(activeId)?.request;
  const networkAddress = request && !['local', 'tunnel', 'tmux', 'serial'].includes(request.type)
    && !(request.type === 'logs' && request.offline);
  const host = networkAddress ? copyHostValue(request.host) : '';
  if (host) {
    const displayHost = host.includes(':') ? `[${host}]` : host;
    if (text.startsWith(displayHost) && (text.length === displayHost.length || text[displayHost.length] === ':')) {
      const start = displayHost.startsWith('[') ? 1 : 0;
      selectCtxTargetRange(start, start + host.length);
      return;
    }
  }
  selectCtxTargetRange(0, text.length);
}

const DEFAULT_PORTS = { ssh: '22', sftp: '22', telnet: '23' };

function ctxLabel(request, fallback) {
  if (!request) return fallback;
  if (request.type === 'logs' && request.offline) return request.fileName || fallback;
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

let senderReview = null; // immutable inline Sender review, if armed

function updateSenderTarget() {
  if ($('sender-scope')?.value === 'selected') renderSenderSelected();
  if (senderReview?.targets.some((t) => recordById(t.id) !== t || !schedEligible(t))) {
    senderReview = null;
    reviewEl.hidden = true;
    $('sched-preview').value = '';
  }
  const target = senderTargetRecord();
  if (stagedSender) {
    const pinned = centerTabs.get(stagedSender.targetId) ?? bottomTabs.get(stagedSender.targetId);
    senderTarget.textContent = pinned
      ? `${pinned.nameSpan.textContent} (staged)`
      : '(staged draft — target gone)';
    senderSend.disabled = !pinned || pinned.disposed || pinned.exited
      || !pinned.sessionReady || pinned.localMode || pinned.readOnly || !!senderJob || !!senderReview;
  } else {
    senderTarget.textContent = target ? target.nameSpan.textContent : '(focus a terminal to choose)';
    const scope = $('sender-scope')?.value || 'current';
    const targetBad = !target || target.disposed || target.exited
      || !target.sessionReady || target.localMode || target.readOnly;
    const poolBad = ![...centerTabs.values(), ...bottomTabs.values()]
      .some((t) => t && !t.disposed && !t.exited && t.sessionReady
        && t.kind !== 'tunnel' && !t.localMode && !t.readOnly);
    const selectedBad = scope === 'selected'
      && !$('sender-selected')?.querySelector('input:checked');
    senderSend.disabled = ((scope === 'current' || scope === 'group') ? targetBad : poolBad || selectedBad) || !!senderJob || !!senderReview;
  }
  if (quickBar) quickBar.updateTarget();
}

function updateStatusInfo() {
  const t = centerTabs.get(activeId) || bottomTabs.get(bottomActiveId);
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
    && t.kind !== 'tunnel' && !t.localMode && !t.readOnly) return t;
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
    } else if (t.termHost.dataset.fileDrop) {
      delete t.termHost.dataset.fileDrop;
      delete t.termHost.dataset.dropSession;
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
  syncSearchTarget();
  quickBar?.updateTarget(); // after bottom .active classes settle
  refreshDropTargets();
  updateBottomTakeover();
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
  if (zone === 'center') cancelSessionTabDrag?.(id);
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
    try { b.marker?.dispose(); } catch { /* noop */ }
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
  if (t.retryConnection) {
    void t.retryConnection();
    return;
  }
  const { request, title } = { request: t.request, title: t.title };
  disposeTab(id); // frees the slot so the bound is respected
  createTab(request, title, 'center', {
    displayTitle: t.displayTitle || t.title, duplicateBase: t.duplicateBase, color: t.color,
    serialOneKeyId: t.serialOneKeyId, group: t.group || null,
  });
}

function canOpenLogViewer(record) {
  return Boolean(record && !record.disposed && !record.exited && record.sessionReady
    && record.kind === 'ssh' && record.request?.sshClient === 'builtin');
}

function openLogViewer(source, ticket = null, sudoSource = null, custom = null) {
  if (!canOpenLogViewer(source)) {
    setStatus('Open Log Viewer from a connected built-in SSH tab.', true);
    return null;
  }
  const host = source.request.host || source.title || 'SSH';
  const request = {
    type: 'logs',
    sourceId: source.id,
    host: source.request.host,
    user: source.request.user,
    port: source.request.port,
    sudoSource,
    customCommand: custom?.command || null,
    defaultApp: custom?.defaultApp || '',
  };
  const title = custom ? `Logs (cmd): ${host}` : sudoSource ? `Logs (sudo): ${host}` : `Logs: ${host}`;
  return createTab(request, title, 'center', { logTicket: ticket });
}

function openCommandLogViewer(target) {
  const source = target?.kind === 'logs' ? centerTabs.get(target.request.sourceId) : target;
  if (!canOpenLogViewer(source)) {
    setStatus('Open custom command logs from a connected built-in SSH tab.', true);
    return null;
  }
  if (anyDialogOpen()) return null;
  const dialog = document.createElement('dialog');
  dialog.className = 'log-dialog';
  const form = document.createElement('form');
  form.method = 'dialog';
  const title = document.createElement('h3');
  title.textContent = 'Open logs from command';
  const note = document.createElement('p');
  note.textContent = `Run a custom log command on ${source.request.host}:${source.request.port || 22} using a separate SSH exec channel.`;
  const cmdInput = document.createElement('input');
  cmdInput.type = 'text';
  cmdInput.required = true;
  cmdInput.maxLength = 4096;
  cmdInput.placeholder = 'tail -n 500 -F /var/log/app.log';
  const appInput = document.createElement('input');
  appInput.type = 'text';
  appInput.maxLength = 64;
  appInput.placeholder = 'Optional (auto from log line)';
  const field = (label, input) => {
    const wrapper = document.createElement('label');
    wrapper.className = 'log-field';
    const text = document.createElement('span');
    text.textContent = label;
    wrapper.append(text, input);
    return wrapper;
  };
  const actions = document.createElement('div');
  actions.className = 'log-dialog-actions';
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.textContent = 'Cancel';
  const open = document.createElement('button');
  open.type = 'submit';
  open.textContent = 'Open';
  actions.append(cancel, open);
  form.append(title, note, field('Command', cmdInput), field('Default app', appInput), actions);
  dialog.appendChild(form);
  document.body.appendChild(dialog);
  const close = () => { dialog.close(); dialog.remove(); };
  cancel.addEventListener('click', close);
  dialog.addEventListener('cancel', (event) => { event.preventDefault(); close(); });
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (!event.isTrusted || !cmdInput.value.trim()) return;
    const custom = { command: cmdInput.value.trim(), defaultApp: appInput.value.trim() };
    close();
    void openLogViewer(source, null, null, custom);
  });
  dialog.showModal();
  cmdInput.focus();
}

async function importOfflineLog() {
  if (anyDialogOpen() || document.body.classList.contains('screen-is-locked')) return null;
  try {
    const picked = await window.harbor.pickOfflineLog();
    if (!picked?.ok) {
      if (!picked?.canceled) setStatus(picked?.error || 'Offline log import failed.', true);
      return null;
    }
    return createTab({ type: 'logs', offline: true, fileName: picked.name },
      `Logs: ${picked.name}`, 'center', { offlineToken: picked.token });
  } catch (error) {
    setStatus(`Offline log import failed: ${error.message}`, true);
    return null;
  }
}

async function openSudoLogViewer(viewer) {
  const source = centerTabs.get(viewer.request.sourceId);
  if (!canOpenLogViewer(source)) {
    setStatus('Reconnect the original built-in SSH tab first.', true);
    return;
  }
  if (anyDialogOpen()) return;
  const selected = await promptDialog({
    title: 'Open logs with sudo', okLabel: 'Open with sudo', prefill: 'journal',
    note: `Open a separate read-only tab on ${source.request.host}:${source.request.port || 22}. Only the selected log reader runs with sudo. No password is saved or shared with dsh.`,
    choices: [
      ['journal', 'System journal (journalctl)'], ['syslog', '/var/log/syslog'],
      ['messages', '/var/log/messages'], ['logread', 'Device log (logread)'],
    ],
  });
  if (!selected || viewer.disposed || centerTabs.get(viewer.id) !== viewer
      || centerTabs.get(source.id) !== source || document.body.classList.contains('screen-is-locked')) return;
  return openLogViewer(source, null, selected);
}

async function offerSerialPassword(record, afterSave = false) {
  const token = record.serialToken;
  const current = () => record.serialToken === token && !record.disposed && record.sessionReady
    && record === workbenchTargetRecord() && record.pane.matches('.active, .split-secondary')
    && !record.exited && !record.localMode && !record.readOnly
    && !record.takeoverActive && (!record.accountArm || record.accountArm.done)
    && !document.body.classList.contains('screen-is-locked');
  if (!token || (!afterSave && token === record.offeredToken) || !current() || anyDialogOpen()) return;
  record.offeredToken = token;
  try {
    const { revision, store, credentials } = await window.harbor.readOneKeys();
    if (!current() || anyDialogOpen()) return;
    const saved = new Set(credentials.filter(c => c.hasPassword).map(c => c.id));
    const choices = (store?.entries ?? []).filter(e => saved.has(e.id))
      .map(e => [e.id, `${e.name}${e.user ? ` (${e.user})` : ''} (SSH)`]);
    const device = record.request.path;
    if (!choices.length) {
      if (afterSave) return;
      const manage = await promptDialog({ title: 'Serial password · OneKeys',
        note: device + ' requested a password. Save a password in an SSH OneKey or cancel to type it manually.',
        okLabel: 'Open OneKeys' });
      if (manage && current()) openManager();
      return;
    }
    const entryId = await promptDialog({
      title: 'Serial password · OneKeys',
      note: 'Send the selected password and Enter once to ' + device + '. Cancel to type manually.',
      choices: [['', 'Choose a saved password…'], ...choices],
      prefill: choices.some(([id]) => id === record.serialOneKeyId) ? record.serialOneKeyId : '',
      okLabel: 'Send password',
    });
    if (!entryId || !current()) return;
    const sent = await window.harbor.sendSerialPassword(record.id, token, revision, entryId);
    if (!sent) setStatus('Serial password was not sent. Check the current prompt.', true);
  } catch {
    setStatus('OneKey unavailable. Check the serial prompt and type the password manually.', true);
  } finally {
    if (current() && !anyDialogOpen()) record.term.focus();
  }
}

async function createTab(request, title, zone = 'center', uiOpts = {}) {
  // Session creation must never race the one-time legacy migration or the
  // first read of sessions.v1.json. Initialization resolves false on a
  // corrupt/blocked store; terminal use may continue, but writes stay barred.
  await initializeSessionStore();
  if (uiOpts.allocateDuplicateTitle && uiOpts.duplicateBase) {
    const titles = [...centerTabs.values(), ...bottomTabs.values()]
      .map((record) => record.title || record.nameSpan?.textContent || '');
    title = nextDuplicateTitle(uiOpts.duplicateBase, titles);
    uiOpts = { ...uiOpts, displayTitle: title };
  }
  const map = tabsMapFor(zone);
  if (centerTabs.size + bottomTabs.size >= MAX_TABS) {
    setStatus(`Tab limit reached (${MAX_TABS}); close a tab first.`, true);
    return null;
  }
  const id = crypto.randomUUID().replace(/-/g, '');
  const isLogs = request.type === 'logs';
  const networkTab = zone === 'center' && ['ssh', 'sftp', 'tcp', 'telnet', 'logs'].includes(request.type);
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
  const agentSentView = ['tunnel', 'logs'].includes(request.type) ? null : createAgentSentView(document);
  const initialAgentControl = requestAgentControl(request);
  const supportsAgentResults = ['ssh', 'powershell', 'serial'].includes(initialAgentControl);
  const agentResultView = supportsAgentResults
    ? createAgentResultView(document, { autoOpen: zone !== 'bottom' })
    : null;
  if (agentSentView) pane.appendChild(agentSentView.element);
  if (agentResultView) pane.appendChild(agentResultView.element);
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
    allowProposedApi: true, // SearchAddon uses registerDecoration for highlighted matches.
    overviewRuler: { width: 15 },
    fontFamily: 'Menlo, Consolas, "SF Mono", monospace',
    fontSize: terminalFontSize,
    lineHeight: 1.25,
    cursorBlink: true,
    disableStdin: isLogs,
    ...(isLogs ? { scrollback: 10000 } : {}),
    theme: THEMES[currentTheme].term,
  });
  const fit = new FitAddon();
  const search = new SearchAddon({ highlightLimit: searchLimit });
  term.loadAddon(fit);
  term.loadAddon(search);
  term.open(termHost);

  const record = {
    id, term, fit, search, pane, termHost, banner, syncBanner, lmBanner, li, tabBtn, nameSpan,
    localMode: false, readOnly: isLogs, ggPending: false, sendTrigger: null, trigBanner,
    title: uiOpts.displayTitle || title, request,
    duplicateBase: uiOpts.duplicateBase || null,
    kind: request.type, zone,
    disposed: false, exited: false, sessionReady: false,
    cleanupFns: [], bookmarks: [], typedEntries: [], resizeObserver: null,
    outlineSequence: 0,
    shellOutline: null, typedOutline: null, agentSentView, agentResultView,
    agentControl: initialAgentControl,
    takeoverActive: false,
  };
  if (typeof uiOpts.serialOneKeyId === 'string') record.serialOneKeyId = uiOpts.serialOneKeyId;
  if (typeof uiOpts.group === 'string' && uiOpts.group) record.group = uiOpts.group;
  if (isLogs) {
    record.logTimeEnabled = logGutterPrefs.time;
    record.notesColumnEnabled = logGutterPrefs.notes;
    record.setLogStatus = setStatus;
    record.logViewer = createLogViewer({
      record, pane, term, getPalette: () => THEMES[currentTheme].term,
      onPhaseChange: rebuildExplorer,
      onOpenSudo: () => openSudoLogViewer(record),
      onOpenCommand: () => openCommandLogViewer(record),
      onImportOffline: () => importOfflineLog(),
      onCopyText: (text) => copyContextText(text),
    });
    record.cleanupFns.push(() => record.logViewer.dispose());
  }
  if (zone === 'center') {
    const gutterEnabled = isLogs
      ? record.logTimeEnabled || record.notesColumnEnabled
      : terminalGutterEnabled;
    record.terminalGutter = attachTerminalGutter(term, termHost, gutterEnabled, {
      lineProvider: record.logViewer?.lineProvider || null,
    });
    record.terminalGutter.setMeasuring(isLogs ? false : terminalTimeMeasuring);
    record.cleanupFns.push(() => record.terminalGutter.dispose());
  }
  record.terminalHighlighter = createTerminalHighlighter({
    getPalette: () => THEMES[currentTheme].term,
  });
  record.terminalHighlighter.attach(term);
  record.terminalHighlighter.reloadRules(highlightRules);
  record.terminalHighlighter.setEnabled(highlightEnabled);
  record.cleanupFns.push(() => record.terminalHighlighter.dispose());
  wireSearch(record);
  const hints = wireTerminalHints(record);
  const pastedEntries = [];
  if (['local', 'ssh', 'tmux'].includes(record.kind)) {
    try {
      record.shellOutline = attachShellOutline(term, () => {
        if (outlineTargetRecord() === record && !record.disposed) rebuildOutline();
      }, () => ++record.outlineSequence);
      record.cleanupFns.push(() => { if (record.shellOutline) record.shellOutline.dispose(); });
    } catch { record.shellOutline = null; }
  }
  if (!['tunnel', 'logs'].includes(record.kind)) {
    try {
      record.typedOutline = createTypedCommandRecorder({
        term,
        captureMarker: () => {
          if (record.disposed || record.exited || term.buffer.active.type !== 'normal'
              || typeof term.registerMarker !== 'function') return null;
          return term.registerMarker(0);
        },
        onCommand: (text, marker, source, batch) => {
          // A trimmed marker only disables jumping to the command.
          if (record.disposed) return;
          const entry = {
            marker, label: text, kind: 'command', source,
            sequence: ++record.outlineSequence, createdAt: Date.now(),
          };
          if (batch?.following) {
            pastedEntries.push({ entry, batch: batch.group, original: marker });
            entry.marker = null;
          } else if (record.shellOutline) pairOutlineCommand(entry, record.shellOutline.entries);
          record.typedEntries.push(entry);
          marker?.onDispose(() => {
            if (outlineTargetRecord() === record && !record.disposed) queueMicrotask(rebuildOutline);
          });
          while (record.typedEntries.length > 100) {
            const old = record.typedEntries.shift();
            try { old.marker?.dispose(); } catch { /* gone */ }
          }
          if (outlineTargetRecord() === record) rebuildOutline();
        },
        onDiscard: (marker) => { try { marker?.dispose(); } catch { /* gone */ } },
      });
      record.cleanupFns.push(() => { if (record.typedOutline) record.typedOutline.dispose(); });
    } catch { record.typedOutline = null; }
  }
  if (agentResultView) {
    try {
      record.cleanupFns.push(window.harbor.onAgentResult(id, (payload) => {
        if (payload?.clear) { agentResultView.clear(payload.id); return; }
        if (!record.disposed && !record.exited && record.sessionReady
            && !document.body.classList.contains('screen-is-locked')) {
          if (payload.status === 'running') record.typedOutline?.resultCommand(payload.command);
          agentResultView.show(payload);
        }
      }));
    } catch { /* preload without reviewed result events */ }
  }
  if (agentResultView && record.kind !== 'serial') {
    // Echo takeover runs into the terminal scrollback so the user sees the
    // command and its real output in the owning pane — sanitized
    // to printable text, never fed to the shell, never parsed as escapes.
    // Serial runs write directly to the live UART, whose response already
    // streams into the terminal via onData (avoiding duplicated lines).
    const showInTerm = (line) => {
      if (record.disposed || record.exited || term.buffer.active.type !== 'normal') return;
      try {
        const safe = String(line).replace(/[^\t\x20-\x7e\u00a0-\uffff]/g, ' ');
        term.write(`\r\n\x1b[33m${safe}\x1b[0m`);
      } catch { /* terminal gone */ }
    };
    const endTermBlock = () => {
      try { term.write('\r\n'); } catch { /* terminal gone */ }
    };
    const outputLines = (text) => {
      const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
      while (lines.length && lines.at(-1) === '') lines.pop();
      return lines;
    };
    record.cleanupFns.push(window.harbor.onAgentResult(id, (payload) => {
      if (payload?.clear || document.body.classList.contains('screen-is-locked')) return;
      if (payload.status === 'running') {
        showInTerm(`[dsh] $ ${String(payload.command || '').slice(0, 500)}`);
      } else if (payload.status === 'completed' && payload.result) {
        const r = payload.result;
        const lines = [...outputLines(r.stdout), ...outputLines(r.stderr)];
        for (const ln of lines.slice(0, 200)) showInTerm(ln.slice(0, 2000));
        showInTerm(`[dsh] exit ${r.exitCode === null ? '?' : r.exitCode}${r.signal ? ` (${r.signal})` : ''}${r.truncated ? ' — output truncated' : ''}`);
        endTermBlock();
      } else if (payload.status) {
        showInTerm(`[dsh] ${payload.status}`);
        endTermBlock();
      }
    }));
  }
  if (!['tunnel', 'logs'].includes(record.kind)) {
    try {
      record.cleanupFns.push(window.harbor.onAgentSent(id, (text) => {
        if (!record.disposed && !record.exited && record.sessionReady
            && !document.body.classList.contains('screen-is-locked')) {
          record.agentSentView.show(text);
        }
        if (record.disposed || record.exited || !record.sessionReady
            || record.localMode || record.readOnly) return;
        if (!record.typedOutline || term.buffer.active.type !== 'normal') return;
        record.typedOutline.approvedCommand(text);
      }));
    } catch { /* preload without agent events */ }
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
      if (state.state === 'started') {
        record.logActive = true;
        refreshDocks();
      } else if (state.state === 'stopped') {
        record.logActive = false;
        setStatus(`Session output log stopped — ${state.reason || 'closed'}.`);
        refreshDocks();
      }
    }),
    window.harbor.onData(id, (data, serialToken) => {
      if (record.disposed) return;
      // xterm can fire onWriteParsed synchronously after keyboard input.
      record.typedOutline?.output(data);
      if (pastedEntries.length) {
        const pending = pastedEntries.splice(0);
        term.write(data, () => {
          if (record.disposed) return;
          for (const { entry, batch, original } of pending) {
            if (record.typedEntries.includes(entry)) {
              entry.marker = pastedCommandMarker(term, original, entry.label, batch);
              entry.marker?.onDispose(() => {
                if (!record.disposed && outlineTargetRecord() === record) queueMicrotask(rebuildOutline);
              });
            }
            original.dispose();
          }
          if (outlineTargetRecord() === record) rebuildOutline();
        });
      } else term.write(data);
      if (record.kind === 'serial') {
        record.serialToken = serialToken;
        if (serialToken) void offerSerialPassword(record);
      }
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
    window.harbor.onRecovery(id, (recovering) => {
      if (record.disposed || record.exited) return;
      record.sshRecovering = recovering === true;
      record.sessionReady = !record.sshRecovering;
      if (record.sshRecovering) {
        // Cancel a partial escape sequence, leave the alternate screen and
        // reset shell modes without clearing the normal scrollback.
        term.write('\x18\x1b[?47l\x1b[!p\x1b[?25h\x1b[?2004l\x1b[999B\r\n');
        hints.reset();
        record.typedOutline?.altScreen();
        cancelSenderJobFor(id);
        cancelSendTrigger(record, { silent: true });
        record.accountArm?.stop();
        record.accountArm = null;
        if (autoZState?.sessionId === id) clearAutoZBar();
        setStatus(`${record.title}: reconnecting…`);
      } else {
        setStatus(`${record.title}: connection restored.`);
      }
      syncAgentSessions();
      refreshDropTargets();
      updateCtxRow();
      updateBottomTakeover();
    }),
    window.harbor.onExit(id, (exitCode, signal) => {
      if (record.disposed) return;
      if (record.accountArm) record.accountArm.stop();
      record.exited = true;
      record.sessionReady = false;
      record.logViewer?.exit();
      record.logActive = false;
      record.serialToken = null;
      record.typedOutline?.altScreen();
      hints.reset();
      if (networkTab && !isLogs) {
        // A dead full-screen program cannot restore the normal buffer itself.
        term.write('\x1b[?47l\x1b[!p\x1b[?2004l');
      }
      record.agentResultView?.clear();
      record.takeoverActive = false;
      if (id === activeId) updateCtxRow();
      updateBottomTakeover();
      if (zBar.dataset.owner === id) clearAutoZBar();
      refreshDropTargets();
      if (record.syncChannel) { record.syncChannel = null; updateSyncBadge(record); }
      cancelSendTrigger(record);
      cancelSenderJobFor(id); // a dead target can't accept more paced writes
      console.info('[harbor-terminal] session exit', id, exitCode);
      if (!isLogs) term.write(`\r\n\x1b[90m[process exited: code ${exitCode}${signal ? `, signal ${signal}` : ''}]\x1b[0m\r\n`);
      setStatus(`${record.title} exited (${exitCode}).`);
      nameSpan.textContent = `${record.displayTitle || record.spawnLabel || record.title} (exited)`;
      if (zone === 'center' && record.request) {
        banner.querySelector('.banner-title').textContent = `Session ended (code ${exitCode})`;
        banner.hidden = false;
      }
      if (senderTargetId === id || (stagedSender && stagedSender.targetId === id)) {
        updateSenderTarget();
      }
      refreshDocks();
    }),
  );

  // Account OneKey: armed once per connection — literal patterns, replies
  // held in memory only, cleared on stop/exit/close. Never in the session
  // request, workspace, or status. Not armed on reconnect/duplicate/restore.
  if (typeof uiOpts.account?.entryId === 'string') {
    record.accountEntryId = uiOpts.account.entryId;
  }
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
      hints.reset();
      record.serialToken = null;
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
    if (!record.disposed && !record.exited
        && (record.sessionReady || record.sshRecovering)) {
      window.harbor.resize(id, cols, rows).catch(() => {});
      updateStatusInfo();
    }
  });
  term.attachCustomKeyEventHandler((e) => {
    if (hints.handleKey(e)) return false;
    if ((e.ctrlKey || e.metaKey) && e.key?.toLowerCase() === 'f') return false;
    // Enter on a disconnected center session triggers reconnect; swallow it
    // so it can't leak into the dead PTY.
    if (zone === 'center' && record.exited && e.type === 'keydown' && e.key === 'Enter') {
      e.preventDefault();
      if (!e.repeat) reconnectTab(id);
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
      if (record.serialToken) void offerSerialPassword(record);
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
  record.resizeObserver.observe(term.element, { box: 'content-box' });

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
  async function startConnection() {
    const result = isLogs
      ? await record.logViewer.open(uiOpts.logTicket || null, uiOpts.offlineToken || null)
      : await window.harbor.createSession(id, request);
    if (record.disposed) {
      window.harbor.close(id).catch(() => {});
      return;
    }
    if (!record.exited) {
      record.sshRecovering = result.recovering === true;
      record.sessionReady = !record.sshRecovering;
      record.modemCapable = result.canModem === true;
      record.agentControl = result.agentControl || (isLogs ? 'logs' : null);
      record.takeoverActive = result.takeover === true;
      refreshDropTargets();
      if (record.accountFlush) record.accountFlush();
      record.spawnLabel = result.label || null;
      record.title = record.displayTitle || result.label || title;
      nameSpan.textContent = record.title;
      setStatus(isLogs
        ? `${title} opened.`
        : record.sshRecovering
        ? `${result.label || title}: reconnecting…`
        : request.sshClient === 'builtin'
          ? `${result.label || title} connected.`
          : result.kind === 'ssh' || result.kind === 'sftp'
            ? `${result.label || title} started (awaiting login).`
            : `${result.label || title} started.`
      );
      if (!isLogs) {
        saveSuccessfulSessionProfile(record);
        recordRecentSession(record);
      }
      // These autosaves are important enough to prefer durability over a
      // momentary connect-path delay: wait for the serial queue, bounded so
      // a stuck disk/IPC write cannot hold the terminal UI hostage.
      await flushSessionStoreWrites(350);
    } else {
      window.harbor.close(id).catch(() => {});
    }
  }

  function showConnectionError(err) {
    if (record.disposed) return;
    record.accountArm?.stop();
    record.exited = true;
    record.sessionReady = false;
    record.logViewer?.exit();
    record.typedOutline?.altScreen();
    nameSpan.textContent = record.title + ' (disconnected)';
    banner.querySelector('.banner-title').textContent = 'Connection failed';
    banner.hidden = false;
    setStatus('Failed to connect to ' + record.title + ': ' + (err.message || err), true);
    refreshDocks();
  }

  // Keep the xterm instance, its scrollback and tab position. Main retires
  // the previous transport before the renderer can request another one.
  if (networkTab) record.retryConnection = async () => {
    if (record.connecting || record.disposed || !record.exited) return;
    record.connecting = true;
    record.exited = false;
    banner.hidden = true;
    nameSpan.textContent = record.title + ' (connecting)';
    if (!record.logViewer) term.write('\r\n\x1b[90m[reconnecting…]\x1b[0m\r\n');
    refreshDocks();
    try {
      await startConnection();
      if (record.disposed) return;
      if (record.sessionReady) window.harbor.resize(id, term.cols, term.rows).catch(() => {});
      refreshDocks();
    } catch (err) {
      showConnectionError(err);
    } finally {
      record.connecting = false;
      if (!record.disposed && activeId === id && !anyDialogOpen()) term.focus();
    }
  };

  try {
    await startConnection();
    if (record.disposed) return null;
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
    if (networkTab && !record.disposed) {
      showConnectionError(err);
      selectTab(id);
      return null;
    }
    setStatus(`Failed to start ${title}: ${err.message || err}`, true);
    window.harbor.close(id).catch(() => {});
    disposeTab(id, zone);
    return null;
  }
}

// ---------- search ----------

const searchDecorations = {
  matchBackground: '#966500',
  matchBorder: '#ffce51',
  matchOverviewRuler: '#ffce51',
  activeMatchBackground: '#007b82',
  activeMatchBorder: '#52f5ff',
  activeMatchColorOverviewRuler: '#52f5ff',
};

function wireSearch(record) {
  const { term, search, termHost } = record;
  search.onDidChangeResults(({ resultIndex, resultCount }) => {
    if (record !== searchTarget || !searchInput.value || searchInput.hasAttribute('aria-invalid')) return;
    record.searchActiveHits = resultCount > 0;
    updateSearchHits();
    const total = resultCount === searchLimit ? searchLimit + '+' : String(resultCount);
    searchCount.textContent = resultIndex < 0 ? total : (resultIndex + 1) + ' / ' + total;
  });
  const ruler = termHost.querySelector('.xterm-decoration-overview-ruler');
  ruler.title = 'Click or drag to jump through terminal history';
  const jump = (e) => {
    const rect = ruler.getBoundingClientRect();
    const length = term.buffer.active.length;
    const row = (e.clientY - rect.top) / rect.height * length;
    let line = Math.floor(row);
    // The ruler paints 6–12px tall marks, often much taller than a row.
    // SearchAddon 0.16 exposes counts publicly but only its decorations
    // retain the live marker lines as the buffer scrolls.
    let distance = 7 * length / rect.height;
    const painted = [search, ...(record === searchTarget ? pinnedSearches.addons.map((a) => a.search) : [])];
    for (const { decoration } of painted.flatMap((s) => s._decorationManager?._highlightDecorations ?? [])) {
      const candidate = decoration.marker.line;
      if (candidate >= 0 && Math.abs(candidate - row) < distance) {
        distance = Math.abs(candidate - row);
        line = candidate;
      }
    }
    term.scrollToLine(Math.max(0, line - Math.floor(term.rows / 2)));
  };
  ruler.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    ruler.setPointerCapture(e.pointerId);
    jump(e);
  });
  ruler.addEventListener('pointermove', (e) => {
    if (ruler.hasPointerCapture(e.pointerId)) jump(e);
  });
}

// Highlights one pinned term without touching the selection or viewport.
// SearchAddon's public find methods always select a match, so this calls its
// highlight pass directly and repeats it after output or a resize.
function createPinnedHighlighter(record, term, reportCount) {
  const search = new SearchAddon({ highlightLimit: searchLimit });
  record.term.loadAddon(search);
  const options = { decorations: searchDecorationsForSwatch(term, searchDecorations) };
  let timer;
  const find = () => {
    if (record.disposed) return;
    search._highlightAllMatches(term.value, options);
    reportCount(search._resultTracker._searchResults.length);
  };
  const later = () => { clearTimeout(timer); timer = setTimeout(find, 200); };
  const listeners = [record.term.onWriteParsed(later), record.term.onResize(later)];
  return {
    search,
    find,
    dispose() {
      clearTimeout(timer);
      for (const listener of listeners) listener.dispose();
      search.dispose();
    },
  };
}

function updateSearchHits() {
  if (!searchTarget || searchTarget.disposed) return;
  searchTarget.termHost.classList.toggle('search-hits',
    Boolean(searchTarget.searchActiveHits) || pinnedSearches.hasHits);
}

// Rebuilt only when the chips change, so live output cannot replace a chip
// between pointer down and up.
function renderSearchTerms() {
  const query = searchRegex.getAttribute('aria-pressed') === 'true' ? '' : searchInput.value.toLowerCase();
  const { terms } = pinnedSearches;
  const shown = JSON.stringify([query && terms.findIndex((t) => t.value.toLowerCase() === query), terms]);
  if (shown === searchTermsShown) return;
  searchTermsShown = shown;
  $('search-terms').replaceChildren(...terms.map(({ value, color }) => {
    const chip = document.createElement('span');
    chip.className = 'search-chip';
    chip.classList.toggle('active', value.toLowerCase() === query);
    chip.style.setProperty('--chip-color', color);
    const select = document.createElement('button');
    select.type = 'button';
    select.className = 'search-chip-select';
    select.title = `Go to next "${value}"`;
    const label = document.createElement('span');
    label.className = 'search-chip-label';
    label.textContent = value;
    const swatch = document.createElement('span');
    swatch.className = 'search-chip-color';
    select.append(label, swatch);
    select.addEventListener('click', () => { useSearchTerm(value); doSearch('next'); });
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'search-chip-remove';
    remove.textContent = '×';
    remove.setAttribute('aria-label', `Remove search ${value}`);
    remove.addEventListener('click', () => removeSearchTerm(value));
    chip.append(select, remove);
    return chip;
  }));
}

function useSearchTerm(value) {
  searchRegex.setAttribute('aria-pressed', 'false');
  searchInput.value = value;
}

function addSearchTerm(value) {
  const result = pinnedSearches.add(value);
  if (!result.ok) { setStatus(result.error, true); return false; }
  // The active search keeps its old color until its highlights are redrawn.
  if (searchInput.value.toLowerCase() === result.term.value.toLowerCase()) {
    if (searchTarget && !searchTarget.disposed) searchTarget.search.clearDecorations();
    doSearch('refresh');
  }
  return true;
}

function removeSearchTerm(value) {
  pinnedSearches.remove(value);
  if (searchInput.value.toLowerCase() !== value.toLowerCase()) return;
  searchInput.value = '';
  clearSearch();
}

// Context-menu entry: search the terminal that was right-clicked.
function addSelectionToSearch(t, value) {
  if (t.disposed) return;
  setWorkbenchTarget(t.id);
  searchBar.hidden = false;
  syncSearchTarget();
  if (addSearchTerm(value)) setStatus(`Highlighting "${value}".`);
}

function clearSearch() {
  clearTimeout(searchTimer);
  searchCount.textContent = '';
  searchInput.removeAttribute('aria-invalid');
  pinnedSearches.setActiveQuery('');
  if (!searchTarget || searchTarget.disposed) return;
  searchTarget.search.clearDecorations();
  if (searchTarget.searchActiveHits) searchTarget.term.clearSelection();
  searchTarget.searchActiveHits = false;
  updateSearchHits();
}

function syncSearchTarget() {
  let target = searchBar.hidden ? null : workbenchTargetRecord();
  if (target && !target.pane.matches('.active, .split-secondary')) target = centerTabs.get(activeId) ?? null;
  if (target === searchTarget) return;
  clearSearch();
  searchTarget?.termHost.classList.remove('search-hits');
  searchTarget = target;
  if (target) pinnedSearches.activate(target);
  else pinnedSearches.deactivate();
  if (target && searchInput.value) doSearch('refresh');
}

function toggleSearch(show) {
  const visible = show ?? searchBar.hidden;
  searchBar.hidden = !visible;
  const previous = searchTarget;
  syncSearchTarget();
  if (visible) {
    searchInput.focus();
    searchInput.select();
  } else {
    clearSearch();
    if (previous && !previous.disposed) previous.term.focus();
  }
}

function doSearch(direction) {
  clearTimeout(searchTimer);
  // Prev/Next with an empty box walks the newest pinned term.
  if (!searchInput.value && direction !== 'refresh' && pinnedSearches.terms.length) {
    useSearchTerm(pinnedSearches.terms.at(-1).value);
  }
  const q = searchInput.value;
  if (!searchTarget || !q) return clearSearch();
  const regex = searchRegex.getAttribute('aria-pressed') === 'true';
  if (regex) {
    try { new RegExp(q, 'gi'); } catch {
      clearSearch();
      searchInput.setAttribute('aria-invalid', 'true');
      searchCount.textContent = 'Invalid regex';
      return;
    }
  }
  searchInput.removeAttribute('aria-invalid');
  pinnedSearches.setActiveQuery(q, regex);
  renderSearchTerms();
  const decorations = searchDecorationsForSwatch(pinnedSearches.swatchFor(q, regex), searchDecorations);
  const options = { regex, incremental: direction === 'refresh', decorations };
  const { search } = searchTarget;
  if (direction === 'prev') search.findPrevious(q, options);
  else search.findNext(q, options);
}

// ---------- menus ----------

function activeTerm() {
  const t = centerTabs.get(activeId) || bottomTabs.get(bottomActiveId);
  return t && !t.disposed ? t : null;
}

// ---------- Local Mode (per tab, read-only browsing; never persisted) ----------

function setLocalMode(record, on) {
  if (!record || record.disposed || record.zone !== 'center' || record.kind === 'logs') return;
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

let senderJob = null; // { abort: AbortController, targetIds: Set<string>, scheduled?: boolean }
let stagedSender = null; // { targetId, text, normalized } — pinned staged paste draft

function cancelSenderJobFor(targetId) {
  if (senderJob && senderJob.targetIds?.has(targetId)) senderJob.abort.abort();
}
function cancelSenderJob() {
  if (!senderJob) return;
  senderJob.abort.abort();
  if (senderJob.scheduled) setSenderInlineStatus('Canceling scheduled send…');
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
  $('paste-count').textContent = `Text: ${lines} lines, ${v.length} characters`;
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
  const tabWidth = Number($('paste-tabwidth').value) || 4;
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
      const ok = await writePaste(t, out);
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
  const pinned = `Pinned destination: ${t.nameSpan.textContent} (${describeEndpoint(t.request) || 'session'})`;
  $('paste-target').textContent = pinned;
  pasteDlg.title = pinned;
  pasteDlg.showModal();
  pasteText.scrollTop = 0;
  pasteText.scrollLeft = 0;
  pasteText.setSelectionRange(0, 0);
  $('paste-send').focus();
}

// ---------- terminal mouse prefs ----------
const mousePrefs = (() => {
  try { return parseMousePrefs(localStorage.getItem(MOUSE_PREFS_KEY)); }
  catch { return parseMousePrefs(null); }
})();
let mouseCopyRecord = null; // {record, before:{start,end}|null} pinned at trusted left-mousedown

function gutterSelectionText(record) {
  const gutter = record?.termHost?.querySelector?.('.terminal-gutter');
  if (!gutter) return '';
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || !gutter.contains(selection.anchorNode)
    || !gutter.contains(selection.focusNode)) return '';
  return selection.toString();
}

async function copyTerminalSelection(t) {
  if (!t || t.disposed) return;
  const sel = gutterSelectionText(t) || t.term.getSelection();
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
      && !e.target?.closest?.('.terminal-gutter')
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
    `State: ${t.disposed ? 'closed' : t.exited ? 'exited'
      : t.logViewer?.phase || (t.sessionReady ? 'running' : 'starting')}`,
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
  let termHasSelection = false;
  try { termHasSelection = t.term.hasSelection(); } catch { termHasSelection = false; }
  const gutterSel = gutterSelectionText(t);
  const hasSelection = Boolean(gutterSel) || termHasSelection;
  const selText = gutterSel || (termHasSelection ? t.term.getSelection() : '');
  const writable = !t.exited && t.sessionReady && !t.readOnly && !t.localMode;
  const keyword = selText ? normalizePinnedSearchTerm(selText) : null;
  const pinned = keyword !== null && pinnedSearches.has(keyword);
  // Log Viewer rows add mark/remark items for the exact row under the
  // pointer; the log viewer computes the row itself from the click position.
  const logItems = t.kind === 'logs' && typeof t.logViewer?.contextItems === 'function'
    ? t.logViewer.contextItems(e.clientY, e.target) : [];
  showPopupMenu(e.clientX, e.clientY, [
    { label: 'Copy', disabled: !hasSelection,
      action: () => void (gutterSel ? copyContextText(gutterSel) : copyTerminalSelection(t)) },
    { label: pinned ? 'Remove from Search' : 'Add to Search', disabled: keyword === null,
      action: () => (pinned ? removeSearchTerm(keyword) : addSelectionToSearch(t, keyword)) },
    { label: 'Paste…', disabled: !writable, action: () => void openPasteDialog(undefined, t, { quick: true }) },
    { label: 'Select All', action: () => { try { t.term.selectAll(); t.term.focus(); } catch { /* gone */ } } },
    ...(logItems.length ? ['sep', ...logItems] : []),
    'sep',
    { label: 'Rename…', action: () => void renameTabRecord(t) },
    { label: 'Open Log Viewer', disabled: !canOpenLogViewer(t), action: () => openLogViewer(t) },
    { label: 'Duplicate', disabled: ['tunnel', 'logs'].includes(t.kind), action: () => duplicateTabRecord(t) },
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

function writePaste(target, out) {
  const recorder = target.term.buffer.active.type === 'normal' ? target.typedOutline : null;
  // Model a bare LF as a submit, keeping the original wire bytes intact.
  recorder?.input(out.replace(/\r?\n/g, '\r'));
  return window.harbor.write(target.id, out).then((ok) => {
    if (!ok) recorder?.altScreen();
    return ok;
  }).catch((err) => {
    recorder?.altScreen();
    throw err;
  });
}

// CDP/browser Enter key events do not always produce native button activation;
// handle only focused Paste-button Enter and suppress the native duplicate.
$('paste-send').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey
    || !e.isTrusted || e.isComposing) return;
  e.preventDefault();
  e.stopPropagation();
  if (!e.repeat) e.currentTarget.click();
});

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
  const targetName = target.nameSpan.textContent;
  // Bracketed-paste markers wrap once when the remote advertised support —
  // the exact requested EOLs are sent (term.paste always normalizes).
  const out = target.term.modes && target.term.modes.bracketedPasteMode
    ? bracketWrap(payload) : payload;
  setPasteBusy(true);
  writePaste(target, out)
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
  cancelSenderReview();
  senderEditor.setCurrentText(staged);
  stagedSender = {
    targetId,
    text: staged,
    normalized: senderInput.value, // DOM-normalized value of what we just set
    dirty: false,
  };
  senderEditor.current().staged = stagedSender;
  restoreSenderOptions({
    format: 'text', unit: 'line', all: false, count: '1', interval: '1.00',
    scope: 'current', selectedIds: [], afterOn: false, after: '5',
    delay: '100', enter: false, escapes: false,
  });
  // Switch the bottom dock to the Sender view and reveal it even when hidden.
  document.body.classList.remove('hide-bottom');
  $('dock-tab-sender').click();
  closePasteDialog();
  updateSenderScopeState();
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
  if (senderJob && senderJob.targetIds?.has(t.id)) { err('A paced Sender job is running on this tab.'); return; }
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
      if (senderJob && senderJob.scheduled && senderJob.targetIds?.has(t.id)) {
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
  t.duplicateBase = null;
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
  if (['tunnel', 'logs'].includes(t.request.type)) {
    setStatus(t.request.type === 'logs'
      ? 'Log Viewer tabs cannot be duplicated.'
      : 'Tunnels cannot be duplicated — each would bind the same port.', true);
    return;
  }
  const base = t.duplicateBase || t.displayTitle || t.title;
  createTab({ ...t.request }, base, t.zone || 'center',
    { duplicateBase: base, allocateDuplicateTitle: true, color: t.color,
      serialOneKeyId: t.serialOneKeyId, group: t.group || null });
}

function duplicateActiveTab() {
  const t = activeId !== null ? centerTabs.get(activeId) : null;
  if (!t || t.disposed) { setStatus('No active center tab to duplicate.', true); return; }
  duplicateTabRecord(t);
}

function saveWorkspace() {
  try {
    // Tunnels and Log Viewer feeds cannot be restored as independent sessions.
    const ids = [...centerTabs.keys()].filter((id) => {
      const t = centerTabs.get(id);
      return t && !t.disposed && t.request && !['tunnel', 'logs'].includes(t.request.type);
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
    const suffix = skipped > 0 ? ` (${skipped} transient tab${skipped === 1 ? '' : 's'} skipped)` : '';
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
  ['Open Log Viewer', 'openLogViewer'],
  ['Open logs from command…', 'openCommandLogViewer'],
  ['Import Offline Log…', 'importOfflineLog'],
  ['Find in Current Terminal', 'find'],
  ['Rename Active Tab…', 'renameTab'],
  ['Duplicate Active Tab', 'duplicateTab'],
  ['Reconnect Exited Tab', 'reconnect'],
  ['Save Workspace', 'saveWorkspace'],
  ['Session Output Log…', 'toggleLog'],
  ['Toggle Explorer (upper)', 'toggleLeft'],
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
  // Snapshot the original right-of-active tabs in the current Map/visual order.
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
  document.documentElement.style.setProperty('--terminal-bg', t.term.background);
  currentTheme = k;
  for (const [, tab] of centerTabs) tab.terminalHighlighter?.refresh();
  for (const [, tab] of bottomTabs) tab.terminalHighlighter?.refresh();
  for (const [, tab] of centerTabs) tab.logViewer?.refreshTheme();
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

let updateBusy = false;
let updateGeneration = 0;
const updateButton = $('st-update');
window.harbor.onUpdateProgress((progress) => {
  if (!updateBusy || document.body.classList.contains('screen-is-locked')) return;
  updateButton.textContent = progress.phase === 'checking'
    ? 'Checking updates… ×' : `Update ${progress.percent}% ×`;
  updateButton.hidden = false;
});
updateButton.addEventListener('click', (event) => {
  if (event.isTrusted && updateBusy) void window.harbor.cancelUpdate().catch(() => {});
});

const menuActions = {
  newSession: () => openModal(),
  newLocalTab: () => createTab({ type: 'local' }, 'local'),
  openLogViewer: () => openLogViewer(centerTabs.get(activeId)),
  openCommandLogViewer: () => openCommandLogViewer(centerTabs.get(activeId)),
  importOfflineLog: () => importOfflineLog(),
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
  gotoTop: () => { const t = activeTerm(); if (t) t.term.scrollToTop(); },
  gotoBottom: () => { const t = activeTerm(); if (t) t.term.scrollToBottom(); },
  toggleLeft: () => {
    document.body.classList.toggle('hide-left');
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
    layoutPanes();
  },
  toggleHighlight: () => {
    setHighlightingEnabled(!highlightEnabled);
    setStatus(`Log highlighting ${highlightEnabled ? 'on' : 'off'}.`);
  },
  toggleHighlightAccess: () => { void setHighlightAccess(!highlightAccessEnabled); },
  editHighlightRules: () => { void openHighlightRules(); },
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
      const r = await window.harbor.autoLog('configure');
      if (r.canceled) return;
      setStatus(r.enabled ? `Auto-logging on — folder: ${r.directory}` : 'Auto-logging off.');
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
  checkUpdates: async (event) => {
    if (!event?.isTrusted || updateBusy || chromeInputBlocked()) return;
    updateBusy = true;
    const generation = ++updateGeneration;
    updateButton.textContent = 'Checking updates… ×';
    updateButton.hidden = false;
    try {
      const result = await window.harbor.checkForUpdates();
      if (generation !== updateGeneration) return;
      const messages = {
        current: 'Harbor Terminal is up to date.',
        ahead: 'No newer stable version is available.',
        none: 'No stable release has been published.',
        unsupported: 'Update available for Windows x64 only.',
        canceled: 'Update canceled.',
        downloaded: `SHA-256 verified. Extract ${result?.name} from Downloads manually.`,
        busy: 'An update check is already in progress.',
        unavailable: 'Update unavailable. Please try again later.',
      };
      setStatus(messages[result?.status] || messages.unavailable, result?.status === 'unavailable');
    } catch {
      if (generation === updateGeneration) setStatus('Update unavailable. Please try again later.', true);
    } finally {
      if (generation === updateGeneration) {
        updateBusy = false;
        updateButton.hidden = true;
        updateButton.textContent = '';
      }
    }
  },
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
    ['Select All', 'selectAll'],
    ['Clear Selection', 'clearSelection'],
  ]],
  ['Goto', [
    ['Scroll to Top', 'gotoTop'],
    ['Scroll to Bottom', 'gotoBottom'],
  ]],
  ['View', [
    ['Toggle Explorer (upper)', 'toggleLeft'],
    ['Toggle Session/Outline/Agent (lower)', 'toggleRight'],
    ['Toggle Sender/Shell Dock', 'toggleBottom'],
    ['Transfer', 'toggleTransfer'],
    ['Quick Bar', 'toggleQuickBar'],
    ['sep'],
    ['Focus Mode', 'toggleFocus', '⌥⏎'],
    ['sep'],
    [() => `${highlightEnabled ? '✓ ' : ''}Log Highlighting`, 'toggleHighlight'],
    [() => `${highlightAccessEnabled ? '✓ ' : ''}Allow dsh Highlight Rules`, 'toggleHighlightAccess'],
    ['Edit Highlight Rules…', 'editHighlightRules'],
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
    ['Open Log Viewer', 'openLogViewer'],
    ['Open logs from command…', 'openCommandLogViewer'],
    ['Import Offline Log…', 'importOfflineLog'],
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
    ['Check for Updates…', 'checkUpdates'],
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
function showPopupMenu(x, y, items, { above = false } = {}) {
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
  const top = above ? y - r.height : y;
  el.style.top = `${Math.max(2, Math.min(top, window.innerHeight - r.height - 2))}px`;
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
        const labelText = typeof text === 'function' ? text() : text;
        b.innerHTML = hint ? `${labelText}<span class="hint">${hint}</span>` : labelText;
        if (!action) {
          b.disabled = true;
        } else {
          b.addEventListener('click', (event) => {
            closeMenus();
            menuActions[action](event);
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


$('connect-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  // Never submit through a stacked modal — guard duplicate/misrouted events.
  if ($('onekey-manager').open || $('account-dialog').open) return;
  const { request, title, displayTitle, error, accountEntry, endpoint, serialOneKeyId } = buildRequest();
  if (error) {
    showConnectError(error);
    setStatus(error, true);
    return;
  }
  let group = null;
  try {
    group = cleanGroup($('f-group').value) || null;
  } catch (err) {
    showConnectError(err.message);
    setStatus(err.message, true);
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
      account: { entryId: accountEntry.id, rules: accountEntry.rules, responses },
      serialOneKeyId,
      group,
    });
    return;
  }
  closeModal();
  createTab(request, title, 'center', { displayTitle, serialOneKeyId, group });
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
for (const id of ['btn-new-session-dock', 'btn-empty-new', 'btn-ctx-new']) {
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
$('search-close').addEventListener('click', () => toggleSearch(false));
$('search-next').addEventListener('click', () => doSearch('next'));
$('search-prev').addEventListener('click', () => doSearch('prev'));
$('search-add').addEventListener('click', () => {
  if (searchRegex.getAttribute('aria-pressed') === 'true') {
    setStatus('Search terms are plain text. Turn off regular expressions to add one.', true);
    return;
  }
  if (addSearchTerm(searchInput.value)) {
    searchInput.value = '';
    clearSearch();
  }
  searchInput.focus();
});
searchInput.addEventListener('input', () => {
  clearTimeout(searchTimer);
  if (!searchInput.value) return clearSearch();
  searchTimer = setTimeout(() => doSearch('refresh'), 100);
});
searchRegex.addEventListener('click', () => {
  searchRegex.setAttribute('aria-pressed', String(searchRegex.getAttribute('aria-pressed') !== 'true'));
  clearSearch();
  doSearch('refresh');
  searchInput.focus();
});
searchInput.addEventListener('keydown', (e) => {
  if (e.isComposing) return;
  if (e.key === 'Enter') doSearch(e.shiftKey ? 'prev' : 'next');
  if (e.key === 'Escape') toggleSearch(false);
});

reconnectBtn.addEventListener('click', () => { if (activeId !== null) reconnectTab(activeId); });
takeoverBtn.addEventListener('click', (e) => {
  if (!e.isTrusted || activeId === null) return;
  const record = centerTabs.get(activeId);
  if (!record || record.disposed || record.exited) return;
  const want = !record.takeoverActive;
  takeoverBtn.disabled = true;
  window.harbor.agentTakeover(record.id, want).then((r) => {
    if (record.disposed) return;
    if (r && r.ok === true) {
      record.takeoverActive = r.takeover === true;
      setStatus(want ? `dsh takeover started for ${record.title}.`
        : `dsh takeover stopped for ${record.title}.`);
    } else {
      setStatus(`dsh takeover ${want ? 'start' : 'stop'} failed: ${(r && r.error) || 'unavailable'}.`, true);
    }
    updateCtxRow();
  }).catch((err) => {
    if (!record.disposed) {
      setStatus(`dsh takeover failed: ${err && err.message ? err.message : err}`, true);
    }
  }).finally(() => { takeoverBtn.disabled = false; });
});

bottomTakeoverBtn.addEventListener('click', (e) => {
  if (!e.isTrusted || bottomActiveId === null) return;
  const record = bottomTabs.get(bottomActiveId);
  if (!record || record.disposed || record.exited) return;
  const want = !record.takeoverActive;
  bottomTakeoverBtn.disabled = true;
  window.harbor.agentTakeover(record.id, want).then((r) => {
    if (record.disposed) return;
    if (r && r.ok === true) {
      record.takeoverActive = r.takeover === true;
      setStatus(want ? `dsh takeover started for ${record.title}.`
        : `dsh takeover stopped for ${record.title}.`);
    } else {
      setStatus(`dsh takeover ${want ? 'start' : 'stop'} failed: ${(r && r.error) || 'unavailable'}.`, true);
    }
    updateBottomTakeover();
  }).catch((err) => {
    if (!record.disposed) {
      setStatus(`dsh takeover failed: ${err && err.message ? err.message : err}`, true);
    }
  }).finally(() => { bottomTakeoverBtn.disabled = false; });
});

// ---------- SFTP Transfer dock ----------
// Main owns the job, channel, and paths; the dock shows only the latest job.
const transferDock = createTransferDock({
  $, api: window.harbor, fmtBytes, setStatus, layout: layoutPanes,
  onStart: () => { if (!autoZState && !zBar.hidden) clearAutoZBar(); },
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
  if (zBar.nextElementSibling !== dockBottom || zBar.parentElement !== dockBottom.parentElement) {
    dockBottom.before(zBar);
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
  if (autoZState && !isAutoZEventCurrent(autoZState, m)) return;
  if (m.phase === 'done' && autoZState?.directDrop) {
    autoZState = null;
    return;
  }
  if (m.phase === 'offer') {
    const t = autoZOfferable(m.sessionId);
    if (!t) return; // no eligible live pane — leave the offer to expire quietly
    // Same interlocks as a manual transfer: no armed trigger/arm/sender/sync.
    if (t.sendTrigger) cancelSendTrigger(t);
    if (t.accountArm && !t.accountArm.done) t.accountArm.stop();
    if (senderJob && senderJob.targetIds?.has(t.id)) cancelSenderJobFor(t.id);
    if (t.syncChannel) { t.syncChannel = null; updateSyncBadge(t); }
    autoZState = { token: m.token, sessionId: m.sessionId, direction: m.direction, directDrop: m.directDrop };
    if (m.directDrop) return; // The Transfer dock owns direct-drop progress and cancellation.
    transferDock.dismissFinished(); // a completed SFTP row yields to this bar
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
  if (!isAutoZEventCurrent(autoZState, m)) return;
  if (m.phase === 'wire') {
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
    const state = autoZState;
    autoZState = null;
    delete zBar.dataset.phase;
    // dataset.owner stays until clearAutoZBar so disposeTab can find it.
    zBarPolicyRow.hidden = true;
    const completion = finishAutoZProgress(state, m, {
      setText: (text) => { zBarText.textContent = text; },
      setStatus,
      dismiss: clearAutoZBar,
    });
    if (completion.action === 'ignore' || completion.action === 'dismiss') return;
    zBarChoose.hidden = true;
    zBarCancel.hidden = true;
    zBarDismiss.hidden = false;
    zBar.hidden = false;
  }
});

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
  if (senderJob && senderJob.targetIds?.has(t.id)) cancelSenderJobFor(t.id);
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
ctxChip.addEventListener('contextmenu', contextCopyMenu);
ctxTarget.addEventListener('contextmenu', contextCopyMenu);
ctxTarget.addEventListener('dblclick', (event) => {
  if (!event.isTrusted) return;
  event.preventDefault();
  ctxTarget.focus({ preventScroll: true });
  selectCtxTargetHost();
});
ctxTarget.addEventListener('keydown', (event) => {
  if (!event.isTrusted || !(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey
    || typeof event.key !== 'string' || event.key.toLowerCase() !== 'a') return;
  event.preventDefault();
  event.stopPropagation();
  selectCtxTargetRange(0, ctxTarget.textContent.length);
});
document.addEventListener('keydown', copyContextSelectionOnKey, true);
ctxTimeGutter.addEventListener('change', () => {
  const active = centerTabs.get(activeId);
  if (active?.kind === 'logs') {
    logGutterPrefs.time = ctxTimeGutter.checked;
    try { localStorage.setItem(LOG_GUTTER_KEY, JSON.stringify(logGutterPrefs)); } catch { /* private mode */ }
    for (const record of centerTabs.values()) {
      if (record.kind !== 'logs') continue;
      record.logTimeEnabled = logGutterPrefs.time;
      record.terminalGutter?.setEnabled(record.logTimeEnabled || record.notesColumnEnabled);
      record.terminalGutter?.refresh();
    }
  } else {
    terminalGutterEnabled = ctxTimeGutter.checked;
    if (!terminalGutterEnabled) {
      terminalTimeMeasuring = false;
      measureTimeBtn.setAttribute('aria-pressed', 'false');
    }
    for (const t of centerTabs.values()) {
      if (t.kind === 'logs') continue;
      t.terminalGutter?.setEnabled(terminalGutterEnabled);
      t.terminalGutter?.setMeasuring(terminalTimeMeasuring);
    }
  }
  layoutPanes();
});
ctxNotesToggle.querySelector('input').addEventListener('change', (event) => {
  const active = centerTabs.get(activeId);
  if (!active || active.kind !== 'logs') return;
  logGutterPrefs.notes = event.currentTarget.checked;
  try { localStorage.setItem(LOG_GUTTER_KEY, JSON.stringify(logGutterPrefs)); } catch { /* private mode */ }
  for (const record of centerTabs.values()) {
    if (record.kind !== 'logs') continue;
    record.notesColumnEnabled = logGutterPrefs.notes;
    record.terminalGutter?.setEnabled(record.logTimeEnabled || record.notesColumnEnabled);
    record.terminalGutter?.refresh();
  }
  layoutPanes();
});
measureTimeBtn.addEventListener('click', () => {
  if (centerTabs.get(activeId)?.kind === 'logs') return;
  terminalTimeMeasuring = !terminalTimeMeasuring;
  if (terminalTimeMeasuring && !ctxTimeGutter.checked) ctxTimeGutter.click();
  measureTimeBtn.setAttribute('aria-pressed', terminalTimeMeasuring ? 'true' : 'false');
  for (const t of centerTabs.values()) t.terminalGutter?.setMeasuring(terminalTimeMeasuring);
});
$('btn-outline-export').addEventListener('click', () => { void exportOutlineCommands(); });
outlineOptions.addEventListener('click', () => {
  const rect = outlineOptions.getBoundingClientRect();
  showPopupMenu(rect.left, rect.bottom, [
    { label: `${outlineResend.checked ? '✓ ' : ''}Resend`, action: () => outlineResend.click() },
    { label: `${outlineFollow.checked ? '✓ ' : ''}Follow`, action: () => outlineFollow.click() },
    { label: `${outlineTime.checked ? '✓ ' : ''}Time`, action: () => outlineTime.click() },
    'sep',
    { label: 'Export All Commands…', action: () => void exportOutlineCommands() },
  ]);
});
$('btn-bookmark').addEventListener('click', (event) => {
  if (event.isTrusted) addOutlineBookmark(true);
});
outlineMarkName.addEventListener('keydown', (event) => {
  if (event.key !== 'Enter' || event.isComposing || !event.isTrusted) return;
  event.preventDefault();
  addOutlineBookmark(true);
});
outlineResend.addEventListener('change', rebuildOutline);
outlineTime.addEventListener('change', () => {
  try { writeOutlineTimePreference(localStorage, outlineTime.checked); } catch {}
  rebuildOutline();
});
outlineFollow.addEventListener('change', () => {
  if (outlineFollow.checked) scheduleOutlineFollow();
  else outlineFollowGeneration += 1;
});
window.addEventListener('resize', () => {
  if (outlineFollow.checked) scheduleOutlineFollow();
});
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
  $('sender-settings').hidden = false;
  layoutPanes();
  updateSenderTarget();
});
$('dock-tab-shell').addEventListener('click', () => {
  cancelSenderReview();
  $('dock-tab-shell').classList.add('active');
  $('dock-tab-sender').classList.remove('active');
  $('sender-view').hidden = true;
  $('bottom-shell-view').hidden = false;
  $('sender-settings').hidden = true;
  $('sender-options').hidden = true;
  layoutPanes(); // sets .active on the visible bottom pane before fit
});

// sender

const senderScope = $('sender-scope');
const senderCount = $('sender-count');
const senderInterval = $('sender-interval');
const senderAfterToggle = $('sender-after-toggle');
const senderAfterWrap = $('sender-after-wrap');
const senderAfter = $('sender-after');
const senderAll = $('sender-all');
const reviewEl = $('sched-review');

function senderFormat() {
  return document.querySelector('input[name="sender-format"]:checked')?.value === 'hex' ? 'hex' : 'text';
}
function senderUnit() {
  return document.querySelector('input[name="sender-unit"]:checked')?.value === 'char' ? 'char' : 'line';
}
function updateSenderFormatState() {
  $('sender-escapes').disabled = senderFormat() === 'hex';
}
function snapshotSenderOptions() {
  return {
    format: senderFormat(), unit: senderUnit(), all: senderAll.checked,
    count: senderCount.value, interval: senderInterval.value,
    scope: senderScope.value,
    selectedIds: [...$('sender-selected').querySelectorAll('input:checked')].map((input) => input.value),
    afterOn: senderAfterToggle.getAttribute('aria-pressed') === 'true',
    after: senderAfter.value, delay: $('sender-delay').value,
    enter: $('sender-enter').checked, escapes: $('sender-escapes').checked,
  };
}
function restoreSenderOptions(saved = {}) {
  document.querySelector(`input[name="sender-format"][value="${saved.format || 'text'}"]`).checked = true;
  document.querySelector(`input[name="sender-unit"][value="${saved.unit || 'line'}"]`).checked = true;
  senderAll.checked = saved.all === true;
  senderCount.value = saved.count || '1';
  senderInterval.value = saved.interval || '1.00';
  senderScope.value = saved.scope || 'current';
  senderAfterToggle.setAttribute('aria-pressed', saved.afterOn ? 'true' : 'false');
  senderAfterWrap.hidden = !saved.afterOn;
  senderAfter.value = saved.after || '5';
  $('sender-delay').value = saved.delay || '100';
  $('sender-delay').disabled = senderAll.checked;
  $('sender-enter').checked = saved.enter === true;
  $('sender-escapes').checked = saved.escapes === true;
  const wantedIds = new Set(saved.selectedIds || []);
  for (const input of $('sender-selected').querySelectorAll('input')) input.checked = wantedIds.has(input.value);
  updateSenderFormatState();
}

function cancelSenderReview() {
  if (!senderReview && reviewEl.hidden) return;
  senderReview = null;
  reviewEl.hidden = true;
  $('sched-preview').value = '';
  updateSenderTarget();
}

function updateSenderScopeState() {
  if (stagedSender) senderScope.value = 'current';
  senderScope.disabled = !!stagedSender;
  renderSenderSelected();
}

const senderEditor = installSenderEditor({
  input: senderInput,
  gutter: $('sender-gutter'),
  draftList: $('sender-drafts'),
  onDeactivate: (draft) => {
    draft.options = snapshotSenderOptions();
  },
  onActivate: (draft) => {
    cancelSenderReview();
    stagedSender = draft.staged || null;
    restoreSenderOptions(draft.options);
    updateSenderScopeState();
    if (senderScope.value === 'selected') {
      const wanted = new Set(draft.options?.selectedIds || []);
      for (const input of $('sender-selected').querySelectorAll('input')) input.checked = wanted.has(input.value);
    }
    updateSenderTarget();
  },
  onInput: () => {
    cancelSenderReview();
    if (stagedSender && senderEditor.current().staged === stagedSender
      && senderInput.value !== stagedSender.normalized) stagedSender.dirty = true;
    if (senderInput.value === '') {
      const draft = senderEditor.current();
      const had = !!stagedSender && draft.staged === stagedSender;
      if (had) stagedSender = null;
      draft.staged = null;
      if (had) updateSenderScopeState();
      if (had) updateSenderTarget();
    }
  },
});
senderEditor.refresh();

function senderInputs() {
  const text = (stagedSender && senderInput.value === stagedSender.normalized)
    ? stagedSender.text
    : senderInput.value;
  const hex = senderFormat() === 'hex';
  const mode = senderAll.checked ? 'all' : senderUnit();
  return {
    text,
    mode,
    delay: Number($('sender-delay').value),
    appendEnter: $('sender-enter').checked,
    escapes: !hex && $('sender-escapes').checked,
    hex,
    count: Number(senderCount.value),
    intervalSeconds: Number(senderInterval.value),
    afterEnabled: senderAfterToggle.getAttribute('aria-pressed') === 'true',
    afterSeconds: senderAfterToggle.getAttribute('aria-pressed') === 'true' ? Number(senderAfter.value) : 0,
    scope: stagedSender ? 'current' : senderScope.value,
  };
}

function recordById(id) {
  return centerTabs.get(id) ?? bottomTabs.get(id) ?? null;
}
function allSessionRecords() {
  return [...centerTabs.values(), ...bottomTabs.values()];
}
function writableBasic(t) {
  return t && !t.disposed && !t.exited && t.sessionReady
    && t.kind !== 'tunnel' && !t.localMode && !t.readOnly;
}

// Arming eligibility: a live, writable terminal with no competing input
// stream (trigger, Account OneKey arm, Sync channel, modem/autoZ
// transfer), no unsupported tunnel, and no locked screen.
function schedEligible(t, { allowTrigger = false } = {}) {
  return writableBasic(t)
    && (allowTrigger || !t.sendTrigger) && !t.syncChannel
    && !(t.accountArm && !t.accountArm.done)
    && !(modemRun && modemRun.target === t)
    && !(autoZState && autoZState.sessionId === t.id)
    && !document.body.classList.contains('screen-is-locked');
}
function hexCapable(t) {
  return t && (t.kind === 'serial' || t.kind === 'tcp'
    || (t.kind === 'ssh' && t.request?.sshClient === 'builtin'));
}
function senderPinnedTarget() {
  return stagedSender ? recordById(stagedSender.targetId) : senderTargetRecord();
}
function targetLabel(t) {
  const endpoint = ctxLabel(t.request, t.nameSpan.textContent);
  return `${t.nameSpan.textContent} — ${endpoint} [${t.kind}]`;
}
function renderSenderSelected() {
  const box = $('sender-selected');
  box.hidden = $('sender-scope').value !== 'selected' || !!stagedSender;
  if (box.hidden) return;
  const rows = allSessionRecords().filter(writableBasic);
  const roster = rows.map((t) => `${t.id}\n${t.nameSpan.textContent}`).join('\n');
  if (box.dataset.roster === roster && box.childElementCount === rows.length) return;
  const checked = new Set([...box.querySelectorAll('input:checked')].map((input) => input.value));
  const frag = document.createDocumentFragment();
  for (const t of rows) {
    const label = document.createElement('label');
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.value = t.id;
    cb.checked = checked.has(t.id);
    label.append(cb, document.createTextNode(t.nameSpan.textContent));
    frag.appendChild(label);
  }
  box.dataset.roster = roster;
  box.replaceChildren(frag);
}
function collectSenderTargets(opts, { allowTrigger = false } = {}) {
  const ids = opts.scope === 'selected'
    ? [...$('sender-selected').querySelectorAll('input:checked')].map((input) => input.value)
    : [];
  return resolveSenderTargets({
    records: allSessionRecords(),
    current: senderPinnedTarget(),
    scope: opts.scope,
    selectedIds: ids,
    eligible: (t) => schedEligible(t, { allowTrigger }),
    pinned: !!stagedSender,
  });
}

function writeSenderUnit(target, unit, hex, scheduled = false) {
  if (hex) return window.harbor.writeHex(target.id, unit);
  return scheduled ? window.harbor.scheduledWrite(target.id, unit) : window.harbor.write(target.id, unit);
}

function unchangedStagedDraft(arm, opts) {
  const now = senderInputs();
  return arm.draft && !arm.draft.dirty && stagedSender === arm.draft
    && senderInput.value === arm.draft.normalized
    && Object.keys(opts).every((key) => opts[key] === now[key]);
}
function releaseUnchangedStagedDraft(arm, opts) {
  if (!unchangedStagedDraft(arm, opts)) return;
  stagedSender = null;
  senderEditor.current().staged = null;
  senderEditor.setCurrentText('');
  updateSenderScopeState();
}

async function senderDoSend() {
  if (senderJob) { setStatus('A paced send is already running.', true); return; }
  if (senderReview) return; // review is explicit and immutable; never re-arm over it
  if (anyDialogOpen()) { setStatus('Close the open dialog before sending.', true); return; }
  const opts = senderInputs();
  const directSingle = opts.scope === 'current' && opts.count === 1 && !opts.afterEnabled;
  let plan;
  let targets;
  try {
    if (!Number.isInteger(opts.count) || opts.count < 1 || opts.count > 100) {
      throw new Error('Count must be a whole number (1–100)');
    }
    plan = planSend(opts);
    targets = collectSenderTargets(opts, { allowTrigger: directSingle });
    if (opts.hex) {
      const bad = targets.find((t) => !hexCapable(t));
      if (bad) throw new Error(`Hex writes are unsupported for ${targetLabel(bad)}.`);
    }
  } catch (err) { setStatus(err.message, true); return; }
  const needsReview = !directSingle || targets.length !== 1;
  if (needsReview) {
    let schedule;
    try {
      schedule = planSchedule({
        afterSeconds: opts.afterSeconds,
        count: opts.count,
        intervalSeconds: opts.intervalSeconds,
      }, plan, { allowImmediate: !opts.afterEnabled, fractionalInterval: true });
    } catch (err) { setStatus(err.message, true); return; }
    senderReview = {
      targets, plan, opts, schedule,
      draft: stagedSender,
    };
    const targetBox = $('sched-target');
    const frag = document.createDocumentFragment();
    for (const target of targets) {
      const row = document.createElement('div');
      row.className = 'sched-target-row';
      row.textContent = targetLabel(target);
      frag.appendChild(row);
    }
    const count = document.createElement('div');
    count.className = 'sched-target-count';
    count.textContent = `${targets.length} pinned target${targets.length === 1 ? '' : 's'}`;
    frag.appendChild(count);
    targetBox.replaceChildren(frag);
    $('sched-preview').value = previewPayload(plan);
    $('sched-timing').textContent = `${opts.hex ? 'Hex' : 'Text'}, ${plan.mode} mode, ${plan.delay} ms pacing; `
      + `${opts.afterEnabled ? `after ${opts.afterSeconds}s` : 'immediately'}; `
      + `${schedule.count} round(s); interval ${schedule.intervalMs / 1000}s`;
    reviewEl.hidden = false;
    updateSenderTarget();
    reviewEl.scrollIntoView({ block: 'nearest' });
    return;
  }
  await runDirectSenderJob({ targets, plan, opts, draft: stagedSender });
}

async function runDirectSenderJob(arm) {
  const [target] = arm.targets;
  const label = targetLabel(target);
  const abort = new AbortController();
  cancelSendTrigger(target, { silent: true });
  senderJob = { abort, targetIds: new Set([target.id]) };
  senderSend.disabled = true;
  $('sender-cancel').disabled = false;
  try {
    const res = await runSend(arm.plan, {
      write: (unit) => (recordById(target.id) === target && schedEligible(target) && !anyDialogOpen()
        ? writeSenderUnit(target, unit, arm.opts.hex)
        : false),
      signal: abort.signal,
    });
    if (res.failed) setStatus(`Send to ${label} stopped — target no longer accepting input (${res.sent}/${arm.plan.units.length} sent).`, true);
    else if (res.aborted) setStatus(`Send canceled after ${res.sent}/${arm.plan.units.length} unit(s).`);
    else {
      setStatus(`Sent ${arm.plan.units.length} unit(s) to ${label}.`);
      releaseUnchangedStagedDraft(arm, arm.opts);
    }
  } catch (err) {
    setStatus(`Send failed: ${err.message || err}`, true);
  } finally {
    if (senderJob && senderJob.abort === abort) senderJob = null;
    updateSenderTarget();
    $('sender-cancel').disabled = true;
  }
}

$('sched-confirm').addEventListener('click', (e) => {
  if (!e.isTrusted || !senderReview) return;
  const arm = senderReview;
  if (senderJob || arm.targets.some((t) => recordById(t.id) !== t || !schedEligible(t))) {
    cancelSenderReview();
    setStatus('A pinned Sender target changed — review and start again.', true);
    return;
  }
  senderSend.scrollIntoView({ block: 'nearest' });
  cancelSenderReview();
  setStatus(`Sender started for ${arm.targets.length} pinned target(s).`);
  void runScheduledJob(arm, arm.schedule);
});
$('sched-cancel').addEventListener('click', () => {
  senderSend.scrollIntoView({ block: 'nearest' });
  cancelSenderReview();
});

let scheduleCountdownTimer = null;
function clearScheduleCountdown() {
  if (scheduleCountdownTimer !== null) clearInterval(scheduleCountdownTimer);
  scheduleCountdownTimer = null;
}
function setSenderInlineStatus(text) {
  senderStatusEl.textContent = text || '';
  senderStatusEl.title = text || '';
}
function showScheduleProgress(label, p) {
  if (p.phase !== 'waiting') {
    clearScheduleCountdown();
    setSenderInlineStatus(`Sender → ${label}: sending round ${p.round}/${p.count}`);
    return;
  }
  const deadline = Date.now() + p.waitMs;
  const tick = () => {
    const remaining = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
    setSenderInlineStatus(`Sender → ${label}: round ${p.round}/${p.count} in ${remaining}s`);
  };
  clearScheduleCountdown();
  tick();
  scheduleCountdownTimer = setInterval(tick, 250);
}

async function runScheduledJob(arm, schedule) {
  const ids = arm.targets.map((t) => t.id);
  const label = arm.targets.length === 1 ? targetLabel(arm.targets[0]) : `${arm.targets.length} pinned targets`;
  const abort = new AbortController();
  senderJob = { abort, targetIds: new Set(ids), scheduled: true };
  senderSend.disabled = true;
  $('sender-cancel').disabled = false;
  try {
    const res = await runScheduledSend(arm.plan, schedule, {
      write: async (unit) => writeSenderTargetsSequential(arm.targets, unit, {
        signal: abort.signal,
        canWrite: (target) => !anyDialogOpen() && recordById(target.id) === target && schedEligible(target),
        write: async (target) => {
          try { return await writeSenderUnit(target, unit, arm.opts.hex, true); }
          catch { return false; }
        },
      }),
      signal: abort.signal,
      onProgress: (p) => showScheduleProgress(label, p),
    });
    if (res.failed) setStatus(`Scheduled send to ${label} stopped — target or window busy (${res.rounds}/${schedule.count} round(s), ${res.sent} unit(s) sent).`, true);
    else if (res.aborted) setStatus(`Scheduled send canceled after ${res.rounds}/${schedule.count} round(s), ${res.sent} unit(s).`);
    else {
      setStatus(`Scheduled send complete: ${res.rounds} round(s), ${res.sent} unit(s) to ${label}.`);
      releaseUnchangedStagedDraft(arm, arm.opts);
    }
  } catch (err) {
    setStatus(`Scheduled send failed: ${err.message || err}`, true);
  } finally {
    if (senderJob && senderJob.abort === abort) senderJob = null;
    clearScheduleCountdown();
    setSenderInlineStatus('');
    updateSenderTarget();
    $('sender-cancel').disabled = true;
  }
}

senderSend.addEventListener('click', (e) => {
  if (!e.isTrusted) return;
  void senderDoSend();
});
$('sender-cancel').addEventListener('click', cancelSenderJob);
$('sender-add').addEventListener('click', () => senderEditor.add());
$('sender-remove').addEventListener('click', () => {
  cancelSenderReview();
  const draft = senderEditor.current();
  if (draft.staged && draft.staged === stagedSender) stagedSender = null;
  draft.staged = null;
  senderEditor.remove();
  updateSenderScopeState();
  updateSenderTarget();
});
$('sender-clear').addEventListener('click', () => {
  cancelSenderReview();
  const draft = senderEditor.current();
  if (draft.staged && draft.staged === stagedSender) stagedSender = null;
  draft.staged = null;
  senderEditor.clear();
  updateSenderScopeState();
  updateSenderTarget();
});
$('sender-settings').addEventListener('click', () => {
  $('sender-options').hidden = !$('sender-options').hidden;
});
senderAfterToggle.addEventListener('click', () => {
  markActiveStagedDirty();
  const on = senderAfterToggle.getAttribute('aria-pressed') !== 'true';
  senderAfterToggle.setAttribute('aria-pressed', String(on));
  senderAfterWrap.hidden = !on;
  cancelSenderReview();
});
senderScope.addEventListener('change', () => { markActiveStagedDirty(); cancelSenderReview(); renderSenderSelected(); updateSenderTarget(); });
function markActiveStagedDirty() {
  if (stagedSender && senderEditor.current().staged === stagedSender) stagedSender.dirty = true;
}
for (const el of [senderCount, senderInterval, senderAfter, $('sender-delay'), $('sender-enter'), $('sender-escapes'), senderAll]) {
  el.addEventListener('input', () => { markActiveStagedDirty(); cancelSenderReview(); });
  el.addEventListener('change', () => { markActiveStagedDirty(); cancelSenderReview(); });
}
for (const el of document.querySelectorAll('input[name="sender-format"],input[name="sender-unit"]')) {
  el.addEventListener('change', () => { markActiveStagedDirty(); cancelSenderReview(); });
}
for (const el of document.querySelectorAll('input[name="sender-format"]')) {
  el.addEventListener('change', updateSenderFormatState);
}
updateSenderFormatState();
for (const el of document.querySelectorAll('input[name="sender-unit"]')) {
  el.addEventListener('change', () => {
    if (el.checked) $('sender-delay').value = el.value === 'char' ? '20' : '100';
  });
}
$('sender-selected').addEventListener('change', () => { cancelSenderReview(); updateSenderTarget(); });
senderAll.addEventListener('change', () => {
  $('sender-delay').disabled = senderAll.checked;
});
$('sender-delay').disabled = false;
// Ctrl/Cmd+Enter sends; a plain Enter inserts a newline in the editor.
senderInput.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !e.shiftKey && !e.altKey
    && e.isTrusted && !e.repeat && !e.isComposing) {
    e.preventDefault();
    if (!senderSend.disabled) void senderDoSend();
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
    const target = workbenchTargetRecord();
    if (target?.serialToken) void offerSerialPassword(target, true);
    if (modalOverlay.open && !manualOneKey && loadedProfileName) applyBoundOneKey(loadedProfileName);
    else refreshOneKeySelect();
  },
});
window.harbor.onOneKeyPasswordStatus((_id, result) => {
  void refreshOneKeys();
  if (result?.saved === false) setStatus('Password was not saved to OneKey.', true);
});
wireManagerControls();
$('btn-onekey-manager').addEventListener('click', (e) => openManager(e.currentTarget));
quickBar = createQuickBar({
  $, setStatus, promptDialog, target: quickCommandTarget, showMenu: showPopupMenu,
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
    updateGeneration += 1;
    updateBusy = false;
    updateButton.hidden = true;
    updateButton.textContent = '';
    mouseCopyRecord = null;
    closeMenus();
    closePopupMenu();
    pasteGen += 1;
    closePasteDialog();
    closeTriggerDialog();
    cancelSenderReview();
    if (searchDlg.open) closeSearchDialog();
    if ($('ssh-auth').open) $('ssh-auth').close(); // wipe + reply(null) via the close handler
    if ($('prompt-dialog').open) $('prompt-dialog').close(); // wipe via its close handler
    closeManager(); // OneKey Manager: drop draft + any revealed value
    quickBar?.suspend();
    { const qbo = $('qb-options'); if (qbo) qbo.open = false; }
    dockResizers?.cancel();
    cancelSessionTabDrag?.();
    transferDock.reset();
    dropHoverClear();
    clearAutoZBar();
    if ($('account-dialog').open) $('acc-cancel').click();
    cancelSenderJob();
    agentDock?.reset(); // wipe pending view; disk audit stays
    stagedSender = null;
    senderEditor.reset();
    $('sender-selected').replaceChildren();
    delete $('sender-selected').dataset.roster;
    for (const rec of [...centerTabs.values(), ...bottomTabs.values()]) {
      rec.terminalHighlighter?.hideTooltip();
      rec.serialToken = null;
      rec.agentSentView?.clear();
      rec.agentResultView?.clear();
      rec.takeoverActive = false;
      if (rec.accountArm) rec.accountArm.stop();
      cancelSendTrigger(rec, { silent: true });
      if (rec.syncChannel) { rec.syncChannel = null; updateSyncBadge(rec); }
      if (rec.termHost?.dataset.fileDrop) {
        delete rec.termHost.dataset.fileDrop;
        delete rec.termHost.dataset.dropSession;
      }
    }
    updateSenderScopeState();
    updateSenderTarget();
  },
  onUnlocked: () => {
    // Sync snapshots sent while locked were dropped main-side — reset the
    // signature so the current names/ready state is re-pushed, then reload.
    agentSessionsSent = '';
    void quickBar?.resume();
    layoutPanes();
    refreshDocks();
    agentDock?.reload();
    syncAgentState();
    void reloadHighlightRules();
    void refreshOneKeys();
  },
  onReady: () => {
    void quickBar?.resume();
    void initializeSessionStore().then(() => {
      try {
        const savedOp = Number(localStorage.getItem('harbor.opacity'));
        if (OPACITY_CHOICES.includes(savedOp) && savedOp !== 100) applyWindowOpacity(savedOp);
      } catch { /* private mode */ }
      refreshDevices();
      void reloadHighlightRules();
      // One dedicated bottom shell; center starts empty.
      if (!centerTabs.size && !bottomTabs.size) createTab({ type: 'local', auto: true }, 'Shell', 'bottom');
      layoutPanes();
      refreshDocks();
      void refreshOneKeys();
    });
  },
});

// Keep pane strips truthful when the bridge dies or state changes elsewhere.
function syncAgentState() {
  void window.harbor.agentState?.().then((state) => {
    if (!state) return;
    quickBar?.syncAgentAccess(state.quickBarAccess === true);
    highlightAccessEnabled = state.highlightAccess === true;
    const rows = new Map((state.sessions || []).map((r) => [r.id, r]));
    for (const rec of [...centerTabs.values(), ...bottomTabs.values()]) {
      rec.takeoverActive = rows.get(rec.id)?.takeover === true;
    }
    updateCtxRow();
    updateBottomTakeover();
  }).catch(() => {});
}
window.harbor.onAgentChanged?.(syncAgentState);
window.harbor.onLogOpenRequest?.((sourceId, ticket) => {
  const source = centerTabs.get(sourceId);
  if (!canOpenLogViewer(source)) {
    setStatus('dsh requested a Log Viewer for a source tab that is no longer connected.', true);
    return;
  }
  void openLogViewer(source, ticket);
});
window.harbor.onHighlightChanged?.(() => { void reloadHighlightRules(); });
syncAgentState(); // Local CLI may have started before this listener existed

agentDock = initAgentDock({
  $, api: window.harbor,
  hooks: {
    onStateChanged: () => {},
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
    senderJobFor: (id) => (senderJob && senderJob.targetIds?.has(id) ? senderJob : null),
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
const chromeInputBlocked = () => document.body.classList.contains('screen-is-locked')
  || document.body.classList.contains('lock-loading') || anyDialogOpen();
dockResizers = installDockResizers({
  $,
  blocked: chromeInputBlocked,
});
cancelSessionTabDrag = installSessionTabs({
  list: tabsEl,
  tabs: centerTabs,
  organize: $('btn-organize-tabs'),
  blocked: chromeInputBlocked,
  onReorder: () => { rebuildExplorer(); syncAgentSessions(); },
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
// refreshDevices + first bottom shell + layout run inside screen-lock
// onReady above (after the authoritative state check resolves).
