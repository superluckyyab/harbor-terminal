'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough, Writable } = require('node:stream');
const {
  createSftpClient, spawnArgv, validateRemoteName, validateRemotePath, SftpError,
  SSH_FXP, SSH_FX, SSH_FXF, CHUNK,
} = require('../../src/core/transfer/sftp/client.cjs');

// ---- helpers ----
const u32 = (v) => { const b = Buffer.alloc(4); b.writeUInt32BE(v); return b; };
const u64 = (v) => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(v)); return b; };
const sstr = (s) => { const b = Buffer.from(s, 'utf8'); return Buffer.concat([u32(b.length), b]); };
const frame = (body) => Buffer.concat([u32(body.length), body]);
const resp = (type, id, payload = Buffer.alloc(0)) => frame(Buffer.concat([Buffer.from([type]), u32(id), payload]));
const statusMsg = (id, code, msg = '') => resp(SSH_FXP.STATUS, id, Buffer.concat([u32(code), sstr(msg), u32(0)]));
const namePacket = (id, entries) => resp(SSH_FXP.NAME, id, Buffer.concat([
  u32(entries.length),
  ...entries.map(([name, mode]) => Buffer.concat([sstr(name), sstr(''), u32(0x04), u32(mode)])),
]));
const S_IFDIR = 0o040000, S_IFREG = 0o100000, S_IFLNK = 0o120000;

// Fake child process: stdin parsed as frames, handler(id,type,payload)->bytes[]|null
function fakePeer(handler) {
  const proc = new EventEmitter();
  const stdinBuf = { buf: Buffer.alloc(0) };
  proc.stdin = new Writable({
    write(chunk, _enc, cb) {
      stdinBuf.buf = Buffer.concat([stdinBuf.buf, chunk]);
      while (stdinBuf.buf.length >= 4) {
        const len = stdinBuf.buf.readUInt32BE(0);
        if (stdinBuf.buf.length < 4 + len) break;
        const body = stdinBuf.buf.subarray(4, 4 + len);
        stdinBuf.buf = stdinBuf.buf.subarray(4 + len);
        const type = body.readUInt8(0);
        const id = body.length >= 5 ? body.readUInt32BE(1) : null;
        const out = handler(type, id, body.subarray(5));
        if (out) for (const b of out) proc.stdout.write(b);
      }
      cb();
    },
  });
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.kill = () => { proc.emit('exit', null, 'SIGKILL'); return true; };
  proc.stdin.writes = [];
  proc.stdin.on('data', () => {});
  proc._stdinBuf = stdinBuf;
  return proc;
}

function clientWith(handler, opts = {}) {
  const proc = fakePeer(handler);
  const client = createSftpClient({ host: 'h', port: 22 }, {
    spawn: () => proc,
    ...opts,
  });
  return { client, proc };
}

const okStatus = (id) => statusMsg(id, SSH_FX.OK, '');

function baseHandler() {
  return (type, id) => {
    if (type === SSH_FXP.INIT) return [frame(Buffer.concat([Buffer.from([SSH_FXP.VERSION]), u32(3)]))];
    return [okStatus(id)];
  };
}

// ---- tests ----

test('argv matches documented ssh -s form', () => {
  assert.deepEqual(spawnArgv({ host: 'gw', user: 'me', port: 2222 }), [
    '-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
    '-o', 'ClearAllForwardings=yes', '-o', 'PermitLocalCommand=no',
    '-p', '2222', '-l', 'me', '-s', '--', 'gw', 'sftp',
  ]);
});

test('validateRemoteName bounds and traversal', () => {
  assert.equal(validateRemoteName('file.txt'), 'file.txt');
  for (const bad of ['.', '..', 'a/b', 'a\\b', '', 'x'.repeat(256), 'a\0b', 'a\nb']) {
    assert.throws(() => validateRemoteName(bad), /Invalid remote name/);
  }
  // lone surrogate does not round-trip UTF-8
  assert.throws(() => validateRemoteName('lone‑x'.replace('‑', '\ud800')));
});

