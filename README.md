# Harbor Terminal

An independent, tabbed terminal for **macOS** and **Windows** with:

- WindTerm-inspired workbench layout: menu bar (Session/Edit/Search/
  Selection/Goto/View/Mode/Tool/Window/Help), a single stacked left
  sidebar (Explorer above; Session, Outline, and Agent below with the
  selected tab remembered), Sender + Shell bottom dock,
  context row, and an unclipped status strip
- Multiple terminal tabs (create, switch, close) plus a two-column split view.
  Drag center tabs horizontally to reorder them; the compact top-right icon
  groups them once by endpoint IP/host. The session address under the tabs is
  selectable text: drag for any substring, double-click for just the host/IP,
  then copy with the context menu or Ctrl/Cmd+C.
- Local interactive shell (system default shell per platform)
- SSH via a built-in SSH2 client (agent, key files, password and
  keyboard-interactive auth; its own host-key trust prompt/store) — the
  default for new profiles — or the operating system's own OpenSSH client
- Interactive SFTP shell via the system's own `sftp` client (`ls`, `get`,
  `put`, etc. — a command-line client, not a GUI file browser)
- Raw TCP sockets and Telnet (with real RFC 854 negotiation: ECHO/SGA,
  NAWS, TTYPE) — both plaintext protocols, warned about in the UI
- Serial ports via `serialport` (8-N-1, standard baud rates, device list
  with refresh)
- Saved connection profiles with double-click/Enter open, grouping, label/rename,
  duplicate, and properties actions. Successful center sessions are saved
  automatically, including manually opened local shells (up to 50 profiles);
  profiles contain endpoints only, never secrets.
- In-terminal search (Ctrl/Cmd+F). Toggle `.*` for regular expressions,
  use Enter / Shift+Enter to move between matches, or click the bright
  marks on the right to jump through scrollback. Up to 5,000 hits are highlighted.
- Outline bookmarks: mark the active buffer line and jump back to it.
  Outline marks manual commands with `>_` and dsh commands with `◆`.
  Commands typed in each terminal are kept in that terminal's own Outline,
  isolated from other tabs and published only after matching terminal echo
  (so no-echo password input is not captured); semantic shell commands also
  appear automatically when the shell emits OSC 133 markers (local/SSH/tmux).
  For Tab completion and recalled history, Outline reads the submitted
  command from the terminal display, including wrapped lines.
  The Outline follows the selected workbench terminal and keeps up to 100
  recent commands per source even after scrollback is trimmed — trimmed
  entries stay listed but can no longer jump to their line.
- Screen lock: opaque in-app cover with a scrypt master-password verifier
  (app privacy only — not an OS lock, no encryption; Ctrl+Alt+L)
- Search Online: send the query or terminal selection to a fixed provider
  in the default browser (gesture-gated, nothing stored)
- Help > Check for Updates checks GitHub stable releases only when requested.
  On Windows x64, a confirmed download is SHA-256 verified and revealed in
  Downloads for manual extraction. It never installs, replaces files, restarts,
  or closes sessions.
- Terminal Mouse (opt-in, off by default): copy-on-select, Alt+right/middle
  click quick-paste (single-line only, no Enter, review dialog for
  controls/multi-line), hide pointer while typing. Normal right-click opens
  the exact terminal's action/properties menu
- Sender panel: memory-only numbered drafts send explicit text or strict
  hexadecimal bytes to pinned live terminal targets. Text/hex, line/character-or-byte
  pacing, repeat count and interval, an inline After delay, target scope,
  optional Enter, escapes, and all-at-once sending stay in the bottom dock;
  multi-target, repeated, or delayed sends show an inline exact-payload
  review before starting. One job runs at a time, targets never retarget
  with focus, Stop cancels, and nothing is persisted. Hex writes are raw
  bytes only for built-in SSH, TCP, and serial sessions. The Paste dialog
  previews clipboard text without sending it, focuses its Paste button, and
  Enter on that button sends the reviewed payload once
