// Quick Bar UI — the hidden-by-default command row plus the Quick
// Commands manager dialog. Authored commands are sent to exactly the
// currently captured Sender target (one live terminal, never a broadcast);
// dangerous payloads (control codes / append Enter) get a review prompt.

import {
  QUICKBAR_STORAGE_KEY, MAX_STORE_CHARS,
  MAX_GROUPS, MAX_COMMANDS, MAX_LABEL, MAX_TEXT,
  ICONS, COMMAND_SCOPES,
  sanitizeQuickBar, validateQuickBar, validateStoredQuickBar, makeGroup, makeCommand,
  commandCount, commandsForSystem, emptyQuickBar,
} from './quickbar.mjs';
import { interpretEscapes, needsSendReview } from './terminal-text.mjs';

const VISIBLE_KEY = 'harbor.quickbar.visible';
const SCOPE_LABELS = {
  any: 'Any system', linux: 'Linux', macos: 'macOS',
  cmd: 'Windows cmd', powershell: 'PowerShell', generic: 'Generic/other',
};

export async function initializeQuickBarStore({ read, write, storage }) {
  const disk = await read();
  if (disk !== null) return validateStoredQuickBar(disk);
  let legacy;
  try { legacy = storage ? storage.getItem(QUICKBAR_STORAGE_KEY) : null; } catch {
    throw new Error('Quick Commands legacy data could not be read');
  }
  if (legacy === null) return emptyQuickBar();
  if (typeof legacy !== 'string' || legacy.length > MAX_STORE_CHARS) {
    throw new Error('Quick Commands legacy data exceeds the size limit');
  }
  let parsed;
  try { parsed = JSON.parse(legacy); } catch {
    throw new Error('Quick Commands legacy data is not valid JSON');
  }
  const clean = validateStoredQuickBar(parsed);
  const saved = validateStoredQuickBar(await write(clean));
  try { storage.removeItem(QUICKBAR_STORAGE_KEY); } catch { /* disk is authoritative */ }
  return saved;
}

