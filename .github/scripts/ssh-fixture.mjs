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

function serveSftp(sftp, files, directories, writeGate) {
  const handles = new Map();
  let nextHandle = 0;
  const openHandle = (id, value) => {
    const h = Buffer.alloc(4);
    h.writeUInt32BE(++nextHandle);
    handles.set(nextHandle, value);
    sftp.handle(id, h);
  };
  const number = (h) => h.length === 4 ? h.readUInt32BE() : 0;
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
    if (flags !== (mode.WRITE | mode.CREAT | mode.EXCL)) {
      return sftp.status(id, status.PERMISSION_DENIED, 'Fixture requires exclusive creation');
    }
    if (directories.has(p) || files.has(p)) {
      return sftp.status(id, status.FAILURE, 'File already exists');
    }
    files.set(p, Buffer.alloc(0));
    openHandle(id, p);
  });
  sftp.on('WRITE', (id, h, offset, data) => {
    const p = handles.get(number(h));
    if (!p) return sftp.status(id, status.FAILURE);
    const old = files.get(p);
    if (offset !== old.length || offset + data.length > 256 * 1024) {
      return sftp.status(id, status.FAILURE, 'Fixture requires sequential writes');
    }
    // Keep the confirmed prefix but do not acknowledge or write the next
    // chunk. Cancel must close just this subsystem channel to finish.
    if (p === `${REMOTE_HOME}/cancel-upload.bin` && offset > 0) {
      writeGate.reached = true;
      return;
    }
    files.set(p, Buffer.concat([old, data]));
    sftp.status(id, status.OK);
  });
  sftp.on('CLOSE', (id, h) => {
    sftp.status(id, handles.delete(number(h)) ? status.OK : status.FAILURE);
  });
}

