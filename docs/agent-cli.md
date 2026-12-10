# Use Harbor Terminal with DeepSeek Harness

DeepSeek Harness (dsh) can monitor and directly control an authorized Harbor
SSH terminal without prompting for each command. Other open terminals can
receive per-command proposals that still require review in Harbor.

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

## Diagnose local bridge discovery

Use the standalone CLI with a genuine Node.js executable. The Harbor GUI
executable may not load a script argument at all; if the script is launched
under Electron as Node, its guard directs you to use Node. If needed, use
**Download Skill…** again to refresh the CLI and skill files. Do not change
permissions or bypass credential-storage checks to troubleshoot discovery.

```sh
node "<skill dir>/harbor-agent.cjs" --diagnose list
```

`--diagnose list` is auto-discovery only. It prints the same single JSON
`list` result to stdout when a bridge responds; sanitized registration
names, discovery stages, stable error codes, and a summary go to stderr.
Diagnostics never include descriptor paths, endpoints, tokens, or exception
text. On Windows, Harbor and Node should use the same user and OS and avoid
mismatched elevation; that is a diagnostic hint, not proof of the cause.

The bridge accepts one JSON request frame per connection. A frame may be
split across multiple socket reads; the CLI reassembles it. A second frame
or trailing bytes are deliberately rejected rather than dispatched.
Registrations are removed during normal bridge shutdown when Local CLI is
disabled or Harbor closes. A crash can leave stale entries; diagnosis only
reports them and never deletes registrations.

## Authorize and inspect an SSH connection

With **Local CLI** on, open **New Session** with the built-in SSH client.
Before choosing **Connect**, check **Allow Local CLI to control this
terminal**. This applies only to the new connection and authorizes both
status inspection and direct terminal command execution.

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

## Propose and review on other terminals

```sh
node "<skill dir>/harbor-agent.cjs" propose SESSION_ID --command "pwd"
node "<skill dir>/harbor-agent.cjs" status PROPOSAL_ID
```

`list` also includes `canPropose` for each live session. Use the exact ID;
reconnecting or reopening creates a new one. `propose` only queues a
printable one-line command (up to 4 KiB in UTF-8); it never executes it.
The standalone CLI rejects blank, multiline, control-containing, malformed
Unicode, and over-limit proposals before bridge discovery. If PowerShell
splits command text into extra arguments, use `--stdin`; the CLI removes
exactly one trailing LF or CRLF and preserves other content.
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

The CLI cannot read terminal output or keyboard input for either `exec` or
reviewed proposals. Watch the terminal in Harbor and share relevant output
with Harness yourself if it needs it.

The bridge starts disabled and uses local IPC, not an HTTP server. Its
connection token lives only inside the private descriptor; the discovery
registry under `~/.harbor-terminal/agent-v1` lists descriptors but never
tokens. Disabling the switch, locking Harbor, or closing its window
revokes the connection and all pending proposals. Enable it again to get
a new connection file. Do not share the connection file's contents; they
grant local proposal access plus inspection and direct terminal control
for connections authorized at Connect.

Harbor does not keep an Agent send log: nothing about a command is
persisted beyond a pending proposal card and its bounded in-memory status.
The terminal's own **Outline** panel is the only command history — it records
what the shell echoes or marks semantically, on a best-effort basis, and
may miss commands when the shell does not echo them (e.g. no-echo
prompts). A sent command appears there only after the shell echoes it or
emits its execution marker; Harbor never reads terminal output back for the
Agent. Do not put secrets in an `exec` command or proposal.
