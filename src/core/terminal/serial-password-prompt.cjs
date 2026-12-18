'use strict';

const MAX_LINE = 512;
const PASSWORD_PROMPT = /^\s*(?:password\s*[:：]|密码\s*[:：])\s*$/iu;

function createSerialPasswordPromptMatcher() {
  let line = '';
  let overflow = false;
  let reported = false;
  let completedCandidate = false;
  let escapeState = 0;
  let escapeLength = 0;
  let meaningful = false;

  function reset() {
    line = '';
    overflow = false;
    reported = false;
    completedCandidate = false;
    escapeState = 0;
    escapeLength = 0;
    meaningful = false;
  }

  function endLine() {
    if (isCurrentCandidate()) completedCandidate = true;
    line = '';
    overflow = false;
    reported = false;
  }

  function feed(text) {
    if (typeof text !== 'string') return false;
    for (const char of text) {
      if (escapeState === 1) {
        escapeState = char === '[' ? 2 : 0;
        escapeLength = 0;
        continue;
      }
      if (escapeState === 2) {
        escapeLength += 1;
        if (escapeLength > 64 || (char >= '@' && char <= '~')) {
          escapeState = 0;
          escapeLength = 0;
        }
        continue;
      }
      if (char === '\x1b') {
        escapeState = 1;
        continue;
      }
      if (char === '\r' || char === '\n') {
        endLine();
        continue;
      }
      if (!/\s/u.test(char)) {
        meaningful = true;
        completedCandidate = false;
      }
      if (overflow) continue;
      line += char;
      if (line.length > MAX_LINE) {
        overflow = true;
        line = '';
      }
    }
    return isCandidate();
  }

  function isCandidate() {
    return completedCandidate || isCurrentCandidate();
  }

  function isCurrentCandidate() {
    const plain = line.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
    return !overflow && !reported && PASSWORD_PROMPT.test(plain);
  }

  function markReported() {
    if (!isCandidate()) return false;
    completedCandidate = false;
    reported = true;
    return true;
  }

  function consumeMeaningful() {
    const current = meaningful;
    meaningful = false;
    return current;
  }

  return { feed, isCandidate, markReported, consumeMeaningful, reset };
}

module.exports = { createSerialPasswordPromptMatcher };
