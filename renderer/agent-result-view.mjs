export function createAgentResultView(document) {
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
  let currentId = null;
  stdoutLabel.textContent = 'stdout';
  stderrLabel.textContent = 'stderr';
  body.append(status, stdoutLabel, stdout, stderrLabel, stderr);
  element.append(summary, body);

  function clear(id) {
    if (id && currentId && id !== currentId) return;
    currentId = null;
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
    if (nextId && nextId !== currentId) element.open = true;
    currentId = nextId;
    const result = payload.result && typeof payload.result === 'object' ? payload.result : null;
    element.hidden = false;
    summary.textContent = `dsh run · ${String(payload.command).slice(0, 80)} · ${String(payload.status || 'running')}`;
    status.textContent = payload.status === 'completed' && result
      ? `Exit code: ${result.exitCode ?? 'unknown'}${result.signal ? ` · signal: ${result.signal}` : ''}${result.truncated ? ' · output truncated' : ''}`
      : `Status: ${String(payload.status || 'running')}`;
    stdout.textContent = typeof result?.stdout === 'string' ? result.stdout : '';
    stderr.textContent = typeof result?.stderr === 'string' ? result.stderr : '';
  }

  clear();
  return { element, show, clear };
}