test('validateRemotePath normalizes a single trailing slash, keeps root', () => {
  assert.equal(validateRemotePath('/link/'), '/link');
  assert.equal(validateRemotePath('/a/b/'), '/a/b');
  assert.equal(validateRemotePath('/'), '/');
  for (const bad of ['/a//', '//', '/a/../b', 'relative', '/a\\b']) {
    assert.throws(() => validateRemotePath(bad), /Invalid remote path/);
  }
});

test('init handshake resolves on VERSION 3, rejects other versions', async () => {
  const { client } = clientWith(baseHandler());
  await client.init();
  client.disconnect();
  const { client: c2 } = clientWith((t, id) => {
    if (t === SSH_FXP.INIT) return [frame(Buffer.concat([Buffer.from([SSH_FXP.VERSION]), u32(4)]))];
    return [okStatus(id)];
  });
  await assert.rejects(() => c2.init(), /version 4|disconnected/);
});

test('fragmented and coalesced frames are reassembled', async () => {
  const proc = fakePeer((t) => (t === SSH_FXP.INIT
    ? [frame(Buffer.concat([Buffer.from([SSH_FXP.VERSION]), u32(3)]))] : null));
  const client = createSftpClient({ host: 'h', port: 22 }, { spawn: () => proc });
  const p = client.init();
  const pkt = frame(Buffer.concat([Buffer.from([SSH_FXP.VERSION]), u32(3)]));
  for (const b of pkt) proc.stdout.write(Buffer.from([b])); // byte-by-byte
  await p;
  // coalesced: two responses in one write
  const rp1 = client._rawRequest(SSH_FXP.REALPATH, sstr('.'));
  const rp2 = client._rawRequest(SSH_FXP.REALPATH, sstr('x'));
  proc.stdout.write(Buffer.concat([
    namePacket(1, [['.', S_IFDIR]]),
    namePacket(2, [['x', S_IFDIR]]),
  ]));
  await rp1; await rp2;
  client.disconnect();
});

test('oversized or undersized frame length kills the client', async () => {
  const { client, proc } = clientWith(baseHandler());
  await client.init();
  proc.stdout.write(u32(300 * 1024)); // over MAX_FRAME
  assert.equal(client.closed, true);
  const { client: c2, proc: p2 } = clientWith(baseHandler());
  await c2.init();
  p2.stdout.write(u32(0)); // invalid
  assert.equal(c2.closed, true);
});

test('response for unknown request id kills the client', async () => {
  const { client, proc } = clientWith(baseHandler());
  await client.init();
  proc.stdout.write(statusMsg(999, SSH_FX.OK, ''));
  assert.equal(client.closed, true);
});

test('listDir parses NAME entries dirs-first and skips dot entries', async () => {
  const handle = Buffer.from('H1');
  let readdirCalls = 0;
  const { client } = clientWith((t, id) => {
    if (t === SSH_FXP.INIT) return [frame(Buffer.concat([Buffer.from([SSH_FXP.VERSION]), u32(3)]))];
    if (t === SSH_FXP.OPENDIR) return [resp(SSH_FXP.HANDLE, id, sstr(handle.toString()))];
    if (t === SSH_FXP.READDIR) {
      readdirCalls += 1;
      return [readdirCalls === 1
        ? namePacket(id, [['bfile', S_IFREG], ['adir', S_IFDIR], ['.', S_IFDIR], ['alink', S_IFLNK]])
        : statusMsg(id, SSH_FX.EOF, 'eof')];
    }
    return [okStatus(id)];
  });
  await client.init();
  const { entries } = await client.listDir('/r');
  assert.deepEqual(entries.map((e) => e.name), ['adir', 'alink', 'bfile']);
  assert.deepEqual(entries.map((e) => e.kind), ['dir', 'link', 'file']);
  client.disconnect();
});

