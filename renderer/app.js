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

const centerTabs = new Map(); // center sessions
const bottomTabs = new Map(); // dedicated bottom shell zone
let activeId = null;
let splitSecondaryId = null;
let splitEnabled = false;
let bottomActiveId = null;
let senderTargetId = null; // last terminal the user explicitly focused
let localFiler = null;      // { rootName, crumbs, atRoot, entries, truncated } or null

const BAUD_RATES = [110,300,600,1200,2400,4800,9600,14400,19200,38400,57600,115200,128000,230400,256000,460800,921600];
const PROFILE_KEY = 'harbor.profiles';
const MAX_PROFILES = 50;
const MAX_TABS = 16;
const MAX_SENDER_LEN = 2048;
const PROTOCOLS = new Set(['local','ssh','sftp','tcp','telnet','serial']);
const PROFILE_FIELD_MAX = { host: 253, user: 64, port: 5, path: 128, baudRate: 6 };
const PROFILE_FIELDS_BY_PROTOCOL = {
  local: [],
  ssh: ['host','user','port'],
  sftp: ['host','user','port'],
  tcp: ['host','port'],
  telnet: ['host','port'],
  serial: ['path','baudRate'],
};
const PROTO_SQ = { local:'sq-green', ssh:'sq-pink', sftp:'sq-pink', tcp:'sq-blue', telnet:'sq-blue', serial:'sq-yellow', tunnel:'sq-pink' };

function setStatus(message, isError = false) {
  statusEl.textContent = message;
  statusEl.classList.toggle('error', isError);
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
  };
  for (const f of PROFILE_FIELDS_BY_PROTOCOL[proto]) {
    if (formValues[f]) prof[f] = formValues[f];
  }
  return prof;
}

function applyProfile(prof) {
  protocolEl.value = PROTOCOLS.has(prof.protocol) ? prof.protocol : 'local';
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
    deviceEl.value = '';
  }
  baudEl.value = BAUD_RATES.includes(Number(prof.baudRate)) ? prof.baudRate : '9600';
}

// ---------- form / modal ----------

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
      ((proto === 'tcp' || proto === 'telnet') && f === 'user');
  }
  plaintextWarning.hidden = !(proto === 'tcp' || proto === 'telnet');
  portInput.placeholder = proto === 'telnet' ? '23' : proto === 'tcp' ? 'required' : '22';
}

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
function openModal(opener) {
  modalOpener = opener || document.activeElement;
  modalOverlay.hidden = false;
  applyProtocolVisibility();
  protocolEl.focus();
}

function closeModal() {
  modalOverlay.hidden = true;
  if (modalOpener && modalOpener.focus) {
    try { modalOpener.focus(); } catch { /* gone */ }
    modalOpener = null;
  }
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
    st.textContent = t.exited ? 'exited' : t.sessionReady ? 'running' : 'starting';
    li.append(sq, name, st);
    li.classList.toggle('selected', id === activeId);
    li.addEventListener('click', () => selectTab(id));
    explorerList.appendChild(li);
  }
  if (explorerList.children.length === 0) {
    const li = document.createElement('li');
    li.className = 'quiet';
    li.textContent = centerTabs.size === 0 ? 'No open sessions' : 'No matches';
    explorerList.appendChild(li);
  }
}

function renderSessionDock() {
  const q = sessionFilter.value.trim().toLowerCase();
  sessionList.innerHTML = '';
  const group = document.createElement('li');
  group.className = 'group';
  group.textContent = 'Saved profiles';
  sessionList.appendChild(group);
  const profiles = loadProfiles();
  let any = false;
  for (const name of Object.keys(profiles).sort()) {
    if (q && !name.toLowerCase().includes(q)) continue;
    any = true;
    const prof = profiles[name];
    const li = document.createElement('li');
    const sq = document.createElement('span');
    sq.className = `sq ${PROTO_SQ[prof.protocol] || 'sq-gray'}`;
    const span = document.createElement('span');
    span.textContent = name;
    li.append(sq, span);
    li.title = 'Load into New Session dialog';
    li.addEventListener('click', () => {
      applyProfile(prof);
      profileNameInput.value = name;
      openModal();
      setStatus(`Profile "${name}" loaded; press Open to connect.`);
    });
    sessionList.appendChild(li);
  }
  if (!any) {
    const li = document.createElement('li');
    li.className = 'quiet';
    li.textContent = 'No saved profiles';
    sessionList.appendChild(li);
  }
}

