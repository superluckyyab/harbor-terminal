'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const {
  OUTPUT_FIELDS, buildSourceCommand, parseJournalLine, parseSyslogLine, createLineSplitter,
  validCustomLogCommand, sanitizeDefaultApp, parseAutoLogLine,
} = require('../../src/core/logs/journal.cjs');

test('custom log commands accept bounded printable UTF-8 and reject controls', () => {
  for (const value of ['tail -f /var/log/app.log | grep 错误', 'é'.repeat(2048), 'x'.repeat(4096)]) {
    assert.equal(validCustomLogCommand(value), true);
  }
  for (const value of [null, '', '   ', 'echo\nnext', 'a\tb', 'a\u202eb', '\ud800',
    'é'.repeat(2049), 'x'.repeat(4097), 'a\u2028b']) {
    assert.equal(validCustomLogCommand(value), false);
  }
  assert.equal(sanitizeDefaultApp('  app\u202e  '), 'app');
  assert.equal(sanitizeDefaultApp(null), '');
});

test('automatic parser recognizes journal, syslog, device, timestamped and plain lines', () => {
  const now = new Date(2026, 11, 28, 3, 0, 0).getTime();
  const options = { defaultApp: ' device ' };
  const journal = parseAutoLogLine('{"MESSAGE":"journal","_TRANSPORT":"kernel"}', now, options);
  assert.deepEqual([journal.app, journal.layer, journal.message], ['device', 'kernel', 'journal']);
  assert.equal(parseAutoLogLine('{"MESSAGE":"ok","SYSLOG_IDENTIFIER":"named"}', now, options).app, 'named');
  for (const [line, app] of [
    ['2026-12-26T12:00:00Z host web[1]: request', 'web'],
    ['Sat Dec 26 12:00:00 2026 daemon.info dnsmasq[2]: query', 'dnsmasq'],
    ['Dec 26 12:00:00 host sshd[3]: login', 'sshd'],
  ]) assert.equal(parseAutoLogLine(line, now, options).app, app);
  const device = parseAutoLogLine('[02:54:37] 123 worker[42]: [WARN] started', now, options);
  assert.deepEqual([device.app, device.pid, device.level, device.message],
    ['worker', '42', 4, 'started']);
  assert.equal(device.time, new Date(2026, 11, 28, 2, 54, 37).getTime());
  const iso = parseAutoLogLine('2026-12-28 02:54:37.745 NOTE worker[7]: started', now, options);
  assert.deepEqual([iso.app, iso.pid, iso.level, iso.message], ['worker', '7', 5, 'started']);
  assert.equal(iso.time, Date.parse('2026-12-28T02:54:37.745'));
  const embeddedText = '12-28 02:54:37.745 --ExecutePush-- payload';
  const embedded = parseAutoLogLine(embeddedText, now, options);
  assert.equal(embedded.time, new Date(2026, 11, 28, 2, 54, 37, 745).getTime());
  assert.equal(embedded.app, 'device');
  assert.equal(embedded.message, embeddedText);
  const rollover = parseAutoLogLine('12-31 23:59:59.1 old', new Date(2026, 0, 1, 0, 1).getTime());
  assert.equal(rollover.time, new Date(2025, 11, 31, 23, 59, 59, 100).getTime());
  assert.deepEqual([parseAutoLogLine('plain text\r', now, options).app,
    parseAutoLogLine('plain text\r', now, options).message], ['device', 'plain text']);
  assert.equal(parseAutoLogLine('  ', now, options), null);
  assert.equal(parseAutoLogLine(null, now, options), null);
  assert.equal(parseAutoLogLine('{"unrelated":true}', now, options).message, '{"unrelated":true}');
});

