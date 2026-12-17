// Agent dock: lifecycle + rendering for the local Harbor Agent CLI
// bridge. All content is text-only DOM (textContent / dir=ltr <pre>)
// — this dock never executes, scrapes, or redirects on its own; its
// proposal cards are reviewed one line at a time.

const shortId = (id) => (typeof id === 'string' ? id.slice(0, 8) : '');

// Human-friendly status text; internal status values stay machine-stable.
const statusText = (s) => (s === 'delivery-unknown' ? 'Delivery unconfirmed' : s);

// A send proposal needs the same live writable terminal, with no busy or
// conflicting input stream, modal, lock, or alternate-screen program.
function recordEligible(t, hooks) {
  return t && !t.disposed && !t.exited && t.sessionReady
    && !t.localMode && !t.readOnly
    && !t.sendTrigger && !t.syncChannel
    && !(t.accountArm && !t.accountArm.done)
    && !hooks.senderJobFor(t.id) && !hooks.modemBusy(t)
    && !hooks.anyDialogOpen() && !hooks.isLocked()
    && t.term?.buffer?.active?.type === 'normal';
}

function resultRecordEligible(t, hooks) {
  return t && !t.disposed && !t.exited && t.sessionReady
    && ((t.kind === 'ssh' && t.request?.sshClient === 'builtin')
      || t.agentControl === 'powershell')
    && !hooks.anyDialogOpen() && !hooks.isLocked();
}

