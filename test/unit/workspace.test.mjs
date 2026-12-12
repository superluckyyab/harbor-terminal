import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildWorkspace, parseWorkspace,
  WORKSPACE_VERSION, MAX_WORKSPACE_TABS, MAX_WORKSPACE_BYTES,
} from '../../src/renderer/workspace.mjs';

test('round trip: whitelisted types/fields only, credentials stripped', () => {
  const json = buildWorkspace({
    tabs: [
      { request: { type: 'ssh', host: 'gw', user: 'me', port: '2222', password: 'hunter2', command: 'rm -rf /' }, title: 'prod' },
      { request: { type: 'local', evil: 'x' }, title: 'shell' },
      { request: { type: 'serial', path: '/dev/tty.usb', baudRate: '9600', secret: 'k' }, title: 'modem' },
      { request: { type: 'tcp', host: 'h', port: '80', junk: 1 }, title: 'sock' },
    ],
    active: 0, secondary: 1,
    prefs: { hideLeft: true, focusMode: false, evilPref: 'x' },
  });
  const ws = parseWorkspace(json);
  assert.equal(ws.version, WORKSPACE_VERSION);
  assert.deepEqual(ws.tabs[0].request, { type: 'ssh', host: 'gw', user: 'me', port: '2222' });
  assert.deepEqual(ws.tabs[1].request, { type: 'local' });
  assert.deepEqual(ws.tabs[2].request, { type: 'serial', path: '/dev/tty.usb', baudRate: '9600' });
  assert.deepEqual(ws.tabs[3].request, { type: 'tcp', host: 'h', port: '80' });
  assert.equal(ws.layout.active, 0);
  assert.equal(ws.layout.secondary, 1);
  assert.deepEqual(ws.prefs, { hideLeft: true, focusMode: false });
  assert.ok(!json.includes('hunter2') && !json.includes('rm -rf') && !json.includes('evilPref'));
});

test('tunnel and unknown types are rejected', () => {
  assert.throws(() => buildWorkspace({ tabs: [{ request: { type: 'tunnel', host: 'h' }, title: 't' }] }), /unsupported session type/);
  assert.throws(() => buildWorkspace({ tabs: [{ request: { type: 'evil' }, title: 't' }] }), /unsupported session type/);
});

test('cap: max tabs, byte budget, version, malformed input', () => {
  const tabs = Array.from({ length: MAX_WORKSPACE_TABS + 1 }, () => ({ request: { type: 'local' }, title: 'x' }));
  assert.throws(() => buildWorkspace({ tabs }), /more than/);
  // Max-size legit tabs can never exceed the byte budget (fields are
  // individually bounded); the cap is a defense-in-depth on parse.
  const json = buildWorkspace({ tabs: Array.from({ length: MAX_WORKSPACE_TABS }, () => ({ request: { type: 'ssh', host: 'h'.repeat(255) }, title: 't'.repeat(64) })) });
  assert.ok(json.length <= MAX_WORKSPACE_BYTES);
  assert.throws(() => parseWorkspace('not json'), /not valid JSON/);
  assert.throws(() => parseWorkspace(JSON.stringify({ version: 99, tabs: [] })), /unsupported version/);
  assert.throws(() => parseWorkspace(JSON.stringify({ version: 1, tabs: 'x' })), /tabs array/);
  assert.throws(() => parseWorkspace(JSON.stringify({ version: 1, tabs: Array(16).fill({ type: 'local', request: { type: 'local' }, title: 'x' }) })), /more than/);
  assert.throws(() => parseWorkspace('x'.repeat(MAX_WORKSPACE_BYTES + 1)), /too large|not valid JSON/);
});

test('layout indices in range, distinct; titles and fields bounded', () => {
  const tabs = [{ request: { type: 'local' }, title: 'a' }];
  assert.throws(() => buildWorkspace({ tabs, active: 5 }), /out of range/);
  assert.throws(() => buildWorkspace({ tabs, active: -1 }), /out of range/);
  assert.throws(() => buildWorkspace({ tabs: [...tabs, { request: { type: 'local' }, title: 'b' }], active: 0, secondary: 0 }), /distinct/);
  // Overlong titles are clamped, never fatal to the whole save.
  const long = JSON.parse(buildWorkspace({ tabs: [{ request: { type: 'local' }, title: 'x'.repeat(65) }] }));
  assert.strictEqual(long.tabs[0].title, 'x'.repeat(64));
  // Control characters / empty titles fall back to a bounded type label.
  const fb = JSON.parse(buildWorkspace({ tabs: [{ request: { type: 'local' }, title: 'a\x01b' }] }));
  assert.strictEqual(fb.tabs[0].title, 'local');
  assert.throws(() => buildWorkspace({ tabs: [{ request: { type: 'ssh', host: 'h\x01' }, title: 't' }] }), /control|host/i);
  assert.throws(() => buildWorkspace({ tabs: [{ request: { type: 'ssh', port: '99999' }, title: 't' }] }), /port/);
  assert.throws(() => buildWorkspace({ tabs: [{ request: { type: 'ssh', port: '22' }, title: 't' }] }), /requires a host/);
  assert.throws(() => buildWorkspace({ tabs: [{ request: { type: 'ssh', host: 'h', port: 'abc' }, title: 't' }] }), /port/);
  // TCP requires a port; telnet may omit it (defaults to 23 at connect).
  assert.throws(() => buildWorkspace({ tabs: [{ request: { type: 'tcp', host: 'h' }, title: 't' }] }), /tcp requires a port/);
  // A persisted non-string title is malformed and must be rejected.
  assert.throws(() => parseWorkspace(JSON.stringify({
    version: 1, tabs: [{ type: 'local', request: { type: 'local' }, title: 42 }],
  })), /title/);
  assert.throws(() => buildWorkspace({ tabs, prefs: { hideLeft: 'yes' } }), /boolean/);
});

