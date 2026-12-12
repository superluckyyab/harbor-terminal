import { metaLabel, metaGroup, metaDescription } from './session-metadata.mjs';
import terminalSettings from '../core/terminal/settings.cjs';

export const PROFILE_FIELDS_BY_PROTOCOL = Object.freeze({
  local: ['shell', 'terminalType', 'encoding', 'system'],
  ssh: ['host', 'user', 'port', 'jumpHost', 'jumpUser', 'jumpPort', 'sshClient', 'terminalType', 'encoding', 'system'],
  sftp: ['host', 'user', 'port', 'terminalType', 'encoding', 'system'],
  tcp: ['host', 'port', 'encoding', 'system'],
  telnet: ['host', 'port', 'terminalType', 'encoding', 'system'],
  serial: ['path', 'baudRate', 'dataBits', 'stopBits', 'parity', 'flow', 'encoding', 'system'],
  tmux: ['tmuxName', 'tmuxAction', 'terminalType', 'encoding', 'system'],
});

export const PROFILE_FIELD_MAX = Object.freeze({
  host: 253, user: 64, port: 5, path: 128, baudRate: 6, jumpHost: 253,
  jumpUser: 64, jumpPort: 5, tmuxName: 64, tmuxAction: 20, dataBits: 2,
  stopBits: 2, parity: 5, flow: 9, terminalType: 14, encoding: 12,
  system: 12, shell: 12, sshClient: 7,
});

const PROTOCOLS = new Set(Object.keys(PROFILE_FIELDS_BY_PROTOCOL));
const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const ENTRY_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

export function cleanStoredProfile(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const protocol = PROTOCOLS.has(raw.protocol) ? raw.protocol : 'local';
  const entry = Object.assign(Object.create(null), { protocol });
  for (const field of PROFILE_FIELDS_BY_PROTOCOL[protocol]) {
    const value = raw[field];
    if (value !== undefined && (typeof value === 'string' || typeof value === 'number')) {
      entry[field] = String(value).slice(0, PROFILE_FIELD_MAX[field] || 256);
    }
  }
  const metadata = {
    label: metaLabel(raw.label),
    group: metaGroup(raw.group),
    description: metaDescription(raw.description),
  };
  for (const [key, value] of Object.entries(metadata)) {
    if (value !== undefined) entry[key] = value;
  }
  return entry;
}

export function cleanStoredProfiles(raw, maxProfiles = 50) {
  const clean = Object.create(null);
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return clean;
  for (const [name, profile] of Object.entries(raw)) {
    if (Object.keys(clean).length >= maxProfiles) break;
    if (!name || name.length > 64) continue;
    const entry = cleanStoredProfile(profile);
    if (entry) clean[name] = entry;
  }
  return clean;
}

export function profileFromRequest(request) {
  if (!request || typeof request !== 'object' || !PROTOCOLS.has(request.type)) return null;
  const profile = Object.assign(Object.create(null), { protocol: request.type });
  for (const field of PROFILE_FIELDS_BY_PROTOCOL[request.type]) {
    const value = request[field];
    if (value !== undefined && value !== null && value !== ''
        && (typeof value === 'string' || typeof value === 'number')) {
      profile[field] = String(value).slice(0, PROFILE_FIELD_MAX[field] || 256);
    }
  }
  return profile;
}

function defaultValue(protocol, field) {
  if (field === 'terminalType' && terminalSettings.TERM_PROTOCOLS.has(protocol)) {
    return terminalSettings.DEFAULT_TERMINAL_TYPE;
  }
  if (field === 'encoding') return terminalSettings.DEFAULT_ENCODING;
  if (field === 'system') return terminalSettings.DEFAULT_SYSTEM;
  if (field === 'shell') return 'auto';
  if (field === 'sshClient' && protocol === 'ssh') return 'openssh';
  if (field === 'port' && (protocol === 'ssh' || protocol === 'sftp')) return '22';
  if (field === 'port' && protocol === 'telnet') return '23';
  return '';
}

function connectionValue(profile, protocol, field) {
  let value = profile[field];
  if (value === undefined || value === null || value === '') value = defaultValue(protocol, field);
  if (field === 'port' || field === 'jumpPort') {
    const number = Number(value);
    if (Number.isInteger(number) && number >= 0 && number <= 65535) return String(number);
  }
  return String(value);
}

export function profileConnectionKey(profile) {
  const clean = cleanStoredProfile(profile);
  if (!clean) return null;
  return JSON.stringify([
    clean.protocol,
    ...PROFILE_FIELDS_BY_PROTOCOL[clean.protocol]
      .map((field) => [field, connectionValue(clean, clean.protocol, field)]),
  ]);
}

function safeName(value) {
  return String(value ?? '').replace(/[\x00-\x1f\x7f-\x9f]/g, '').trim().slice(0, 64).trim();
}

export function planSessionProfile(profiles, profile, title, maxProfiles = 50) {
  const current = profiles && typeof profiles === 'object' && !Array.isArray(profiles)
    ? profiles : Object.create(null);
  const clean = cleanStoredProfile(profile);
  if (!clean) return { profiles: current, name: null, added: false, full: false };
  const key = profileConnectionKey(clean);
  for (const [name, saved] of Object.entries(current)) {
    if (profileConnectionKey(saved) === key) {
      return { profiles: current, name, added: false, full: false };
    }
  }
  if (Object.keys(current).length >= maxProfiles) {
    return { profiles: current, name: null, added: false, full: true };
  }

  const fallback = [clean.protocol, clean.host || clean.path || clean.tmuxName].filter(Boolean).join(' ');
  const base = safeName(title) || safeName(fallback) || clean.protocol;
  let name = base;
  for (let suffix = 2; own(current, name); suffix += 1) {
    const ending = ` (${suffix})`;
    name = `${base.slice(0, 64 - ending.length).trimEnd()}${ending}`;
  }
  const next = Object.assign(Object.create(null), current);
  next[name] = clean;
  return { profiles: next, name, added: true, full: false };
}

export function cleanRecentSessions(raw, maxRecent = 16) {
  if (!Array.isArray(raw)) return [];
  const clean = [];
  for (const item of raw) {
    if (clean.length >= maxRecent) break;
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue;
    const prof = cleanStoredProfile(item.prof);
    if (!prof) continue;
    const title = typeof item.title === 'string' && item.title.trim()
      ? item.title.slice(0, 64) : 'session';
    const entry = { title, prof };
    if (typeof item.entryId === 'string' && ENTRY_ID_RE.test(item.entryId)) {
      entry.entryId = item.entryId;
    }
    clean.push(entry);
  }
  return clean;
}

// Merge bounded Recent history into permanent profiles without any storage
// side effects. The caller decides whether the result is durable; this keeps
// migration atomic and prevents deleted entries from being resurrected by a
// retried legacy import.
export function mergeRecentProfiles(profiles, recents, maxProfiles = 50) {
  let next = profiles && typeof profiles === 'object' && !Array.isArray(profiles)
    ? profiles : Object.create(null);
  let changed = false;
  let overflow = 0;
  for (const item of cleanRecentSessions(recents)) {
    const plan = planSessionProfile(next, item.prof, item.title, maxProfiles);
    if (plan.added) {
      next = plan.profiles;
      changed = true;
    } else if (plan.full) {
      overflow += 1;
    }
  }
  return { profiles: next, changed, overflow };
}
