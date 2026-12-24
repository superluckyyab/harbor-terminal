import { test } from 'node:test';
import assert from 'node:assert/strict';
import xterm from '@xterm/xterm';
import { attachShellOutline, pastedCommandMarker } from '../../src/renderer/shell-outline.mjs';
import { createTypedCommandRecorder } from '../../src/renderer/typed-outline.mjs';

const { Terminal } = xterm;

test('multiline paste anchors follow each echoed command past intervening output', async () => {
  const term = new Terminal({ cols: 40, rows: 12, allowProposedApi: true });
  const entries = [];
  const rec = createTypedCommandRecorder({
    captureMarker: () => term.registerMarker(0),
    onCommand: (text, marker, source, batch) => entries.push({ text, marker, batch }),
  });
  rec.input('pwd\rcat a.log\rcat a.log\r');
  const echo = 'pwd\r\n/tmp\r\n$ cat a.log\r\nline one\r\nline two\r\n';
  rec.output(echo);
  assert.equal(entries.length, 2);
  rec.output('$ cat a.log\r\n');
  await new Promise(done => term.write(echo + '$ cat a.log\r\n', done));
  const lines = entries.map(({ text, marker, batch }) =>
    batch?.following ? pastedCommandMarker(term, marker, text, batch.group)?.line : marker.line);
  assert.deepEqual(lines, [0, 2, 5]);
  rec.dispose();
  term.dispose();
});

// Minimal xterm-shaped fixture: marker registry, line buffer, OSC handler.
// Mirrors real timing: at 'B' the cursor sits at the prompt's end; the
// command text + final cursorX exist by 'C'.
function fakeTerm(cols = 80) {
  const lines = [];
  const handlers = new Map();
  const buffer = {
    type: 'normal', baseY: 0, cursorY: 0, cursorX: 0,
    getLine: (i) => lines[i] || null,
  };
  const term = {
    buffer: { active: buffer },
    parser: {
      registerOscHandler: (code, cb) => { handlers.set(code, cb); return { dispose() { handlers.delete(code); } }; },
    },
    registerMarker: () => {
      const line = buffer.baseY + buffer.cursorY;
      const m = { line, isDisposed: false, _cb: null,
        onDispose(cb) { m._cb = cb; },
        dispose() { if (!m.isDisposed) { m.isDisposed = true; if (m._cb) m._cb(); } } };
      return m;
    },
  };
  const mkline = (text, wrapped = false) => ({
    isWrapped: wrapped, length: cols,
    translateToString: (trim, s, e) => text.slice(s, e),
  });
  return { term, buffer, lines, handlers, mkline,
    osc: (s) => handlers.get(133)(s) };
}

// prompt = text before cursor at B (e.g. '$ '); cmd = full typed command.
function feedCommand(f, prompt, cmd) {
  const i = f.buffer.cursorY;
  f.lines[i] = f.mkline(prompt + cmd);
  f.buffer.cursorX = prompt.length;
  f.osc('A'); f.osc('B');
  f.buffer.cursorX = prompt.length + cmd.length;
  f.osc('C');
}

test('OSC133 A/B/C records only the synthetic command text', async () => {
  const f = fakeTerm();
  let calls = 0;
  let sequence = 0;
  const o = attachShellOutline(f.term, () => { calls += 1; }, () => ++sequence);
  feedCommand(f, '$ ', 'echo hello');
  assert.equal(o.entries.length, 1);
  assert.equal(o.entries[0].label, 'echo hello');
  assert.equal(o.entries[0].kind, 'command');
  assert.equal(o.entries[0].sequence, 1);
  assert.ok(Number.isFinite(o.entries[0].createdAt));
  await Promise.resolve(); // onChange is microtask-scheduled
  assert.equal(calls, 1);
  o.dispose();
});

test('unmarked output stores nothing; D discards pending', () => {
  const f = fakeTerm();
  const o = attachShellOutline(f.term, () => {});
  f.osc('A'); f.osc('D');           // no B
  f.osc('C');                       // nothing pending
  assert.equal(o.entries.length, 0);
  f.osc('B'); f.osc('D'); f.osc('C');
  assert.equal(o.entries.length, 0);
  o.dispose();
});

