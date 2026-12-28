import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ONEKEYS_STORAGE_KEY, ONEKEYS_VERSION, MAX_ENTRIES, MAX_RULES,
  sanitizeStore, emptyStore, loadOneKeys, saveOneKeys,
  makeSshEntry, makeAccountEntry, cleanPattern,
  bindingFingerprint, findBinding, setBinding,
  entryCompatible, entryKindFor, createMatcher,
} from '../../src/renderer/onekeys.mjs';

function fakeStorage(seed) {
  const map = new Map(Object.entries(seed || {}));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

const sshEntry = { id: 'e1', kind: 'ssh', name: 'prod', user: 'deploy', identityFile: '/keys/id_ed25519' };
const accEntry = { id: 'e2', kind: 'account', name: 'router', rules: [{ pattern: 'login:', appendEnter: true }] };
const sshFp = bindingFingerprint('work', 'ssh', { host: 'h.internal', port: '22', path: '' });
const tcpFp = bindingFingerprint('router1', 'tcp', { host: '10.0.0.1', port: '2323', path: '' });

test('sanitizeStore: round trip keeps valid entries and bindings', () => {
  const store = {
    version: ONEKEYS_VERSION,
    entries: [sshEntry, accEntry],
    bindings: [{ fp: sshFp, entryId: 'e1' }, { fp: tcpFp, entryId: 'e2' }],
  };
  const clean = sanitizeStore(store);
  assert.equal(clean.entries.length, 2);
  assert.equal(clean.bindings.length, 2);
  assert.equal(clean.bindings[0].entryId, 'e1');
});

test('sanitizeStore: malformed, proto-polluting and oversized data is dropped', () => {
  const store = {
    version: ONEKEYS_VERSION,
    entries: [
      { id: 'aaaa-1', kind: 'ssh', name: 'ok', user: 'u' },
      { id: '__proto__', kind: 'ssh', name: 'evil', user: 'u' },
      { kind: 'admin', name: 'nope' },
      { id: 'bbbb-2', kind: 'ssh', name: '' },
      { id: 'cccc-3', kind: 'account', name: 'acc', rules: [] },            // no rules
      { id: 'dddd-4', kind: 'account', name: 'acc2', rules: [{ pattern: 'x', appendEnter: 'yes' }] },
      { id: 'eeee-5', kind: 'account', name: 'acc3', rules: Array(MAX_RULES + 1).fill({ pattern: 'p' }) },
      'garbage', null, 42,
    ],
    bindings: [
      { fp: sshFp, entryId: 'aaaa-1' },
      { fp: sshFp, entryId: 'ghost' },                                 // unknown id
      { fp: tcpFp, entryId: 'aaaa-1' },                                // ssh entry on tcp fp
      { fp: ['bad\x07name', 'ssh', 'h', '1', ''], entryId: 'aaaa-1' }, // control char
      { fp: 'not-an-array', entryId: 'aaaa-1' },
    ],
    __proto__: { polluted: true },
  };
  const clean = sanitizeStore(store);
  assert.equal(clean.entries.length, 2); // 'ok' ssh + 'acc2' account survive
  const acc2 = clean.entries.find((e) => e.id === 'dddd-4');
  assert.equal(acc2.rules[0].appendEnter, false); // strict boolean: 'yes' !== true
  assert.equal(clean.bindings.length, 1);
  assert.equal(clean.bindings[0].entryId, 'aaaa-1');
  assert.equal({}.polluted, undefined);
});

test('sanitizeStore: wrong version and non-objects return empty', () => {
  assert.equal(sanitizeStore({ version: 2, entries: [sshEntry] }).entries.length, 0);
  assert.equal(sanitizeStore('junk').entries.length, 0);
  assert.equal(sanitizeStore(null).entries.length, 0);
});

test('SSH OneKey bindings share serial and SSH endpoints independently', () => {
  const serial10 = bindingFingerprint('serial COM10', 'serial', { path: 'COM10' });
  const serial11 = bindingFingerprint('serial COM11', 'serial', { path: 'COM11' });
  const ssh = bindingFingerprint('ssh fixture', 'ssh', { host: '127.0.0.1', port: '2222' });
  for (const serialFirst of [true, false]) {
    const store = { ...emptyStore(), entries: [sshEntry, accEntry] };
    const assignments = serialFirst
      ? [[serial10, 'e1'], [ssh, 'e1']]
      : [[ssh, 'e1'], [serial10, 'e1']];
    for (const [fp, id] of assignments) setBinding(store, fp, id);
    const roundTrip = sanitizeStore(store);
    const storage = fakeStorage();
    assert.equal(saveOneKeys(roundTrip, storage), true);
    const persisted = loadOneKeys(storage);
    assert.equal(findBinding(persisted, serial10), 'e1');
    assert.equal(findBinding(persisted, ssh), 'e1');
    assert.equal(findBinding(persisted, serial11), null, 'COM changes have distinct fingerprints');

    setBinding(persisted, serial10, null);
    assert.equal(findBinding(persisted, serial10), null);
    assert.equal(findBinding(persisted, ssh), 'e1', 'clearing one endpoint preserves the other');
    setBinding(persisted, serial10, 'e1');
    assert.equal(findBinding(persisted, serial10), 'e1');

    setBinding(persisted, serial11, 'e2');
    assert.equal(findBinding(sanitizeStore(persisted), serial11), 'e2',
      'legacy Account bindings remain valid on serial');
    assert.throws(() => setBinding(persisted, tcpFp, 'e1'), /cannot bind/);
    assert.throws(() => setBinding(persisted, ssh, 'e2'), /cannot bind/);
    const rejected = sanitizeStore({
      ...persisted,
      bindings: [{ fp: tcpFp, entryId: 'e1' }, { fp: ssh, entryId: 'e2' }],
    });
    assert.equal(rejected.bindings.some((binding) => binding.entryId === 'e1'
      && JSON.stringify(binding.fp) === JSON.stringify(tcpFp)), false);
    assert.equal(rejected.bindings.some((binding) => binding.entryId === 'e2'
      && JSON.stringify(binding.fp) === JSON.stringify(ssh)), false);
  }
});

test('loadOneKeys: tampered/oversized raw storage falls back to empty', () => {
  assert.equal(loadOneKeys(fakeStorage({ [ONEKEYS_STORAGE_KEY]: '{bad json' })).entries.length, 0);
  assert.equal(loadOneKeys(fakeStorage({ [ONEKEYS_STORAGE_KEY]: 'x'.repeat(70 * 1024) })).entries.length, 0);
  const good = { version: ONEKEYS_VERSION, entries: [sshEntry], bindings: [] };
  const st = fakeStorage({ [ONEKEYS_STORAGE_KEY]: JSON.stringify(good) });
  assert.equal(loadOneKeys(st).entries.length, 1);
});

test('saveOneKeys/loadOneKeys round-trip; save re-sanitizes the draft', () => {
  const st = fakeStorage();
  const store = emptyStore();
  const e = makeSshEntry({ name: ' box ', user: ' me ', identityFile: '/tmp/k' });
  store.entries.push(e);
  assert.ok(saveOneKeys(store, st));
  const back = loadOneKeys(st);
  assert.equal(back.entries.length, 1);
  assert.equal(back.entries[0].name, 'box');
  // replies-like garbage injected into the draft cannot reach storage
  store.entries[0].responses = ['secret'];
  assert.ok(saveOneKeys(store, st));
  assert.equal(loadOneKeys(st).entries[0].responses, undefined);
});

test('fingerprint: stable exact match, incompatible and odd protos rejected', () => {
  const a = bindingFingerprint('p', 'ssh', { host: 'h', port: '22', path: '' });
  const b = bindingFingerprint('p', 'ssh', { host: 'h', port: '22', path: '' });
  assert.deepEqual(a, b);
  assert.notDeepEqual(bindingFingerprint('p', 'ssh', { host: 'h2', port: '22', path: '' }), a);
  assert.equal(bindingFingerprint('p', 'local', {}), null);
  assert.equal(bindingFingerprint('p', 'sftp', {}), null); // not bindable
});

test('fingerprint: only relevant fields — jump host/port ssh-only, path serial-only', () => {
  // SSH jump endpoint participates in the fingerprint so a ProxyJump edit
  // detaches the binding like any endpoint edit; two distinct jump endpoints
  // must never collapse into the same key.
  const j1 = bindingFingerprint('p', 'ssh', { host: 'h', port: '22', jumpHost: 'bastion', jumpPort: '22' });
  const j2 = bindingFingerprint('p', 'ssh', { host: 'h', port: '22', jumpHost: 'other', jumpPort: '22' });
  const j3 = bindingFingerprint('p', 'ssh', { host: 'h', port: '22', jumpHost: 'bastion', jumpPort: '23' });
  assert.notDeepEqual(j1, j2);
  assert.notDeepEqual(j1, j3);
  assert.equal(j1[5], 'bastion');
  assert.equal(j1[6], '22');
  // serial path participates only for serial; a stale hidden path on a
  // network profile must not change the fingerprint.
  const net1 = bindingFingerprint('p', 'tcp', { host: 'h', port: '9', path: '/dev/ttyUSB0' });
  const net2 = bindingFingerprint('p', 'tcp', { host: 'h', port: '9', path: '/dev/cu.1' });
  assert.deepEqual(net1, net2);
  const ser1 = bindingFingerprint('p', 'serial', { path: '/dev/cu.usbserial-1', host: 'h', port: '9' });
  const ser2 = bindingFingerprint('p', 'serial', { path: '/dev/cu.usbserial-2' });
  assert.notDeepEqual(ser1, ser2);
  assert.equal(ser1[4], '/dev/cu.usbserial-1');
  assert.equal(ser1[2], ''); // host never applies to serial
  assert.equal(ser1[5], ''); // jump never applies outside ssh
  // jump fields ignored outside ssh — a stale jump value on tcp is inert
  const t1 = bindingFingerprint('p', 'tcp', { host: 'h', port: '9', jumpHost: 'x', jumpPort: '1' });
  const t2 = bindingFingerprint('p', 'tcp', { host: 'h', port: '9' });
  assert.deepEqual(t1, t2);
});

test('sanitizeFingerprint requires the exact 7-element shape', () => {
  const clean = sanitizeStore({
    version: ONEKEYS_VERSION,
    entries: [accEntry],
    bindings: [
      { fp: ['router1', 'tcp', '10.0.0.1', '2323', '', '', ''], entryId: 'e2' }, // valid 7-el
      { fp: ['r2', 'tcp', '10.0.0.2', '2323', ''], entryId: 'e2' },              // short
      { fp: ['r3', 'tcp', '10.0.0.3', '2323', '', '', '', ''], entryId: 'e2' },   // long
      { fp: ['r4', 'tcp', '10.0.0.4', '9'.repeat(6), '', '', ''], entryId: 'e2' }, // over limit
    ],
  });
  assert.equal(clean.bindings.length, 1);
  assert.equal(clean.bindings[0].fp.length, 7);
});

test('saveOneKeys refuses an oversized payload and keeps prior data', () => {
  const mem = new Map();
  const storage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => mem.set(k, v),
  };
  const prior = JSON.stringify({ version: ONEKEYS_VERSION,
    entries: [sshEntry], bindings: [] });
  storage.setItem('harbor.onekeys.v1', prior);
  const huge = { version: ONEKEYS_VERSION, entries: [sshEntry],
    bindings: [{ fp: ['n'.repeat(255), 'ssh', 'h'.repeat(253), '65535', '',
      'j'.repeat(253), '65535'], entryId: 'e1' }] };
  // pad bindings to just under the cap but force serialization > 64 KiB
  for (let i = 0; huge.bindings.length < 256 && JSON.stringify(huge).length < 70 * 1024; i++) {
    huge.bindings.push({ fp: [`n${i}`.padEnd(255, 'x'), 'ssh',
      `h${i}`.padEnd(253, 'y'), '65535', '', '', ''], entryId: 'e1' });
  }
  assert.ok(JSON.stringify(huge).length > 64 * 1024);
  assert.equal(saveOneKeys(huge, storage), false);
  assert.equal(storage.getItem('harbor.onekeys.v1'), prior); // old data intact
});

