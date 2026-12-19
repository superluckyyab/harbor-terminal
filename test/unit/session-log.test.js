'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createSessionLog, MAX_LOG_BYTES, MAX_PENDING_BYTES } = require('../../src/core/terminal/log.cjs');
const { readAutoLog, saveAutoLog, pinLogDirectory, verifyLogDirectory } = require('../../src/core/storage/auto-log.cjs');

async function tmpdir() {
  return fsp.mkdtemp(path.join(os.tmpdir(), 'ht-log-'));
}

test('auto-log defaults off, remembers its folder across toggles and rejects a replaced folder', async (t) => {
  const dir = await tmpdir();
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'prefs.json');
  const folder = path.join(dir, 'logs');
  fs.mkdirSync(folder);
  assert.equal(readAutoLog(file).enabled, false);
  const settings = { enabled: true, ...pinLogDirectory(folder) };
  saveAutoLog(file, settings);
  assert.deepEqual(readAutoLog(file), settings);
  verifyLogDirectory(readAutoLog(file));
  saveAutoLog(file, { ...settings, enabled: false });
  assert.deepEqual(readAutoLog(file), { ...settings, enabled: false });
  fs.renameSync(folder, folder + '-old');
  fs.mkdirSync(folder);
  assert.throws(() => verifyLogDirectory(readAutoLog(file)), /changed/);
  fs.writeFileSync(file, '{');
  assert.equal(readAutoLog(file).enabled, false);
});