test('wrapped continuation joins without a break', () => {
  const f = fakeTerm(10);
  const o = attachShellOutline(f.term, () => {});
  f.lines[0] = f.mkline('$ long--');
  f.buffer.cursorX = 2;
  f.osc('A'); f.osc('B');
  f.buffer.cursorY = 1;
  f.lines[1] = f.mkline('command');
  f.lines[1].isWrapped = true; // line 1 continues line 0
  f.buffer.cursorX = 7;
  f.osc('C');
  assert.equal(o.entries[0].label, 'long--command');
  o.dispose();
});

test('overflow keeps 100; disposed markers keep their entry (no jump)', () => {
  const f = fakeTerm();
  const o = attachShellOutline(f.term, () => {});
  for (let i = 0; i < 105; i++) {
    f.buffer.cursorY = i;
    feedCommand(f, '$ ', `c${i}`);
  }
  assert.equal(o.entries.length, 100);
  assert.equal(o.entries[0].label, 'c5');
  const victim = o.entries[3];
  victim.marker.dispose(); // scrollback trim: entry stays, jump target dies
  assert.equal(o.entries.includes(victim), true);
  assert.equal(victim.marker.isDisposed, true);
  o.dispose();
});

test('control chars / empty / >256 label rejected', () => {
  const f = fakeTerm(400);
  const o = attachShellOutline(f.term, () => {});
  feedCommand(f, '$ ', 'a\nb');
  feedCommand(f, '$ ', '   ');
  feedCommand(f, '$ ', 'x'.repeat(300));
  assert.equal(o.entries.length, 0);
  o.dispose();
});

test('repeated B replaces pending prompt; malformed finals ignored', () => {
  const f = fakeTerm();
  const o = attachShellOutline(f.term, () => {});
  f.osc('A'); f.osc('B');           // pending prompt
  f.osc('B');                       // replaced — old marker dropped
  feedCommand(f, '$ ', 'second');
  assert.equal(o.entries.length, 1);
  assert.equal(o.entries[0].label, 'second');
  // Malformed variants are not consumed as our sequences.
  assert.equal(f.osc('Bblah'), false);
  assert.equal(f.osc('Crooked'), false);
  o.dispose();
});

test('D;N and A clear pending prompt without an entry', () => {
  const f = fakeTerm();
  const o = attachShellOutline(f.term, () => {});
  f.osc('A'); f.osc('B');
  f.osc('D;0');
  f.osc('C');
  assert.equal(o.entries.length, 0);
  o.dispose();
});

test('alternate buffer is ignored, entries cleaned on dispose', () => {
  const f = fakeTerm();
  const o = attachShellOutline(f.term, () => {});
  f.buffer.type = 'alternate';
  f.osc('B'); f.osc('C');
  assert.equal(o.entries.length, 0);
  f.buffer.type = 'normal';
  feedCommand(f, '$ ', 'keep');
  assert.equal(o.entries.length, 1);
  o.dispose();
  assert.equal(o.entries.length, 0);
});

test('entries survive marker disposal; oldest are still capped at 100', async () => {
  const f = fakeTerm();
  const o = attachShellOutline(f.term, () => {});
  feedCommand(f, '$ ', 'echo kept');
  assert.equal(o.entries.length, 1);
  o.entries[0].marker.dispose(); // scrollback trimmed
  assert.equal(o.entries.length, 1);
  assert.equal(o.entries[0].label, 'echo kept');
  assert.equal(o.entries[0].marker.isDisposed, true);
  for (let i = 0; i < 100; i += 1) {
    feedCommand(f, '$ ', `cmd ${i}`);
  }
  assert.equal(o.entries.length, 100);
  o.dispose();
});

// Real xterm regressions: the DOM-less terminal's actual buffer/cell model —
// cursor edits after B must not truncate the recorded command.
test('real xterm: cursor moved back still records the full command', async () => {
  const term = new Terminal({ cols: 32 });
  const o = attachShellOutline(term, () => {});
  await new Promise((r) => term.write('$ \x1b]133;B\x07history\x1b[3D\x1b]133;C\x07', r));
  assert.equal(o.entries.length, 1);
  assert.equal(o.entries[0].label, 'history');
  o.dispose();
});

