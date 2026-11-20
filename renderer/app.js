'use strict';

import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon } from '@xterm/addon-search';
import '@xterm/xterm/css/xterm.css';

const $ = (id) => document.getElementById(id);
const tabsEl = $('tabs');
const areaEl = $('terminal-area');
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

const tabs = new Map(); // id -> record
let activeId = null;
let splitSecondaryId = null;
let splitEnabled = false;

const BAUD_RATES = [110,300,600,1200,2400,4800,9600,14400,19200,38400,57600,115200,128000,230400,256000,460800,921600];
const PROFILE_KEY = 'harbor.profiles';
const MAX_PROFILES = 50;
const MAX_TABS = 16;
const PROTOCOLS = new Set(['local','ssh','sftp','tcp','telnet','serial']);
const PROFILE_FIELD_MAX = { host: 253, user: 64, port: 5, path: 128, baudRate: 6 };
// fields allowed per protocol, beyond the shared 'protocol' key
const PROFILE_FIELDS_BY_PROTOCOL = {
  local: [],
  ssh: ['host','user','port'],
  sftp: ['host','user','port'],
  tcp: ['host','port'],
  telnet: ['host','port'],
  serial: ['path','baudRate'],
};

function setStatus(message, isError = false) {
  statusEl.textContent = message;
  statusEl.classList.toggle('error', isError);
}

// ---------- profiles (localStorage; no secrets, no commands) ----------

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
  };
  for (const f of PROFILE_FIELDS_BY_PROTOCOL[proto]) {
    if (formValues[f]) prof[f] = formValues[f];
  }
  return prof;
}

function applyProfile(prof) {
  protocolEl.value = typeof prof.protocol === 'string' ? prof.protocol : 'local';
  applyProtocolVisibility();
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
    deviceEl.value = ''; // reset rather than keep a stale copied device
  }
  baudEl.value = BAUD_RATES.includes(Number(prof.baudRate)) ? prof.baudRate : '9600';
}

// ---------- form ----------

function applyProtocolVisibility() {
  const proto = protocolEl.value;
  const isSerial = proto === 'serial';
  const isLocal = proto === 'local';
  for (const el of document.querySelectorAll('.field[data-for]')) {
    const f = el.dataset.for;
    el.hidden =
      (isSerial && (f === 'host' || f === 'user' || f === 'port')) ||
      (isLocal && (f === 'host' || f === 'user' || f === 'port')) ||
      (!isSerial && (f === 'device' || f === 'baud')) ||
      (proto === 'tcp' && f === 'user') ||
      (proto === 'telnet' && f === 'user');
  }
  plaintextWarning.hidden = !(proto === 'tcp' || proto === 'telnet');
  portInput.placeholder = proto === 'telnet' ? '23' : proto === 'tcp' ? 'required' : '22';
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
  if (proto === 'local') return { request: { type: 'local' }, title: 'local' };
  if (proto === 'serial') {
    const path = deviceEl.value.trim();
    if (!path) return { error: 'Select a serial device (refresh the list if empty).' };
    const request = { type: 'serial', path };
    if (baudEl.value) request.baudRate = baudEl.value;
    return { request, title: path };
  }
  const host = hostInput.value.trim();
  if (!host) return { error: 'Enter a host.' };
  const request = { type: proto, host };
  if ((proto === 'ssh' || proto === 'sftp') && userInput.value.trim()) {
    request.user = userInput.value.trim();
  }
  if (portInput.value.trim()) request.port = portInput.value.trim();
  return { request, title: host };
}

// ---------- tabs & split ----------

function layoutPanes() {
  for (const [tid, t] of tabs) {
    const isActive = tid === activeId;
    const isSecondary = splitEnabled && tid === splitSecondaryId;
    t.tabBtn.setAttribute('aria-selected', String(isActive));
    t.pane.classList.toggle('active', isActive);
    t.pane.classList.toggle('split-secondary', isSecondary);
  }
  areaEl.classList.toggle('split', splitEnabled && splitSecondaryId !== null);
  for (const [tid, t] of tabs) {
    if ((tid === activeId || tid === splitSecondaryId) && !t.disposed) {
      requestAnimationFrame(() => {
        if (t.disposed) return;
        try { t.fit.fit(); } catch { /* disposed */ }
      });
    }
  }
}

