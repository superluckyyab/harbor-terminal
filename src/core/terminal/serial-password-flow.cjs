'use strict';

async function sendConfirmedSerialPassword({ password, live, write, remember, save }) {
  if (!live()) return { ok: false, reason: 'stale' };
  let sent = false;
  try { sent = write(`${password}\r`) === true; } catch { sent = false; }
  if (!sent) return { ok: false, reason: 'write-failed' };
  if (!live()) return { ok: false, reason: 'stale', sent: true };
  if (!remember) return { ok: true, remembered: true };
  let saved = false;
  try { saved = Boolean(await save()); } catch { saved = false; }
  return live()
    ? { ok: true, remembered: saved }
    : { ok: false, reason: 'stale', sent: true, remembered: false };
}

module.exports = { sendConfirmedSerialPassword };
