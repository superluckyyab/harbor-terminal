'use strict';

// Built-in SSH host-key pinning — a separate store from OpenSSH
// known_hosts (the built-in client deliberately does not read ~/.ssh
// configuration). One SHA-256 fingerprint per normalized [host, port].
const { createHash, randomBytes } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');

const PIN_RE = /^(SHA256:[A-Za-z0-9+/]+)\n$/;

// peer: {host, port}; key: raw host key Buffer.
// confirm(fingerprint, kind, previous) asks the user — kind is 'new' for
// first contact or 'changed' when the pinned key no longer matches.
// canUse() re-verifies that the session/frame grant is still live before
// and after every await so a revoked session never pins a key.
async function verifySshHost(directory, peer, key, confirm, canUse) {
  const id = JSON.stringify([peer.host.toLowerCase().replace(/\.$/, ''), peer.port]);
  const file = path.join(directory, createHash('sha256').update(id).digest('hex'));
  const fingerprint = `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`;
  const pin = `${fingerprint}\n`;
  const read = async () => {
    try {
      const fh = await fs.open(file, 'r');
      try {
        const stat = await fh.stat();
        if (!stat.isFile() || stat.size > 128) return { corrupt: true };
        const b = Buffer.alloc(stat.size + 1);
        const { bytesRead } = await fh.read(b, 0, b.length, 0);
        const text = b.toString('utf8', 0, bytesRead);
        if (text === pin) return { match: true };
        const m = PIN_RE.exec(text);
        return { previous: m ? m[1] : null };
      } finally { await fh.close(); }
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw err;
    }
  };

  const existing = await read();
  if (existing?.match) return canUse();
  const kind = existing ? 'changed' : 'new';
  if (!canUse() || !await confirm(fingerprint, kind, existing?.previous ?? null) || !canUse()) return false;
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  if (!canUse()) return false;
  if (kind === 'new') {
    try { await fs.writeFile(file, pin, { flag: 'wx', mode: 0o600 }); }
    catch (err) {
      if (err.code !== 'EEXIST') throw err;
      // Lost a first-pin race: only a matching concurrent pin is acceptable.
      const again = await read();
      return Boolean(again?.match) && canUse();
    }
    return canUse();
  }
  // Changed key, explicitly re-confirmed: replace the pin atomically
  // (rename over, never in-place truncation) and re-read it afterwards.
  const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await fs.writeFile(tmp, pin, { flag: 'wx', mode: 0o600 });
    if (!canUse()) return false;
    await fs.rename(tmp, file);
  } finally {
    await fs.rm(tmp, { force: true });
  }
  const final = await read();
  return Boolean(final?.match) && canUse();
}
module.exports = { verifySshHost };
