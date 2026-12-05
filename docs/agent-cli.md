# Use Harbor Terminal with DeepSeek Harness

Harbor can hand a task to a local agent without letting the agent run shell
commands on its own. The agent proposes commands for one of your existing
Harbor terminals. You review the exact command and destination in Harbor
before it is written to that terminal.

## From the right sidebar

1. Open **Agent** on Harbor's right dock and select **Enable local CLI**.
2. Select a terminal by name, protocol, and endpoint. Use **Show terminal**
   to check that it is at an empty shell prompt, not a password prompt or
   another program reading input.
3. Enter the task (for example, `Show me the current working directory`) and
   select **Copy to Harness**. Paste into a DeepSeek Harness conversation
   that can run local CLI tools. Harness and Harbor must run on the same
   machine, under the same user account, and on the same OS with the
   platform's native Node.js available to Harness — not split across a
   Windows host and a WSL pipe.
4. When Harness proposes a command, Harbor shows it in **Agent**. Check the
   target and exact line, then choose **Approve & send** or **Reject**.
   Commands that reach the terminal appear there as the shell echoes them.
   The Agent history also records the line independently of shell echo.

The sidebar is in Harbor, not a native DeepSeek Harness panel or a second
SSH connection. Harbor does not use a DeepSeek API key or send anything
to a model. Share terminal output with Harness yourself if it needs it;
the CLI cannot read terminal output or keyboard input.

## CLI

The Agent panel shows the CLI script and the connection file. In a source
checkout the script is `harbor-agent.cjs`; a packaged build puts it in its
resources directory. Substitute the two paths from Harbor in the examples:

```sh
node "/path/to/harbor-agent.cjs" --connection "/path/to/connection.json" list
node "/path/to/harbor-agent.cjs" --connection "/path/to/connection.json" propose SESSION_ID --command "pwd"
node "/path/to/harbor-agent.cjs" --connection "/path/to/connection.json" status PROPOSAL_ID
```

The CLI returns JSON. `list` shows live session IDs, names, endpoints, and
whether each session accepts proposals. Use the exact ID; reconnecting or
reopening creates a new one. `propose` only queues a printable one-line
command (up to 4 KiB in UTF-8); it never executes it. Use `--stdin` instead
of `--command` for shell metacharacters or quoting: a single trailing LF
or CRLF from the pipe is removed, and all other line breaks are rejected.
`status` reports proposal or delivery state, not remote execution success.
Only a local shell, tmux, or an authenticated built-in SSH shell using UTF-8
can receive an approved command. A busy, disconnected, or read-only target
cannot be used to redirect a proposal to another session.

## Privacy and history

The bridge starts disabled and uses local IPC, not an HTTP server. Disabling
it, locking Harbor, or closing its window revokes the connection and all
pending proposals. Enable it again to get a new connection file. Do not
share the connection file's contents; they grant local proposal access.

Before sending, Harbor appends the exact reviewed command, session ID,
endpoint and timestamp to `agent-audit.v1.jsonl` in its app data directory.
It then records whether delivery to the terminal was accepted. The recent
history can be inspected from the Agent dock after restart. The audit is
not a terminal recording: it does not capture login/password input,
output, manual keystrokes, or commands expanded by the shell. Any secret
in an approved command is logged verbatim as plain text — do not put
secrets in a proposal. If the audit is
full, archive the file while Harbor is closed; Harbor does not overwrite
old audit entries to make room for new commands.
