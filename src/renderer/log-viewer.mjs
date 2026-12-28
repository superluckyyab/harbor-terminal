import { compileLogNotes, matchNote } from '../core/logs/notes.cjs';
import { overlayKey } from '../core/logs/overlay-key.cjs';

const LAYER_NAMES = {
  kernel: 'Kernel',
  system: 'System services',
  user: 'User',
  other: 'Other',
};
const APP_COLORS = [33, 39, 45, 51, 75, 81, 87, 111, 117, 123, 141, 147, 153, 159, 177, 183];
const LEVELS = [
  ['Emergency', 'EMERG', 196],
  ['Alert', 'ALERT', 196],
  ['Critical', 'CRIT', 196],
  ['Error', 'ERROR', 196],
  ['Warning', 'WARN', 220],
  ['Notice', 'NOTE', 75],
  ['Info', 'INFO', 75],
  ['Debug', 'DEBUG', 245],
];
const LOG_NOTE_WIDTH_KEY = 'harbor.logs.note-width.v1';

function appColor(app) {
  let hash = 2166136261;
  for (const char of app) hash = Math.imul(hash ^ char.codePointAt(0), 16777619);
  return APP_COLORS[(hash >>> 0) % APP_COLORS.length];
}

function renderEntry(entry) {
  const level = Number.isInteger(entry.level) && LEVELS[entry.level] ? entry.level : -1;
  const app = `\x1b[38;5;${appColor(entry.app)}m${entry.app}${entry.pid ? `[${entry.pid}]` : ''}\x1b[0m`;
  const badge = level >= 0 && level <= 4
    ? `\x1b[38;5;${LEVELS[level][2]}m[${LEVELS[level][1]}]\x1b[0m `
    : '';
  return `${app} ${badge}${entry.message}\r\n`;
}

