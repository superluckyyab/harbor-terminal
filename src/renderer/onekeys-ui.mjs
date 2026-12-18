// OneKey Manager + account-response dialogs. Draft-only until OK: Cancel,
// Escape, or closing never persists. SSH presets carry a username, per-OS
// identity *file paths*, an optional saved password and keyboard-interactive
// challenge/response rules — credentials live in the OS-encrypted vault via
// the onekey:* IPC surface, never in this draft or localStorage. Account
// entries hold literal patterns; replies are typed per connection.

import {
  ONEKEYS_VERSION, ONEKEYS_STORAGE_KEY, MAX_ENTRIES, MAX_RULES,
  loadOneKeys,
  makeSshEntry, cleanEntryName, cleanOneKeyUser,
  cleanIdentityFile, cleanIdentityFiles, IDENTITY_SYSTEMS,
  cleanPattern, entryKindFor,
  bindingFingerprint, findBinding, setBinding,
} from './onekeys.mjs';

let deps = null;
let draft = null;
let credDraft = new Map(); // id -> {enabled,hasPassword,password,challenges:[{id,challenge,response?}],touched}
let activePage = 'ssh';
let selectedId = null;
let managerOpener = null;
let editing = false;
let saving = false;
let revealedId = null; // entry whose password input currently shows a revealed value
let revealGeneration = 0; // bumps on every show/hide/edit — stale reveals can't write
let readToken = 0;     // superseded vault reads never replace a newer snapshot
let pkSel = null;      // selected Public Key system row
let kiSel = null;      // selected Keyboard Interactive rule id

// Cached vault snapshot: metadata store + per-entry credential summaries
// (hasPassword + challenge texts only — never secrets).
let snapshot = { revision: 0, store: loadOneKeys(), credentials: [] };
let loaded = false;

export function getOneKeys() { return snapshot.store; }
export function getOneKeySnapshot() { return snapshot; }

// Editing requires a successfully loaded vault snapshot plus the explicit
// edit lock; a failed read never enables mutation.
const canEdit = () => loaded && editing && !saving;

function clientOs() {
  if (deps.api && deps.api.isMac) return 'macos';
  return /^Win/.test(navigator.platform || '') ? 'windows' : 'linux';
}

export async function refreshOneKeys() {
  const token = ++readToken;
  try {
    const res = await deps.api.readOneKeys();
    if (token !== readToken) return; // a newer read owns the snapshot
    snapshot = { ...res, store: res.store ?? loadOneKeys() };
    loaded = true;
    deps.onSaved?.();
    // Refresh a still-open read-only draft so synced credentials appear;
    // an in-progress edit is never clobbered.
    if ($('onekey-manager').open && draft && !editing && !saving) rebuildDraft();
    if ($('onekey-manager').open) applyEditing();
  } catch {
    deps.setStatus('OneKey store could not be read; editing stays disabled.', true);
    if ($('onekey-manager').open) applyEditing();
  }
}

export function initOneKeysUI(d) {
  // { $, api, promptDialog, setStatus, loadProfiles, chooseIdentity, onSaved }
  deps = d;
}

function $(id) { return deps.$(id); }
const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};

// Inline manager errors (role=alert) plus status line — never hidden behind
// the modal.
function okmError(msg) {
  const e = deps.$('okm-error');
  if (e) { e.textContent = msg || ''; e.hidden = !msg; }
  if (msg) deps.setStatus(msg, true);
}

const CRED_TIP = 'Saved credentials are encrypted by the OS credential store '
  + 'and auto-answered by the built-in SSH client only. The selected identity '
  + 'file is read by SSH itself at connect time — Harbor stores just its path.';

const OS_LABEL = { linux: '⌥ Linux', macos: '⌘ macOS', windows: '⊞ Windows' };

function credFor(id) {
  let c = credDraft.get(id);
  if (!c) {
    c = { enabled: false, hasPassword: false, password: '', challenges: [], touched: false };
    credDraft.set(id, c);
  }
  return c;
}

// ---------- Manager ----------

function entriesFor(page) {
  return draft.entries.filter((e) => e.kind === page);
}

function updateToolbarState() {
  const isSessions = activePage === 'sessions';
  $('okm-add').disabled = isSessions || draft.entries.length >= MAX_ENTRIES;
  $('okm-remove').disabled = isSessions || !currentEntry();
  $('okm-dup').disabled = isSessions || !currentEntry() || draft.entries.length >= MAX_ENTRIES;
  $('okm-rename').disabled = isSessions || !currentEntry();
}