// No access to external endpoints or command execution from strings. The
// loopback shell recognizes only the listed fixture commands.
export async function startSshFixture({ rz, sz, serverDir, downloadNames, resumeName }) {
  if (typeof serverDir !== 'string' || !isAbsolute(serverDir)
      || (rz !== undefined && (typeof rz !== 'string' || !isAbsolute(rz)))
      || (sz !== undefined && (typeof sz !== 'string' || !isAbsolute(sz)))
      || Boolean(rz) !== Boolean(sz)) {
    throw new Error('Pass an absolute fixture directory and either both lrzsz paths or neither');
  }
  const hostKey = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  }).privateKey;
  const files = new Map();
  const directories = new Set([REMOTE_HOME]);
  const writeGate = { reached: false };
  const rzWriteGate = { enabled: false, reached: false, threshold: 32 * 1024 };
  const connections = new Set();
  const peers = new Set();
  const execPeers = new Set();
  const journalChannels = new Set();
  const journalExecs = [];
  const journalEntries = [];
  const peerRuns = [];
  const execRuns = [];
  let journalSequence = 0;
  let authentications = 0;
  let sftpRequests = 0;
  let rzAvailable = Boolean(rz && sz);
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
      let sessionPty = false;
      session.on('pty', (a) => { sessionPty = true; a(); });
      session.on('window-change', (a) => a?.());
      session.on('shell', (a) => {
        const shell = a();
        let input = '';
        let peer = null;
        let gone = false;
        let resumeRuns = 0;
        let received = 0;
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
            // Resume a gated peer once the client cancels on this shell.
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
            received += chunk.length;
            if (rzWriteGate.enabled && !rzWriteGate.reached && received >= rzWriteGate.threshold) {
              rzWriteGate.reached = true;
              held = { child: peer, canRun: 0 };
              peer.stdout.pause();
            }
            peer.stdin.write(chunk);
            return;
          }
          input = (input + chunk.toString('ascii')).slice(-128);
          if (input.startsWith('hint')) shell.write(chunk);
          const match = /^([^\r\n]*)[\r\n]/.exec(input);
          if (!match) return;
          input = '';
          const cmd = match[1].trim();
          if (cmd.startsWith('hint')) {
            shell.write('\r\n1700000000\r\n');
            return;
          }
          if (cmd === 'probe') {
            shell.write('__fixture_shell_resumed__\r\n');
            return;
          }
          if (cmd !== 'rz' && cmd !== 'sz' && cmd !== 'sz-resume') return;
          received = 0;
          if (cmd === 'rz' && !rzAvailable) {
            peerRuns.push({ cmd, code: 127, diagnostic: 'rz: command not found' });
            shell.write('rz: command not found\r\n');
            return;
          }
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
          const run = { cmd, pty: sessionPty, code: undefined, signal: undefined, diagnostic: '' };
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
      session.on('exec', (accept, reject, info) => {
        const sudo = /exec sudo -k -S -p (HARBOR-SUDO-[a-f0-9]{32}) -- journalctl --no-pager --all -o json -n 2000 -f'$/u.exec(info.command);
        if (sudo && !sessionPty) {
          const channel = accept();
          channel.on('error', () => {});
          channel.write('HARBOR-LOG-SOURCE journal\n');
          channel.stderr.write(sudo[1]);
          let reply = '';
          channel.on('data', (chunk) => {
            reply += chunk.toString('utf8');
            if (reply === 'fixture-sudo-only\n') {
              channel.write(`${JSON.stringify({ SYSLOG_IDENTIFIER: 'fixture', MESSAGE: 'sudo journal visible' })}\n`);
            } else if (reply.includes('\n') || reply.length > 64) channel.close();
          });
          return;
        }
        if (info.command.startsWith('sh -c ') && info.command.includes('HARBOR-LOG-SOURCE journal')
            && info.command.includes('journalctl')) {
          const channel = accept();
          journalExecs.push(info.command);
          journalChannels.add(channel);
          channel.on('error', () => {});
          channel.once('close', () => journalChannels.delete(channel));
          const match = /--after-cursor=["']?s=[^;]+;i=([0-9a-f]+);/i.exec(info.command);
          const after = match ? Number.parseInt(match[1], 16) : 0;
          channel.write('HARBOR-LOG-SOURCE journal\n');
          for (const row of journalEntries) {
            if (row.sequence > after) channel.write(`${JSON.stringify(row.fields)}\n`);
          }
          return;
        }
        if (info.command !== 'rz') { reject(); return; }
        const channel = accept();
        const run = { cmd: 'rz', pty: sessionPty, code: undefined, signal: undefined, diagnostic: '' };
        execRuns.push(run);
        if (!rzAvailable) {
          run.code = 127;
          run.diagnostic = 'rz: command not found';
          channel.stderr.write(`${run.diagnostic}\r\n`);
          channel.exit(127);
          channel.end();
          return;
        }
        const child = spawn(rz, ['-q', '-b'],
          { cwd: serverDir, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
        execPeers.add(child);
        let closed = false;
        const finish = (code, signal) => {
          if (run.code !== undefined) return;
          run.code = code;
          run.signal = signal;
          if (!closed) {
            channel.exit(code ?? 1);
            channel.end();
          }
        };
        channel.on('error', () => {});
        channel.on('data', (chunk) => {
          child.stdin.write(chunk);
        });
        channel.on('end', () => child.stdin.end());
        channel.on('close', () => {
          closed = true;
          if (run.code === undefined) child.kill();
        });
        channel.on('drain', () => child.stdout.resume());
        child.stdout.on('data', (data) => {
          if (!channel.write(data)) child.stdout.pause();
        });
        child.stderr.on('data', (data) => {
          run.diagnostic = (run.diagnostic + data.toString('utf8')).slice(-2000);
          channel.stderr.write(data);
        });
        child.stdin.on('error', () => {});
        child.on('error', (err) => {
          run.diagnostic = err.message;
          channel.stderr.write(`rz: ${err.message}\r\n`);
          finish(127, null);
        });
        child.on('close', (code, signal) => {
          execPeers.delete(child);
          finish(code, signal);
        });
      });
      session.on('sftp', (a) => {
        sftpRequests += 1;
        serveSftp(a(), files, directories, writeGate);
      });
    }));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const emitLog = ({ app, message, level = 6, unit = `${app}.service`, pid = 4242, layer = 'syslog' }) => {
    const sequence = ++journalSequence;
    const fields = {
      MESSAGE: message,
      PRIORITY: String(level),
      SYSLOG_IDENTIFIER: app,
      _COMM: app,
      _PID: String(pid),
      _SYSTEMD_UNIT: unit,
      _TRANSPORT: layer,
      __CURSOR: `s=${'a'.repeat(32)};i=${sequence.toString(16)};b=${'b'.repeat(32)};m=${sequence * 1000000};t=${Date.now() * 1000};x=${sequence.toString(16)}`,
      __REALTIME_TIMESTAMP: String(Date.now() * 1000),
    };
    const row = { sequence, fields };
    journalEntries.push(row);
    for (const channel of journalChannels) {
      try { channel.write(`${JSON.stringify(fields)}\n`); } catch { /* closed */ }
    }
    return fields.__CURSOR;
  };
  emitLog({ app: 'sshd', message: 'Accepted publickey for fixture from 127.0.0.1 port 40123 ssh2', level: 6 });
  emitLog({ app: 'systemd', message: 'Started Harbor fixture service.', level: 6, unit: 'harbor-fixture.service' });
  emitLog({ app: 'nginx', message: '127.0.0.1 - - [02/Jan/2025:03:04:05 +0000] "GET /health HTTP/1.1" 200 12', level: 6 });
  emitLog({
    app: 'kernel', message: 'r8169 0000:02:00.0 eth0: Link is Up - 1Gbps/Full - flow control rx/tx',
    level: 6, unit: '', layer: 'kernel',
  });
  emitLog({ app: 'fixture-daemon', message: 'fixture note already in scrollback', level: 5, unit: 'fixture-daemon.service' });
  return {
    port: server.address().port,
    hostKey: utils.parseKey(hostKey).getPublicSSH(),
    files,
    directories,
    writeGate,
    rzWriteGate,
    peerRuns,
    execRuns,
    journalExecs,
    emitLog,
    get sftpRequests() { return sftpRequests; },
    get authentications() { return authentications; },
    disconnectLatest() { [...connections].at(-1)?.end(); },
    disconnectJournal() {
      for (const channel of journalChannels) {
        try { channel.close(); } catch { /* closed */ }
      }
    },
    set rzAvailable(value) { rzAvailable = value === true; },
    async close() {
      for (const child of peers) child.kill();
      for (const child of execPeers) child.kill();
      for (const client of connections) client.end();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
