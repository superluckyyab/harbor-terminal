import test from 'node:test';
import assert from 'node:assert/strict';
import { createTypedCommandRecorder, stripEchoText } from '../../src/renderer/typed-outline.mjs';

function harness() {
  const timers = new Map();
  const commands = [];
  const discarded = [];
  let nextTimer = 1;
  let nextMarker = 1;
  const rec = createTypedCommandRecorder({
    captureMarker: () => ({ id: nextMarker++ }),
    onCommand: (text, marker) => commands.push([text, marker.id]),
    onDiscard: (marker) => discarded.push(marker.id),
    echoTimeout: 500,
    setTimeoutFn: (fn, ms) => { const id = nextTimer++; timers.set(id, { fn, ms }); return id; },
    clearTimeoutFn: (id) => { timers.delete(id); },
  });
  return {
    rec, commands, discarded, timers,
    fireAll() { for (const { fn } of [...timers.values()]) fn(); },
  };
}

test('stripEchoText removes ANSI and control bytes while joining wraps', () => {
  assert.equal(stripEchoText('\x1b[32mls\x1b[0m -l\r\n\x1b[K'), 'ls -l');
  assert.equal(stripEchoText('\x1b]0;title\x07echo hi'), 'echo hi');
});

test('typed command is published only after matching terminal echo', () => {
  const h = harness();
  h.rec.input('ls -l\r');
  assert.deepEqual(h.commands, []);
  h.rec.output('$ ls -l\r\nfile\r\n');
  assert.deepEqual(h.commands, [['ls -l', 1]]);
  assert.deepEqual(h.discarded, []);
});

test('no-echo input such as a password is discarded at the bounded deadline', () => {
  const h = harness();
  h.rec.input('secret123\r');
  h.rec.output('\r\nPassword:\r\n');
  assert.deepEqual(h.commands, []);
  h.fireAll();
  assert.deepEqual(h.discarded, [1]);
});

test('backspace and control line editing affect the captured command', () => {
  const h = harness();
  h.rec.input('lss\x7f -l\r');
  h.rec.output('ls -l');
  assert.deepEqual(h.commands, [['ls -l', 1]]);

  const h2 = harness();
  h2.rec.input('echo bad\x15echo ok\r');
  h2.rec.output('echo ok');
  assert.deepEqual(h2.commands, [['echo ok', 1]]);
});

test('pasted printable input can be captured but control bytes are not literal text', () => {
  const h = harness();
  h.rec.input('printf hi\tthere\r');
  h.rec.output('printf hithere');
  assert.deepEqual(h.commands, [['printf hithere', 1]]);
});

test('separate recorder instances keep commands isolated', () => {
  const a = harness();
  const b = harness();
  a.rec.input('echo one\r');
  b.rec.input('echo two\r');
  b.rec.output('echo two');
  assert.deepEqual(a.commands, []);
  assert.deepEqual(b.commands, [['echo two', 1]]);
});

test('single-line bracketed paste is captured; multiline paste is not flattened', () => {
  const h = harness();
  h.rec.input('\x1b[200~echo pasted\x1b[201~\r');
  h.rec.output('echo pasted');
  assert.deepEqual(h.commands, [['echo pasted', 1]]);

  const h2 = harness();
  h2.rec.input('\x1b[200~echo one\necho two\x1b[201~\r');
  h2.rec.output('echo oneecho two');
  h2.fireAll();
  assert.deepEqual(h2.commands, []);
  assert.deepEqual(h2.discarded, []);
});

test('xterm focus reports (ESC[I / ESC[O) are not keyboard edits', () => {
  const h = harness();
  h.rec.input('\x1b[I'); // focus gained before typing
  h.rec.input('echo __outline');
  h.rec.input('\x1b[O'); // focus lost mid-line
  h.rec.input('\x1b[I'); // focus regained mid-line
  h.rec.input('_one__\r');
  h.rec.output('\x1b[32mecho __outline_one__\x1b[0m\r\n\x1b[K');
  assert.deepEqual(h.commands, [['echo __outline_one__', 1]]);
  assert.deepEqual(h.discarded, []);
});