// Read-only mode: tabs and list selection stay live; every mutation surface
// is disabled until the lock is clicked. This only ever *adds* disabling —
// each control's own constraints (missing selection, empty group, disabled
// password field) are set by render, never overridden back to enabled here.
function applyEditing() {
  if (!draft) return;
  updateToolbarState();
  const ro = !canEdit();
  if (ro) {
    for (const id of ['okm-add', 'okm-remove', 'okm-dup', 'okm-rename']) {
      $(id).disabled = true;
    }
    for (const c of $('okm-right').querySelectorAll('input, button, select')) {
      if (!c.classList.contains('okm-sfilter')) c.disabled = true;
    }
  }
  $('okm-cancel').disabled = saving;
  $('okm-ok').disabled = !canEdit();
  const lock = $('okm-lock');
  lock.disabled = !loaded || saving;
  lock.textContent = editing
    ? '🔓 Editing — click the lock to finish.'
    : '🔒 Click the lock to make changes.';
  lock.title = CRED_TIP;
  lock.setAttribute('aria-label', editing ? 'Lock OneKey editing' : 'Unlock OneKey editing');
  $('onekey-manager').querySelector('.okm-body').inert = saving;
  $('onekey-manager').classList.toggle('okm-editing', editing);
}

function renderList() {
  const list = $('okm-list');
  list.innerHTML = '';
  if (activePage === 'sessions') {
    renderSessionsList(list);
    return;
  }
  const entries = entriesFor(activePage);
  if (!entries.some((e) => e.id === selectedId)) selectedId = entries[0] ? entries[0].id : null;
  for (const e of entries) {
    const li = el('li', selectedId === e.id ? 'selected' : '');
    const btn = el('button', 'sess-load', e.name);
    btn.type = 'button';
    btn.addEventListener('click', () => { selectedId = e.id; revealedId = null; renderList(); renderEditor(); });
    li.appendChild(btn);
    list.appendChild(li);
  }
  if (entries.length === 0) list.appendChild(el('li', 'quiet', 'No entries'));
}

function currentEntry() {
  return draft.entries.find((e) => e.id === selectedId) || null;
}

function renderEditor() {
  const right = $('okm-right');
  right.innerHTML = '';
  revealedId = null; // a re-render drops any shown secret from the DOM
  if (activePage === 'sessions') { renderSessionsEditor(right); applyEditing(); return; }
  const entry = currentEntry();
  if (!entry) {
    // Inactive skeleton: real disabled controls of this page's own shape —
    // Sequential Rules for Account, Username/Public Key for SSH.
    const ghost = el('div', 'okm-skel');
    if (activePage === 'account') {
      renderAccountEditor(ghost, { kind: 'account', name: '',
        rules: [{ pattern: '', appendEnter: true }] });
    } else {
      renderSshEditor(ghost, { id: null, kind: 'ssh', name: '', user: '', identityFile: '' });
    }
    for (const c of ghost.querySelectorAll('input, button, select')) c.disabled = true;
    right.appendChild(ghost);
    right.appendChild(el('div', 'quiet', 'Add an entry to edit it.'));
  } else if (entry.kind === 'ssh') {
    renderSshEditor(right, entry);
  } else {
    renderAccountEditor(right, entry);
  }
  applyEditing();
}

