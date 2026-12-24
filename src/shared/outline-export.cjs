'use strict';

const MAX_OUTLINE_COMMANDS = 200;
const MAX_OUTLINE_COMMAND_LENGTH = 4096;
const INVALID_OUTLINE_LINE = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/;

function validateOutlineCommands(commands) {
  if (!Array.isArray(commands) || commands.length > MAX_OUTLINE_COMMANDS) {
    throw new Error('Invalid Outline commands');
  }
  for (const command of commands) {
    if (typeof command !== 'string' || !command.isWellFormed()
      || command.length === 0 || command.length > MAX_OUTLINE_COMMAND_LENGTH
      || !command.trim() || INVALID_OUTLINE_LINE.test(command)) {
      throw new Error('Invalid Outline command');
    }
  }
  return commands.slice();
}

function formatOutlineExport(commands) {
  const validated = validateOutlineCommands(commands);
  return validated.length ? `${validated.join('\n')}\n` : '';
}

module.exports = {
  MAX_OUTLINE_COMMANDS,
  MAX_OUTLINE_COMMAND_LENGTH,
  validateOutlineCommands,
  formatOutlineExport,
};
