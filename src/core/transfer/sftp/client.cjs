'use strict';

// Bounded SFTP v3 client over the system OpenSSH client:
//   ssh -T -o BatchMode=yes -o StrictHostKeyChecking=yes
//       -o ClearAllForwardings=yes -o PermitLocalCommand=no
//       -p <port> [-l <user>] -s -- <host> sftp
// Runs on binary stdio (no PTY). BatchMode means no interactive prompts at
// all — existing agent/keys/known_hosts apply and a connection that would
// need a prompt simply fails. At most one request is in flight at a time;
// malformed frames, unexpected request IDs, or deadlines kill the client.

const { spawn: defaultSpawn } = require('node:child_process');
const net = require('node:net');
const path = require('node:path');

const SSH_FXP = {
  INIT: 1, VERSION: 2, OPEN: 3, CLOSE: 4, READ: 5, WRITE: 6, LSTAT: 7,
  OPENDIR: 11, READDIR: 12, REMOVE: 13, MKDIR: 14, RMDIR: 15, REALPATH: 16,
  RENAME: 18,
  STATUS: 101, HANDLE: 102, DATA: 103, NAME: 104, ATTRS: 105,
};
const SSH_FX = { OK: 0, EOF: 1, NO_SUCH_FILE: 2, PERMISSION_DENIED: 3 };
const SSH_FXF = { READ: 0x01, WRITE: 0x02, CREAT: 0x08, EXCL: 0x20 };
const ATTR_SIZE = 0x01, ATTR_PERMS = 0x04;
const S_IFMT = 0o170000, S_IFDIR = 0o040000, S_IFREG = 0o100000, S_IFLNK = 0o120000;

const VERSION = 3;
const MAX_FRAME = 256 * 1024;      // reject any advertised frame larger
const MAX_BUFFER = 4 * 1024 * 1024; // hard cap on accumulated frame buffer
const MAX_STDERR = 16 * 1024;
const MAX_LIST = 500;
const CHUNK = 32 * 1024;
const MAX_FILE = 64 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 15000;
const INIT_TIMEOUT_MS = 15000;
const MAX_NAME_LEN = 255;
const MAX_PATH_LEN = 1024;
const MAX_BATCHES = 4 * MAX_LIST; // bound even empty/fully-skipped batches

class SftpError extends Error {
  constructor(message, code) { super(message); this.sftpCode = code; }
}

function validateRemoteName(name) {
  if (typeof name !== 'string' || name.length === 0 || name.length > MAX_NAME_LEN) {
    throw new SftpError('Invalid remote name');
  }
  if (name === '.' || name === '..' || name.includes('/') || name.includes('\\')) {
    throw new SftpError(`Invalid remote name: ${JSON.stringify(name)}`);
  }
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(name)) {
    throw new SftpError(`Invalid remote name: ${JSON.stringify(name)}`);
  }
  // Must round-trip through UTF-8 exactly (no lone surrogates).
  if (Buffer.from(name, 'utf8').toString('utf8') !== name) {
    throw new SftpError('Remote name is not valid UTF-8');
  }
  return name;
}

// Absolute remote path validation for explicit navigation (terminal cwd
// hint, "Go to path…"). Bounded POSIX form only: leading '/', no controls,
// no bidi/format characters, no backslashes, no '.'/'..' segments, valid
// UTF-8. Existence/type are proven separately via realpath + lstat.
// eslint-disable-next-line no-control-regex
const BAD_PATH_CHAR = /[\x00-\x1f\x7f-\x9f\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/;
function validateRemotePath(p) {
  if (typeof p !== 'string' || p.length === 0 || p.length > MAX_PATH_LEN) {
    throw new SftpError('Invalid remote path');
  }
  if (!p.startsWith('/') || p.includes('\\') || p.includes('//') || BAD_PATH_CHAR.test(p)) {
    throw new SftpError(`Invalid remote path: ${JSON.stringify(p)}`);
  }
  if (p.split('/').some((seg) => seg === '.' || seg === '..')) {
    throw new SftpError(`Invalid remote path: ${JSON.stringify(p)}`);
  }
  if (Buffer.from(p, 'utf8').toString('utf8') !== p) {
    throw new SftpError('Remote path is not valid UTF-8');
  }
  // A single trailing separator names the same directory; normalize it off
  // so callers can compare the path with its canonical realpath exactly.
  return p.length > 1 && p.endsWith('/') ? p.slice(0, -1) : p;
}

// --- packet codecs (uint32 length prefix excludes the length field itself) ---
function u32(v) { const b = Buffer.alloc(4); b.writeUInt32BE(v); return b; }
function u64(v) { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(v)); return b; }
function sstr(s) { const b = Buffer.from(s, 'utf8'); return Buffer.concat([u32(b.length), b]); }