function renderSshEditor(right, entry) {
  const cred = entry.id ? credFor(entry.id) : { enabled: false, hasPassword: false, password: '', challenges: [] };

  const uRow = el('label', 'okm-field okm-ssh-field');
  uRow.appendChild(el('span', null, 'Username:'));
  const user = el('input', 'filter');
  user.id = 'okm-username';
  user.type = 'text'; user.maxLength = 64; user.value = entry.user;
  user.spellcheck = false;
  user.setAttribute('aria-label', 'Username');
  user.addEventListener('input', () => { entry.user = user.value; });
  uRow.appendChild(user);
  right.appendChild(uRow);

  // Password: caption row with a blue role=switch at the far right, the
  // masked field below with the eye overlaid. A stored password keeps a
  // fixed bullet placeholder (never a length hint); the eye reveals it via
  // the vault only on an explicit user gesture while editing.
  const pField = el('div', 'okm-field okm-ssh-field');
  const caption = el('div', 'okm-password-caption');
  const pwLabel = el('label', null, 'Password:');
  pwLabel.setAttribute('for', 'okm-password');
  const sw = el('input', 'okm-switch');
  sw.id = 'okm-password-toggle';
  sw.type = 'checkbox'; sw.setAttribute('role', 'switch'); sw.checked = cred.enabled;
  sw.setAttribute('aria-label', 'Enable saved password');
  sw.title = CRED_TIP;
  caption.append(pwLabel, sw);
  pField.appendChild(caption);
  const pwWrap = el('div', 'okm-pw');
  const pw = el('input', 'filter');
  pw.id = 'okm-password';
  pw.type = 'password'; pw.autocomplete = 'new-password'; pw.spellcheck = false;
  pw.maxLength = 4096;
  pw.title = CRED_TIP;
  pw.value = cred.password || '';
  pw.placeholder = cred.hasPassword ? '••••••••' : '';
  pw.addEventListener('input', () => {
    revealGeneration += 1;
    cred.password = pw.value;
    cred.touched = true;
  });
  const hidePw = () => {
    revealGeneration += 1;
    revealedId = null;
    pw.type = 'password'; pw.value = cred.password || '';
    pw.placeholder = cred.hasPassword ? '••••••••' : '';
    eye.textContent = '👁';
    eye.setAttribute('aria-label', 'Show password');
  };
  const eye = el('button', 'pt-btn okm-eye', '👁');
  eye.type = 'button';
  eye.id = 'okm-show-password';
  eye.setAttribute('aria-label', 'Show password');
  pw.disabled = !cred.enabled;
  eye.disabled = !cred.enabled;
  sw.addEventListener('change', () => {
    cred.enabled = sw.checked;
    cred.touched = true;
    if (!sw.checked) { cred.password = ''; pw.value = ''; hidePw(); }
    pw.disabled = !sw.checked;
    eye.disabled = !sw.checked;
  });
  eye.addEventListener('click', async () => {
    if (!canEdit()) return;
    const d = draft; const id = entry.id;
    const generation = ++revealGeneration;
    if (!id) return;
    if (pw.type === 'text') { hidePw(); return; }
    if (!cred.hasPassword) { // empty or typed draft — reveal directly
      revealedId = id;
      pw.type = 'text'; pw.placeholder = '';
      eye.setAttribute('aria-label', 'Hide password');
      return;
    }
    try {
      const res = await deps.api.revealOneKeyPassword(snapshot.revision, id);
      // A newer input/hide/edit wins — never overwrite newer draft text.
      if (generation !== revealGeneration || !canEdit()
          || draft !== d || currentEntry() !== entry || !pw.isConnected) return;
      if (res === null) { okmError('No stored password for this OneKey.'); return; }
      revealedId = id;
      pw.type = 'text'; pw.value = res; pw.placeholder = '';
      eye.setAttribute('aria-label', 'Hide password');
    } catch (err) { okmError(`Password: ${err.message}`); }
  });
  pwWrap.append(pw, eye);
  pField.appendChild(pwWrap);
  right.appendChild(pField);

  // Public Key table — per-OS identity file *paths*; key material is never
  // stored or read. Selected row + footer Modify/Clear.
  const files = entry.identityFiles || {};
  if (!pkSel || !IDENTITY_SYSTEMS.includes(pkSel)) pkSel = clientOs();
  const pk = el('div', 'okm-field okm-ssh-section');
  pk.appendChild(el('span', null, 'Public Key:'));
  const pkTable = el('div', 'okm-ktable');
  const pkHead = el('div', 'okm-krow okm-khead');
  pkHead.append(el('span', null, 'System'), el('span', null, 'Identity File'));
  pkTable.appendChild(pkHead);
  const pkBody = el('div', 'okm-kbody');
  for (const os of IDENTITY_SYSTEMS) {
    const row = el('button', `okm-krow${pkSel === os ? ' selected' : ''}`);
    row.type = 'button';
    row.dataset.system = os;
    row.addEventListener('click', () => { pkSel = os; renderEditor(); });
    row.append(el('span', 'okm-os', OS_LABEL[os]),
      el('span', 'okm-path', files[os] || (os === clientOs() ? entry.identityFile : '') || ''));
    pkBody.appendChild(row);
  }
  pkTable.appendChild(pkBody);
  const pkFoot = el('div', 'okm-kfoot');
  const modify = el('button', 'pt-btn', 'Modify…');
  modify.type = 'button';
  modify.addEventListener('click', async () => {
    if (!canEdit()) return;
    const d = draft;
    try {
      const res = await deps.chooseIdentity();
      if (!res || res.canceled || !entry.id) return;
      if (draft !== d || currentEntry() !== entry || !canEdit()) return;
      const next = { ...(entry.identityFiles || {}) };
      next[pkSel] = cleanIdentityFile(res.path);
      entry.identityFiles = cleanIdentityFiles(next);
      if (pkSel === clientOs()) entry.identityFile = '';
      okmError('');
      renderEditor();
    } catch (err) { okmError(`Identity file: ${err.message}`); }
  });
  const selPath = files[pkSel] || (pkSel === clientOs() ? entry.identityFile : '');
  const clear = el('button', 'pt-btn', 'Clear');
  clear.type = 'button';
  clear.hidden = !selPath;
  clear.addEventListener('click', () => {
    const next = { ...(entry.identityFiles || {}) };
    delete next[pkSel];
    entry.identityFiles = cleanIdentityFiles(next);
    if (pkSel === clientOs()) entry.identityFile = '';
    renderEditor();
  });
  pkFoot.append(el('span', 'okm-spacer'), modify, clear);
  pkTable.appendChild(pkFoot);
  pk.appendChild(pkTable);
  right.appendChild(pk);

  // Keyboard Interactive challenge/response table — responses are stored in
  // the vault and always displayed masked; add/modify asks for both fields
  // via two sequential prompts (no response prefill).
  const ki = el('div', 'okm-field okm-ssh-section');
  ki.appendChild(el('span', null, 'Keyboard Interactive:'));
  const kiTable = el('div', 'okm-ktable');
  const kiHead = el('div', 'okm-krow okm-khead');
  kiHead.append(el('span', null, 'Challenge'), el('span', null, 'Response'));
  kiTable.appendChild(kiHead);
  const kiBody = el('div', 'okm-kbody');
  if (!cred.challenges.some((c) => c.id === kiSel)) kiSel = null;
  for (const rule of cred.challenges) {
    const row = el('button', `okm-krow${kiSel === rule.id ? ' selected' : ''}`);
    row.type = 'button';
    row.addEventListener('click', () => { kiSel = rule.id; renderEditor(); });
    row.append(el('span', 'okm-chal', rule.challenge), el('span', 'okm-path', '••••••••'));
    kiBody.appendChild(row);
  }
  kiTable.appendChild(kiBody);
  const kiFoot = el('div', 'okm-kfoot');
  const askRule = async (rule) => {
    if (!canEdit()) return null;
    const challenge = await deps.promptDialog({
      title: 'Keyboard Interactive Challenge', input: true,
      prefill: rule ? rule.challenge : '', maxLength: 256,
      note: 'Enter the exact challenge, including any spaces.',
    });
    if (challenge === null || !canEdit()) return null;
    const response = await deps.promptDialog({
      title: 'Keyboard Interactive Response', input: true, secret: true,
      maxLength: 4096, note: 'Stored in the OS credential store.',
    });
    if (response === null) return null;
    return { challenge, response };
  };
  const add = el('button', 'pt-btn', '+');
  add.type = 'button'; add.setAttribute('aria-label', 'Add challenge rule');
  add.disabled = cred.challenges.length >= MAX_RULES;
  add.addEventListener('click', async () => {
    const d = draft;
    const got = await askRule(null);
    if (!got || draft !== d || currentEntry() !== entry || !canEdit()) return;
    cred.challenges.push({ id: crypto.randomUUID(), challenge: got.challenge, response: got.response });
    cred.touched = true;
    renderEditor();
  });
  const del = el('button', 'pt-btn', '−');
  del.type = 'button'; del.setAttribute('aria-label', 'Remove challenge rule');
  del.disabled = !kiSel;
  del.addEventListener('click', () => {
    cred.challenges = cred.challenges.filter((c) => c.id !== kiSel);
    cred.touched = true; kiSel = null;
    renderEditor();
  });
  const mod = el('button', 'pt-btn', 'Modify');
  mod.type = 'button'; mod.disabled = !kiSel;
  mod.addEventListener('click', async () => {
    const rule = cred.challenges.find((c) => c.id === kiSel);
    if (!rule) return;
    const d = draft;
    const got = await askRule(rule);
    if (!got || draft !== d || currentEntry() !== entry || !canEdit()) return;
    rule.challenge = got.challenge;
    rule.response = got.response;
    cred.touched = true;
    renderEditor();
  });
  kiFoot.append(add, del, el('span', 'okm-spacer'), mod);
  kiTable.appendChild(kiFoot);
  ki.appendChild(kiTable);
  right.appendChild(ki);
}

