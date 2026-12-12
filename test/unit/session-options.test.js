'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const {
  resolveLocalShell,
  resolveSsh,
  resolveSession,
  validatePort,
  validateUsername,
  isValidHost,
  defaultEnv,
} = require('../../src/core/storage/options.cjs');

test('local shell resolves to an absolute executable on macOS', () => {
  const d = resolveLocalShell('darwin');
  assert.equal(d.kind, 'local');
  assert.ok(path.posix.isAbsolute(d.executable));
  assert.match(d.executable, /^\/(bin|usr\/bin)\//);
  assert.deepEqual(d.args, []);
});

test('local shell resolves under SystemRoot on Windows', () => {
  const d = resolveLocalShell('win32');
  assert.equal(d.kind, 'local');
  assert.match(d.executable.toLowerCase(), /system32\\(windowspowershell\\v1\.0\\powershell|cmd)\.exe$/);
  assert.deepEqual(d.args, []);
});

test('local shell rejects unsupported platforms', () => {
  assert.throws(() => resolveLocalShell('linux'), /Unsupported platform/);
});

test('ssh argv: explicit user and port', () => {
  const d = resolveSsh({ host: 'example.com', user: 'alice', port: '2222' }, 'darwin');
  assert.equal(d.executable, '/usr/bin/ssh');
  assert.deepEqual(d.args, ['-p', '2222', '-l', 'alice', '--', 'example.com']);
});

test('ssh argv: omitted user and default port keep args minimal', () => {
  const d = resolveSsh({ host: 'host.internal' }, 'darwin');
  assert.deepEqual(d.args, ['-p', '22', '--', 'host.internal']);
});

test('ssh argv: IPv6 literal host passes through after --', () => {
  const d = resolveSsh({ host: '2001:db8::42', user: 'root' }, 'darwin');
  assert.deepEqual(d.args, ['-p', '22', '-l', 'root', '--', '2001:db8::42']);
});

test('ssh argv: IPv4 host', () => {
  const d = resolveSsh({ host: '192.0.2.10', port: 22 }, 'darwin');
  assert.deepEqual(d.args, ['-p', '22', '--', '192.0.2.10']);
});

test('ssh on Windows uses SystemRoot OpenSSH path when present', () => {
  // On a mac CI/host the file check fails, which must raise the documented
  // missing-client error instead of silently producing a path.
  try {
    const d = resolveSsh({ host: 'example.com' }, 'win32');
    assert.match(d.executable, /System32\\OpenSSH\\ssh\.exe$/i);
  } catch (err) {
    assert.match(err.message, /OpenSSH client not found/);
  }
});

test('rejects flag-injection hosts', () => {
  for (const host of ['-oProxyCommand=x', '-v', '--', '-I evil']) {
    assert.throws(() => resolveSsh({ host }, 'darwin'), /Invalid host/);
  }
});

test('rejects hosts with shell metacharacters and whitespace', () => {
  for (const host of ['a;b', 'a b', 'a|b', 'a`b`', 'a$(x)', 'a\tb', '', 'a/b']) {
    assert.equal(isValidHost(host), false, host);
    assert.throws(() => resolveSsh({ host }, 'darwin'));
  }
});

test('rejects IPv6 zone identifiers and non-string usernames', () => {
  assert.equal(isValidHost('fe80::1%en0'), false);
  assert.equal(isValidHost('fe80::1%25en0'), false);
  for (const bad of [123, ['a'], { toString: () => 'x' }]) {
    assert.throws(() => validateUsername(bad), /Invalid username/);
  }
  assert.throws(() => resolveSsh({ host: 'example.com', user: 'bob ' }, 'darwin'), /Invalid username/);
});

test('accepts DNS names, trailing-dot FQDNs, IPs', () => {
  for (const host of ['example.com', 'host-name.internal.', '10.0.0.1', '::1', 'fe80::1']) {
    assert.equal(isValidHost(host), true, host);
  }
});

test('username validation', () => {
  assert.equal(validateUsername(undefined), null);
  assert.equal(validateUsername(''), null);
  assert.equal(validateUsername('bob_smith-2.x'), 'bob_smith-2.x');
  for (const bad of ['-x', 'a b', 'a;b', 'a@b', '.lead', 'bob ', ' bob', 42, ['b']]) {
    assert.throws(() => validateUsername(bad), /Invalid username/, JSON.stringify(bad));
  }
});

test('port bounds and forms', () => {
  assert.equal(validatePort(undefined), 22);
  assert.equal(validatePort(''), 22);
  assert.equal(validatePort('22'), 22);
  assert.equal(validatePort('65535'), 65535);
  assert.equal(validatePort('1'), 1);
  for (const bad of ['0', '65536', '-1', 'abc', '22x', '0x16', '22.5', ' 22', '22 ']) {
    assert.throws(() => validatePort(bad), /Invalid port/, bad);
  }
  assert.throws(() => validatePort(22.5));
  assert.throws(() => validatePort(0));
});

test('resolveSession rejects malformed requests', () => {
  for (const req of [null, 42, 'ssh', {}, { type: 'exec' }, { type: 'ssh' }, { type: 'ssh', host: '-x' }]) {
    assert.throws(() => resolveSession(req, 'darwin'), undefined, JSON.stringify(req));
  }
});

test('resolveSession returns descriptors without spawning', () => {
  const d = resolveSession({ type: 'local' }, 'darwin');
  assert.equal(d.kind, 'local');
  const s = resolveSession({ type: 'ssh', host: 'example.com' }, 'darwin');
  assert.equal(s.kind, 'ssh');
});

const { resolveSftp, resolveTcp, resolveTelnet, resolveSerial } = require('../../src/core/storage/options.cjs');

test('sftp argv: user and explicit port, IPv4', () => {
  const d = resolveSftp({ host: '10.0.0.5', user: 'alice', port: '2222' }, 'darwin');
  assert.equal(d.executable, '/usr/bin/sftp');
  assert.deepEqual(d.args, ['-P', '2222', '--', 'alice@10.0.0.5']);
});

test('ssh and sftp descriptors expose ssh executable in remote metadata', () => {
  const s = resolveSession({ type: 'ssh', host: 'example.com' }, 'darwin');
  assert.equal(s.executable, '/usr/bin/ssh');
  assert.equal(s.remote.executable, '/usr/bin/ssh');
  assert.deepEqual(
    { host: s.remote.host, user: s.remote.user, port: s.remote.port },
    { host: 'example.com', user: null, port: 22 });
  const f = resolveSftp({ host: '10.0.0.5', user: 'alice', port: '2222' }, 'darwin');
  // The interactive tab is the sftp CLI, but the drop upload spawns
  // the subsystem through ssh -s.
  assert.equal(f.executable, '/usr/bin/sftp');
  assert.equal(f.remote.executable, '/usr/bin/ssh');
  assert.deepEqual(
    { host: f.remote.host, user: f.remote.user, port: f.remote.port },
    { host: '10.0.0.5', user: 'alice', port: 2222 });
});

test('sftp argv: IPv6 host is bracketed for colon parsing', () => {
  const d = resolveSftp({ host: 'fe80::1' }, 'darwin');
  assert.deepEqual(d.args, ['-P', '22', '--', '[fe80::1]']);
});

test('sftp argv: plain hostname default port', () => {
  const d = resolveSftp({ host: 'files.example.com' }, 'darwin');
  assert.deepEqual(d.args, ['-P', '22', '--', 'files.example.com']);
});

test('sftp rejects injection hosts and bad user', () => {
  assert.throws(() => resolveSftp({ host: '-oKex=x' }, 'darwin'));
  assert.throws(() => resolveSftp({ host: 'ok.com', user: 'a;b' }, 'darwin'));
});

test('sftp Windows missing client produces clear error', () => {
  try {
    const d = resolveSftp({ host: 'h' }, 'win32');
    assert.match(d.executable, /System32\\OpenSSH\\sftp\.exe$/i);
  } catch (err) {
    assert.match(err.message, /OpenSSH client not found/);
  }
});

test('tcp descriptor requires a valid port', () => {
  const d = resolveTcp({ host: '127.0.0.1', port: '4000' });
  assert.deepEqual({ kind: d.kind, host: d.host, port: d.port }, { kind: 'tcp', host: '127.0.0.1', port: 4000 });
  assert.equal(d.plaintext, true);
  assert.throws(() => resolveTcp({ host: '127.0.0.1' }), /Port is required/);
  assert.throws(() => resolveTcp({ host: '127.0.0.1', port: '0' }));
});

test('telnet descriptor defaults to 23', () => {
  const d = resolveTelnet({ host: 'telehack.com' });
  assert.equal(d.port, 23);
  assert.equal(d.kind, 'telnet');
  const d2 = resolveTelnet({ host: '::1', port: '2323' });
  assert.equal(d2.port, 2323);
});

test('serial descriptor validates path and baud', () => {
  const d = resolveSerial({ path: '/dev/cu.usbserial-AB1', baudRate: '115200' }, 'darwin');
  assert.equal(d.baudRate, 115200);
  assert.equal(d.dataBits, 8);
  assert.equal(d.stopBits, 1);
  assert.equal(d.parity, 'none');
  for (const p of ['/dev/tty.usbmodem1', '/dev/cu.Bluetooth-Port']) {
    assert.equal(resolveSerial({ path: p }, 'darwin').path, p);
  }
  for (const p of ['/dev/random', '/dev/cu', '/etc/passwd', 'COM1', '/dev/ttyS0', '']) {
    assert.throws(() => resolveSerial({ path: p }, 'darwin'), undefined, p);
  }
  const w = resolveSerial({ path: 'COM3' }, 'win32');
  assert.equal(w.path, 'COM3');
  assert.throws(() => resolveSerial({ path: 'COM0' }, 'win32'));
  assert.throws(() => resolveSerial({ path: '\\\\.\\COM1' }, 'win32'));
  assert.equal(resolveSerial({ path: '/dev/cu.x' }, 'darwin').baudRate, 9600);
  assert.throws(() => resolveSerial({ path: '/dev/cu.x', baudRate: '12345' }, 'darwin'));
});

test('ssh ProxyJump inserts exact -J spec before --', () => {
  const d = resolveSsh({ host: 'target.internal', user: 'me', port: '22',
    jumpHost: 'bastion.example.com', jumpUser: 'ops', jumpPort: '2222' }, 'darwin');
  assert.deepEqual(d.args, [
    '-p', '22', '-l', 'me',
    '-J', 'ops@bastion.example.com:2222',
    '--', 'target.internal',
  ]);
  assert.deepEqual(d.remote.jump, { host: 'bastion.example.com', user: 'ops', port: 2222 });
});

test('ssh jump defaults port 22, optional user; IPv6 jump host bracketed', () => {
  const d = resolveSsh({ host: 't', jumpHost: '2001:db8::99' }, 'darwin');
  assert.ok(d.args.includes('-J'));
  assert.ok(d.args.includes('[2001:db8::99]:22'));
  assert.deepEqual(d.remote.jump, { host: '2001:db8::99', user: null, port: 22 });
});

test('ssh no-jump argv is byte-identical to legacy', () => {
  const d = resolveSsh({ host: 'h', user: 'u', port: '2200' }, 'darwin');
  assert.deepEqual(d.args, ['-p', '2200', '-l', 'u', '--', 'h']);
  assert.equal(d.remote.jump, null);
});

test('ssh jump user/port without jump host rejected; jump input validated', () => {
  assert.throws(() => resolveSsh({ host: 'h', jumpUser: 'u' }, 'darwin'), /jump host/i);
  assert.throws(() => resolveSsh({ host: 'h', jumpPort: '2222' }, 'darwin'), /jump host/i);
  assert.throws(() => resolveSsh({ host: 'h', jumpHost: 'bad host' }, 'darwin'), /Invalid host/);
  assert.throws(() => resolveSsh({ host: 'h', jumpHost: '-oBad' }, 'darwin'));
  assert.throws(() => resolveSsh({ host: 'h', jumpHost: 'b', jumpPort: '0' }, 'darwin'), /port/i);
  assert.throws(() => resolveSsh({ host: 'h', jumpHost: 'b', jumpUser: 'x;' }, 'darwin'), /Invalid username/);
});

test('sftp descriptor remote carries no jump (CLI-only feature)', () => {
  const f = resolveSftp({ host: 'h' }, 'darwin');
  assert.equal(f.remote.jump, undefined);
});

test('serial line options: defaults 8-N-1 no flow; enums normalized', () => {
  const d = resolveSerial({ path: '/dev/cu.fake' }, 'darwin');
  assert.deepEqual({ dataBits: d.dataBits, stopBits: d.stopBits, parity: d.parity,
    rtscts: d.rtscts, xon: d.xon, xoff: d.xoff },
    { dataBits: 8, stopBits: 1, parity: 'none', rtscts: false, xon: false, xoff: false });
  const hw = resolveSerial({ path: '/dev/cu.fake', dataBits: '7', stopBits: '2', parity: 'even', flow: 'hardware' }, 'darwin');
  assert.deepEqual({ dataBits: hw.dataBits, stopBits: hw.stopBits, parity: hw.parity,
    rtscts: hw.rtscts, xon: hw.xon, xoff: hw.xoff },
    { dataBits: 7, stopBits: 2, parity: 'even', rtscts: true, xon: false, xoff: false });
  const sw = resolveSerial({ path: '/dev/cu.fake', flow: 'software' }, 'darwin');
  assert.deepEqual({ rtscts: sw.rtscts, xon: sw.xon, xoff: sw.xoff }, { rtscts: false, xon: true, xoff: true });
  assert.match(hw.label, /9600-7E2/);
});

test('serial rejects unsupported enums and non-portable combos', () => {
  for (const v of ['9', 4, 'x']) assert.throws(() => resolveSerial({ path: '/dev/cu.f', dataBits: v }, 'darwin'), /data bits/i);
  for (const v of ['1.5', 0, 'x']) assert.throws(() => resolveSerial({ path: '/dev/cu.f', stopBits: v }, 'darwin'), /stop bits/i);
  assert.throws(() => resolveSerial({ path: '/dev/cu.f', parity: 'mark' }, 'darwin'), /parity/i);
  assert.throws(() => resolveSerial({ path: '/dev/cu.f', parity: 'space' }, 'darwin'), /parity/i);
  assert.throws(() => resolveSerial({ path: '/dev/cu.f', flow: 'dtc' }, 'darwin'), /flow/i);
});


test('serial rejects the invalid 5-data-bits + 2-stop-bits combo on all platforms', () => {
  for (const p of ['darwin', 'win32']) {
    assert.throws(() => resolveSerial({ path: p === 'win32' ? 'COM3' : '/dev/cu.f',
      dataBits: '5', stopBits: '2' }, p), /5 data bits cannot be used with 2 stop bits/);
  }
  // 5+1 and 8+2 remain legal.
  assert.equal(resolveSerial({ path: '/dev/cu.f', dataBits: '5', stopBits: '1' }, 'darwin').stopBits, 1);
  assert.equal(resolveSerial({ path: '/dev/cu.f', dataBits: '8', stopBits: '2' }, 'darwin').dataBits, 8);
});

const { validateIdentityFile } = require('../../src/core/storage/options.cjs');

test('validateIdentityFile: absolute POSIX paths pass on darwin, everything else fails', () => {
  assert.equal(validateIdentityFile('/Users/me/.ssh/id_ed25519', 'darwin'), '/Users/me/.ssh/id_ed25519');
  assert.equal(validateIdentityFile('/keys/with space/key.pem', 'darwin'), '/keys/with space/key.pem');
  for (const bad of [
    'relative/key', '~/key', 'key', '', '/path with$var', '/path%enc',
    '/q"uote', "/q'uote", '/tick`', 'a'.repeat(1025), 'has\ttab', 'has\nnl',
    '\\\\server\\share\\key', 42, null, {},
  ]) {
    assert.throws(() => validateIdentityFile(bad, 'darwin'), /Identity file/);
  }
});

test('validateIdentityFile: windows requires drive-absolute, rejects UNC', () => {
  assert.equal(validateIdentityFile('C:\\keys\\id_rsa', 'win32'), 'C:\\keys\\id_rsa');
  assert.equal(validateIdentityFile('D:/keys/id_rsa', 'win32'), 'D:/keys/id_rsa');
  for (const bad of ['\\\\srv\\s\\k', 'C:relative\\k', '/posix/path', 'C:', '1:\\k']) {
    assert.throws(() => validateIdentityFile(bad, 'win32'), /Identity file/);
  }
});

test('validateIdentityFile: rejects ADS/device paths, reserved chars, directories', () => {
  for (const bad of [
    'C:\\keys\\id:ads',          // alternate data stream colon
    'C:\\keys\\id*.pem',         // wildcard
    'C:\\keys\\id?.pem',
    'C:\\keys\\NUL',             // DOS device name even when absolute
    'D:\\keys\\COM1',
    'C:\\keys\\dir\\',           // trailing separator = directory
  ]) {
    assert.throws(() => validateIdentityFile(bad, 'win32'), /Identity file/);
  }
  assert.throws(() => validateIdentityFile('/keys/dir/', 'darwin'), /Identity file/);
});

test('resolveSsh: identityFile adds -i + IdentitiesOnly before -- and remote marker', () => {
  const d = resolveSsh({ host: 'h.internal', user: 'me', port: '22', identityFile: '/keys/id_ed25519' }, 'darwin');
  assert.deepEqual(d.args, ['-p', '22', '-l', 'me', '-i', '/keys/id_ed25519', '-o', 'IdentitiesOnly=yes', '--', 'h.internal']);
  assert.equal(d.remote.identityFile, '/keys/id_ed25519');
  // jump stays ordered after identity
  const j = resolveSsh({ host: 'h', identityFile: '/k', jumpHost: 'bast', jumpUser: 'b', jumpPort: '24' }, 'darwin');
  assert.deepEqual(j.args, ['-p', '22', '-i', '/k', '-o', 'IdentitiesOnly=yes', '-J', 'b@bast:24', '--', 'h']);
  // omitted and empty keep the default argv/remote shape
  const none = resolveSsh({ host: 'h' }, 'darwin');
  assert.equal('identityFile' in none.remote, false);
  assert.deepEqual(none.args, ['-p', '22', '--', 'h']);
  assert.throws(() => resolveSsh({ host: 'h', identityFile: 'rel/key' }, 'darwin'), /Identity file/);
});

test('resolveSession: terminal type + encoding propagate and validate', () => {
  const d = resolveSession({ type: 'ssh', host: 'h', port: '22', terminalType: 'vt100', encoding: 'iso-8859-1' }, 'darwin');
  assert.equal(d.terminalType, 'vt100');
  assert.equal(d.encoding, 'iso-8859-1');
  const t = resolveSession({ type: 'telnet', host: 'h', terminalType: 'vt220' }, 'darwin');
  assert.equal(t.terminalType, 'vt220');
  // legacy defaults preserved
  const d2 = resolveSession({ type: 'ssh', host: 'h' }, 'darwin');
  assert.equal(d2.terminalType, 'xterm-256color');
  assert.equal(d2.encoding, 'utf8');
  assert.equal(defaultEnv(d2.terminalType).TERM, 'xterm-256color');
  assert.equal(defaultEnv('vt520').TERM, 'vt520');
});

test('resolveSession: unsupported terminal/encoding rejected centrally', () => {
  assert.throws(() => resolveSession({ type: 'ssh', host: 'h', terminalType: 'ansi' }, 'darwin'), /terminal type/i);
  assert.throws(() => resolveSession({ type: 'tcp', host: 'h', port: '9', terminalType: 'xterm' }, 'darwin'), /not meaningful/);
  assert.throws(() => resolveSession({ type: 'serial', path: '/dev/cu.x', terminalType: 'xterm' }, 'darwin'), /not meaningful/);
  assert.throws(() => resolveSession({ type: 'ssh', host: 'h', encoding: 'koi8-r' }, 'darwin'), /encoding/i);
  // SFTP/tunnel stay UTF-8; ConPTY is UTF-8 only on Windows.
  assert.throws(() => resolveSession({ type: 'sftp', host: 'h', encoding: 'gb18030' }, 'darwin'), /not supported/);
  assert.throws(() => resolveSession({ type: 'local', encoding: 'gb18030' }, 'win32'), /not supported/);
  // Byte transports honor the full list on every platform.
  const tp = resolveSession({ type: 'tcp', host: 'h', port: '9', encoding: 'big5' }, 'win32');
  assert.equal(tp.encoding, 'big5');
  const sr = resolveSession({ type: 'serial', path: 'COM7', encoding: 'shift_jis' }, 'win32');
  assert.equal(sr.encoding, 'shift_jis');
});

test('resolveSession: system enum validated, auto never reaches descriptor', () => {
  const ts = require('../../src/core/terminal/settings.cjs');
  const ok = resolveSession({ type: 'tcp', host: 'h', port: '9', system: 'linux' }, 'darwin');
  assert.equal(ok.system, 'linux');
  const auto = resolveSession({ type: 'tcp', host: 'h', port: '9', system: 'auto' }, 'darwin');
  assert.equal(auto.system, undefined); // 'auto' is a UI hint, not stored
  const absent = resolveSession({ type: 'tcp', host: 'h', port: '9' }, 'darwin');
  assert.equal(absent.system, undefined);
  assert.throws(() => resolveSession({ type: 'tcp', host: 'h', port: '9', system: 'beos' }, 'darwin'), /system/i);
  // effectiveSystem: auto maps local to the OS, remote stays generic.
  assert.equal(ts.effectiveSystem('auto', 'local', 'darwin'), 'macos');
  assert.equal(ts.effectiveSystem('auto', 'local', 'win32'), 'powershell');
  assert.equal(ts.effectiveSystem('auto', 'ssh', 'darwin'), 'generic');
  assert.equal(ts.effectiveSystem('auto', 'tmux', 'win32'), 'powershell');
  assert.equal(ts.effectiveSystem('linux', 'ssh', 'darwin'), 'linux');
  assert.equal(ts.resolveSystemChoice(''), 'auto');
  assert.throws(() => ts.resolveSystemChoice('DOS'), /system/i);
});

// --- shell selection ---
test('local shell choice resolves fixed macOS paths', { skip: process.platform !== 'darwin' }, () => {
  const d = resolveSession({ type: 'local', shell: 'sh' }, 'darwin');
  assert.equal(d.executable, '/bin/sh');
  assert.equal(d.shell, 'sh');
  const z = resolveSession({ type: 'local', shell: 'zsh' }, 'darwin');
  assert.equal(z.executable, '/bin/zsh');
});

test('invalid or foreign shell choice rejected, explicit missing shell rejected', () => {
  assert.throws(() => resolveSession({ type: 'local', shell: 'bogus' }, 'darwin'), /Invalid shell/);
  assert.throws(() => resolveSession({ type: 'local', shell: 'powershell' }, 'darwin'), /macOS shell/);
  assert.throws(() => resolveSession({ type: 'local', shell: 'fish' }, 'darwin'), /Invalid shell/);
});

test('shell field rejected for non-local protocols', () => {
  assert.throws(() => resolveSession({ type: 'tcp', host: 'h', port: '22', shell: 'sh' }, 'darwin'), /local sessions/);
  assert.throws(() => resolveSession({ type: 'ssh', host: 'h', shell: 'zsh' }, 'darwin'), /local sessions/);
});

test('auto shell keeps platform default behavior', () => {
  const d = resolveSession({ type: 'local', shell: 'auto' }, 'darwin');
  assert.ok(['/bin/zsh', '/bin/sh'].includes(d.executable));
});