function requestPacket(type, id, ...parts) {
  return Buffer.concat([u32(1 + 4 + parts.reduce((n, p) => n + p.length, 0)),
    Buffer.from([type]), u32(id), ...parts]);
}

// Shared OpenSSH base argv: batch mode, strict host checks, no forwardings
// or local commands, optional user and structured ProxyJump. Callers append
// their own channel tail (`-s -- host sftp`, or `-- host 'scp ...'`).
function baseSshArgv(descriptor) {
  const args = [
    '-T',
    '-o', 'BatchMode=yes',
    '-o', 'StrictHostKeyChecking=yes',
    '-o', 'ClearAllForwardings=yes',
    '-o', 'PermitLocalCommand=no',
    '-p', String(descriptor.port),
  ];
  if (descriptor.user) args.push('-l', descriptor.user);
  // Identity file is normalized upstream (session-options) and only present
  // on SSH tabs that had a valid preset — SFTP/SCP inherit the same auth.
  if (descriptor.identityFile) args.push('-i', descriptor.identityFile, '-o', 'IdentitiesOnly=yes');
  // ProxyJump is normalized upstream into {host,user,port} — never a raw
  // string — so it can be bracketed/validated exactly like the SSH tab.
  if (descriptor.jump && descriptor.jump.host) {
    const j = descriptor.jump;
    const jHost = net.isIP(j.host) === 6 ? `[${j.host}]` : j.host;
    args.push('-J', `${j.user ? `${j.user}@` : ''}${jHost}:${j.port}`);
  }
  return args;
}

function spawnArgv(descriptor) {
  return [...baseSshArgv(descriptor), '-s', '--', descriptor.host, 'sftp'];
}