function renderAccountEditor(right, entry) {
  const head = el('div', 'okm-sechead', 'Sequential Rules');
  right.appendChild(head);
  const table = el('div', 'okm-rules');
  entry.rules.forEach((rule, i) => {
    const row = el('div', 'okm-rule');
    const pat = el('input', 'filter');
    pat.type = 'text'; pat.maxLength = 128; pat.value = rule.pattern;
    pat.spellcheck = false; pat.placeholder = `prompt ${i + 1} (literal text)`;
    pat.setAttribute('aria-label', `Rule ${i + 1} pattern`);
    pat.addEventListener('input', () => { rule.pattern = pat.value; });
    const enterWrap = el('label', 'okm-enter');
    const cb = el('input'); cb.type = 'checkbox'; cb.checked = rule.appendEnter;
    cb.addEventListener('change', () => { rule.appendEnter = cb.checked; });
    enterWrap.append(cb, document.createTextNode(' ⏎'));
    const up = el('button', 'pt-btn', '↑');
    up.type = 'button'; up.disabled = i === 0;
    up.setAttribute('aria-label', `Move rule ${i + 1} up`);
    up.addEventListener('click', () => {
      [entry.rules[i - 1], entry.rules[i]] = [entry.rules[i], entry.rules[i - 1]];
      renderEditor();
    });
    const dn = el('button', 'pt-btn', '↓');
    dn.type = 'button'; dn.disabled = i === entry.rules.length - 1;
    dn.setAttribute('aria-label', `Move rule ${i + 1} down`);
    dn.addEventListener('click', () => {
      [entry.rules[i + 1], entry.rules[i]] = [entry.rules[i], entry.rules[i + 1]];
      renderEditor();
    });
    const del = el('button', 'pt-btn btn-danger', '×');
    del.type = 'button'; del.setAttribute('aria-label', `Remove rule ${i + 1}`);
    del.addEventListener('click', () => { entry.rules.splice(i, 1); renderEditor(); });
    row.append(pat, enterWrap, up, dn, del);
    table.appendChild(row);
  });
  right.appendChild(table);
  const add = el('button', 'pt-btn', '+ Add rule');
  add.type = 'button';
  add.disabled = entry.rules.length >= MAX_RULES;
  add.addEventListener('click', () => {
    if (entry.rules.length < MAX_RULES) { entry.rules.push({ pattern: '', appendEnter: true }); renderEditor(); }
  });
  right.appendChild(add);
  right.appendChild(el('div', 'quiet okm-note',
    'Sequential literal patterns matched once, in order, against the session\'s '
    + 'incoming text (case-sensitive, no regex). Replies are typed per connection — '
    + 'never stored.'));
}

