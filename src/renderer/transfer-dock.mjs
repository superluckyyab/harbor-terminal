// File Transfer dock: shows only the latest transfer. Main owns the job;
// this mirrors bounded, sanitized transfer-state events — one row at a
// time, replaced by the next accepted transfer.

const FINAL = new Set(['done', 'failed', 'canceled']);
const PHASES = new Set(['waiting', 'running', ...FINAL]);

export function createTransferDock({ $, api, fmtBytes, setStatus, layout, onStart }) {
  const dock = $('transfer-dock');
  const list = $('transfer-jobs');
  const empty = $('transfer-empty');
  const hide = $('transfer-hide');
  let current = null; // { item, token, phase, ... } — the single visible job

  const visibility = (visible) => {
    if (dock.hidden === !visible) return;
    dock.hidden = !visible;
    layout();
  };

  // Drop a completed row so the dock reads empty again — an active row is
  // never cleared this way (View→Transfer must still show it).
  const clearFinished = (token = null) => {
    if (!current || !FINAL.has(current.phase) || (token && current.token !== token)) return false;
    current = null;
    list.replaceChildren();
    empty.hidden = false;
    visibility(false);
    return true;
  };

  const create = (m) => {
    const item = document.createElement('li');
    item.className = 'transfer-job';
    item.innerHTML = '<span class="transfer-icon" aria-hidden="true"></span>'
      + '<div class="transfer-content"><div class="transfer-line">'
      + '<span class="transfer-summary"></span><span class="transfer-target"></span></div>'
      + '<div class="transfer-track"><progress max="1"></progress><span aria-hidden="true"></span></div></div>'
      + '<div><button type="button" class="pt-btn">Cancel</button></div>';
    const job = { item, token: m.token, summary: item.querySelector('.transfer-summary'),
      target: item.querySelector('.transfer-target'), progress: item.querySelector('progress'),
      percent: item.querySelector('.transfer-track > span'), cancel: item.querySelector('button'),
      cancelPending: false, cancelable: false, since: null, phase: m.phase };
    const up = m.direction === 'upload';
    item.querySelector('.transfer-icon').textContent = up ? '\u2191' : '\u2193';
    job.progress.setAttribute('aria-label', up ? 'upload progress' : 'download progress');
    job.cancel.addEventListener('click', async (e) => {
      if (!e.isTrusted || job.cancel.disabled || FINAL.has(job.phase)) return;
      if (current !== job) return; // only the live row may start a cancel
      job.cancelPending = true;
      job.cancel.disabled = true;
      const accepted = await api.cancelSftpTransfer(job.token).catch(() => false);
      // Accepted stays disabled (the canceled event owns the row now); a
      // refused cancel re-enables only while this exact job is still live.
      if (accepted || current !== job || FINAL.has(job.phase)) return;
      job.cancelPending = false;
      job.cancel.disabled = !job.cancelable;
    });
    list.replaceChildren(item);
    empty.hidden = true;
    visibility(true);
    return job;
  };

  const clean = (value, max) => String(value ?? '').replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '').slice(0, max);
  api.onSftpTransfer((m) => {
    if (!m || document.body.matches('.screen-is-locked, .lock-error')) return;
    const text = clean(m.text, 1450);
    if (m.phase === 'notice') { setStatus(text, true); return; }
    if (!PHASES.has(m.phase) || typeof m.token !== 'string') return;
    if (m.phase === 'waiting') {
      if (current && current.token === m.token) {
        // Same token: update while still waiting, ignore a rollback once
        // the job is already running or finished.
        if (current.phase === 'waiting') render(m, text);
        return;
      }
      // A different token starts only when nothing is live or the previous
      // row already reached a final phase.
      if (!current || FINAL.has(current.phase)) {
        current = create(m);
        onStart?.();
        render(m, text);
      }
      return;
    }
    if (!current || current.token !== m.token || FINAL.has(current.phase)) return;
    render(m, text);
  });

  function render(m, text) {
    const job = current;
    if (!job) return;
    const final = FINAL.has(m.phase);
    const total = Number.isSafeInteger(m.total) && m.total >= 0 ? m.total : null;
    const bytes = Number.isSafeInteger(m.bytes) && m.bytes >= 0 ? m.bytes : 0;
    const measure = final || m.phase === 'running';
    const done = m.phase === 'done';
    const fraction = done ? 1 : total > 0 ? Math.min(bytes / total, 1) : 0;
    job.since ??= m.phase === 'running' ? performance.now() : null;
    const elapsed = job.since === null ? 0 : (performance.now() - job.since) / 1000;
    const rate = elapsed >= 0.5 ? bytes / elapsed : 0;
    const eta = rate > 0 && total > bytes ? Math.ceil((total - bytes) / rate) : null;
    let summary = text;
    if (m.phase === 'running') {
      summary += ` ${fmtBytes(bytes)}${total === null ? '' : ` / ${fmtBytes(total)}`}`;
      if (rate >= 1) summary += ` | ${fmtBytes(Math.round(rate))}/s`;
      if (eta !== null) summary += ` | ${eta}s left`;
    }
    job.item.dataset.phase = job.phase = m.phase;
    job.summary.textContent = job.summary.title = summary;
    const clock = Number.isFinite(m.startedAt)
      ? new Date(m.startedAt).toLocaleTimeString('en-GB', { hour12: false }) : '';
    const target = [m.direction === 'upload' ? 'UPLOAD' : 'DOWNLOAD', clean(m.endpoint, 512),
      clean(m.cwd, 1024), clock].filter(Boolean).join(' | ');
    job.target.textContent = job.target.title = target;
    if (measure && (total !== null || final)) job.progress.value = fraction;
    else job.progress.removeAttribute('value');
    job.percent.textContent = measure && (total !== null || done) ? `${Math.floor(fraction * 100)}%` : '';
    job.cancelable = !final && m.cancelable === true;
    job.cancel.hidden = final || !job.cancelable;
    job.cancel.disabled = job.cancelPending || job.cancel.hidden;
    empty.hidden = true;
    if (final) setStatus(text, m.phase === 'failed');
    if (done && m.direction === 'upload' && !m.warning && current === job) {
      clearFinished(job.token);
    }
  }

  hide.addEventListener('click', () => {
    // A finished row is dropped; a live transfer keeps its DOM so showing
    // the dock again (View→Transfer) still presents it — never canceled.
    clearFinished();
    visibility(false);
  });
  return {
    isBusy: () => Boolean(current && !FINAL.has(current.phase)),
    // Drop a completed row so another protocol's bar (e.g. automatic
    // ZMODEM) can take the slot — never touches an active transfer.
    dismissFinished: clearFinished,
    toggle: () => visibility(dock.hidden),
    reset: () => {
      current = null;
      list.replaceChildren();
      empty.hidden = false;
      visibility(false);
    },
  };
}
