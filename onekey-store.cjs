// OneKey credential vault — atomic on-disk store combining sanitized OneKey
// metadata with OS-encrypted credential rows, so Cancel stays draft-only and
// a failed save cannot commit mismatched metadata. Plaintext passwords and
// challenge responses never appear in snapshots, errors, or the session DTO.
//
// File shape (userData/onekeys.v1.json):
//   {version:1, store:<sanitized metadata>,
//    secrets:[{id, password:null|<b64 ciphertext>,
//              challenges:[{id,challenge,response:'<b64 ciphertext>'}]}]}

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { sanitizeStore, MAX_RULES, MAX_ENTRIES, ONEKEYS_VERSION } = require('./renderer/onekeys.mjs');

const ID_RE = /^[0-9a-f-]{1,64}$/i;
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_STORE_CHARS = 64 * 1024;
const MAX_CIPHER_B64 = 16384;

function isObj(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }

function cleanChallenge(v) {
  if (typeof v !== 'string') throw new Error('Challenge must be text');
  const n = Buffer.byteLength(v, 'utf8');
  if (n < 1 || n > 256) throw new Error('Challenge must be 1–256 bytes');
  for (const ch of v) {
    const c = ch.codePointAt(0);
    if (c < 0x20 || c === 0x7f || (c >= 0x80 && c <= 0x9f)) {
      throw new Error('Challenge may not contain control characters');
    }
  }
  if (v.trim() === '') throw new Error('Challenge may not be whitespace only');
  return v; // exact spaces preserved — prompts can end with them
}

function cleanSecret(v) {
  if (typeof v !== 'string' || Buffer.byteLength(v) < 1 || Buffer.byteLength(v) > 4096
      || /[\x00\r\n]/.test(v)) {
    throw new Error('Credential must be 1–4096 UTF-8 bytes with no NUL or line breaks');
  }
  return v;
}

// Canonical nonempty base64 — reject anything that does not round-trip.
function isCipher(v) {
  return typeof v === 'string' && v.length > 0 && v.length <= MAX_CIPHER_B64
    && Buffer.from(v, 'base64').toString('base64') === v;
}

function decodeRow(raw) {
  if (!isObj(raw) || typeof raw.id !== 'string' || !ID_RE.test(raw.id)) return null;
  const row = { id: raw.id, password: null, challenges: [] };
  if (raw.password !== null && !isCipher(raw.password)) return null;
  row.password = raw.password;
  if (!Array.isArray(raw.challenges) || raw.challenges.length > MAX_RULES) return null;
  const ids = new Set(); const texts = new Set();
  for (const c of raw.challenges) {
    try {
      if (!isObj(c) || typeof c.id !== 'string' || !ID_RE.test(c.id)
          || !isCipher(c.response)) return null;
      const challenge = cleanChallenge(c.challenge);
      if (ids.has(c.id) || texts.has(challenge)) return null;
      ids.add(c.id); texts.add(challenge);
      row.challenges.push({ id: c.id, challenge, response: c.response });
    } catch { return null; }
  }
  return row;
}