// Sessions assignment page: one row per saved profile with a bindable
// protocol. The text input takes space-separated case-insensitive name
// tokens; they must resolve to entries of the endpoint's OneKey kind
// ("None"/empty clears).
function profileRows() {
  const profiles = deps.loadProfiles();
  const rows = [];
  for (const name of Object.keys(profiles).sort()) {
    const prof = profiles[name];
    const proto = typeof prof.protocol === 'string' ? prof.protocol : '';
    const kind = entryKindFor(proto);
    if (!kind) continue;
    const fp = bindingFingerprint(name, proto, {
      host: prof.host || '', port: prof.port || '', path: prof.path || '',
      jumpHost: prof.jumpHost || '', jumpPort: prof.jumpPort || '',
    });
    const endpoint = proto === 'serial' ? (prof.path || '') : `${prof.host || ''}:${prof.port || ''}`;
    rows.push({ name, proto, kind, kinds: proto === 'serial' ? ['account', 'ssh'] : [kind], fp, endpoint });
  }
  return rows;
}

function canBindEntry(entry, rows) {
  return rows.every((row) => {
    if (!row.kinds.includes(entry.kind)) return false;
    if (row.proto !== 'serial' || entry.kind !== 'ssh') return true;
    const cred = credDraft.get(entry.id);
    return Boolean(cred?.enabled && (cred.hasPassword || cred.password));
  });
}

let sessionFilter = '';
let sessionChecked = new Set(); // persists across filter re-renders
function renderSessionsList() { /* full-width page — left pane hidden by CSS */ }

