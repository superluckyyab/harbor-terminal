import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cleanStoredProfile, cleanStoredProfiles, profileConnectionKey,
  profileFromRequest, planSessionProfile, migrateLegacyRecentProfiles,
  LEGACY_PROFILE_MIGRATION_KEY,
} from '../renderer/session-profiles.mjs';

test('an automatically planned profile survives serialization and reload cleaning', () => {
  const planned = planSessionProfile(Object.create(null),
    profileFromRequest({ type: 'ssh', host: 'build.example', user: 'dev', sshClient: 'builtin' }),
    'Build host');
  const reloaded = cleanStoredProfiles(JSON.parse(JSON.stringify(planned.profiles)));
  assert.deepEqual(reloaded['Build host'], Object.assign(Object.create(null), {
    protocol: 'ssh', host: 'build.example', user: 'dev', sshClient: 'builtin',
  }));
  assert.equal(Object.getPrototypeOf(reloaded), null);
});

test('endpoint dedupe ignores object order, defaults, labels and other metadata', () => {
  const saved = { protocol: 'ssh', host: 'example.test', port: '22', terminalType: 'xterm-256color',
    encoding: 'utf8', system: 'auto', sshClient: 'openssh', label: 'Manual', group: 'Work' };
  const current = { system: 'auto', encoding: 'utf8', terminalType: 'xterm-256color',
    sshClient: 'openssh', host: 'example.test', protocol: 'ssh', label: 'Other' };
  assert.equal(profileConnectionKey(saved), profileConnectionKey(current));
  const profiles = Object.assign(Object.create(null), { Manual: saved });
  const plan = planSessionProfile(profiles, current, 'Different display title');
  assert.deepEqual({ name: plan.name, added: plan.added, full: plan.full },
    { name: 'Manual', added: false, full: false });
  assert.equal(plan.profiles, profiles);
  assert.equal(profiles.Manual.label, 'Manual');
  assert.equal(profiles.Manual.group, 'Work');
});

test('connection differences in user, client, port, jump host, shell and serial stay distinct', () => {
  const ssh = { protocol: 'ssh', host: 'example.test', user: 'one', port: '22',
    sshClient: 'builtin', jumpHost: 'jump.test' };
  for (const changed of [
    { ...ssh, user: 'two' },
    { ...ssh, sshClient: 'openssh' },
    { ...ssh, port: '2200' },
    { ...ssh, jumpHost: 'other.test' },
  ]) assert.notEqual(profileConnectionKey(ssh), profileConnectionKey(changed));
  assert.notEqual(profileConnectionKey({ protocol: 'local', shell: 'bash' }),
    profileConnectionKey({ protocol: 'local', shell: 'zsh' }));
  assert.notEqual(profileConnectionKey({ protocol: 'serial', path: '/dev/a', baudRate: '9600' }),
    profileConnectionKey({ protocol: 'serial', path: '/dev/a', baudRate: '115200' }));
  assert.equal(profileConnectionKey({ protocol: 'telnet', host: 'example.test' }),
    profileConnectionKey({ protocol: 'telnet', host: 'example.test', port: '23' }));
});

test('names are sanitized, collision-suffixed within bounds and __proto__ is safe', () => {
  const first = planSessionProfile(Object.create(null),
    { protocol: 'local', shell: 'bash' }, '  Local\u0000 shell  ');
  const second = planSessionProfile(first.profiles,
    { protocol: 'local', shell: 'zsh' }, 'Local shell');
  assert.equal(first.name, 'Local shell');
  assert.equal(second.name, 'Local shell (2)');
  const long = planSessionProfile(Object.create(null), { protocol: 'local', shell: 'bash' }, 'x'.repeat(64));
  const longNext = planSessionProfile(long.profiles, { protocol: 'local', shell: 'zsh' }, 'x'.repeat(64));
  assert.equal(longNext.name.length, 64);
  assert.match(longNext.name, / \(2\)$/);
  const proto = planSessionProfile(Object.create(null), { protocol: 'local' }, '__proto__');
  assert.equal(Object.getPrototypeOf(proto.profiles), null);
  assert.equal(Object.hasOwn(proto.profiles, '__proto__'), true);
});

test('auto-planning never replaces a manually saved label, group or description', () => {
  const saved = { protocol: 'ssh', host: 'example.test', label: 'Production',
    group: 'Critical', description: 'Managed manually' };
  const profiles = Object.assign(Object.create(null), { 'Manual entry': saved });
  const plan = planSessionProfile(profiles, { protocol: 'ssh', host: 'example.test' }, 'New label');
  assert.equal(plan.added, false);
  assert.equal(plan.profiles['Manual entry'].label, 'Production');
  assert.equal(plan.profiles['Manual entry'].group, 'Critical');
  assert.equal(plan.profiles['Manual entry'].description, 'Managed manually');
});

