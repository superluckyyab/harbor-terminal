'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

function pinLogDirectory(folder) {
  const directory = fs.realpathSync(folder);
  const stat = fs.statSync(directory, { bigint: true });
  if (!stat.isDirectory()) throw new Error('Choose a directory for session logs');
  return { directory, dev: String(stat.dev), ino: String(stat.ino) };
}

function verifyLogDirectory(settings) {
  const pin = pinLogDirectory(settings.directory);
  if (pin.directory !== settings.directory || pin.dev !== settings.dev || pin.ino !== settings.ino) {
    throw new Error('Log directory changed. Choose the folder again.');
  }
}

function readAutoLog(file) {
  try {
    const { enabled, directory, dev, ino } = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (path.isAbsolute(directory) && typeof dev === 'string' && typeof ino === 'string') {
      return { enabled: enabled === true, directory, dev, ino };
    }
  } catch { /* Missing or invalid preferences default to off. */ }
  return { enabled: false };
}

function saveAutoLog(file, settings) {
  const temp = file + '.' + randomUUID();
  try {
    fs.writeFileSync(temp, JSON.stringify(settings), { flag: 'wx', mode: 0o600 });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

module.exports = { pinLogDirectory, verifyLogDirectory, readAutoLog, saveAutoLog };