test('setBinding: kind mismatch throws, None clears, unknown id throws', () => {
  const store = { version: ONEKEYS_VERSION, entries: [sshEntry, accEntry], bindings: [] };
  setBinding(store, sshFp, 'e1');
  assert.equal(findBinding(store, sshFp), 'e1');
  assert.throws(() => setBinding(store, sshFp, 'e2'), /cannot bind/);   // account on ssh fp
  assert.throws(() => setBinding(store, tcpFp, 'e1'), /cannot bind/);   // ssh entry on tcp fp
  setBinding(store, tcpFp, 'e2');
  setBinding(store, sshFp, null);                                       // clear
  assert.equal(findBinding(store, sshFp), null);
  assert.equal(findBinding(store, tcpFp), 'e2');
  assert.throws(() => setBinding(store, sshFp, 'ghost'), /Unknown OneKey/);
});

test('an edited jump port cannot reuse the binding for its five-digit prefix', () => {
  const store = { version: ONEKEYS_VERSION, entries: [sshEntry], bindings: [] };
  const fields = { host: 'target.internal', port: '22', jumpHost: 'jump.internal', jumpPort: '00022' };
  setBinding(store, bindingFingerprint('work', 'ssh', fields), 'e1');
  const edited = bindingFingerprint('work', 'ssh', { ...fields, jumpPort: '000222' });
  assert.equal(findBinding(store, edited), null); // port 222 is not port 22
});