// Sessions page: Filter + bulk assign + a Session/OneKey table. Filtering
// rebuilds only the table and bulk options so the filter input keeps focus;
// row checkboxes survive re-renders via module-level `sessionChecked`.
function renderSessionsEditor(right) {
  const filter = el('input', 'filter okm-sfilter');
  filter.type = 'text'; filter.placeholder = 'Filter'; filter.value = sessionFilter;
  filter.setAttribute('aria-label', 'Filter sessions');
  right.appendChild(filter);

  const bulk = el('div', 'okm-bulk');
  const bulkSel = el('select', 'filter okm-sel');
  bulkSel.setAttribute('aria-label', 'Assign OneKey to selected sessions');
  const bulkBtn = el('button', 'pt-btn', 'Assign');
  bulkBtn.type = 'button'; bulkBtn.disabled = true;
  bulk.append(bulkSel, bulkBtn);
  right.appendChild(bulk);

  const table = el('div', 'okm-sessions');
  right.appendChild(table);
  right.appendChild(el('div', 'quiet okm-note',
    'Bindings attach to the exact profile + endpoint fingerprint — editing the '
    + 'profile detaches rather than migrating the assignment.'));

  const checkedRows = () => profileRows().filter((r) => sessionChecked.has(r.name));
  const rebuildBulk = () => {
    const picked = checkedRows();
    const kinds = picked.length
      ? picked.map((r) => r.kinds).reduce((all, row) => all.filter((kind) => row.includes(kind)))
      : [];
    bulkSel.innerHTML = '';
    const none = el('option', null, 'None'); none.value = '';
    bulkSel.appendChild(none);
    if (kinds.length > 0) {
      for (const e of draft.entries.filter((entry) => kinds.includes(entry.kind) && canBindEntry(entry, picked))) {
        const o = el('option', null, e.name); o.value = e.id;
        bulkSel.appendChild(o);
      }
    }
    bulkSel.disabled = !canEdit() || picked.length === 0 || kinds.length === 0;
    bulkBtn.disabled = bulkSel.disabled;
  };
  const renderRows = () => {
    const tokens = sessionFilter.toLowerCase().split(/\s+/).filter(Boolean);
    const rows = profileRows().filter((row) => {
      const hay = `${row.name} ${row.endpoint}`.toLowerCase();
      return tokens.every((t) => hay.includes(t));
    });
    table.innerHTML = '';
    const head = el('div', 'okm-srow okm-shead');
    head.append(el('span', null, ''), el('span', null, 'Session'), el('span', null, 'OneKey'));
    table.appendChild(head);
    for (const row of rows) {
      const r = el('div', 'okm-srow');
      const cbx = el('input');
      cbx.type = 'checkbox';
      cbx.checked = sessionChecked.has(row.name);
      cbx.setAttribute('aria-label', `Select ${row.name}`);
      cbx.addEventListener('change', () => {
        if (cbx.checked) sessionChecked.add(row.name); else sessionChecked.delete(row.name);
        rebuildBulk();
      });
      const label = el('span', 'okm-sname', `${row.name} (${row.proto} ${row.endpoint})`);
      // Real compatible picker: only entries of the endpoint's OneKey kind,
      // plus an explicit None option — kind mixing is impossible because the
      // list is already filtered.
      const sel = el('select', 'filter okm-sel');
      sel.setAttribute('aria-label', `OneKey for ${row.name}`);
      const none = el('option', null, 'None'); none.value = '';
      sel.appendChild(none);
      for (const e of draft.entries.filter((entry) => canBindEntry(entry, [row]))) {
        const o = el('option', null, e.name); o.value = e.id;
        sel.appendChild(o);
      }
      const bound = findBinding(draft, row.fp);
      const boundEntry = draft.entries.find((entry) => entry.id === bound);
      const compatibleBound = boundEntry && canBindEntry(boundEntry, [row]) ? bound : '';
      if (bound && !compatibleBound && canEdit()) {
        try { setBinding(draft, row.fp, null); } catch { /* invalid legacy binding stays visibly unselected */ }
      }
      sel.value = compatibleBound;
      sel.addEventListener('change', () => {
        try {
          setBinding(draft, row.fp, sel.value === '' ? null : sel.value);
          okmError('');
        } catch (err) {
          okmError(err.message);
          sel.value = bound || '';
        }
      });
      r.append(cbx, label, sel);
      table.appendChild(r);
    }
    if (rows.length === 0) {
      table.appendChild(el('div', 'quiet', 'No bindable profiles — save an ssh/tcp/telnet/serial profile first.'));
    }
    rebuildBulk();
    if (!canEdit()) {
      for (const c of table.querySelectorAll('input, select')) c.disabled = true;
    }
  };
  const bulkApply = () => {
    const picked = checkedRows();
    if (picked.length === 0) { okmError('Select one or more sessions first.'); return; }
    const kinds = picked.map((r) => r.kinds)
      .reduce((all, row) => all.filter((kind) => row.includes(kind)));
    if (kinds.length === 0) { okmError('Selected sessions need different OneKey kinds — assign them separately.'); return; }
    const id = bulkSel.value;
    const entry = id ? draft.entries.find((e) => e.id === id) : null;
    if (entry && !canBindEntry(entry, picked)) {
      okmError('That OneKey is not compatible with every selected session.'); return;
    }
    for (const row of picked) {
      try { setBinding(draft, row.fp, id === '' ? null : id); }
      catch (err) { okmError(err.message); return; }
    }
    okmError('');
    renderRows();
  };
  bulkBtn.addEventListener('click', bulkApply);
  filter.addEventListener('input', () => { sessionFilter = filter.value; renderRows(); });
  renderRows();
}

function validateDraft() {
  const names = new Map();
  for (const e of draft.entries) {
    try { e.name = cleanEntryName(e.name); }
    catch (err) { return `${e.kind} entry: ${err.message}`; }
    const key = `${e.kind}:${e.name.toLowerCase()}`;
    if (names.has(key)) return `Duplicate ${e.kind} name "${e.name}"`;
    names.set(key, e.id);
    if (e.kind === 'ssh') {
      try {
        e.user = cleanOneKeyUser(e.user);
        e.identityFile = cleanIdentityFile(e.identityFile);
        e.identityFiles = cleanIdentityFiles(e.identityFiles);
        const c = credDraft.get(e.id);
        if (c && c.enabled && !c.hasPassword && !c.password) {
          return `"${e.name}": password is enabled but no password was entered`;
        }
      } catch (err) { return `"${e.name}": ${err.message}`; }
    } else {
      try {
        e.rules = e.rules.map((r) => ({
          pattern: cleanPattern(r.pattern), appendEnter: Boolean(r.appendEnter),
        }));
      } catch (err) { return `"${e.name}": ${err.message}`; }
      if (e.rules.length < 1) return `"${e.name}" needs at least one rule`;
    }
  }
  return null;
}

function openPage(page) {
  activePage = page;
  $('onekey-manager').dataset.page = page;
  for (const b of document.querySelectorAll('.okm-tab')) {
    b.classList.toggle('active', b.dataset.okm === page);
    b.setAttribute('aria-selected', String(b.dataset.okm === page));
  }
  renderList();
  renderEditor();
}

function buildCredDraft() {
  credDraft = new Map();
  for (const c of snapshot.credentials || []) {
    credDraft.set(c.id, {
      enabled: c.hasPassword, hasPassword: c.hasPassword,
      password: '', challenges: structuredClone(c.challenges), touched: false,
    });
  }
}

