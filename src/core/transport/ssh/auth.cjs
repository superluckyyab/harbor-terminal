'use strict';

// SSH authentication state machine: default/explicit keys, agent, password,
// keyboard-interactive prompts, and bounded prompt text. The caller owns
// the outer SSH connection lifecycle and passes its abort/error hooks.

const { utils } = require('ssh2');
const fs = require('node:fs/promises');
const fsConstants = require('node:fs').constants;
const path = require('node:path');

const DEFAULT_KEYS = ['id_ed25519', 'id_ecdsa', 'id_rsa'];
const MAX_KEY = 128 * 1024;
const MAX_KI_ROUNDS = 8;
const MAX_KI_PROMPTS = 8;
const MAX_INSTRUCTION = 512;
const MAX_PROMPT = 160;

function endpoint({host, port, user}) {
  return `${user ? `${user}@` : ''}${host.includes(':') ? `[${host}]` : host}:${port}`;
}

// Strip ANSI/control characters from server-supplied prompt text.
function cleanText(value, max) {
  return String(value ?? '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/[\x00-\x1f\x7f-\x9f]|\u202a|\u202b|\u202c|\u202d|\u202e|\u2066|\u2067|\u2068|\u2069/g, '')
    .slice(0, max);
}

// Read and parse a private key file: bounded FileHandle stat+read (exact
// size, never a stale-stat overread), utils.parseKey, raw bytes wiped.
async function readPrivateKey(file, passphrase) {
  const fh = await fs.open(file, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK || 0));
  let raw;
  try {
    const stat = await fh.stat();
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_KEY) return null;
    raw = Buffer.alloc(stat.size + 1);
    let off = 0;
    for (;;) {
      const { bytesRead } = await fh.read(raw, off, raw.length - off, off);
      off += bytesRead;
      if (bytesRead === 0 || off === raw.length) break;
    }
    if (off !== stat.size) return null; // grew or shrank during read
    raw = raw.subarray(0, stat.size);
    const parsed = utils.parseKey(raw, passphrase);
    if (parsed instanceof Error || !parsed) {
      const msg = parsed instanceof Error ? parsed.message : 'unparseable key';
      const err = new Error(msg);
      if (/encrypted|integrity|bad passphrase/i.test(msg)) err.needsPassphrase = true;
      else err.badKey = true;
      throw err;
    }
    if (typeof parsed.isPrivateKey !== 'function' || !parsed.isPrivateKey()) {
      throw new Error('not a private key');
    }
    return parsed;
  } finally {
    raw?.fill(0);
    await fh.close();
  }
}

