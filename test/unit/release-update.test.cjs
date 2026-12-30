'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { checkStableRelease, downloadRelease } = require('../../src/core/workspace/release-update.cjs');

const latest = 'https://api.github.com/repos/superluckyyab/harbor-terminal/releases/latest';
const bytes = Buffer.from('small fixture');
const digest = createHash('sha256').update(bytes).digest('hex');
function release(version = '1.0.10') {
  const name = `Harbor-Terminal-${version}-windows-x64.zip`;
  return {
    tag_name: `v${version}`, draft: false, prerelease: false,
    assets: [{
      name, state: 'uploaded', size: bytes.length, digest: `sha256:${digest}`,
      browser_download_url: `https://github.com/superluckyyab/harbor-terminal/releases/download/v${version}/${name}`,
    }],
  };
}
function metadata(data, status = 200) {
  return async (url, opts) => {
    assert.equal(url, latest);
    assert.equal(opts.redirect, 'manual');
    assert.equal(opts.credentials, 'omit');
    return new Response(JSON.stringify(data), { status });
  };
}
async function available() {
  return (await checkStableRelease('1.0.9', { fetch: metadata(release()) })).asset;
}
async function dir(t) {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'harbor-update-test-'));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  return folder;
}
const response = (content = bytes) => new Response(content, { status: 200 });

test('stable versions compare numerically, including local prereleases', async () => {
  assert.equal((await checkStableRelease('1.0.10', { fetch: metadata(release()) })).status, 'current');
  assert.equal((await checkStableRelease('1.0.11', { fetch: metadata(release()) })).status, 'ahead');
  assert.equal((await checkStableRelease('1.0.2-dev.1', { fetch: metadata(release('1.0.1')) })).status, 'ahead');
  assert.equal((await checkStableRelease('1.0.10-dev.1', { fetch: metadata(release()) })).status, 'available');
  assert.equal((await checkStableRelease('1.0.9', { fetch: metadata(release()) })).status, 'available');
  let requests = 0;
  await checkStableRelease('1.0.9', { fetch: async (...args) => { requests += 1; return metadata(release())(...args); } });
  assert.equal(requests, 1);
});

test('missing, draft and prerelease releases do not offer downloads', async () => {
  for (const entry of [{ ...release(), draft: true }, { ...release(), prerelease: true }]) {
    assert.equal((await checkStableRelease('1.0.0', { fetch: metadata(entry) })).status, 'none');
  }
  assert.equal((await checkStableRelease('1.0.0', { fetch: metadata({}, 404) })).status, 'none');
});

test('invalid metadata, release versions and asset fields fail closed', async () => {
  for (const status of [403, 429, 500]) {
    await assert.rejects(checkStableRelease('1.0.0', { fetch: metadata({}, status) }));
  }
  for (const current of ['v1.0.0', '01.0.0', '1.0', '1.0.0-01']) {
    await assert.rejects(checkStableRelease(current, { fetch: metadata(release()) }));
  }
  const invalid = [
    { ...release(), tag_name: 'v1.0.10-beta' },
    { ...release(), assets: [] },
    { ...release(), assets: [{ ...release().assets[0], name: '../wrong.zip' }] },
    { ...release(), assets: [{ ...release().assets[0], state: 'new' }] },
    { ...release(), assets: [{ ...release().assets[0], browser_download_url: 'https://example.com/file.zip' }] },
    { ...release(), assets: [{ ...release().assets[0], digest: 'sha256:bad' }] },
    { ...release(), assets: [{ ...release().assets[0], size: 512 * 1024 * 1024 + 1 }] },
    { ...release(), assets: [{ ...release().assets[0], size: 0 }] },
  ];
  for (const item of invalid) await assert.rejects(checkStableRelease('1.0.0', { fetch: metadata(item) }));
  await assert.rejects(checkStableRelease('1.0.0', { fetch: async () => new Response('{') }));
  await assert.rejects(checkStableRelease('1.0.0', {
    fetch: async () => new Response('x'.repeat(1024 * 1024 + 1)),
  }));
  await assert.rejects(checkStableRelease('1.0.0', {
    fetch: async () => new Response(null, { status: 302, headers: { location: 'https://example.com/' } }),
  }));
});