test('terminal reply sequences do not corrupt typing or echo', () => {
  const h = harness();
  // xterm replies to real queries (DA, DSR/CPR) and focus reports appear on
  // onData — they are never user edits and never part of the echo proof.
  h.rec.input('\x1b[I');           // focus gained
  h.rec.input('l');
  h.rec.input('\x1b[?1;2c');       // DA reply injected between keys
  h.rec.input('s');
  h.rec.input('\x1b[1;1R');        // CPR reply
  h.rec.input('\x1b[O\x1b[I');     // blur/focus mid-line
  h.rec.input(' -l\r');
  assert.deepEqual(h.commands, []);
  h.rec.output('$ \x1b[32mls -l\x1b[0m\r\n');
  assert.deepEqual(h.commands, [['ls -l', 1]]);
  assert.deepEqual(h.discarded, []);
});

test('colored echo split across chunks still proves the command', () => {
  const h = harness();
  h.rec.input('ls\r');
  h.rec.output('root@fixture:~# l\x1b[3');   // CSI split mid-parameters
  h.rec.output('2ms\x1b[0m\r\n');
  assert.deepEqual(h.commands, [['ls', 1]]);
  assert.deepEqual(h.discarded, []);
});

test('OSC split across chunks is stripped from echo', () => {
  const h = harness();
  h.rec.input('whoami\r');
  h.rec.output('$ \x1b]8;;http://e');        // OSC split mid-payload
  h.rec.output('xample.com\x07whoami\x1b]8;;\x07\r\n');
  assert.deepEqual(h.commands, [['whoami', 1]]);
});

test('echo still matches with split controls and a pending deadline', () => {
  const h = harness();
  h.rec.input('echo hi\r');
  h.rec.output('\x1b[1;2');                  // DSR-looking split tail
  h.rec.output('Recho hi\r\n');              // 'R' finishes the CSI, then text
  assert.deepEqual(h.commands, [['echo hi', 1]]);
});

test('alternate-screen entry cancels in-progress input and pending proofs', () => {
  const h = harness();
  h.rec.input('vim file\r');                 // submitted, awaiting echo proof
  h.rec.input('partial');                    // mid-line edit
  h.rec.altScreen();                         // full-screen app took over
  h.rec.output('vim file\r\n');              // echo arrives late — too late
  assert.deepEqual(h.commands, []);
  assert.deepEqual(h.discarded, [1]);
});

test('command publishes when its marker died between submit and echo', () => {
  const h = harness();
  h.rec.input('ls\r');
  // The captured marker is only a jump anchor — echo proof still publishes
  // even though scrollback trimming disposed it before the echo arrived.
  h.rec.output('$ ls\r\n');
  assert.deepEqual(h.commands, [['ls', 1]]);
  assert.deepEqual(h.discarded, []);
});

test('unsupported CSI/SS3 tails never enter the edited line', () => {
  const h = harness();
  h.rec.input('ec');
  h.rec.input('\x1b[8;24;80t'); // xterm window-op: consumed whole, line poisoned
  h.rec.input('ho hi\r'); // submit while uncertain drops the whole command
  h.rec.output('$ echo hi\r\n');
  assert.deepEqual(h.commands, []);
  // Next line recovers normally.
  h.rec.input('echo ok\r');
  h.rec.output('$ echo ok\r\n');
  assert.deepEqual(h.commands, [['echo ok', 1]]);
  const h2 = harness();
  h2.rec.input('ec');
  h2.rec.input('\x1bOP'); // SS3 F1 — consumed, line poisoned
  h2.rec.input('ho yo\r');
  h2.rec.output('$ echo yo\r\n');
  assert.deepEqual(h2.commands, []);
});

test('uncertain edit: suffix can never prove against unrelated echo', () => {
  // The dev.19 repro: 'his' + unknown CSI + 'tory' must not publish 'tory'.
  const h = harness();
  h.rec.input('his');
  h.rec.input('\x1b[8;24;80t');
  h.rec.input('tory\r');
  h.rec.output('$ history\r\n');
  assert.deepEqual(h.commands, [], 'suffix fragment must never record');
  assert.deepEqual(h.discarded, []);
});