// Legacy single-path identityFile migrates into the current OS column of a
// draft on open (Cancel keeps the stored entry untouched).
function migrateLegacyIdentity() {
  const os = clientOs();
  for (const e of draft.entries) {
    if (e.kind !== 'ssh' || !e.identityFile) continue;
    e.identityFiles = { ...(e.identityFiles || {}), [os]: e.identityFiles?.[os] || e.identityFile };
    e.identityFile = '';
  }
}

function rebuildDraft() {
  draft = structuredClone(snapshot.store || loadOneKeys());
  draft.version = ONEKEYS_VERSION;
  migrateLegacyIdentity();
  buildCredDraft();
  revealedId = null; pkSel = null; kiSel = null;
  renderList(); renderEditor();
}

export function openManager(opener) {
  const dlg = $('onekey-manager');
  if (dlg.open) return; // already open — no duplicate draft/showModal
  if (!loaded) void refreshOneKeys(); // retry a failed vault read on reopen
  managerOpener = opener || document.activeElement;
  draft = structuredClone(snapshot.store || loadOneKeys());
  draft.version = ONEKEYS_VERSION;
  migrateLegacyIdentity();
  buildCredDraft();
  selectedId = null;
  sessionFilter = ''; sessionChecked = new Set();
  editing = false; saving = false; revealedId = null; pkSel = null; kiSel = null;
  okmError('');
  dlg.showModal();
  openPage('ssh');
  $('okm-add').focus();
}

async function onAdd() {
  if (!canEdit()) return;
  if (draft.entries.length >= MAX_ENTRIES) {
    okmError(`OneKey limit reached (${MAX_ENTRIES}).`);
    return;
  }
  const d = draft;
  const name = await deps.promptDialog({
    title: `Add ${activePage === 'ssh' ? 'SSH' : 'Account'} OneKey`,
    okLabel: 'Add', input: true, prefill: '',
    note: 'Unique name, up to 64 characters.',
  });
  if (name === null || draft !== d || !canEdit()) return;
  try {
    const entry = activePage === 'ssh'
      ? makeSshEntry({ name })
      // Account entries are born with one editable blank rule — strict
      // pattern validation happens at OK via validateDraft, not on create.
      : { id: crypto.randomUUID(), kind: 'account',
          name: cleanEntryName(name), rules: [{ pattern: '', appendEnter: true }] };
    // ensure case-insensitive uniqueness within kind
    if (draft.entries.some((e) => e.kind === entry.kind
      && e.name.toLowerCase() === entry.name.toLowerCase())) {
      okmError(`A ${entry.kind} OneKey named "${entry.name}" already exists.`);
      return;
    }
    draft.entries.push(entry);
    selectedId = entry.id;
    okmError('');
    renderList(); renderEditor();
  } catch (err) {
    okmError(err.message);
  }
}

async function onRename() {
  const entry = currentEntry();
  if (!entry || !canEdit()) return;
  const d = draft;
  const name = await deps.promptDialog({
    title: `Rename ${entry.kind} OneKey`, okLabel: 'Rename', input: true, prefill: entry.name,
  });
  if (name === null || draft !== d || !canEdit()) return;
  try {
    const clean = cleanEntryName(name);
    if (draft.entries.some((e) => e !== entry && e.kind === entry.kind
      && e.name.toLowerCase() === clean.toLowerCase())) {
      okmError(`A ${entry.kind} OneKey named "${clean}" already exists.`);
      return;
    }
    entry.name = clean;
    renderList(); renderEditor();
  } catch (err) { okmError(err.message); }
}

function onDuplicate() {
  const entry = currentEntry();
  if (!entry || draft.entries.length >= MAX_ENTRIES) return;
  const copy = structuredClone(entry);
  copy.id = crypto.randomUUID();
  // Truncate the base so base+suffix never exceeds MAX_NAME, then verify the
  // candidate is actually free (a 64-char name must still duplicate).
  for (let i = 1; ; i++) {
    const suffix = i === 1 ? ' copy' : ` copy ${i}`;
    const candidate = `${entry.name.slice(0, 64 - suffix.length)}${suffix}`;
    if (!draft.entries.some((e) => e.kind === copy.kind
      && e.name.toLowerCase() === candidate.toLowerCase())) {
      copy.name = candidate;
      break;
    }
  }
  draft.entries.push(copy);
  // Duplicated entries get no credentials — the vault keys rows by entry id.
  credDraft.delete(copy.id);
  selectedId = copy.id;
  renderList(); renderEditor();
}

function onRemove() {
  const entry = currentEntry();
  if (!entry) return;
  draft.entries = draft.entries.filter((e) => e.id !== entry.id);
  draft.bindings = draft.bindings.filter((b) => b.entryId !== entry.id);
  selectedId = null;
  openPage(activePage);
}