// Per-endpoint auth state machine fed through ssh2's authHandler.
function createAuthHandler(peer, remote, {
  home, localUser, agent, ask, oneKeyAnswers, oneKeyRejected, onPasswordChoice, onPasswordRejected,
  signal, closeOnError,
}) {
  const username = peer.user || localUser;
  const explicit = typeof peer.identityFile === 'string' && peer.identityFile !== '';
  let keyIndex = 0, agentTried = false, passwordAttempts = 0;
  let keyboardAttempts = 0, kiRounds = 0;
  let triedSavedPassword = false;
  let passwordFromOneKey = false;
  let passwordAttemptPending = false;
  const usedSavedPrompts = new Set();
  const keyFiles = explicit
    ? [peer.identityFile]
    : DEFAULT_KEYS.map((n) => path.join(home, '.ssh', n));

  async function loadKey(file) {
    let pass;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        return await readPrivateKey(file, pass);
      } catch (err) {
        if (err.needsPassphrase && attempt === 0 && !signal.aborted) {
          const answers = await ask({
            endpoint: endpoint(peer),
            instruction: 'This private key is encrypted.',
            prompts: [{ text: 'Passphrase', echo: false }],
          }, signal);
          if (!answers || signal.aborted) {
            answers?.fill('');
            throw new Error('SSH authentication canceled');
          }
          pass = answers[0];
          answers.fill('');
          continue;
        }
        if (explicit) throw new Error('Identity file could not be used');
        return null; // default keys: unreadable/unparseable just skips
      }
    }
    return null;
  }

  async function chooseAuth(methods, partial) {
    if (methods !== null && passwordAttemptPending) {
      if (!partial) {
        if (passwordFromOneKey) oneKeyRejected?.();
        onPasswordRejected?.();
      }
      passwordFromOneKey = false;
      passwordAttemptPending = false;
    }
    if (methods.includes('publickey')) {
      if (!explicit && !agentTried && agent) {
        agentTried = true;
        return { type: 'agent', username, agent };
      }
      while (keyIndex < keyFiles.length) {
        const file = keyFiles[keyIndex];
        keyIndex += 1;
        const key = await loadKey(file);
        if (key) return { type: 'publickey', username, key };
        if (signal.aborted) throw new Error('SSH authentication canceled');
      }
    }
    if (methods.includes('password') && passwordAttempts < 3) {
      passwordAttempts += 1;
      const existingChallenge = {
        endpoint: endpoint(peer),
        instruction: 'Enter your SSH password.',
        prompts: [{ text: 'Password', echo: false }],
        ...(peer === remote ? { passwordUsername: username } : {}),
      };
      let answers = null;
      if (peer === remote && !triedSavedPassword) {
        triedSavedPassword = true;
        answers = await oneKeyAnswers(username, null, signal);
        passwordFromOneKey = Boolean(answers);
      }
      if (!answers && !signal.aborted) {
        answers = await ask(existingChallenge, signal, (choice) => {
          passwordFromOneKey = choice?.kind === 'onekey';
          onPasswordChoice?.(choice ? { ...choice, username } : choice);
        });
      }
      if (!answers || signal.aborted) {
        answers?.fill('');
        throw new Error('SSH authentication canceled');
      }
      const password = Buffer.from(answers[0]);
      answers.fill('');
      passwordAttemptPending = true;
      return { type: 'password', username, password };
    }
    if (methods.includes('keyboard-interactive') && keyboardAttempts < 2) {
      keyboardAttempts += 1;
      return {
        type: 'keyboard-interactive',
        username,
        prompt: (name, instructions, _lang, prompts, done) => {
          kiRounds += 1;
          if (kiRounds > MAX_KI_ROUNDS || signal.aborted
              || (Array.isArray(prompts) && prompts.length > MAX_KI_PROMPTS)) {
            closeOnError(new Error('Too many keyboard-interactive prompts'));
            done([]);
            return;
          }
          const list = Array.isArray(prompts) ? prompts : [];
          if (list.length === 0) { done([]); return; }
          const challenge = {
            endpoint: endpoint(peer),
            instruction: cleanText(instructions || name, MAX_INSTRUCTION) || 'Authenticate.',
            prompts: list.map((p) => ({
              text: cleanText(p && p.prompt, MAX_PROMPT) || 'Input',
              echo: p && p.echo === true,
            })),
          };
          const questions = list.map((p) => p && p.prompt);
          Promise.resolve().then(async () => {
            let answers = null;
            if (peer === remote && questions.every((q) => !usedSavedPrompts.has(q))) {
              answers = await oneKeyAnswers(username, list, signal);
              if (answers) for (const q of questions) usedSavedPrompts.add(q);
            }
            return answers || (!signal.aborted ? ask(challenge, signal) : null);
          }).then((answers) => {
            try {
              if (!answers || signal.aborted) {
                done([]);
                closeOnError(new Error('SSH authentication canceled'));
                return;
              }
              done(answers);
            } finally { answers?.fill(''); }
          }, (err) => { done([]); closeOnError(err); });
        },
      };
    }
    return false;
  }

  return function authHandler(methods, _partial, next) {
    if (methods === null) return { type: 'none', username };
    chooseAuth(methods, _partial).then((method) => {
      try { if (!signal.aborted) next(method); }
      finally { if (method?.type === 'password') method.password.fill(0); }
    }, closeOnError);
    return undefined;
  };
}

module.exports = { cleanText, createAuthHandler, endpoint };
