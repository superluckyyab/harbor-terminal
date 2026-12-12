import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cleanStoredProfile, cleanStoredProfiles, profileConnectionKey,
  profileFromRequest, planSessionProfile, cleanRecentSessions,
  mergeRecentProfiles,
} from '../../src/renderer/session-profiles.mjs';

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

test('Recent entries are bounded and scrubbed before persistence', () => {
  const rows = cleanRecentSessions([
    { title: 'Keep', prof: { protocol: 'ssh', host: 'keep.test', password: 'secret' }, entryId: 'abc-123' },
    null,
    { title: 'Broken', prof: { password: 'secret' } },
    { title: 'Bad id', prof: { protocol: 'ssh', host: 'bad.test' }, entryId: '../escape' },
  ], 2);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0].prof, Object.assign(Object.create(null), {
    protocol: 'ssh', host: 'keep.test',
  }));
  assert.equal(rows[0].entryId, 'abc-123');
  assert.equal(Object.hasOwn(rows[1], 'entryId'), false);
  assert.equal(JSON.stringify(rows).includes('secret'), false);
});

test('Recent-to-profile merge has no storage side effects and file existence prevents resurrection', () => {
  const recents = [
    { title: 'Legacy server', prof: { protocol: 'ssh', host: 'legacy.test' } },
    { title: 'Legacy server duplicate', prof: { protocol: 'ssh', host: 'legacy.test' } },
  ];
  // Model the renderer's file-existence gate: the pure helper is invoked only
  // when sessions.v1.json is absent; once even an empty file exists it is not.
  const migrateIfFileAbsent = (fileExists, profiles) => {
    if (fileExists) return { profiles, migrated: false, overflow: 0 };
    return { ...mergeRecentProfiles(profiles, recents), migrated: true };
  };

  const first = migrateIfFileAbsent(false, Object.create(null));
  assert.equal(first.migrated, true);
  assert.equal(first.changed, true);
  assert.equal(Object.keys(first.profiles).length, 1);
  assert.equal(Object.hasOwn(first.profiles, 'Legacy server'), true);

  const afterDelete = Object.create(null); // user deleted every profile; empty file was written
  const relaunched = migrateIfFileAbsent(true, afterDelete);
  assert.equal(relaunched.migrated, false);
  assert.equal(Object.hasOwn(relaunched.profiles, 'Legacy server'), false);
  assert.equal(relaunched.profiles, afterDelete, 'existing empty store remains empty');
});

test('Recent merge endpoint dedupe preserves manual metadata and reports cap overflow', () => {
  const manual = { protocol: 'ssh', host: 'same.test', label: 'Production', group: 'Core' };
  const profiles = Object.assign(Object.create(null), { Manual: manual });
  const deduped = mergeRecentProfiles(profiles, [
    { title: 'Automatic name', prof: { protocol: 'ssh', host: 'same.test' } },
  ]);
  assert.equal(deduped.changed, false);
  assert.equal(deduped.profiles, profiles);
  assert.equal(deduped.profiles.Manual.label, 'Production');
  assert.equal(deduped.profiles.Manual.group, 'Core');

  const full = Object.create(null);
  for (let i = 0; i < 50; i += 1) full[`P${i}`] = { protocol: 'tcp', host: `f${i}.test`, port: '1' };
  const overflow = mergeRecentProfiles(full, [
    { title: 'Overflow', prof: { protocol: 'tcp', host: 'new.test', port: '1' } },
  ]);
  assert.equal(overflow.changed, false);
  assert.equal(overflow.overflow, 1);
  assert.equal(Object.keys(overflow.profiles).length, 50);
});

test('profile cleaning rejects invalid shapes and enforces protocol defaults', () => {
  assert.equal(cleanStoredProfile(null), null);
  assert.equal(cleanStoredProfile([]), null);
  assert.deepEqual(cleanStoredProfile({ protocol: 'unknown', host: 'ignored.test' }),
    Object.assign(Object.create(null), { protocol: 'local' }));
});