test('upload uses OPEN WRITE|CREATE|EXCL and streams bounded chunks', async () => {
  const handle = Buffer.from('F9');
  const seenFlags = [];
  const seenTypes = [];
  const written = [];
  const { client } = clientWith((t, id, payload) => {
    seenTypes.push(t);
    if (t === SSH_FXP.INIT) return [frame(Buffer.concat([Buffer.from([SSH_FXP.VERSION]), u32(3)]))];
    if (t === SSH_FXP.OPEN) {
      seenFlags.push(payload.readUInt32BE(payload.readUInt32BE(0) + 4));
      return [resp(SSH_FXP.HANDLE, id, sstr(handle.toString()))];
    }
    if (t === SSH_FXP.WRITE) {
      const off = Number(payload.readBigUInt64BE(handle.length + 4));
      const len = payload.readUInt32BE(handle.length + 12);
      written.push(payload.subarray(handle.length + 16, handle.length + 16 + len));
      void off;
      return [okStatus(id)];
    }
    return [okStatus(id)];
  });
  await client.init();
  const data = Buffer.alloc(40000, 7);
  const progress = [];
  const { bytes } = await client.upload('/r/new.bin', data, {
    onProgress: (w, total) => progress.push([w, total]),
  });
  assert.equal(bytes, 40000);
  assert.equal(seenFlags[0], SSH_FXF.WRITE | SSH_FXF.CREAT | SSH_FXF.EXCL);
  assert.equal(written.length, 2); // 32KiB + remainder
  assert.deepEqual(Buffer.concat(written), data);
  assert.deepEqual(progress, [[32768, 40000], [40000, 40000]]);
  assert.equal(seenTypes.at(-1), SSH_FXP.CLOSE);
  client.disconnect();
});

test('upload cancel after first WRITE: exclusive flags, no further writes, still closes', async () => {
  const handle = Buffer.from('CX');
  const seenTypes = [];
  const seenFlags = [];
  let granted = true;
  const { client } = clientWith((t, id, payload) => {
    seenTypes.push(t);
    if (t === SSH_FXP.INIT) return [frame(Buffer.concat([Buffer.from([SSH_FXP.VERSION]), u32(3)]))];
    if (t === SSH_FXP.OPEN) {
      seenFlags.push(payload.readUInt32BE(payload.readUInt32BE(0) + 4));
      return [resp(SSH_FXP.HANDLE, id, sstr(handle.toString()))];
    }
    if (t === SSH_FXP.WRITE) granted = false; // revoke after the first write
    return [okStatus(id)];
  });
  await client.init();
  const data = Buffer.alloc(40000, 7);
  const check = () => { if (!granted) throw new Error('grant revoked'); };
  await assert.rejects(
    client.upload('/r/new.bin', data, { check }),
    /grant revoked/);
  assert.equal(seenFlags[0], SSH_FXF.WRITE | SSH_FXF.CREAT | SSH_FXF.EXCL);
  assert.equal(seenTypes.filter((t) => t === SSH_FXP.WRITE).length, 1);
  assert.equal(seenTypes.at(-1), SSH_FXP.CLOSE);
  client.disconnect();
});

test('streaming upload rechecks the grant after the asynchronous read', async () => {
  const handle = Buffer.from('SR');
  const seenTypes = [];
  const { client } = clientWith((t, id) => {
    seenTypes.push(t);
    if (t === SSH_FXP.INIT) return [frame(Buffer.concat([Buffer.from([SSH_FXP.VERSION]), u32(3)]))];
    if (t === SSH_FXP.OPEN) return [resp(SSH_FXP.HANDLE, id, sstr(handle.toString()))];
    return [okStatus(id)];
  });
  await client.init();
  let granted = true;
  const check = () => { if (!granted) throw new Error('grant revoked'); };
  await assert.rejects(
    client.uploadSource('/r/new.bin', {
      size: 1,
      async read() { granted = false; return Buffer.of(1); },
    }, { check }),
    /grant revoked/);
  assert.equal(seenTypes.filter((t) => t === SSH_FXP.WRITE).length, 0);
  assert.equal(seenTypes.at(-1), SSH_FXP.CLOSE);
  client.disconnect();
});

