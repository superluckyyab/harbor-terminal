'use strict';

// Agent control: main-owned state for the local CLI bridge.
// The bridge transports proposals, scoped status, and direct command execution
// for built-in SSH connections explicitly authorized at creation. Other commands
// still require review inside Harbor. This module is dependency-injected
// (sessions accessor, writer, clock, notifier) so every rule is unit-testable
// without Electron, a PTY, or a real socket.

const crypto = require('node:crypto');
const { MAX_CAPTURE_BYTES } = require('./result.cjs');

const PROPOSE_MAX_BYTES = 4096;          // exact command, UTF-8
const PENDING_MAX = 24;
const EXPIRY_MS = 10 * 60 * 1000;
const FINISHED_MAX = 64;
const TITLE_MAX = 64;
const SYNC_MAX_ROWS = 32;
const RESULT_MAX_RUNNING = 4;
const RESULT_TIMEOUT_MS = 30_000;
const RESULT_TTL_MS = 5 * 60 * 1000;
const RESULT_RECEIPT_RE = /^[A-Za-z0-9_-]{32}$/;

// Printable one-line commands only: no C0/C1 controls, no format/bidi
// characters, no line/paragraph separators, no unpaired surrogates.
const BAD_LINE = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;

function validCommand(text) {
  return typeof text === 'string' && text.isWellFormed()
    && /\S/.test(text) // nonblank; interior whitespace is preserved verbatim
    && Buffer.byteLength(text, 'utf8') <= PROPOSE_MAX_BYTES
    && !BAD_LINE.test(text);
}

function boundedResult(value) {
  if (!value || typeof value !== 'object') return null;
  let left = MAX_CAPTURE_BYTES;
  let truncated = value.truncated === true;
  const text = (field) => {
    const bytes = Buffer.from(typeof value[field] === 'string' ? value[field] : '', 'utf8');
    const kept = bytes.subarray(0, left);
    left -= kept.length;
    if (kept.length < bytes.length) truncated = true;
    return new TextDecoder('utf-8').decode(kept);
  };
  const stdout = text('stdout');
  const stderr = text('stderr');
  const exitCode = Number.isSafeInteger(value.exitCode) ? value.exitCode : null;
  const signal = typeof value.signal === 'string' && /^[A-Z0-9]{1,16}$/.test(value.signal)
    ? value.signal : null;
  return { stdout, stderr, exitCode, signal, truncated };
}

function receiptMatches(expected, actual) {
  if (typeof expected !== 'string' || typeof actual !== 'string'
      || !RESULT_RECEIPT_RE.test(expected) || !RESULT_RECEIPT_RE.test(actual)) return false;
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(actual));
}

function sanitizeTitle(title) {
  if (typeof title !== 'string' || !title.isWellFormed()) return null;
  return title.trim() && title.length <= TITLE_MAX && !BAD_LINE.test(title) ? title : null;
}

// user@host:port with IPv6 bracketed, matching sshEndpoint() in main.
function remoteEndpoint(remote) {
  if (!remote || typeof remote.host !== 'string' || remote.host.length === 0) return '';
  const host = remote.host.includes(':') ? `[${remote.host}]` : remote.host;
  const port = Number.isInteger(remote.port) ? remote.port : Number(remote.port);
  const suffix = Number.isInteger(port) && port > 0 && port <= 65535 ? `:${port}` : '';
  return `${remote.user ? `${remote.user}@` : ''}${host}${suffix}`;
}

// Sessions with a takeover-capable result executor. Built-in SSH keeps its
// historical implicit kind; local PowerShell and Serial are marked explicitly
// by main after resolving the trusted transport — never by renderer state.
function controlKind(entry) {
  if (entry?.kind === 'ssh' && entry.builtinSsh === true) return 'ssh';
  if (entry?.kind === 'logs' && entry.agentControl === 'logs') return 'logs';
  if (entry?.kind === 'local' && entry.agentControl === 'powershell') return 'powershell';
  if (entry?.kind === 'serial' && entry.agentControl === 'serial') return 'serial';
  return null;
}

