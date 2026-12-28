'use strict';

const { EventEmitter } = require('node:events');
const {
  buildSourceCommand, createLineSplitter, parseJournalLine, parseSyslogLine,
  parseAutoLogLine, validCustomLogCommand, sanitizeLogText,
} = require('./journal.cjs');

const MAX_ENTRIES = 20000;
const MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const MAX_OFFLINE_BYTES = 64 * 1024 * 1024;
const MAX_APPS = 512;
const MAX_RESET_ENTRIES = 10000;
const MAX_BATCH_ENTRIES = 500;
const MAX_UNACKED_BATCHES = 4;
const STATE_INTERVAL_MS = 500;
const FLUSH_INTERVAL_MS = 50;
const RETRY_DELAYS = [1000, 2000, 5000, 10000, 30000];
const LAYERS = new Set(['kernel', 'system', 'user', 'other']);

function cleanFilter(value = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).some((key) => !['layers', 'apps', 'excludeApps', 'level', 'text', 'noteText', 'marked'].includes(key))) {
    throw new Error('invalid log filter');
  }
  const cleanList = (list, field) => {
    if (list === undefined) return undefined;
    if (!Array.isArray(list) || list.length > MAX_APPS
        || list.some((item) => typeof item !== 'string' || !item || item.length > 64
          || /[\x00-\x1f\x7f]/.test(item))) {
      throw new Error(`invalid ${field}`);
    }
    return [...new Set(list)];
  };
  const filter = {};
  if (value.layers !== undefined) {
    if (!Array.isArray(value.layers) || value.layers.some((layer) => !LAYERS.has(layer))) {
      throw new Error('invalid layers');
    }
    filter.layers = [...new Set(value.layers)];
  }
  const apps = cleanList(value.apps, 'apps');
  const excludeApps = cleanList(value.excludeApps, 'excludeApps');
  if (apps !== undefined) filter.apps = apps;
  if (excludeApps !== undefined) filter.excludeApps = excludeApps;
  if (value.level !== undefined) {
    if (!Number.isInteger(value.level) || value.level < 0 || value.level > 7) throw new Error('invalid level');
    filter.level = value.level;
  }
  if (value.text !== undefined) {
    if (typeof value.text !== 'string' || value.text.length > 200
        || /[\x00-\x1f\x7f]/.test(value.text)) throw new Error('invalid text');
    filter.text = value.text;
  }
  if (value.noteText !== undefined
      && (typeof value.noteText !== 'string' || value.noteText.length > 200
        || /[\x00-\x1f\x7f]/.test(value.noteText))) {
    throw new Error('invalid noteText');
  }
  if (value.noteText) filter.noteText = value.noteText;
  if (value.marked !== undefined && typeof value.marked !== 'boolean') throw new Error('invalid marked');
  if (value.marked === true) filter.marked = true;
  return filter;
}

function entryBytes(entry) {
  return Buffer.byteLength(entry.app || '', 'utf8')
    + Buffer.byteLength(entry.unit || '', 'utf8')
    + Buffer.byteLength(entry.pid || '', 'utf8')
    + Buffer.byteLength(entry.message || '', 'utf8')
    + Buffer.byteLength(entry.cursor || '', 'utf8')
    + 128;
}

function matches(entry, filter, extendMatch = null) {
  if (filter.layers && !filter.layers.includes(entry.layer)) return false;
  if (filter.apps && !filter.apps.includes(entry.app)) return false;
  if (filter.excludeApps && filter.excludeApps.includes(entry.app)) return false;
  if (filter.level !== undefined
      && (entry.level === null ? filter.level < 7 : entry.level > filter.level)) return false;
  if (filter.text && !`${entry.app} ${entry.unit || ''} ${entry.message}`.toLocaleLowerCase()
    .includes(filter.text.toLocaleLowerCase())) return false;
  // noteText/marked are opaque to the core: the host injects annotation and
  // overlay knowledge through extendMatch.
  if (extendMatch && !extendMatch(entry, filter)) return false;
  return true;
}

function copyEntry(entry) {
  return {
    seq: entry.seq,
    time: entry.time,
    app: entry.app,
    unit: entry.unit,
    pid: entry.pid,
    level: entry.level,
    layer: entry.layer,
    message: entry.message,
    cursor: entry.cursor,
  };
}

