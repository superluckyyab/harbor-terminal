// Terminal-reported working-directory hints. A shell may emit OSC 7
// (`file://authority/absolute/path`) or OSC 1337 `CurrentDir=/absolute/path`
// while a session is open. These are only hints about the directory on the
// ALREADY-pinned SSH connection — the authority is never treated as a
// connection endpoint and no path reaches SFTP unvalidated.

const MAX_PATH_LEN = 1024;      // decoded chars, matches the SFTP path bound
const MAX_HINT_LEN = 12 * 1024; // raw OSC payload bound
const CWD_HINT_KEY = 'CurrentDir=';
// Controls, DEL/C1 and Unicode bidi/format characters are never allowed in
// a path we hand to SFTP.
const BAD_PATH_CHAR = /[\x00-\x1f\x7f-\x9f\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/;

// Common absolute-path rules shared by OSC 7 paths, OSC 1337 CurrentDir
// and the Filer "Go to path…" input. Returns the normalized absolute path
// or null. `..`/`.` segments are rejected outright — canonicalization
// happens server-side via SFTP realpath on the pinned connection.
export function validRemotePath(p) {
  if (typeof p !== 'string' || p.length === 0 || p.length > MAX_PATH_LEN) return null;
  if (!p.startsWith('/') || p.includes('\\') || p.includes('//')) return null;
  // One trailing separator is tolerated as the same directory; a bare `/`
  // is root itself and stays.
  const norm = p.length > 1 && p.endsWith('/') ? p.slice(0, -1) : p;
  if (BAD_PATH_CHAR.test(norm)) return null;
  if (!norm.isWellFormed()) return null; // lone surrogates rejected
  if (norm.split('/').some((seg) => seg === '..' || seg === '.')) return null;
  return norm;
}

// OSC 7 payload: `file://<authority>/absolute%20path`. Parsed by hand (not
// WHATWG URL) so raw traversal is rejected rather than normalized away.
// Authority is ignored entirely; one strict decodeURIComponent handles
// multibyte UTF-8 escapes and rejects malformed escapes/UTF-8.
export function parseOsc7Hint(data) {
  if (typeof data !== 'string' || data.length > MAX_HINT_LEN) return null;
  if (!data.startsWith('file://')) return null;
  const rest = data.slice('file://'.length);
  const slash = rest.indexOf('/');
  if (slash < 0) return null;
  const raw = rest.slice(slash);
  if (raw.includes('?') || raw.includes('#')) return null;
  if (/%2f|%5c/i.test(raw)) return null; // escaped separators stay rejected
  let path;
  try { path = decodeURIComponent(raw); } catch { return null; }
  return validRemotePath(path);
}

// OSC 1337 payload: `CurrentDir=/absolute/path` taken verbatim (the spec
// defines a literal, unencoded path).
export function parseOsc1337Hint(data) {
  if (typeof data !== 'string' || data.length > MAX_HINT_LEN
      || !data.startsWith(CWD_HINT_KEY)) return null;
  return validRemotePath(data.slice(CWD_HINT_KEY.length));
}