test('journal parser accepts message strings, bytes and arrays and derives metadata', () => {
  const base = {
    __REALTIME_TIMESTAMP: '1700000000123456',
    SYSLOG_IDENTIFIER: 'sshd',
    _COMM: 'ignored',
    _PID: '442',
    _SYSTEMD_UNIT: 'sshd.service',
    PRIORITY: '3',
    _TRANSPORT: 'journal',
    __CURSOR: `s=${'a'.repeat(32)};i=1a2b;b=${'b'.repeat(32)};m=1700000000123456;t=1700000000123456;x=0`,
  };
  assert.deepEqual(parseJournalLine({ ...base, MESSAGE: 'Accepted publickey' }, 1), {
    time: 1700000000123, app: 'sshd', unit: 'sshd.service', pid: '442', level: 3,
    layer: 'system', message: 'Accepted publickey',
    cursor: `s=${'a'.repeat(32)};i=1a2b;b=${'b'.repeat(32)};m=1700000000123456;t=1700000000123456;x=0`,
  });
  assert.equal(parseJournalLine({ ...base, MESSAGE: [65, 66, 67] }).message, 'ABC');
  assert.equal(parseJournalLine({ ...base, MESSAGE: ['one', 'two'] }).message, 'one ↵ two');
  assert.equal(parseJournalLine({ ...base, MESSAGE: null }).message, '');
  assert.equal(parseJournalLine({ ...base, SYSLOG_IDENTIFIER: '', _COMM: '', _SYSTEMD_UNIT: 'user@1000.service', MESSAGE: 'x' }).app, 'user@1000.service');
  assert.equal(parseJournalLine({ ...base, _SYSTEMD_USER_UNIT: 'app.service', MESSAGE: 'x' }).layer, 'user');
  assert.equal(parseJournalLine({ ...base, _TRANSPORT: 'kernel', MESSAGE: 'x' }).layer, 'kernel');
  assert.equal(parseJournalLine('{bad json'), null);
  assert.equal(parseJournalLine(null), null);
});

test('journal and syslog parsers sanitize controls and classify RFC3164 records', () => {
  const journal = parseJournalLine({
    MESSAGE: 'safe\ttext\nnext\u001b[31m\u202e',
    _COMM: 'kern\u009b\u202e',
    _TRANSPORT: 'kernel',
  }, 55);
  assert.equal(journal.time, 55);
  assert.equal(journal.app, 'kern');
  assert.equal(journal.layer, 'kernel');
  assert.equal(journal.message, 'safe text ↵ next[31m');
  const syslog = parseSyslogLine('<13>May 30 12:34:56 edge sshd[4321]: Accepted password for alice', Date.parse('2025-05-30T12:35:00Z'));
  assert.equal(syslog.app, 'sshd');
  assert.equal(syslog.pid, '4321');
  assert.equal(syslog.level, 5);
  assert.equal(syslog.message, 'Accepted password for alice');
  assert.equal(syslog.layer, 'other');
  const unknown = parseSyslogLine('plain line with \u001b[2J control');
  assert.equal(unknown.app, 'unknown');
  assert.equal(unknown.message, 'plain line with [2J control');
});

test('syslog parser accepts ISO, OpenWrt and BusyBox formats with severity names', () => {
  const iso = parseSyslogLine('2026-12-26T12:00:00.123456+08:00 host app[1]: message', 0);
  assert.equal(iso.time, Date.parse('2026-12-26T12:00:00.123456+08:00'));
  assert.deepEqual([iso.app, iso.pid, iso.message], ['app', '1', 'message']);
  const openWrt = parseSyslogLine('Sat Dec 26 12:00:00 2026 daemon.info dnsmasq[1]: query[HTTPS] example.test', 0);
  assert.deepEqual([openWrt.app, openWrt.pid, openWrt.level], ['dnsmasq', '1', 6]);
  assert.equal(openWrt.message, 'query[HTTPS] example.test');
  const busyBox = parseSyslogLine('Dec 26 12:00:00 host daemon.warning app[7]: started', 0);
  assert.deepEqual([busyBox.app, busyBox.pid, busyBox.level], ['app', '7', 4]);
  const kernel = parseSyslogLine('Dec 26 12:00:00 host kern.info kernel: [ 123.456] eth0: Link is Up', 0);
  assert.equal(kernel.app, 'kernel');
  assert.equal(kernel.message, 'eth0: Link is Up');
  assert.equal(kernel.level, 6);
});