test('verified download uses allowed redirect and does not replace existing file', async (t) => {
  const directory = await dir(t);
  const asset = await available();
  const existing = path.join(directory, asset.name);
  await fs.writeFile(existing, 'existing');
  const urls = [];
  const percentages = [];
  const result = await downloadRelease(asset, { directory, onProgress: (n) => percentages.push(n),
    fetch: async (url, opts) => {
      urls.push(url);
      assert.equal(opts.redirect, 'manual');
      assert.equal(opts.credentials, 'omit');
      return urls.length === 1
        ? new Response(null, { status: 302, headers: { location: 'https://release-assets.githubusercontent.com/a?token=fixture' } })
        : response();
    } });
  assert.deepEqual(urls, [asset.url, 'https://release-assets.githubusercontent.com/a?token=fixture']);
  assert.equal(await fs.readFile(existing, 'utf8'), 'existing');
  assert.equal(await fs.readFile(result, 'utf8'), bytes.toString());
  assert.match(path.basename(result), / \(1\)\.zip$/);
  assert.equal(percentages.at(-1), 100);
  assert.deepEqual((await fs.readdir(directory)).sort(), [path.basename(result), asset.name].sort());
});

test('rejects forbidden redirects, bad content and abort without leaving files', async (t) => {
  const directory = await dir(t);
  const asset = await available();
  for (const location of [
    'https://example.com/a', 'http://release-assets.githubusercontent.com/a',
    'https://u@release-assets.githubusercontent.com/a', 'https://release-assets.githubusercontent.com:444/a',
  ]) {
    await assert.rejects(downloadRelease(asset, { directory,
      fetch: async () => new Response(null, { status: 302, headers: { location } }) }));
  }
  for (const content of [Buffer.from('wrong fixture'), bytes.subarray(1), Buffer.concat([bytes, bytes])]) {
    await assert.rejects(downloadRelease(asset, { directory, fetch: async () => response(content) }));
  }
  const controller = new AbortController();
  await assert.rejects(downloadRelease(asset, { directory, signal: controller.signal,
    fetch: async () => response(), onProgress: () => controller.abort() }));
  assert.deepEqual(await fs.readdir(directory), []);
});

test('allows objects storage redirects but enforces the redirect limit', async (t) => {
  const directory = await dir(t);
  const asset = await available();
  let count = 0;
  const dest = await downloadRelease(asset, { directory, fetch: async () => {
    count += 1;
    return count === 1
      ? new Response(null, { status: 302, headers: { location: 'https://objects.githubusercontent.com/blob' } })
      : response();
  } });
  assert.equal(await fs.readFile(dest, 'utf8'), bytes.toString());
  await fs.unlink(dest);
  count = 0;
  await assert.rejects(downloadRelease(asset, { directory, fetch: async () => {
    count += 1;
    return new Response(null, { status: 302, headers: { location: 'https://objects.githubusercontent.com/blob' } });
  } }));
  assert.equal(count, 4);
  assert.deepEqual(await fs.readdir(directory), []);
});

test('fetch and response-stream failures are network errors and clean partial files', async (t) => {
  const directory = await dir(t);
  const asset = await available();
  await assert.rejects(checkStableRelease('1.0.0', {
    fetch: async () => { throw new Error('offline'); },
  }), (err) => err.code === 'network');
  await assert.rejects(downloadRelease(asset, { directory,
    fetch: async () => { throw new Error('offline'); } }), (err) => err.code === 'network');
  const body = new ReadableStream({
    start(controller) { controller.error(new Error('read failed')); },
  });
  await assert.rejects(downloadRelease(asset, { directory,
    fetch: async () => new Response(body, { status: 200 }) }), (err) => err.code === 'network');
  assert.deepEqual(await fs.readdir(directory), []);
});

test('a substituted part path is never published or unlinked', async (t) => {
  const directory = await dir(t);
  const asset = await available();
  let swappedPath = null;
  await assert.rejects(downloadRelease(asset, {
    directory,
    fetch: async () => response(),
    onProgress: () => {
      if (swappedPath) return;
      const part = fsSync.readdirSync(directory).find((name) => name.endsWith('.part'));
      if (!part) throw new Error('part missing after a written chunk');
      swappedPath = path.join(directory, part);
      fsSync.renameSync(swappedPath, `${swappedPath}.held`);
      fsSync.writeFileSync(swappedPath, 'unrelated');
    },
  }), (err) => err.code === 'integrity');
  assert.ok(swappedPath, 'progress observed a written partial file');
  assert.equal(await fs.readFile(swappedPath, 'utf8'), 'unrelated');
  const entries = await fs.readdir(directory);
  assert.equal(entries.some((name) => name.endsWith('.zip')), false);
});
