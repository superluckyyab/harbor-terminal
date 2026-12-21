'use strict';

const { randomUUID } = require('node:crypto');
const { stripVTControlCharacters } = require('node:util');

// A device may split the prompt or its color codes across several reads.
// A reply is valid only for the prompt the user actually saw.
function createSerialPrompt() {
  let tail = '';
  let token = null;
  function reset() {
    tail = '';
    token = null;
  }
  function feed(text) {
    const lastBreak = Math.max(text.lastIndexOf('\n'), text.lastIndexOf('\r'));
    if (lastBreak >= 0) reset();
    tail = (tail + text.slice(lastBreak + 1)).slice(-512);
    const line = stripVTControlCharacters(tail).trim();
    if (/(?:\b(?:password|passcode|passwd|passphrase)|密码|口令)\s*[:：]$/i.test(line)) {
      token ??= randomUUID();
    } else {
      token = null;
    }
    return token;
  }
  return { feed, reset, matches: (value) => token !== null && token === value };
}

async function sendSerialPassword({ prompt, token, read, owns, write }) {
  const current = () => owns() && prompt.matches(token);
  if (!current()) return false;
  const password = await read(current);
  if (!current() || !password || /[\x00-\x1f\x7f]/.test(password)) return false;
  prompt.reset();
  return write(password + '\r');
}

module.exports = { createSerialPrompt, sendSerialPassword };