function selectTab(id, { asSecondary = false } = {}) {
  const t = tabs.get(id);
  if (!t || t.disposed) return;
  if (asSecondary && id !== activeId) {
    splitSecondaryId = id;
  } else {
    const previous = activeId;
    activeId = id;
    if (splitEnabled && id === splitSecondaryId && previous !== null) {
      // clicking the secondary pane swaps perspectives
      splitSecondaryId = previous;
    } else if (splitSecondaryId === id) {
      splitSecondaryId = null;
    }
  }
  layoutPanes();
  requestAnimationFrame(() => {
    if (t.disposed || activeId !== id) return;
    t.term.focus();
  });
}

function disposeTab(id) {
  const t = tabs.get(id);
  if (!t || t.disposed) return;
  t.disposed = true;
  for (const fn of t.cleanupFns) {
    try { fn(); } catch { /* noop */ }
  }
  t.resizeObserver.disconnect();
  t.term.dispose();
  t.li.remove();
  t.pane.remove();
  tabs.delete(id);
  if (splitSecondaryId === id) splitSecondaryId = null;
  if (activeId === id) {
    activeId = splitSecondaryId !== null ? splitSecondaryId : null;
    splitSecondaryId = null;
    const next = tabs.keys().next().value;
    if (activeId === null && next !== undefined) activeId = next;
  }
  if (activeId !== null) selectTab(activeId); else layoutPanes();
}