async function onOk() {
  const err = validateDraft();
  if (err) { okmError(`OneKeys not saved: ${err}`); return; }
  // Only touched credential rows cross IPC; untouched rows never emit nulls.
  const edits = [];
  for (const e of draft.entries) {
    if (e.kind !== 'ssh') continue;
    const c = credDraft.get(e.id);
    if (!c || !c.touched) continue;
    edits.push({
      id: e.id,
      password: !c.enabled ? null : (c.password || undefined),
      challenges: c.challenges.map(({ id, challenge, response }) => ({ id, challenge, response })),
    });
  }
  saving = true;
  const d = draft; // a forced close while awaiting must not report on this draft
  applyEditing();
  try {
    const res = await deps.api.saveOneKeys(snapshot.revision, draft, edits);
    if (draft !== d || !$('onekey-manager').open) return;
    snapshot = { ...res, store: res.store ?? snapshot.store };
    // First successful native save retires the legacy localStorage copy.
    try { localStorage.removeItem(ONEKEYS_STORAGE_KEY); } catch { /* private mode */ }
    closeManager();
    deps.setStatus('OneKeys saved.');
    if (deps.onSaved) deps.onSaved();
  } catch (err) {
    if (draft === d && $('onekey-manager').open) {
      okmError(`OneKeys not saved: ${err.message}`);
      renderEditor(); // restore genuine control states
    }
  } finally {
    saving = false;
    if ($('onekey-manager').open) applyEditing();
  }
}

export function closeManager() {
  const dlg = $('onekey-manager');
  // Wipe any typed/revealed secret before the editor DOM drops its refs.
  const pw = deps.$('okm-password');
  if (pw) { pw.value = ''; pw.type = 'password'; }
  if (dlg.open) dlg.close();
  draft = null;
  credDraft = new Map();
  revealedId = null; pkSel = null; kiSel = null;
  editing = false;
  if (managerOpener && managerOpener.focus) {
    try { managerOpener.focus(); } catch { /* gone */ }
    managerOpener = null;
  }
}

export function wireManagerControls() {
  $('okm-add').addEventListener('click', onAdd);
  $('okm-remove').addEventListener('click', onRemove);
  $('okm-dup').addEventListener('click', onDuplicate);
  $('okm-rename').addEventListener('click', onRename);
  $('okm-ok').addEventListener('click', onOk);
  $('okm-cancel').addEventListener('click', () => { if (!saving) closeManager(); });
  $('okm-close')?.addEventListener('click', () => { if (!saving) closeManager(); });
  $('okm-lock').addEventListener('click', () => {
    editing = !editing;
    if (!editing) { revealedId = null; }
    applyEditing();
    renderEditor();
  });
  $('onekey-manager').addEventListener('cancel', (e) => {
    /* Escape == Cancel, but never mid-save */
    if (saving) { e.preventDefault(); return; }
    closeManager();
  });
  $('onekey-manager').addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    e.preventDefault(); e.stopPropagation();
    if (!saving) closeManager();
  });
  for (const b of document.querySelectorAll('.okm-tab')) {
    b.addEventListener('click', () => openPage(b.dataset.okm));
  }
}


// ---------- account response dialog ----------

// Resolves to an array of replies (same order as rules) or null on cancel.
// Replies stay in renderer memory; inputs are cleared on every close.
export function askAccountResponses(entry, endpointLabel) {
  return new Promise((resolve) => {
    const dlg = $('account-dialog');
    const box = $('acc-rules');
    box.innerHTML = '';
    $('acc-endpoint').textContent = endpointLabel;
    const inputs = [];
    entry.rules.forEach((rule, i) => {
      const row = el('label', 'acc-row');
      const caption = el('span', 'acc-pat');
      caption.textContent = `When output contains “${rule.pattern}”${rule.appendEnter ? ' (+⏎)' : ''} reply:`;
      const input = el('input', 'filter');
      input.type = 'password';
      input.maxLength = 512;
      input.required = true;
      input.autocomplete = 'off';
      input.setAttribute('aria-label', `Reply for rule ${i + 1}`);
      row.append(caption, input);
      box.appendChild(row);
      inputs.push(input);
    });
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      const replies = result ? inputs.map((i) => i.value) : null;
      for (const i of inputs) i.value = '';
      box.innerHTML = '';
      // drop every handler/reference so replies can't outlive the dialog
      $('acc-ok').onclick = null;
      $('acc-cancel').onclick = null;
      dlg.oncancel = null; dlg.onkeydown = null; dlg.onclose = null;
      if (dlg.open) dlg.close();
      resolve(replies);
    };
    $('acc-ok').onclick = () => {
      const missing = inputs.find((i) => i.value === '');
      if (missing) { // inline native feedback, not a hidden status line
        missing.reportValidity();
        missing.focus();
        return;
      }
      finish(true);
    };
    $('acc-cancel').onclick = () => finish(false);
    dlg.oncancel = () => finish(false); // Escape
    dlg.onkeydown = (e) => {
      if (e.key !== 'Escape') return;
      e.preventDefault(); e.stopPropagation();
      finish(false);
    };
    dlg.onclose = () => finish(false);  // any other close path (× button)
    dlg.showModal();
    inputs[0].focus();
  });
}