function createSftpClient(descriptor, deps = {}) {
  // deps.proc: an already-open channel (built-in SSH reuses the live
  // authenticated connection; only the shell's own wire may supply it).
  const proc = deps.proc || (() => {
    const spawnFn = deps.spawn || defaultSpawn;
    const executable = descriptor.executable || '/usr/bin/ssh';
    return spawnFn(executable, spawnArgv(descriptor), {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
  })();

  let buffer = Buffer.alloc(0);
  let stderrBuf = Buffer.alloc(0);
  let nextId = 1;
  const pending = new Map(); // id -> {resolve, reject, timer}
  let versionResolve = null, versionReject = null, versionTimer = null;
  let closed = false;
  let closeReason = null;
  let exitCode = null;
  let opChain = Promise.resolve(); // one in-flight op at a time

  function failAll(reason) {
    for (const [, p] of pending) {
      clearTimeout(p.timer);
      p.reject(reason);
    }
    pending.clear();
    if (versionReject) {
      clearTimeout(versionTimer);
      versionReject(reason);
      versionResolve = versionReject = null;
    }
  }

  function kill(reason) {
    if (closed) return;
    closed = true;
    closeReason = reason;
    failAll(new SftpError(`SFTP disconnected: ${reason}`));
    try { proc.kill('SIGKILL'); } catch { /* gone */ }
  }

  proc.stdout.on('data', (chunk) => {
    if (closed) return;
    buffer = Buffer.concat([buffer, chunk]);
    if (buffer.length > MAX_BUFFER) { kill('unbounded packet buffer'); return; }
    drain();
  });
  proc.stderr.on('data', (chunk) => {
    if (stderrBuf.length < MAX_STDERR) {
      stderrBuf = Buffer.concat([stderrBuf, chunk]).subarray(0, MAX_STDERR);
    }
  });
  proc.stdin.on('error', (err) => kill(`stdin error: ${err.message}`));
  proc.on('error', (err) => kill(`spawn failed: ${err.message}`));
  proc.on('exit', (code, signal) => {
    exitCode = code;
    kill(`ssh exited (${code ?? signal})`);
  });

  function drain() {
    while (!closed && buffer.length >= 4) {
      const len = buffer.readUInt32BE(0);
      if (len < 1 || len > MAX_FRAME) { kill(`bad frame length ${len}`); return; }
      if (buffer.length < 4 + len) return; // wait for the rest
      const body = buffer.subarray(4, 4 + len);
      buffer = buffer.subarray(4 + len);
      handlePacket(body);
    }
  }

  function handlePacket(body) {
    const type = body.readUInt8(0);
    if (type === SSH_FXP.VERSION) {
      if (body.length < 5) { kill('short VERSION'); return; }
      const v = body.readUInt32BE(1);
      if (versionResolve || versionReject) {
        clearTimeout(versionTimer);
        const done = versionResolve;
        const fail = versionReject;
        versionResolve = versionReject = null;
        if (v === VERSION) {
          done(v);
        } else {
          // Reject explicitly: kill() would otherwise null us first and the
          // handshake promise would never settle.
          const err = new SftpError(`unsupported SFTP version ${v}`);
          kill(`unsupported SFTP version ${v}`);
          if (fail) fail(err); else done(Promise.reject(err));
        }
      }
      return;
    }
    if (body.length < 5) { kill('short response'); return; }
    const id = body.readUInt32BE(1);
    const p = pending.get(id);
    if (!p) { kill(`response for unknown request id ${id}`); return; }
    pending.delete(id);
    clearTimeout(p.timer);
    p.resolve({ type, id, payload: body.subarray(5) });
  }

  function rawRequest(type, ...parts) {
    if (closed) return Promise.reject(new SftpError(`SFTP disconnected: ${closeReason}`));
    const id = nextId++;
    const packet = requestPacket(type, id, ...parts);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => kill(`request ${id} timed out`), REQUEST_TIMEOUT_MS);
      pending.set(id, { resolve, reject, timer });
      try {
        proc.stdin.write(packet, (err) => { if (err) kill('stdin write failed'); });
      } catch (e) { kill(`stdin write failed: ${e.message}`); }
    });
  }

  function mErr(msg) {
    const e = new SftpError(`malformed response: ${msg}`);
    e.malformed = true;
    return e;
  }

  function readString(buf, off) {
    if (off + 4 > buf.length) throw mErr('short string');
    const n = buf.readUInt32BE(off);
    if (n > buf.length - off - 4) throw mErr('string overruns packet');
    return { value: buf.subarray(off + 4, off + 4 + n), next: off + 4 + n };
  }

  // Decode a wire string field strictly: must be whole valid UTF-8.
  function readUtf8(buf, off, what) {
    const s = readString(buf, off);
    const text = s.value.toString('utf8');
    if (Buffer.from(text, 'utf8').length !== s.value.length
        || !Buffer.from(text, 'utf8').equals(s.value)) {
      throw mErr(`${what} is not valid UTF-8`);
    }
    return { value: text, next: s.next };
  }

  // Returns { attrs, next } — the single ATTRS parser (no separate skipper).
  function parseAttrs(buf, off) {
    if (off + 4 > buf.length) throw mErr('short ATTRS');
    const flags = buf.readUInt32BE(off);
    let o = off + 4;
    const attrs = { flags };
    if (flags & ATTR_SIZE) {
      if (o + 8 > buf.length) throw mErr('short ATTRS size');
      attrs.size = Number(buf.readBigUInt64BE(o)); o += 8;
    }
    if (flags & 0x02) { // UID/GID
      if (o + 8 > buf.length) throw mErr('short ATTRS uid/gid'); o += 8;
    }
    if (flags & ATTR_PERMS) {
      if (o + 4 > buf.length) throw mErr('short ATTRS perms');
      attrs.permissions = buf.readUInt32BE(o); o += 4;
    }
    if (flags & 0x08) { // ACMODTIME
      if (o + 8 > buf.length) throw mErr('short ATTRS times'); o += 8;
    }
    if (flags & 0x80000000) { // EXTENDED count
      if (o + 4 > buf.length) throw mErr('short ATTRS extended');
      const count = buf.readUInt32BE(o); o += 4;
      for (let i = 0; i < count; i++) {
        const k = readString(buf, o); o = k.next;
        const v = readString(buf, o); o = v.next;
      }
    }
    const mode = attrs.permissions ?? 0;
    attrs.kind = (mode & S_IFMT) === S_IFDIR ? 'dir'
      : (mode & S_IFMT) === S_IFLNK ? 'link'
      : (mode & S_IFMT) === S_IFREG ? 'file'
      : 'other';
    return { attrs, next: o };
  }

  // STATUS payload: uint32 code, then message + language-tag strings.
  // A bare 4-byte code is tolerated (some terse servers send it); anything
  // shorter, or malformed string fields, is a protocol violation.
  function statusOf(payload) {
    if (payload.length < 4) throw mErr('STATUS without code');
    const code = payload.readUInt32BE(0);
    if (payload.length === 4) return { code, message: '' };
    const msg = readUtf8(payload, 4, 'STATUS message');
    const lang = readString(payload, msg.next);
    if (lang.next !== payload.length) throw mErr('STATUS trailing bytes');
    return { code, message: msg.value };
  }

  function expectType(res, wanted, what) {
    if (res.type === SSH_FXP.STATUS) {
      const st = statusOf(res.payload);
      const err = new SftpError(`${what}: ${st.message || 'server error'}`, st.code);
      err.eof = st.code === SSH_FX.EOF;
      throw err;
    }
    if (res.type !== wanted) throw mErr(`${what}: unexpected packet type ${res.type}`);
    return res.payload;
  }

  function expectStatusOk(res, what) {
    if (res.type !== SSH_FXP.STATUS) throw new SftpError(`${what}: unexpected packet type ${res.type}`);
    const st = statusOf(res.payload);
    if (st.code !== SSH_FX.OK) {
      const err = new SftpError(`${what}: ${st.message || 'server error'}`, st.code);
      err.eof = st.code === SSH_FX.EOF;
      throw err;
    }
  }

  // A malformed response is a protocol violation: tear the client down.
  function killIfMalformed(err) {
    if (err && err.malformed) kill(err.message);
  }

  // Remote cwd paths: absolute, POSIX-normalized, bounded, valid UTF-8.
  function checkRemotePath(p) {
    if (typeof p !== 'string' || p.length === 0 || p.length > MAX_PATH_LEN) {
      throw new SftpError('Invalid remote path');
    }
    if (!p.startsWith('/')) throw new SftpError('Remote path must be absolute');
    // eslint-disable-next-line no-control-regex
    if (/[\x00-\x1f\x7f]/.test(p)) throw new SftpError('Remote path has control chars');
    if (Buffer.from(p, 'utf8').toString('utf8') !== p) {
      throw new SftpError('Remote path is not valid UTF-8');
    }
    const norm = path.posix.normalize(p);
    if (!norm.startsWith('/')) throw new SftpError('Remote path escapes root');
    return norm;
  }

  // Serialize every operation: at most one in-flight request sequence.
  function serialize(fn) {
    if (closed) return Promise.reject(new SftpError(`SFTP disconnected: ${closeReason}`));
    const run = opChain.then(fn, fn);
    opChain = run.catch(() => {});
    run.catch(killIfMalformed);
    return run;
  }

  const api = {
    SSH_FXP, SSH_FX,

    // Handshake: send INIT, wait for VERSION 3.
    init() {
      return new Promise((resolve, reject) => {
        versionResolve = resolve;
        versionReject = reject;
        versionTimer = setTimeout(() => kill('SFTP init timed out'), INIT_TIMEOUT_MS);
        const pkt = Buffer.concat([u32(5), Buffer.from([SSH_FXP.INIT]), u32(VERSION)]);
        try {
          proc.stdin.write(pkt, (err) => { if (err) kill('init write failed'); });
        } catch (e) { kill(`init write failed: ${e.message}`); }
      });
    },

    realpath(p) {
      return serialize(async () => {
        const res = await rawRequest(SSH_FXP.REALPATH, sstr(p));
        const payload = expectType(res, SSH_FXP.NAME, 'realpath');
        const count = payload.readUInt32BE(0);
        if (count !== 1) throw mErr(`realpath: expected 1 name, got ${count}`);
        const name = readUtf8(payload, 4, 'realpath name');
        try {
          return checkRemotePath(name.value);
        } catch (e) {
          throw mErr(`realpath returned unusable cwd: ${e.message}`);
        }
      });
    },

    lstat(p) {
      const rp = checkRemotePath(p);
      return serialize(async () => {
        const res = await rawRequest(SSH_FXP.LSTAT, sstr(rp));
        return parseAttrs(expectType(res, SSH_FXP.ATTRS, 'lstat'), 0).attrs;
      });
    },

    // Full remote dir listing (opendir -> readdir loop -> close), bounded.
    listDir(p) {
      const rp = checkRemotePath(p);
      return serialize(async () => {
        const hRes = await rawRequest(SSH_FXP.OPENDIR, sstr(rp));
        const payload = expectType(hRes, SSH_FXP.HANDLE, 'opendir');
        const h = readString(payload, 0);
        const handle = h.value;
        const entries = [];
        let truncated = false;
        let batches = 0;
        try {
          for (;;) {
            if (entries.length >= MAX_LIST) { truncated = true; break; }
            // Cap total READDIR batches — a server that streams empty or
            // fully-skipped batches forever must not loop us endlessly.
            if (++batches > MAX_BATCHES) { truncated = true; break; }
            const r = await rawRequest(SSH_FXP.READDIR, u32(handle.length), handle);
            if (r.type === SSH_FXP.STATUS) {
              const st = statusOf(r.payload);
              if (st.code === SSH_FX.EOF) break;
              throw new SftpError(`readdir: ${st.message || 'server error'}`, st.code);
            }
            const body = expectType(r, SSH_FXP.NAME, 'readdir');
            if (body.length < 4) throw mErr('short NAME');
            const count = body.readUInt32BE(0);
            if (count > MAX_LIST) throw mErr('readdir count over bound');
            let off = 4;
            for (let i = 0; i < count; i++) {
              const fn = readUtf8(body, off, 'entry name'); off = fn.next;
              const ln = readString(body, off); off = ln.next;
              const parsed = parseAttrs(body, off);
              off = parsed.next;
              // Unsupported names (dot entries, separators, controls,
              // overlong, non-UTF-8) are skipped, never surfaced.
              let name;
              try { name = validateRemoteName(fn.value); } catch { continue; }
              if (entries.length < MAX_LIST) {
                entries.push({ name, kind: parsed.attrs.kind, size: parsed.attrs.size });
              }
            }
          }
        } finally {
          try {
            const cr = await rawRequest(SSH_FXP.CLOSE, u32(handle.length), handle);
            expectStatusOk(cr, 'close');
          } catch { /* closing anyway */ }
        }
        entries.sort((a, b) => {
          const da = a.kind === 'dir' ? 0 : 1;
          const db = b.kind === 'dir' ? 0 : 1;
          if (da !== db) return da - db;
          return a.name.localeCompare(b.name);
        });
        return { entries, truncated };
      });
    },

    // Read a whole remote file up to MAX_FILE bytes. `check()` re-verifies
    // the caller's grant before the open, at the top of every read
    // iteration, after each READ response, and once more after a successful
    // CLOSE; `onProgress(total, remoteSize?)` fires after each data chunk.
    download(p, remoteSize, { check = () => {}, onProgress = () => {} } = {}) {
      const rp = checkRemotePath(p);
      return serialize(async () => {
        const known = typeof remoteSize === 'number';
        if (known && remoteSize > MAX_FILE) {
          throw new SftpError(`Remote file exceeds ${MAX_FILE} bytes limit`);
        }
        check();
        const oRes = await rawRequest(SSH_FXP.OPEN, sstr(rp), u32(SSH_FXF.READ), u32(0));
        const payload = expectType(oRes, SSH_FXP.HANDLE, 'open');
        const handle = readString(payload, 0).value;
        const chunks = [];
        let total = 0;
        let opErr = null;
        try {
          for (;;) {
            check();
            if (known && total >= remoteSize) break; // exact size reached
            const want = known ? Math.min(CHUNK, remoteSize - total) : CHUNK;
            const r = await rawRequest(SSH_FXP.READ, u32(handle.length), handle, u64(total), u32(want));
            check();
            if (r.type === SSH_FXP.STATUS) {
              const st = statusOf(r.payload);
              if (st.code === SSH_FX.EOF) {
                // Unknown size ends only on a valid EOF; a known size that
                // EOFs early means the file shrank mid-read — reject it.
                if (!known) break;
                throw new SftpError('Remote file truncated during download');
              }
              throw new SftpError(`read: ${st.message || 'server error'}`, st.code);
            }
            const body = expectType(r, SSH_FXP.DATA, 'read');
            const d = readString(body, 0);
            if (d.value.length === 0) throw mErr('empty DATA');
            if (d.value.length > want) throw mErr('DATA exceeds requested length');
            total += d.value.length;
            if (total > MAX_FILE) throw new SftpError(`Remote file exceeds ${MAX_FILE} bytes limit`);
            chunks.push(Buffer.from(d.value));
            onProgress(total, known ? remoteSize : undefined);
          }
        } catch (e) {
          opErr = e;
        }
        // On success a CLOSE failure is real news; on failure it is noise.
        let closeErr = null;
        try { expectStatusOk(await rawRequest(SSH_FXP.CLOSE, u32(handle.length), handle), 'close'); }
        catch (e) { closeErr = e; }
        if (opErr) throw opErr;
        if (closeErr) throw closeErr;
        check();
        return { data: Buffer.concat(chunks), complete: true, bytes: total };
      });
    },

    // Upload a streaming `source` ({size, read(offset,len), verify?}) as a
    // new remote file; WRITE|CREATE|EXCL never overwrites. `check()`
    // re-verifies the caller's grant before the open, after every read,
    // before every WRITE, and once more after a successful CLOSE;
    // `onProgress(written, total)` fires after each confirmed write.
    uploadSource(p, source, { onProgress = () => {}, check = () => {} } = {}) {
      const rp = checkRemotePath(p);
      return serialize(async () => {
        if (!source || !Number.isSafeInteger(source.size)
          || source.size < 0 || source.size > 0xffffffff
          || typeof source.read !== 'function') {
          throw new SftpError('Invalid upload source');
        }
        check();
        const flags = SSH_FXF.WRITE | SSH_FXF.CREAT | SSH_FXF.EXCL;
        const oRes = await rawRequest(SSH_FXP.OPEN, sstr(rp), u32(flags), u32(0));
        const payload = expectType(oRes, SSH_FXP.HANDLE, 'open');
        const handle = readString(payload, 0).value;
        let written = 0;
        let opErr = null;
        try {
          while (written < source.size) {
            check();
            const want = Math.min(CHUNK, source.size - written);
            const part = await source.read(written, want);
            check();
            if (!Buffer.isBuffer(part) || part.length !== want) {
              throw new SftpError('Upload source returned short data');
            }
            const r = await rawRequest(SSH_FXP.WRITE, u32(handle.length), handle, u64(written), u32(part.length), part);
            expectStatusOk(r, 'write');
            written += want;
            onProgress(written, source.size);
          }
          if (source.verify) await source.verify();
        } catch (e) {
          opErr = e;
        }
        // Always close the remote handle — even after a failed check — so
        // no server-side descriptor outlives the transfer.
        let closeErr = null;
        try { expectStatusOk(await rawRequest(SSH_FXP.CLOSE, u32(handle.length), handle), 'close'); }
        catch (e) { closeErr = e; }
        if (opErr) throw opErr;
        if (closeErr) throw closeErr;
        check();
        return { bytes: written };
      });
    },

    // Buffer upload keeps its 64 MiB cap and exact validation message;
    // implemented over uploadSource.
    upload(p, data, opts = {}) {
      if (!Buffer.isBuffer(data) || data.length > MAX_FILE) {
        return serialize(async () => {
          throw new SftpError(`Upload exceeds ${MAX_FILE} bytes limit`);
        });
      }
      return api.uploadSource(p, {
        size: data.length,
        read: (o, n) => data.subarray(o, o + n),
      }, opts);
    },

    // mkdir: v3 MKDIR with empty ATTRS.
    mkdir(p) {
      const rp = checkRemotePath(p);
      return serialize(async () => {
        expectStatusOk(await rawRequest(SSH_FXP.MKDIR, sstr(rp), u32(0)), 'mkdir');
      });
    },

    // touch: create an empty file — OPEN WRITE|CREAT|EXCL then close; an
    // existing name is a server-side failure, never a truncate.
    touch(p) {
      const rp = checkRemotePath(p);
      return serialize(async () => {
        const flags = SSH_FXF.WRITE | SSH_FXF.CREAT | SSH_FXF.EXCL;
        const oRes = await rawRequest(SSH_FXP.OPEN, sstr(rp), u32(flags), u32(0));
        const payload = expectType(oRes, SSH_FXP.HANDLE, 'open');
        const handle = readString(payload, 0).value;
        // No prior error possible here — a close failure is real news.
        expectStatusOk(await rawRequest(SSH_FXP.CLOSE, u32(handle.length), handle), 'close');
      });
    },

    // rename: standard v3 RENAME (never posix-rename). The caller must
    // pre-check that the destination does not exist.
    rename(oldPath, newPath) {
      const rpA = checkRemotePath(oldPath);
      const rpB = checkRemotePath(newPath);
      return serialize(async () => {
        expectStatusOk(await rawRequest(SSH_FXP.RENAME, sstr(rpA), sstr(rpB)), 'rename');
      });
    },

    // remove: delete a regular file only (kind is checked by the caller).
    removeFile(p) {
      const rp = checkRemotePath(p);
      return serialize(async () => {
        expectStatusOk(await rawRequest(SSH_FXP.REMOVE, sstr(rp)), 'remove');
      });
    },

    // rmdir: delete a directory only (empty per SFTP semantics).
    rmdir(p) {
      const rp = checkRemotePath(p);
      return serialize(async () => {
        expectStatusOk(await rawRequest(SSH_FXP.RMDIR, sstr(rp)), 'rmdir');
      });
    },

    disconnect() { kill('disconnected'); },
    get closed() { return closed; },
    get exitCode() { return exitCode; },
    get stderrText() {
      // Sanitized bounded stderr for status display only.
      return stderrBuf.toString('utf8').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '').slice(0, 1000);
    },
    // test seam: the raw wire request for fake peers
    _rawRequest: rawRequest,
    _proc: proc,
  };
  return api;
}

module.exports = {
  createSftpClient,
  spawnArgv, baseSshArgv,
  validateRemoteName,
  validateRemotePath,
  SftpError,
  SSH_FXP,
  SSH_FX,
  SSH_FXF,
  VERSION,
  MAX_FRAME,
  MAX_LIST,
  MAX_FILE,
  CHUNK,
};
