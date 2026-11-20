'use strict';

import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';

const tabsEl = document.getElementById('tabs');
const areaEl = document.getElementById('terminal-area');
const statusEl = document.getElementById('status');
const hostInput = document.getElementById('host');
const userInput = document.getElementById('user');
const portInput = document.getElementById('port');
const btnLocal = document.getElementById('btn-local');

const tabs = new Map(); // id -> record
let activeId = null;

function setStatus(message, isError = false) {
  statusEl.textContent = message;
  statusEl.classList.toggle('error', isError);
}

function selectTab(id) {
  const t = tabs.get(id);
  if (!t || t.disposed) return;
  activeId = id;
  for (const [tid, other] of tabs) {
    other.tabBtn.setAttribute('aria-selected', String(tid === id));
    other.pane.classList.toggle('active', tid === id);
  }
  requestAnimationFrame(() => {
    if (t.disposed || activeId !== id) return;
    try {
      t.fit.fit();
      t.term.focus();
    } catch { /* disposed mid-frame */ }
  });
}

function disposeTab(id) {
  const t = tabs.get(id);
  if (!t || t.disposed) return;
  t.disposed = true;
  for (const fn of t.cleanupFns) {
    try { fn(); } catch { /* noop */ }
  }
  t.resizeObserver.disconnect();
  t.term.dispose();
  t.li.remove();
  t.pane.remove();
  tabs.delete(id);
  if (activeId === id) {
    activeId = null;
    const next = tabs.keys().next().value;
    if (next !== undefined) selectTab(next);
  }
}

async function createTab(request, title) {
  const id = crypto.randomUUID().replace(/-/g, '');

  const pane = document.createElement('div');
  pane.className = 'pane';
  pane.dataset.sessionId = id;
  areaEl.appendChild(pane);

  const li = document.createElement('li');
  li.className = 'tab-item';
  const tabBtn = document.createElement('button');
  tabBtn.type = 'button';
  tabBtn.className = 'tab';
  tabBtn.setAttribute('role', 'tab');
  tabBtn.setAttribute('aria-selected', 'false');
  const nameSpan = document.createElement('span');
  nameSpan.textContent = title;
  tabBtn.appendChild(nameSpan);
  const closeBtn = document.createElement('button');
  closeBtn.className = 'close';
  closeBtn.type = 'button';
  closeBtn.setAttribute('aria-label', `Close ${title}`);
  closeBtn.textContent = '×';
  li.append(tabBtn, closeBtn);
  tabsEl.appendChild(li);

  const term = new Terminal({
    fontFamily: 'ui-monospace, "SF Mono", Menlo, Consolas, monospace',
    fontSize: 13,
    cursorBlink: true,
    theme: { background: '#0f1419' },
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.open(pane);

  const record = {
    term, fit, pane, li, tabBtn, nameSpan, title,
    disposed: false, exited: false, sessionReady: false,
    cleanupFns: [], resizeObserver: null,
  };
  tabs.set(id, record);

  // Listeners installed before create resolves so no initial output is lost.
  record.cleanupFns.push(
    window.harbor.onData(id, (data) => {
      if (!record.disposed) term.write(data);
    }),
    window.harbor.onExit(id, (exitCode, signal) => {
      if (record.disposed) return;
      record.exited = true;
      record.sessionReady = false;
      console.info('[harbor-terminal] session exit', id, exitCode);
      term.write(`\r\n\x1b[90m[process exited: code ${exitCode}${signal ? `, signal ${signal}` : ''}]\x1b[0m\r\n`);
      setStatus(`${title} exited (${exitCode}).`);
      nameSpan.textContent = `${title} (exited)`;
    }),
  );

  term.onData((data) => {
    if (!record.disposed && record.sessionReady) {
      window.harbor.write(id, data).catch(() => {});
    }
  });
  term.onResize(({ cols, rows }) => {
    if (!record.disposed && record.sessionReady) {
      window.harbor.resize(id, cols, rows).catch(() => {});
    }
  });

  record.resizeObserver = new ResizeObserver(() => {
    if (record.disposed || activeId !== id) return;
    try { fit.fit(); } catch { /* disposed */ }
  });
  record.resizeObserver.observe(pane);

  const doClose = () => {
    window.harbor.close(id).catch(() => {});
    disposeTab(id);
  };
  closeBtn.addEventListener('click', (e) => { e.stopPropagation(); doClose(); });
  tabBtn.addEventListener('click', () => selectTab(id));

  try {
    const result = await window.harbor.createSession(id, request);
    if (record.disposed) {
      window.harbor.close(id).catch(() => {});
      return;
    }
    if (!record.exited) {
      record.sessionReady = true;
      nameSpan.textContent = result.label || title;
      setStatus(
        result.kind === 'ssh'
          ? `SSH session to ${result.label || title} started (awaiting login).`
          : `${result.label || title} started.`
      );
    } else {
      // Process exited before create acked; leave exit state intact.
      window.harbor.close(id).catch(() => {});
    }
    selectTab(id);
    requestAnimationFrame(() => {
      if (record.disposed || activeId !== id) return;
      try {
        fit.fit();
        if (record.sessionReady) window.harbor.resize(id, term.cols, term.rows).catch(() => {});
      } catch { /* disposed mid-frame */ }
    });
  } catch (err) {
    setStatus(`Failed to start ${title}: ${err.message || err}`, true);
    window.harbor.close(id).catch(() => {});
    disposeTab(id);
  }
}

btnLocal.addEventListener('click', () => {
  createTab({ type: 'local' }, 'local');
});

document.getElementById('connect-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const host = hostInput.value.trim();
  const user = userInput.value.trim();
  const port = portInput.value.trim();
  if (!host) {
    setStatus('Enter a host for SSH.', true);
    hostInput.focus();
    return;
  }
  const request = { type: 'ssh', host };
  if (user) request.user = user;
  if (port) request.port = port;
  createTab(request, host);
});

// Start on a local tab.
createTab({ type: 'local' }, 'local');