// Local read-only filer plus the live SFTP command-line affordance.
function rebuildFiler() {
  filerBody.innerHTML = '';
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
      div.className = 'filer-entry';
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
    span.textContent = 'No folder selected — Open to browse local files (read-only).';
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
}

async function filerNavigate(action, name) {
  try {
    const res = await window.harbor.filerNavigate(action, name);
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

function rebuildOutline() {
  const q = outlineFilter.value.trim().toLowerCase();
  outlineBody.innerHTML = '';
  const t = centerTabs.get(activeId);
  if (!t || t.disposed || t.bookmarks.length === 0) {
    const span = document.createElement('span');
    span.className = 'quiet';
    span.textContent = 'No outline available';
    outlineBody.appendChild(span);
    return;
  }
  const ul = document.createElement('ul');
  ul.className = 'dock-list';
  t.bookmarks.forEach((b, i) => {
    if (q && !b.label.toLowerCase().includes(q)) return;
    const li = document.createElement('li');
    const sq = document.createElement('span');
    sq.className = 'sq sq-blue';
    const name = document.createElement('span');
    name.textContent = b.label;
    const del = document.createElement('span');
    del.className = 'state';
    del.textContent = '×';
    del.title = 'Remove bookmark';
    del.addEventListener('click', (e) => {
      e.stopPropagation();
      try { b.marker.dispose(); } catch { /* gone */ }
      t.bookmarks.splice(i, 1);
      rebuildOutline();
    });
    li.append(sq, name, del);
    li.title = 'Scroll to line';
    li.addEventListener('click', () => {
      if (t.disposed) return;
      try { t.term.scrollToLine(b.marker.line); } catch { /* stale */ }
    });
    ul.appendChild(li);
  });
  outlineBody.appendChild(ul);
}

function refreshDocks() {
  rebuildExplorer();
  rebuildFiler();
  rebuildOutline();
  updateCtxRow();
  updateSenderTarget();
  updateStatusInfo();
}

// ---------- context row & status ----------

function updateCtxRow() {
  const t = centerTabs.get(activeId);
  if (!t || t.disposed) {
    ctxChip.textContent = '—';
    ctxChip.className = 'ctx-chip';
    ctxTarget.textContent = 'no session';
    reconnectBtn.disabled = true;
    return;
  }
  ctxChip.textContent = t.kind;
  ctxChip.className = `ctx-chip proto-${t.kind}`;
  ctxTarget.textContent = ctxLabel(t.request, t.nameSpan.textContent);
  reconnectBtn.disabled = !t.exited;
}

const DEFAULT_PORTS = { ssh: '22', sftp: '22', telnet: '23' };

function ctxLabel(request, fallback) {
  if (!request) return fallback;
  if (request.type === 'local' || request.type === 'tunnel') return fallback;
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
  senderTarget.textContent = target ? target.nameSpan.textContent : '(focus a terminal to choose)';
  senderSend.disabled = !target;
}

function updateStatusInfo() {
  const t = centerTabs.get(activeId) || bottomTabs.get(bottomActiveId);
  $('st-session').textContent = t ? t.nameSpan.textContent : '—';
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
  if (t && !t.disposed && t.sessionReady && !t.exited) return t;
  return null;
}

function activeTarget() {
  return senderTargetRecord();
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
}

function selectTab(id, { asSecondary = false } = {}) {
  const t = centerTabs.get(id);
  if (!t || t.disposed) return;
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
  const map = tabsMapFor(zone);
  const t = map.get(id);
  if (!t || t.disposed) return;
  t.disposed = true;
  for (const fn of t.cleanupFns) {
    try { fn(); } catch { /* noop */ }
  }
  for (const b of t.bookmarks) {
    try { b.marker.dispose(); } catch { /* noop */ }
  }
  t.resizeObserver.disconnect();
  t.term.dispose();
  t.li.remove();
  t.pane.remove();
  map.delete(id);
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
  createTab(request, title, 'center');
}

async function createTab(request, title, zone = 'center') {
  const map = tabsMapFor(zone);
  if (centerTabs.size + bottomTabs.size >= MAX_TABS) {
    setStatus(`Tab limit reached (${MAX_TABS}); close a tab first.`, true);
    return;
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
  banner.innerHTML = '<b>The session is disconnected.</b> Press Enter to reconnect. <button type="button" class="ctx-btn">Reconnect</button>';
  banner.querySelector('button').addEventListener('click', () => reconnectTab(id));
  pane.appendChild(banner);

  const li = document.createElement('li');
  li.className = 'tab-item';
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
    fontFamily: 'ui-monospace, "SF Mono", Menlo, Consolas, monospace',
    fontSize: 13,
    cursorBlink: true,
    theme: { background: '#1c1c1c' },
  });
  const fit = new FitAddon();
  const search = new SearchAddon();
  term.loadAddon(fit);
  term.loadAddon(search);
  term.open(pane);

  const record = {
    id, term, fit, search, pane, banner, li, tabBtn, nameSpan, title, request,
    kind: request.type, zone,
    disposed: false, exited: false, sessionReady: false,
    cleanupFns: [], bookmarks: [], resizeObserver: null,
  };
  map.set(id, record);
  sq.className = `sq ${PROTO_SQ[request.type] || 'sq-gray'}`;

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
      if (zone === 'center' && record.request) banner.hidden = false;
      if (senderTargetId === id) updateSenderTarget();
      refreshDocks();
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
    return true;
  });

  // Sender target follows explicit user choice: real pointer presses on the
  // pane or focus entering the terminal's input both count.
  const chooseAsTarget = () => {
    if (!record.disposed) {
      senderTargetId = id;
      updateSenderTarget();
    }
  };
  pane.addEventListener('pointerdown', chooseAsTarget);
  if (term.textarea) term.textarea.addEventListener('focusin', chooseAsTarget);

  record.resizeObserver = new ResizeObserver(() => {
    if (record.disposed) return;
    if (zone === 'center' && id !== activeId && id !== splitSecondaryId) return;
    try { fit.fit(); } catch { /* disposed */ }
  });
  record.resizeObserver.observe(pane);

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
      layoutPanes();
      try { term.focus(); } catch { /* noop */ }
      updateSenderTarget();
      updateStatusInfo();
      return;
    }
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
    if (zone === 'bottom') {
      bottomActiveId = id;
      senderTargetId = id;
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
  } catch (err) {
    setStatus(`Failed to start ${title}: ${err.message || err}`, true);
    window.harbor.close(id).catch(() => {});
    disposeTab(id, zone);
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

const menuActions = {
  newSession: () => openModal(),
  newLocalTab: () => createTab({ type: 'local' }, 'local'),
  reconnect: () => { if (activeId !== null) reconnectTab(activeId); },
  closeTab: () => {
    if (activeId === null) return;
    window.harbor.close(activeId).catch(() => {});
    disposeTab(activeId);
  },
  quit: () => window.close(),
  copy: async () => {
    const t = activeTerm();
    if (!t) return;
    const sel = t.term.getSelection();
    if (!sel) return;
    try {
      await navigator.clipboard.writeText(sel);
      setStatus('Copied selection.');
    } catch {
      setStatus('Use Cmd+C / Ctrl+C in the terminal to copy.');
    }
  },
  paste: () => {
    // Clipboard reads are denied by app policy; the terminal's own paste
    // handling (bracketed paste via the browser event) is the path.
    const t = activeTerm();
    if (!t) { setStatus('No terminal to paste into.', true); return; }
    t.term.focus();
    setStatus('Use Cmd+V / Ctrl+V in the terminal to paste.');
  },
  selectAll: () => { const t = activeTerm(); if (t) t.term.selectAll(); },
  clearSelection: () => { const t = activeTerm(); if (t) t.term.clearSelection(); },
  clearBuffer: () => { const t = activeTerm(); if (t) t.term.clear(); },
  find: () => toggleSearch(true),
  findNext: () => { toggleSearch(true); doSearch('next'); },
  findPrev: () => { toggleSearch(true); doSearch('prev'); },
  bookmark: () => {
    const t = centerTabs.get(activeId);
    if (!t || t.disposed) { setStatus('No active center session to bookmark.', true); return; }
    try {
      const marker = t.term.registerMarker(0);
      const n = t.bookmarks.length + 1;
      t.bookmarks.push({ marker, label: `Mark ${n} — line ${t.term.buffer.active.cursorY + 1}` });
      rebuildOutline();
      setStatus('Bookmark added to Outline.');
    } catch { setStatus('Could not place bookmark.', true); }
  },
  gotoTop: () => { const t = activeTerm(); if (t) t.term.scrollToTop(); },
  gotoBottom: () => { const t = activeTerm(); if (t) t.term.scrollToBottom(); },
  toggleLeft: () => document.body.classList.toggle('hide-left'),
  toggleRight: () => document.body.classList.toggle('hide-right'),
  toggleBottom: () => {
    document.body.classList.toggle('hide-bottom');
    layoutPanes();
  },
  toggleFocus: () => {
    const on = !document.body.classList.contains('focus-mode');
    document.body.classList.toggle('focus-mode', on);
    $('btn-focus').setAttribute('aria-pressed', String(on));
    layoutPanes();
  },
  zoomIn: () => { const t = activeTerm(); if (t) { t.term.options.fontSize += 1; try { t.fit.fit(); } catch {} } },
  zoomOut: () => { const t = activeTerm(); if (t && t.term.options.fontSize > 6) { t.term.options.fontSize -= 1; try { t.fit.fit(); } catch {} } },
  zoomReset: () => { const t = activeTerm(); if (t) { t.term.options.fontSize = 13; try { t.fit.fit(); } catch {} } },
  refreshSerial: () => refreshDevices(),
  tunnels: () => openTunnels(),
  modeInfo: () => setStatus('Display modes are not configurable in Harbor Terminal.'),
  about: () => setStatus('Harbor Terminal 0.4.0 — independent tabbed terminal (local, SSH, SFTP, TCP, Telnet, serial).'),
};

const MENUS = [
  ['Session', [
    ['New Session…', 'newSession'],
    ['New Local Tab', 'newLocalTab'],
    ['sep'],
    ['Reconnect', 'reconnect'],
    ['Close Active Tab', 'closeTab'],
    ['sep'],
    ['Quit', 'quit'],
  ]],
  ['Edit', [
    ['Copy', 'copy'],
    ['Paste', 'paste'],
    ['sep'],
    ['Select All', 'selectAll'],
    ['Clear Selection', 'clearSelection'],
    ['Clear Buffer', 'clearBuffer'],
  ]],
  ['Search', [
    ['Find…', 'find', '⌘F'],
    ['Find Next', 'findNext'],
    ['Find Previous', 'findPrev'],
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
    ['Toggle Explorer/Filer Dock', 'toggleLeft'],
    ['Toggle Session/Outline Dock', 'toggleRight'],
    ['Toggle Sender/Shell Dock', 'toggleBottom'],
    ['sep'],
    ['Focus Mode', 'toggleFocus'],
    ['sep'],
    ['Zoom In', 'zoomIn'],
    ['Zoom Out', 'zoomOut'],
    ['Reset Zoom', 'zoomReset'],
  ]],
  ['Mode', [
    ['Alternate display modes — unavailable', null],
  ]],
  ['Tool', [
    ['Refresh Serial Devices', 'refreshSerial'],
    ['sep'],
    ['Tunnels…', 'tunnels'],
  ]],
  ['Window', [
    ['New Local Tab', 'newLocalTab'],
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

$('connect-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const { request, title, error } = buildRequest();
  if (error) {
    setStatus(error, true);
    return;
  }
  closeModal();
  createTab(request, title, 'center');
});

$('profile-select').addEventListener('change', () => { /* selection only; Load applies */ });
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

// modal
$('modal-close').addEventListener('click', closeModal);
modalOverlay.addEventListener('click', (e) => { if (e.target === modalOverlay) closeModal(); });
for (const id of ['btn-new-tab', 'btn-new-session-dock', 'btn-empty-new']) {
  $(id).addEventListener('click', (e) => openModal(e.currentTarget));
}

// split / find tools
splitBtn.addEventListener('click', () => {
  splitEnabled = !splitEnabled;
  splitBtn.setAttribute('aria-pressed', String(splitEnabled));
  if (!splitEnabled) {
    splitSecondaryId = null;
  } else {
    for (const tid of centerTabs.keys()) {
      if (tid !== activeId) { splitSecondaryId = tid; break; }
    }
    if (splitSecondaryId === null) setStatus('Split enabled — open a second tab.', false);
  }
  layoutPanes();
});

$('btn-search').addEventListener('click', () => toggleSearch());
$('btn-find2').addEventListener('click', () => toggleSearch());
$('search-close').addEventListener('click', () => toggleSearch(false));
$('search-next').addEventListener('click', () => doSearch('next'));
$('search-prev').addEventListener('click', () => doSearch('prev'));
searchInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') doSearch(e.shiftKey ? 'prev' : 'next');
  if (e.key === 'Escape') toggleSearch(false);
});

reconnectBtn.addEventListener('click', () => { if (activeId !== null) reconnectTab(activeId); });

// menubar tools
$('btn-tunnels').addEventListener('click', (e) => openTunnels(e.currentTarget));
$('btn-focus').addEventListener('click', () => menuActions.toggleFocus());

// dock filters + bookmark + bottom hide
explorerFilter.addEventListener('input', rebuildExplorer);
sessionFilter.addEventListener('input', renderSessionDock);
outlineFilter.addEventListener('input', rebuildOutline);
$('filer-filter').addEventListener('input', rebuildFiler);
$('filer-open').addEventListener('click', filerChoose);
$('filer-up').addEventListener('click', () => filerNavigate('up'));
$('filer-refresh').addEventListener('click', () => filerNavigate('refresh'));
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
  createTab({ type: 'local' }, 'Shell', 'bottom');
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
senderInput.addEventListener('input', () => {
  if (senderInput.value.length > MAX_SENDER_LEN) {
    senderInput.value = senderInput.value.slice(0, MAX_SENDER_LEN);
  }
});
function senderDoSend() {
  const target = senderTargetRecord();
  if (!target) { setStatus('No live target for Sender.', true); return; }
  const id = target.id; // bound now; result must not follow a future tab
  const label = target.nameSpan.textContent;
  let text = senderInput.value;
  if (senderEnter.checked) text += '\r';
  if (text.length === 0) { setStatus('Nothing to send.', true); return; }
  window.harbor.write(id, text)
    .then((ok) => {
      if (ok === true) {
        setStatus(`Sent ${text.length} char(s) to ${label}.`);
      } else {
        setStatus(`Send failed: ${label} is no longer live.`, true);
      }
    })
    .catch((err) => setStatus(`Send failed: ${err.message || err}`, true));
}
senderSend.addEventListener('click', senderDoSend);
senderInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !senderSend.disabled) senderDoSend();
});