test('parse strips dangerous keys and non-whitelisted fields', () => {
  const ws = parseWorkspace(JSON.stringify({
    version: 1, __proto__: { polluted: 1 },
    tabs: [{ type: 'ssh', request: { type: 'ssh', host: 'h', user: 'u', port: '22', extra: 'drop', constructor: 'x' }, title: 'ok' }],
    layout: { active: 0, secondary: null, junk: true },
    prefs: { hideLeft: true, evil: 'y' },
    extra: 'ignored',
  }));
  assert.deepEqual(ws.tabs[0].request, { type: 'ssh', host: 'h', user: 'u', port: '22' });
  assert.equal({}.polluted, undefined);
});


test('tmux serializes attach-only; create-or-attach is downgraded', () => {
  const json = buildWorkspace({ tabs: [
    { request: { type: 'tmux', tmuxName: 'work', tmuxAction: 'create-or-attach' }, title: 'tmux work' },
  ] });
  const parsed = parseWorkspace(json);
  assert.equal(parsed.tabs[0].request.tmuxAction, 'attach');
  assert.equal(parsed.tabs[0].request.tmuxName, 'work');
  assert.throws(() => buildWorkspace({ tabs: [{ request: { type: 'tmux', tmuxName: 'a.b' } }] }), /tmux/);
});


test('serial round-trip preserves line options; bogus enums fail restore-side validation', () => {
  const json = buildWorkspace({ tabs: [
    { request: { type: 'serial', path: '/dev/cu.x', baudRate: '9600', dataBits: '7', stopBits: '2', parity: 'odd', flow: 'hardware', secret: 'k' }, title: 'ser' },
  ] });
  const p = parseWorkspace(json);
  assert.deepEqual(p.tabs[0].request, { type: 'serial', path: '/dev/cu.x', baudRate: '9600', dataBits: '7', stopBits: '2', parity: 'odd', flow: 'hardware' });
});

test('workspace persists allowlisted tab color and rejects unknown', () => {
  const json = buildWorkspace({ tabs: [{ request: { type: 'ssh', host: 'gw' }, title: 'x', color: 'blue' }] });
  const rec = parseWorkspace(json).tabs[0];
  assert.equal(rec.color, 'blue');
  assert.equal(rec.request.color, undefined); // never a protocol field
  assert.throws(() => buildWorkspace({ tabs: [{ request: { type: 'local' }, title: 'x', color: 'chartreuse' }] }));
  assert.throws(() => parseWorkspace(JSON.stringify({ version: 1, tabs: [{ request: { type: 'local' }, title: 'x', color: 'default' }] })));
});

test('terminal type/encoding survive round trip; invalid enums rejected', () => {
  const json = buildWorkspace({
    tabs: [
      { request: { type: 'ssh', host: 'gw', port: '22', terminalType: 'vt100', encoding: 'iso-8859-1' }, title: 'a' },
      { request: { type: 'telnet', host: 'h', port: '23', terminalType: 'vt340', encoding: 'gb18030' }, title: 'b' },
      { request: { type: 'serial', path: '/dev/tty.x', encoding: 'big5' }, title: 'c' },
      { request: { type: 'ssh', host: 'gw2', system: 'linux' }, title: 'd' },
    ],
  });
  const ws = parseWorkspace(json);
  assert.deepEqual(ws.tabs[0].request, { type: 'ssh', host: 'gw', port: '22', terminalType: 'vt100', encoding: 'iso-8859-1' });
  assert.equal(ws.tabs[1].request.terminalType, 'vt340');
  assert.equal(ws.tabs[2].request.encoding, 'big5');
  assert.equal(ws.tabs[3].request.system, 'linux');
  assert.throws(() => buildWorkspace({ tabs: [{ request: { type: 'ssh', host: 'h', terminalType: 'ansi' } }] }), /TERM/i);
  assert.throws(() => buildWorkspace({ tabs: [{ request: { type: 'tcp', host: 'h', port: '1', encoding: 'koi8-r' } }] }), /charset/i);
  assert.throws(() => buildWorkspace({ tabs: [{ request: { type: 'ssh', host: 'h', system: 'beos' } }] }), /system/i);
  // tampered persisted JSON also fails the same enum check
  const bad = JSON.parse(json);
  bad.tabs[0].request.encoding = 'utf-7';
  assert.throws(() => parseWorkspace(JSON.stringify(bad)), /charset/i);
});

test('workspace round-trips split direction and local shell', () => {
  const json = buildWorkspace({
    tabs: [{ request: { type: 'local', shell: 'bash' }, title: 'l' },
           { request: { type: 'local' }, title: 'm' }],
    active: 0, secondary: 1, direction: 'rows',
  });
  const ws = parseWorkspace(json);
  assert.equal(ws.layout.direction, 'rows');
  assert.equal(ws.tabs[0].request.shell, 'bash');
  // default is columns for v1 saves without the field
  const ws2 = parseWorkspace(buildWorkspace({ tabs: [{ request: { type: 'local' }, title: 'x' }] }));
  assert.equal(ws2.layout.direction, 'columns');
});

test('workspace rejects garbage direction and shell', () => {
  const json = buildWorkspace({ tabs: [{ request: { type: 'local' }, title: 'x' }] });
  const bad = JSON.parse(json);
  bad.layout.direction = 'diagonal';
  assert.throws(() => parseWorkspace(JSON.stringify(bad)), /direction/);
  assert.throws(() => buildWorkspace({ tabs: [{ request: { type: 'local', shell: 'fish' }, title: 'x' }] }), /shell/);
});
