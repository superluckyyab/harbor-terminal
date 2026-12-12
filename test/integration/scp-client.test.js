'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough, Writable } = require('node:stream');
const cp = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { scpDownload, scpUpload, scpArgv, validateScpPath, ScpError, MAX_FILE } = require('../../src/core/transfer/scp/client.cjs');

// Fake child: `script(stdinBufSoFar, push, exit)` mirrors the real wire peer —
// a download source must NOT emit anything until stdin carries the initial \0.
function fakeProc(script) {
  const proc = new EventEmitter();
  let inbuf = Buffer.alloc(0);
  let ended = false;
  const push = (b) => proc.stdout.write(Buffer.isBuffer(b) ? b : Buffer.from(b, 'latin1'));
  const exit = (code = 0) => {
    // Real child never touches our stdin — it ends its stdout and exits.
    proc.stdout.end();
    setImmediate(() => { proc.exitCode = code; proc.emit('exit', code, null); proc.emit('close', code, null); });
  };
  proc.stdin = new Writable({
    write(chunk, _enc, cb) {
      inbuf = Buffer.concat([inbuf, chunk]);
      script(inbuf, push, exit, chunk);
      cb();
    },
    final(cb) { ended = true; cb(); },
  });
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.kill = () => { proc.killedFlag = true; if (!proc.exitCode) { proc.emit('exit', 137, null); proc.emit('close', 137, null); } return true; };
  proc.stdin.chunks = () => inbuf;
  proc.stdinEnded = () => ended;
  script(Buffer.alloc(0), push, exit, Buffer.alloc(0));
  return proc;
}

const DESC = { host: 'gw', user: 'me', port: 2222 };

test('argv is exact fixed ssh form with approved scp command string', () => {
  assert.deepEqual(scpArgv(DESC, 'f', '/var/data/file.txt'), [
    '-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
    '-o', 'ClearAllForwardings=yes', '-o', 'PermitLocalCommand=no',
    '-p', '2222', '-l', 'me', '--', 'gw', 'scp -f -- /var/data/file.txt',
  ]);
  const up = scpArgv({ host: 'h', port: 22, jump: { host: 'b', user: 'ops', port: 22 } }, 't', '/x/y');
  assert.deepEqual(up.slice(-3), ['--', 'h', 'scp -t -- /x/y']);
  assert.ok(up.includes('-J'));
});

test('validateScpPath: strict ASCII components, no traversal/metachars', () => {
  assert.equal(validateScpPath('/a/b_c-d.e'), 'b_c-d.e');
  for (const p of ['', 'rel/path', '/', '/a//b', '/a/../b', '/./x', '/../x',
    '/a b', '/a;b', '/a|b', '/a$b', '/a`b`', "/a'b", '/a"b', '/a\\nb',
    '/a\nb', '/~x', '/a*b', '/a?b', '/a/b/', '/a/' + 'x'.repeat(129), 'a'.repeat(513),
    '/d' + '/e'.repeat(300), '/é/x', '/a\x7fb']) {
    assert.throws(() => validateScpPath(p), ScpError, JSON.stringify(p));
  }
});

// Real-protocol download script: sends nothing until it sees the initial NUL.
const dlScript = (payload) => (inb, push, exit) => {
  if (inb.length === 0) return;                     // waits for sink \0
  if (inb.length === 1 && inb[0] === 0) {           // initial ACK → header
    push('C0644 ');
    push(`${payload.length} file.txt\n`);
    return;
  }
  if (inb.length === 2 && inb[1] === 0) {           // header ACK → data + \0
    push(payload.subarray(0, Math.ceil(payload.length / 2)));
    push(payload.subarray(Math.ceil(payload.length / 2)));
    push(Buffer.from([0]));
    return;
  }
  if (inb.length === 3 && inb[2] === 0) exit(0);    // final ACK → clean exit
};

test('download: initial NUL required, byte-exact, fragmented, exit 0', async () => {
  const proc = fakeProc(dlScript(Buffer.from('hello world')));
  const data = await scpDownload(DESC, '/v/file.txt', { spawn: () => proc });
  assert.equal(data.toString(), 'hello world');
  assert.equal(proc.stdin.chunks()[0], 0);          // initial ACK sent first
  assert.equal(proc.stdin.chunks().length, 3);      // initial + header + final ACKs
  assert.ok(proc.stdinEnded());
});

test('download: name mismatch, wrong record, oversize, error byte all reject', async () => {
  for (const [hdr, re] of [
    ['C0644 5 other.txt\n', /name mismatch/i],
    ['D0755 0 dir\n', /unexpected SCP record/i],
    [`C0644 ${MAX_FILE + 1} file.txt\n`, /out of bounds/i],
    ['E\n', /unexpected SCP record/i],
    ['\x02scp: /x: No such file\n', /remote: scp/i],
    ['Czzzz 5 f\n', /malformed|unexpected/i],
  ]) {
    const proc = fakeProc((inb, push) => {
      if (inb.length === 1 && inb[0] === 0) push(hdr); // after initial ACK
    });
    await assert.rejects(() => scpDownload(DESC, '/v/file.txt', { spawn: () => proc }), re, JSON.stringify(hdr));
  }
});

