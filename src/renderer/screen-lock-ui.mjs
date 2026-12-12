// Screen Lock UI: a single dedicated fullscreen <dialog> with exclusive
// panels (options / setup / unlock / change). Main owns all state and
// verification — this renders authoritative revisions and submits explicit
// intent; there is no renderer-side unlock path.

export function initScreenLockUI({ $, api, onLocked, onUnlocked = () => {}, onReady, setStatus }) {
  const dlg = $('screen-lock');
  const optionsPanel = $('lock-panel-options');
  const setupPanel = $('lock-panel-setup');
  const unlockPanel = $('lock-panel-unlock');
  const changePanel = $('lock-panel-change');
  const optLock = $('lock-opt-lock');
  const optChange = $('lock-opt-change');
  const optCancel = $('lock-opt-cancel');
  const status = $('lock-status');
  const setupNew = $('lock-setup-new');
  const setupConfirm = $('lock-setup-confirm');
  const setupGo = $('lock-setup-go');
  const setupCancel = $('lock-setup-cancel');
  const unlockPw = $('lock-unlock-pw');
  const unlockGo = $('lock-unlock-go');
  const chgCur = $('lock-chg-current');
  const chgNew = $('lock-chg-new');
  const chgConfirm = $('lock-chg-confirm');
  const chgGo = $('lock-chg-go');
  const chgCancel = $('lock-chg-cancel');
  const changeTitle = $('lock-change-title');

  let lastRevision = -1;
  let curState = null;
  let busy = false;
  let ready = false;

  const panels = [optionsPanel, setupPanel, unlockPanel, changePanel];
  const fields = [setupNew, setupConfirm, unlockPw, chgCur, chgNew, chgConfirm];
  function show(panel) {
    for (const p of panels) p.hidden = p !== panel;
    dlg.setAttribute('aria-labelledby',
      panel === unlockPanel ? 'lock-unlock-title'
        : panel === setupPanel ? 'lock-setup-title'
          : panel === changePanel ? 'lock-change-title' : 'lock-options-title');
  }
  function say(msg) { status.textContent = msg || ''; }
  function clearFields() { for (const f of fields) f.value = ''; }
  function setBusy(value) {
    busy = value;
    for (const b of [optLock, optChange, optCancel, setupGo, setupCancel,
      unlockGo, chgGo, chgCancel]) b.disabled = value;
  }

  function applyState(state) {
    if (!state || !Number.isInteger(state.revision) || typeof state.locked !== 'boolean') {
      throw new Error('Invalid screen lock state');
    }
    if (state.revision <= lastRevision) return;
    const wasLocked = curState && curState.locked === true;
    lastRevision = state.revision;
    curState = state;
    clearFields();
    setBusy(false);
    say('');
    document.body.classList.toggle('screen-is-locked', state.locked);
    if (state.locked) {
      if (!wasLocked) onLocked();
      show(unlockPanel);
      if (!dlg.open) dlg.showModal();
      unlockPw.focus();
    } else {
      if (dlg.open) dlg.close();
      if (!ready) { ready = true; onReady(); }
      else if (wasLocked) onUnlocked();
    }
    document.body.classList.remove('lock-loading');
  }

  // Listener BEFORE the initial fetch so no broadcast can be missed.
  const unsub = api.onLockState(applyState);

  function open() {
    if (!curState || curState.locked || busy) return;
    clearFields();
    say('');
    setBusy(false);
    show(optionsPanel);
    if (curState.unavailable) {
      optLock.disabled = true;
      optChange.disabled = true;
      say('Screen lock is unavailable — the password file could not be read.');
    } else {
      optChange.textContent = curState.configured ? 'Change Master Password' : 'Set Master Password';
    }
    if (!dlg.open) dlg.showModal();
    optLock.focus();
  }

  async function submit(action, fieldValues, stayPanel, focusField) {
    if (busy) return;
    const before = lastRevision;
    clearFields(); // cleared before the await — never re-read afterwards
    say('');
    setBusy(true);
    try {
      applyState(await api.applyLock(action, ...fieldValues));
    } catch (err) {
      if (lastRevision !== before) return; // a real state change superseded us
      say(String(err && err.message ? err.message : err)
        .replace(/^Error invoking remote method 'lock:apply': Error: /, ''));
      if (stayPanel && dlg.open) {
        show(stayPanel);
        (focusField || fields[0]).focus();
      } else if (curState && curState.locked && dlg.open) {
        show(unlockPanel);
        unlockPw.focus();
      }
    } finally {
      if (lastRevision === before) setBusy(false);
    }
  }

  optLock.addEventListener('click', () => {
    if (!curState) return;
    if (!curState.configured) { show(setupPanel); setupNew.focus(); return; }
    void submit('lock', [], optionsPanel, optLock);
  });
  optChange.addEventListener('click', () => {
    if (!curState || curState.unavailable) return;
    if (!curState.configured) { show(setupPanel); setupNew.focus(); return; }
    changeTitle.textContent = 'Change Master Password';
    show(changePanel);
    chgCur.focus();
  });
  optCancel.addEventListener('click', () => {
    if (!curState || curState.locked || busy) return;
    clearFields();
    say('');
    dlg.close();
  });
  setupCancel.addEventListener('click', () => { clearFields(); show(optionsPanel); say(''); });
  chgCancel.addEventListener('click', () => { clearFields(); show(optionsPanel); say(''); });

  const setupSubmit = () => {
    if (setupNew.value !== setupConfirm.value) { say('Passwords do not match'); return; }
    // Confirmation is client-side only — main gets the new value alone.
    void submit('setup', [null, setupNew.value], setupPanel, setupNew);
  };
  setupGo.addEventListener('click', setupSubmit);
  const unlockSubmit = () => void submit('unlock', [unlockPw.value, undefined], unlockPanel, unlockPw);
  unlockGo.addEventListener('click', unlockSubmit);
  const chgSubmit = () => {
    if (chgNew.value !== chgConfirm.value) { say('Passwords do not match'); return; }
    void submit('change', [chgCur.value, chgNew.value], changePanel, chgCur);
  };
  chgGo.addEventListener('click', chgSubmit);
  for (const [f, fn] of [[setupConfirm, setupSubmit], [unlockPw, unlockSubmit], [chgConfirm, chgSubmit]]) {
    f.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.repeat) { e.preventDefault(); fn(); }
    });
  }

  dlg.addEventListener('cancel', (e) => {
    e.preventDefault();
    if (curState && !curState.locked && !busy) { clearFields(); say(''); dlg.close(); }
  });
  dlg.addEventListener('close', () => {
    clearFields(); // no retained text across reopen
    if (curState && curState.locked) {
      setTimeout(() => { if (curState && curState.locked && !dlg.open) dlg.showModal(); }, 0);
    }
  });

  api.lockState().then(applyState).catch(() => {
    if (lastRevision >= 0) return;
    document.body.classList.remove('lock-loading');
    document.body.classList.add('lock-error');
    if (setStatus) setStatus('Screen lock state unavailable — input is restricted');
  });

  return { open, dispose: unsub };
}
