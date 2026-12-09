'use strict';

// Agent control: main-owned state for the local CLI bridge.
// The bridge transports proposals, scoped status, and direct command execution
// for built-in SSH connections explicitly authorized at creation. Other commands
// still require review inside Harbor. This module is dependency-injected
// (sessions accessor, writer, clock, notifier) so every rule is unit-testable
// without Electron, a PTY, or a real socket.

const crypto = require('node:crypto');

const PROPOSE_MAX_BYTES = 4096;          // exact command, UTF-8
const RUN_LIMIT = 4;                     // concurrent SSH command channels
const RUN_MAX_MS = 30_000;               // per-run ceiling incl. collection
const PENDING_MAX = 24;
const EXPIRY_MS = 10 * 60 * 1000;
const FINISHED_MAX = 64;
const TITLE_MAX = 64;
const SYNC_MAX_ROWS = 32;

// Printable one-line commands only: no C0/C1 controls, no format/bidi
// characters, no line/paragraph separators, no unpaired surrogates.
const BAD_LINE = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;

function validCommand(text) {
  return typeof text === 'string' && text.isWellFormed()
    && /\S/.test(text) // nonblank; interior whitespace is preserved verbatim
    && Buffer.byteLength(text, 'utf8') <= PROPOSE_MAX_BYTES
    && !BAD_LINE.test(text);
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

// Can this exact main session entry accept an agent line right now?
// `ready` comes from the renderer sync snapshot (live, shell up);
// `locked` from the caller. Only local/tmux and authenticated built-in
// SSH in UTF-8 — never OpenSSH pre-login, raw sockets, SFTP, tunnels, or
// a session whose wire is owned by a modem/auto-Z transfer.
function entryCanPropose(entry, { ready, locked }) {
  if (!entry || locked || ready !== true) return false;
  if (entry.modem) return false;
  if (entry.encoding && entry.encoding !== 'utf8') return false;
  if (entry.kind === 'local' || entry.kind === 'tmux') return true;
  if (entry.kind === 'ssh' && entry.builtinSsh === true && !entry.sshStarting) return true;
  return false;
}

function createAgentControl({
  getEntry,          // (id) -> live main session entry | undefined
  entries,           // () -> iterable of [id, entry]
  locked = () => false,
  writeLine,         // (entry, `${command}\r`, sessionId) -> true | false | throws
  runCommand,        // (entry, command, { signal, timeoutMs }) -> captured SSH result
  canInspect = () => false, // main-owned grant: exact live builtin-SSH entry
  getUpload = () => null,   // main-owned live upload display snapshot
  now = () => Date.now(),
  expiryMs = EXPIRY_MS,
  onChanged = () => {},
}) {
  const pending = new Map();   // id -> proposal {…, entry, status, timer}
  const finished = [];         // bounded ring of terminal statuses
  const synced = new Map();    // sessionId -> {title, ready} from renderer
  const running = new Map();   // sessionId -> AbortController for its run
  let syncSig = '[]';

  const iso = () => new Date(now()).toISOString();

  // Immutable public row for one proposal.
  const publicRow = (p) => ({
    id: p.id, session: { ...p.session }, command: p.command,
    proposedAt: p.proposedAt, expiresAt: p.expiresAt, status: p.status,
  });

  const finish = (p, status) => {
    clearTimeout(p.timer);
    pending.delete(p.id);
    p.status = status;
    finished.push({ id: p.id, sessionId: p.session.id, status });
    if (finished.length > FINISHED_MAX) finished.splice(0, finished.length - FINISHED_MAX);
    onChanged();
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
    const canPropose = entryCanPropose(entry, { ready, locked: locked() });
    const granted = inspectable(entry);
    return {
      id,
      title,
      kind: typeof entry.kind === 'string' ? entry.kind : '',
      endpoint: entry.remote ? remoteEndpoint(entry.remote) : '',
      ready,
      canPropose,
      canInspect: granted,
      canExec: granted && canPropose,
      canRun: granted && canPropose && typeof runCommand === 'function',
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

  // Connection grant: exact live builtin-SSH entry, unlocked, and the
  // main-side epoch grant — never a renderer synced flag. It scopes both
  // metadata inspection and, when the shell is writable, direct execution.
  function inspectable(entry) {
    return !locked() && entry?.kind === 'ssh' && entry.builtinSsh === true
      && canInspect(entry) === true;
  }

  return {
    // ---- external request surface (bridge dispatch target) ----
    handle(req, signal) {
      if (!req || typeof req !== 'object') return { ok: false, error: 'bad request' };
      if (req.op === 'list') return { ok: true, sessions: this.list() };
      if (req.op === 'exec') return this.exec(req.sessionId, req.command);
      if (req.op === 'run') {
        if (Object.keys(req).some((k) => !['v', 'token', 'op', 'sessionId', 'command', 'timeoutMs'].includes(k))) {
          return { ok: false, error: 'unsupported operation' };
        }
        return this.run(req.sessionId, req.command, req.timeoutMs, signal);
      }
      if (req.op === 'propose') return this.propose(req.sessionId, req.command);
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

    // Captured SSH command result on a separate exec channel of the exact
    // authorized entry — one printable line, no stdin, bounded streams,
    // at most RUN_LIMIT concurrent channels total. Authorization is
    // re-verified after the async wait: a revoked/closed/replaced session
    // never returns remote output.
    async run(sessionId, command, timeoutMs = RUN_MAX_MS, clientSignal) {
      if (typeof sessionId !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(sessionId)) {
        return { ok: false, error: 'invalid session id' };
      }
      if (!validCommand(command)) {
        return { ok: false, error: 'command must be one printable line (≤4 KiB UTF-8)' };
      }
      if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > RUN_MAX_MS) {
        return { ok: false, error: 'timeoutMs must be an integer from 100 to 30000' };
      }
      const entry = getEntry(sessionId);
      if (!entry || !rowFor(sessionId, entry).canRun) {
        return { ok: false, error: 'session cannot run SSH commands with output' };
      }
      if (running.has(sessionId) || running.size >= RUN_LIMIT) {
        return { ok: false, error: 'another SSH command is running; wait for its result' };
      }
      const controller = new AbortController();
      const signal = clientSignal ? AbortSignal.any([clientSignal, controller.signal]) : controller.signal;
      const stillAuthorized = () => !signal.aborted && getEntry(sessionId) === entry && inspectable(entry);
      const revoked = { ok: false, error: 'SSH command access was revoked or canceled; remote outcome may be unknown' };
      if (!stillAuthorized()) return revoked;
      running.set(sessionId, controller);
      try {
        const result = await runCommand(entry, command, { signal, timeoutMs });
        return stillAuthorized() ? { ok: true, sessionId, ...result } : revoked;
      } catch {
        return stillAuthorized()
          ? { ok: false, error: 'SSH exec returned no result; the remote command outcome may be unknown' }
          : revoked;
      } finally {
        running.delete(sessionId);
      }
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
      if (pending.size >= PENDING_MAX) return { ok: false, error: 'too many pending proposals' };
      const p = {
        id: crypto.randomUUID(),
        session: { id: row.id, title: row.title, kind: row.kind, endpoint: row.endpoint },
        command,
        proposedAt: iso(),
        expiresAt: new Date(now() + expiryMs).toISOString(),
        status: 'pending',
        entry, // exact identity — re-verified at review, never re-resolved
      };
      p.timer = setTimeout(() => {
        if (pending.get(p.id) === p) finish(p, 'expired');
      }, expiryMs);
      p.timer.unref?.();
      pending.set(p.id, p);
      onChanged();
      return { ok: true, id: p.id, sessionId: p.session.id, status: 'pending', expiresAt: p.expiresAt };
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
        connection: entry.sshStarting === true ? 'connecting' : 'connected',
        upload,
      };
    },

    status(id) {
      const p = livePending(id);
      if (p) {
        return { ok: true, id: p.id, sessionId: p.session.id, status: 'pending', expiresAt: p.expiresAt };
      }
      const f = finished.find((r) => r.id === id);
      if (f) return { ok: true, id: f.id, sessionId: f.sessionId, status: f.status };
      return { ok: false, error: 'unknown proposal' };
    },

    // ---- renderer review route (typed IPC only, never via bridge) ----
    review(id, action) {
      const p = livePending(id);
      if (!p) {
        const dup = finished.find((r) => r.id === id);
        return { ok: false, error: dup ? `already ${dup.status}` : 'unknown proposal' };
      }
      if (p.dispatching) return { ok: false, error: 'review already in progress' };
      if (action === 'reject') return finish(p, 'rejected');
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
      running.get(sessionId)?.abort(); // cancel its exec channel, if any
      for (const [pid, p] of [...pending]) {
        if (p.session.id === sessionId) finish(p, 'target-closed');
      }
    },

    // Bridge revoked (disable/lock/destroy/quit): pending die, in-flight
    // runs are canceled, and the in-memory finished statuses go with them
    // — nothing is persisted.
    clearPending() {
      for (const controller of running.values()) controller.abort();
      for (const [pid, p] of [...pending]) finish(p, 'expired');
      finished.length = 0;
    },

    pendingList() {
      return [...pending.values()].map(publicRow);
    },

    destroy() {
      for (const controller of running.values()) controller.abort();
      for (const p of pending.values()) clearTimeout(p.timer);
      pending.clear();
    },
  };
}

module.exports = {
  createAgentControl, validCommand, sanitizeTitle, remoteEndpoint, entryCanPropose,
  PROPOSE_MAX_BYTES, PENDING_MAX, EXPIRY_MS, FINISHED_MAX, TITLE_MAX,
};
