'use strict';

const { randomBytes } = require('node:crypto');

const READERS = Object.freeze({
  journal: 'journalctl --no-pager --all -o json -n 2000 -f',
  syslog: 'tail -n 2000 -F /var/log/syslog',
  messages: 'tail -n 2000 -F /var/log/messages',
  logread: 'logread -f',
});

function validSudoSource(source) {
  return typeof source === 'string' && Object.hasOwn(READERS, source);
}

function createSudoLogRequest(source, { ask, owns }) {
  if (!validSudoSource(source) || typeof ask !== 'function' || typeof owns !== 'function') {
    throw new Error('Invalid sudo log request');
  }
  const token = `HARBOR-SUDO-${randomBytes(16).toString('hex')}`;
  // Only the reader is privileged. -k with a command avoids warming the sudo cache.
  const prefix = `exec sudo -k -S -p ${token} -- `;
  const run = source === 'logread'
    ? `if logread --help 2>&1 | grep -q -- "-l"; then ${prefix}logread -f -l 2000; elif logread --help 2>&1 | grep -q -- "-F"; then ${prefix}logread -F; else ${prefix}logread -f; fi`
    : prefix + READERS[source];
  const tag = source === 'journal' ? 'journal' : 'syslog';
  const command = `/bin/sh -c 'PATH=/usr/sbin:/usr/bin:/sbin:/bin; export PATH; printf "%s\\n" "HARBOR-LOG-SOURCE ${tag}"; ${run}'`;

  function listen(channel, signal, hasEntries, fail) {
    let asked = false;
    let diagnostic = '';
    const denied = 'sudo authentication failed or this account is not allowed to run the log reader.';
    const canceled = 'sudo authentication canceled. Reconnect to try again.';
    async function respond() {
      if (signal.aborted || hasEntries()) return;
      if (!owns()) { fail(canceled); return; }
      const timer = setTimeout(() => fail('sudo authentication timed out.'), 90000);
      timer.unref?.();
      let answers;
      try {
        answers = await ask(signal);
        if (signal.aborted) return;
        if (!owns() || hasEntries() || !Array.isArray(answers) || answers.length !== 1
            || typeof answers[0] !== 'string' || !answers[0] || /[\x00\r\n]/.test(answers[0])
            || Buffer.byteLength(answers[0]) > 4096) {
          fail(canceled);
          return;
        }
        const bytes = Buffer.alloc(Buffer.byteLength(answers[0]) + 1);
        bytes.write(answers[0]);
        bytes[bytes.length - 1] = 10;
        const wipe = () => bytes.fill(0);
        signal.addEventListener('abort', wipe, { once: true });
        try {
          channel.write(bytes, (err) => {
            signal.removeEventListener('abort', wipe);
            wipe();
            if (err && !signal.aborted) fail('Could not send the sudo reply.');
          });
        } catch {
          wipe();
          fail('Could not send the sudo reply.');
        }
      } catch {
        if (!signal.aborted) fail(canceled);
      } finally {
        clearTimeout(timer);
        if (Array.isArray(answers)) answers.fill('');
      }
    }
    // Without a PTY there is no echo, and log records (stdout) cannot trigger authentication.
    channel.stderr?.on('data', (chunk) => {
      if (signal.aborted || hasEntries()) return;
      diagnostic += Buffer.from(chunk).subarray(0, 8192).toString('utf8');
      // A shell trace or a policy diagnostic can quote the command, including -p.
      const prompts = diagnostic.split(/\r?\n/).filter((line) => line === token);
      if (prompts.length) {
        if (asked || prompts.length !== 1) { fail(denied); return; }
        asked = true;
        diagnostic = '';
        void respond();
      } else if (/must have a tty|requiretty|requires? a (?:tty|terminal)|terminal is required/i.test(diagnostic)) {
        fail('sudo requires an interactive terminal. This log channel has no TTY.');
      } else if (/not in the sudoers|not allowed|incorrect password|authentication failure|sorry, try again/i.test(diagnostic)) {
        fail(denied);
      } else if (/not found|no such file/i.test(diagnostic)) {
        fail('sudo, the selected log reader or its log file is not available.');
      } else if (diagnostic.length >= 8192) {
        fail('Unexpected output from sudo. Check the selected log source.');
      }
    });
  }
  return { command, listen };
}

module.exports = { validSudoSource, createSudoLogRequest };
