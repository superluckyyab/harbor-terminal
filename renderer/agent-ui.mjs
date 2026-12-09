// Agent dock: lifecycle + rendering for the local Harbor Agent CLI
// bridge. All content is text-only DOM (textContent / dir=ltr <pre>)
// — this dock never executes, scrapes, or redirects on its own; its
// proposal cards are reviewed one line at a time.

const shortId = (id) => (typeof id === 'string' ? id.slice(0, 8) : '');

// Human-friendly status text; internal status values stay machine-stable.
const statusText = (s) => (s === 'delivery-unknown' ? 'Delivery unconfirmed' : s);

// A record is review-eligible only while it is the same live writable
// terminal it was proposed for — no retargeting, no busy/conflicting
// input stream, no modal or lock, and never an alternate-screen program.
function recordEligible(t, hooks) {
  return t && !t.disposed && !t.exited && t.sessionReady
    && !t.localMode && !t.readOnly
    && !t.sendTrigger && !t.syncChannel
    && !(t.accountArm && !t.accountArm.done)
    && !hooks.senderJobFor(t.id) && !hooks.modemBusy(t)
    && !hooks.anyDialogOpen() && !hooks.isLocked()
    && t.term?.buffer?.active?.type === 'normal';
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
      meta.textContent = `${p.session.title} — ${p.session.kind}${p.session.endpoint ? ` ${p.session.endpoint}` : ''} · #${shortId(p.session.id)} · ${fmtTime(p.proposedAt)}`;
      meta.title = p.session.id;
      const pre = document.createElement('pre');
      pre.className = 'agent-cmd';
      pre.dir = 'ltr';
      pre.textContent = p.command;
      const actions = document.createElement('div');
      actions.className = 'agent-actions';
      const approve = document.createElement('button');
      approve.type = 'button';
      approve.className = 'btn btn-primary agent-approve';
      approve.dataset.id = p.id;
      approve.textContent = 'Approve & send';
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
      pick.textContent = 'Show terminal';
      actions.prepend(pick);
      row.append(meta, pre, actions);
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
      hooks.setStatus('Check the pinned terminal is at an idle shell prompt before approving.');
      say('');
      render();
      return;
    }
    const btn = e.target.closest?.('.agent-approve, .agent-reject');
    if (!btn || !e.isTrusted || btn.disabled) return;
    const p = state?.proposals.find((x) => x.id === btn.dataset.id);
    if (!p) return;
    const action = btn.classList.contains('agent-approve') ? 'approve' : 'reject';
    if (action === 'approve') {
      // The approve gesture only ever releases a line to the terminal the
      // user has explicitly selected — a proposal for another tab can
      // never be implicitly approved.
      if (p.session.id !== selectedId) {
        say('Show this proposal’s pinned terminal first.', true);
        return;
      }
      const rec = hooks.findRecord(p.session.id);
      if (!recordEligible(rec, hooks)) {
        // Transient busy/modal state is a message, not a stale-disabled
        // button — the user can retry once the target is idle again.
        say('Target is busy or unavailable — check it is at an idle prompt and retry.', true);
        render();
        return;
      }
    }
    btn.disabled = true;
    void api.agentReview(p.id, action).then((r) => {
      if (r && r.ok === true) {
        const bits = [statusText(r.status)];
        if (r.reason) bits.push(`(${r.reason})`);
        hooks.setStatus(`${action === 'approve' ? 'Reviewed' : 'Rejected'}: ${bits.join(' ')}`,
          r.status !== 'sent' && r.status !== 'rejected');
        // Success clears the transient panel guidance (e.g. the idle-prompt
        // reminder left by Show terminal); failures stay in the panel.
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
