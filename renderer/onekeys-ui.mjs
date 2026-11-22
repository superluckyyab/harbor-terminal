// OneKey Manager + account-response dialogs. Draft-only until OK: Cancel,
// Escape, or closing never persists. No secrets are stored — SSH entries hold
// a username and an identity *path*, account entries hold literal patterns;
// responses are collected per-connection and live in memory only.

import {
  ONEKEYS_VERSION, MAX_ENTRIES, MAX_RULES,
  loadOneKeys, saveOneKeys,
  makeSshEntry, cleanEntryName, cleanOneKeyUser,
  cleanIdentityFile, cleanPattern, entryKindFor,
  bindingFingerprint, findBinding, setBinding,
} from './onekeys.mjs';

let deps = null;
let draft = null;
let activePage = 'ssh';
let selectedId = null;
let managerOpener = null;

export function initOneKeysUI(d) {
  deps = d; // { $, promptDialog, setStatus, loadProfiles, chooseIdentity, onSaved }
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

const SSH_NOTE = 'Public-key and keyboard-interactive credential tables are not '
  + 'stored — authentication stays with system OpenSSH/agent prompts. Only a '
  + 'username and an identity file path can be preset here; Harbor never reads key contents.';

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
    btn.addEventListener('click', () => { selectedId = e.id; renderList(); renderEditor(); updateToolbarState(); });
    li.appendChild(btn);
    list.appendChild(li);
  }
  if (entries.length === 0) list.appendChild(el('li', 'quiet', 'No entries'));
  updateToolbarState();
}

function currentEntry() {
  return draft.entries.find((e) => e.id === selectedId) || null;
}

function renderEditor() {
  const right = $('okm-right');
  right.innerHTML = '';
  if (activePage === 'sessions') { renderSessionsEditor(right); return; }
  const entry = currentEntry();
  if (!entry) {
    // Inactive skeleton: real disabled controls of this page's own shape —
    // Sequential Rules for Account, Username/Public Key for SSH.
    const ghost = el('div', 'okm-skel');
    if (activePage === 'account') {
      renderAccountEditor(ghost, { kind: 'account', name: '',
        rules: [{ pattern: '', appendEnter: true }] });
    } else {
      renderSshEditor(ghost, { kind: 'ssh', name: '', user: '', identityFile: '' });
    }
    for (const c of ghost.querySelectorAll('input, button')) c.disabled = true;
    right.appendChild(ghost);
    right.appendChild(el('div', 'quiet', 'Add an entry to edit it.'));
    return;
  }
  if (entry.kind === 'ssh') renderSshEditor(right, entry);
  else renderAccountEditor(right, entry);
}

function renderSshEditor(right, entry) {
  const row = el('label', 'okm-field');
  row.appendChild(el('span', null, 'Username'));
  const user = el('input', 'filter');
  user.type = 'text'; user.maxLength = 64; user.value = entry.user;
  user.spellcheck = false;
  user.addEventListener('input', () => { entry.user = user.value; });
  row.appendChild(user);
  right.appendChild(row);

  // Public Key table — one row: the chosen identity file *path* plus
  // Choose/Clear actions. Key material itself is never stored or read.
  const pk = el('div', 'okm-field okm-pk');
  pk.appendChild(el('span', null, 'Public Key'));
  const table = el('div', 'okm-ktable');
  const head = el('div', 'okm-krow okm-khead');
  head.append(el('span', null, 'Identity file'), el('span', null, ''));
  table.appendChild(head);
  const krow = el('div', 'okm-krow');
  const path = el('input', 'filter');
  path.type = 'text'; path.readOnly = true; path.value = entry.identityFile;
  path.placeholder = '(system OpenSSH defaults)';
  path.setAttribute('aria-label', 'Identity file path');
  const acts = el('div', 'okm-irow');
  const choose = el('button', 'pt-btn', 'Choose…');
  choose.type = 'button';
  choose.addEventListener('click', async () => {
    const d = draft; // an async pick must never leak into a newer draft
    try {
      const res = await deps.chooseIdentity();
      if (!res || res.canceled || !entry.id) return;
      if (draft !== d || currentEntry() !== entry) return;
      entry.identityFile = cleanIdentityFile(res.path); // store re-sanitizes on save
      path.value = entry.identityFile;
      okmError('');
    } catch (err) { okmError(`Identity file: ${err.message}`); }
  });
  const clear = el('button', 'pt-btn', 'Clear');
  clear.type = 'button';
  clear.addEventListener('click', () => { entry.identityFile = ''; path.value = ''; });
  acts.append(choose, clear);
  krow.append(path, acts);
  table.appendChild(krow);
  pk.appendChild(table);
  right.appendChild(pk);
  right.appendChild(el('div', 'quiet okm-note', SSH_NOTE));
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
    rows.push({ name, proto, kind, fp, endpoint });
  }
  return rows;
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
    const kinds = new Set(picked.map((r) => r.kind));
    bulkSel.innerHTML = '';
    const none = el('option', null, 'None'); none.value = '';
    bulkSel.appendChild(none);
    if (kinds.size === 1) {
      for (const e of draft.entries.filter((e2) => e2.kind === [...kinds][0])) {
        const o = el('option', null, e.name); o.value = e.id;
        bulkSel.appendChild(o);
      }
    }
    bulkSel.disabled = picked.length === 0 || kinds.size > 1;
    bulkBtn.disabled = picked.length === 0;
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
      for (const e of draft.entries.filter((e2) => e2.kind === row.kind)) {
        const o = el('option', null, e.name); o.value = e.id;
        sel.appendChild(o);
      }
      const bound = findBinding(draft, row.fp);
      sel.value = bound || '';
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
  };
  const bulkApply = () => {
    const picked = checkedRows();
    if (picked.length === 0) { okmError('Select one or more sessions first.'); return; }
    const kinds = new Set(picked.map((r) => r.kind));
    if (kinds.size > 1) { okmError('Selected sessions need different OneKey kinds — assign them separately.'); return; }
    const id = bulkSel.value;
    const entry = id ? draft.entries.find((e) => e.id === id) : null;
    if (entry && entry.kind !== [...kinds][0]) { okmError('That OneKey kind does not match the selected sessions.'); return; }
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
  updateToolbarState();
}