// Can this exact main session entry accept an agent line right now?
// `ready` comes from the renderer sync snapshot (live, shell up);
// `locked` from the caller. Only local/tmux, authorized serial transports, and
// authenticated built-in SSH in UTF-8 — never OpenSSH pre-login, raw sockets,
// SFTP, tunnels, or a session whose wire is owned by a modem/auto-Z transfer.
function entryCanPropose(entry, { ready, locked }) {
  if (!entry || locked || ready !== true) return false;
  if (entry.modem) return false;
  if (entry.encoding && entry.encoding !== 'utf8') return false;
  if (entry.kind === 'local' || entry.kind === 'tmux') return true;
  if (entry.kind === 'ssh' && entry.builtinSsh === true && !entry.sshStarting) return true;
  if (entry.kind === 'serial' && entry.agentControl === 'serial') return true;
  return false;
}

function createAgentControl({
  getEntry,          // (id) -> live main session entry | undefined
  entries,           // () -> iterable of [id, entry]
  locked = () => false,
  writeLine,         // (entry, `${command}\r`, sessionId) -> true | false | throws
  canInspect = () => false, // main-owned grant: exact live controllable entry
  getUpload = () => null,   // main-owned live upload display snapshot
  runResult = null,         // (exact entry, abort signal) -> bounded result
  quickBarAccess = () => false,
  quickBarRequest = () => ({ ok: false, error: 'Quick Commands access is unavailable' }),
  highlightAccess = () => false,
  highlightRequest = () => ({ ok: false, error: 'Highlight rule access is unavailable' }),
  logOpen = () => ({ ok: false, error: 'Log Viewer is unavailable' }),
  logApps = (entry) => entry.logSession?.state?.().apps || [],
  logFilter = (entry, filter) => filter === undefined
    ? { ok: true, filter: entry.logSession?.state?.().filter || {} }
    : entry.logSession?.setFilter?.(filter) || { ok: false, error: 'Log Viewer is unavailable' },
  logPause = (entry, paused) => entry.logSession?.setPaused?.(paused) || { ok: false, error: 'Log Viewer is unavailable' },
  logRead = (entry, query) => entry.logSession?.query?.(query) || [],
  logNotes = () => ({ ok: false, error: 'Log notes are unavailable' }),
  logNotesEdit = () => ({ ok: false, error: 'Log notes are unavailable' }),
  onResult = () => {},
  now = () => Date.now(),
  expiryMs = EXPIRY_MS,
  resultTimeoutMs = RESULT_TIMEOUT_MS,
  resultTtlMs = RESULT_TTL_MS,
  onChanged = () => {},
}) {
  const pending = new Map();   // id -> proposal {…, entry, status, timer}
  const finished = [];         // bounded ring of terminal statuses
  const running = new Map();   // result proposals only; max RESULT_MAX_RUNNING
  const active = new Map();    // unresolved runner promises, including timed-out ones
  const synced = new Map();    // sessionId -> {title, ready} from renderer
  let syncSig = '[]';

  const iso = () => new Date(now()).toISOString();

  // Immutable public row for one proposal.
  const publicRow = (p) => ({
    id: p.id, session: { ...p.session }, command: p.command,
    proposedAt: p.proposedAt, expiresAt: p.expiresAt, status: p.status,
    resultOnly: p.resultOnly === true,
  });

  const clearResultMaterial = (r) => {
    clearTimeout(r.resultTimer);
    r.resultTimer = null;
    r.receipt = null;
    r.result = null;
    if (r.resultOnly) r.entry = null;
  };
  const publishResultClear = (r) => {
    if (!r?.resultOnly || !r.entry) return;
    try { onResult(r.sessionId, { id: r.id, clear: true }, r.entry); } catch { /* gone */ }
  };
  const rememberFinished = (r) => {
    finished.push(r);
    if (finished.length > FINISHED_MAX) {
      const removed = finished.splice(0, finished.length - FINISHED_MAX);
      for (const old of removed) {
        publishResultClear(old);
        clearResultMaterial(old);
      }
    }
    onChanged();
  };
  const finishResultProposal = (p, status) => {
    clearTimeout(p.timer);
    pending.delete(p.id);
    const record = {
      id: p.id, sessionId: p.session.id, status,
      entry: p.entry, receipt: p.receipt, result: null,
      resultOnly: true,
      resultExpiresAt: now() + resultTtlMs,
    };
    p.receipt = null;
    record.resultTimer = setTimeout(() => {
      publishResultClear(record);
      clearResultMaterial(record);
    }, resultTtlMs);
    record.resultTimer.unref?.();
    rememberFinished(record);
    return { ok: true, id: p.id, sessionId: p.session.id, status };
  };

  const finish = (p, status) => {
    if (p.resultOnly) return finishResultProposal(p, status);
    clearTimeout(p.timer);
    pending.delete(p.id);
    p.status = status;
    rememberFinished({ id: p.id, sessionId: p.session.id, status });
    return { ok: true, id: p.id, sessionId: p.session.id, status };
  };

  // A pending proposal dies at its deadline whether or not the timer has
  // fired yet — clock truth over timer lag.
  const livePending = (id) => {
    const p = pending.get(id);
    if (p && now() >= Date.parse(p.expiresAt)) { finish(p, 'expired'); return null; }
    return p;
  };

  const rowFor = (id, entry) => {
    const sync = synced.get(id);
    const ready = sync ? sync.ready === true : false;
    // Bad/missing renderer titles fall back to the trusted main descriptor
    // (label or endpoint), never to a half-cleaned string.
    const title = (sync && sync.title)
      || sanitizeTitle(entry.label)
      || remoteEndpoint(entry.remote)
      || id;
    const kind = controlKind(entry);
    const endpoint = entry.remote
      ? remoteEndpoint(entry.remote)
      : (entry.kind === 'serial'
        ? (sanitizeTitle(entry.serialEndpoint) || sanitizeTitle(entry.label) || '')
        : '');
    const canPropose = entryCanPropose(entry, { ready, locked: locked() });
    const canProposeResult = canPropose && (kind === 'ssh' || kind === 'powershell')
      && typeof runResult === 'function';
    const granted = inspectable(entry);
    return {
      id,
      title,
      kind: typeof entry.kind === 'string' ? entry.kind : '',
      endpoint,
      ready,
      canPropose,
      canProposeResult,
      canInspect: granted,
      canExec: granted && canPropose,
      takeover: granted,
      canRun: granted && entry.sshStarting !== true
        && kind !== null && kind !== 'logs' && typeof runResult === 'function'
        && (kind !== 'serial' || canPropose),
      ...(entry.kind === 'logs' && typeof entry.sourceId === 'string' ? { sourceId: entry.sourceId } : {}),
    };
  };

  // Whitelist projection for a live upload display: phase + safe counters
  // only — strings, paths, tokens, and errors never cross the bridge.
  function projectUpload(display) {
    if (!display || typeof display !== 'object') return null;
    const phase = display.phase === 'waiting' || display.phase === 'running'
      ? display.phase : null;
    if (!phase) return null;
    const int = (v, dflt) => Number.isSafeInteger(v) && v >= 0 ? v : dflt;
    return {
      phase,
      bytes: int(display.bytes, 0),
      totalBytes: int(display.total, null),
    };
  }

  // Connection grant: exact live controllable entry, unlocked, and the
  // main-side epoch grant — never a renderer synced flag. It scopes both
  // metadata inspection and, when the shell is writable, direct execution.
  function inspectable(entry) {
    return !locked() && controlKind(entry) !== null
      && canInspect(entry) === true;
  }

  async function handleLogOperation(req) {
    const shapes = {
      'log-open': ['v', 'token', 'op', 'sessionId'],
      'log-apps': ['v', 'token', 'op', 'sessionId'],
      'log-filter': ['v', 'token', 'op', 'sessionId', 'filter'],
      'log-pause': ['v', 'token', 'op', 'sessionId', 'paused'],
      'log-read': ['v', 'token', 'op', 'sessionId', 'query'],
      'log-notes': ['v', 'token', 'op', 'sessionId', 'set'],
      'log-notes-edit': ['v', 'token', 'op', 'sessionId', 'operation'],
    };
    const allowed = shapes[req.op];
    if (!allowed || Object.keys(req).some((key) => !allowed.includes(key))) {
      return { ok: false, error: 'unsupported operation' };
    }
    if (typeof req.sessionId !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(req.sessionId)) {
      return { ok: false, error: 'invalid session id' };
    }
    const entry = getEntry(req.sessionId);
    if (!entry || getEntry(req.sessionId) !== entry || !inspectable(entry)) {
      return { ok: false, error: 'session needs a live takeover for Log Viewer access' };
    }
    if (req.op === 'log-open') {
      if (controlKind(entry) !== 'ssh' || !rowFor(req.sessionId, entry).canRun) {
        return { ok: false, error: 'log-open requires a takeover-enabled built-in SSH session' };
      }
    } else if (entry.kind !== 'logs' || !entry.logSession) {
      return { ok: false, error: 'operation requires a live Log Viewer session' };
    }
    if (req.op === 'log-filter' && req.filter !== undefined
        && (!req.filter || typeof req.filter !== 'object' || Array.isArray(req.filter))) {
      return { ok: false, error: 'filter must be an object' };
    }
    if (req.op === 'log-pause' && typeof req.paused !== 'boolean') {
      return { ok: false, error: 'paused must be a boolean' };
    }
    if (req.op === 'log-read' && req.query !== undefined
        && (!req.query || typeof req.query !== 'object' || Array.isArray(req.query))) {
      return { ok: false, error: 'query must be an object' };
    }
    if (req.op === 'log-notes' && req.set !== undefined
        && (typeof req.set !== 'string' || req.set.length > 48)) {
      return { ok: false, error: 'invalid note set name' };
    }
    if (req.op === 'log-notes-edit'
        && (!req.operation || typeof req.operation !== 'object' || Array.isArray(req.operation))) {
      return { ok: false, error: 'operation must be an object' };
    }
    let result;
    try {
      switch (req.op) {
        case 'log-open': result = await logOpen(entry, req.sessionId); break;
        case 'log-apps': result = await logApps(entry); break;
        case 'log-filter': result = await logFilter(entry, req.filter); break;
        case 'log-pause': result = await logPause(entry, req.paused); break;
        case 'log-read': result = await logRead(entry, req.query || {}); break;
        case 'log-notes': result = await logNotes(entry, req.set); break;
        case 'log-notes-edit': result = await logNotesEdit(entry, req.operation); break;
        default: return { ok: false, error: 'unsupported operation' };
      }
    } catch (error) {
      return { ok: false, error: String(error?.message || error).slice(0, 160) };
    }
    if (getEntry(req.sessionId) !== entry || !inspectable(entry)) {
      return { ok: false, error: 'takeover revoked' };
    }
    if (result && typeof result === 'object' && !Array.isArray(result)) return result;
    return { ok: true, result };
  }

  function publishResult(run, status, result = null) {
    if (running.get(run.id) !== run) return;
    running.delete(run.id);
    clearTimeout(run.runTimer);
    const current = getEntry(run.session.id) === run.entry && !locked();
    if (!current) {
      run.controller.abort();
      publishResultClear({ resultOnly: true, id: run.id, sessionId: run.session.id, entry: run.entry });
      run.receipt = null;
      rememberFinished({ id: run.id, sessionId: run.session.id, status: 'target-closed' });
      return;
    }

    const safe = status === 'completed' ? result : null;
    const finalStatus = status === 'completed' && safe ? 'completed' : 'outcome-unknown';
    const record = {
      id: run.id, sessionId: run.session.id, status: finalStatus,
      entry: run.entry, receipt: run.receipt, result: finalStatus === 'completed' ? safe : null,
      resultOnly: true,
      resultExpiresAt: now() + resultTtlMs,
    };
    run.receipt = null;
    record.resultTimer = setTimeout(() => {
      publishResultClear(record);
      clearResultMaterial(record);
    }, resultTtlMs);
    record.resultTimer.unref?.();
    rememberFinished(record);
    try {
      onResult(run.session.id, {
        id: run.id, command: run.command, status: finalStatus,
        result: record.result,
      }, run.entry);
    } catch { /* renderer publication cannot affect the bounded result */ }
  }

  function startResult(p) {
    if (active.size >= RESULT_MAX_RUNNING
        || [...active.values()].some((r) => r.session.id === p.session.id)) {
      return { ok: false, error: 'result capacity is busy' };
    }
    clearTimeout(p.timer);
    pending.delete(p.id);
    const controller = new AbortController();
    const run = { ...p, status: 'running', controller, runTimer: null };
    p.receipt = null;
    running.set(run.id, run);
    active.set(run.id, run);
    try { onResult(run.session.id, { id: run.id, command: run.command, status: 'running', result: null }, run.entry); }
    catch { /* renderer publication cannot affect the reviewed run */ }
    onChanged();
    run.runTimer = setTimeout(() => {
      if (running.get(run.id) !== run) return;
      controller.abort();
      publishResult(run, 'outcome-unknown');
    }, resultTimeoutMs);
    run.runTimer.unref?.();
    Promise.resolve().then(() => {
      if (controller.signal.aborted) throw new Error('aborted');
      return runResult(run.entry, run.command, controller.signal);
    }).then((result) => {
      let safe = null;
      try { safe = boundedResult(result); } catch { /* malformed runner output */ }
      const isSerial = controlKind(run.entry) === 'serial';
      publishResult(run, safe
        && (isSerial || Number.isSafeInteger(safe.exitCode) || safe.signal)
        ? 'completed' : 'outcome-unknown', safe);
    }, () => publishResult(run, 'outcome-unknown')).finally(() => {
      if (active.get(run.id) === run) active.delete(run.id);
    });
    return { ok: true, id: run.id, sessionId: run.session.id, status: 'running' };
  }

  function queueProposal(sessionId, command, entry, row, resultOnly, receipt = null) {
    if (pending.size >= PENDING_MAX) return { ok: false, error: 'too many pending proposals' };
    const p = {
      id: crypto.randomUUID(),
      session: { id: row.id, title: row.title, kind: row.kind, endpoint: row.endpoint },
      command,
      proposedAt: iso(),
      expiresAt: new Date(now() + expiryMs).toISOString(),
      status: 'pending',
      entry, // exact identity — re-verified at review, never re-resolved
      resultOnly,
      receipt,
    };
    p.timer = setTimeout(() => {
      if (pending.get(p.id) === p) finish(p, 'expired');
    }, expiryMs);
    p.timer.unref?.();
    pending.set(p.id, p);
    onChanged();
    const reply = { ok: true, id: p.id, sessionId: p.session.id, status: 'pending', expiresAt: p.expiresAt };
    return resultOnly
      ? { ok: true, id: p.id, sessionId: p.session.id, status: 'pending', receipt: p.receipt }
      : reply;
  }

  return {
    // ---- external request surface (bridge dispatch target) ----
    handle(req) {
      if (!req || typeof req !== 'object') return { ok: false, error: 'bad request' };
      if (req.op === 'list') return { ok: true, sessions: this.list() };
      if (req.op === 'quick-list' || req.op === 'quick-edit') {
        const allowed = req.op === 'quick-list'
          ? ['v', 'token', 'op', 'sessionId', 'groupId', 'commandId']
          : ['v', 'token', 'op', 'sessionId', 'operation'];
        if (Object.keys(req).some((key) => !allowed.includes(key))) {
          return { ok: false, error: 'unsupported operation' };
        }
        if (quickBarAccess() !== true) {
          return { ok: false, error: 'Quick Commands access is disabled' };
        }
        const status = this.inspect(req.sessionId);
        if (!status.ok || status.connection !== 'connected') {
          return { ok: false, error: 'session needs connected takeover for Quick Commands access' };
        }
        return quickBarRequest(req);
      }
      if (req.op === 'highlight-list' || req.op === 'highlight-edit') {
        const allowed = req.op === 'highlight-list'
          ? ['v', 'token', 'op', 'sessionId', 'ruleId']
          : ['v', 'token', 'op', 'sessionId', 'operation'];
        if (Object.keys(req).some((key) => !allowed.includes(key))) {
          return { ok: false, error: 'unsupported operation' };
        }
        if (highlightAccess() !== true) {
          return { ok: false, error: 'Highlight rule access is disabled' };
        }
        const status = this.inspect(req.sessionId);
        if (!status.ok || status.connection !== 'connected') {
          return { ok: false, error: 'session needs connected takeover for Highlight rules access' };
        }
        return highlightRequest(req);
      }
      if (typeof req.op === 'string' && req.op.startsWith('log-')) {
        return handleLogOperation(req);
      }
      if (req.op === 'exec') return this.exec(req.sessionId, req.command);
      if (req.op === 'propose') return this.propose(req.sessionId, req.command);
      if (req.op === 'propose-result') {
        if (Object.keys(req).some((k) => !['v', 'token', 'op', 'sessionId', 'command'].includes(k))) {
          return { ok: false, error: 'unsupported operation' };
        }
        return this.proposeResult(req.sessionId, req.command);
      }
      if (req.op === 'result') {
        if (Object.keys(req).some((k) => !['v', 'token', 'op', 'id', 'receipt'].includes(k))) {
          return { ok: false, error: 'unsupported operation' };
        }
        return this.result(req.id, req.receipt);
      }
      if (req.op === 'status') return this.status(req.id);
      if (req.op === 'inspect') {
        // Metadata only: the request carries no command/path/extra keys.
        const keys = Object.keys(req);
        if (keys.some((k) => !['v', 'token', 'op', 'sessionId'].includes(k))) {
          return { ok: false, error: 'unsupported operation' };
        }
        return this.inspect(req.sessionId);
      }
      // 'approve' and everything else: never an external operation.
      return { ok: false, error: 'unsupported operation' };
    },

    list() {
      const out = [];
      for (const [id, entry] of entries()) {
        const { ready, ...row } = rowFor(id, entry);
        out.push(row);
      }
      return out;
    },

    exec(sessionId, command) {
      if (typeof sessionId !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(sessionId)) {
        return { ok: false, error: 'invalid session id' };
      }
      if (!validCommand(command)) {
        return { ok: false, error: 'command must be one printable line (≤4 KiB UTF-8)' };
      }
      const entry = getEntry(sessionId);
      if (!entry) return { ok: false, error: 'no such live session' };
      if (!rowFor(sessionId, entry).canExec) {
        return { ok: false, error: 'session cannot accept direct execution' };
      }
      let status;
      try {
        status = writeLine(entry, `${command}\r`, sessionId) === true ? 'sent' : 'not-sent';
      } catch {
        status = 'delivery-unknown';
      }
      return { ok: true, sessionId, status };
    },

    propose(sessionId, command) {
      if (typeof sessionId !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(sessionId)) {
        return { ok: false, error: 'invalid session id' };
      }
      if (!validCommand(command)) {
        return { ok: false, error: 'command must be one printable line (≤4 KiB UTF-8)' };
      }
      const entry = getEntry(sessionId);
      if (!entry) return { ok: false, error: 'no such live session' };
      const row = rowFor(sessionId, entry);
      if (!row.canPropose) return { ok: false, error: 'session cannot accept proposals' };
      return queueProposal(sessionId, command, entry, row, false);
    },

    proposeResult(sessionId, command) {
      if (typeof sessionId !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(sessionId)) {
        return { ok: false, error: 'invalid session id' };
      }
      const entry = getEntry(sessionId);
      if (!entry) return { ok: false, error: 'no such live session' };
      const row = rowFor(sessionId, entry);
      // Takeover active (user pressed Start on this pane): any single-line
      // command runs immediately, without per-command review.
      if (inspectable(entry) && row.canRun) {
        if (!validCommand(command)) {
          return { ok: false, error: 'command must be one printable line (<=4 KiB UTF-8)' };
        }
        const receipt = crypto.randomBytes(24).toString('base64url');
        const queued = queueProposal(sessionId, command, entry, row, true, receipt);
        if (!queued.ok) return queued;
        const p = livePending(queued.id);
        if (!p) return { ok: false, error: 'proposal expired' };
        const started = startResult(p);
        if (!started.ok) {
          clearTimeout(p.timer);
          pending.delete(p.id);
          onChanged();
          return started;
        }
        return { ok: true, id: queued.id, sessionId, status: started.status, receipt };
      }
      // No takeover: only the fixed read-only pwd diagnostic, and only
      // after explicit per-command review inside Harbor.
      if (command !== 'pwd') return { ok: false, error: 'only pwd can be proposed for a result without takeover' };
      if (!row.canProposeResult) return { ok: false, error: 'session cannot accept result proposals' };
      return queueProposal(sessionId, 'pwd', entry, row, true,
        crypto.randomBytes(24).toString('base64url'));
    },

    // Scoped read-only status: connection phase plus the live native
    // pane-drop upload counters. Never writes, never touches the terminal,
    // never returns paths, names, tokens, or raw output.
    inspect(sessionId) {
      if (typeof sessionId !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(sessionId)) {
        return { ok: false, error: 'invalid session id' };
      }
      const entry = getEntry(sessionId);
      if (!entry || !inspectable(entry)) {
        return { ok: false, error: 'session is not authorized for inspection' };
      }
      const upload = projectUpload(getUpload(entry));
      return {
        ok: true, sessionId,
        connection: entry.kind === 'logs'
          ? (entry.logSession?.exited ? 'closed'
            : entry.logSession?.state?.().source === 'reconnecting' ? 'connecting' : 'connected')
          : entry.sshStarting === true ? 'connecting' : 'connected',
        upload,
      };
    },

    status(id) {
      const p = livePending(id);
      if (p) {
        return { ok: true, id: p.id, sessionId: p.session.id, status: 'pending', expiresAt: p.expiresAt };
      }
      const run = running.get(id);
      if (run) return { ok: true, id: run.id, sessionId: run.session.id, status: 'running' };
      const f = finished.find((r) => r.id === id);
      if (f) return { ok: true, id: f.id, sessionId: f.sessionId, status: f.status };
      return { ok: false, error: 'unknown proposal' };
    },

    result(id, receipt) {
      const unavailable = { ok: false, error: 'result unavailable' };
      if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(id)) return unavailable;
      const p = livePending(id);
      if (p?.resultOnly) {
        if (!receiptMatches(p.receipt, receipt)
            || getEntry(p.session.id) !== p.entry || locked()) return unavailable;
        return { ok: true, id, sessionId: p.session.id, status: 'pending' };
      }
      const run = running.get(id);
      if (run) {
        if (!receiptMatches(run.receipt, receipt)
            || getEntry(run.session.id) !== run.entry || locked()) return unavailable;
        return { ok: true, id, sessionId: run.session.id, status: 'running' };
      }
      const f = finished.find((r) => r.id === id && r.receipt);
      if (!f) return unavailable;
      if (now() >= f.resultExpiresAt) {
        publishResultClear(f);
        clearResultMaterial(f);
        return unavailable;
      }
      if (!receiptMatches(f.receipt, receipt)) return unavailable;
      if (getEntry(f.sessionId) !== f.entry || locked()) {
        publishResultClear(f);
        clearResultMaterial(f);
        return unavailable;
      }
      const reply = { ok: true, id, sessionId: f.sessionId, status: f.status };
      if (f.status === 'completed' && f.result) reply.result = f.result;
      return reply;
    },

    // ---- renderer review route (typed IPC only, never via bridge) ----
    review(id, action) {
      const p = livePending(id);
      if (!p) {
        if (running.has(id)) return { ok: false, error: 'already running' };
        const dup = finished.find((r) => r.id === id);
        return { ok: false, error: dup ? `already ${dup.status}` : 'unknown proposal' };
      }
      if (p.dispatching) return { ok: false, error: 'review already in progress' };
      if (action === 'reject') return finish(p, 'rejected');
      if (p.resultOnly) {
        if (action !== 'approve-result') return { ok: false, error: 'wrong approval action' };
        const entry = getEntry(p.session.id);
        if (entry !== p.entry) return finish(p, 'target-closed');
        if (!rowFor(p.session.id, entry).canProposeResult) return finish(p, 'not-run');
        return startResult(p);
      }
      if (action !== 'approve') return { ok: false, error: 'unknown action' };
      // Re-verify the exact entry object and full eligibility at click
      // time — a closed/replaced/busy target can never receive the line.
      const entry = getEntry(p.session.id);
      if (entry !== p.entry) return finish(p, 'target-closed');
      const ready = synced.get(p.session.id)?.ready === true;
      if (!entryCanPropose(entry, { ready, locked: locked() })) {
        return finish(p, 'not-sent');
      }
      // Reentrancy guard: a writer that synchronously re-enters review for
      // the same proposal must not produce a second wire write.
      p.dispatching = true;
      // Instant review: eligibility checks, the single wire write and the
      // terminal status are one synchronous chain — no persistence layer.
      let status;
      try {
        status = writeLine(entry, `${p.command}\r`, p.session.id) === true ? 'sent' : 'not-sent';
      } catch {
        status = 'delivery-unknown';
      }
      return finish(p, status);
    },

    // ---- renderer sync + lifecycle ----
    // Returns true when the visible {id,title,ready} set actually changed
    // so the caller can notify the UI on real transitions only.
    syncSessions(rows) {
      const next = new Map();
      if (Array.isArray(rows)) {
        for (const r of rows.slice(0, SYNC_MAX_ROWS)) {
          if (!r || typeof r.id !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(r.id)) continue;
          next.set(r.id, { title: sanitizeTitle(r.title), ready: r.ready === true });
        }
      }
      const sig = JSON.stringify([...next]);
      const changed = sig !== syncSig;
      syncSig = sig;
      synced.clear();
      for (const [k, v] of next) synced.set(k, v);
      return changed;
    },

    dropSession(sessionId) {
      for (const [pid, p] of [...pending]) {
        if (p.session.id === sessionId) finish(p, 'target-closed');
      }
      for (const run of [...running.values()]) {
        if (run.session.id !== sessionId) continue;
        running.delete(run.id);
        clearTimeout(run.runTimer);
        run.controller.abort();
        run.receipt = null;
        publishResultClear({ resultOnly: true, id: run.id, sessionId, entry: run.entry });
        rememberFinished({ id: run.id, sessionId, status: 'target-closed' });
      }
      for (const record of finished) {
        if (record.sessionId === sessionId) {
          publishResultClear(record);
          clearResultMaterial(record);
        }
      }
    },

    // Abort in-flight result runs on a live session (e.g. when a binary modem
    // transfer takes over a serial wire) without revoking the user's takeover
    // grant for after the transfer finishes.
    abortRuns(sessionId) {
      for (const run of [...running.values()]) {
        if (run.session.id !== sessionId) continue;
        running.delete(run.id);
        clearTimeout(run.runTimer);
        run.controller.abort();
        run.receipt = null;
        publishResultClear({ resultOnly: true, id: run.id, sessionId, entry: run.entry });
        rememberFinished({ id: run.id, sessionId, status: 'canceled' });
      }
    },

    // Takeover stopped for a live session: abort in-flight result runs and
    // wipe receipt/result material so nothing more can be fetched. Send-only
    // proposal state is unaffected — their gates are re-checked per call.
    revokeGrants(sessionId) {
      for (const run of [...running.values()]) {
        if (run.session.id !== sessionId) continue;
        running.delete(run.id);
        clearTimeout(run.runTimer);
        run.controller.abort();
        run.receipt = null;
        publishResultClear({ resultOnly: true, id: run.id, sessionId, entry: run.entry });
        rememberFinished({ id: run.id, sessionId, status: 'canceled' });
      }
      for (const record of finished) {
        if (record.sessionId === sessionId) {
          publishResultClear(record);
          clearResultMaterial(record);
        }
      }
      for (const p of pending.values()) {
        if (p.session.id === sessionId && p.resultOnly) p.receipt = null;
      }
    },

    // Bridge revoked (disable/lock/destroy/quit): pending die and the
    // in-memory finished statuses go with them — nothing is persisted.
    clearPending() {
      for (const [pid, p] of [...pending]) finish(p, 'expired');
      for (const run of running.values()) {
        clearTimeout(run.runTimer);
        run.controller.abort();
        run.receipt = null;
        try { onResult(run.session.id, { id: run.id, clear: true }, run.entry); } catch { /* gone */ }
      }
      running.clear();
      for (const record of finished) {
        publishResultClear(record);
        clearResultMaterial(record);
      }
      finished.length = 0;
    },

    pendingList() {
      return [...pending.values()].map(publicRow);
    },

    destroy() {
      for (const p of pending.values()) {
        clearTimeout(p.timer);
        p.receipt = null;
      }
      pending.clear();
      for (const run of running.values()) {
        clearTimeout(run.runTimer);
        run.controller.abort();
        run.receipt = null;
        try { onResult(run.session.id, { id: run.id, clear: true }, run.entry); } catch { /* gone */ }
      }
      running.clear();
      for (const record of finished) {
        publishResultClear(record);
        clearResultMaterial(record);
      }
    },
  };
}

module.exports = {
  createAgentControl, validCommand, sanitizeTitle, remoteEndpoint, entryCanPropose, controlKind,
  PROPOSE_MAX_BYTES, PENDING_MAX, EXPIRY_MS, FINISHED_MAX, TITLE_MAX,
  RESULT_MAX_RUNNING, RESULT_TIMEOUT_MS, RESULT_TTL_MS,
};
