const INVALID_OUTLINE_COMMAND = /[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/u;
export const OUTLINE_TIME_KEY = 'harbor.outline.time.v1';

export function readOutlineTimePreference(storage) {
  try { return storage.getItem(OUTLINE_TIME_KEY) === '1'; }
  catch { return false; }
}

export function writeOutlineTimePreference(storage, enabled) {
  try { storage.setItem(OUTLINE_TIME_KEY, enabled ? '1' : '0'); }
  catch {}
}

export function outlineBookmarkLabel(value, line, ordinal) {
  const alias = String(value ?? '').trim().slice(0, 64);
  return alias && !INVALID_OUTLINE_COMMAND.test(alias)
    ? alias : `Mark ${ordinal} — line ${line}`;
}

export function orderOutlineEntries(bookmarks = [], shell = [], typed = []) {
  return [...bookmarks, ...shell, ...typed]
    .filter((entry) => entry && !entry.dupSuppressed)
    .map((entry, index) => ({
      entry,
      index,
      sequence: Number.isSafeInteger(entry.sequence) ? entry.sequence : index + 1,
    }))
    .sort((a, b) => a.sequence - b.sequence || a.index - b.index)
    .map(({ entry }) => entry);
}

export function pairOutlineEntries(shellEntry, typedEntry) {
  const sequences = [shellEntry.sequence, typedEntry.sequence].filter(Number.isSafeInteger);
  if (sequences.length) shellEntry.sequence = Math.min(...sequences);
  const timestamps = [shellEntry.createdAt, typedEntry.createdAt].filter(Number.isFinite);
  if (timestamps.length) shellEntry.createdAt = Math.min(...timestamps);
  else delete shellEntry.createdAt;
  shellEntry.paired = true;
  shellEntry.source = typedEntry.source;
  typedEntry.dupSuppressed = true;
}

export function formatOutlineTime(createdAt) {
  if (!Number.isFinite(createdAt)) return null;
  const date = new Date(createdAt);
  if (!Number.isFinite(date.getTime())) return null;
  const year = date.getFullYear();
  if (year < 0 || year > 9999) return null;
  const pad = (value) => String(value).padStart(2, '0');
  const dayNumber = Math.floor(Date.UTC(year, date.getMonth(), date.getDate()) / 86400000);
  return {
    text: `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`,
    title: `${String(year).padStart(4, '0')}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
      + `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`,
    colorIndex: ((dayNumber % 6) + 6) % 6,
  };
}

export function isSafeOutlineCommand(value) {
  return typeof value === 'string' && value.length <= 4096 && value.trim().length > 0
    && !INVALID_OUTLINE_COMMAND.test(value);
}

export function outlineReplayDecision({
  entry, resend, trusted, target, currentTarget, locked = false, busy = false,
  bufferType = 'normal', approved = false,
}) {
  if (entry?.kind !== 'command') return 'jump';
  if (!resend) return 'jump';
  if (!trusted) return 'ignore';
  const unpairedShell = !entry.paired && !['manual', 'dsh', 'dsh-result'].includes(entry.source);
  if (!isSafeOutlineCommand(entry.label)) return unpairedShell ? 'jump' : 'invalid';
  if (!target || target !== currentTarget || target.disposed || target.exited
    || !target.sessionReady || target.localMode || target.readOnly || target.kind === 'tunnel'
    || locked || busy || bufferType !== 'normal') return 'blocked';
  if (unpairedShell && !approved) return 'review';
  return 'send';
}

export function outlineFollowScrollTop(follow, previous, scrollHeight, clientHeight) {
  if (!follow) return Math.max(0, Number(previous) || 0);
  return Math.max(0, (Number(scrollHeight) || 0) - (Number(clientHeight) || 0));
}
