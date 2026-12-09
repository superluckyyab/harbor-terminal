# Use Harbor Terminal with DeepSeek Harness

Harbor can hand a task to a local agent without letting the agent run shell
commands on its own. The agent proposes commands for one of your existing
Harbor terminals. You review the exact command and destination in Harbor
before it is written to that terminal.

## Set up the skill once

1. Open **Agent** in the lower group of Harbor's left sidebar and switch
   **Local CLI** on. The switch is a real user gesture; the bridge never
   starts on its own.
2. Choose **Download Skill…** and pick the folder that holds your dsh
   skills — `~/.dsh/skills` or `$DSH_HOME/skills`. Harbor creates a new
   `harbor-terminal` folder inside it containing `SKILL.md` and the
   standalone CLI `harbor-agent.cjs`. It refuses to overwrite an existing
   folder, writes owner-only files, and never copies a connection token or
   any other credential.
3. Tell the running dsh to use the `harbor-terminal` skill.

Harness and Harbor must run on the same machine, under the same user
account, and on the same OS with the platform's native Node.js available
to Harness — not split across a Windows host and a WSL pipe.

## Propose and review

Each task dsh performs runs the CLI with the absolute path of the
downloaded script:

```sh
node "<skill dir>/harbor-agent.cjs" list
node "<skill dir>/harbor-agent.cjs" propose SESSION_ID --command "pwd"
node "<skill dir>/harbor-agent.cjs" status PROPOSAL_ID
```

The CLI finds the one running Harbor bridge automatically. If none — or
more than one — is running it fails closed and asks for an explicit
`--connection FILE` pointing at the bridge's private `connection.json`
descriptor. Pass it only for an existing private descriptor you already
trust; do not share its contents.

The CLI returns JSON. `list` shows live session IDs, names, endpoints, and
whether each session accepts proposals. Use the exact ID; reconnecting or
reopening creates a new one. `propose` only queues a printable one-line
command (up to 4 KiB in UTF-8); it never executes it. Use `--stdin` instead
of `--command` for shell metacharacters or quoting: a single trailing LF
or CRLF from the pipe is removed, and all other line breaks are rejected.
`status` reports proposal or delivery state, not remote execution success.

When a proposal arrives, Harbor shows it in **Agent** with its pinned
terminal and the exact command. Choose **Show terminal** to focus that
terminal and check it is at an empty shell prompt — not a password
prompt or another program reading input. Approving a different terminal's
proposal is impossible until its pinned terminal has been shown. Then
choose **Approve & send** or **Reject**. Commands that reach the terminal
appear there as the shell echoes them; the Agent history also records the
line independently of shell echo.

The panel is in Harbor, not a native DeepSeek Harness panel or a second
SSH connection. Harbor does not use a DeepSeek API key or send anything
to a model. Share terminal output with Harness yourself if it needs it;
the CLI cannot read terminal output or keyboard input. Only a local
shell, tmux, or an authenticated built-in SSH shell using UTF-8 can
receive an approved command. A busy, disconnected, or read-only target
cannot be used to redirect a proposal to another session.

## Privacy and history

The bridge starts disabled and uses local IPC, not an HTTP server. Its
connection token lives only inside the private descriptor; the discovery
registry under `~/.harbor-terminal/agent-v1` lists descriptors but never
tokens. Disabling the switch, locking Harbor, or closing its window
revokes the connection and all pending proposals. Enable it again to get
a new connection file. Do not share the connection file's contents; they
grant local proposal access.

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
