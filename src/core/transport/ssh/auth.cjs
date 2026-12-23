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

function usernameRestart(choice) {
  const error = new Error('SSH authentication needs a fresh username');
  error.sshUsernameRestart = choice;
  return error;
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
  signal, closeOnError, onUsernameRestart, onIdentityChoice, manualChoice,
}) {
  const username = peer.user || localUser;
  const explicit = typeof peer.identityFile === 'string' && peer.identityFile !== '';
  let keyIndex = 0, agentTried = false, passwordAttempts = 0;
  let keyboardAttempts = 0, kiRounds = 0;
  let triedSavedPassword = false;
  let passwordFromOneKey = false;
  let passwordAttemptPending = false;
  let manualIdentityAsked = false;
  let partialSuccessSeen = false;
  const usedSavedPrompts = new Set();
  const keyFiles = explicit
    ? [peer.identityFile]
    : DEFAULT_KEYS.map((n) => path.join(home, '.ssh', n));

  async function loadKey(file, fatal = explicit) {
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
            authMethods: ['passphrase'],
            replyMethods: ['passphrase'],
          }, signal);
          if (!answers || signal.aborted) {
            answers?.fill('');
            throw new Error('SSH authentication canceled');
          }
          pass = answers[0];
          answers.fill('');
          continue;
        }
        if (fatal) throw new Error('Identity file could not be used');
        return null; // default keys: unreadable/unparseable just skips
      }
    }
    return null;
  }

  async function useIdentity(choice, usernameLocked = false) {
    if (choice.username !== username) {
      if (usernameLocked) {
        choice.answers?.fill?.('');
        throw new Error('SSH username cannot change after partial authentication');
      }
      throw usernameRestart(choice);
    }
    const key = await loadKey(choice.identityFile, true);
    if (!key || signal.aborted) throw new Error('SSH authentication canceled');
    onIdentityChoice?.(choice);
    return { type: 'publickey', username, key };
  }

  function recordPasswordChoice(choice) {
    passwordFromOneKey = choice?.kind === 'onekey';
    const choiceUsername = typeof choice?.username === 'string' ? choice.username : username;
    onPasswordChoice?.(choice ? { ...choice, username: choiceUsername } : choice);
  }

  function passwordMethod(answers) {
    if (!Array.isArray(answers) || answers.length !== 1 || signal.aborted) {
      answers?.fill?.('');
      throw new Error('SSH authentication canceled');
    }
    onIdentityChoice?.(null);
    passwordAttemptPending = true;
    const password = Buffer.from(answers[0]);
    answers.fill('');
    return { type: 'password', username, password };
  }

  async function chooseAuth(methods, partial, usernameLocked) {
    if (methods !== null && passwordAttemptPending) {
      if (!partial) {
        if (passwordFromOneKey) oneKeyRejected?.();
        onPasswordRejected?.();
      }
      passwordFromOneKey = false;
      passwordAttemptPending = false;
    }
    if (manualChoice) {
      const matches = manualChoice.kind === 'identity'
        ? methods.includes('publickey')
        : manualChoice.kind === 'password' && methods.includes('password');
      if (!matches) {
        manualChoice.answers?.fill?.('');
        manualChoice = null;
      }
    }
    if (manualChoice?.kind === 'identity' && methods.includes('publickey')) {
      const choice = manualChoice;
      manualChoice = null;
      return useIdentity(choice, usernameLocked);
    }
    if (manualChoice?.kind === 'password' && methods.includes('password')) {
      const choice = manualChoice;
      manualChoice = null;
      const answers = choice.answers;
      if (!Array.isArray(answers) || answers.length !== 1 || signal.aborted) {
        answers?.fill?.('');
        throw new Error('SSH authentication canceled');
      }
      passwordAttempts += 1;
      recordPasswordChoice({
        kind: 'manual', username, password: answers[0], remember: choice.remember === true,
      });
      passwordFromOneKey = false;
      return passwordMethod(answers);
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
      if (peer === remote && !manualIdentityAsked
          && !methods.includes('password') && !methods.includes('keyboard-interactive')) {
        manualIdentityAsked = true;
        const choice = await ask({
          endpoint: endpoint(peer),
          username,
          instruction: '',
          prompts: [],
          authMethods: methods,
          identityChoice: true,
          usernameChangeAllowed: !usernameLocked,
        }, signal);
        if (!choice || signal.aborted) throw new Error('SSH authentication canceled');
        if (typeof choice.identityFile === 'string' && typeof choice.username === 'string') {
          return useIdentity({ kind: 'identity', ...choice }, usernameLocked);
        }
        throw new Error('SSH authentication canceled');
      }
    }
    if (methods.includes('password') && passwordAttempts < 3) {
      const existingChallenge = {
        endpoint: endpoint(peer),
        username,
        instruction: '',
        prompts: [{ text: 'Password', echo: false }],
        authMethods: methods,
        replyMethods: ['password'],
        identityChoice: peer === remote && methods.includes('publickey'),
        usernameChangeAllowed: !usernameLocked && peer === remote,
        ...(peer === remote ? { passwordUsername: username } : {}),
      };
      let answers = null;
      if (peer === remote && !triedSavedPassword) {
        triedSavedPassword = true;
        answers = await oneKeyAnswers(username, null, signal);
        passwordFromOneKey = Boolean(answers);
      }
      if (!answers && !signal.aborted) {
        const reply = await ask(existingChallenge, signal);
        if (reply && typeof reply === 'object' && !Array.isArray(reply)) {
          if (typeof reply.identityFile === 'string' && typeof reply.username === 'string') {
            return useIdentity({ kind: 'identity', ...reply }, usernameLocked);
          }
          if (reply.kind === 'onekey' && Array.isArray(reply.answers)) {
            recordPasswordChoice(reply);
            answers = reply.answers;
          } else if (typeof reply.username === 'string' && Array.isArray(reply.answers)) {
            if (reply.username !== username) {
              if (usernameLocked) {
                reply.answers.fill('');
                throw new Error('SSH username cannot change after partial authentication');
              }
              throw usernameRestart({
                kind: 'password', username: reply.username,
                answers: reply.answers, remember: reply.remember === true,
              });
            }
            recordPasswordChoice({
              kind: 'manual', username, password: reply.answers[0],
              remember: reply.remember === true,
            });
            answers = reply.answers;
          }
        } else {
          answers = reply;
        }
      }
      if (!answers || signal.aborted) {
        answers?.fill('');
        throw new Error('SSH authentication canceled');
      }
      passwordAttempts += 1;
      return passwordMethod(answers);
    }
    if (methods.includes('keyboard-interactive') && keyboardAttempts < 2) {
      keyboardAttempts += 1;
      onIdentityChoice?.(null);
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
            instruction: cleanText(instructions || name, MAX_INSTRUCTION),
            authMethods: ['keyboard-interactive'],
            replyMethods: ['keyboard-interactive'],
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

  return function authHandler(methods, partial, next) {
    if (methods === null) return { type: 'none', username };
    if (partial) partialSuccessSeen = true;
    chooseAuth(methods, partial, partialSuccessSeen).then((method) => {
      try { if (!signal.aborted) next(method); }
      finally { if (method?.type === 'password') method.password.fill(0); }
    }, (error) => {
      if (error?.sshUsernameRestart && !signal.aborted) {
        if (onUsernameRestart) onUsernameRestart(error.sshUsernameRestart);
        else {
          error.sshUsernameRestart.answers?.fill?.('');
          closeOnError(new Error('SSH username change could not be completed'));
        }
      } else {
        closeOnError(error);
      }
    });
    return undefined;
  };
}

module.exports = { cleanText, createAuthHandler, endpoint };