test('real xterm: cursor parked at B and split OSC writes', async () => {
  const term = new Terminal({ cols: 32 });
  const o = attachShellOutline(term, () => {});
  await new Promise((r) => term.write('$ \x1b]133;B\x07git status', r));
  await new Promise((r) => term.write('\x1b[9D\x1b]133;C\x07', r)); // cursor to B col
  assert.equal(o.entries.length, 1);
  assert.equal(o.entries[0].label, 'git status');
  o.dispose();
});

test('real xterm: null-gap right text is never scanned across', async () => {
  const term = new Terminal({ cols: 40 });
  const o = attachShellOutline(term, () => {});
  // 'ab' then cursor-forward jump leaves cols 4-7 never written (null
  // cells); 'cd' sits beyond the gap and must stay out of the command.
  await new Promise((r) => term.write('$ \x1b]133;B\x07ab\x1b[4Ccd\x1b[8D\x1b]133;C\x07', r));
  assert.equal(o.entries.length, 1);
  assert.equal(o.entries[0].label, 'ab');
  o.dispose();
});

test('real xterm: wrapped command reads across the wrap boundary', async () => {
  const term = new Terminal({ cols: 12 });
  const o = attachShellOutline(term, () => {});
  const cmd = 'echo averylongcommand';
  await new Promise((r) => term.write(`$ \x1b]133;B\x07${cmd}\x1b]133;C\x07`, r));
  assert.equal(o.entries.length, 1);
  assert.equal(o.entries[0].label, cmd);
  o.dispose();
});

test('Outline records the displayed command after remote completion, recall and edits', async () => {
  const term = new Terminal({ cols: 32, rows: 8, allowProposedApi: true });
  const entries = [];
  const rec = createTypedCommandRecorder({
    term,
    captureMarker: () => term.registerMarker(0),
    onCommand: (text, marker) => entries.push([text, marker.line]),
  });
  async function output(data) {
    rec.output(data);
    await new Promise(done => term.write(data, done));
  }
  await output('[root@smarc ~]# ');
  rec.input('\x1b[A');
  await output('journalctl -f -u leds');
  rec.input('\x01');
  await output('\x1b[A\r\x1b[16C');
  rec.input('\r');
  await output('\r\n\r\n[root@smarc ~]# ');
  assert.deepEqual(entries.shift(), ['journalctl -f -u leds', 0]);
  rec.input('cd /lib/sys\t');
  await output('cd /lib/systemd/');
  rec.input('sys\t\r');
  await output('system\r\n[root@smarc system]# ');
  rec.input('\x1b[A\r');
  await output('journalctl -f -u leds\r\n' + 'log\r\n'.repeat(500));
  rec.input('\x03');
  await output('^C\r\n$ ');
  rec.input('cd /lib/syxt\x7f\x7fstem\r');
  await output('cd /lib/syxt\b \b\b \bstem\r\n$ ');
  rec.input('\x1bOA');
  await output('journalctl -f -u leds');
  rec.input('\x03');
  await output('^C\r\nPassword: ');
  rec.input('hidden\t\r');
  await output('\r\nAccess denied\r\n$ ');
  rec.input('history\r');
  await output('history\r\n 88 cd /lib/systemd/system\r\n 89 journalctl -f -u leds\r\n');
  assert.deepEqual(entries.map(([text]) => text),
    ['cd /lib/systemd/system', 'journalctl -f -u leds', 'cd /lib/system', 'history']);
  assert.deepEqual(entries.slice(0, 2).map(([, row]) => row), [2, 4]);
  await output('$ \x1b[26G10:15\r$ ');
  rec.input('cd /lib/sys\t\r');
  await output('cd /lib/systemd/system\r\n$ \x1b[26G10:16\r$ ');
  rec.input('\x1b[A\r');
  await output('journalctl -f -u leds\r\n');
  assert.deepEqual(entries.slice(4).map(([text]) => text),
    ['cd /lib/systemd/system', 'journalctl -f -u leds']);
  rec.dispose();
  term.dispose();
});
