'use strict';

// Screen Lock verifier store + lock state machine (main-process only).
// Stores ONLY a scrypt verifier {version,salt,key} in
// <directory>/screen-lock.v1.json — never a password, never plaintext.
// Atomic updates via temp link(setup)/rename(change); a corrupt/unreadable
// file makes the feature 'unavailable' — it is never auto-deleted or
// overwritten by error paths.

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { promisify } = require('node:util');

const IDLE_MS = 30 * 60_000;
const STORE = 'screen-lock.v1.json';
const MAX_STORE = 512;
const SCRYPT = { N: 1 << 17, r: 8, p: 1, maxmem: 192 * 1024 * 1024 };
const derive = promisify(crypto.scrypt);
const hash = (password, salt) => derive(password, Buffer.from(salt, 'hex'), 32, SCRYPT);

const ACTIONS = new Set(['lock', 'setup', 'unlock', 'change']);

function validPassword(value, isNew) {
  if (typeof value !== 'string' || !value.isWellFormed()
    || value.length === 0 || Buffer.byteLength(value, 'utf8') > 256
    || value.includes('\0')) return false;
  if (isNew && Array.from(value).length < 12) return false;
  return true;
}

function createScreenLock(directory, { onChange = () => {}, now = () => performance.now() } = {}) {
  const target = path.join(directory, STORE);
  let record = null;      // { salt, key } — verifier only
  let locked = false;
  let unavailable = false;
  let revision = 0;
  let lastActive = 0;
  let failures = 0;
  let nextAttempt = 0;
  let busy = false;

  const state = () => ({ configured: !!record, locked, unavailable, revision });

  const setLocked = (value) => {
    if (locked === value) return;
    locked = value;
    revision += 1;
    if (!value) lastActive = now(); // activity recorded on unlock
    onChange(state());
  };

  // Bounded identity-checked read: lstat regular file, nofollow fd, fstat
  // same dev/ino, <=512 bytes total. Only ENOENT from the initial lstat
  // means "not configured"; anything else unreadable/malformed is
  // 'unavailable' — nothing is overwritten on error paths.
  async function load() {
    revision += 1;
    let lst;
    try {
      lst = await fsp.lstat(target);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        lastActive = now();
        onChange(state());
        return;
      }
      unavailable = true;
      lastActive = now();
      onChange(state());
      return;
    }
    try {
      if (!lst.isFile()) throw new Error('not regular');
      const flags = fs.constants.O_RDONLY
        | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
      const fh = await fsp.open(target, flags);
      try {
        const fst = await fh.stat();
        if (!fst.isFile() || fst.dev !== lst.dev || fst.ino !== lst.ino
          || fst.size > MAX_STORE) throw new Error('bad identity');
        const buf = Buffer.alloc(fst.size);
        let off = 0;
        while (off < buf.length) {
          const { bytesRead } = await fh.read(buf, off, buf.length - off, off);
          if (!bytesRead) break;
          off += bytesRead;
        }
        if (off !== fst.size) throw new Error('short read');
        const parsed = JSON.parse(buf.toString('utf8'));
        if (parsed && parsed.version === 1
          && typeof parsed.salt === 'string' && typeof parsed.key === 'string'
          && /^[0-9a-f]{32}$/.test(parsed.salt)
          && /^[0-9a-f]{64}$/.test(parsed.key)) {
          record = { salt: parsed.salt, key: parsed.key };
          locked = true; // a configured verifier locks at startup
        } else {
          unavailable = true;
        }
      } finally { await fh.close().catch(() => {}); }
    } catch {
      unavailable = true;
    }
    lastActive = now();
    onChange(state());
  }

  function touch() { if (!locked) lastActive = now(); }

  function checkIdle() {
    if (record && !locked && now() - lastActive >= IDLE_MS) setLocked(true);
  }

  async function commit(next, action, owns) {
    // Own-temp atomic update; only our created temp is ever removed.
    const temp = target + '.' + crypto.randomUUID();
    let created = false;
    try {
      const fh = await fsp.open(temp, 'wx', 0o600);
      created = true;
      try {
        await fh.writeFile(JSON.stringify(next) + '\n');
      } finally { await fh.close(); }
      if (!owns()) throw new Error('lock grant lost during write');
      if (action === 'setup') await fsp.link(temp, target);
      else {
        await fsp.rename(temp, target);
        created = false;
      }
    } finally {
      if (created) { try { await fsp.unlink(temp); } catch { /* gone */ } }
    }
  }

  async function apply(action, current, next, owns = () => true) {
    if (!ACTIONS.has(action)) throw new Error('Invalid lock action');
    // 'lock' never queues behind a hashing operation: an OS/manual lock
    // during a pending unlock/change must win and revoke that grant.
    if (action === 'lock') {
      if (!owns()) throw new Error('lock grant lost');
      if (!record) throw new Error('No master password is configured');
      if (locked && busy) {
        // already locked, but bump revision so a pending op re-validates
        revision += 1;
        onChange(state());
      } else {
        setLocked(true);
      }
      return state();
    }
    if (busy) throw new Error('Lock operation already in progress');
    busy = true;
    const grantRevision = revision;
    const stillOwn = () => owns() && revision === grantRevision;
    try {
      if (action === 'setup') {
        if (record || unavailable) throw new Error('A master password already exists or is unavailable');
        if (locked) throw new Error('Cannot set a password while locked');
        if (!validPassword(next, true)) throw new Error('Invalid new password (12+ characters required)');
        const salt = crypto.randomBytes(16).toString('hex');
        const key = (await hash(next, salt)).toString('hex');
        if (!stillOwn()) throw new Error('lock grant lost');
        const nextRec = { version: 1, salt, key };
        await commit(nextRec, 'setup', stillOwn);
        // The file now exists (link may throw EEXIST — that is fine only
        // when OUR temp linked it; link throws instead, handled below).
        record = { salt, key };
        failures = 0; nextAttempt = 0;
        setLocked(true); // lock only after the file exists
        return state();
      }
      if (action === 'unlock') {
        if (!record || !locked) throw new Error('Nothing to unlock');
        if (!validPassword(current, false)) throw new Error('Incorrect master password');
        if (now() < nextAttempt) throw new Error('Too many attempts — wait and retry');
        const calc = await hash(current, record.salt);
        if (!crypto.timingSafeEqual(calc, Buffer.from(record.key, 'hex'))) {
          failures += 1;
          nextAttempt = now() + Math.min(30_000, 1000 * 2 ** Math.min(failures - 1, 5));
          throw new Error('Incorrect master password');
        }
        if (!stillOwn()) throw new Error('lock grant lost');
        failures = 0; nextAttempt = 0;
        setLocked(false);
        return state();
      }
      // change
      if (!record || locked) throw new Error('Cannot change while no password exists or locked');
      if (!validPassword(current, false) || !validPassword(next, true)) {
        throw new Error('Invalid password input');
      }
      if (now() < nextAttempt) throw new Error('Too many attempts — wait and retry');
      const calc = await hash(current, record.salt);
      if (!crypto.timingSafeEqual(calc, Buffer.from(record.key, 'hex'))) {
        failures += 1;
        nextAttempt = now() + Math.min(30_000, 1000 * 2 ** Math.min(failures - 1, 5));
        throw new Error('Incorrect master password');
      }
      if (!stillOwn()) throw new Error('lock grant lost');
      const salt = crypto.randomBytes(16).toString('hex');
      const key = (await hash(next, salt)).toString('hex');
      // If the rename succeeds, in-memory MUST follow regardless of a
      // concurrent lock — disk and runtime never disagree about the
      // verifier. Lock state itself is untouched by 'change'.
      await commit({ version: 1, salt, key }, 'change', stillOwn);
      record = { salt, key };
      failures = 0; nextAttempt = 0;
      revision += 1;
      onChange(state());
      return state();
    } finally {
      busy = false;
    }
  }

  return {
    get locked() { return locked; },
    state,
    load,
    touch,
    checkIdle,
    apply,
  };
}

module.exports = { createScreenLock, IDLE_MS };