test('download returns exact bytes and stops at declared size', async () => {
  const handle = Buffer.from('DL');
  const content = Buffer.alloc(5000, 0x41);
  const { client } = clientWith((t, id, payload) => {
    if (t === SSH_FXP.INIT) return [frame(Buffer.concat([Buffer.from([SSH_FXP.VERSION]), u32(3)]))];
    if (t === SSH_FXP.OPEN) return [resp(SSH_FXP.HANDLE, id, sstr(handle.toString()))];
    if (t === SSH_FXP.READ) {
      const off = Number(payload.readBigUInt64BE(handle.length + 4));
      const want = payload.readUInt32BE(handle.length + 12);
      const part = content.subarray(off, off + want);
      if (part.length === 0) return [statusMsg(id, SSH_FX.EOF, 'eof')];
      return [resp(SSH_FXP.DATA, id, sstr(part))];
    }
    return [okStatus(id)];
  });
  await client.init();
  const progress = [];
  const { data, complete } = await client.download('/r/f', 5000,
    { onProgress: (bytes, total) => progress.push([bytes, total]) });
  assert.equal(complete, true);
  assert.deepEqual(data, content);
  assert.deepEqual(progress, [[content.length, content.length]]);
  client.disconnect();
});

test('download revocation closes its handle without delivering stale progress or another READ', async () => {
  const seen = [];
  let granted = true;
  const { client } = clientWith((type, id) => {
    seen.push(type);
    if (type === SSH_FXP.INIT) return [frame(Buffer.concat([Buffer.from([SSH_FXP.VERSION]), u32(3)]))];
    if (type === SSH_FXP.OPEN) return [resp(SSH_FXP.HANDLE, id, sstr('DL'))];
    if (type === SSH_FXP.READ) {
      granted = false;
      return [resp(SSH_FXP.DATA, id, sstr(Buffer.of(2)))];
    }
    return [okStatus(id)];
  });
  await client.init();
  await assert.rejects(client.download('/r/file.bin', 40000, {
    check() { if (!granted) throw new Error('grant revoked'); },
    onProgress() { assert.fail('stale data reached progress'); },
  }), /grant revoked/);
  assert.deepEqual(seen, [SSH_FXP.INIT, SSH_FXP.OPEN, SSH_FXP.READ, SSH_FXP.CLOSE]);
  client.disconnect();
});

test('STATUS failure propagates and close-once kill rejects pending', async () => {
  const { client } = clientWith((t, id) => {
    if (t === SSH_FXP.INIT) return [frame(Buffer.concat([Buffer.from([SSH_FXP.VERSION]), u32(3)]))];
    return [statusMsg(id, SSH_FX.PERMISSION_DENIED, 'denied')];
  });
  await client.init();
  await assert.rejects(() => client.realpath('/no'), /denied/);
  client.disconnect();
  await assert.rejects(() => client.realpath('/x'), /disconnected/);
});

test('malformed NAME entries kill or reject, no unhandled crash', async () => {
  const { client } = clientWith((t, id) => {
    if (t === SSH_FXP.INIT) return [frame(Buffer.concat([Buffer.from([SSH_FXP.VERSION]), u32(3)]))];
    if (t === SSH_FXP.OPENDIR) return [resp(SSH_FXP.HANDLE, id, sstr('H'))];
    if (t === SSH_FXP.READDIR) return [resp(SSH_FXP.NAME, id, u32(0xffffffff))]; // bogus count
    return [okStatus(id)];
  });
  await client.init();
  await assert.rejects(() => client.listDir('/'), /over bound|unexpected/);
  client.disconnect();
});

test('malformed STATUS (no code field) rejects and kills client', async () => {
  const { client } = clientWith((type, id) => {
    if (type === SSH_FXP.INIT) return [frame(Buffer.concat([Buffer.from([SSH_FXP.VERSION]), u32(3)]))];
    // STATUS packet with only 3 bytes of payload — no room for a code.
    return [resp(SSH_FXP.STATUS, id, Buffer.from([1, 2, 3]))];
  });
  await client.init();
  await assert.rejects(client.lstat('/x'), /malformed response/);
  assert.equal(client.closed, true);
});