function createLogSession({
  openExec,
  extendMatch = null,
  sourceAlive = () => true,
  now = () => Date.now(),
  lines = 2000,
  commandFor = buildSourceCommand,
  sudo = null,
  customCommand = null,
  defaultApp = '',
  offline = null,
  retryDelays = RETRY_DELAYS,
  flushInterval = FLUSH_INTERVAL_MS,
  stateInterval = STATE_INTERVAL_MS,
  onBatch = () => {},
  onState = () => {},
  onExit = () => {},
} = {}) {
  if (!offline && typeof openExec !== 'function') throw new Error('openExec is required');
  if (customCommand !== null && !validCustomLogCommand(customCommand)) {
    throw new Error('invalid custom log command');
  }
  const events = new EventEmitter();
  const entries = [];
  const cursors = new Set();
  const appRows = new Map();
  const pending = [];
  const outbound = [];
  const unacked = new Map();
  let bufferBytes = 0;
  let nextSeq = 1;
  let nextBatchId = 1;
  let generation = 0;
  let filter = {};
  let source = 'connecting';
  let status = null;
  let statusShown = false;
  let paused = false;
  let backpressured = false;
  let killed = false;
  let exited = false;
  let cursor = null;
  let reconnectCount = 0;
  let emptyCursorCloses = 0;
  let lastSeenTime = null;
  let skipThroughTime = null;
  let forceHistory = false;
  let channel = null;
  let channelAbort = null;
  let retryTimer = null;
  let flushTimer = null;
  let stateTimer = null;
  let lastStateAt = -Infinity;
  let attachGeneration = 0;
  let opening = false;
  let lineDrops = 0;
  let preferSyslog = false;

  function filterSnapshot() {
    return Object.fromEntries(Object.entries(filter).map(([key, value]) => [
      key, Array.isArray(value) ? [...value] : value,
    ]));
  }

  function emitState(force = false) {
    if (killed) return;
    const elapsed = now() - lastStateAt;
    if (!force && elapsed < stateInterval) {
      if (stateTimer) return;
      stateTimer = setTimeout(() => {
        stateTimer = null;
        emitState();
      }, Math.max(1, stateInterval - elapsed));
      stateTimer.unref?.();
      return;
    }
    lastStateAt = now();
    const snapshot = {
      source,
      status,
      paused,
      filter: filterSnapshot(),
      total: nextSeq - 1,
      buffered: entries.length,
      shown: entries.reduce((count, entry) => count + (matches(entry, filter, extendMatch) ? 1 : 0), 0),
      droppedLines: lineDrops,
      apps: [...appRows.values()].map((row) => ({ ...row })),
    };
    try { onState(snapshot); } catch { /* observer */ }
    events.emit('state', snapshot);
  }

  function setStatus(message, once = false) {
    if (once && statusShown) return;
    const clean = sanitizeLogText(message, 240).trim();
    if (!clean) return;
    status = clean;
    if (once) statusShown = true;
    emitState();
  }

  function matchingEntries(limit = MAX_RESET_ENTRIES) {
    const result = [];
    for (let i = entries.length - 1; i >= 0 && result.length < limit; i -= 1) {
      if (matches(entries[i], filter, extendMatch)) result.push(copyEntry(entries[i]));
    }
    return result.reverse();
  }

  function queueReset() {
    generation += 1;
    pending.length = 0;
    outbound.length = 0;
    const selected = matchingEntries(MAX_RESET_ENTRIES);
    for (let i = 0; i < selected.length; i += MAX_BATCH_ENTRIES) {
      outbound.push({
        generation,
        reset: i === 0,
        snapshot: true,
        entries: selected.slice(i, i + MAX_BATCH_ENTRIES),
      });
    }
    if (selected.length === 0) outbound.push({ generation, reset: true, snapshot: true, entries: [] });
    pump();
  }

  function pauseChannel() {
    if (!channel || backpressured) return;
    backpressured = true;
    try { channel.pause?.(); } catch { /* channel closed */ }
  }

  function resumeChannel() {
    if (!channel || !backpressured) return;
    backpressured = false;
    try { channel.resume?.(); } catch { /* channel closed */ }
  }

  function pump() {
    if (killed) return;
    while (outbound.length && unacked.size < MAX_UNACKED_BATCHES) {
      const item = outbound[0];
      if (paused && !item.snapshot) break;
      outbound.shift();
      if (item.generation !== generation) continue;
      const batch = { id: nextBatchId++, reset: item.reset, entries: item.entries };
      unacked.set(batch.id, batch);
      try {
        onBatch(batch);
        events.emit('batch', batch);
      } catch { /* renderer may be gone */ }
    }
    if (unacked.size >= MAX_UNACKED_BATCHES) pauseChannel();
    else resumeChannel();
  }

  function flush(final = false) {
    if (final) clearTimeout(flushTimer);
    flushTimer = null;
    if (killed || paused || pending.length === 0) return;
    do {
      const batch = pending.splice(0, MAX_BATCH_ENTRIES);
      outbound.push({ generation, reset: false, snapshot: false, entries: batch.map(copyEntry) });
      pump();
      // A one-shot reader has no next tick after exit. Respect the normal IPC window.
    } while (final && pending.length && !killed && !paused && unacked.size < MAX_UNACKED_BATCHES);
    if (!final && pending.length) scheduleFlush();
  }

  function scheduleFlush() {
    if (flushTimer || killed || paused) return;
    flushTimer = setTimeout(flush, flushInterval);
    flushTimer.unref?.();
  }

  function pushEntry(entry) {
    if (killed || (entry.cursor && cursors.has(entry.cursor))) return;
    const stored = { ...entry, seq: nextSeq++ };
    const size = entryBytes(stored);
    entries.push(stored);
    bufferBytes += size;
    if (stored.cursor) cursors.add(stored.cursor);
    while (entries.length > MAX_ENTRIES || bufferBytes > MAX_BUFFER_BYTES) {
      const removed = entries.shift();
      bufferBytes -= entryBytes(removed);
      if (removed.cursor) cursors.delete(removed.cursor);
    }
    const key = stored.app;
    let appRow = appRows.get(key);
    if (!appRow && appRows.size < MAX_APPS) {
      appRow = { app: stored.app, unit: stored.unit, layer: stored.layer, count: 0, errors: 0 };
      appRows.set(key, appRow);
    }
    if (appRow) {
      appRow.count += 1;
      if (stored.level !== null && stored.level <= 3) appRow.errors += 1;
      if (!appRow.unit && stored.unit) appRow.unit = stored.unit;
    }
    try { for (const callback of dataHandlers) callback(copyEntry(stored)); } catch { /* listener */ }
    if (matches(stored, filter, extendMatch) && !paused) {
      pending.push(stored);
      scheduleFlush();
    }
    emitState();
  }

  const dataHandlers = new Set();
  const exitHandlers = new Set();
  function finish(exitCode = null, signal = null) {
    if (exited) return;
    exited = true;
    if (flushTimer) clearTimeout(flushTimer);
    flushTimer = null;
    if (stateTimer) {
      clearTimeout(stateTimer);
      stateTimer = null;
      // A fast no-source response can otherwise be lost when the tab exits.
      emitState(true);
    }
    try { onExit(exitCode, signal); } catch { /* observer */ }
    for (const callback of exitHandlers) {
      try { callback(exitCode, signal); } catch { /* listener */ }
    }
    events.emit('exit', exitCode, signal);
  }

  function closeChannel() {
    attachGeneration += 1;
    channelAbort?.abort();
    channelAbort = null;
    const current = channel;
    channel = null;
    if (current) {
      try { current.destroy?.(); } catch { /* gone */ }
      try { current.close?.(); } catch { /* gone */ }
    }
  }

  function retry() {
    if (killed || retryTimer || !sourceAlive()) {
      if (!killed && !sourceAlive()) finish(null, null);
      return;
    }
    source = 'reconnecting';
    emitState();
    const delays = Array.isArray(retryDelays) && retryDelays.length ? retryDelays : RETRY_DELAYS;
    const delay = delays[Math.min(reconnectCount, delays.length - 1)];
    reconnectCount += 1;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void attach();
    }, delay);
    retryTimer.unref?.();
  }

  async function attach() {
    if (killed || exited || channel || opening || !sourceAlive()) {
      if (!killed && !sourceAlive()) finish(null, null);
      return;
    }
    const attempt = ++attachGeneration;
    opening = true;
    channelAbort = new AbortController();
    const abort = channelAbort;
    const forceReplay = forceHistory;
    const commandCursor = forceReplay ? null : cursor;
    const resume = nextSeq > 1 && !forceReplay;
    status = null;
    statusShown = false;
    source = 'connecting';
    emitState();
    let current;
    try {
      current = await openExec(
        customCommand !== null ? customCommand
          : sudo ? sudo.command : commandFor({ cursor: commandCursor, lines, resume, preferSyslog }),
        abort.signal,
      );
    } catch {
      if (attempt === attachGeneration) {
        opening = false;
        channelAbort = null;
      }
      if (attempt !== attachGeneration || killed) return;
      setStatus('Could not open a separate SSH channel for the log command.', true);
      if (customCommand !== null) emitState(true);
      else if (sudo) finish();
      else retry();
      return;
    }
    if (attempt !== attachGeneration) {
      try { current?.destroy?.(); } catch { /* stale channel */ }
      return;
    }
    opening = false;
    if (killed || !sourceAlive()) {
      try { current?.destroy?.(); } catch { /* source closed */ }
      if (!killed) finish(null, null);
      return;
    }
    if (forceReplay) forceHistory = false;
    channel = current;
    if (customCommand !== null) {
      source = 'command';
      emitState();
    }
    let sourceSeen = false;
    const attemptHadCursor = resume && commandCursor !== null;
    let attemptProducedEntry = false;
    let stderrBytes = 0;
    const stderrChunks = [];
    const invalidJournal = 'journalctl did not return JSON log entries.';
    const splitter = createLineSplitter({
      onLine(line) {
        if (customCommand !== null) {
          const entry = parseAutoLogLine(line, now(), { defaultApp });
          if (entry) {
            attemptProducedEntry = true;
            pushEntry(entry);
          }
          return;
        }
        if (!sourceSeen) {
          const marker = /^HARBOR-LOG-SOURCE (journal|syslog|none)$/.exec(line.trim());
          if (!marker) return;
          sourceSeen = true;
          source = marker[1];
          if (source === 'none') setStatus('No journalctl, syslog file, or logread source is available.', true);
          emitState();
          return;
        }
        if (source === 'journal') {
          const entry = parseJournalLine(line, now());
          if (entry) {
            if (skipThroughTime !== null && entry.time <= skipThroughTime) return;
            if (entry.cursor) cursor = entry.cursor;
            preferSyslog = false;
            if (status === invalidJournal) status = null;
            attemptProducedEntry = true;
            reconnectCount = 0;
            emptyCursorCloses = 0;
            lastSeenTime = Math.max(lastSeenTime ?? entry.time, entry.time);
            pushEntry(entry);
          } else if (!attemptProducedEntry && !status && line.trim() && !line.startsWith('-- ')) {
            setStatus(invalidJournal);
          }
        } else if (source === 'syslog') {
          const entry = parseSyslogLine(line, now());
          if (entry) {
            if (skipThroughTime !== null && entry.time <= skipThroughTime) return;
            attemptProducedEntry = true;
            reconnectCount = 0;
            lastSeenTime = Math.max(lastSeenTime ?? entry.time, entry.time);
            pushEntry(entry);
          }
        }
      },
    });
    let lastDropped = 0;
    const updateDrops = () => {
      if (splitter.dropped <= lastDropped) return;
      lineDrops += splitter.dropped - lastDropped;
      lastDropped = splitter.dropped;
      setStatus('Oversized log lines were dropped.', true);
      emitState();
    };
    const onStdout = (chunk) => {
      if (channel !== current || killed) return;
      splitter.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      updateDrops();
    };
    const onStderr = (chunk) => {
      if (channel !== current || killed) return;
      if (statusShown || stderrBytes >= 4096) return;
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const slice = bytes.subarray(0, 4096 - stderrBytes);
      stderrChunks.push(slice);
      stderrBytes += slice.length;
      const text = sanitizeLogText(new TextDecoder('utf-8').decode(Buffer.concat(stderrChunks)), 240).trim();
      if (text) setStatus(text, true);
    };
    const onClose = (code) => {
      if (attempt !== attachGeneration || killed || channel !== current) return;
      splitter.end();
      updateDrops();
      channel = null;
      channelAbort = null;
      if (customCommand !== null) {
        flush(true);
        if (!status) {
          status = code === 0 ? (attemptProducedEntry ? 'completed' : 'completed (no output)')
            : Number.isInteger(code) && code !== 0 ? `exited (code ${code})` : 'closed';
        }
        emitState(true);
        return;
      }
      if (sudo) {
        abort.abort();
        if (!attemptProducedEntry) {
          setStatus('The sudo log reader exited without entries. Check the selected source and sudo policy.', true);
        }
        flush(true);
        finish(Number.isInteger(code) ? code : null, null);
        return;
      }
      if (source === 'none') {
        finish(null, null);
        return;
      }
      if (source === 'journal' && nextSeq === 1 && Number.isInteger(code) && code !== 0) {
        preferSyslog = true;
      }
      if (!sourceSeen) setStatus('The SSH command closed before reporting a log source.', true);
      else if (!attemptProducedEntry) setStatus('The remote log stream closed without returning entries.', true);
      if (attemptHadCursor && !attemptProducedEntry) {
        emptyCursorCloses += 1;
        if (emptyCursorCloses >= 3) {
          cursor = null;
          skipThroughTime = lastSeenTime;
          forceHistory = true;
          emptyCursorCloses = 0;
          reconnectCount = 0;
        }
      }
      retry();
    };
    const onError = () => {
      if (attempt !== attachGeneration || killed || channel !== current) return;
      setStatus('The SSH log channel failed.', customCommand === null);
      try { current.destroy?.(); } catch { /* channel closing */ }
      onClose();
    };
    current.once?.('close', onClose);
    current.once?.('error', onError);
    if (sudo) {
      sudo.listen(current, abort.signal, () => attemptProducedEntry, (message) => {
        if (attempt !== attachGeneration || killed || channel !== current) return;
        closeChannel();
        source = 'none';
        setStatus(message);
        finish();
      });
    } else current.stderr?.on?.('data', onStderr);
    current.on('data', onStdout);
  }

  async function attachOffline() {
    const attempt = ++attachGeneration;
    opening = true;
    channelAbort = new AbortController();
    const abort = channelAbort;
    const name = sanitizeLogText(offline.name || 'file', 120);
    source = 'offline';
    status = `Loading ${name}…`;
    emitState(true);
    let stream;
    let truncated;
    try {
      ({ stream, truncated = false } = await offline.openStream(abort.signal));
    } catch (err) {
      if (attempt !== attachGeneration || killed) return;
      opening = false;
      channelAbort = null;
      status = sanitizeLogText(err?.message || 'Failed to read log file.', 240).trim()
        || 'Failed to read log file.';
      flush(true);
      emitState(true);
      return;
    }
    if (attempt !== attachGeneration || killed) {
      try { stream?.destroy?.(); } catch { /* stale stream */ }
      return;
    }
    opening = false;
    channel = stream;
    let skipFirstLine = truncated === true;
    let attemptProducedEntry = false;
    const splitter = createLineSplitter({
      onLine(line) {
        if (skipFirstLine) {
          skipFirstLine = false;
          return;
        }
        const entry = parseAutoLogLine(line, now(), { defaultApp: offline.defaultApp || defaultApp });
        if (entry) {
          attemptProducedEntry = true;
          pushEntry(entry);
        }
      },
    });
    let lastDropped = 0;
    const updateDrops = () => {
      if (splitter.dropped <= lastDropped) return;
      lineDrops += splitter.dropped - lastDropped;
      lastDropped = splitter.dropped;
      setStatus('Oversized log lines were dropped.', true);
      emitState();
    };
    stream.on('data', (chunk) => {
      if (channel !== stream || killed) return;
      splitter.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      updateDrops();
    });
    stream.once('end', () => {
      if (channel !== stream || killed) return;
      splitter.end();
      updateDrops();
      channel = null;
      channelAbort = null;
      flush(true);
      status = truncated ? `${name} (last 64 MiB)`
        : !attemptProducedEntry ? `${name} (no entries)` : name;
      emitState(true);
    });
    stream.once('error', (err) => {
      if (channel !== stream || killed) return;
      status = sanitizeLogText(err?.message || 'Failed to read log file.', 240).trim()
        || 'Failed to read log file.';
      channel = null;
      channelAbort = null;
      flush(true);
      emitState(true);
    });
    if (unacked.size >= MAX_UNACKED_BATCHES) pauseChannel();
  }

  if (offline) void attachOffline();
  else void attach();

  function setPaused(value) {
    if (typeof value !== 'boolean') throw new Error('paused must be a boolean');
    if (paused === value) return { ok: true, paused };
    paused = value;
    if (paused) {
      if (flushTimer) clearTimeout(flushTimer);
      flushTimer = null;
      pending.length = 0;
      for (let i = outbound.length - 1; i >= 0; i -= 1) {
        if (!outbound[i].snapshot) outbound.splice(i, 1);
      }
      pump();
    } else {
      queueReset();
    }
    emitState();
    return { ok: true, paused };
  }

  function setFilter(value) {
    filter = cleanFilter(value);
    queueReset();
    emitState();
    return { ok: true, filter: filterSnapshot() };
  }

  function queryPage(options = {}) {
    if (!options || typeof options !== 'object' || Array.isArray(options)) throw new Error('invalid query');
    const { after, before, limit = 50, ...filterOptions } = options;
    if (after !== undefined && (!Number.isSafeInteger(after) || after < 0)) throw new Error('invalid after sequence');
    if (before !== undefined && (!Number.isSafeInteger(before) || before < 1)) throw new Error('invalid before sequence');
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('invalid query limit');
    const queryFilter = cleanFilter(filterOptions);
    const selected = [];
    let more = false;
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const entry = entries[i];
      if (after !== undefined && entry.seq <= after) continue;
      if (before !== undefined && entry.seq >= before) continue;
      if (!matches(entry, queryFilter, extendMatch)) continue;
      if (selected.length >= limit) {
        more = true;
        break;
      }
      selected.push(copyEntry(entry));
    }
    return { entries: selected.reverse(), more };
  }

  function query(options = {}) {
    return queryPage(options).entries;
  }

  function ack(batchId) {
    if (!Number.isSafeInteger(batchId) || batchId < 1) return false;
    if (!unacked.delete(batchId)) return false;
    if (unacked.size < MAX_UNACKED_BATCHES) resumeChannel();
    pump();
    if ((customCommand !== null || offline) && !channel && pending.length) flush(true);
    return true;
  }

  function sourceRecovered() {
    if (sudo || customCommand || offline || killed || exited) return;
    clearTimeout(retryTimer);
    retryTimer = null;
    reconnectCount = 0;
    if (opening) {
      channelAbort?.abort();
      attachGeneration += 1;
      opening = false;
      channelAbort = null;
    }
    if (!channel) void attach();
  }

  function kill() {
    if (killed) return;
    killed = true;
    clearTimeout(retryTimer);
    clearTimeout(flushTimer);
    clearTimeout(stateTimer);
    retryTimer = flushTimer = stateTimer = null;
    pending.length = 0;
    outbound.length = 0;
    unacked.clear();
    closeChannel();
    finish(null, null);
    events.removeAllListeners();
    dataHandlers.clear();
    exitHandlers.clear();
  }

  return {
    kill,
    onData(callback) {
      if (typeof callback === 'function') dataHandlers.add(callback);
      return { dispose: () => dataHandlers.delete(callback) };
    },
    onExit(callback) {
      if (typeof callback === 'function') exitHandlers.add(callback);
      return { dispose: () => exitHandlers.delete(callback) };
    },
    on(event, callback) { events.on(event, callback); return this; },
    off(event, callback) { events.off(event, callback); return this; },
    resize() {},
    pause() { return false; },
    resume() { return false; },
    write() { return false; },
    ack,
    setFilter,
    setPaused,
    query,
    queryPage,
    sourceRecovered,
    state() {
      return {
        source, status, paused, filter: filterSnapshot(), total: nextSeq - 1, buffered: entries.length,
        shown: entries.reduce((count, entry) => count + (matches(entry, filter, extendMatch) ? 1 : 0), 0),
        droppedLines: lineDrops, apps: [...appRows.values()].map((row) => ({ ...row })),
      };
    },
    get entries() { return entries.map(copyEntry); },
    get exited() { return exited; },
  };
}

module.exports = {
  createLogSession,
  cleanLogFilter: cleanFilter,
  logEntryMatches: matches,
  MAX_ENTRIES,
  MAX_BUFFER_BYTES,
  MAX_OFFLINE_BYTES,
  MAX_APPS,
  MAX_RESET_ENTRIES,
  MAX_BATCH_ENTRIES,
  MAX_UNACKED_BATCHES,
};
