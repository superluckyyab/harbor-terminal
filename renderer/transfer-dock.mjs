// SFTP Transfer dock: one bounded history of main-driven transfer-state
// events. Main owns the job; this only renders bounded, sanitized fields.

const MAX_JOBS = 20;
const FINAL = new Set(['done', 'failed', 'canceled']);
const PHASES = new Set(['waiting', 'running', ...FINAL]);

export function createTransferDock({ $, api, fmtBytes, setStatus, layout, refreshFiler }) {
  const dock = $('transfer-dock');
  const list = $('transfer-jobs');
  const empty = $('transfer-empty');
  const clear = $('transfer-clear');
  const jobs = new Map();
  const refreshControls = () => {
    empty.hidden = jobs.size > 0;
    clear.disabled = !Array.from(jobs.values()).some((j) => FINAL.has(j.phase));
  };
  const visibility = (visible) => {
    if (dock.hidden === !visible) return;
    dock.hidden = !visible;
    layout();
  };
  const create = (m) => {
    const item = document.createElement('li');
    item.className = 'transfer-job';
    item.innerHTML = '<span class="transfer-icon" aria-hidden="true"></span>'
      + '<div class="transfer-content"><div class="transfer-line">'
      + '<span class="transfer-summary"></span><span class="transfer-target"></span></div>'
      + '<div class="transfer-track"><progress max="1"></progress><span aria-hidden="true"></span></div></div>'
      + '<div><button type="button" class="pt-btn">Cancel</button></div>';
    const job = { item, summary: item.querySelector('.transfer-summary'),
      target: item.querySelector('.transfer-target'), progress: item.querySelector('progress'),
      percent: item.querySelector('.transfer-track > span'), cancel: item.querySelector('button'),
      cancelPending: false, cancelable: false, since: null, phase: m.phase };
    const up = m.direction === 'upload';
    item.querySelector('.transfer-icon').textContent = up ? '\u2191' : '\u2193';
    job.progress.setAttribute('aria-label', up ? 'SFTP upload progress' : 'SFTP download progress');
    job.cancel.addEventListener('click', async (e) => {
      if (!e.isTrusted || job.cancel.disabled || FINAL.has(job.phase)) return;
      job.cancelPending = job.cancel.disabled = true;
      if (await api.cancelSftpTransfer(m.token).catch(() => false)) return;
      job.cancelPending = false;
      if (jobs.get(m.token) === job && !FINAL.has(job.phase) && job.cancelable) {
        job.cancel.disabled = false;
      }
    });
    jobs.set(m.token, job);
    list.prepend(item);
    if (jobs.size > MAX_JOBS) {
      for (const [token, old] of jobs) {
        if (!FINAL.has(old.phase)) continue;
        jobs.delete(token);
        old.item.remove();
        break;
      }
    }
    list.scrollTop = 0;
    visibility(true);
    return job;
  };
  const clean = (value, max) => String(value ?? '').replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '').slice(0, max);
  api.onSftpTransfer((m) => {
    if (!m || document.body.matches('.screen-is-locked, .lock-error')) return;
    const text = clean(m.text, 1450);
    if (m.phase === 'notice') { setStatus(text, true); return; }
    if (!PHASES.has(m.phase) || typeof m.token !== 'string') return;
    const job = jobs.get(m.token) ?? (m.phase === 'waiting' ? create(m) : null);
    if (!job || FINAL.has(job.phase)) return;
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
    refreshControls();
    if (final) setStatus(text, m.phase === 'failed');
    if (done && m.refreshFiler === true) refreshFiler(m);
  });
  clear.addEventListener('click', () => {
    for (const [token, job] of jobs) {
      if (!FINAL.has(job.phase)) continue;
      jobs.delete(token);
      job.item.remove();
    }
    refreshControls();
  });
  $('transfer-hide').addEventListener('click', () => visibility(false));
  return {
    toggle: () => visibility(dock.hidden),
    reset: () => { jobs.clear(); list.replaceChildren(); refreshControls(); visibility(false); },
  };
}