test('uncertain edit recovers on Ctrl+C and on the next Enter', () => {
  const h = harness();
  h.rec.input('ab');
  h.rec.input('\x1b[?25l'); // unknown CSI — poisoned
  h.rec.input('cd\r'); // dropped while uncertain
  h.rec.output('$ cd\r\n');
  assert.deepEqual(h.commands, []);
  h.rec.input('ef\r'); // fresh line records normally
  h.rec.output('$ ef\r\n');
  assert.deepEqual(h.commands, [['ef', 1]]);

  const h2 = harness();
  h2.rec.input('ab');
  h2.rec.input('\x1b[?25l');
  h2.rec.input('\x03'); // Ctrl+C clears editing/uncertain/echo as fresh line
  h2.rec.input('gh\r');
  h2.rec.output('$ gh\r\n');
  assert.deepEqual(h2.commands, [['gh', 1]]);
});

test('full command with focus reply split across output chunks', () => {
  const h = harness();
  h.rec.input('history\r');
  h.rec.output('\x1b[I'); // focus-in reply arrives first — stripped as TERM_REPLY
  h.rec.output('$ hist');
  h.rec.output('ory\r\n');
  assert.deepEqual(h.commands, [['history', 1]]);
});

test('cursor-left editing and overflow suffix never record', () => {
  const h = harness();
  h.rec.input('eco\x1b[Dh\x1b[C hi\r'); // left-insert 'h', right — 'echo hi'
  h.rec.output('$ echo hi\r\n');
  assert.deepEqual(h.commands, [['echo hi', 1]]);

  // LINE_BOUND overflow poisons the line: a surviving suffix cannot record.
  const h2 = harness();
  h2.rec.input('x'.repeat(1100));
  h2.rec.input('tail\r');
  h2.rec.output('$ tail\r\n');
  assert.deepEqual(h2.commands, []);
});

test('approvedCommand queues echo proof independently of typing', () => {
  const h = harness();
  // No publish without a matching shell echo.
  h.rec.approvedCommand('ls -la');
  h.rec.output('unrelated output\r\n');
  h.fireAll();
  assert.deepEqual(h.commands, []);
  assert.deepEqual(h.discarded, [1]);

  const h2 = harness();
  h2.rec.input('partial ty'); // in-progress typing is cleared, never merged
  h2.rec.approvedCommand('git status');
  h2.rec.output('$ git status\r\n'); // echo proves the approved line
  assert.deepEqual(h2.commands, [['git status', 1]]);
  // A subsequent typed line still records normally.
  h2.rec.input('pwd\r');
  h2.rec.output('$ pwd\r\n');
  assert.deepEqual(h2.commands, [['git status', 1], ['pwd', 2]]);
});

test('split command echo survives a large first log read and pager switch', () => {
  const h = harness();
  h.rec.input('tail -f /var/log/syslog\r');
  h.rec.output('tail -f /var/');
  h.rec.output('log/syslog\r\n' + 'log line\r\n'.repeat(8000));
  h.rec.input('\x1b[200~less /var/log/messages\x1b[201~\r');
  h.rec.output('less /var/log/messages\r\n\x1b[?1049h' + 'message\r\n'.repeat(5000));
  h.rec.altScreen();
  assert.deepEqual(h.commands, [['tail -f /var/log/syslog', 1], ['less /var/log/messages', 2]]);
});

test('a running dsh result remains visible without a line in the alternate screen', () => {
  const entries = [];
  const rec = createTypedCommandRecorder({
    captureMarker: () => null,
    onCommand: (...entry) => entries.push(entry),
  });
  rec.altScreen();
  rec.resultCommand('journalctl -n 50');
  rec.approvedCommand('hidden');
  assert.deepEqual(entries, [['journalctl -n 50', null, 'dsh-result']]);
  rec.dispose();
});

test('dsh result commands preserve manual editing and direct sends still require echo', () => {
  const seen = [];
  const rec = createTypedCommandRecorder({
    captureMarker: () => ({}),
    onCommand: (text, marker, source) => seen.push([text, source]),
  });
  rec.input('journal');
  rec.output('journal');
  rec.resultCommand('tail -n 50 service.log');
  rec.input('ctl -f\r');
  rec.output('ctl -f\r\n');
  rec.approvedCommand('cat app.log');
  assert.equal(seen.length, 2);
  rec.output('cat app.log\r\n' + 'line\r\n'.repeat(8000));
  assert.deepEqual(seen, [
    ['tail -n 50 service.log', 'dsh-result'],
    ['journalctl -f', 'manual'],
    ['cat app.log', 'dsh'],
  ]);
  rec.dispose();
});

