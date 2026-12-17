export function createAgentResultView(document, { autoOpen = true } = {}) {
  const element = document.createElement('details');
  element.className = 'agent-result-view';
  element.hidden = true;
  const summary = document.createElement('summary');
  const body = document.createElement('div');
  body.className = 'agent-result-body';
  const status = document.createElement('div');
  const stdoutLabel = document.createElement('div');
  const stdout = document.createElement('pre');
  const stderrLabel = document.createElement('div');
  const stderr = document.createElement('pre');
  stdout.dir = 'ltr';
  stderr.dir = 'ltr';
  const grip = document.createElement('div');
  grip.className = 'agent-result-grip';

  let currentId = null;
  let userCollapsed = false;
  stdoutLabel.textContent = 'stdout';
  stderrLabel.textContent = 'stderr';
  body.append(status, stdoutLabel, stdout, stderrLabel, stderr);
  element.append(summary, body, grip);

  // The summary arrow collapses/expands the panel. A manual collapse is
  // remembered so new dsh messages update the summary line without
  // forcing the panel back open.
  summary.addEventListener?.('click', () => { userCollapsed = element.open; });

  // Drag the bottom edge to resize the result body.
  grip.addEventListener?.('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    grip.setPointerCapture(e.pointerId);
    const startY = e.clientY;
    const startH = body.getBoundingClientRect().height;
    const onMove = (ev) => {
      const h = Math.min(320, Math.max(40, Math.round(startH + ev.clientY - startY)));
      body.style.maxHeight = `${h}px`;
    };
    const onUp = () => {
      grip.removeEventListener('pointermove', onMove);
      grip.removeEventListener('pointerup', onUp);
      grip.removeEventListener('pointercancel', onUp);
    };
    grip.addEventListener('pointermove', onMove);
    grip.addEventListener('pointerup', onUp);
    grip.addEventListener('pointercancel', onUp);
  });

  function clear(id) {
    if (id && currentId && id !== currentId) return;
    currentId = null;
    userCollapsed = false;
    element.hidden = true;
    element.open = false;
    summary.textContent = '';
    status.textContent = '';
    stdout.textContent = '';
    stderr.textContent = '';
  }

  function show(payload) {
    if (!payload || typeof payload.command !== 'string') return;
    const nextId = payload.id || null;
    if (nextId && nextId !== currentId && autoOpen && !userCollapsed) element.open = true;
    currentId = nextId;
    const result = payload.result && typeof payload.result === 'object' ? payload.result : null;
    element.hidden = false;
    summary.textContent = `dsh run · ${String(payload.command).slice(0, 80)} · ${String(payload.status || 'running')}`;
    status.textContent = payload.status === 'completed' && result
      ? (result.exitCode === null && !result.signal
        ? `Output captured (no exit code)${result.truncated ? ' · output truncated' : ''}`
        : `Exit code: ${result.exitCode ?? 'unknown'}${result.signal ? ` · signal: ${result.signal}` : ''}${result.truncated ? ' · output truncated' : ''}`)
      : `Status: ${String(payload.status || 'running')}`;
    stdout.textContent = typeof result?.stdout === 'string' ? result.stdout : '';
    stderr.textContent = typeof result?.stderr === 'string' ? result.stderr : '';
  }

  clear();
  return { element, show, clear };
}