test('profiles beyond Recent capacity migrate up to the cap without eviction', () => {
  let profiles = Object.create(null);
  for (let i = 0; i < 30; i += 1) {
    const plan = planSessionProfile(profiles, { protocol: 'ssh', host: `host-${i}.test` }, `Session ${i}`);
    assert.equal(plan.added, true);
    profiles = plan.profiles;
  }
  assert.equal(Object.keys(profiles).length, 30);
  for (let i = 30; i < 50; i += 1) {
    profiles = planSessionProfile(profiles, { protocol: 'ssh', host: `host-${i}.test` }, `Session ${i}`).profiles;
  }
  const full = planSessionProfile(profiles, { protocol: 'ssh', host: 'host-50.test' }, 'Session 50');
  assert.equal(full.full, true);
  assert.equal(full.added, false);
  assert.equal(full.profiles, profiles);
  assert.equal(Object.keys(full.profiles).length, 50);
  assert.equal(Object.hasOwn(full.profiles, 'Session 0'), true);
});

test('profile cleaners keep only allowlisted endpoint fields, never credential material', () => {
  const dirty = {
    type: 'ssh', protocol: 'ssh', host: 'host.test', user: 'dev',
    password: 'plain-secret', privateKey: 'private bytes', privateKeyBytes: Buffer.from('secret'),
    replies: ['response'], grants: ['grant'], oneKeyId: 'onekey_123',
  };
  const requestProfile = profileFromRequest(dirty);
  const storedProfile = cleanStoredProfile({ ...dirty, ...requestProfile });
  for (const record of [requestProfile, storedProfile]) {
    assert.deepEqual(Object.keys(record).sort(), ['host', 'protocol', 'user']);
    assert.equal(JSON.stringify(record).includes('secret'), false);
    assert.equal(JSON.stringify(record).includes('onekey'), false);
  }
});

test('legacy SSH profile without sshClient retains System OpenSSH identity', () => {
  assert.equal(profileConnectionKey({ protocol: 'ssh', host: 'legacy.test' }),
    profileConnectionKey({ protocol: 'ssh', host: 'legacy.test', sshClient: 'openssh' }));
  assert.notEqual(profileConnectionKey({ protocol: 'ssh', host: 'legacy.test' }),
    profileConnectionKey({ protocol: 'ssh', host: 'legacy.test', sshClient: 'builtin' }));
});

test('one-time Recent migration does not resurrect a profile removed after relaunch', () => {
  const recentKey = 'harbor.recentSessions';
  const storage = new Map([
    ['harbor.profiles', '{}'],
    [recentKey, JSON.stringify([{ title: 'Legacy server', prof: { protocol: 'ssh', host: 'legacy.test' } }])],
  ]);
  const adapter = {
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value),
  };
  const recents = JSON.parse(storage.get(recentKey));
  const first = migrateLegacyRecentProfiles(adapter, cleanStoredProfiles({}), recents);
  assert.equal(first.changed, true);
  assert.equal(storage.get(LEGACY_PROFILE_MIGRATION_KEY), '1');
  assert.equal(Object.hasOwn(first.profiles, 'Legacy server'), true);

  const removed = Object.assign(Object.create(null), first.profiles);
  delete removed['Legacy server'];
  storage.set('harbor.profiles', JSON.stringify(removed));
  const relaunched = migrateLegacyRecentProfiles(adapter,
    cleanStoredProfiles(JSON.parse(storage.get('harbor.profiles'))), recents);
  assert.equal(relaunched.skipped, true);
  assert.equal(Object.hasOwn(relaunched.profiles, 'Legacy server'), false);
  assert.equal(JSON.parse(storage.get(recentKey)).length, 1, 'legacy Recent history remains intact');
});

test('migration does not mark completion when profile storage fails', () => {
  const values = new Map();
  const storage = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      if (key === 'harbor.profiles') throw new Error('quota exceeded');
      values.set(key, value);
    },
  };
  const result = migrateLegacyRecentProfiles(storage, Object.create(null), [
    { title: 'Legacy server', prof: { protocol: 'ssh', host: 'legacy.test' } },
  ]);
  assert.match(result.error.message, /quota exceeded/);
  assert.equal(values.has(LEGACY_PROFILE_MIGRATION_KEY), false);
});