test('dispose clears pending timers and discards markers', () => {
  const h = harness();
  h.rec.input('vim f\r');
  h.rec.input('partial');
  h.rec.dispose();
  assert.equal(h.timers.size, 0);
  assert.deepEqual(h.discarded, [1]);
  h.rec.output('vim f\r\n'); // too late
  assert.deepEqual(h.commands, []);
});

test('no-echo input is still discarded when controls split output', () => {
  const h = harness();
  h.rec.input('secret\r');
  h.rec.output('\r\nPass\x1b[');
  h.rec.output('3mword:\x1b[0m\r\n');
  assert.deepEqual(h.commands, []);
  h.fireAll();
  assert.deepEqual(h.discarded, [1]);
});

test('DCS string terminated by C1 ST never swallows the echo', () => {
  const h = harness();
  h.rec.input('echo __dcs__\r');
  // A DCS payload ending with the single-byte C1 ST, then the real echo —
  // the string must end at 0x9c so `echo __dcs__` is visible again.
  h.rec.output('\x1bP1$r some payload bytes \x9c$ echo __dcs__\r\n');
  assert.deepEqual(h.commands, [['echo __dcs__', 1]]);
  assert.deepEqual(h.discarded, []);
});

test('overlong OSC ending BEL never swallows the echo', () => {
  const h = harness();
  h.rec.input('echo __osc__\r');
  // >4096 bytes of OSC payload then BEL — OSC stays the string state so
  // BEL still terminates; the echo after it must prove the command.
  h.rec.output(`\x1b]8;http://x/${'a'.repeat(5000)}\x07$ echo __osc__\r\n`);
  assert.deepEqual(h.commands, [['echo __osc__', 1]]);
  assert.deepEqual(h.discarded, []);
});

// Captured zsh narrow-prompt echo (macOS CI): the wrapped repaint arrives
// as ` SP CR ESC[K <glyph> CR <glyph>` inside the real echo.
const ZSH_WRAP_ECHO = 'e\becho __ou \r\x1b[Kt\rtline_one__\x1b[?2004l\r\r\n__outline_one__\r\n';

test('zsh narrow-prompt redraw echo proves the command at every split', () => {
  for (let i = 0; i <= ZSH_WRAP_ECHO.length; i += 1) {
    const h = harness();
    h.rec.input('echo __outline_one__\r');
    h.rec.output(ZSH_WRAP_ECHO.slice(0, i));
    h.rec.output(ZSH_WRAP_ECHO.slice(i));
    assert.deepEqual(h.commands, [['echo __outline_one__', 1]], `split at ${i}`);
    assert.deepEqual(h.discarded, []);
  }
});

test('zsh redraw prefix before Enter and remainder after still proves', () => {
  const cut = ZSH_WRAP_ECHO.indexOf('\x1b[K') + 2; // inside the repaint sequence
  const h = harness();
  h.rec.input('echo __outline_one__'); // editing, not yet submitted
  h.rec.output(ZSH_WRAP_ECHO.slice(0, cut)); // echo prefix while still editing
  h.rec.input('\r');
  assert.deepEqual(h.commands, [], 'no proof before the remainder arrives');
  h.rec.output(ZSH_WRAP_ECHO.slice(cut));
  assert.deepEqual(h.commands, [['echo __outline_one__', 1]]);
  assert.deepEqual(h.discarded, []);
});

test('redraw pattern with mismatched repeated glyph is not collapsed', () => {
  const h = harness();
  h.rec.input('echo __outline_one__\r');
  // Same shape but the second glyph differs — not the repaint, no collapse.
  h.rec.output(ZSH_WRAP_ECHO.replace('t\rtline', 't\rXline'));
  assert.deepEqual(h.commands, []);
  h.fireAll();
  assert.deepEqual(h.discarded, [1]);
});

test('redraw-shaped output never fabricates proof for no-echo input', () => {
  const h = harness();
  h.rec.input('hunter2\r');
  h.rec.output(ZSH_WRAP_ECHO);
  assert.deepEqual(h.commands, []);
  h.fireAll();
  assert.deepEqual(h.discarded, [1]);
});