$('tunnels-close').addEventListener('click', closeTunnels);
tunnelsOverlay.addEventListener('click', (e) => { if (e.target === tunnelsOverlay) closeTunnels(); });
$('tunnel-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const host = $('tun-host').value.trim();
  const localPort = $('tun-lport').value.trim();
  const remoteHost = $('tun-rhost').value.trim();
  const remotePort = $('tun-rport').value.trim();
  if (!host) { setStatus('Tunnel requires an SSH server host.', true); return; }
  if (!localPort || !remotePort) { setStatus('Tunnel requires local and target ports.', true); return; }
  if (!remoteHost) { setStatus('Tunnel requires a server-side target host.', true); return; }
  const request = { type: 'tunnel', host, localPort, remoteHost, remotePort };
  const user = $('tun-user').value.trim();
  if (user) request.user = user;
  const port = $('tun-port').value.trim();
  if (port) request.port = port;
  closeTunnels();
  createTab(request, `fwd ${localPort}→${remoteHost}:${remotePort}`, 'center');
});

// global keys
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (!tunnelsOverlay.hidden) { closeTunnels(); return; }
    if (!modalOverlay.hidden) { closeModal(); return; }
    if (openMenuEl) { closeMenus(); return; }
    if (!searchBar.hidden) { toggleSearch(false); return; }
  }
  if ((e.metaKey || e.ctrlKey) && (e.key === 'f' || e.key === 'F')) {
    if (!modalOverlay.hidden || !tunnelsOverlay.hidden) return; // don't steal focus from a dialog
    e.preventDefault();
    toggleSearch(true);
  }
});

// ---------- init ----------

buildMenus();
applyProtocolVisibility();
refreshProfileSelect();
refreshDevices();
// One dedicated bottom shell; center starts empty (no remote opens by default).
createTab({ type: 'local' }, 'Shell', 'bottom');
layoutPanes();
refreshDocks();
