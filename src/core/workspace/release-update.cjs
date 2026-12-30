'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomBytes } = require('node:crypto');

const REPO = 'https://github.com/superluckyyab/harbor-terminal';
const LATEST = 'https://api.github.com/repos/superluckyyab/harbor-terminal/releases/latest';
const MAX_ZIP = 512 * 1024 * 1024;
const MAX_JSON = 1024 * 1024;
const HEADERS = { 'user-agent': 'Harbor-Terminal', accept: 'application/vnd.github+json' };

function fail(code) {
  const err = new Error('Update unavailable');
  err.code = code;
  throw err;
}

function versionParts(value, release = false) {
  if (typeof value !== 'string' || value.length > 128) fail('metadata');
  const match = (release
    ? /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
    : /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/).exec(value);
  if (!match) fail('metadata');
  const parts = match.slice(1, 4).map(Number);
  if (parts.some((n) => !Number.isSafeInteger(n))) fail('metadata');
  if (!release && match[4] && match[4].split('.').some((v) => /^\d+$/.test(v) && v.length > 1 && v[0] === '0')) fail('metadata');
  return { parts, prerelease: !release && !!match[4] };
}

function validateAsset(asset, version) {
  versionParts(`v${version}`, true);
  const name = `Harbor-Terminal-${version}-windows-x64.zip`;
  const url = `${REPO}/releases/download/v${version}/${name}`;
  if (!asset || asset.name !== name || asset.state !== 'uploaded'
    || asset.browser_download_url !== url || !Number.isSafeInteger(asset.size)
    || asset.size <= 0 || asset.size > MAX_ZIP
    || typeof asset.digest !== 'string' || !/^sha256:[a-fA-F0-9]{64}$/.test(asset.digest)) fail('asset');
  return { version, name, url, size: asset.size, digest: asset.digest.slice(7).toLowerCase() };
}

async function discard(response) {
  try { await response.body?.cancel(); } catch { /* already closed */ }
}

function sameOwnedFile(stats, identity) {
  return Boolean(stats && identity && stats.isFile()
    && stats.dev === identity.dev && stats.ino === identity.ino);
}

async function ownedPartStats(part, identity, size = null) {
  let stats;
  try { stats = await fs.lstat(part); }
  catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return null;
    fail('disk');
  }
  if (!sameOwnedFile(stats, identity)) return null;
  if (size !== null && stats.size !== size) return null;
  return stats;
}

async function readBounded(response, limit, signal) {
  const reader = response.body?.getReader();
  if (!reader) fail('metadata');
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      signal.throwIfAborted();
      let read;
      try { read = await reader.read(); } catch (err) { if (signal.aborted) throw err; fail('network'); }
      const { value, done } = read;
      if (done) break;
      total += value.byteLength;
      if (total > limit) fail('metadata');
      chunks.push(Buffer.from(value));
    }
    signal.throwIfAborted();
    return Buffer.concat(chunks, total).toString('utf8');
  } finally {
    try { await reader.cancel(); } catch { /* already closed */ }
    reader.releaseLock();
  }
}

async function checkStableRelease(currentVersion, { signal, fetch = globalThis.fetch } = {}) {
  const local = versionParts(currentVersion);
  const timeout = AbortSignal.timeout(15000);
  const op = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    let res;
    try { res = await fetch(LATEST, { method: 'GET', headers: HEADERS, redirect: 'manual', credentials: 'omit', signal: op }); }
    catch (err) { if (op.aborted) throw err; fail('network'); }
    if (res.status === 404) { await discard(res); return { status: 'none' }; }
    if (!res.ok) { await discard(res); fail(res.status === 403 || res.status === 429 ? 'rate' : 'network'); }
    let data;
    try { data = JSON.parse(await readBounded(res, MAX_JSON, op)); } catch (err) {
      if (err.code || op.aborted) throw err;
      fail('metadata');
    }
    if (!data || typeof data !== 'object' || typeof data.draft !== 'boolean'
      || typeof data.prerelease !== 'boolean') fail('metadata');
    if (data.draft || data.prerelease) return { status: 'none' };
    const remote = versionParts(data.tag_name, true);
    const version = remote.parts.join('.');
    let cmp = 0;
    for (let i = 0; i < 3 && cmp === 0; i += 1) cmp = Math.sign(remote.parts[i] - local.parts[i]);
    if (cmp < 0) return { status: 'ahead', version };
    if (cmp === 0 && !local.prerelease) return { status: 'current', version };
    if (!Array.isArray(data.assets)) fail('asset');
    const name = `Harbor-Terminal-${version}-windows-x64.zip`;
    const matches = data.assets.filter((a) => a?.name === name);
    if (matches.length !== 1) fail('asset');
    return { status: 'available', version, asset: validateAsset(matches[0], version) };
  } catch (err) {
    if (err.code && ['metadata', 'asset', 'rate', 'network'].includes(err.code)) throw err;
    fail(signal?.aborted ? 'canceled' : 'network');
  }
}