function escLiteral(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function noteColorToCss(color, palette = {}) {
  if (typeof color !== 'string') return '';
  if (/^#[\da-f]{6}$/i.test(color)) return color;
  const token = color.toLowerCase();
  const key = token.startsWith('bright')
    ? `bright${token.slice(6, 7).toUpperCase()}${token.slice(7)}`
    : token;
  const resolved = palette[key];
  return typeof resolved === 'string' && /^#[\da-f]{6}$/i.test(resolved) ? resolved : '';
}

function createDialog(title, sessionId) {
  const dialog = document.createElement('dialog');
  dialog.className = 'log-dialog';
  dialog.dataset.logSession = sessionId;
  const form = document.createElement('form');
  form.method = 'dialog';
  const heading = document.createElement('h3');
  heading.textContent = title;
  form.appendChild(heading);
  dialog.appendChild(form);
  document.body.appendChild(dialog);
  return { dialog, form };
}

function addField(parent, labelText, control) {
  const label = document.createElement('label');
  label.className = 'log-field';
  const text = document.createElement('span');
  text.textContent = labelText;
  label.append(text, control);
  parent.appendChild(label);
  return control;
}

function storedNoteWidth() {
  try {
    const stored = localStorage.getItem(LOG_NOTE_WIDTH_KEY);
    if (stored === null) return 36;
    const value = Number(stored);
    if (Number.isFinite(value)) return Math.max(12, Math.min(512, value));
  } catch { /* private mode */ }
  return 36;
}

function logPresentation(state, exited) {
  if (exited || state.source === 'none') {
    return ['disconnected', 'Log source unavailable', state.status || 'Reconnect to try again.'];
  }
  if (state.source === 'reconnecting') {
    return ['retrying', 'Reconnecting to log source', state.status || 'Waiting for the SSH connection.'];
  }
  if (state.source === 'connecting') {
    return ['connecting', 'Connecting to log source', state.status || 'Waiting for the remote SSH command to identify a log source.'];
  }
  if (state.paused) return ['paused', 'Display paused', 'Click Resume to show incoming logs.'];
  if (!state.buffered) {
    if (state.source === 'command') {
      const finished = state.status && /^(?:completed|exited|closed)/.test(state.status);
      return ['waiting', finished ? 'Command finished' : 'Waiting for command output',
        state.status || 'No entries received yet.'];
    }
    if (state.source === 'offline') {
      const loading = state.status?.startsWith('Loading ');
      return ['waiting', loading ? 'Loading log file' : 'No log entries',
        state.status || 'No entries received yet.'];
    }
    const source = state.source === 'journal' ? 'journalctl' : 'syslog / logread';
    return ['waiting', `Waiting for ${source}`, state.status || 'No entries received yet. Check that this account can read the logs.'];
  }
  if (!state.shown) return ['filtered', 'No logs match these filters', 'Choose Apps > All, select All levels and clear Filter text.'];
  return ['running', '', ''];
}

export function createLogViewer({
  record, pane, term, getPalette = () => ({}), onPhaseChange = () => {},
  onOpenSudo = () => {}, onOpenCommand = () => {}, onImportOffline = () => {}, onCopyText = () => {},
}) {
  const root = document.createElement('div');
  root.className = 'log-toolbar';
  root.setAttribute('aria-label', 'Log Viewer controls');

  const appsButton = document.createElement('button');
  appsButton.type = 'button';
  appsButton.className = 'log-control log-apps-toggle';
  appsButton.textContent = 'Apps';
  const appsPopup = document.createElement('div');
  appsPopup.className = 'log-popup log-apps-popup';
  appsPopup.hidden = true;

  const level = document.createElement('select');
  level.className = 'log-control';
  level.setAttribute('aria-label', 'Maximum log severity');
  const allLevels = document.createElement('option');
  allLevels.value = '';
  allLevels.textContent = 'All levels';
  level.appendChild(allLevels);
  for (let i = 0; i < LEVELS.length; i += 1) {
    const option = document.createElement('option');
    option.value = String(i);
    option.textContent = `≤ ${LEVELS[i][0]}`;
    level.appendChild(option);
  }

  const text = document.createElement('input');
  text.type = 'search';
  text.maxLength = 200;
  text.className = 'log-control log-text-filter';
  text.placeholder = 'Filter text';
  text.setAttribute('aria-label', 'Filter log text');

  const noteText = document.createElement('input');
  noteText.type = 'search';
  noteText.maxLength = 200;
  noteText.className = 'log-control log-text-filter log-note-filter';
  noteText.placeholder = 'Filter notes';
  noteText.setAttribute('aria-label', 'Filter notes and remarks');

  const noteFind = document.createElement('input');
  noteFind.type = 'search';
  noteFind.maxLength = 200;
  noteFind.className = 'log-control log-text-filter log-note-find';
  noteFind.placeholder = 'Find notes';
  noteFind.setAttribute('aria-label', 'Find text in visible notes');

  const markedToggle = document.createElement('button');
  markedToggle.type = 'button';
  markedToggle.className = 'log-control log-marked-toggle';
  markedToggle.textContent = 'Marked';
  markedToggle.setAttribute('aria-pressed', 'false');
  markedToggle.title = 'Show only marked lines';

  const pauseButton = document.createElement('button');
  pauseButton.type = 'button';
  pauseButton.className = 'log-control';
  pauseButton.textContent = 'Pause';
  pauseButton.hidden = record.request.offline === true;

  const notesButton = document.createElement('button');
  notesButton.type = 'button';
  notesButton.className = 'log-control log-notes-toggle';
  notesButton.textContent = 'Notes';
  const notesPopup = document.createElement('div');
  notesPopup.className = 'log-popup log-notes-popup';
  notesPopup.hidden = true;

  const count = document.createElement('span');
  count.className = 'log-count';
  count.textContent = '0 / 0';

  const sourceStatus = document.createElement('span');
  sourceStatus.className = 'log-source-status';

  root.append(appsButton, appsPopup, level, text, noteText, noteFind, markedToggle, pauseButton, notesButton,
    notesPopup, count, sourceStatus);
  if (record.request.offline) {
    const importButton = document.createElement('button');
    importButton.type = 'button';
    importButton.className = 'log-control log-import';
    importButton.textContent = 'Import…';
    importButton.addEventListener('click', (event) => {
      if (event.isTrusted && currentRecord()) void onImportOffline();
    });
    root.insertBefore(importButton, count);
  } else if (!record.request.sudoSource) {
    const sudoButton = document.createElement('button');
    sudoButton.type = 'button';
    sudoButton.className = 'log-control log-sudo';
    sudoButton.textContent = 'Use sudo...';
    sudoButton.setAttribute('aria-label', 'Use sudo to open a separate log viewer');
    sudoButton.title = 'Open a separate log viewer using sudo on this SSH host';
    sudoButton.addEventListener('click', (event) => {
      if (event.isTrusted && currentRecord()) void onOpenSudo();
    });
    root.insertBefore(sudoButton, count);
    const commandButton = document.createElement('button');
    commandButton.type = 'button';
    commandButton.className = 'log-control log-command';
    commandButton.textContent = 'Command…';
    commandButton.title = 'Open a separate log viewer running a custom command on this SSH host';
    commandButton.addEventListener('click', (event) => {
      if (event.isTrusted && currentRecord()) void onOpenCommand();
    });
    root.insertBefore(commandButton, count);
  }
  pane.insertBefore(root, pane.firstChild);

  const empty = document.createElement('div');
  empty.className = 'log-empty';
  empty.setAttribute('role', 'status');
  const emptyTitle = document.createElement('strong');
  const emptyDetail = document.createElement('span');
  empty.append(emptyTitle, emptyDetail);
  record.termHost.appendChild(empty);
  let phase = 'connecting';
  let state = { apps: [], filter: {}, paused: false, shown: 0, total: 0, source: 'connecting', status: null };
  let filterState = {};
  let noteState = { sets: [], activeSet: null, selectedSet: null, builtinEnabled: true, rules: [] };
  let matcher = compileLogNotes({ userRules: [], builtinEnabled: true });
  let rulesRevision = 0;
  let filterTimer = null;
  let writing = false;
  let generation = 0;
  let writeQueue = [];
  let pendingAcks = new Set();
  let rendered = [];
  let revision = 0;
  let rowMap = { key: '', rows: new Map() };
  let noteCache = new Map();
  let overlays = {};
  let overlayRevision = 0;
  const overlayKeys = new WeakMap();
  let disposed = false;
  let opened = false;
  let appsSearch = '';
  let noteFindPattern = null;
  let renderedNotesSignature = null;
  let resetScrollPending = false;
  let renderedAppsSignature = '';
  let renderedFilterSignature = '';
  let noteWidth = storedNoteWidth();
  record.logNoteWidth = noteWidth;

  function currentRecord() {
    return !disposed && !record.disposed;
  }

  function setNoteMatcher(next) {
    noteState = next;
    matcher = compileLogNotes({
      userRules: next.rules || [],
      userSet: next.activeSet || undefined,
      builtinEnabled: next.builtinEnabled !== false,
    });
    rulesRevision += 1;
    noteCache.clear();
    record.terminalGutter?.refresh();
  }

  function keyForEntry(entry) {
    let key = overlayKeys.get(entry);
    if (!key) {
      key = overlayKey(entry.app, entry.message);
      overlayKeys.set(entry, key);
    }
    return key;
  }

  function noteFor(entry) {
    const old = noteCache.get(entry.seq);
    if (old && old.revision === rulesRevision && old.overlayRevision === overlayRevision) return old.note;
    const matched = matchNote(entry, matcher);
    const overlay = overlays[keyForEntry(entry)];
    const ruleText = matched?.text || '';
    const remarkText = overlay?.remark || '';
    const full = [ruleText, remarkText].filter(Boolean).join('\n');
    const note = (matched || overlay) ? {
      text: ruleText && remarkText ? `${ruleText.split('\n')[0]} | ${remarkText.split('\n')[0]}`
        : ruleText ? ruleText.split('\n')[0] : remarkText ? remarkText.split('\n')[0] : '',
      full,
      ruleText,
      remarkText,
      color: matched ? noteColorToCss(matched.color, getPalette()) : '',
      source: [
        matched ? matched.sourceName || (matched.builtin ? 'Built-in' : noteState.activeSet || 'User set') : '',
        overlay?.remark ? 'Remark' : '',
      ].filter(Boolean).join(' + ') || 'Marked',
      ruleId: matched?.ruleId || '',
      user: matched?.source === 'user',
      marked: overlay?.marked === true,
      hasRemark: Boolean(overlay?.remark),
    } : null;
    noteCache.set(entry.seq, { revision: rulesRevision, overlayRevision, note });
    if (noteCache.size > 12000) noteCache.delete(noteCache.keys().next().value);
    return note;
  }

  function refreshNoteFind() {
    const query = noteFind.value;
    noteFindPattern = query ? new RegExp(escLiteral(query), 'giu') : null;
    record.terminalGutter?.refresh();
  }

  async function editOverlay(operation) {
    try {
      const result = await window.harbor.logOverlayEdit(record.id, operation);
      if (!result?.ok) throw new Error(result?.error || 'edit rejected');
      overlays = result.overlays || {};
      overlayRevision += 1;
      noteCache.clear();
      record.terminalGutter?.refresh();
      return result;
    } catch (error) {
      if (!record.disposed) record.setLogStatus?.(`Overlay was not changed: ${error.message}`, true);
      return { ok: false, error: error.message };
    }
  }

  async function loadOverlays() {
    if (!currentRecord()) return;
    try {
      const result = await window.harbor.logOverlayState(record.id);
      if (result?.ok && currentRecord()) {
        overlays = result.overlays || {};
        overlayRevision += 1;
        noteCache.clear();
        record.terminalGutter?.refresh();
      }
    } catch (error) {
      if (!record.disposed) record.setLogStatus?.(`Overlays could not be loaded: ${error.message}`, true);
    }
  }

  function rowAtPoint(clientY) {
    const screen = record.termHost?.querySelector('.xterm-screen');
    const rect = screen?.getBoundingClientRect();
    if (!rect?.height || clientY < rect.top || clientY >= rect.bottom || !term.rows) return null;
    const buffer = term.buffer.normal;
    return buffer.viewportY + Math.floor((clientY - rect.top) / (rect.height / term.rows));
  }

  function remarkDialog(entry, key, existing = '', ruleNote = '') {
    const { dialog, form } = createDialog(existing ? 'Edit remark' : 'Add remark', record.id);
    const preview = document.createElement('p');
    preview.className = 'log-remark-preview';
    preview.textContent = `${entry.app}: ${entry.message.slice(0, 160)}`;
    form.appendChild(preview);
    if (ruleNote) {
      const rule = document.createElement('p');
      rule.className = 'log-remark-rule';
      rule.textContent = `Note: ${ruleNote}`;
      form.appendChild(rule);
    }
    const input = document.createElement('textarea');
    input.maxLength = 1000;
    input.rows = 4;
    input.value = existing;
    input.placeholder = 'Your own remark, shown on top of the note. Line breaks are kept.';
    input.setAttribute('aria-label', 'Remark text');
    addField(form, 'Remark', input);
    const error = document.createElement('small');
    error.className = 'log-dialog-error';
    error.hidden = true;
    form.appendChild(error);
    const buttons = document.createElement('div');
    buttons.className = 'log-dialog-actions';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.textContent = 'Cancel';
    const save = document.createElement('button');
    save.type = 'button';
    save.textContent = existing ? 'Save remark' : 'Add remark';
    buttons.append(cancel, save);
    form.appendChild(buttons);
    const close = () => { dialog.close(); dialog.remove(); };
    cancel.addEventListener('click', close);
    save.addEventListener('click', async () => {
      save.disabled = true;
      const result = await editOverlay({
        op: 'remark', key, app: entry.app, message: entry.message,
        remark: input.value.trim() ? input.value : null,
      });
      if (result?.ok) close();
      else {
        save.disabled = false;
        error.textContent = result?.error || 'The remark was rejected.';
        error.hidden = false;
      }
    });
    dialog.addEventListener('cancel', (event) => { event.preventDefault(); close(); });
    dialog.showModal();
    input.focus();
  }

  // Menu items for the row under a right-click, merged into the terminal
  // context menu by app.js. Returns [] when the click missed all log rows.
  function contextItems(clientY, target = null) {
    const noteRow = target?.closest?.('.terminal-gutter-note[data-row]');
    const selectedRow = noteRow ? Number(noteRow.dataset.row) : NaN;
    const row = Number.isInteger(selectedRow) ? selectedRow : rowAtPoint(clientY);
    const entry = row === null ? null : entryAtRow(row);
    if (!entry || !currentRecord() || record.exited) return [];
    const key = keyForEntry(entry);
    const note = noteFor(entry);
    const overlay = overlays[key] || {};
    const targetObj = { key, app: entry.app, message: entry.message };
    const items = [];
    if (note?.full) items.push({ label: 'Copy note', action: () => void onCopyText(note.full) });
    items.push({
      label: overlay.remark ? 'Edit remark…' : 'Add remark…',
      action: () => remarkDialog(entry, key, overlay.remark || '', note?.ruleText || ''),
    });
    if (overlay.remark) {
      items.push({
        label: 'Remove remark',
        action: () => void editOverlay({ op: 'remark', ...targetObj, remark: null }),
      });
    }
    items.push({
      label: overlay.marked ? 'Unmark line' : 'Mark line',
      action: () => void editOverlay({ op: 'mark', ...targetObj, marked: !overlay.marked }),
    });
    return items;
  }

  // Every rendered entry ends with a newline, so counting unwrapped rows back
  // from the cursor maps rows exactly; markers drift when a full scrollback
  // reflows.
  function entryAtRow(row) {
    const buffer = term.buffer.normal;
    const end = buffer.baseY + buffer.cursorY;
    if (row >= end || row < 0) return null;
    const top = Math.min(row, buffer.viewportY);
    const key = `${revision}:${end}:${term.cols}:${buffer.length}:${top}`;
    if (rowMap.key !== key) {
      const rows = new Map();
      for (let at = end - 1, index = rendered.length - 1; at >= top && index >= 0; at -= 1) {
        const line = buffer.getLine(at);
        if (!line) break;
        if (line.isWrapped) continue;
        if (at < top + term.rows) rows.set(at, rendered[index]);
        index -= 1;
      }
      rowMap = { key, rows };
    }
    return rowMap.rows.get(row) || null;
  }

  const lineProvider = {
    lookup(row) {
      const entry = entryAtRow(row);
      if (!entry) return null;
      const note = record.notesColumnEnabled ? noteFor(entry) : null;
      return {
        entry,
        time: entry.time,
        seq: entry.seq,
        note: note?.text || '',
        noteFull: note?.full || '',
        noteColor: note?.color || '',
        noteSource: note?.source || '',
        noteRuleId: note?.ruleId || '',
        noteUser: note?.user === true,
        marked: note?.marked === true,
        noteFind: note?.full && noteFindPattern
          && !note.full.matchAll(noteFindPattern).next().done ? noteFindPattern : null,
      };
    },
    entryAtRow,
    resizeNoteWidth(delta, persist = true) {
      noteWidth = Math.max(12, Math.min(512, noteWidth + delta));
      record.logNoteWidth = noteWidth;
      record.terminalGutter?.refresh();
      if (persist) {
        try { localStorage.setItem(LOG_NOTE_WIDTH_KEY, String(noteWidth)); } catch { /* private mode */ }
        try { record.fit?.fit(); } catch { /* pane is gone */ }
      }
    },
    columns() {
      return {
        time: record.logTimeEnabled !== false,
        notes: record.notesColumnEnabled === true,
        noteWidth,
      };
    },
  };

  function acknowledgePending() {
    const ids = [...pendingAcks];
    pendingAcks.clear();
    for (const id of ids) window.harbor.logAck(record.id, id).catch(() => {});
  }

  function clearRendered() {
    rendered = [];
    revision += 1;
  }

  function processQueue() {
    if (writing || disposed || writeQueue.length === 0) return;
    writing = true;
    const item = writeQueue.shift();
    if (item.reset) {
      clearRendered();
      noteCache.clear();
      try { term.reset(); } catch { term.clear(); }
      record.terminalGutter?.reset();
      resetScrollPending = true;
      writing = false;
      if (writeQueue.length) processQueue();
      else {
        term.scrollToBottom();
        resetScrollPending = false;
        updateCount();
        acknowledgePending();
      }
      return;
    }
    const entries = [item.entry];
    while (entries.length < 64 && writeQueue[0] && !writeQueue[0].reset) {
      entries.push(writeQueue.shift().entry);
    }
    const itemGeneration = generation;
    const chunkText = entries.map(renderEntry).join('');
    empty.hidden = true;
    term.write(chunkText, () => {
      if (disposed) return;
      if (itemGeneration === generation) {
        rendered.push(...entries);
        const limit = (Number(term.options.scrollback) || 0) + term.rows;
        if (rendered.length > limit + 1000) rendered.splice(0, rendered.length - limit);
        revision += 1;
      }
      writing = false;
      record.terminalGutter?.refreshLive();
      if (writeQueue.length) processQueue();
      else {
        if (resetScrollPending) {
          try { term.scrollToBottom(); } catch { /* gone */ }
          resetScrollPending = false;
        }
        acknowledgePending();
      }
    });
  }

  function receiveBatch(batch) {
    if (!batch || !Array.isArray(batch.entries) || !Number.isSafeInteger(batch.id)) return;
    pendingAcks.add(batch.id);
    if (batch.reset) {
      generation += 1;
      writeQueue = [{ reset: true }];
      noteCache.clear();
      resetScrollPending = false;
    }
    for (const entry of batch.entries) writeQueue.push({ entry });
    if (writeQueue.length === 0 && !writing) acknowledgePending();
    else processQueue();
  }

  function updateCount() {
    count.textContent = `${Number(state.shown || 0).toLocaleString()} / ${Number(state.buffered || 0).toLocaleString()}`;
    count.title = `${Number(state.total || 0).toLocaleString()} entries collected`;
    const source = record.exited ? 'disconnected'
      : state.source === 'command' ? 'command'
        : state.source === 'offline' ? 'offline'
          : record.request.sudoSource ? `sudo: ${state.source}` : state.source;
    sourceStatus.textContent = state.source === 'offline' && !record.exited
      ? state.status || source : state.status ? `${source} · ${state.status}` : source;
    sourceStatus.title = sourceStatus.textContent;
    const [next, title, detail] = logPresentation(state, record.exited);
    if (next !== phase) {
      phase = next;
      if (currentRecord()) onPhaseChange();
    }
    empty.hidden = !title || rendered.length > 0 || writing || writeQueue.length > 0;
    if (emptyTitle.textContent !== title) emptyTitle.textContent = title;
    if (emptyDetail.textContent !== detail) emptyDetail.textContent = detail;
  }

  function activeApps() {
    const included = Array.isArray(filterState.apps) ? new Set(filterState.apps) : null;
    const excluded = new Set(filterState.excludeApps || []);
    const layers = Array.isArray(filterState.layers) ? new Set(filterState.layers) : null;
    return new Set((state.apps || []).filter((item) =>
      (!layers || layers.has(item.layer))
      && (included ? included.has(item.app) : !excluded.has(item.app))).map((item) => item.app));
  }

  function isAppsLocked() {
    return Array.isArray(filterState.apps);
  }

  function updateAppsButton() {
    if (isAppsLocked()) {
      appsButton.classList.add('locked');
      appsButton.setAttribute('aria-pressed', 'true');
      if (filterState.apps.length === 1) {
        appsButton.textContent = `Apps: ${filterState.apps[0]}`;
        appsButton.title = `Locked to ${filterState.apps[0]} — newly discovered apps stay hidden`;
      } else {
        appsButton.textContent = `Apps (${filterState.apps.length})`;
        appsButton.title = `Locked to ${filterState.apps.length} app(s) — newly discovered apps stay hidden`;
      }
    } else {
      appsButton.classList.remove('locked');
      appsButton.setAttribute('aria-pressed', 'false');
      appsButton.textContent = 'Apps';
      appsButton.title = 'Filter applications';
    }
  }

  function appSetSignature() {
    return JSON.stringify((state.apps || []).map((item) => [item.app, item.layer]));
  }

  function updateAppCounts() {
    const counts = new Map((state.apps || []).map((row) => [row.app, row]));
    for (const label of appsPopup.querySelectorAll('.log-app-option')) {
      const row = counts.get(label.dataset.app);
      const stat = label.querySelector('small');
      if (row && stat) stat.textContent = `${row.count}${row.errors ? ` · ${row.errors} errors` : ''}`;
    }
  }

  function renderAppsPopup({ preserve = false } = {}) {
    const scrollTop = appsPopup.scrollTop;
    const active = preserve && appsPopup.contains(document.activeElement)
      ? {
        key: document.activeElement.dataset.focusKey || '',
        start: document.activeElement.selectionStart,
        end: document.activeElement.selectionEnd,
      }
      : null;
    appsPopup.replaceChildren();
    const search = document.createElement('input');
    search.type = 'search';
    search.placeholder = 'Search applications';
    search.value = appsSearch;
    search.maxLength = 64;
    search.setAttribute('aria-label', 'Search applications');
    search.dataset.focusKey = 'search';
    search.addEventListener('input', () => {
      appsSearch = search.value;
      renderAppsPopup({ preserve: true });
      const next = appsPopup.querySelector('[data-focus-key="search"]');
      next?.focus();
      next?.setSelectionRange(next.value.length, next.value.length);
    });
    const actions = document.createElement('div');
    actions.className = 'log-popup-actions';
    const all = document.createElement('button');
    all.type = 'button';
    all.textContent = 'All';
    all.addEventListener('click', () => void applyFilter({
      apps: undefined, excludeApps: undefined, layers: undefined,
    }));
    const none = document.createElement('button');
    none.type = 'button';
    none.textContent = 'None';
    none.addEventListener('click', () => void applyFilter({
      apps: [], excludeApps: undefined, layers: undefined,
    }));
    const selected = activeApps();
    const lock = document.createElement('button');
    lock.type = 'button';
    lock.className = 'log-app-lock';
    lock.textContent = isAppsLocked() ? 'Locked' : 'Lock';
    lock.setAttribute('aria-pressed', String(isAppsLocked()));
    lock.dataset.focusKey = 'lock';
    lock.addEventListener('click', () => void applyFilter({
      apps: isAppsLocked() ? undefined : [...selected], excludeApps: undefined, layers: undefined,
    }));
    actions.append(all, none, lock);
    appsPopup.append(search, actions);
    if (appsSearch.trim() && !(state.apps || []).some((row) =>
      row.app.toLocaleLowerCase() === appsSearch.trim().toLocaleLowerCase())) {
      const custom = document.createElement('button');
      custom.type = 'button';
      custom.className = 'log-app-lock-custom';
      custom.textContent = `Lock "${search.value.trim()}"`;
      custom.addEventListener('click', () => void applyFilter({
        apps: [search.value.trim()], excludeApps: undefined, layers: undefined,
      }));
      appsPopup.appendChild(custom);
    }
    const allLayers = Object.keys(LAYER_NAMES);
    const grouped = new Map(Object.keys(LAYER_NAMES).map((key) => [key, []]));
    for (const app of state.apps || []) {
      if (!app.app.toLocaleLowerCase().includes(appsSearch.toLocaleLowerCase())) continue;
      (grouped.get(app.layer) || grouped.get('other')).push(app);
    }
    for (const [layer, rows] of grouped) {
      if (!rows.length) continue;
      const heading = document.createElement('div');
      heading.className = 'log-app-layer';
      const layerInput = document.createElement('input');
      layerInput.type = 'checkbox';
      layerInput.checked = isAppsLocked() && !Array.isArray(filterState.layers)
        ? rows.some((row) => selected.has(row.app))
        : !Array.isArray(filterState.layers) || filterState.layers.includes(layer);
      layerInput.setAttribute('aria-label', `Show ${LAYER_NAMES[layer]} layer`);
      layerInput.dataset.focusKey = `layer:${layer}`;
      layerInput.addEventListener('change', () => {
        if (isAppsLocked() && !Array.isArray(filterState.layers)) {
          const next = new Set(filterState.apps);
          for (const row of rows) {
            if (layerInput.checked) next.add(row.app);
            else next.delete(row.app);
          }
          void applyFilter({ apps: [...next], excludeApps: undefined, layers: undefined });
          return;
        }
        const next = new Set(Array.isArray(filterState.layers) ? filterState.layers : allLayers);
        if (layerInput.checked) next.add(layer);
        else next.delete(layer);
        const layers = [...next];
        void applyFilter({ layers: layers.length === allLayers.length ? undefined : layers });
      });
      const title = document.createElement('span');
      title.textContent = LAYER_NAMES[layer] || LAYER_NAMES.other;
      heading.append(layerInput, title);
      appsPopup.appendChild(heading);
      for (const row of rows) {
        const label = document.createElement('label');
        label.className = 'log-app-option';
        label.dataset.app = row.app;
        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.checked = selected.has(row.app);
        checkbox.dataset.focusKey = `app:${row.app}`;
        checkbox.addEventListener('change', () => {
          const changes = {};
          if (Array.isArray(filterState.apps)) {
            const next = new Set(filterState.apps);
            if (checkbox.checked) next.add(row.app);
            else next.delete(row.app);
            changes.apps = [...next];
            changes.excludeApps = undefined;
            changes.layers = undefined;
          } else {
            const remaining = [...selected].filter((name) => name !== row.app);
            if (!checkbox.checked && remaining.length <= 1) {
              changes.apps = remaining;
              changes.excludeApps = undefined;
              changes.layers = undefined;
            } else {
              const next = new Set(filterState.excludeApps || []);
              if (checkbox.checked) next.delete(row.app);
              else next.add(row.app);
              changes.excludeApps = next.size ? [...next] : undefined;
            }
          }
          if (!isAppsLocked() && checkbox.checked && Array.isArray(filterState.layers)
              && !filterState.layers.includes(row.layer)) {
            changes.layers = [...new Set([...filterState.layers, row.layer])];
          }
          void applyFilter(changes);
        });
        const name = document.createElement('span');
        name.textContent = row.app;
        const stat = document.createElement('small');
        stat.textContent = `${row.count}${row.errors ? ` · ${row.errors} errors` : ''}`;
        const only = document.createElement('button');
        only.type = 'button';
        only.className = 'log-app-only';
        const lockedHere = isAppsLocked() && filterState.apps.length === 1 && filterState.apps[0] === row.app;
        only.textContent = lockedHere ? 'Locked' : 'Lock';
        only.classList.toggle('active', lockedHere);
        only.dataset.focusKey = `only:${row.app}`;
        only.addEventListener('click', () => void applyFilter({
          apps: [row.app], excludeApps: undefined, layers: undefined,
        }));
        label.append(checkbox, name, stat, only);
        appsPopup.appendChild(label);
      }
    }
    renderedAppsSignature = appSetSignature();
    renderedFilterSignature = JSON.stringify(filterState);
    if (preserve) {
      appsPopup.scrollTop = scrollTop;
      if (active) {
        const next = [...appsPopup.querySelectorAll('[data-focus-key]')]
          .find((node) => node.dataset.focusKey === active.key);
        next?.focus();
        if (next instanceof HTMLInputElement && active.start !== null && active.start !== undefined) {
          next.setSelectionRange(active.start, active.end);
        }
      }
    }
  }

  async function applyFilter(changes) {
    const next = { ...filterState };
    for (const [key, value] of Object.entries(changes)) {
      if (value === undefined) delete next[key];
      else next[key] = value;
    }
    filterState = Object.fromEntries(Object.entries(next).map(([key, value]) => [
      key, Array.isArray(value) ? [...value] : value,
    ]));
    updateAppsButton();
    try {
      const result = await window.harbor.logFilter(record.id, filterState);
      if (result?.ok === false) throw new Error(result.error || 'filter rejected');
    } catch (error) {
      filterState = { ...(state.filter || {}) };
      updateAppsButton();
      if (!record.disposed) record.setLogStatus?.(`Filter was not changed: ${error.message}`, true);
    }
  }

  async function loadNotes() {
    if (!currentRecord()) return;
    try {
      const next = await window.harbor.logNotesState(record.id);
      if (next?.ok && currentRecord()) {
        setNoteMatcher(next);
        renderNotesPopup();
      }
    } catch (error) {
      if (!record.disposed) record.setLogStatus?.(`Notes could not be loaded: ${error.message}`, true);
    }
  }

  function notesWarningText() {
    return (noteState.warnings || []).map((item) =>
      typeof item === 'string' ? item : item?.name && item?.message ? `${item.name}: ${item.message}` : '')
      .filter(Boolean).join(' · ');
  }

  function notesPopupSignature() {
    return JSON.stringify({
      builtin: noteState.builtinEnabled !== false,
      activeSet: noteState.activeSet || null,
      sets: (noteState.sets || []).map(({ name, broken }) => [name, broken === true]),
      warnings: notesWarningText(),
    });
  }

  async function editNotes(operation) {
    try {
      const result = await window.harbor.logNotesEdit(record.id, operation);
      if (!result?.ok) throw new Error(result?.error || 'edit rejected');
      await loadNotes();
      return result;
    } catch (error) {
      if (!record.disposed) record.setLogStatus?.(`Notes were not changed: ${error.message}`, true);
      return { ok: false, error: error.message };
    }
  }

  function renderNotesPopup() {
    const signature = notesPopupSignature();
    if (notesPopup.childElementCount && signature === renderedNotesSignature) return;
    renderedNotesSignature = signature;
    notesPopup.replaceChildren();
    const builtins = document.createElement('label');
    builtins.className = 'log-notes-option';
    const builtinsInput = document.createElement('input');
    builtinsInput.type = 'checkbox';
    builtinsInput.checked = noteState.builtinEnabled !== false;
    builtinsInput.addEventListener('change', () => {
      void editNotes({ op: 'builtin', enabled: builtinsInput.checked });
    });
    builtins.append(builtinsInput, document.createTextNode('Built-in protocol notes'));
    notesPopup.appendChild(builtins);

    const selector = document.createElement('select');
    selector.setAttribute('aria-label', 'Active note set');
    const noSet = document.createElement('option');
    noSet.value = '';
    noSet.textContent = 'No user set';
    selector.appendChild(noSet);
    for (const row of noteState.sets || []) {
      const option = document.createElement('option');
      option.value = row.name;
      option.textContent = `${row.name}${row.broken ? ' (unreadable)' : ''}`;
      option.disabled = row.broken === true;
      selector.appendChild(option);
    }
    selector.value = noteState.activeSet || '';
    selector.addEventListener('change', () => {
      void editNotes({ op: 'set-use', name: selector.value || null });
    });
    notesPopup.appendChild(selector);

    const actions = document.createElement('div');
    actions.className = 'log-popup-actions';
    const create = document.createElement('button');
    create.type = 'button';
    create.textContent = 'New';
    create.title = 'Create a note set';
    create.setAttribute('aria-label', 'Create a note set');
    create.addEventListener('click', () => void setDialog());
    const rename = document.createElement('button');
    rename.type = 'button';
    rename.textContent = 'Rename';
    rename.title = 'Rename the active note set';
    rename.setAttribute('aria-label', 'Rename the active note set');
    const activeSet = noteState.activeSet;
    const activeValid = Boolean(activeSet && (noteState.sets || []).some((row) =>
      row.name === activeSet && row.broken !== true));
    rename.disabled = !activeValid;
    rename.addEventListener('click', () => {
      const originalName = noteState.activeSet;
      if (originalName) void setDialog(originalName);
    });
    const open = document.createElement('button');
    open.type = 'button';
    open.textContent = 'Open';
    open.title = 'Open the active note set file';
    open.setAttribute('aria-label', 'Open the active note set file');
    open.addEventListener('click', async () => {
      try {
        const result = await window.harbor.logNotesOpen(record.id);
        if (!result?.ok) throw new Error(result?.error || 'open failed');
      } catch (error) {
        record.setLogStatus?.(`Notes file could not be opened: ${error.message}`, true);
      }
    });
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.textContent = 'Delete';
    remove.title = 'Delete the active note set';
    remove.setAttribute('aria-label', 'Delete the active note set');
    remove.disabled = !activeValid;
    remove.addEventListener('click', () => {
      const originalName = noteState.activeSet;
      if (originalName) void removeSetDialog(originalName);
    });
    actions.append(create, rename, open, remove);
    notesPopup.appendChild(actions);
    const warning = document.createElement('small');
    warning.className = 'log-notes-warning';
    warning.textContent = notesWarningText();
    if (warning.textContent) notesPopup.appendChild(warning);
  }

  function setDialog(existingName = null) {
    const renaming = existingName !== null;
    const { dialog, form } = createDialog(renaming ? 'Rename note set' : 'Create note set', record.id);
    form.noValidate = true;
    const name = document.createElement('input');
    name.maxLength = 48;
    name.required = true;
    name.autocomplete = 'off';
    name.value = renaming ? existingName : '';
    addField(form, 'Name', name);
    const error = document.createElement('small');
    error.className = 'log-dialog-error';
    error.hidden = true;
    form.appendChild(error);
    const buttons = document.createElement('div');
    buttons.className = 'log-dialog-actions';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.textContent = 'Cancel';
    const save = document.createElement('button');
    save.type = 'submit';
    save.textContent = renaming ? 'Rename' : 'Create';
    buttons.append(cancel, save);
    form.appendChild(buttons);
    const close = () => { dialog.close(); dialog.remove(); };
    cancel.addEventListener('click', close);
    let createdName = null;
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (!event.isTrusted) return;
      const nextName = name.value.trim();
      if (!nextName) {
        error.textContent = 'Name is required';
        error.hidden = false;
        return;
      }
      save.disabled = true;
      error.hidden = true;
      try {
        if (renaming) {
          const result = await window.harbor.logNotesRenameSet(record.id, existingName, nextName);
          if (!result?.ok) throw new Error(result?.error || 'rename rejected');
        } else if (createdName !== nextName) {
          const result = await window.harbor.logNotesEdit(record.id, { op: 'set-create', name: nextName });
          if (!result?.ok) throw new Error(result?.error || 'create rejected');
          createdName = nextName;
          name.disabled = true;
        }
        if (!renaming) {
          const result = await window.harbor.logNotesEdit(record.id, { op: 'set-use', name: nextName });
          if (!result?.ok) throw new Error(result?.error || 'select rejected');
        }
        await loadNotes();
        close();
      } catch (failure) {
        error.textContent = failure.message || String(failure);
        error.hidden = false;
      } finally {
        save.disabled = false;
      }
    });
    dialog.addEventListener('cancel', (event) => { event.preventDefault(); close(); });
    dialog.showModal();
    name.focus();
    if (renaming) name.select();
  }

  function removeSetDialog(originalName) {
    if (!originalName) return;
    const { dialog, form } = createDialog('Delete note set', record.id);
    const message = document.createElement('p');
    message.textContent = `Delete “${originalName}” and its rules?`;
    form.appendChild(message);
    const buttons = document.createElement('div');
    buttons.className = 'log-dialog-actions';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.textContent = 'Cancel';
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.textContent = 'Delete';
    buttons.append(cancel, remove);
    form.appendChild(buttons);
    const close = () => { dialog.close(); dialog.remove(); };
    cancel.addEventListener('click', close);
    remove.addEventListener('click', async () => {
      remove.disabled = true;
      try {
        const result = await window.harbor.logNotesRemoveSet(record.id, originalName);
        if (!result?.ok) throw new Error(result?.error || 'delete rejected');
        await loadNotes();
      } catch (error) {
        record.setLogStatus?.(`Note set was not deleted: ${error.message}`, true);
      }
      close();
    });
    dialog.addEventListener('cancel', (event) => { event.preventDefault(); close(); });
    dialog.showModal();
  }

  appsButton.addEventListener('click', () => {
    appsPopup.hidden = !appsPopup.hidden;
    notesPopup.hidden = true;
    if (!appsPopup.hidden) renderAppsPopup();
  });
  notesButton.addEventListener('click', () => {
    notesPopup.hidden = !notesPopup.hidden;
    appsPopup.hidden = true;
    if (!notesPopup.hidden) void loadNotes();
  });
  const onPopupPointerDown = (event) => {
    const target = event.target;
    if (!appsPopup.hidden && !appsPopup.contains(target) && !appsButton.contains(target)) {
      appsPopup.hidden = true;
    }
    if (!notesPopup.hidden && !notesPopup.contains(target) && !notesButton.contains(target)) {
      notesPopup.hidden = true;
    }
  };
  const onPopupKeyDown = (event) => {
    if (event.key !== 'Escape' || document.querySelector('dialog[open]')) return;
    appsPopup.hidden = true;
    notesPopup.hidden = true;
  };
  document.addEventListener('pointerdown', onPopupPointerDown, true);
  document.addEventListener('keydown', onPopupKeyDown, true);
  noteFind.addEventListener('input', refreshNoteFind);
  pauseButton.addEventListener('click', async () => {
    try {
      const result = await window.harbor.logPause(record.id, !state.paused);
      if (result?.ok === false) throw new Error(result.error || 'pause rejected');
    } catch (error) {
      record.setLogStatus?.(`Pause state was not changed: ${error.message}`, true);
    }
  });
  level.addEventListener('change', () => {
    void applyFilter({ level: level.value === '' ? undefined : Number(level.value) });
  });
  let noteFilterTimer = null;
  const armFilter = (input, key, getTimer, setTimer) => {
    input.addEventListener('input', () => {
      clearTimeout(getTimer());
      setTimer(setTimeout(() => {
        setTimer(null);
        void applyFilter({ [key]: input.value || undefined });
      }, 150));
    });
    input.addEventListener('blur', () => {
      if (getTimer() === null) input.value = state.filter?.[key] || '';
    });
  };
  armFilter(text, 'text', () => filterTimer, (v) => { filterTimer = v; });
  armFilter(noteText, 'noteText', () => noteFilterTimer, (v) => { noteFilterTimer = v; });
  markedToggle.addEventListener('click', () => {
    void applyFilter({ marked: filterState.marked === true ? undefined : true });
  });

  const unsubs = [
    window.harbor.onLogBatch(record.id, receiveBatch),
    window.harbor.onLogsState(record.id, (next) => {
      state = { ...state, ...next };
      level.value = Number.isInteger(state.filter?.level) ? String(state.filter.level) : '';
      const textPending = filterTimer !== null || document.activeElement === text;
      const noteTextPending = noteFilterTimer !== null || document.activeElement === noteText;
      const incomingFilter = { ...(state.filter || {}) };
      if (textPending) incomingFilter.text = text.value || undefined;
      if (noteTextPending) incomingFilter.noteText = noteText.value || undefined;
      filterState = incomingFilter;
      updateAppsButton();
      if (!textPending) text.value = state.filter?.text || '';
      if (!noteTextPending) noteText.value = state.filter?.noteText || '';
      const markedOn = state.filter?.marked === true;
      markedToggle.setAttribute('aria-pressed', String(markedOn));
      markedToggle.classList.toggle('active', markedOn);
      pauseButton.textContent = state.paused ? 'Resume' : 'Pause';
      updateCount();
      if (!appsPopup.hidden) {
        const appsSignature = appSetSignature();
        const filterSignature = JSON.stringify(filterState);
        if (appsSignature !== renderedAppsSignature || filterSignature !== renderedFilterSignature) {
          renderAppsPopup({ preserve: true });
        } else {
          updateAppCounts();
        }
      }
    }),
    window.harbor.onLogsNotesChanged(record.id, () => void loadNotes()),
  ];

  updateAppsButton();
  updateCount();
  return {
    element: root,
    contextItems,
    get phase() { return phase; },
    lineProvider,
    refresh() {
      noteCache.clear();
      record.terminalGutter?.refresh();
    },
    refreshTheme() {
      noteCache.clear();
      record.terminalGutter?.refresh();
    },
    async open(ticket = null, offlineToken = null) {
      if (opened) {
        generation += 1;
        writeQueue = [];
        pendingAcks.clear();
        clearRendered();
        term.reset();
        record.terminalGutter?.reset();
      }
      const { sourceId, sudoSource, customCommand, defaultApp } = record.request;
      const result = record.request.offline
        ? await window.harbor.openOfflineLogSession(record.id, offlineToken)
        : customCommand
          ? await window.harbor.openCommandLogSession(record.id, sourceId, customCommand, defaultApp)
          : sudoSource
            ? await window.harbor.openSudoLogSession(record.id, sourceId, sudoSource)
            : await window.harbor.openLogSession(record.id, sourceId, ticket);
      if (!result?.ok) throw new Error(result?.error || 'Log Viewer could not be opened');
      if (!currentRecord() || record.exited) return result;
      opened = true;
      record.agentControl = 'logs';
      record.takeoverActive = result.takeover === true;
      state = { ...state, ...(result.state || {}) };
      updateCount();
      await loadNotes();
      await loadOverlays();
      return result;
    },
    async reconnect() {
      generation += 1;
      writeQueue = [];
      pendingAcks.clear();
      clearRendered();
      term.reset();
      record.exited = false;
      record.sessionReady = false;
      return this.open(null);
    },
    exit() {
      record.exited = true;
      record.sessionReady = false;
      updateCount();
    },
    dispose() {
      disposed = true;
      clearTimeout(filterTimer);
      clearTimeout(noteFilterTimer);
      document.removeEventListener('pointerdown', onPopupPointerDown, true);
      document.removeEventListener('keydown', onPopupKeyDown, true);
      for (const unsub of unsubs) { try { unsub(); } catch { /* gone */ } }
      clearRendered();
      root.remove();
      empty.remove();
      appsPopup.remove();
      notesPopup.remove();
    },
  };
}

export { renderEntry as renderLogEntry, escLiteral as escapeLogPattern };