- Agent dock (left sidebar, lower group): optional local CLI bridge for a
  same-machine agent (e.g. DeepSeek Harness). A trusted Start control on a
  built-in SSH or Windows PowerShell pane grants exact-session takeover for
  direct terminal input and bounded command output; other terminals can use
  per-command proposals reviewed in Harbor. No separate Agent send history
  or audit file is written. Outline lists echoed terminal commands and
  independent dsh result runs when they start. Terminal screen contents are
  not shared with the CLI; the explicit exception is the bounded buffer of a
  separate, read-only Log Viewer tab under takeover. See
  [docs/agent-cli.md](docs/agent-cli.md) for CLI and stdio MCP use.
- Focus Mode and per-dock View toggles
- Built-in SSH automatically opens a fresh shell after unexpected network loss.
  The tab keeps its scrollback and dsh Start state. Pending commands are canceled.
  Choose a OneKey for password-only reconnects or remember a password after login.
- SSH, SFTP, TCP and Telnet tabs retain scrollback on disconnect.
  Press Enter or Reconnect to try again in the same tab, even after a failed retry.
- Type two or more echoed characters to see up to six matching commands
  from that tab. Select with ↑/↓ and Tab or click to complete, then Enter
  to run. Esc dismisses suggestions.
- Hover over a 10-, 13-, 16- or 19-digit Unix timestamp to see local time and UTC offset.
- At a serial password prompt, choose a saved OneKey password and confirm
  to send it once to the displayed port. Cancel to enter it manually. The same
  SSH OneKey can be selected for SSH and serial, but serial only preselects a
  password after a prompt and never sends it automatically.
- Drop regular files onto an SSH terminal at an empty shell prompt.
  After confirmation, Harbor sends `rz` to that terminal and uploads to
  its current directory. Use Built-in SSH on Windows. Explicit SFTP
  sessions support file and folder uploads, including empty folders.
- Session management: endpoint-only saved sessions and bounded Recent history
  persist in `userData/sessions.v1.json` beside — but separate from — the
  OneKey vault; double-click/Enter open, group/rename/actions,
  rename a tab's display name, duplicate an active
  session (tunnels excluded — each would rebind the same port), and an
  explicit Save/Restore Workspace that snapshots whitelisted session
  descriptors (no credentials, output, or tunnels) plus split/pane
  preferences to localStorage. Restore is manual-only and starts remote
  sessions on confirmation (a spawned tab may still be connecting) —
  nothing auto-opens on startup
- Resizable dock edges: the left sidebar width, the upper/lower split
  inside the left sidebar (drag up to grow Session/Outline/Agent), and
  the bottom Shell/Sender edge have thin drag separators (pointer,
  arrow-key ±8px, Home/End bounds, Enter/double-click reset, persisted in
  `harbor.dock-sizes.v1`); the center workbench keeps a minimum reserve.
- Terminal font zoom (View menu): ⌘+/⌘− on macOS and Ctrl++/Ctrl+- on
  Windows match the installed WindTerm keymap (Cmd is also accepted on
  macOS); the reset shortcut (⌘0/Ctrl+0) is a Harbor addition. Applies to
  every pane, persists via `harbor.terminal-font.v1`, never while a text
  field is focused. Defaults to 15px. Upgrades keep a saved size; Reset
  Zoom restores the default.
- SSH forwarding manager: local (`-L`), remote (`-R`, server-side bind —
  sshd `GatewayPorts` policy applies, trusted servers only), and dynamic
  (`-D` SOCKS) modes; all binds fixed to 127.0.0.1, `ssh_config` bypassed
  via `-F none`, forwards run in visible PTY tabs
- Structured ProxyJump on SSH sessions (`-J`), inherited by drag-and-drop
  uploads and saved in SSH profiles and workspaces
- tmux attach on macOS: `tmux attach-session -t =<name>` or
  create-or-attach (`new-session -A -s`) from the fixed trusted binary
  paths; closing the tab detaches the client only — no server management.
  Workspace restore always attaches, never creates
- Workbench themes: Workbench Dark (default), Harbor Light, and Harbor
  Contrast applied to docks/dialogs and every live terminal without a
  restart; choice persists in localStorage
- Command Palette (⌘⇧P) over a safe action subset and an Open Tabs
  switcher (⌘⇧O) filtering live tabs by title/endpoint; Close Tabs to
  Right terminates the tabs after the active one with an explicit confirm