test('entry kind/protocol compatibility map', () => {
  assert.equal(entryKindFor('ssh'), 'ssh');
  assert.equal(entryKindFor('tcp'), 'account');
  assert.equal(entryKindFor('telnet'), 'account');
  assert.equal(entryKindFor('serial'), 'account');
  assert.equal(entryKindFor('local'), null);
  assert.equal(entryKindFor('sftp'), null);
  assert.ok(entryCompatible(sshEntry, 'ssh'));
  assert.ok(!entryCompatible(sshEntry, 'tcp'));
});

test('matcher: split chunk match, once-through, no same-chunk replay', () => {
  const m = createMatcher([
    { pattern: 'login:', appendEnter: true },
    { pattern: 'word:', appendEnter: false },
  ]);
  assert.deepEqual(m.feed('wel'), []);
  assert.deepEqual(m.feed('come login:'), [0]);
  // the tail of the matching chunk is discarded — even if it also contains
  // the next pattern, no second response fires from stale text
  assert.deepEqual(m.feed('word:'), [1]);
  assert.ok(m.done);
  assert.deepEqual(m.feed('login: word:'), []); // nothing fires twice
});

test('matcher: same-chunk second pattern is discarded, not answered', () => {
  const m = createMatcher([
    { pattern: 'login:', appendEnter: true },
    { pattern: 'word:', appendEnter: false },
  ]);
  // Both patterns in ONE chunk: rule 0 fires, the 'word:' in the same
  // delivery is consumed and must not produce a second match.
  assert.deepEqual(m.feed('login: word:'), [0]);
  assert.deepEqual(m.feed('word:'), [1]); // only fresh output can advance
  assert.ok(m.done);
});

