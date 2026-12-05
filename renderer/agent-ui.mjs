// Agent dock (right sidebar): lifecycle + rendering for the local Harbor
// Agent CLI bridge. All content is text-only DOM (textContent / readonly
// inputs / dir=ltr <pre>) — nothing here executes, scrapes, or redirects
// on its own; a real user approves one line at a time.

import { makeAgentHandoff } from './agent-handoff.mjs';

const GOAL_MAX = 2000;

const shortId = (id) => (typeof id === 'string' ? id.slice(0, 8) : '');

// Human-friendly status text; internal audit values stay machine-stable.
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
  const target = $('agent-target');
  const targetDesc = $('agent-target-desc');
  const focusBtn = $('agent-focus');
  const goal = $('agent-goal');
  const copyBtn = $('agent-copy');
  const cliPathEl = $('agent-cli-path');
  const connEl = $('agent-connection-file');
  const pendingEl = $('agent-pending');
  const historyEl = $('agent-history');
  const historyAll = $('agent-history-all');
  const errorEl = $('agent-error');
  const msgEl = $('agent-msg');

  let state = null;      // last agent:state snapshot (main-owned truth)
  let gen = 0;           // bumped on reset — stale async replies are dropped
  let selectedId = null; // explicit user choice only — never auto-selected
  let lastMsg = '';      // last action result — survives passive reloads

  const selectedSession = () =>
    state?.sessions?.find((s) => s.id === selectedId) ?? null;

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
    toggle.textContent = state.enabled ? 'Disable local CLI' : 'Enable local CLI';
    cliPathEl.value = state.cliPath || '';
    connEl.value = state.connectionFile || '';
    connEl.title = state.connectionFile || 'Enable the local CLI to create a connection file';

    // Target select: explicit "Choose a terminal" placeholder — nothing is
    // ever auto-selected. A closed explicit choice stays listed (marked)
    // so history filtering keeps working until the user picks something else.
    const prev = selectedId;
    target.innerHTML = '';
    const ph = document.createElement('option');
    ph.value = '';
    ph.textContent = 'Choose a terminal…';
    target.appendChild(ph);
    let found = false;
    for (const s of state.sessions) {
      const o = document.createElement('option');
      o.value = s.id;
      const ep = s.endpoint ? ` ${s.endpoint}` : '';
      o.textContent = `${s.title} (${s.kind}${ep}) · #${shortId(s.id)}${s.canPropose ? '' : ' — unavailable'}`;
      o.title = s.id;
      o.disabled = !s.canPropose && s.id !== prev;
      target.appendChild(o);
      if (s.id === prev) found = true;
    }
    if (!found && prev) {
      const o = document.createElement('option');
      o.value = prev;
      o.textContent = `(closed session) · #${shortId(prev)}`;
      o.title = prev;
      target.appendChild(o);
    }
    target.value = prev || '';

    const sel = selectedSession();
    const selRecord = sel ? hooks.findRecord(sel.id) : null;
    targetDesc.textContent = sel
      ? `${sel.title} — ${sel.kind}${sel.endpoint ? ` ${sel.endpoint}` : ''} · id ${sel.id}${selRecord ? '' : ' (not live)'}`
      : 'No terminal selected — proposals wait for your explicit choice.';
    focusBtn.disabled = !selRecord;
    copyBtn.disabled = !(state.enabled && sel && sel.canPropose && goal.value.trim());

    // Pending proposals — each shows the pinned session label, endpoint,
    // short id, times and the exact command; Approve is re-checked at click.
    pendingEl.innerHTML = '';
    const heading = document.createElement('div');
    heading.className = 'agent-subhead';
    heading.textContent = state.proposals.length
      ? `Pending proposals (${state.proposals.length})`
      : 'No pending proposals';
    pendingEl.appendChild(heading);
    for (const p of state.proposals) {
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
      const reject = document.createElement('button');
      reject.type = 'button';
      reject.className = 'btn agent-reject';
      reject.dataset.id = p.id;
      reject.textContent = 'Reject';
      actions.append(approve, reject);
      if (p.session.id !== selectedId) {
        const pick = document.createElement('button');
        pick.type = 'button';
        pick.className = 'btn agent-select';
        pick.dataset.sid = p.session.id;
        pick.textContent = 'Select target';
        actions.append(pick);
      }
      row.append(meta, pre, actions);
      pendingEl.appendChild(row);
    }

    // History: audit-backed. No target selected → everything; a selected
    // (or closed-but-explicit) target filters to it unless "all" is ticked.
    historyEl.innerHTML = '';
    const rows = state.history
      .filter((r) => !selectedId || historyAll.checked || r.session.id === selectedId);
    const h2 = document.createElement('div');
    h2.className = 'agent-subhead';
    h2.textContent = `History${!selectedId || historyAll.checked ? ' (all sessions)' : ''}`;
    historyEl.appendChild(h2);
    for (const r of rows.slice().reverse()) {
      const row = document.createElement('div');
      row.className = 'agent-hist';
      const meta = document.createElement('div');
      meta.className = 'agent-meta';
      meta.textContent = `${statusText(r.status)} · ${r.session.title} (${r.session.kind}${r.session.endpoint ? ` ${r.session.endpoint}` : ''}) · ${fmtTime(r.at)} · #${shortId(r.id)}`;
      meta.title = r.id;
      const pre = document.createElement('pre');
      pre.className = 'agent-cmd';
      pre.dir = 'ltr';
      pre.textContent = r.command;
      row.append(meta, pre);
      historyEl.appendChild(row);
    }
    if (rows.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'quiet';
      empty.textContent = 'No recorded sends yet.';
      historyEl.appendChild(empty);
    }
  }

  async function reload() {
    const g = ++gen;
    try {
      const next = await api.agentState();
      if (g !== gen) return; // a reset/lock happened underneath
      state = next;
      render();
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
        render();
      })
      .catch((err) => say(`Toggle failed: ${err && err.message ? err.message : err}`, true))
      .finally(() => { toggle.disabled = false; });
  });
  target.addEventListener('change', () => {
    selectedId = target.value || null;
    render();
  });
  focusBtn.addEventListener('click', (e) => {
    if (!e.isTrusted) return;
    const sel = selectedSession();
    if (!sel || !hooks.focusRecord(sel.id)) {
      say('Selected terminal is not available.', true);
    }
  });
  goal.addEventListener('input', () => {
    if (goal.value.length > GOAL_MAX) goal.value = goal.value.slice(0, GOAL_MAX);
    render();
  });
  copyBtn.addEventListener('click', (e) => {
    if (!e.isTrusted) return;
    const sel = selectedSession();
    if (!state?.enabled || !sel || !sel.canPropose || !goal.value.trim()) return;
    void api.copySelection(makeAgentHandoff({
      cliPath: state.cliPath,
      connectionFile: state.connectionFile,
      sessionId: sel.id,
      goal: goal.value,
    })).then(() => say('Harness instructions copied.'))
      .catch(() => say('Copy failed.', true));
  });
  pendingEl.addEventListener('click', (e) => {
    const pick = e.target.closest?.('.agent-select');
    if (pick && e.isTrusted) {
      // Explicit user selection of the pinned target — never implicit.
      selectedId = pick.dataset.sid;
      target.value = selectedId;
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
        say('Select this proposal’s pinned target first.', true);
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
        if (r.auditWarning) bits.push(`— warning: ${r.auditWarning}`);
        say(`${action === 'approve' ? 'Reviewed' : 'Rejected'}: ${bits.join(' ')}`,
          r.status !== 'sent' && r.status !== 'rejected');
      } else {
        say((r && r.error) || 'Review failed.', true);
      }
      void reload();
    }).catch((err) => {
      say(`Review failed: ${err && err.message ? err.message : err}`, true);
      void reload();
    });
  });
  historyAll.addEventListener('change', render);

  api.onAgentChanged(() => { void reload(); });
  void reload();

  return {
    reload,
    render,
    // Lock teardown: wipe goal/pending/history DOM and in-memory state —
    // the disk audit is untouched, and any in-flight reload is dropped.
    reset() {
      gen += 1;
      state = null;
      selectedId = null;
      lastMsg = '';
      goal.value = '';
      pendingEl.innerHTML = '';
      historyEl.innerHTML = '';
      msgEl.textContent = '';
      toggle.textContent = 'Enable local CLI';
      cliPathEl.value = '';
      connEl.value = '';
      errorEl.hidden = true;
    },
  };
}