export function initAgentDock({ $, api, hooks }) {
  const toggle = $('agent-toggle');
  const download = $('agent-download');
  const pendingEl = $('agent-pending');
  const errorEl = $('agent-error');
  const msgEl = $('agent-msg');

  let state = null;      // last agent:state snapshot (main-owned truth)
  let gen = 0;           // bumped on reset — stale async replies are dropped
  let selectedId = null; // explicit user choice only — never auto-selected
  let lastMsg = '';      // last action result — survives passive reloads

  const fmtTime = (iso) => {
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? String(iso) : d.toLocaleString();
  };

  const say = (text, isErr = false) => {
    lastMsg = text;
    msgEl.textContent = text;
    msgEl.classList.toggle('bad', isErr);
  };

  function render() {
    if (!state) return;
    errorEl.hidden = !state.error;
    errorEl.textContent = state.error || '';
    msgEl.textContent = lastMsg; // passive reloads never wipe feedback
    toggle.textContent = state.enabled ? 'Local CLI: On' : 'Local CLI: Off';
    toggle.setAttribute('aria-checked', String(state.enabled));
    if (!state.enabled) selectedId = null;

    // Pending proposals — hidden entirely while disabled or empty; each
    // card shows the pinned session label, endpoint, short id, times and
    // the exact command; Approve is re-checked at click.
    pendingEl.hidden = !state.enabled || state.proposals.length === 0;
    pendingEl.innerHTML = '';
    if (!pendingEl.hidden) {
      const heading = document.createElement('div');
      heading.className = 'agent-subhead';
      heading.textContent = `Pending proposals (${state.proposals.length})`;
      pendingEl.appendChild(heading);
    }
    for (const p of pendingEl.hidden ? [] : state.proposals) {
      const row = document.createElement('div');
      row.className = 'agent-prop';
      const meta = document.createElement('div');
      meta.className = 'agent-meta';
      meta.textContent = `${p.session.title} — ${p.session.kind}${p.session.endpoint ? ` ${p.session.endpoint}` : ''} · ${p.resultOnly ? p.session.id : `#${shortId(p.session.id)}`} · ${fmtTime(p.proposedAt)}`;
      meta.title = p.session.id;
      const pre = document.createElement('pre');
      pre.className = 'agent-cmd';
      pre.dir = 'ltr';
      pre.textContent = p.command;
      if (p.resultOnly) {
        const disclosure = document.createElement('div');
        disclosure.className = 'agent-result-disclosure';
        disclosure.textContent = p.session.kind === 'local'
          ? 'This runs only the fixed read-only pwd diagnostic in a separate Windows PowerShell process after approval. It will not be typed into the terminal; pwd reports that process’s working directory, not the interactive pane’s cd state. Its bounded output is shown in the pinned pane and returned to the CLI.'
          : 'This runs only the fixed read-only pwd diagnostic in a separate SSH channel after approval. It will not be typed into the terminal; pwd reports that shell’s working directory (often the login home), not the interactive pane’s cd state. Its bounded output is shown in the pinned pane and returned to the CLI.';
        row.append(meta, pre, disclosure);
      } else {
        row.append(meta, pre);
      }
      const actions = document.createElement('div');
      actions.className = 'agent-actions';
      const approve = document.createElement('button');
      approve.type = 'button';
      approve.className = p.resultOnly
        ? 'btn btn-primary agent-approve-result' : 'btn btn-primary agent-approve';
      approve.dataset.id = p.id;
      approve.textContent = p.resultOnly ? 'Run & share result with CLI' : 'Approve & send';
      approve.disabled = p.session.id !== selectedId;
      const reject = document.createElement('button');
      reject.type = 'button';
      reject.className = 'btn agent-reject';
      reject.dataset.id = p.id;
      reject.textContent = 'Reject';
      actions.append(approve, reject);
      const pick = document.createElement('button');
      pick.type = 'button';
      pick.className = 'btn agent-select';
      pick.dataset.sid = p.session.id;
      pick.dataset.id = p.id;
      pick.textContent = 'Show terminal';
      actions.prepend(pick);
      row.append(actions);
      pendingEl.appendChild(row);
    }
  }

  async function reload() {
    const g = ++gen;
    try {
      const next = await api.agentState();
      if (g !== gen) return; // a reset/lock happened underneath
      state = next;
      render();
      hooks.onStateChanged?.();
    } catch { /* locked or window closing — keep last state */ }
  }

  toggle.addEventListener('click', (e) => {
    if (!e.isTrusted) return;
    toggle.disabled = true;
    const g = gen;
    void api.agentSetEnabled(!(state && state.enabled))
      .then((next) => {
        if (g !== gen) return;
        if (next && next.ok === false) { say(next.error || 'Toggle refused.', true); return; }
        state = next;
        say('');
        render();
        hooks.onStateChanged?.();
      })
      .catch((err) => say(`Toggle failed: ${err && err.message ? err.message : err}`, true))
      .finally(() => { toggle.disabled = false; });
  });
  download.addEventListener('click', async (e) => {
    if (!e.isTrusted) return;
    download.disabled = true;
    try {
      const result = await api.agentDownloadSkill();
      if (result.saved && !hooks.isLocked()) {
        hooks.setStatus('Saved the harbor-terminal skill folder.');
        say('');
      }
    } catch (err) {
      if (!hooks.isLocked()) say(`Skill download failed: ${err.message}`, true);
    } finally { download.disabled = false; }
  });
  pendingEl.addEventListener('click', (e) => {
    const pick = e.target.closest?.('.agent-select');
    if (pick && e.isTrusted) {
      // Explicit user selection of the pinned target — never implicit.
      if (!hooks.focusRecord(pick.dataset.sid)) {
        say('The pinned terminal is not available.', true);
        return;
      }
      selectedId = pick.dataset.sid;
      const selectedProposal = state?.proposals.find((p) => p.id === pick.dataset.id);
      hooks.setStatus(selectedProposal?.resultOnly
        ? (selectedProposal.session?.kind === 'local'
          ? 'The fixed pwd check runs in a separate PowerShell process; it does not use the interactive prompt.'
          : 'The fixed pwd check runs in a separate SSH shell; it does not use the interactive prompt.')
        : 'Check the pinned terminal is at an idle shell prompt before approving.');
      say('');
      render();
      return;
    }
    const btn = e.target.closest?.('.agent-approve, .agent-approve-result, .agent-reject');
    if (!btn || !e.isTrusted || btn.disabled) return;
    const p = state?.proposals.find((x) => x.id === btn.dataset.id);
    if (!p) return;
    const action = btn.classList.contains('agent-approve')
      ? 'approve' : (btn.classList.contains('agent-approve-result') ? 'approve-result' : 'reject');
    if (action !== 'reject') {
      // Approval is scoped to the explicitly selected pinned session; a
      // proposal for another tab can never be implicitly approved.
      if (p.session.id !== selectedId) {
        say('Show this proposal’s pinned terminal first.', true);
        return;
      }
      const rec = hooks.findRecord(p.session.id);
      const eligible = p.resultOnly ? resultRecordEligible(rec, hooks) : recordEligible(rec, hooks);
      if (!eligible) {
        // Transient unavailability is a message, not a stale-disabled
        // button; send proposals can be retried once the target is idle.
        say(p.resultOnly
          ? 'The pinned session is unavailable or Harbor is locked.'
          : 'Target is busy or unavailable — check it is at an idle prompt and retry.', true);
        render();
        return;
      }
    }
    btn.disabled = true;
    void api.agentReview(p.id, action).then((r) => {
      if (r && r.ok === true) {
        const bits = [statusText(r.status)];
        if (r.reason) bits.push(`(${r.reason})`);
        hooks.setStatus(`${action === 'reject' ? 'Rejected' : 'Reviewed'}: ${bits.join(' ')}`,
          r.status !== 'sent' && r.status !== 'rejected' && r.status !== 'running');
        // Success clears transient panel guidance; failures stay in the panel.
        say('');
      } else {
        say((r && r.error) || 'Review failed.', true);
      }
      void reload();
    }).catch((err) => {
      say(`Review failed: ${err && err.message ? err.message : err}`, true);
      void reload();
    });
  });
  api.onAgentChanged(() => { void reload(); });
  void reload();

  return {
    reload,
    render,
    isEnabled: () => state?.enabled === true,
    // Lock teardown: wipe pending DOM and in-memory state — nothing is
    // persisted, and any in-flight reload is dropped.
    reset() {
      gen += 1;
      state = null;
      selectedId = null;
      lastMsg = '';
      pendingEl.hidden = true;
      pendingEl.innerHTML = '';
      msgEl.textContent = '';
      toggle.textContent = 'Local CLI: Off';
      toggle.setAttribute('aria-checked', 'false');
      errorEl.hidden = true;
      hooks.onStateChanged?.();
    },
  };
}
