export function makeAgentHandoff({ cliPath, connectionFile, sessionId, goal }) {
  return [
    'Use the Harbor Terminal CLI on this machine for the task. Do not run the task in your own shell or open another connection.',
    'Run the CLI with Node.js and pass the connection file with --connection. Use list to verify the exact session ID below; stop if it is missing or unavailable.',
    'Use propose <session-id> --stdin to submit one visible shell command at a time. Tell me what it will do and wait for my approval in Harbor. Use status <proposal-id> to check delivery; sent means delivered to the terminal, not that the command succeeded.',
    'If you need terminal output, ask me to share the relevant lines. Do not read the connection file directly, submit credentials, switch targets, or try another execution path.',
    '',
    JSON.stringify({ cliPath, connectionFile, sessionId, goal }, null, 2),
  ].join('\n');
}