async function createTab(request, title) {
  if (tabs.size >= MAX_TABS) {
    setStatus(`Tab limit reached (${MAX_TABS}); close a tab first.`, true);
    return;
  }
  const id = crypto.randomUUID().replace(/-/g, '');

  const pane = document.createElement('div');
  pane.className = 'pane';
  pane.dataset.sessionId = id;
  areaEl.appendChild(pane);

  const li = document.createElement('li');
  li.className = 'tab-item';
  const tabBtn = document.createElement('button');
  tabBtn.type = 'button';
  tabBtn.className = 'tab';
  tabBtn.setAttribute('role', 'tab');
  tabBtn.setAttribute('aria-selected', 'false');
  const nameSpan = document.createElement('span');
  nameSpan.textContent = title;
  tabBtn.appendChild(nameSpan);
  const closeBtn = document.createElement('button');
  closeBtn.className = 'close';
  closeBtn.type = 'button';
  closeBtn.setAttribute('aria-label', `Close ${title}`);
  closeBtn.textContent = '×';
  li.append(tabBtn, closeBtn);
  tabsEl.appendChild(li);

  const term = new Terminal({
    fontFamily: 'ui-monospace, "SF Mono", Menlo, Consolas, monospace',
    fontSize: 13,
    cursorBlink: true,
    theme: { background: '#0f1419' },
  });
  const fit = new FitAddon();
  const search = new SearchAddon();
  term.loadAddon(fit);
  term.loadAddon(search);
  term.open(pane);

  const record = {
    term, fit, search, pane, li, tabBtn, nameSpan, title,
    disposed: false, exited: false, sessionReady: false,
    cleanupFns: [], resizeObserver: null,
  };
  tabs.set(id, record);

  record.cleanupFns.push(
    window.harbor.onData(id, (data) => {
      if (!record.disposed) term.write(data);
    }),
    window.harbor.onExit(id, (exitCode, signal) => {
      if (record.disposed) return;
      record.exited = true;
      record.sessionReady = false;
      console.info('[harbor-terminal] session exit', id, exitCode);
      term.write(`\r\n\x1b[90m[process exited: code ${exitCode}${signal ? `, signal ${signal}` : ''}]\x1b[0m\r\n`);
      setStatus(`${title} exited (${exitCode}).`);
      nameSpan.textContent = `${title} (exited)`;
    }),
  );

  term.onData((data) => {
    if (!record.disposed && record.sessionReady) {
      window.harbor.write(id, data).catch(() => {});
    }
  });
  term.onResize(({ cols, rows }) => {
    if (!record.disposed && record.sessionReady) {
      window.harbor.resize(id, cols, rows).catch(() => {});
    }
  });

  record.resizeObserver = new ResizeObserver(() => {
    if (record.disposed || (id !== activeId && id !== splitSecondaryId)) return;
    try { fit.fit(); } catch { /* disposed */ }
  });
  record.resizeObserver.observe(pane);

  const doClose = () => {
    window.harbor.close(id).catch(() => {});
    disposeTab(id);
  };
  closeBtn.addEventListener('click', (e) => { e.stopPropagation(); doClose(); });
  tabBtn.addEventListener('click', (e) => {
    selectTab(id, { asSecondary: splitEnabled && e.shiftKey });
  });

  try {
    const result = await window.harbor.createSession(id, request);
    if (record.disposed) {
      window.harbor.close(id).catch(() => {});
      return;
    }
    if (!record.exited) {
      record.sessionReady = true;
      nameSpan.textContent = result.label || title;
      setStatus(
        result.kind === 'ssh' || result.kind === 'sftp'
          ? `${result.label || title} started (awaiting login).`
          : `${result.label || title} started.`
      );
    } else {
      window.harbor.close(id).catch(() => {});
    }
    if (splitEnabled && splitSecondaryId === null) {
      for (const tid of tabs.keys()) {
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
  } catch (err) {
    setStatus(`Failed to start ${title}: ${err.message || err}`, true);
    window.harbor.close(id).catch(() => {});
    disposeTab(id);
  }
}

// ---------- search ----------

function activeSearch() {
  const t = tabs.get(activeId);
  return t && !t.disposed ? t.search : null;
}

function toggleSearch(show) {
  const visible = show ?? searchBar.hidden;
  searchBar.hidden = !visible;
  if (visible) {
    searchInput.focus();
    searchInput.select();
  } else {
    const t = tabs.get(activeId);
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

$('connect-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const { request, title, error } = buildRequest();
  if (error) {
    setStatus(error, true);
    return;
  }
  createTab(request, title);
});

$('profile-form').addEventListener('submit', (e) => e.preventDefault());
$('btn-profile-load').addEventListener('click', () => {
  const profiles = loadProfiles();
  const prof = profiles[profileSelect.value];
  if (!prof) {
    setStatus('Select a saved profile first.', true);
    return;
  }
  applyProfile(prof);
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
  profiles[name] = currentFormProfile();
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

splitBtn.addEventListener('click', () => {
  splitEnabled = !splitEnabled;
  splitBtn.setAttribute('aria-pressed', String(splitEnabled));
  if (!splitEnabled) {
    splitSecondaryId = null;
  } else {
    // pick another tab as the secondary pane when one exists; a second tab
    // opened later auto-fills it
    for (const tid of tabs.keys()) {
      if (tid !== activeId) { splitSecondaryId = tid; break; }
    }
    if (splitSecondaryId === null) setStatus('Split enabled — open a second tab.', false);
  }
  layoutPanes();
});

$('btn-search').addEventListener('click', () => toggleSearch());
$('search-close').addEventListener('click', () => toggleSearch(false));
$('search-next').addEventListener('click', () => doSearch('next'));
$('search-prev').addEventListener('click', () => doSearch('prev'));
searchInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') doSearch(e.shiftKey ? 'prev' : 'next');
  if (e.key === 'Escape') toggleSearch(false);
});

document.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && (e.key === 'f' || e.key === 'F')) {
    e.preventDefault();
    toggleSearch(true);
  }
});

// ---------- init ----------

applyProtocolVisibility();
refreshProfileSelect();
refreshDevices();
createTab({ type: 'local' }, 'local');
