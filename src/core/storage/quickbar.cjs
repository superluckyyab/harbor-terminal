'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

let modelPromise;

function storeError() { return new Error('Quick Bar store file is not recognized'); }

async function validate(raw) {
  modelPromise ||= import('../../renderer/quickbar.mjs');
  const { validateStoredQuickBar } = await modelPromise;
  let clean;
  try {
    clean = validateStoredQuickBar(raw);
  } catch (err) {
    if (/size limit/i.test(String(err && err.message ? err.message : err))) {
      throw new Error('Quick Bar store exceeds the size limit');
    }
    throw storeError();
  }
  const payload = JSON.stringify(clean);
  return { clean, payload };
}

function createQuickBarStore(file) {
  let chain = Promise.resolve();

  async function readRaw() {
    let handle;
    try {
      handle = await fs.promises.open(file, 'r');
    } catch (err) {
      if (err && err.code === 'ENOENT') return null;
      throw err;
    }
    try {
      const { MAX_STORE_CHARS } = await (modelPromise ||= import('../../renderer/quickbar.mjs'));
      const maxBytes = MAX_STORE_CHARS * 4;
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > maxBytes) throw storeError();
      const buffer = Buffer.alloc(maxBytes + 1);
      let bytes = 0;
      while (bytes < buffer.length) {
        const result = await handle.read(buffer, bytes, buffer.length - bytes, bytes);
        if (!result.bytesRead) break;
        bytes += result.bytesRead;
      }
      if (bytes > maxBytes) throw storeError();
      const rawBytes = buffer.subarray(0, bytes);
      const text = rawBytes.toString('utf8');
      if (text.length > MAX_STORE_CHARS || !Buffer.from(text, 'utf8').equals(rawBytes)) {
        throw storeError();
      }
      let parsed;
      try { parsed = JSON.parse(text); } catch { throw storeError(); }
      return (await validate(parsed)).clean;
    } finally {
      await handle.close();
    }
  }

  async function commit(raw, owns) {
    await readRaw();
    const { clean, payload } = await validate(raw);
    if (owns && !owns()) throw new Error('Quick Bar store ownership lost');
    await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = path.join(path.dirname(file), `.quickbar.${randomUUID()}.tmp`);
    let created = false;
    try {
      const handle = await fs.promises.open(tmp, 'wx', 0o600);
      created = true;
      try { await handle.writeFile(payload); } finally { await handle.close(); }
      if (owns && !owns()) throw new Error('Quick Bar store ownership lost');
      fs.renameSync(tmp, file);
      created = false;
      return clean;
    } finally {
      if (created) {
        try { await fs.promises.unlink(tmp); } catch { /* gone */ }
      }
    }
  }

  function write(state, owns) {
    const job = chain.then(() => commit(state, owns));
    chain = job.catch(() => {});
    return job;
  }

  return { read: readRaw, write };
}

module.exports = {
  createQuickBarStore,
};