function redirectAllowed(value) {
  try {
    const url = new URL(value);
    const authority = /^https:\/\/([^/?#]+)/i.exec(value)?.[1];
    return url.protocol === 'https:' && !!authority && !authority.includes('@')
      && !authority.includes(':') && !url.username && !url.password && !url.port
      && ['release-assets.githubusercontent.com', 'objects.githubusercontent.com'].includes(url.hostname);
  } catch { return false; }
}

async function downloadRelease(asset, { directory, signal, fetch = globalThis.fetch, onProgress } = {}) {
  const validated = validateAsset({
    name: asset?.name, state: 'uploaded', browser_download_url: asset?.url,
    size: asset?.size, digest: `sha256:${asset?.digest || ''}`,
  }, asset?.version);
  const timeout = AbortSignal.timeout(10 * 60 * 1000);
  const op = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let part;
  let file;
  let reader;
  let identity;
  let ownsPart = false;
  try {
    op.throwIfAborted();
    let url = validated.url;
    let res;
    for (let i = 0; i <= 3; i += 1) {
      try {
        res = await fetch(url, { method: 'GET', headers: { 'user-agent': 'Harbor-Terminal' },
          redirect: 'manual', credentials: 'omit', signal: op });
      } catch (err) { if (op.aborted) throw err; fail('network'); }
      if (![301, 302, 303, 307, 308].includes(res.status)) break;
      const next = res.headers.get('location');
      await discard(res);
      if (i === 3 || !next || !redirectAllowed(next)) fail('network');
      url = next;
      res = null;
    }
    if (!res?.ok) { if (res) await discard(res); fail('network'); }
    try { reader = res.body?.getReader(); } catch { fail('network'); }
    if (!reader) fail('network');
    part = path.join(directory, `.harbor-update-${randomBytes(16).toString('hex')}.part`);
    file = await fs.open(part, 'wx', 0o600);
    const opened = await file.stat();
    identity = { dev: opened.dev, ino: opened.ino };
    ownsPart = true;
    const hash = createHash('sha256');
    let total = 0;
    let lastPercent = -1;
    while (true) {
      op.throwIfAborted();
      let read;
      try { read = await reader.read(); } catch (err) { if (op.aborted) throw err; fail('network'); }
      const { value, done } = read;
      if (done) break;
      total += value.byteLength;
      if (total > validated.size) fail('integrity');
      const chunk = Buffer.from(value);
      hash.update(chunk);
      for (let pos = 0; pos < chunk.length;) {
        op.throwIfAborted();
        const { bytesWritten } = await file.write(chunk, pos, chunk.length - pos);
        if (!bytesWritten) fail('disk');
        pos += bytesWritten;
      }
      const percent = Math.floor(total * 100 / validated.size);
      if (percent !== lastPercent) { lastPercent = percent; onProgress?.(percent); }
    }
    op.throwIfAborted();
    if (total !== validated.size || hash.digest('hex') !== validated.digest) fail('integrity');
    await file.close();
    file = null;
    for (let i = 0; i <= 99; i += 1) {
      op.throwIfAborted();
      const name = i ? validated.name.replace(/\.zip$/, ` (${i}).zip`) : validated.name;
      const destination = path.join(directory, name);
      if (!await ownedPartStats(part, identity, validated.size)) fail('integrity');
      try {
        await fs.link(part, destination);
        return destination;
      } catch (err) {
        if (err.code !== 'EEXIST') throw err;
      }
    }
    fail('disk');
  } catch (err) {
    if (['asset', 'metadata', 'network', 'integrity', 'disk'].includes(err.code)) throw err;
    fail(signal?.aborted ? 'canceled' : timeout.aborted ? 'network' : 'disk');
  } finally {
    try { await reader?.cancel(); } catch { /* already closed */ }
    try { reader?.releaseLock(); } catch { /* already released */ }
    try { await file?.close(); } catch { /* already closed */ }
    if (ownsPart) {
      try { if (await ownedPartStats(part, identity)) await fs.unlink(part); }
      catch { /* already removed or substituted */ }
    }
  }
}

module.exports = { checkStableRelease, downloadRelease };
