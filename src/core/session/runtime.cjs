'use strict';

// Runtime assembly for one terminal session: choose the transport, bind the
// byte codec, and report binary-transfer capability. This module is pure
// Node — Electron ownership, prompts, and revalidation are injected.

const os = require('node:os');
const pty = require('@lydell/node-pty');
const { SerialPort } = require('serialport');
const { makeDecoder } = require('../terminal/codec.cjs');
const { defaultEnv, defaultCwd } = require('../storage/options.cjs');
const { createSocketTransport, createSerialTransport } = require('../transport/registry.cjs');
const { createRecoveringSshTransport } = require('../transport/ssh/recovering-transport.cjs');

const MODEM_PTY_KINDS = new Set(['local', 'ssh', 'tmux']);

function localUserName() {
  try { return os.userInfo().username; } catch { return undefined; }
}

async function createRuntime({
  descriptor, request, verifyHost, ask, oneKeyAnswers, oneKeyRejected,
  onAuthSuccess, onConnectionReady, revalidateSerial,
}) {
  // Legacy (non-UTF-8) encodings are only honored for PTY kinds on
  // platforms with raw PTY bytes (validated in resolveSession); ConPTY is
  // UTF-8 only. With a codec the PTY streams raw Buffers. Byte transports
  // (tcp/telnet/serial) transcode inside their own adapters instead.
  // Binary-capable PTYs must stream raw bytes (no UTF-8 string coalescing),
  // so on unix these kinds always use {encoding:null} + an incremental
  // decoder — even for utf8. Windows ConPTY stays UTF-8 and is not
  // modem-capable (TCP/serial remain the Windows binary path).
  const binaryPty = Boolean(descriptor.builtinSsh)
    || (Boolean(descriptor.executable)
      && process.platform !== 'win32' && MODEM_PTY_KINDS.has(descriptor.kind));
  const useCodec = ((Boolean(descriptor.executable) || Boolean(descriptor.builtinSsh))
    && descriptor.encoding !== undefined && descriptor.encoding !== 'utf8')
    || binaryPty;
  let transport;
  if (descriptor.builtinSsh) {
    // Built-in ssh2 transport: one authenticated connection carrying the
    // shell channel plus any later SFTP/exec channels. Auth prompts and
    // host-key confirmation route through the injected callbacks only.
    transport = createRecoveringSshTransport(descriptor.remote, {
      term: descriptor.terminalType,
      home: defaultCwd(),
      localUser: localUserName(),
      agent: process.env.SSH_AUTH_SOCK
        || (process.platform === 'win32' ? '\\\\.\\pipe\\openssh-ssh-agent' : undefined),
      verifyHost,
      ask,
      oneKeyAnswers,
      oneKeyRejected,
      onAuthSuccess,
      onConnectionReady,
    });
  } else if (descriptor.executable) {
    // local / ssh / sftp / tmux / tunnel: PTY-backed interactive process;
    // the PTY name and env.TERM advertise the same validated terminal type.
    const args = descriptor.kind === 'ssh' || descriptor.kind === 'sftp'
      ? ['-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3', ...descriptor.args]
      : descriptor.args;
    transport = pty.spawn(descriptor.executable, args, {
      name: descriptor.terminalType || 'xterm-256color',
      cols: 80,
      rows: 24,
      cwd: defaultCwd(),
      env: defaultEnv(descriptor.terminalType),
      // `encoding` is omitted entirely for UTF-8: node-pty warns on Windows
      // whenever the option is truthy. Only a legacy codec requests raw
      // bytes ({encoding:null}) — Unix PTYs only, enforced by resolveSession.
      ...(useCodec ? { encoding: null } : {}),
    });
  } else if (descriptor.kind === 'tcp' || descriptor.kind === 'telnet') {
    transport = createSocketTransport(descriptor);
  } else if (descriptor.kind === 'serial') {
    // Re-check the device against live enumeration before opening; the
    // async gap requires re-validating ownership/cap/id in the caller.
    const ports = await SerialPort.list();
    if (revalidateSerial) await revalidateSerial(ports);
    if (!ports.some((p) => p.path === descriptor.path)) {
      throw new Error(`Serial device not present: ${descriptor.path}`);
    }
    transport = createSerialTransport(descriptor);
  } else {
    throw new Error(`Unsupported session kind: ${descriptor.kind}`);
  }

  // Modem capability: local/ssh/tmux PTY (unix only), raw TCP, and serial
  // (8N1-style — 8 data bits, no XON/XOFF which would eat control bytes).
  // Telnet is excluded: NVT translation is unsafe without explicit
  // binary negotiation in both directions.
  const canModem = binaryPty || descriptor.kind === 'tcp'
    || (descriptor.kind === 'serial' && descriptor.dataBits === 8
      && descriptor.xon !== true && descriptor.xoff !== true);
  return {
    transport,
    binaryPty,
    useCodec,
    canModem,
    decoder: useCodec ? makeDecoder(descriptor.encoding || 'utf8') : null,
    encoding: useCodec ? (descriptor.encoding || 'utf8') : null,
  };
}

module.exports = { createRuntime, MODEM_PTY_KINDS };