export function createQuickBar(deps) {
  const { $, setStatus, promptDialog, target, effectiveSystem, write } = deps;
  const api = deps.quickBarApi || window.harbor;
  const bar = $('quickbar');
  const groupSel = $('qb-group');
  const buttonsHost = $('qb-buttons');
  const targetEl = $('qb-target');
  const dlg = $('qb-manager');
  const errEl = $('qbm-error');

  let store = emptyQuickBar();
  let initialized = false;
  let initError = '';
  let initGeneration = 0;
  let initPromise = null;
  let draft = null;          // deep copy while the manager is open
  let draftGroup = 0;        // selected group index in draft
  let draftCmd = -1;         // selected command index in draftGroup
  let managerGeneration = 0;
  let saving = false;
  let savePromise = null;
  let reloadAfterLock = false;
  let suspended = false;

  function isLocked() {
    return suspended || (deps.isLocked ? deps.isLocked()
      : document.body.classList.contains('screen-is-locked')
        || document.body.classList.contains('lock-loading'));
  }

  function errorDetail(error) {
    return String(error && error.message ? error.message : error).slice(0, 180);
  }

  function initialize() {
    if (initialized) return Promise.resolve(true);
    if (initPromise) return initPromise;
    const generation = initGeneration;
    let pending;
    pending = initializeQuickBarStore({
      read: () => api.readQuickBar(),
      write: (state) => api.writeQuickBar(state),
      storage: (() => { try { return localStorage; } catch { return null; } })(),
    }).then((next) => {
      if (generation !== initGeneration || isLocked()) return false;
      store = next;
      initialized = true;
      initError = '';
      if (!bar.hidden) renderBar();
      return true;
    }).catch((error) => {
      if (generation === initGeneration && !isLocked()) {
        initError = errorDetail(error);
        setStatus(`Quick Commands could not be loaded: ${initError}. Open Quick Commands to retry.`, true);
      }
      return false;
    }).finally(() => {
      if (initPromise === pending) initPromise = null;
    });
    initPromise = pending;
    return pending;
  }

  // ---------- visibility ----------

  function setVisible(v, { announce = true } = {}) {
    bar.hidden = !v;
    if (!v) closeOptions();
    try { localStorage.setItem(VISIBLE_KEY, v ? '1' : '0'); } catch { /* private mode */ }
    if (v) renderBar();
    if (announce) setStatus(v ? 'Quick Bar shown.' : 'Quick Bar hidden.');
  }
  function visible() { return !bar.hidden; }

  // ---------- the bar ----------

  let lastTargetKey = null;
  function updateTarget() {
    const t = target();
    const key = t ? `${t.id}:${deps.effectiveSystem ? deps.effectiveSystem(t) : ''}` : '';
    targetEl.textContent = t ? `→ ${t.nameSpan.textContent}` : '';
    targetEl.title = 'Commands go to the terminal you last focused (the Sender target)';
    // Re-render only when the target (or its effective system scope)
    // changed — an unchanged focus hop must not rebuild the buttons
    // underneath the user or steal focus.
    if (key !== lastTargetKey) {
      lastTargetKey = key;
      if (!bar.hidden) renderBar();
    }
  }

  function orderedCommands(group) {
    const cmds = [...group.commands];
    if (store.prefs.alpha) {
      cmds.sort((a, b) => a.label.localeCompare(b.label) || a.text.localeCompare(b.text));
    }
    return cmds;
  }

  function renderBar() {
    if (!initialized || bar.hidden) return;
    {
      const t = target();
      lastTargetKey = t ? `${t.id}:${deps.effectiveSystem ? deps.effectiveSystem(t) : ''}` : '';
      targetEl.textContent = t ? `→ ${t.nameSpan.textContent}` : '';
    }
    const liveT = target();
    const prev = groupSel.value;
    groupSel.innerHTML = '';
    for (const g of store.groups) {
      const o = document.createElement('option');
      o.value = g.id; o.textContent = g.name;
      groupSel.appendChild(o);
    }
    const multi = store.prefs.multi && store.groups.length > 0;
    groupSel.hidden = multi || store.groups.length < 2;
    if (!multi) {
      if (![...groupSel.options].some((o) => o.value === prev)) {
        groupSel.value = store.groups[0] ? store.groups[0].id : '';
      } else groupSel.value = prev;
    }
    buttonsHost.innerHTML = '';
    const groups = multi ? store.groups
      : store.groups.filter((g) => g.id === groupSel.value);
    for (const g of groups) {
      if (multi && store.prefs.groupTitle) {
        const h = document.createElement('span');
        h.className = 'qb-heading';
        h.textContent = g.name;
        buttonsHost.appendChild(h);
      }
      const sys = currentSystem();
      for (const cmd of orderedCommands(g)) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'qb-cmd';
        b.dataset.cmdId = cmd.id;
        b.textContent = `${cmd.icon ? `${cmd.icon} ` : ''}${cmd.label}`;
        const scoped = cmd.scope === 'any' || cmd.scope === sys;
        b.title = `${cmd.text.length > 80 ? `${cmd.text.slice(0, 80)}…` : cmd.text}`
          + `\n(scope: ${SCOPE_LABELS[cmd.scope] || cmd.scope})`
          + (scoped ? '' : `\nUnavailable for the target system (${sys})`);
        b.disabled = !scoped || !liveT;
        if (!liveT) b.title += '\nNo live target — focus a terminal first.';
        b.addEventListener('click', () => { void sendCommand(cmd.id); });
        buttonsHost.appendChild(b);
      }
    }
    // Empty groups show only the options icon — no placeholder text, and
    // the group picker/target stay hidden until a command exists.
    const empty = buttonsHost.childElementCount === 0;
    if (empty) groupSel.hidden = true;
    targetEl.hidden = empty;
  }

  groupSel.addEventListener('change', renderBar);
  $('qb-gear').addEventListener('click', () => { closeOptions(); openManager(); });
  $('qb-hide').addEventListener('click', () => { closeOptions(); setVisible(false); });
  // The options menu closes on Escape, an outside click, or selecting an item.
  const optionsDetails = $('qb-options');
  function closeOptions() { optionsDetails.open = false; }
  document.addEventListener('pointerdown', (e) => {
    if (optionsDetails.open && !optionsDetails.contains(e.target)) closeOptions();
  }, true);
  optionsDetails.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.stopPropagation(); closeOptions(); }
  });

  // ---------- sending ----------

  function currentSystem() {
    const t = target();
    return (t && deps.effectiveSystem) ? deps.effectiveSystem(t) : 'generic';
  }

  function scopeOk(cmd) {
    const sys = currentSystem();
    return cmd.scope === 'any' || cmd.scope === sys;
  }

  function findCommand(id) {
    for (const g of store.groups) {
      const c = g.commands.find((x) => x.id === id);
      if (c) return c;
    }
    return null;
  }

  async function sendCommand(id) {
    const cmd = findCommand(id);
    if (!cmd) return;
    const t = target();
    if (!t || t.disposed || t.exited || !t.sessionReady || t.kind === 'tunnel'
      || t.localMode || t.readOnly) {
      setStatus('Quick Bar: focus a live terminal first — commands go to the Sender target.', true);
      return;
    }
    if (!scopeOk(cmd)) {
      setStatus(`Quick Bar: "${cmd.label}" is scoped to ${SCOPE_LABELS[cmd.scope] || cmd.scope}.`, true);
      return;
    }
    let text;
    try {
      text = cmd.escapes ? interpretEscapes(cmd.text) : cmd.text;
    } catch (err) {
      setStatus(`Quick Bar: ${err.message}`, true);
      return;
    }
    if (cmd.appendEnter) text += '\r';
    const targetId = t.id;
    const targetName = t.nameSpan.textContent;
    // Any payload that can submit/run (line break or control code) is
    // reviewed before it leaves the renderer.
    if (needsSendReview(text)) {
      const preview = text.length > 120 ? `${text.slice(0, 120)}…` : text;
      const go = await promptDialog({
        title: 'Send Command',
        note: `Send to ${targetName}:\n${JSON.stringify(preview)}`,
        okLabel: 'Send',
      });
      if (go === null) return;
      const now = target();
      if (!now || now !== t || now.disposed || now.exited
        || !now.sessionReady || now.localMode || now.readOnly) {
        setStatus('Quick Bar: target changed or closed — nothing sent.', true);
        return;
      }
      // Re-check scope after the review dialog — the target's system could
      // have changed underneath the open prompt.
      if (!scopeOk(cmd)) {
        setStatus(`Quick Bar: "${cmd.label}" is now out of scope — nothing sent.`, true);
        return;
      }
    }
    try {
      const ok = await (write ? write(targetId, text) : window.harbor.write(targetId, text));
      if (ok === true) {
        setStatus(`Sent "${cmd.label}" to ${targetName}.`);
      } else {
        setStatus(`Quick Bar: ${targetName} is no longer live.`, true);
      }
    } catch (err) {
      setStatus(`Quick Bar send failed: ${err.message || err}`, true);
    }
  }

  // ---------- manager dialog ----------

  function err(msg) {
    errEl.textContent = msg || '';
    errEl.hidden = !msg;
  }

  function currentGroup() { return draft ? draft.groups[draftGroup] || null : null; }
  function currentCommand() {
    const g = currentGroup();
    return g && g.commands[draftCmd] ? g.commands[draftCmd] : null;
  }

  function renderGroupPicker() {
    const sel = $('qbm-group');
    sel.innerHTML = '';
    for (const g of draft.groups) {
      const o = document.createElement('option');
      o.value = g.id; o.textContent = g.name;
      sel.appendChild(o);
    }
    const g = currentGroup();
    sel.value = g ? g.id : '';
    $('qbm-gremove').disabled = draft.groups.length <= 0;
    $('qbm-gadd').disabled = draft.groups.length >= MAX_GROUPS;
    $('qbm-gdup').disabled = !g;
    $('qbm-grename').disabled = !g;
  }

  function renderList() {
    const list = $('qbm-list');
    list.innerHTML = '';
    const multi = $('qbm-multi').checked && draft.groups.length > 1;
    const showTitle = $('qbm-gtitle').checked;
    const groups = multi ? draft.groups
      : [currentGroup()].filter(Boolean);
    for (const g of groups) {
      if (multi && showTitle) {
        const h = document.createElement('li');
        h.className = 'qbm-heading';
        h.textContent = g.name;
        list.appendChild(h);
      }
      let cmds = g.commands.map((c, i) => ({ c, i }));
      if ($('qbm-alpha').checked) {
        cmds = [...cmds].sort((a, b) => a.c.label.localeCompare(b.c.label));
      }
      for (const { c, i } of cmds) {
        const li = document.createElement('li');
        li.className = 'qbm-item';
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'qbm-item-btn';
        b.textContent = `${c.icon ? `${c.icon} ` : ''}${c.label}`;
        b.title = c.text;
        if (g === currentGroup() && i === draftCmd) li.classList.add('active');
        b.addEventListener('click', () => {
          commitEditor();
          draftGroup = draft.groups.indexOf(g);
          draftCmd = i;
          renderAll();
        });
        li.appendChild(b);
        list.appendChild(li);
      }
    }
    if (list.childElementCount === 0) {
      const li = document.createElement('li');
      li.className = 'qbm-empty quiet';
      li.textContent = 'No commands — Add creates one in the selected group.';
      list.appendChild(li);
    }
    const g = currentGroup();
    $('qbm-remove').disabled = draftCmd < 0;
    $('qbm-dup').disabled = draftCmd < 0;
    $('qbm-up').disabled = !(g && draftCmd > 0);
    $('qbm-down').disabled = !(g && draftCmd >= 0 && draftCmd < g.commands.length - 1);
    $('qbm-add').disabled = !g || commandCount(draft) >= MAX_COMMANDS;
  }

  function fillEditor() {
    const c = currentCommand();
    $('qbm-label').value = c ? c.label : '';
    $('qbm-icon').value = c ? c.icon : '';
    $('qbm-text').value = c ? c.text : '';
    $('qbm-type').value = c ? (c.escapes ? 'send' : 'literal') + (c.appendEnter ? '-enter' : '') : 'send';
    $('qbm-scope').value = c ? c.scope : 'any';
    const dis = !c;
    for (const id of ['qbm-label', 'qbm-icon', 'qbm-text', 'qbm-type', 'qbm-scope']) {
      $(id).disabled = dis;
    }
  }

  function renderAll() {
    renderGroupPicker();
    renderList();
    fillEditor();
    err('');
  }

  // Write editor fields back into the selected draft command.
  function commitEditor() {
    const c = currentCommand();
    if (!draft || !c) return;
    c.label = $('qbm-label').value;
    c.icon = $('qbm-icon').value;
    c.text = $('qbm-text').value;
    const typ = $('qbm-type').value;
    c.escapes = typ.startsWith('send');
    c.appendEnter = typ.endsWith('-enter');
    c.scope = $('qbm-scope').value;
  }

  // Friendly validation on top of the storage validator: catch the
  // common draft mistakes before the generic schema error.
  function validateDraft(d) {
    for (const g of d.groups) {
      for (const c of g.commands) {
        if (!c.label || !c.label.trim()) throw new Error('Every command needs a nonblank label.');
        if (!c.appendEnter && (!c.text || c.text.length === 0)) {
          throw new Error(`"${c.label}" has no send text — add text or enable Append Enter.`);
        }
        if (c.escapes && c.text) {
          try { interpretEscapes(c.text); }
          catch (e2) { throw new Error(`"${c.label}": ${e2.message}`); }
        }
      }
    }
  }

  async function askName(title, prefill, what, exclude = null) {
    const generation = managerGeneration;
    const v = await promptDialog({ title, input: true, prefill, okLabel: 'OK' });
    if (v === null || generation !== managerGeneration || !dlg.open || isLocked()) return null;
    const name = v.trim();
    if (!name) { err(`${what} requires a name.`); return null; }
    if (name.length > 64 || /[\x00-\x1f\x7f]/.test(name)) {
      err(`${what} name must be 1–64 printable characters.`);
      return null;
    }
    if (!draft) return null;
    if (draft.groups.some((g) => g !== exclude && g.name === name)) {
      err(`A group named "${name}" already exists.`);
      return null;
    }
    return name;
  }

  function openManager() {
    if (dlg.open) return;
    if (isLocked()) return;
    if (saving) {
      setStatus('Quick Commands are being saved. Try again in a moment.', true);
      return;
    }
    if (!initialized) {
      setStatus(initPromise ? 'Quick Commands are still loading.' : initError
        ? `Quick Commands could not be loaded: ${initError}. Retrying…`
        : 'Quick Commands are still loading.');
      if (!initPromise) void initialize();
      return;
    }
    closeOptions();
    draft = sanitizeQuickBar(JSON.parse(JSON.stringify(store)));
    draft.prefs = { ...store.prefs };
    if (draft.groups.length === 0) draft.groups.push(makeGroup('Quick'));
    draftGroup = 0;
    draftCmd = draft.groups[0] && draft.groups[0].commands.length ? 0 : -1;
    $('qbm-multi').checked = store.prefs.multi;
    $('qbm-gtitle').checked = store.prefs.groupTitle;
    $('qbm-alpha').checked = store.prefs.alpha;
    err('');
    renderAll();
    managerGeneration += 1;
    dlg.showModal();
  }

  async function closeManager(commit) {
    if (!dlg.open) return;
    if (saving) {
      if (commit || !isLocked()) return;
      reloadAfterLock = true;
      initialized = false;
    }
    if (commit) {
      commitEditor();
      draft.prefs = {
        multi: $('qbm-multi').checked,
        groupTitle: $('qbm-gtitle').checked,
        alpha: $('qbm-alpha').checked,
      };
      let clean;
      try {
        validateDraft(draft); // user-facing: label/text/escape checks
        clean = validateQuickBar(draft);
        if (JSON.stringify(clean).length > MAX_STORE_CHARS) {
          throw new Error('Quick Commands data exceeds the size limit.');
        }
      } catch (e2) {
        err(e2.message);
        return; // draft preserved so the user can fix and retry
      }
      const generation = managerGeneration;
      const controls = [...dlg.querySelectorAll('button, input, select, textarea')];
      const disabled = controls.map((control) => control.disabled);
      saving = true;
      err('');
      dlg.setAttribute('aria-busy', 'true');
      for (const control of controls) control.disabled = true;
      savePromise = Promise.resolve().then(() => api.writeQuickBar(clean));
      try {
        const saved = validateStoredQuickBar(await savePromise);
        if (generation !== managerGeneration || !dlg.open || isLocked()) {
          reloadAfterLock = true;
          initialized = false;
          return;
        }
        store = saved;
        renderBar();
        setStatus(`Quick Commands saved (${commandCount(store)} command(s)).`);
        managerGeneration += 1;
        draft = null;
        dlg.close();
      } catch (error) {
        if (generation !== managerGeneration || !dlg.open || isLocked()) {
          reloadAfterLock = true;
          initialized = false;
          return;
        }
        const detail = errorDetail(error);
        err(`Save failed: ${detail}`);
        setStatus(`Quick Commands could not be saved: ${detail}. Your draft is still open.`, true);
      } finally {
        saving = false;
        savePromise = null;
        dlg.removeAttribute('aria-busy');
        controls.forEach((control, i) => { control.disabled = disabled[i]; });
      }
      return;
    }
    managerGeneration += 1;
    draft = null;
    dlg.close();
  }

  $('qbm-ok').addEventListener('click', () => { void closeManager(true); });
  $('qbm-cancel').addEventListener('click', () => { void closeManager(false); });
  dlg.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.stopPropagation(); void closeManager(false); }
  });
  dlg.addEventListener('cancel', (e) => {
    e.preventDefault();
    if (!saving) void closeManager(false);
  });
  for (const id of ['qbm-multi', 'qbm-gtitle', 'qbm-alpha']) {
    $(id).addEventListener('change', renderList);
  }
  $('qbm-group').addEventListener('change', () => {
    if (!draft) return;
    commitEditor();
    const i = draft.groups.findIndex((g) => g.id === $('qbm-group').value);
    if (i >= 0) { draftGroup = i; draftCmd = -1; }
    renderAll();
  });
  $('qbm-gadd').addEventListener('click', async () => {
    const name = await askName('New Group', '', 'Group');
    if (name === null || !draft) return;
    if (draft.groups.length >= MAX_GROUPS) { err(`At most ${MAX_GROUPS} groups.`); return; }
    draft.groups.push(makeGroup(name));
    draftGroup = draft.groups.length - 1;
    draftCmd = -1;
    renderAll();
  });
  $('qbm-grename').addEventListener('click', async () => {
    if (!draft) return;
    commitEditor();
    const d = draft; const g = currentGroup();
    const name = await askName('Rename Group', g ? g.name : '', 'Group', g);
    if (draft === d && name !== null && g && draft.groups.includes(g)) {
      g.name = name;
      renderAll();
    }
  });
  $('qbm-gdup').addEventListener('click', async () => {
    const g = currentGroup();
    if (!g) return;
    const name = await askName('Duplicate Group', `${g.name} copy`, 'Group');
    if (name === null || !draft) return;
    if (draft.groups.length >= MAX_GROUPS) { err(`At most ${MAX_GROUPS} groups.`); return; }
    if (commandCount(draft) + g.commands.length > MAX_COMMANDS) {
      err(`At most ${MAX_COMMANDS} commands total.`);
      return;
    }
    const copy = makeGroup(name);
    copy.commands = g.commands.map((c) => makeCommand({ ...c, id: null }));
    draft.groups.push(copy);
    draftGroup = draft.groups.length - 1;
    renderAll();
  });
  $('qbm-gremove').addEventListener('click', () => {
    if (!draft || !currentGroup()) return;
    draft.groups.splice(draftGroup, 1);
    draftGroup = Math.min(draftGroup, draft.groups.length - 1);
    draftCmd = -1;
    renderAll();
  });
  $('qbm-add').addEventListener('click', () => {
    if (!draft) return;
    const g = currentGroup();
    if (!g || commandCount(draft) >= MAX_COMMANDS) return;
    commitEditor();
    g.commands.push(makeCommand({ label: 'Untitled', text: '', escapes: true }));
    draftCmd = g.commands.length - 1;
    renderAll();
    $('qbm-label').focus();
  });
  $('qbm-remove').addEventListener('click', () => {
    if (!draft) return;
    const g = currentGroup();
    if (!g || draftCmd < 0) return;
    g.commands.splice(draftCmd, 1);
    draftCmd = Math.min(draftCmd, g.commands.length - 1);
    renderAll();
  });
  $('qbm-dup').addEventListener('click', () => {
    if (!draft) return;
    const g = currentGroup();
    const c = currentCommand();
    if (!g || !c || commandCount(draft) >= MAX_COMMANDS) return;
    g.commands.splice(draftCmd + 1, 0, makeCommand({ ...c, id: null, label: `${c.label} copy`.slice(0, MAX_LABEL) }));
    draftCmd += 1;
    renderAll();
  });
  $('qbm-up').addEventListener('click', () => {
    if (!draft) return;
    const g = currentGroup();
    if (!g || draftCmd <= 0) return;
    commitEditor();
    [g.commands[draftCmd - 1], g.commands[draftCmd]] = [g.commands[draftCmd], g.commands[draftCmd - 1]];
    draftCmd -= 1;
    renderAll();
  });
  $('qbm-down').addEventListener('click', () => {
    if (!draft) return;
    const g = currentGroup();
    if (!g || draftCmd < 0 || draftCmd >= g.commands.length - 1) return;
    commitEditor();
    [g.commands[draftCmd], g.commands[draftCmd + 1]] = [g.commands[draftCmd + 1], g.commands[draftCmd]];
    draftCmd += 1;
    renderAll();
  });

  // Editor inputs mutate the draft immediately (still discardable via Cancel
  // because draft is a copy).
  for (const id of ['qbm-label', 'qbm-text']) {
    $(id).addEventListener('input', commitEditor);
  }
  for (const id of ['qbm-icon', 'qbm-type', 'qbm-scope']) {
    $(id).addEventListener('change', commitEditor);
  }
  // populate fixed option sets
  {
    const iconSel = $('qbm-icon');
    for (const ic of ICONS) {
      const o = document.createElement('option');
      o.value = ic; o.textContent = ic === '' ? '(none)' : ic;
      iconSel.appendChild(o);
    }
    const scopeSel = $('qbm-scope');
    for (const sc of COMMAND_SCOPES) {
      const o = document.createElement('option');
      o.value = sc; o.textContent = SCOPE_LABELS[sc];
      scopeSel.appendChild(o);
    }
  }

  return {
    setVisible,
    visible,
    openManager,
    closeManager: (commit = false) => closeManager(commit),
    renderBar,
    updateTarget,
    reload: initialize,
    suspend() {
      suspended = true;
      initGeneration += 1;
      managerGeneration += 1;
      if (saving) {
        reloadAfterLock = true;
        initialized = false;
      }
      if (dlg.open) void closeManager(false);
    },
    async resume() {
      suspended = false;
      await Promise.resolve();
      if (isLocked()) return false;
      if (savePromise) await savePromise.catch(() => {});
      if (initPromise) await initPromise;
      if (isLocked()) return false;
      if (reloadAfterLock) {
        reloadAfterLock = false;
        initialized = false;
      }
      return initialize();
    },
    store() { return store; },
    loaded() { return initialized; },
    commandsFor(system) { return commandsForSystem(store, system); },
    maxText: MAX_TEXT,
    storageKey: QUICKBAR_STORAGE_KEY,
  };
}
