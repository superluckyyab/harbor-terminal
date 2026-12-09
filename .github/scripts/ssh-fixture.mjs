import { spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { createRequire } from 'node:module';
import { isAbsolute } from 'node:path';

const require = createRequire(import.meta.url);
const { Server, utils } = require('ssh2');
const { STATUS_CODE: status, OPEN_MODE: mode } = utils.sftp;

export const FIXTURE_USER = 'harbor-fixture';
export const FIXTURE_PASSWORD = 'harbor-fixture-loopback-only';
export const REMOTE_HOME = '/home/fixture';
export const REMOTE_INBOX = `${REMOTE_HOME}/inbox`;
export const REMOTE_OTHER = `${REMOTE_HOME}/other`;

function serveSftp(sftp, files, directories, readGate, listGate) {
  const handles = new Map();
  let nextHandle = 0;
  const openHandle = (id, value) => {
    const h = Buffer.alloc(4);
    h.writeUInt32BE(++nextHandle);
    handles.set(nextHandle, value);
    sftp.handle(id, h);
  };
  const number = (h) => h.length === 4 ? h.readUInt32BE() : 0;
  const handle = (h, type) => {
    const entry = handles.get(number(h));
    return entry?.type === type ? entry : null;
  };
  const attrs = (dir, size = 0) => ({ mode: dir ? 0o40700 : 0o100600, size });
  const validLeaf = (name) => /^[\w .-]+$/.test(name) && name !== '.' && name !== '..';
  sftp.on('REALPATH', (id, p) => {
    if (p !== '.' && !directories.has(p)) return sftp.status(id, status.NO_SUCH_FILE);
    sftp.name(id, { filename: p === '.' ? REMOTE_HOME : p, attrs: attrs(true) });
  });
  sftp.on('LSTAT', (id, p) => {
    if (directories.has(p)) return sftp.attrs(id, attrs(true));
    const data = files.get(p);
    if (data) return sftp.attrs(id, attrs(false, data.length));
    sftp.status(id, status.NO_SUCH_FILE);
  });
  sftp.on('OPENDIR', (id, p) => {
    if (!directories.has(p)) return sftp.status(id, status.NO_SUCH_FILE);
    openHandle(id, { type: 'dir', path: p, listed: false });
  });
  sftp.on('READDIR', (id, h) => {
    const dir = handle(h, 'dir');
    if (!dir) return sftp.status(id, status.FAILURE);
    if (dir.listed) return sftp.status(id, status.EOF);
    const reply = () => {
      dir.listed = true;
      const entries = [];
      for (const p of directories) {
        if (p === dir.path) continue;
        const slash = p.lastIndexOf('/');
        if (p.slice(0, slash) === dir.path) {
          entries.push({ filename: p.slice(slash + 1), attrs: attrs(true) });
        }
      }
      for (const [p, data] of files) {
        const slash = p.lastIndexOf('/');
        if (p.slice(0, slash) === dir.path) {
          entries.push({ filename: p.slice(slash + 1), attrs: attrs(false, data.length) });
        }
      }
      if (entries.length) return sftp.name(id, entries);
      sftp.status(id, status.EOF);
    };
    // The A→B→A selection race: READDIR for REMOTE_OTHER is held while the
    // gate is armed so a connect for that directory is deterministically
    // pending — release() flushes held replies, no timers involved.
    if (listGate.enabled && dir.path === REMOTE_OTHER) {
      listGate.held += 1;
      listGate.waiters.push(reply);
      return;
    }
    reply();
  });
  sftp.on('MKDIR', (id, p) => {
    const slash = p.lastIndexOf('/');
    const parent = p.slice(0, slash);
    const leaf = p.slice(slash + 1);
    if (!directories.has(parent) || !validLeaf(leaf)) {
      return sftp.status(id, status.PERMISSION_DENIED);
    }
    if (directories.has(p) || files.has(p)) {
      return sftp.status(id, status.FAILURE, 'Name already exists');
    }
    directories.add(p);
    sftp.status(id, status.OK);
  });
  sftp.on('OPEN', (id, p, flags) => {
    const slash = p.lastIndexOf('/');
    if (!directories.has(p.slice(0, slash)) || !validLeaf(p.slice(slash + 1))) {
      return sftp.status(id, status.PERMISSION_DENIED);
    }
    if (flags === mode.READ) {
      if (!files.has(p)) return sftp.status(id, status.NO_SUCH_FILE);
      return openHandle(id, { type: 'read', path: p });
    }
    if (flags !== (mode.WRITE | mode.CREAT | mode.EXCL)) {
      return sftp.status(id, status.PERMISSION_DENIED, 'Fixture requires exclusive creation');
    }
    if (directories.has(p) || files.has(p)) {
      return sftp.status(id, status.FAILURE, 'File already exists');
    }
    files.set(p, Buffer.alloc(0));
    openHandle(id, { type: 'file', path: p });
  });
  sftp.on('READ', (id, h, offset, length) => {
    const file = handle(h, 'read');
    if (!file) return sftp.status(id, status.FAILURE);
    const data = files.get(file.path);
    if (offset >= data.length) return sftp.status(id, status.EOF);
    // The cancel-download fixture holds its second READ forever — the
    // client-side cancel kills the SFTP channel, which is what releases it.
    if (file.path === `${REMOTE_INBOX}/cancel-download.bin` && offset > 0) {
      readGate.reached = true;
      return;
    }
    sftp.data(id, data.subarray(offset, offset + length));
  });
  sftp.on('WRITE', (id, h, offset, data) => {
    const file = handle(h, 'file');
    if (!file) return sftp.status(id, status.FAILURE);
    const old = files.get(file.path);
    if (offset !== old.length || offset + data.length > 256 * 1024) {
      return sftp.status(id, status.FAILURE, 'Fixture requires sequential writes');
    }
    files.set(file.path, Buffer.concat([old, data]));
    sftp.status(id, status.OK);
  });
  sftp.on('CLOSE', (id, h) => {
    sftp.status(id, handles.delete(number(h)) ? status.OK : status.FAILURE);
  });
}

// No access to external endpoints or command execution from strings. The
// loopback shell recognizes exactly four fixture commands.
export async function startSshFixture({ rz, sz, serverDir, downloadNames, resumeName }) {
  if (![rz, sz, serverDir].every((p) => typeof p === 'string' && isAbsolute(p))) {
    throw new Error('Pass absolute paths for the lrzsz test binaries and fixture directory');
  }
  const hostKey = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  }).privateKey;
  const files = new Map([
    // Per-directory sentinels so listings prove which session was read.
    [`${REMOTE_INBOX}/inbox-sentinel.bin`, Buffer.from('inbox sentinel')],
    [`${REMOTE_OTHER}/other-sentinel.bin`, Buffer.from('other sentinel')],
  ]);
  const directories = new Set([REMOTE_HOME, REMOTE_INBOX, REMOTE_OTHER]);
  const readGate = { reached: false };
  const listGate = { enabled: false, held: 0, waiters: [] };
  const connections = new Set();
  const peers = new Set();
  const peerRuns = [];
  let authentications = 0;
  const server = new Server({ hostKeys: [hostKey] }, (client) => {
    connections.add(client);
    client.on('close', () => connections.delete(client));
    client.on('error', () => {});
    client.on('authentication', (ctx) => {
      if (ctx.method === 'password'
        && ctx.username === FIXTURE_USER && ctx.password === FIXTURE_PASSWORD) {
        authentications += 1;
        ctx.accept();
      } else {
        ctx.reject(['password']);
      }
    });
    client.on('ready', () => client.on('session', (accept) => {
      const session = accept();
      session.on('pty', (a) => a());
      session.on('window-change', (a) => a?.());
      session.on('shell', (a) => {
        const shell = a();
        let input = '';
        let peer = null;
        let gone = false;
        let resumeRuns = 0;
        let held = null; // { child, canRun } while a resume peer is paused
        shell.on('error', () => {});
        shell.on('close', () => {
          gone = true;
          held = null;
          peer?.kill();
        });
        shell.write('__fixture_ssh_ready__\r\n');
        shell.on('data', (chunk) => {
          if (peer) {
            // While a resume peer's stdout is held, watch inbound bytes for
            // the receiver's CAN burst and release the pipe once it lands —
            // mirrors a real canceled lsz draining its pending output.
            if (held?.child === peer) {
              for (const b of chunk) {
                held.canRun = b === 0x18 ? held.canRun + 1 : 0;
                if (held.canRun >= 5) {
                  const child = held.child;
                  held = null;
                  if (!shell.writableNeedDrain) child.stdout.resume();
                  break;
                }
              }
            }
            peer.stdin.write(chunk);
            return;
          }
          input = (input + chunk.toString('ascii')).slice(-128);
          const match = /^([^\r\n]*)[\r\n]/.exec(input);
          if (!match) return;
          input = '';
          const cmd = match[1].trim();
          if (cmd === 'probe') {
            shell.write('__fixture_shell_resumed__\r\n');
            return;
          }
          // cwd <dir> / cwd-split <dir> / cwd1337 <dir>: emit the shell's
          // working-directory report only for known fixture directories —
          // the split form deliberately fragments the OSC across writes.
          const cwdMatch = /^(cwd|cwd-split|cwd1337) (\S+)$/.exec(cmd);
          if (cwdMatch) {
            const arg = cwdMatch[2];
            if (!directories.has(arg)) return;
            if (cwdMatch[1] === 'cwd1337') {
              shell.write(`\x1b]1337;CurrentDir=${arg}\x07`);
            } else if (cwdMatch[1] === 'cwd-split') {
              shell.write('\x1b]7;file://fix');
              shell.write(`ture${arg}\x07`);
            } else {
              shell.write(`\x1b]7;file://fixture${arg}\x07`);
            }
            // A visible marker after the report lets the smoke wait for
            // the actual emission instead of the echoed command line.
            shell.write(`\r\n__fixture_cwd_reported_${cwdMatch[1]}__\r\n`);
            return;
          }
          if (cmd !== 'rz' && cmd !== 'sz' && cmd !== 'sz-resume') return;
          if (cmd === 'sz-resume' && typeof resumeName !== 'string') return;
          // rz/lrz and sz/lsz default to ZMODEM; older sz lacks -Z.
          const isResume = cmd === 'sz-resume';
          peer = spawn(cmd === 'rz' ? rz : sz,
            cmd === 'rz' ? ['-q', '-b']
              : isResume ? ['-q', '-b', resumeName]
                : ['-q', '-b', ...downloadNames],
            { cwd: serverDir, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
          const child = peer;
          peers.add(child);
          const run = { cmd, code: undefined, signal: undefined, diagnostic: '' };
          peerRuns.push(run);
          resumeRuns += isResume ? 1 : 0;
          // The first 'sz-resume' run holds its stdout once ≥512 KiB has
          // streamed, so the receiver stages a sizable partial before the
          // cancel — a byte gate, not a timer.
          let holdArmed = isResume && resumeRuns === 1;
          let forwarded = 0;
          const drainHandler = () => {
            if (held?.child === child) return; // stay paused while held
            child.stdout.resume();
          };
          child.stdout.on('data', (data) => {
            if (gone) return;
            forwarded += data.length;
            const wantsPause = !shell.write(data);
            if (holdArmed && forwarded >= 512 * 1024) {
              holdArmed = false;
              held = { child, canRun: 0 };
              child.stdout.pause();
            } else if (wantsPause) {
              child.stdout.pause();
            }
          });
          shell.on('drain', drainHandler);
          child.on('close', () => {
            shell.removeListener('drain', drainHandler);
            if (held?.child === child) held = null;
          });
          child.stderr.on('data', (data) => {
            run.diagnostic = (run.diagnostic + data.toString('utf8')).slice(-2000);
          });
          child.stdin.on('error', () => {});
          child.on('error', (err) => { run.diagnostic = err.message; });
          child.on('close', (code, signal) => {
            peer = null;
            peers.delete(child);
            run.code = code;
            run.signal = signal;
            if (!gone) shell.write(`\r\n__fixture_${cmd}_exit__\r\n`);
          });
        });
      });
      session.on('sftp', (a) => serveSftp(a(), files, directories, readGate, listGate));
    }));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    port: server.address().port,
    hostKey: utils.parseKey(hostKey).getPublicSSH(),
    files,
    directories,
    readGate,
    listGate,
    releaseListGate() {
      listGate.enabled = false;
      for (const reply of listGate.waiters.splice(0)) reply();
    },
    peerRuns,
    get authentications() { return authentications; },
    async close() {
      for (const child of peers) child.kill();
      for (const client of connections) client.end();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
