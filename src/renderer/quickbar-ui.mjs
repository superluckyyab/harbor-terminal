// Quick Bar UI — the hidden-by-default command row plus the Quick
// Commands manager dialog. Authored commands are sent to exactly the
// currently captured Sender target (one live terminal, never a broadcast);
// dangerous payloads (control codes / append Enter) get a review prompt.

import {
  QUICKBAR_STORAGE_KEY, MAX_STORE_CHARS,
  MAX_GROUPS, MAX_COMMANDS, MAX_LABEL, MAX_TEXT,
  MAX_TEMPLATE_VALUE,
  ICONS, COMMAND_SCOPES,
  sanitizeQuickBar, validateQuickBar, validateStoredQuickBar, makeGroup, makeCommand,
  commandCount, commandsForSystem, emptyQuickBar,
  parseQuickBarTemplate, validateQuickBarTemplate,
  effectiveCommandValues, resolveQuickBarCommandText, applyQuickBarCommandEdit,
  isActiveCommandHistoryEntry, formatCommandHistoryLabel,
} from './quickbar.mjs';
import { applyQuickBarAgentEdit, listQuickBarAgent, validateQuickBarAgentRequest } from './quickbar-agent.mjs';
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
  const agentAccessEl = $('qb-agent-access');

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
  let activeGroupId = null;
  let showAllGroups = false;
  let agentQuickBarAccess = false;
  let agentRequestBusy = false;
  let activeFieldDialogResolve = null;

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
      if (!activeGroupId || !store.groups.some((g) => g.id === activeGroupId)) {
        activeGroupId = store.groups[0]?.id || null;
      }
      showAllGroups = store.prefs.multi;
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

  function renderGroupMenu() {
    const host = $('qb-groups');
    host.innerHTML = '';
    const addOption = (id, label, all = false) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'qb-group-option';
      button.textContent = label;
      button.setAttribute('aria-pressed', all ? String(showAllGroups) : String(!showAllGroups && id === activeGroupId));
      button.addEventListener('click', () => {
        if (all) {
          showAllGroups = true;
        } else {
          activeGroupId = id;
          showAllGroups = false;
          groupSel.value = id;
        }
        renderBar();
        closeOptions();
      });
      host.appendChild(button);
    };
    if (store.prefs.multi) addOption(null, `${showAllGroups ? '✓ ' : ''}All groups`, true);
    for (const group of store.groups) {
      const active = !showAllGroups && group.id === activeGroupId;
      addOption(group.id, `${active ? '✓ ' : ''}${group.name}`);
    }
  }

  function renderBar() {
    if (!initialized || bar.hidden) return;
    {
      const t = target();
      lastTargetKey = t ? `${t.id}:${deps.effectiveSystem ? deps.effectiveSystem(t) : ''}` : '';
      targetEl.textContent = t ? `→ ${t.nameSpan.textContent}` : '';
    }
    const liveT = target();
    const prev = activeGroupId || groupSel.value;
    groupSel.innerHTML = '';
    for (const g of store.groups) {
      const o = document.createElement('option');
      o.value = g.id; o.textContent = g.name;
      groupSel.appendChild(o);
    }
    if (![...groupSel.options].some((o) => o.value === prev)) activeGroupId = store.groups[0]?.id || null;
    else activeGroupId = prev;
    groupSel.value = activeGroupId || '';
    const multi = store.prefs.multi && showAllGroups;
    groupSel.hidden = multi || store.groups.length < 2;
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
        let shown = cmd.text;
        try { shown = resolveQuickBarCommandText({ ...cmd, escapes: false }); } catch { /* required value not set yet */ }
        b.title = `${shown.length > 80 ? `${shown.slice(0, 80)}…` : shown}`
          + `\n(scope: ${SCOPE_LABELS[cmd.scope] || cmd.scope})`
          + '\nRight-click to edit or pick a recent version'
          + (scoped ? '' : `\nUnavailable for the target system (${sys})`);
        // aria-disabled, not disabled: a disabled button swallows the
        // right-click that opens its edit menu. sendCommand re-checks both.
        b.setAttribute('aria-disabled', String(!scoped || !liveT));
        if (!liveT) b.title += '\nNo live target — focus a terminal first.';
        b.addEventListener('click', () => { void sendCommand(cmd.id); });
        b.addEventListener('contextmenu', (e) => {
          e.preventDefault();
          e.stopPropagation();
          openCommandMenu(cmd.id, e.clientX, e.clientY);
        });
        buttonsHost.appendChild(b);
      }
    }
    // Empty groups show only the options icon — no placeholder text, and
    // the group picker/target stay hidden until a command exists.
    const empty = buttonsHost.childElementCount === 0;
    if (empty) groupSel.hidden = true;
    targetEl.hidden = empty;
    renderGroupMenu();
  }

  groupSel.addEventListener('change', () => {
    activeGroupId = groupSel.value || null;
    showAllGroups = false;
    renderBar();
  });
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
  agentAccessEl.addEventListener('change', async () => {
    const requested = agentAccessEl.checked;
    try {
      const result = await api.agentQuickBarAccess(requested);
      if (!result || result.ok !== true) throw new Error(result?.error || 'Local CLI access is unavailable');
      syncAgentAccess(result.enabled);
      setStatus(result.enabled
        ? 'dsh can read and edit Quick Commands from a terminal it controls. This choice is remembered.'
        : 'dsh Quick Commands access disabled.');
    } catch (error) {
      syncAgentAccess(agentQuickBarAccess);
      setStatus(`Quick Commands dsh access was not changed: ${errorDetail(error)}.`, true);
    }
  });
  api.onAgentQuickBarRequest?.((requestId, request) => {
    void handleAgentQuickBarRequest(requestId, request);
  });

  function syncAgentAccess(enabled) {
    agentQuickBarAccess = enabled === true;
    agentAccessEl.checked = agentQuickBarAccess;
  }

  async function handleAgentQuickBarRequest(requestId, request) {
    const reply = async (result) => {
      try { await api.agentQuickBarReply(requestId, result); } catch { /* bridge request may have expired */ }
    };
    if (!agentQuickBarAccess || isLocked()) {
      await reply({ ok: false, error: 'Quick Commands access is disabled' });
      return;
    }
    if (dlg.open || $('qb-fields-dialog').open || saving || agentRequestBusy) {
      await reply({ ok: false, error: 'Quick Commands manager is busy' });
      return;
    }
    agentRequestBusy = true;
    try {
      const cleanRequest = validateQuickBarAgentRequest(request);
      if (!initialized && !(await initialize())) throw new Error('Quick Commands are not available');
      if (!agentQuickBarAccess || isLocked() || dlg.open || $('qb-fields-dialog').open || saving) {
        throw new Error('Quick Commands access changed before the request could be applied');
      }
      if (cleanRequest.op === 'quick-list') {
        await reply(listQuickBarAgent(store, cleanRequest));
        return;
      }
      const edit = applyQuickBarAgentEdit(store, cleanRequest.operation);
      if (!agentQuickBarAccess || isLocked()) throw new Error('Quick Commands access was revoked');
      const saved = validateStoredQuickBar(
        await api.agentQuickBarWrite(requestId, edit.state));
      if (!agentQuickBarAccess || isLocked()) {
        reloadAfterLock = true;
        initialized = false;
        throw new Error('Quick Commands access was revoked before the update completed');
      }
      store = saved;
      if (!store.groups.some((group) => group.id === activeGroupId)) {
        activeGroupId = store.groups[0]?.id || null;
      }
      renderBar();
      await reply({ ok: true, result: edit.result, commandCount: commandCount(store) });
    } catch (error) {
      await reply({ ok: false, error: errorDetail(error) });
    } finally {
      agentRequestBusy = false;
    }
  }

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

  function validSendTarget(t) {
    return !isLocked() && t && !t.disposed && !t.exited && t.sessionReady && t.kind !== 'tunnel'
      && !t.localMode && !t.readOnly;
  }

  function closeFieldDialog(result = null) {
    const fieldDlg = $('qb-fields-dialog');
    if (!fieldDlg.open) return;
    const resolve = activeFieldDialogResolve;
    activeFieldDialogResolve = null;
    fieldDlg.close();
    resolve?.(result);
  }

  // Right-click menu: recent versions first, a divider, then Edit.
  function openCommandMenu(id, x, y) {
    const cmd = findCommand(id);
    if (!cmd || isLocked()) return;
    const items = (cmd.history || []).map((entry) => ({
      label: `${isActiveCommandHistoryEntry(cmd, entry) ? '✓ ' : ''}${formatCommandHistoryLabel(cmd, entry)}`,
      action: () => { void saveCommandEdit(id, entry); },
    }));
    if (items.length) items.push('sep');
    items.push({ label: 'Edit Command…', action: () => { void editCommand(id); } });
    deps.showMenu?.(x, y, items);
  }

  function editBlocked() {
    if (isLocked()) return true;
    if (!saving && !agentRequestBusy && !dlg.open && !$('qb-fields-dialog').open) return false;
    setStatus('Quick Commands are busy. Try again in a moment.', true);
    return true;
  }

  async function editCommand(id) {
    const cmd = findCommand(id);
    if (!cmd || editBlocked()) return;
    const edit = await showCommandEditor(cmd);
    if (edit) await saveCommandEdit(id, edit);
  }

  async function saveCommandEdit(id, edit) {
    if (editBlocked()) return;
    saving = true;
    try {
      const next = JSON.parse(JSON.stringify(store));
      const group = next.groups.find((g) => g.commands.some((c) => c.id === id));
      if (!group) throw new Error('the command no longer exists');
      const index = group.commands.findIndex((c) => c.id === id);
      group.commands[index] = applyQuickBarCommandEdit(group.commands[index], edit);
      const clean = validateStoredQuickBar(next);
      savePromise = Promise.resolve().then(() => api.writeQuickBar(clean));
      const saved = validateStoredQuickBar(await savePromise);
      if (isLocked()) {
        reloadAfterLock = true;
        initialized = false;
        return;
      }
      store = saved;
      renderBar();
      setStatus(`Updated "${group.commands[index].label}". Click it to send.`);
    } catch (error) {
      setStatus(`Quick Command was not changed: ${errorDetail(error)}.`, true);
    } finally {
      saving = false;
      savePromise = null;
    }
  }

  // Resolves to { values } for template fields, { text } otherwise, or null.
  function showCommandEditor(cmd) {
    const fields = cmd.template ? parseQuickBarTemplate(cmd.text) : [];
    const current = effectiveCommandValues(cmd);
    const fieldDlg = $('qb-fields-dialog');
    const fieldsHost = $('qbf-fields');
    const preview = $('qbf-preview');
    const warning = $('qbf-warning');
    $('qbf-target').textContent = `${cmd.label} — saving does not send.`;
    const error = $('qbf-error');
    const send = $('qbf-send');
    const inputs = new Map();
    fieldsHost.innerHTML = '';
    error.textContent = '';
    warning.hidden = true;
    send.disabled = false;
    const addInput = (name, tag, value, maxLength, required) => {
      const label = document.createElement('label');
      label.className = 'qbf-field';
      const caption = document.createElement('span');
      caption.textContent = `${name}${required ? ' *' : ''}`;
      const input = document.createElement(tag);
      if (tag === 'input') input.type = 'text';
      input.maxLength = maxLength;
      input.value = value;
      input.required = required;
      input.spellcheck = false;
      input.setAttribute('aria-label', name);
      label.appendChild(caption);
      label.appendChild(input);
      fieldsHost.appendChild(label);
      inputs.set(name, input);
    };
    for (const field of fields) {
      addInput(field.name, 'input', current[field.name], MAX_TEMPLATE_VALUE, field.required);
    }
    if (!fields.length) addInput('Command', 'textarea', cmd.text, MAX_TEXT, false);

    return new Promise((resolve) => {
      let settled = false;
      const cleanup = () => {
        send.removeEventListener('click', onSend);
        $('qbf-cancel').removeEventListener('click', onCancel);
        $('qbf-close').removeEventListener('click', onCancel);
        fieldDlg.removeEventListener('cancel', onCancelEvent);
        inputs.forEach((input) => {
          input.removeEventListener('input', updatePreview);
          input.value = '';
        });
        fieldDlg.removeEventListener('close', onClose);
        preview.value = '';
      };
      const finish = (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        activeFieldDialogResolve = null;
        if (fieldDlg.open) fieldDlg.close();
        resolve(value);
      };
      const readEdit = () => (fields.length
        ? { values: Object.fromEntries([...inputs].map(([name, input]) => [name, input.value])) }
        : { text: inputs.get('Command').value });
      let validEdit = null;
      const updatePreview = () => {
        try {
          const edit = readEdit();
          const text = resolveQuickBarCommandText(applyQuickBarCommandEdit(cmd, edit));
          const payload = text + (cmd.appendEnter ? '\r' : '');
          validEdit = edit;
          preview.value = JSON.stringify(payload);
          error.textContent = '';
          error.hidden = true;
          warning.hidden = !needsSendReview(payload);
          send.disabled = false;
        } catch (e) {
          validEdit = null;
          preview.value = '';
          error.textContent = e.message;
          error.hidden = false;
          warning.hidden = true;
          send.disabled = true;
        }
      };
      const onSend = () => {
        updatePreview();
        if (validEdit) finish(validEdit);
      };
      const onCancel = () => finish(null);
      const onCancelEvent = (event) => { event.preventDefault(); onCancel(); };
      const onClose = () => { if (!settled) finish(null); };
      activeFieldDialogResolve = finish;
      send.addEventListener('click', onSend);
      $('qbf-cancel').addEventListener('click', onCancel);
      $('qbf-close').addEventListener('click', onCancel);
      fieldDlg.addEventListener('cancel', onCancelEvent);
      fieldDlg.addEventListener('close', onClose);
      inputs.forEach((input) => input.addEventListener('input', updatePreview));
      updatePreview();
      fieldDlg.showModal();
      inputs.values().next().value?.focus();
    });
  }

  async function sendCommand(id) {
    const cmd = findCommand(id);
    if (!cmd) return;
    const t = target();
    if (!validSendTarget(t)) {
      setStatus('Quick Bar: focus a live terminal first — commands go to the Sender target.', true);
      return;
    }
    if (!scopeOk(cmd)) {
      setStatus(`Quick Bar: "${cmd.label}" is scoped to ${SCOPE_LABELS[cmd.scope] || cmd.scope}.`, true);
      return;
    }
    let text;
    try {
      text = resolveQuickBarCommandText(cmd);
    } catch (err) {
      setStatus(`Quick Bar: ${err.message} — right-click "${cmd.label}" to edit it.`, true);
      return;
    }
    if (text.length > MAX_TEXT) {
      setStatus(`Quick Bar: resolved command must be at most ${MAX_TEXT} characters.`, true);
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
      // Re-check scope after the review dialog — the target's system could
      // have changed underneath the open prompt.
      if (!scopeOk(cmd)) {
        setStatus(`Quick Bar: "${cmd.label}" is now out of scope — nothing sent.`, true);
        return;
      }
    }
    const pinned = target();
    if (!validSendTarget(pinned) || pinned !== t) {
      setStatus('Quick Bar: target changed or closed — nothing sent.', true);
      return;
    }
    if (!scopeOk(cmd)) {
      setStatus(`Quick Bar: "${cmd.label}" is now out of scope — nothing sent.`, true);
      return;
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
    $('qbm-template').checked = c ? c.template : false;
    $('qbm-scope').value = c ? c.scope : 'any';
    const dis = !c;
    for (const id of ['qbm-label', 'qbm-icon', 'qbm-text', 'qbm-type', 'qbm-template', 'qbm-field-insert', 'qbm-scope']) {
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
    const { text, template, escapes } = c;
    c.label = $('qbm-label').value;
    c.icon = $('qbm-icon').value;
    c.text = $('qbm-text').value;
    const typ = $('qbm-type').value;
    c.escapes = typ.startsWith('send');
    c.appendEnter = typ.endsWith('-enter');
    c.template = $('qbm-template').checked;
    c.scope = $('qbm-scope').value;
    // Saved values and versions only fit the definition they came from.
    if (c.template !== template || c.escapes !== escapes || (c.template && c.text !== text)) {
      delete c.currentValues;
      delete c.history;
    } else if (!c.appendEnter && c.history) {
      c.history = c.history.filter((entry) => entry.values || entry.text.trim());
    }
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
        if (c.template) {
          try { validateQuickBarTemplate(c.text, c.escapes); }
          catch (e2) { throw new Error(`"${c.label}": ${e2.message}`); }
        } else if (c.escapes && c.text) {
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
    if (agentRequestBusy) {
      setStatus('dsh is updating Quick Commands. Try again in a moment.', true);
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
        const wasMulti = store.prefs.multi;
        store = saved;
        if (wasMulti !== store.prefs.multi) showAllGroups = store.prefs.multi;
        if (!store.groups.some((g) => g.id === activeGroupId)) activeGroupId = store.groups[0]?.id || null;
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
  $('qbm-template').addEventListener('change', commitEditor);
  for (const id of ['qbm-icon', 'qbm-type', 'qbm-scope']) {
    $(id).addEventListener('change', commitEditor);
  }
  $('qbm-field-insert').addEventListener('click', async () => {
    if (!draft || !currentCommand()) return;
    const editor = $('qbm-text');
    const selected = editor.value.slice(editor.selectionStart, editor.selectionEnd);
    if (selected.length > MAX_TEMPLATE_VALUE || selected.includes('\x00')) {
      err(`Selected default must be at most ${MAX_TEMPLATE_VALUE} characters without NUL.`);
      return;
    }
    const generation = managerGeneration;
    const name = await promptDialog({
      title: 'Insert Editable Field',
      note: selected ? 'The selected text becomes the field default.' : 'Enter a name for the required field.',
      input: true,
      prefill: 'field',
      maxLength: 64,
      okLabel: 'Insert',
    });
    if (name === null || generation !== managerGeneration || !dlg.open || isLocked()) return;
    const fieldName = name.trim();
    if (!/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(fieldName)) {
      err('Field name must start with a letter or underscore and contain only letters, numbers, _ or -.');
      return;
    }
    if (selected.includes('\r') || selected.includes('\n')) {
      err('Field defaults must be a single line.');
      return;
    }
    if (selected.includes('}}') || selected.includes('{{')) {
      err('Selected default cannot contain {{ or }}.');
      return;
    }
    const marker = selected ? `{{${fieldName}=${selected}}}` : `{{${fieldName}}}`;
    const selectionStart = editor.selectionStart;
    const selectionEnd = editor.selectionEnd;
    const suffix = editor.value.slice(selectionEnd);
    const nextText = editor.value.slice(0, selectionStart) + marker + suffix;
    if (nextText.length > MAX_TEXT) { err(`Command text must be at most ${MAX_TEXT} characters.`); return; }
    $('qbm-template').checked = true;
    editor.value = nextText;
    const cursor = selectionStart + marker.length;
    editor.setSelectionRange(cursor, cursor);
    commitEditor();
    editor.focus();
  });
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
    syncAgentAccess,
    suspend() {
      suspended = true;
      initGeneration += 1;
      managerGeneration += 1;
      syncAgentAccess(false);
      closeFieldDialog(null);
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
