'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');

async function withMcpClient(script, args, options, use) {
  const child = spawn(process.execPath, [script, ...args, 'mcp'], {
    ...options, stdio: ['pipe', 'pipe', 'inherit'],
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const reader = lines[Symbol.asyncIterator]();
  const gone = new Promise((resolve) => {
    child.once('error', resolve);
    child.once('exit', (code) => resolve(new Error(`MCP subprocess exited (${code})`)));
    child.stdin.on('error', resolve);
  });
  let id = 0;
  const send = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  const call = async (method, params) => {
    const current = ++id;
    send({ method, params, id: current });
    let timer;
    try {
      const line = await Promise.race([
        reader.next(),
        gone.then((err) => { throw err; }),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`MCP timed out: ${method}`)), 8000); }),
      ]);
      assert.equal(line.done, false, `reply to ${method}`);
      const reply = JSON.parse(line.value);
      assert.equal(reply.jsonrpc, '2.0');
      assert.equal(reply.id, current);
      return reply;
    } finally { clearTimeout(timer); }
  };
  try {
    // The newer dsh client probes server/discover and falls back to initialize.
    assert.equal((await call('server/discover', {})).error.code, -32601);
    const init = await call('initialize', {
      protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'harbor-smoke', version: '0' },
    });
    assert.equal(init.result.protocolVersion, '2025-11-25');
    send({ method: 'notifications/initialized' });
    await use(call);
  } finally {
    lines.close();
    child.stdin.end();
    child.kill();
  }
}

module.exports = { withMcpClient };