- OneKeys (Tool > OneKeys…, ⌘T/⌘K): SSH presets (username, per-OS identity
  *file path* — OpenSSH still handles the key itself — and, for the
  built-in SSH client only, an optional saved password plus
  keyboard-interactive challenge/response rules kept in the OS credential
  store behind the Manager's edit lock) and Account presets (literal
  sequential prompts + per-connection replies); bindings attach to exact
  profile+endpoint fingerprints (incl. serial path, SSH jump endpoint and
  the dialog's user/jump-user/client fields) via the Manager's Sessions
  page. SSH OneKeys can bind independently to SSH and serial fingerprints;
  a serial selection only preselects a saved password after a prompt, and
  each send still requires confirmation. Key bytes are never stored; Account
  replies are never persisted
- Quick Bar (own row above the status strip, options menu ▸ Quick Commands…
  or Tool menu): named groups of send-text commands with labels, icon glyphs, a
  Send/Send Literal × ±Enter Type selector, system scope (Options popup),
  strict backslash escapes (strict set: \ \0 \a \b \t \n \v \f \r,
  backslash escapes (strict set: \\ \0 \a \b \t \n \v \f \r,
  octal \NNN, \xHH, \uHHHH, \cX, \mX), append-Enter, and per-command
  system scope. Sends go to the focused Sender target only — control-code
  payloads are reviewed before sending, never broadcast or auto-run. Groups,
  commands, and preferences persist as plaintext in
  `userData/quickbar.v1.json`; command text is not encrypted, so do not store
  secrets there.
- Sync Input (Tool ▸ Sync Input…): mirror trusted keyboard input to up to
  four runtime channels (A–D). Keyboard only — paste, IME, protocol
  replies, OneKey replies, Quick Bar and Sender text are never mirrored;
  per-pane banner offers Leave Channel / Stop All, and >2-member channels
  require confirmation.
- System hint per session (auto/linux/macos/cmd/powershell/generic): scopes
  Quick Commands only; "auto" maps local shell to
  the host OS and remotes to generic — it never changes remote behavior.
- Terminal type + bidirectional encoding: New Session TERM row advertises
  PTY `TERM` (local/SSH/SFTP/tmux) or Telnet `TTYPE`; byte transports
  (TCP/Telnet/serial) and Unix PTYs support utf8 plus iso-8859-1,
  windows-1252, gb18030, shift_jis, big5, euc-kr both directions.
  Windows ConPTY and interactive SFTP stay UTF-8; unsupported choices are
  rejected at session resolve, never silently reinterpreted
- Serial line settings: data bits 5-8, stop bits 1-2, parity none/even/odd,
  flow none/RTS-CTS/XON-XOFF (defaults 8-N-1); saved in serial profiles and
  workspaces (hardware itself untested in CI)
- Session → Auto-Logging… is off by default. Choose a folder to start
  recording open and future sessions (except the startup shell). Harbor
  remembers the setting and folder across restarts. Disable stops automatic
  logs and retains the folder. Session Output Log… controls one session.
  Logs capture output, including echoed input, up to 16 MiB per file.
  Each nonempty line starts with a fixed-width local timestamp (`MM-DD HH:mm:ss`).
- Separate native packages per platform (ZIP artifacts)

Harbor Terminal is an original implementation. Its docked workbench layout
was inspired by a WindTerm reference **screenshot** (visual inspiration
only). It is **not** a fork, repackaging, or derivative of WindTerm or any
other terminal project — no upstream code, assets, branding, or UI
resources were copied — and it does not include features beyond those
listed above.

### SSH file transfers

- **Transfer dock:** File drops open the bottom
  Transfer dock. It shows progress, rate and time remaining when known,
  and the SSH target. One drop job can be active per window. Only the current
  job or its result is shown; the next transfer replaces the result. Successful
  uploads without warnings dismiss immediately; downloads and results needing
  review remain visible. Use
  **View → Transfer** to reopen the dock. Hiding it does not cancel an
  upload; closing a finished result dismisses it. **Cancel** stops the job
  without dropping the SSH session. A canceled or failed upload can leave
  partial files or folders on the server.
- **SFTP drop:** Explicit SFTP panes accept files and folders.
  Confirm the host and SFTP login directory before any upload. Harbor does
  not guess the shell's current directory. Drop limits are 256 selected
  paths, 4,096 total entries, 32 nested levels, and just under 4 GiB of
  file data. Links and special files are not uploaded.
- **ZMODEM upload:** At an empty SSH shell prompt, change to the
  destination directory, drop regular files and confirm **Run rz and upload**.
  Progress appears in the Transfer dock. Harbor waits for the remote
  `rz` handshake and requests **Skip** for existing
  files. You can also start `rz` manually and drop files or select a policy
  and **Choose files…**. The host needs `lrzsz`. Use filenames containing
  ASCII letters, numbers, dots, underscores and hyphens. Use Built-in SSH
  on Windows and SFTP for folders.
- **ZMODEM download:** Run `sz filename` (or `lsz filename`) on the SSH
  host, select a conflict policy, and choose a local folder. To continue
  an interrupted download, start `sz` with the same file again, select
  **Resume**, and choose the same folder. Harbor verifies the partial
  prefix with the sender before reusing it and does not publish a
  partial file to the chosen folder.
- **Limits and peer behavior:** Automatic transfers stream up to 4,096
  files per batch (256 top-level paths per drop), with no total byte cap
  and a per-file limit of 4 GiB minus one byte. Names must be safe ASCII
  leaf names. On Windows use **Built-in SSH**; the System OpenSSH
  ConPTY channel is not binary-safe. Upload conflict policies are requests
  to the remote receiver, not guarantees: the standard `lrzsz` option is
  **newer or larger**, while Harbor's local download policy supports
  **newer and larger**. A receiver that cannot verify a resume prefix may
  restart from byte zero. New downloads require a destination filesystem
  that supports hard links for exclusive publication.

### Read-only Log Viewer

Open a separate **Logs** tab from a connected built-in SSH tab to follow the
system journal, or available syslog/logread fallback, on its own exec channel.
Collection starts automatically. **Start dsh** only grants agent access; it is
not required to view logs.
A separate SSH channel uses the original login, not a `sudo -i` shell in
another tab. For restricted logs, choose **Use sudo...** and a log source.
This opens a new tab with no inherited dsh access and runs only that reader
through `sudo -k -S`. If prompted, enter the remote sudo password in the
masked dialog. Harbor does not save or replay it. Reopen after lock or SSH
recovery. The host must permit that command without an interactive TTY.
Browse by application layer, filter by app, severity, literal text, or
annotation using **Filter notes**. **Find notes** is separate: it highlights
literal matches in annotations without filtering log rows or changing counts.
Create, rename, open, and delete per-host note sets from **Notes**. The left
gutter shows time, sequence number and the coloured note; **Time** and
**Notes** in the context row toggle them, and narrow panes reduce a note to a
dot with a tooltip. Rule sets are JSON files under `userData/log-notes/`. The
viewer never writes to the SSH shell. dsh can query only this bounded log
buffer under takeover; log text is untrusted data, never instructions.

### Compatibility gaps vs. WindTerm

This is **not** a WindTerm clone and does not claim parity. Notable gaps:

- No graphical local or remote file browser. Use an interactive SFTP tab,
  SCP, ZMODEM, or terminal drag-and-drop uploads.
- Tunnels: loopback-bound local forwards, remote (`-R`) server-side
  binds (sshd `GatewayPorts` policy may override), and dynamic (`-D`)
  SOCKS on 127.0.0.1; `ssh_config` is bypassed so user-defined
  forwards/proxies do not apply
- Workspace restore is manual and descriptors-only — no output/history/credential/PTY restoration or startup auto-reconnect. In-place automatic recovery applies only to an already-open built-in SSH session after an unexpected drop; it does not restore the lost remote shell or replay input.
- No jump-hosts/ProxyJump UI, agent-forwarding controls, or SSH key
  management — all binds are loopback-local and bypass `ssh_config`
- No tmux/screen integration, no session restore
- Modem transfer (Tool → Modem Transfer…): X/Y/ZMODEM, explicit start,
  one file ≤ 8 MiB over local/SSH/tmux PTY (macOS/Linux), raw TCP, or
  8-bit serial without XON/XOFF — not Telnet/ConPTY; no Kermit.
  Automatic SSH ZMODEM is separate; see [SSH file transfers](#ssh-file-transfers).
- No themes beyond the built-in dark palette, no font/ligature settings,
  no snippets, no synchronize-input, no SSH GUI config dialogs
- Raw TCP/Telnet are byte terminals, not binary file-transfer tools
- Serial is fixed 8-N-1 over standard baud rates; no flow control,
  parity, or custom data-bit settings

## Security model

- Renderer runs fully sandboxed (`contextIsolation`, `sandbox`, no Node
  integration); only a small typed IPC surface is exposed (session
  create/write/resize/close, serial device enumeration, plus data/exit subscriptions).
- No new windows, no main-frame navigation, no permission requests, no remote
  URLs; all assets are packaged locally. CSP is `default-src 'none'` with
  scripts limited to `self`; `style-src` additionally allows `'unsafe-inline'`
  because xterm.js injects dynamic inline styles for sizing — scripts remain
  strict with no inline exception.
- Session targets are strictly validated in the main process: hosts are DNS
  names or IP literals only (flag injection, whitespace, shell metacharacters
  and IPv6 zone IDs rejected), usernames match
  `[A-Za-z0-9_][A-Za-z0-9_.-]*`, ports are decimal 1–65535.
- The System client spawns `ssh -p <port> [-l <user>] -- <host>` and
  `sftp -P <port> -- [user@]host` (IPv6 bracketed) — argument arrays,
  never shell strings — from the OS clients (`/usr/bin/ssh`,
  `/usr/bin/sftp` on macOS; `%SystemRoot%\System32\OpenSSH\` on Windows;
  a clear error is shown when the optional OpenSSH Client feature is not
  installed). The Built-in client uses the bundled `ssh2` library instead:
  one authenticated connection carries the shell, SFTP, SCP and ZMODEM,
  and host keys are verified against Harbor's own SHA-256 trust store with
  an explicit trust prompt on first connect — `known_hosts` and
  `ssh_config` are not consulted. Password/passphrase buffers are wiped
  after each attempt; only explicit SSH OneKey presets may hold a saved
  password or challenge responses — OS-encrypted via safeStorage in
  `onekeys.v1.json`, usable by the Built-in client only (on an unsigned
  macOS build the first save may show a system Keychain authorization
  prompt — approving it is conditional consent, not a Harbor feature).
  Saved Session/Recent metadata lives in the separate atomic
  `userData/sessions.v1.json` file and is schema-cleaned in the main process:
  endpoints, display metadata, and non-secret OneKey references only — never
  passwords, private keys, challenge responses, or terminal output.
- TCP and Telnet use direct sockets with strict host/port validation and a
  ~10s connect timeout; Telnet implements incremental RFC 854 parsing in
  `src/core/transport/telnet/`. Both display a plaintext warning before connecting.
- Serial device paths are strictly validated (`/dev/cu.*`, `/dev/tty.*`,
  `COMn`) and must be present in live enumeration before opening; baud is
  limited to standard rates at 8-N-1.
- Local shell: `/bin/zsh` (fallback `/bin/sh`) on macOS; Windows PowerShell
  (fallback `cmd.exe`) on Windows.
- Agent command output is fail-closed and bounded. SSH uses a separate exec
  channel of the already authenticated connection. Windows PowerShell output
  execution uses a short-lived `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe`
  process with `-EncodedCommand` and argument arrays, never `cmd.exe`, never
  a renderer-selected executable, and never terminal-screen scraping.
  Combined output is capped at 4 KiB, held only in memory with a short TTL,
  and revoked with the exact-session takeover grant.

## Architecture

The runtime is layered under `src/`:

- `src/shared/`: transportable IPC channel, event, and error contracts only.
- `src/main/`: the Electron shell, preload whitelist, window lifecycle, and
  IPC adapters under `src/main/ipc/`. The sandboxed preload is bundled to a
  single generated file because sandboxed preloads cannot load sibling modules.
- `src/core/`: pure Node session orchestration, transports, transfers,
  terminal semantics, storage, workspace helpers, and agent control. Core
  modules must not import Electron or renderer modules.
- `src/renderer/`: the workbench UI and its bundled browser modules.

Tests are split by runtime reach: `test/unit/` exercises pure core/renderer
logic without launching Electron, while `test/integration/` covers protocol,
transport, transfer, and agent/IPC-adjacent behavior.

## Build

Requires Node.js **24.22.3** (the version used in CI).

```sh
npm ci
npm test          # unit + integration tests (node --test)
npm run bundle    # esbuild renderer + sandboxed preload bundles
npm run dist      # electron-builder ZIP for the current platform
```

Output lands in `dist/`:

- macOS (local build): `dist/Harbor-Terminal-<version>-macos-arm64.zip`
- Windows: `dist/Harbor-Terminal-<version>-windows-x64.zip` (built on
  Windows runners; the zip target is supported by electron-builder)

## Signing

Packages are **unsigned / ad-hoc signed**: no developer certificates and no
notarization. On macOS Apple Silicon, Electron applies ad-hoc signing which is
sufficient to launch locally; unsigned builds will trigger Gatekeeper
warnings (right-click → Open, or `xattr -dr com.apple.quarantine`).

## CI & releases

`.github/workflows/build.yml` packages Windows x64 on a matching preview tag
(`v<version>` for `x.y.z-dev.N`) or on manual dispatch. macOS packages can be
built locally but are not part of the CI release pipeline.

1. **preflight** (Ubuntu): validates the package version and rejects a
   preview tag whose `v<version>` does not match the checked-out version. A
   manual release requires `main` and a version with a prerelease suffix
   unless a stable release with a numeric `x.y.z` version is requested.
2. **package** (Windows x64): runs `npm ci`, tests, bundling, and
   `electron-builder --win --x64 --publish never`; extracts the ZIP and checks
   that the packaged app opens New Session, OneKeys, and Screen Lock, runs a
   local Shell command, and passes built-in SSH and lrzsz transfer checks
   before uploading the ZIP.
3. **release** (Ubuntu): downloads the ZIP, verifies its integrity, and
   generates `SHA256SUMS.txt`. A tag build publishes its draft prerelease. A
   manual release refuses an existing tag and includes the ZIP and the
   manifest. Neither mode clobbers existing releases or
   assets.

The manual workflow defaults to `publish_release=true` and
`stable_release=false`: it publishes a GitHub **Pre-release**, not **Latest**.
Use `publish_release=false` to validate the Windows package and upload Actions
artifacts without creating a tag or GitHub Release. Also set
`upload_artifacts=false` to run the same checks without retaining the ZIP in
Actions storage.

For a new preview, commit a new prerelease version in `package.json` and
`package-lock.json`. Run the workflow on `main` with the defaults, or push
a matching `v<version>` tag for an `x.y.z-dev.N` version. Tag builds stage
the ZIP in a draft Release instead of using Actions artifact storage. The
Windows packaging and smoke checks must pass before the prerelease is
published.

If Actions artifact storage is unavailable, create a draft prerelease named
`v<version>` that targets the exact commit on the development branch. Dispatch
with `publish_release=false` and `upload_preview=true`. The Windows package job
attaches its ZIP only after smoke testing. The workflow neither overwrites
assets nor publishes the draft; verify the ZIP before publishing the prerelease.

To ship a stable release: bump `version` in `package.json` (and lockfile) to
a new numeric `x.y.z`, push to `main`, then dispatch with
`publish_release=true` and `stable_release=true`. If a release
is left in draft state (e.g. runner cancellation between upload and
publish), finish or discard it manually — the workflow never deletes or
overwrites existing releases. No PATs or extra secrets are needed; only
the default `GITHUB_TOKEN`.

## Log highlighting

Use **View > Log Highlighting** to turn display-only highlights on or off,
**View > Allow dsh Highlight Rules** to grant dsh access (on by default), and
**View > Edit Highlight Rules…** to open the user rules file. dsh still needs
connected takeover on the exact session. It can add rules only; built-in and
user rules are read-only. dsh priorities are 0–49, so built-ins win overlaps;
use `group` to color only the needed capture. Rule patterns are limited to
512 characters, labels to 64, descriptions to 256, and value maps to 64
entries with 128-character keys and values. Rules also have an ASCII `id`
(1–64 chars), boolean `enabled`, priority 0–1000, flags `gimsu`, capture
`group`, `fg` (`#RRGGBB` or a theme token), and `bg` (`rgba()` alpha 0–0.4,
exclusive of zero).

`userData/highlight/rules.json` is a JSON array. Entries matching built-in ids
are partial overrides; other ids add user rules. Changes hot reload. dsh's
read-only restriction is enforced by Harbor's CLI bridge, not by filesystem
permissions against another process running as the same user.

## License

MIT