test('matcher: pattern spanning a chunk boundary matches', () => {
  const m = createMatcher([{ pattern: 'Password:', appendEnter: true }]);
  assert.deepEqual(m.feed('abcPass'), []);
  assert.deepEqual(m.feed('word: x'), [0]);
});

test('matcher: single-char pattern retains no buffer; bounded scan', () => {
  const m = createMatcher([{ pattern: 'x', appendEnter: false }, { pattern: 'y', appendEnter: false }]);
  assert.deepEqual(m.feed('a'.repeat(20000)), []);  // no 'x' — and nothing retained internally
  assert.deepEqual(m.feed('bx'), [0]);             // rule 0 fires
  assert.deepEqual(m.feed('y'), [1]);              // rule 1 fires on the next chunk
  assert.ok(m.done);
});

test('matcher: ordering enforced — later pattern ignored until its turn', () => {
  const m = createMatcher([
    { pattern: 'first', appendEnter: false },
    { pattern: 'second', appendEnter: false },
  ]);
  assert.deepEqual(m.feed('second first'), [0]); // 'second' text present but only 'first' is current
  assert.deepEqual(m.feed(' second'), [1]);
});

test('cleanPattern rejects controls and bounds', () => {
  assert.throws(() => cleanPattern(''));
  assert.throws(() => cleanPattern('a'.repeat(129)));
  assert.throws(() => cleanPattern('a\nb'));
  assert.throws(() => cleanPattern(42));
  assert.equal(cleanPattern('login: '), 'login: ');
});
