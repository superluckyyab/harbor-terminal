# Use Harbor Terminal with an MCP client or CLI

DeepSeek Harness (dsh) or another MCP client can monitor an authorized
Harbor SSH terminal and run separate SSH commands that return their own
output — without prompting for each command and without reading the
interactive terminal. Other open terminals can receive per-command
proposals that still require review in Harbor.

## Connect dsh over MCP

Harbor's standalone script doubles as a tools-only MCP stdio server —
same machine, same user account; the remote work runs on the SSH host.
There is no network MCP endpoint and no keys to configure. Register the
`mcp` subcommand with your client, e.g. via a Cordis `- insert:` patch in
`harbor-mcp.yml`:

```yaml
- insert:
    - id: mcp-harbor
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: harbor
        transport: stdio
        command: "/absolute/path/to/node"
        args: ["/absolute/path/to/harbor-agent.cjs", mcp]
```

Then either apply it ad hoc:

```sh
dsh --profile web --patch /absolute/path/to/harbor-mcp.yml
```

or add the same entry to the profile's `cordis.patch.yml`. Quote the Node
executable and script paths when they contain spaces. In a packaged
install the script ships inside the app as
`Contents/Resources/harbor-agent.cjs` (macOS) or
`resources\harbor-agent.cjs` (Windows); otherwise use the
`harbor-agent.cjs` that **Download Skill…** exports. The bridge and the
script must both be current — an older bridge or an older script does
not support `run`. Another MCP client accepts the same stdio command,
e.g.
`devin mcp add harbor -- /absolute/path/to/node /absolute/path/to/harbor-agent.cjs mcp`.

The tools are `mcp__harbor__list_sessions`, `mcp__harbor__inspect_session`,
`mcp__harbor__run_ssh_command`, `mcp__harbor__propose_command`, and
`mcp__harbor__proposal_status`. A typical flow:

```text
mcp__harbor__list_sessions {}
mcp__harbor__run_ssh_command { "sessionId": "<active authorized ID>", "command": "pwd" }
```

`run_ssh_command` executes the line on a separate exec channel of the
authorized connection and returns `{ ok, sessionId, status, stdout,
stderr, exitCode, signal, truncated }` — `status` is `completed`,
`timed-out`, or `incomplete`, `truncated` marks output cut past
16 KiB per stream, and `ok` reports transport/result availability, not
shell success: a nonzero `exitCode` is a normal result, not a tool
error. A timeout may return partial output with status `timed-out`. An
incomplete result means the SSH server closed the channel without an
exit code or signal. Harbor does not retry or guarantee the remote
process stopped; another run on that session may be refused while the
old channel closes. Each call is a fresh non-interactive remote shell:
no PTY, no stdin, no shared working directory — a `cd` in the GUI or a
previous run is not carried over, so use `cd /path && command` when
needed. `timeoutMs` (100–30000, default 30000) is an MCP-only argument;
an unavailable session and missing or denied bridges are explicit
errors. The same `run` is available without MCP as a fallback — the CLI
uses the same 30 s default, reports `exitCode` inside the JSON result,
and exits nonzero on CLI or bridge errors:

```sh
node "<skill dir>/harbor-agent.cjs" run SESSION_ID --command "pwd"
```

Only sessions authorized at Connect report `canRun: true` in
`list_sessions`/`list` (same grant as `canExec`).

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

Run the CLI with the absolute path of the downloaded script. It finds the
one running Harbor bridge automatically. If none — or
more than one — is running it fails closed and asks for an explicit
`--connection FILE` pointing at the bridge's private `connection.json`
descriptor. Pass it only for an existing private descriptor you already
trust; do not share its contents.

## Authorize and inspect an SSH connection

With **Local CLI** on, open **New Session** with the built-in SSH client.
Before choosing **Connect**, check **Allow Local CLI to control this
terminal and receive command output**. This applies only to the new
connection and authorizes status inspection, direct terminal input, and
separate SSH commands that return their output (`canRun` in `list`).

```sh
node "<skill dir>/harbor-agent.cjs" list
node "<skill dir>/harbor-agent.cjs" inspect SESSION_ID
```

Use the exact ID from `list` with `canInspect: true`. `inspect` returns
`connection` (`connecting` or `connected`) and `upload`. The latter is
`null` when no SFTP drop upload or its ZMODEM fallback is active, or contains `phase`
(`waiting` or `running`), `bytes`, and `totalBytes` (`null` if unknown).
No filenames, paths, terminal output, or transfer history are returned.
An `upload` value of `null` does not tell you how a transfer ended.
Inspection itself never writes to the terminal or starts a transfer.