test('exclusive create: existing path is refused before any write', async () => {
  const dir = await tmpdir();
  try {
    const p = path.join(dir, 'log.txt');
    fs.writeFileSync(p, 'keep me');
    assert.throws(() => createSessionLog(p), /EEXIST/);
    assert.equal(fs.readFileSync(p, 'utf8'), 'keep me');
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('compact local log timestamps follow lines across chunks and midnight', async (t) => {
  const { createTimestampedLog } = require('../../src/core/terminal/log.cjs');
  const dir = await tmpdir();
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  let now = new Date(2026, 0, 9, 23, 59, 59);
  const log = createTimestampedLog(path.join(dir, 'time.log'), { now: () => now });
  log.write('第一行\r20%\r');
  log.write('100%\r');
  log.write('\n\nsecond\nthi');
  now = new Date(2026, 0, 10, 0, 0, 1);
  log.write('rd\r\nnext\nlast\n');
  log.close();
  await log.settled;
  const expected = '01-09 23:59:59 第一行\r20%\r100%\r\n\n'
    + '01-09 23:59:59 second\n01-09 23:59:59 third\r\n'
    + '01-10 00:00:01 next\n01-10 00:00:01 last\n';
  assert.equal(fs.readFileSync(log.path, 'utf8'), expected);
  assert.equal(log.bytesWritten, Buffer.byteLength(expected));
});

test('timestamped logs accept a burst of short lines and continue logging', async (t) => {
  const { createTimestampedLog } = require('../../src/core/terminal/log.cjs');
  const dir = await tmpdir();
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const log = createTimestampedLog(path.join(dir, 'burst.log'));
  assert.equal(log.write('x\n'.repeat(32768)), true);
  assert.equal(log.write('done'), true);
  log.close();
  await log.settled;
  const lines = fs.readFileSync(log.path, 'utf8').split('\n');
  assert.equal(lines.length, 32769);
  assert.match(lines.at(-1), / done$/);
});

test('written bytes land exactly, in order', async () => {
  const dir = await tmpdir();
  try {
    const p = path.join(dir, 'out.log');
    const log = createSessionLog(p);
    log.write('first\r\n');
    log.write('second \x1b[31mbytes\x1b[0m');
    log.close();
    await log.settled;
    assert.equal(fs.readFileSync(p, 'utf8'), 'first\r\nsecond \x1b[31mbytes\x1b[0m');
    assert.equal(log.bytesWritten, 'first\r\nsecond \x1b[31mbytes\x1b[0m'.length);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('close() drains the accepted queue — immediate close loses nothing', async () => {
  const dir = await tmpdir();
  try {
    const writes = [];
    let release;
    const gate = new Promise((r) => { release = r; });
    const fakeWrite = (fd, buf, off, len, pos, cb) => {
      writes.push(buf.subarray(off, off + len).toString());
      gate.then(() => cb(null, len));
    };
    const log = createSessionLog(path.join(dir, 'drain.log'), { write: fakeWrite });
    log.write('A');
    log.write('B');
    log.write('C');
    // Close while the first write is still gated: fd must NOT close yet.
    let settled = false;
    // Attached before any awaits, so it runs before later continuations.
    log.settled.then(() => { settled = true; });
    log.close();
    assert.equal(log.write('D'), false); // closing rejects new writes
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(settled, false); // still draining
    release();
    await log.settled;
    assert.equal(settled, true);
    assert.deepEqual(writes, ['A', 'B', 'C']); // all accepted bytes in order
    assert.equal(log.bytesWritten, 3);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('partial writes are retried in order until the buffer drains', async () => {
  const dir = await tmpdir();
  try {
    const chunks = [];
    const fakeWrite = (fd, buf, off, len, pos, cb) => {
      // Always write only the first byte — forces offset advancement.
      chunks.push(buf.subarray(off, off + 1).toString());
      cb(null, 1);
    };
    const log = createSessionLog(path.join(dir, 'partial.log'), { write: fakeWrite });
    log.write('abc');
    log.write('xy');
    log.close();
    await log.settled;
    assert.deepEqual(chunks, ['a', 'b', 'c', 'x', 'y']);
    assert.equal(log.bytesWritten, 5);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('total size cap refuses further writes', async () => {
  const dir = await tmpdir();
  try {
    const p = path.join(dir, 'cap.log');
    const log = createSessionLog(p);
    assert.equal(log.write('x'.repeat(100)), true);
    assert.equal(log.write('y'.repeat(MAX_LOG_BYTES)), false);
    log.close();
    await log.settled;
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('backpressure: pending over MAX_PENDING stops accepting but keeps queue', async () => {
  const dir = await tmpdir();
  try {
    let release;
    const gate = new Promise((r) => { release = r; });
    const writes = [];
    const fakeWrite = (fd, buf, off, len, pos, cb) => {
      writes.push(buf.subarray(off, off + len).toString());
      gate.then(() => cb(null, len));
    };
    const log = createSessionLog(path.join(dir, 'bp.log'), { write: fakeWrite });
    const chunk = 'x'.repeat(MAX_PENDING_BYTES - 8);
    assert.equal(log.write(chunk), true);         // in flight
    assert.equal(log.write('q'.repeat(16)), false); // exceeds pending cap
    release();
    log.close();
    await log.settled;
    assert.deepEqual(writes, [chunk]); // refused chunk never reached the sink
    assert.equal(log.bytesWritten, chunk.length);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('zero or invalid write counts fail the log exactly once', async () => {
  const dir = await tmpdir();
  try {
    let errs = 0;
    const log = createSessionLog(path.join(dir, 'zero.log'), {
      write: (fd, buf, off, len, pos, cb) => cb(null, 0), // zero progress
      onError: () => { errs += 1; },
    });
    assert.equal(log.write('a'), true);
    await log.settled;
    assert.equal(log.write('b'), false);
    assert.equal(errs, 1);
    assert.match(log.lastError.message, /invalid count/);
    // Close after failure is still safe/idempotent.
    log.close();
    await log.settled;
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('write error fires onError once, closes fd, writes become no-ops', async () => {
  const dir = await tmpdir();
  try {
    let errs = 0;
    const log = createSessionLog(path.join(dir, 'err.log'), {
      write: (fd, buf, off, len, pos, cb) => cb(new Error('disk gone')),
      onError: () => { errs += 1; },
    });
    assert.equal(log.write('a'), true);
    await log.settled;
    assert.equal(log.write('b'), false);
    log.close(); // idempotent
    assert.equal(errs, 1);
    assert.equal(log.bytesWritten, 0);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('autoLogFileName: UTC-safe leaf name only, never a path', () => {
  const { autoLogFileName } = require('../../src/core/terminal/log.cjs');
  const n = autoLogFileName(new Date('2026-01-02T03:04:05.678Z'), 'abcd1234');
  assert.match(n, /^harbor-\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}-\d{3}Z-abcd1234\.log$/);
  assert.ok(!n.includes('/') && !n.includes('\\') && !n.includes(':'));
});
