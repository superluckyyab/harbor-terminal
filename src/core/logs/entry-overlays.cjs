'use strict';

// Per-host entry overlays: user marks and remarks attached to individual log
// entries. Logs repeat across sessions, so entries are keyed by a content
// fingerprint (never the content itself) and overlays reappear when the same
// line shows up again. Pure Node, no Electron.

const { overlayKey } = require('./overlay-key.cjs');

const MAX_OVERLAYS = 500;
const MAX_REMARK = 1000;
const CONTROL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

function cleanRemark(value) {
  if (value === null) return null;
  if (typeof value !== 'string') throw new Error('remark must be text');
  const text = value.replace(/\r\n?/g, '\n').replace(/\t/g, ' ')
    .replace(CONTROL_RE, '').replace(/\n{3,}/g, '\n\n').slice(0, MAX_REMARK);
  if (!text.trim()) return null;
  return text;
}

function validKey(key) {
  return typeof key === 'string' && /^[0-9a-f]{32}$/.test(key);
}

function validContent(app, message) {
  return typeof app === 'string' && app.length > 0 && app.length <= 64
    && typeof message === 'string' && message.length > 0 && message.length <= 2000;
}

function sanitizeOverlay(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const overlay = {};
  if (raw.marked === true) overlay.marked = true;
  try {
    const remark = cleanRemark(raw.remark === undefined ? null : raw.remark);
    if (remark) overlay.remark = remark;
  } catch { return null; }
  if (!overlay.marked && !overlay.remark) return null;
  overlay.updated = Number.isSafeInteger(raw.updated) && raw.updated > 0 ? raw.updated : 0;
  return overlay;
}

function sanitizeFile(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)
      || raw.version !== 1 || !raw.entries || typeof raw.entries !== 'object'
      || Array.isArray(raw.entries)) {
    throw new Error('entry overlay file is not recognized');
  }
  const entries = new Map();
  for (const [key, value] of Object.entries(raw.entries)) {
    if (entries.size >= MAX_OVERLAYS) break;
    if (!validKey(key)) continue;
    const overlay = sanitizeOverlay(value);
    if (overlay) entries.set(key, overlay);
  }
  return entries;
}

function createEntryOverlayStore({ file, now = () => Date.now() } = {}) {
  if (typeof file !== 'string' || !file) throw new Error('overlay file is required');
  let entries = new Map();
  let loaded = false;

  async function load() {
    if (loaded) return;
    loaded = true;
    let raw;
    try {
      raw = JSON.parse(await require('node:fs/promises').readFile(file, 'utf8'));
    } catch { return; } // missing or unreadable file starts empty
    try { entries = sanitizeFile(raw); } catch { entries = new Map(); }
  }

  async function persist() {
    const fsp = require('node:fs/promises');
    const path = require('node:path');
    await fsp.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const temporary = `${file}.tmp-${require('node:crypto').randomUUID()}`;
    const serialized = { version: 1, entries: Object.fromEntries(entries) };
    await fsp.writeFile(temporary, `${JSON.stringify(serialized, null, 2)}\n`, { mode: 0o600 });
    await fsp.rename(temporary, file);
  }

  function prune() {
    if (entries.size <= MAX_OVERLAYS) return;
    const ordered = [...entries.entries()].sort((a, b) => (a[1].updated || 0) - (b[1].updated || 0));
    while (entries.size > MAX_OVERLAYS) {
      const oldest = ordered.shift();
      if (!oldest) break;
      entries.delete(oldest[0]);
    }
  }

  return {
    async snapshot() {
      await load();
      const result = {};
      for (const [key, overlay] of entries) {
        result[key] = { ...(overlay.marked ? { marked: true } : {}),
          ...(overlay.remark ? { remark: overlay.remark } : {}) };
      }
      return result;
    },
    async edit(operation, owns = () => true) {
      await load();
      if (!operation || typeof operation !== 'object') throw new Error('invalid overlay edit');
      const { op, key, app, message } = operation;
      if (!validKey(key) || !validContent(app, message)
          || overlayKey(app, message) !== key) {
        throw new Error('invalid overlay target');
      }
      if (owns() !== true) throw new Error('overlay edit was revoked');
      const current = entries.get(key) || {};
      const next = { ...current };
      if (op === 'mark') {
        if (operation.marked !== true && operation.marked !== false) throw new Error('invalid mark');
        if (operation.marked) next.marked = true;
        else delete next.marked;
      } else if (op === 'remark') {
        const remark = cleanRemark(operation.remark === undefined ? null : operation.remark);
        if (remark) next.remark = remark;
        else delete next.remark;
      } else {
        throw new Error('unknown overlay operation');
      }
      next.updated = now();
      if (!next.marked && !next.remark) entries.delete(key);
      else entries.set(key, next);
      prune();
      if (owns() !== true) throw new Error('overlay edit was revoked');
      await persist();
      return this.snapshot();
    },
  };
}

module.exports = { createEntryOverlayStore, overlayKey, cleanRemark, MAX_OVERLAYS, MAX_REMARK };