test('source command quotes arguments, probes output-fields and resumes from a strict cursor', {
  skip: process.platform === 'win32',
}, async (t) => {
  assert.doesNotMatch(OUTPUT_FIELDS, /__CURSOR|__REALTIME_TIMESTAMP/);
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'harbor-log-command-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const bin = path.join(root, 'bin');
  await fsp.mkdir(bin);
  const log = path.join(root, 'args.txt');
  const journalctl = path.join(bin, 'journalctl');
  const writeStub = async (supports) => {
    const script = `#!/bin/sh\nif [ "$1" = "--help" ]; then ${supports ? "echo '--output-fields'" : "echo help"}; exit 0; fi\nprintf '%s\\\\n' "$*" >> "$LOG_ARGS"\nprintf 'stub journal output\\\\n'\n`;
    await fsp.writeFile(journalctl, script, { mode: 0o700 });
    await fsp.chmod(journalctl, 0o700);
  };
  await writeStub(true);
  const pathValue = `${bin}:${process.env.PATH || ''}`;
  const command = buildSourceCommand({
    cursor: `s=${'a'.repeat(32)};i=1a2b;b=${'b'.repeat(32)};m=1700000000123456;t=1700000000123456;x=0`, lines: 12,
  });
  const result = spawnSync('/bin/sh', ['-c', command], {
    encoding: 'utf8',
    env: { ...process.env, PATH: pathValue, LOG_ARGS: log },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /HARBOR-LOG-SOURCE journal/);
  assert.match(await fsp.readFile(log, 'utf8'),
    /--after-cursor=s=a{32};i=1a2b;b=b{32};m=1700000000123456;t=1700000000123456;x=0/);
  assert.match(await fsp.readFile(log, 'utf8'), new RegExp(`--output-fields=${OUTPUT_FIELDS}`));
  assert.doesNotMatch(buildSourceCommand({ cursor: "x'; touch /tmp/nope", lines: 12 }), /touch/);
  assert.match(buildSourceCommand({ cursor: 'bad cursor', resume: true }), /"-n" "0"/);
  assert.doesNotMatch(buildSourceCommand({
    cursor: `s=${'a'.repeat(32)};i=1a2b;b=${'b'.repeat(32)};m=1700000000123456;t=1700000000123456;x=0`,
  }), /__CURSOR|REALTIME_TIMESTAMP/);
  assert.doesNotMatch(buildSourceCommand(), /\n/);
  await writeStub(false);
  const unsupported = spawnSync('/bin/sh', ['-c', buildSourceCommand()], {
    encoding: 'utf8',
    env: { ...process.env, PATH: pathValue, LOG_ARGS: log },
  });
  assert.equal(unsupported.status, 0, unsupported.stderr);
  assert.doesNotMatch((await fsp.readFile(log, 'utf8')).split('\n').at(-2) || '', /--output-fields=/);
  assert.match(buildSourceCommand({ resume: true }), /tail -n 0 -F \/var\/log\/syslog/);
});

test('source command falls back to logread and marks an unavailable source', {
  skip: process.platform === 'win32',
}, async (t) => {
  for (const file of ['/var/log/syslog', '/var/log/messages']) {
    if (await fsp.access(file).then(() => true, () => false)) {
      t.skip(`${file} is present`);
      return;
    }
  }
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'harbor-log-fallback-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const bin = path.join(root, 'bin');
  await fsp.mkdir(bin);
  const logread = path.join(bin, 'logread');
  const argsFile = path.join(root, 'args.txt');
  const grep = path.join(bin, 'grep');
  await fsp.symlink('/bin/sh', path.join(bin, 'sh'));
  await fsp.writeFile(grep, [
    '#!/bin/sh',
    'pattern="$3"',
    'while IFS= read -r line; do case "$line" in *"$pattern"*) exit 0 ;; esac; done',
    'exit 1',
    '',
  ].join('\n'), { mode: 0o700 });
  await fsp.chmod(grep, 0o700);
  const writeLogread = async (help) => {
    await fsp.writeFile(logread, [
      '#!/bin/sh',
      `if [ "$1" = "--help" ]; then printf "%s\\\\n" ${JSON.stringify(help)}; exit 0; fi`,
      `printf "%s\\\\n" "$*" >> "${argsFile}"`,
      `if [ "$#" = 0 ]; then echo old; echo recent; else echo 'router log'; fi`,
      '',
    ].join('\n'), { mode: 0o700 });
    await fsp.chmod(logread, 0o700);
  };
  await writeLogread('Usage: logread -f');
  const env = { ...process.env, PATH: bin };
  await fsp.symlink('/usr/bin/tail', path.join(bin, 'tail'));
  const fallback = spawnSync('/bin/sh', ['-c', buildSourceCommand()], {
    encoding: 'utf8',
    env: { ...process.env, PATH: bin },
  });
  assert.equal(fallback.status, 0, fallback.stderr);
  assert.match(fallback.stdout, /HARBOR-LOG-SOURCE syslog/);
  assert.match(fallback.stdout, /router log/);
  assert.match(buildSourceCommand(), /HARBOR-LOG-SOURCE none/);
  await fsp.writeFile(argsFile, '');
  await writeLogread('Usage: logread -f -l N');
  const openWrt = spawnSync('/bin/sh', ['-c', buildSourceCommand({ lines: 12 })], {
    encoding: 'utf8',
    env,
  });
  assert.equal(openWrt.status, 0, openWrt.stderr);
  assert.match((await fsp.readFile(argsFile, 'utf8')).trim(), /^-f -l 12$/);
  await fsp.writeFile(argsFile, '');
  await writeLogread('Usage: logread -f');
  const busyBox = spawnSync('/bin/sh', ['-c', buildSourceCommand({ lines: 1 })], {
    encoding: 'utf8',
    env,
  });
  assert.equal(busyBox.status, 0, busyBox.stderr);
  assert.equal((await fsp.readFile(argsFile, 'utf8')).trim(), '-f');
  assert.equal(busyBox.stdout, 'HARBOR-LOG-SOURCE syslog\nrecent\nrouter log\n');
  const resumed = spawnSync('/bin/sh', ['-c', buildSourceCommand({ lines: 1, resume: true })], {
    encoding: 'utf8',
    env,
  });
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.equal(resumed.stdout, 'HARBOR-LOG-SOURCE syslog\nrouter log\n');
  await fsp.writeFile(path.join(bin, 'journalctl'), '#!/bin/sh\necho journal\n', { mode: 0o700 });
  const preferred = spawnSync('/bin/sh', ['-c', buildSourceCommand({ preferSyslog: true, lines: 1 })], {
    encoding: 'utf8',
    env,
  });
  assert.equal(preferred.status, 0, preferred.stderr);
  assert.equal(preferred.stdout, busyBox.stdout);
});

test('line splitter joins split UTF-8, caps memory and counts dropped lines', () => {
  const lines = [];
  const splitter = createLineSplitter({ maxLineBytes: 5, onLine: (line) => lines.push(line) });
  const encoded = Buffer.from('好\n123456789\nok');
  splitter.push(encoded.subarray(0, 2));
  splitter.push(encoded.subarray(2, 8));
  splitter.push(encoded.subarray(8));
  splitter.end();
  assert.deepEqual(lines, ['好', 'ok']);
  assert.equal(splitter.dropped, 1);
  assert.equal(splitter.bufferedBytes, 0);
});