Closing or reconnecting the session, locking Harbor, or turning Local CLI
off revokes the grant. It does not carry over to duplicates or restored
sessions. Reconnect and explicitly authorize the new connection to restore
access.

## Execute commands without per-command review

A ready, authorized built-in SSH terminal reports `canExec: true` in `list`:

```sh
node "<skill dir>/harbor-agent.cjs" exec SESSION_ID --command "pwd"
node "<skill dir>/harbor-agent.cjs" exec SESSION_ID --command "id && printf '%s\n' \"$HOME\""
```

`exec` immediately writes the exact command and Enter to the pinned SSH
terminal. It creates no proposal and opens no confirmation dialog. Further
`exec` calls on that same live connection need no additional approval.
Harbor has no shell-command allowlist: pipelines, redirection, substitutions,
compound commands, and other syntax interpreted by the remote shell are
passed through unchanged.

A command is one printable line of at most 4 KiB in UTF-8. Use `--stdin`
instead of `--command` when piping the literal line is more convenient; one
trailing LF or CRLF is removed, and all other line breaks are rejected.
Do not interpolate a command into a local shell expression to invoke the
CLI. Direct execution requires an authenticated, ready UTF-8 SSH shell and
is refused while a binary transfer owns its wire.

The immediate JSON result contains `status`. `sent` confirms only that
Harbor accepted the terminal write, not that the remote command succeeded.
`not-sent` means the transport rejected it, and `delivery-unknown` means the
outcome is uncertain. Do not automatically repeat an uncertain command.
`status PROPOSAL_ID` applies to reviewed proposals, not `exec` calls.
For actual command output use `run` (or MCP `run_ssh_command`) instead:
it answers with the command's own stdout, stderr and exit status, not a
delivery receipt.

## Propose and review on other terminals

```sh
node "<skill dir>/harbor-agent.cjs" propose SESSION_ID --command "pwd"
node "<skill dir>/harbor-agent.cjs" status PROPOSAL_ID
```

`list` also includes `canPropose` for each live session. Use the exact ID;
reconnecting or reopening creates a new one. `propose` only queues a
printable one-line command (up to 4 KiB in UTF-8); it never executes it.
Use `--stdin` with the same trailing-line-ending behavior as `exec`.
`status` reports proposal or delivery state, not remote execution success.

When a proposal arrives, Harbor shows it in **Agent** with its pinned
terminal and the exact command. Choose **Show terminal** to focus that
terminal and check it is at an empty shell prompt — not a password
prompt or another program reading input. Approving a different terminal's
proposal is impossible until its pinned terminal has been shown. Then
choose **Approve & send** or **Reject**. Commands that reach the terminal
appear there as the shell echoes them.

The panel is in Harbor, not a native DeepSeek Harness panel or a second
SSH connection. Harbor does not use a DeepSeek API key or send anything
to a model. Only a local shell, tmux, or an authenticated built-in SSH
shell using UTF-8 can receive an approved proposal. A busy, disconnected,
or read-only target cannot be used to redirect a proposal to another session.

## Terminal output, privacy, and history

Only `run` returns the requested command's own output. Interactive
terminal, keyboard input and scrollback are never read. Returned output
can be retained by the MCP client — do not run commands whose output
contains secrets, and never put secrets in a command itself. `exec`,
`inspect`, and reviewed proposals still cannot read terminal output.

The bridge starts disabled and uses local IPC, not an HTTP server. Its
connection token lives only inside the private descriptor; the discovery
registry under `~/.harbor-terminal/agent-v1` lists descriptors but never
tokens. Disabling the switch, locking Harbor, or closing its window
revokes the connection and all pending proposals. Enable it again to get
a new connection file. Do not share the connection file's contents; they
grant local proposal access plus inspection and direct terminal control
for connections authorized at Connect.

Harbor does not keep an Agent send log or run history: nothing about a
command is persisted beyond a pending proposal card and its bounded
in-memory status, and `run` results are never stored. If a run reports
`timed-out`/`incomplete`, is canceled, or the connection is revoked
mid-flight, Harbor does not retry automatically and the remote outcome
may be unknown.
The terminal's own **Outline** panel is the only command history — it records
what the shell echoes or marks semantically, on a best-effort basis, and
may miss commands when the shell does not echo them (e.g. no-echo
prompts). A sent command appears there only after the shell echoes it or
emits its execution marker; Harbor never reads terminal output back for the
Agent. Do not put secrets in an `exec` command or proposal.