function createOneKeyStore(file, { encrypt, decrypt }) {
  let loading; // shared initialization — a rejected load stays rejected forever
  let revision = 0;
  let state = null; // {store, secrets:[{id,password, challenges:[{id,challenge,response}]}]}
  let busy = false;

  function validate(raw) {
    if (!isObj(raw) || raw.version !== 1 || !isObj(raw.store)
        || raw.store.version !== ONEKEYS_VERSION || !Array.isArray(raw.secrets)
        || raw.secrets.length > MAX_ENTRIES) {
      throw new Error('OneKey store file is not a recognized vault');
    }
    if (JSON.stringify(raw.store).length > MAX_STORE_CHARS) {
      throw new Error('OneKey store file is not a recognized vault');
    }
    const store = sanitizeStore(raw.store);
    const sshIds = new Set(store.entries.filter((e) => e.kind === 'ssh').map((e) => e.id));
    const secrets = [];
    const seen = new Set();
    for (const r of raw.secrets) {
      const row = decodeRow(r);
      if (!row || seen.has(row.id) || !sshIds.has(row.id)) {
        throw new Error('OneKey store file is not a recognized vault');
      }
      seen.add(row.id);
      secrets.push(row);
    }
    return { store, secrets };
  }

  async function loadFromDisk() {
    let text;
    try {
      const st = await fs.promises.stat(file);
      if (!st.isFile() || st.size > MAX_FILE_BYTES) {
        throw new Error('OneKey store file is not a recognized vault');
      }
      text = await fs.promises.readFile(file, 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') { state = null; return; }
      throw err;
    }
    if (text.length > MAX_FILE_BYTES) {
      throw new Error('OneKey store file is not a recognized vault');
    }
    let parsed;
    try { parsed = JSON.parse(text); } catch {
      throw new Error('OneKey store file is not a recognized vault');
    }
    state = validate(parsed);
  }

  function load() {
    loading ??= loadFromDisk();
    return loading;
  }

  async function snapshot() {
    await load();
    return {
      revision,
      store: state === null ? null : structuredClone(state.store),
      credentials: (state ? state.secrets : []).map((r) => ({
        id: r.id,
        hasPassword: !!r.password,
        challenges: r.challenges.map((c) => ({ id: c.id, challenge: c.challenge })),
      })),
    };
  }

  // edits: [{id, password?: null|string, challenges?:[{id,challenge,response?:string}]}]
  async function save(expectedRevision, rawStore, edits, owns) {
    await load();
    if (busy || expectedRevision !== revision || !owns()) {
      throw new Error('OneKey store changed; reload and retry');
    }
    busy = true;
    try {
      const store = sanitizeStore(rawStore);
      if (JSON.stringify(store).length > MAX_STORE_CHARS) {
        throw new Error('OneKeys exceed the 64 KiB metadata limit');
      }
      if (!Array.isArray(edits) || edits.length > MAX_ENTRIES) {
        throw new Error('Credential edit list is malformed');
      }
      const editMap = new Map();
      for (const e of edits) {
        if (!isObj(e) || typeof e.id !== 'string' || !ID_RE.test(e.id)) {
          throw new Error('Credential edit list is malformed');
        }
        if (editMap.has(e.id)) throw new Error('Duplicate credential edits');
        editMap.set(e.id, e);
      }
      const sshIds = new Set();
      for (const entry of store.entries) {
        if (entry.kind === 'ssh') sshIds.add(entry.id);
      }
      // All structural validation happens before any crypto call so a
      // rejected edit never burns an OS-credential round trip.
      for (const id of editMap.keys()) {
        if (!sshIds.has(id)) throw new Error('Unknown SSH OneKey');
      }
      const encryptSecret = async (value) => {
        const text = cleanSecret(value);
        if (!owns()) throw new Error('OneKey store ownership lost');
        let cipher;
        try { cipher = await encrypt(text); } catch {
          throw new Error('Could not encrypt with OS credential storage');
        }
        if (!owns()) throw new Error('OneKey store ownership lost');
        return cipher.toString('base64');
      };
      const old = new Map((state ? state.secrets : []).map((r) => [r.id, r]));
      const secrets = [];
      for (const id of sshIds) {
        const edit = editMap.get(id);
        const prior = old.get(id) || null;
        const row = { id, password: null, challenges: [] };
        if (edit && edit.password !== undefined) {
          row.password = edit.password === null ? null : await encryptSecret(edit.password);
        } else {
          row.password = prior ? prior.password : null;
        }
        if (edit && edit.challenges !== undefined) {
          if (!Array.isArray(edit.challenges) || edit.challenges.length > MAX_RULES) {
            throw new Error('Challenge rules are malformed');
          }
          const ids = new Set(); const texts = new Set();
          const priorRules = new Map((prior ? prior.challenges : []).map((c) => [c.id, c]));
          for (const c of edit.challenges) {
            if (!isObj(c) || typeof c.id !== 'string' || !ID_RE.test(c.id)) {
              throw new Error('Challenge rules are malformed');
            }
            const challenge = cleanChallenge(c.challenge);
            if (ids.has(c.id)) throw new Error('Duplicate challenge rule id');
            if (texts.has(challenge)) throw new Error('Duplicate challenge text');
            ids.add(c.id); texts.add(challenge);
            const kept = priorRules.get(c.id);
            if (kept && kept.challenge === challenge && c.response === undefined) {
              row.challenges.push({ id: c.id, challenge, response: kept.response });
            } else {
              row.challenges.push({ id: c.id, challenge,
                response: await encryptSecret(c.response) });
            }
          }
        } else if (prior) {
          row.challenges = prior.challenges;
        }
        if (row.password !== null || row.challenges.length > 0) secrets.push(row);
      }
      const payload = JSON.stringify({ version: 1, store, secrets });
      if (Buffer.byteLength(payload, 'utf8') > MAX_FILE_BYTES) {
        throw new Error('OneKey vault exceeds the file size limit');
      }
      const tmp = path.join(path.dirname(file), `.onekeys.${randomUUID()}.tmp`);
      let created = false;
      try {
        const handle = await fs.promises.open(tmp, 'wx', 0o600);
        created = true; // mark immediately — even a failed write leaves debris to clean
        try { await handle.writeFile(payload); } finally { await handle.close(); }
        if (!owns()) throw new Error('OneKey store ownership lost');
        fs.renameSync(tmp, file); // atomic commit — no await between check and rename
        state = { store, secrets };
        revision += 1;
        created = false; // renamed — the temp no longer exists
        return await snapshot();
      } finally {
        if (created) {
          try { await fs.promises.unlink(tmp); } catch { /* gone */ }
        }
      }
    } finally {
      busy = false;
    }
  }

  async function reveal(expectedRevision, id, owns) {
    await load();
    if (busy || expectedRevision !== revision || !owns()
        || typeof id !== 'string' || !ID_RE.test(id)) {
      throw new Error('OneKey store changed; reload and retry');
    }
    busy = true;
    try {
      const row = state ? state.secrets.find((r) => r.id === id) : null;
      if (!row || row.password === null) return null;
      const captured = state;
      let text;
      try {
        text = await decrypt(Buffer.from(row.password, 'base64'));
      } catch {
        throw new Error('Stored credential could not be read');
      }
      if (state !== captured || !owns()) {
        throw new Error('OneKey store changed; reload and retry');
      }
      return text;
    } finally {
      busy = false;
    }
  }

  // prompts === null → password answer [password] | null.
  // prompts is the raw ssh2 list [{prompt,echo}] — compared exactly, never
  // against sanitized display text. Returns full ordered array or null.
  async function answers(id, username, prompts, owns) {
    try { await load(); } catch { return null; } // corrupt vault → manual prompts
    if (typeof id !== 'string' || !ID_RE.test(id) || !owns()) {
      throw new Error('OneKey store access denied');
    }
    const row = state ? state.secrets.find((r) => r.id === id) : null;
    if (!row) return null;
    const entry = state ? state.store.entries.find((e) => e.id === id) : null;
    if (!entry || entry.kind !== 'ssh') return null;
    if (entry.user && entry.user !== username) return null;
    const captured = state;
    const get = async (b64) => {
      const out = await decrypt(Buffer.from(b64, 'base64'));
      if (!owns()) throw new Error('OneKey store access denied');
      if (state !== captured) return { replaced: true };
      return { text: cleanSecret(out) };
    };
    if (prompts === null) {
      if (row.password === null) return null;
      try {
        const r = await get(row.password);
        return r.replaced ? null : [r.text];
      } catch (err) {
        if (!owns()) throw err;
        return null; // decryption failed — fall back to manual prompts
      }
    }
    const list = Array.isArray(prompts) ? prompts : [];
    if (list.length < 1 || list.length > MAX_RULES) return null;
    const wanted = new Set();
    for (const p of list) {
      if (!p || p.echo !== false || typeof p.prompt !== 'string' || p.prompt === '') return null;
      if (wanted.has(p.prompt)) return null; // duplicate prompts can't be served
      wanted.add(p.prompt);
    }
    // All prompts must match saved rules exactly before any decryption.
    const byPrompt = new Map(row.challenges.map((c) => [c.challenge, c]));
    for (const p of list) {
      if (!byPrompt.has(p.prompt)) return null;
    }
    const out = [];
    try {
      for (const p of list) {
        const r = await get(byPrompt.get(p.prompt).response);
        if (r.replaced) { out.fill(''); return null; }
        out.push(r.text);
      }
    } catch (err) {
      out.fill('');
      if (!owns()) throw err;
      return null;
    }
    return out;
  }

  return { snapshot, save, reveal, answers };
}

module.exports = { createOneKeyStore };
