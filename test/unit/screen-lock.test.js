'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, writeFileSync, readFileSync, readdirSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { createScreenLock, IDLE_MS } = require('../../src/core/terminal/screen-lock.cjs');

const PW = 'correct horse battery staple';
const PW2 = 'a completely different passphrase';

const mk = (opts = {}) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ht-lock-'));
  const changes = [];
  const now = opts.now || (() => performance.now());
  const lock = createScreenLock(dir, { onChange: (s) => changes.push(s), now });
  return { lock, dir, changes };
};

test('setup writes verifier only, locks, then unlock works', async () => {
  const { lock, dir } = mk();
  await lock.load();
  assert.equal(lock.state().configured, false);
  assert.equal(lock.state().locked, false);
  await lock.apply('setup', null, PW);
  const st = lock.state();
  assert.equal(st.configured, true);
  assert.equal(st.locked, true);
  const raw = readFileSync(path.join(dir, 'screen-lock.v1.json'), 'utf8');
  const rec = JSON.parse(raw);
  assert.equal(rec.version, 1);
  assert.match(rec.salt, /^[0-9a-f]{32}$/);
  assert.match(rec.key, /^[0-9a-f]{64}$/);
  assert.ok(!raw.includes(PW));
  await lock.apply('unlock', PW);
  assert.equal(lock.state().locked, false);
});

test('wrong password rejects, rate-limits, then correct succeeds', async () => {
  let t = 1000;
  const { lock } = mk({ now: () => t });
  await lock.load();
  await lock.apply('setup', null, PW);
  await assert.rejects(() => lock.apply('unlock', 'wrong password!!'), /Incorrect/);
  // Rate limit engaged — retry immediately is refused before scrypt even runs.
  await assert.rejects(() => lock.apply('unlock', PW), /Too many attempts/);
  t += 1100; // past the first 1s backoff
  await lock.apply('unlock', PW);
  assert.equal(lock.state().locked, false);
});

test('restart with verifier boots locked; change updates verifier', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ht-lock-'));
  const a = createScreenLock(dir);
  await a.load();
  await a.apply('setup', null, PW);
  // Fresh instance against same dir: locked at boot.
  const b = createScreenLock(dir);
  await b.load();
  assert.equal(b.state().locked, true);
  assert.equal(b.state().configured, true);
  await b.apply('unlock', PW);
  await b.apply('change', PW, PW2);
  await b.apply('lock');
  await assert.rejects(() => b.apply('unlock', PW), /Incorrect/);
  // Wait out rate limit via a fresh instance (rate state is in-memory only).
  const c = createScreenLock(dir);
  await c.load();
  await c.apply('unlock', PW2);
  assert.equal(c.state().locked, false);
});

test('idle check auto-locks only when configured and inactive', async () => {
  let t = 0;
  const { lock } = mk({ now: () => t });
  await lock.load();
  lock.checkIdle(); // unconfigured: no-op
  assert.equal(lock.locked, false);
  await lock.apply('setup', null, PW);
  await lock.apply('unlock', PW);
  t += IDLE_MS - 1;
  lock.checkIdle();
  assert.equal(lock.locked, false);
  t += 2;
  lock.checkIdle();
  assert.equal(lock.locked, true);
});

test('corrupt verifier => unavailable, never overwritten', async () => {
  const { lock, dir } = mk();
  const f = path.join(dir, 'screen-lock.v1.json');
  writeFileSync(f, 'not json at all');
  await lock.load();
  assert.equal(lock.state().unavailable, true);
  assert.equal(lock.state().configured, false);
  assert.equal(readFileSync(f, 'utf8'), 'not json at all');
  await assert.rejects(() => lock.apply('setup', null, PW));
  assert.equal(readFileSync(f, 'utf8'), 'not json at all');
});

test('short/invalid passwords and bad actions rejected', async () => {
  const { lock } = mk();
  await lock.load();
  await assert.rejects(() => lock.apply('setup', null, 'short'), /Invalid new password/);
  await assert.rejects(() => lock.apply('setup', null, 'has\0nul char here'), /Invalid/);
  await assert.rejects(() => lock.apply('bogus', null, PW), /Invalid lock action/);
  await assert.rejects(() => lock.apply('unlock', PW), /Nothing to unlock/);
  await lock.apply('setup', null, PW);
  await lock.apply('unlock', PW); // change requires unlocked
  await assert.rejects(() => lock.apply('change', PW, 'short'), /Invalid password input/);
  // Owns-gate revocation mid-flow is honored.
  await assert.rejects(() => lock.apply('change', PW, PW2, () => false), /lock grant lost/);
});

test('setup does not overwrite an existing file (link path)', async () => {
  const { lock, dir } = mk();
  const f = path.join(dir, 'screen-lock.v1.json');
  // Valid-looking verifier planted; load() picks it up so setup is refused.
  writeFileSync(f, JSON.stringify({ version: 1, salt: 'a'.repeat(32), key: 'b'.repeat(64) }) + '\n', { mode: 0o600 });
  await lock.load();
  await assert.rejects(() => lock.apply('setup', null, PW), /already exists|unavailable/);
  // No stray temp files left behind.
  assert.deepEqual(readdirSync(dir).filter((n) => n !== 'screen-lock.v1.json'), []);
});

test('lock during pending unlock revokes the grant', async () => {
  const { lock } = mk();
  await lock.load();
  await lock.apply('setup', null, PW);
  const pending = lock.apply('unlock', PW);       // hashing in flight
  const rejected = assert.rejects(pending, /lock grant lost/);
  await lock.apply('lock');                        // wins instantly
  await rejected;
  assert.equal(lock.locked, true);
  await lock.apply('unlock', PW);                  // still usable after
  assert.equal(lock.locked, false);
});

test('lock during pending change leaves old verifier, stays locked', async () => {
  const { lock, dir } = mk();
  await lock.load();
  await lock.apply('setup', null, PW);
  await lock.apply('unlock', PW);
  const before = readFileSync(path.join(dir, 'screen-lock.v1.json'), 'utf8');
  const pending = lock.apply('change', PW, PW2);   // hashing in flight
  const rejected = assert.rejects(pending, /lock grant lost/);
  await lock.apply('lock');
  await rejected;
  assert.equal(lock.locked, true);
  assert.equal(readFileSync(path.join(dir, 'screen-lock.v1.json'), 'utf8'), before);
  // Old password still verifies after unlock.
  const c = createScreenLock(dir);
  await c.load();
  await c.apply('unlock', PW);
  assert.equal(c.locked, false);
});

test('non-string salt/key fixtures refused', async () => {
  const { lock, dir } = mk();
  const f = path.join(dir, 'screen-lock.v1.json');
  writeFileSync(f, JSON.stringify({ version: 1, salt: ['a'.repeat(32)], key: 'b'.repeat(64) }));
  await lock.load();
  assert.equal(lock.state().unavailable, true);
  assert.equal(lock.state().configured, false);
});

test('exactly one verifier file exists right after setup', async () => {
  const { lock, dir } = mk();
  await lock.load();
  await lock.apply('setup', null, PW);
  assert.deepEqual(readdirSync(dir), ['screen-lock.v1.json']);
});