export function openManager(opener) {
  const dlg = $('onekey-manager');
  if (dlg.open) return; // already open — no duplicate draft/showModal
  managerOpener = opener || document.activeElement;
  draft = structuredClone(loadOneKeys());
  draft.version = ONEKEYS_VERSION;
  selectedId = null;
  sessionFilter = ''; sessionChecked = new Set();
  okmError('');
  dlg.showModal();
  openPage('ssh');
  $('okm-add').focus();
}

async function onAdd() {
  if (draft.entries.length >= MAX_ENTRIES) {
    okmError(`OneKey limit reached (${MAX_ENTRIES}).`);
    return;
  }
  const name = await deps.promptDialog({
    title: `Add ${activePage === 'ssh' ? 'SSH' : 'Account'} OneKey`,
    okLabel: 'Add', input: true, prefill: '',
    note: 'Unique name, up to 64 characters.',
  });
  if (name === null) return;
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
    renderList(); renderEditor(); updateToolbarState();
  } catch (err) {
    okmError(err.message);
  }
}

async function onRename() {
  const entry = currentEntry();
  if (!entry) return;
  const name = await deps.promptDialog({
    title: `Rename ${entry.kind} OneKey`, okLabel: 'Rename', input: true, prefill: entry.name,
  });
  if (name === null) return;
  try {
    const clean = cleanEntryName(name);
    if (draft.entries.some((e) => e !== entry && e.kind === entry.kind
      && e.name.toLowerCase() === clean.toLowerCase())) {
      okmError(`A ${entry.kind} OneKey named "${clean}" already exists.`);
      return;
    }
    entry.name = clean;
    renderList(); renderEditor(); updateToolbarState();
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
    const cand = `${entry.name.slice(0, MAX_NAME - suffix.length)}${suffix}`;
    if (!draft.entries.some((e) => e.kind === copy.kind
      && e.name.toLowerCase() === cand.toLowerCase())) {
      copy.name = cand;
      break;
    }
  }
  draft.entries.push(copy);
  selectedId = copy.id;
  renderList(); renderEditor(); updateToolbarState();
}

function onRemove() {
  const entry = currentEntry();
  if (!entry) return;
  draft.entries = draft.entries.filter((e) => e.id !== entry.id);
  draft.bindings = draft.bindings.filter((b) => b.entryId !== entry.id);
  selectedId = null;
  openPage(activePage);
}

function onOk() {
  const err = validateDraft();
  if (err) { okmError(`OneKeys not saved: ${err}`); return; }
  if (saveOneKeys(draft)) {
    closeManager();
    deps.setStatus('OneKeys saved.');
    if (deps.onSaved) deps.onSaved();
  } else {
    okmError('Could not persist OneKeys (storage unavailable).');
  }
}

export function closeManager() {
  const dlg = $('onekey-manager');
  if (dlg.open) dlg.close();
  draft = null;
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
  $('okm-cancel').addEventListener('click', closeManager);
  $('okm-close')?.addEventListener('click', closeManager);
  $('onekey-manager').addEventListener('cancel', () => { /* Escape == Cancel */ closeManager(); });
  $('onekey-manager').addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    e.preventDefault(); e.stopPropagation();
    closeManager();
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
