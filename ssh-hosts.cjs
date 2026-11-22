'use strict';

// Built-in SSH host-key pinning — a separate store from OpenSSH
// known_hosts (the built-in client deliberately does not read ~/.ssh
// configuration). One SHA-256 fingerprint per normalized [host, port].
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');

// peer: {host, port}; key: raw host key Buffer. confirm(fingerprint) asks
// the user; canUse() re-verifies that the session/frame grant is still live
// before and after any await so a revoked session never pins a key.
async function verifySshHost(directory, peer, key, confirm, canUse) {
  const id = JSON.stringify([peer.host.toLowerCase().replace(/\.$/, ''), peer.port]);
  const file = path.join(directory, createHash('sha256').update(id).digest('hex'));
  const fingerprint = `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`;
  const pin = `${fingerprint}\n`;
  const check = async () => {
    try {
      const fh = await fs.open(file, 'r');
      try {
        const stat = await fh.stat();
        if (!stat.isFile() || stat.size !== Buffer.byteLength(pin)) throw new Error('Invalid SSH host-key record');
        const b = Buffer.alloc(Buffer.byteLength(pin) + 1);
        const {bytesRead} = await fh.read(b, 0, b.length, 0);
        if (b.toString('utf8', 0, bytesRead) !== pin) throw new Error(`SSH host key changed for ${peer.host}:${peer.port}; connection blocked (presented ${fingerprint})`);
        return true;
      } finally { await fh.close(); }
    } catch (err) { if (err.code === 'ENOENT') return false; throw err; }
  };
  if (await check()) return canUse();
  if (!canUse() || !await confirm(fingerprint) || !canUse()) return false;
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  if (!canUse()) return false;
  try { await fs.writeFile(file, pin, { flag: 'wx', mode: 0o600 }); }
  catch (err) { if (err.code !== 'EEXIST' || !await check()) throw err; }
  return canUse();
}
module.exports = { verifySshHost };