test('download: missing final marker, trailing bytes, nonzero exit after ACK all reject', async () => {
  const mk = (tail) => fakeProc((inb, push, exit) => {
    if (inb.length === 1) { push('C0644 2 file.txt\n'); return; }
    if (inb.length === 2) { push('ok'); tail(push); return; }
    if (inb.length === 3) exit(0);
  });
  await assert.rejects(() => scpDownload(DESC, '/v/file.txt',
    { spawn: () => mk((p) => p('\x01x\n')) }));
  // trailing bytes after completion marker
  const trail = fakeProc((inb, push, exit) => {
    if (inb.length === 1) { push('C0644 2 file.txt\n'); return; }
    if (inb.length === 2) { push('ok'); push('\x00EXTRA'); return; }
    if (inb.length === 3) exit(0);
  });
  await assert.rejects(() => scpDownload(DESC, '/v/file.txt', { spawn: () => trail }), /trailing bytes/);
  // ACKs everything but exits 1
  const bad = fakeProc((inb, push, exit) => {
    if (inb.length === 1) { push('C0644 2 file.txt\n'); return; }
    if (inb.length === 2) { push('ok'); push('\x00'); return; }
    if (inb.length === 3) { proc2Exit(exit); }
  });
  const proc2Exit = (exit) => exit(1);
  await assert.rejects(() => scpDownload(DESC, '/v/file.txt', { spawn: () => bad }), /scp exited 1/);
});

test('upload: exact ACK sequence and wire bytes, exit 0 required', async () => {
  const seen = [];
  const proc = fakeProc((inb, push, exit, chunk) => {
    if (chunk.length) seen.push(chunk.toString('latin1'));
    if (inb.length === 0) { push(Buffer.from([0])); return; }       // sink ready
    if (seen.length === 1) { push(Buffer.from([0])); return; }     // header ACK
    if (seen.length === 3) { push(Buffer.from([0])); exit(0); }    // final ACK
  });
  await scpUpload(DESC, '/v/file.txt', Buffer.from('hi!'), { spawn: () => proc });
  assert.equal(seen[0], 'C0644 3 file.txt\n');
  assert.equal(seen[1], 'hi!');
  assert.equal(seen[2], '\x00');
  assert.ok(proc.stdinEnded());
});

test('upload: remote rejects header; nonzero exit after ACK rejects', async () => {
  const rej = fakeProc((inb, push) => {
    if (inb.length === 0) { push(Buffer.from([0])); return; }
    push('\x02scp: /v: Permission denied\n');
  });
  await assert.rejects(() => scpUpload(DESC, '/v/file.txt', Buffer.from('x'), { spawn: () => rej }), /Permission denied/);
  const seen2 = [];
  const bad = fakeProc((inb, push, exit, chunk) => {
    if (chunk.length) seen2.push(chunk);
    if (inb.length === 0) { push(Buffer.from([0])); return; }   // ready
    if (seen2.length === 1) { push(Buffer.from([0])); return; } // header ACK
    if (seen2.length === 3) { push(Buffer.from([0])); exit(1); }// final ACK then die
  });
  await assert.rejects(() => scpUpload(DESC, '/v/file.txt', Buffer.from('x'), { spawn: () => bad }), /scp exited 1/);
});

test('abort signal cancels a stuck transfer and kills the child', async () => {
  const ac = new AbortController();
  const proc = fakeProc(() => {}); // never speaks
  const p = scpDownload(DESC, '/v/file.txt', { spawn: () => proc, signal: ac.signal });
  setImmediate(() => ac.abort());
  await assert.rejects(p, /cancelled/);
  assert.ok(proc.killedFlag);
});

// --- Real wire proof: spawn the actual /usr/bin/scp -f/-t as a peer (the
// same legacy protocol an SSH server-side scp speaks). No SSH, no network.
const haveRealScp = fs.existsSync('/usr/bin/scp');
const scpPeer = (dir, target) => (exe, args, opts) =>
  cp.spawn('/usr/bin/scp', [`-${dir}`, '--', target], opts);

test('real /usr/bin/scp -f: download is byte-identical over the wire', { skip: !haveRealScp }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scpsrc-'));
  const src = path.join(dir, 'file.txt');
  const payload = Buffer.concat([crypto.randomBytes(70000), Buffer.from('tail')]);
  fs.writeFileSync(src, payload);
  try {
    const data = await scpDownload(DESC, src, { spawn: scpPeer('f', src) });
    assert.deepEqual(data, payload);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('real /usr/bin/scp -t: upload lands byte-identical', { skip: !haveRealScp }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scpdst-'));
  const target = path.join(dir, 'up.bin');
  const payload = crypto.randomBytes(50000);
  try {
    await scpUpload(DESC, target, payload, { spawn: scpPeer('t', target) });
    assert.deepEqual(fs.readFileSync(target), payload);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
