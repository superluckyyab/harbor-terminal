'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { resolveTmux, resolveSession, TMUX_CANDIDATES } = require('../../src/core/storage/options.cjs');

// Self-contained fake tmux executable (executable bit is what matters).
const fixDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ht-tmux-'));
const fixTmux = path.join(fixDir, 'tmux');
fs.writeFileSync(fixTmux, '#!/bin/sh\nexit 0\n');
fs.chmodSync(fixTmux, 0o755);
const FIXTURE = ['/nonexistent/tmux', fixTmux];

test('attach argv is exact: attach-session -t =NAME', () => {
  const d = resolveTmux({ tmuxName: 'work' }, 'darwin', FIXTURE);
  assert.equal(d.kind, 'tmux');
  assert.equal(d.executable, fixTmux);
  assert.deepEqual(d.args, ['attach-session', '-t', '=work']);
  assert.equal(d.label, 'tmux work');
});

test('create-or-attach argv is exact: new-session -A -s NAME', () => {
  const d = resolveTmux({ tmuxName: 'sess_1', tmuxAction: 'create-or-attach' }, 'darwin', FIXTURE);
  assert.deepEqual(d.args, ['new-session', '-A', '-s', 'sess_1']);
});

test('session names: strict regex — no dots, colon, flags, or empty', () => {
  for (const n of ['', 'a.b', 'a:b', '-x', 'a b', 'a;b', '../x', 'a@b', 'x'.repeat(65), 42, null]) {
    assert.throws(() => resolveTmux({ tmuxName: n }, 'darwin', FIXTURE), /tmux session name/i, JSON.stringify(n));
  }
  for (const n of ['a', 'Z9', '_x', 'a-b_c-1', 'x'.repeat(64)]) {
    assert.doesNotThrow(() => resolveTmux({ tmuxName: n }, 'darwin', FIXTURE), JSON.stringify(n));
  }
});

test('unknown tmuxAction rejected; missing/empty defaults to attach', () => {
  assert.throws(() => resolveTmux({ tmuxName: 's', tmuxAction: 'kill-server' }, 'darwin', FIXTURE), /Unknown tmux action/);
  assert.throws(() => resolveTmux({ tmuxName: 's', tmuxAction: '-evil' }, 'darwin', FIXTURE), /Unknown tmux action/);
  assert.deepEqual(resolveTmux({ tmuxName: 's' }, 'darwin', FIXTURE).args,
    ['attach-session', '-t', '=s']);
  assert.deepEqual(resolveTmux({ tmuxName: 's', tmuxAction: '' }, 'darwin', FIXTURE).args,
    ['attach-session', '-t', '=s']);
});

test('no tmux executable → clear error; candidates tried in order', () => {
  assert.throws(() => resolveTmux({ tmuxName: 's' }, 'darwin', ['/no/tmux/here']),
    /tmux not found/);
});

test('non-darwin platforms rejected cleanly', () => {
  assert.throws(() => resolveTmux({ tmuxName: 's' }, 'win32', FIXTURE), /macOS only/);
  assert.throws(() => resolveTmux({ tmuxName: 's' }, 'linux', FIXTURE), /macOS only/);
});

test('resolveSession dispatches tmux using the installed candidate when present', () => {
  const executable = TMUX_CANDIDATES.find((p) => {
    try { fs.accessSync(p, fs.constants.X_OK); return true; } catch { return false; }
  });
  if (!executable) {
    assert.throws(() => resolveSession({ type: 'tmux', tmuxName: 's' }, 'darwin'), /tmux not found/);
    return;
  }
  const d = resolveSession({ type: 'tmux', tmuxName: 's' }, 'darwin');
  assert.equal(d.executable, executable);
  assert.deepEqual(d.args, ['attach-session', '-t', '=s']);
});