test('bare 4-byte STATUS code is tolerated (code 4 = failure)', async () => {
  const { client } = clientWith((type, id) => {
    if (type === SSH_FXP.INIT) return [frame(Buffer.concat([Buffer.from([SSH_FXP.VERSION]), u32(3)]))];
    return [resp(SSH_FXP.STATUS, id, u32(SSH_FX.FAILURE ?? 4))];
  });
  await client.init();
  await assert.rejects(client.lstat('/x'), (e) => e.sftpCode === 4);
});

test('download rejects DATA larger than requested chunk and kills client', async () => {
  const { client } = clientWith((type, id) => {
    if (type === SSH_FXP.INIT) return [frame(Buffer.concat([Buffer.from([SSH_FXP.VERSION]), u32(3)]))];
    if (type === SSH_FXP.OPEN) return [resp(SSH_FXP.HANDLE, id, sstr('H'))];
    if (type === SSH_FXP.READ) {
      return [resp(SSH_FXP.DATA, id, sstr('x'.repeat(CHUNK + 1)))];
    }
    return [okStatus(id)];
  });
  await client.init();
  await assert.rejects(client.download('/f'), /malformed response/);
  assert.equal(client.closed, true);
});

test('download rejects empty DATA packet', async () => {
  const { client } = clientWith((type, id) => {
    if (type === SSH_FXP.INIT) return [frame(Buffer.concat([Buffer.from([SSH_FXP.VERSION]), u32(3)]))];
    if (type === SSH_FXP.OPEN) return [resp(SSH_FXP.HANDLE, id, sstr('H'))];
    if (type === SSH_FXP.READ) return [resp(SSH_FXP.DATA, id, u32(0))];
    return [okStatus(id)];
  });
  await client.init();
  await assert.rejects(client.download('/f'), /malformed response/);
});

test('declared-size download that EOFs early is an integrity failure', async () => {
  let reads = 0;
  const { client } = clientWith((type, id) => {
    if (type === SSH_FXP.INIT) return [frame(Buffer.concat([Buffer.from([SSH_FXP.VERSION]), u32(3)]))];
    if (type === SSH_FXP.OPEN) return [resp(SSH_FXP.HANDLE, id, sstr('H'))];
    if (type === SSH_FXP.READ) {
      reads++;
      return [reads === 1 ? resp(SSH_FXP.DATA, id, sstr('12345')) : statusMsg(id, SSH_FX.EOF, 'eof')];
    }
    return [okStatus(id)];
  });
  await client.init();
  await assert.rejects(client.download('/f', 10), /truncated/);
});

test('upload propagates CLOSE failure on the success path', async () => {
  const { client } = clientWith((type, id) => {
    if (type === SSH_FXP.INIT) return [frame(Buffer.concat([Buffer.from([SSH_FXP.VERSION]), u32(3)]))];
    if (type === SSH_FXP.OPEN) return [resp(SSH_FXP.HANDLE, id, sstr('H'))];
    if (type === SSH_FXP.CLOSE) return [statusMsg(id, SSH_FX.FAILURE ?? 4, 'fsync failed')];
    return [okStatus(id)];
  });
  await client.init();
  await assert.rejects(client.upload('/f', Buffer.from('abc')), /fsync failed/);
});

test('listDir stops after bounded empty batches instead of looping forever', async () => {
  let readdirs = 0;
  const { client } = clientWith((type, id) => {
    if (type === SSH_FXP.INIT) return [frame(Buffer.concat([Buffer.from([SSH_FXP.VERSION]), u32(3)]))];
    if (type === SSH_FXP.OPENDIR) return [resp(SSH_FXP.HANDLE, id, sstr('H'))];
    if (type === SSH_FXP.READDIR) { readdirs++; return [namePacket(id, [])]; }
    return [okStatus(id)];
  });
  await client.init();
  const { entries, truncated } = await client.listDir('/d');
  assert.equal(entries.length, 0);
  assert.equal(truncated, true);
  assert.ok(readdirs <= 4 * 500 + 1);
});

test('mutate opcodes: mkdir(14)/touch(EXCL open)/rename(18)/remove(13)/rmdir(15)', async () => {
  const seen = [];
  const { client } = clientWith((type, id, payload) => {
    if (type === SSH_FXP.INIT) return [frame(Buffer.concat([Buffer.from([SSH_FXP.VERSION]), u32(3)]))];
    seen.push(type);
    if (type === SSH_FXP.OPEN) {
      const pflags = payload.readUInt32BE(4 + payload.readUInt32BE(0));
      seen.push(`pflags:${pflags.toString(16)}`);
      return [resp(SSH_FXP.HANDLE, id, sstr('H'))];
    }
    if (type === SSH_FXP.RENAME) {
      const a = payload.readUInt32BE(0);
      const b = payload.readUInt32BE(4 + a + 4);
      seen.push(`rename:${payload.subarray(4, 4 + a)}->${payload.subarray(8 + a, 8 + a + b)}`);
    }
    return [okStatus(id)];
  });
  await client.init();
  await client.mkdir('/d/new');
  await client.touch('/d/f');
  await client.rename('/d/a', '/d/b');
  await client.removeFile('/d/old');
  await client.rmdir('/d/gone');
  assert.deepEqual(seen, [
    SSH_FXP.MKDIR, // 14
    SSH_FXP.OPEN, 'pflags:2a', // WRITE(2)|CREAT(8)|EXCL(20)
    SSH_FXP.CLOSE,
    SSH_FXP.RENAME, 'rename:/d/a->/d/b',
    SSH_FXP.REMOVE, // 13
    SSH_FXP.RMDIR,  // 15
  ]);
  assert.equal(SSH_FXP.MKDIR, 14);
  assert.equal(SSH_FXP.RENAME, 18);
  assert.equal(SSH_FXP.REMOVE, 13);
  assert.equal(SSH_FXP.RMDIR, 15);
});

test('mutate STATUS failures propagate with sftp codes', async () => {
  const { client } = clientWith((type, id) => {
    if (type === SSH_FXP.INIT) return [frame(Buffer.concat([Buffer.from([SSH_FXP.VERSION]), u32(3)]))];
    if (type === SSH_FXP.MKDIR) return [statusMsg(id, SSH_FX.PERMISSION_DENIED, 'denied')];
    return [okStatus(id)];
  });
  await client.init();
  await assert.rejects(client.mkdir('/d'), (e) => e.sftpCode === SSH_FX.PERMISSION_DENIED && /denied/.test(e.message));
});


test('spawnArgv adds -J for a normalized ProxyJump descriptor', () => {
  const args = spawnArgv({ host: 't', user: 'me', port: 22,
    jump: { host: 'bastion', user: 'ops', port: 2222 } });
  const i = args.indexOf('-J');
  assert.ok(i > -1 && args[i + 1] === 'ops@bastion:2222');
  assert.ok(args.indexOf('-s') > i); // -J must precede the subsystem request
  const v6 = spawnArgv({ host: 't', port: 22, jump: { host: '2001:db8::1', user: null, port: 22 } });
  assert.ok(v6.includes('[2001:db8::1]:22'));
});

test('baseSshArgv carries a normalized identityFile for SFTP and SCP', () => {
  const d = { host: 'gw', user: 'me', port: 2222, identityFile: '/keys/id_ed25519' };
  const argv = spawnArgv(d);
  const at = argv.indexOf('-i');
  assert.ok(at > 0);
  assert.equal(argv[at + 1], '/keys/id_ed25519');
  assert.equal(argv[at + 2], '-o');
  assert.equal(argv[at + 3], 'IdentitiesOnly=yes');
  // scp uses the same base argv — direction flags differ but auth is shared
  const without = spawnArgv({ host: 'gw', user: 'me', port: 2222 });
  assert.equal(without.includes('-i'), false);
});
