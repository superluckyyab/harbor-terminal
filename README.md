# Harbor Terminal

An independent, tabbed terminal for **macOS** and **Windows** with:

- WindTerm-inspired workbench layout: menu bar (Session/Edit/Search/
  Selection/Goto/View/Mode/Tool/Window/Help), a single stacked left
  sidebar (Explorer + Filer above, Session + Outline + Agent below, each
  pair behind persistent panel tabs), Sender + Shell bottom dock,
  context row, and an unclipped status strip
- Multiple terminal tabs (create, switch, close) plus a two-column split view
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
- Saved connection profiles with one-click open, grouping, label/rename,
  duplicate, and properties actions (localStorage; hosts/ports/users/paths/baud
  only — never passwords, keys, or commands)
- In-terminal search (Ctrl/Cmd+F, previous/next)
- Outline bookmarks: mark the active buffer line and jump back to it.
  Commands typed in each terminal are kept in that terminal's own Outline,
  isolated from other tabs and published only after matching terminal echo
  (so no-echo password input is not captured); semantic shell commands also
  appear automatically when the shell emits OSC 133 markers (local/SSH/tmux).
  The Outline follows the selected workbench terminal and keeps up to 100
  recent commands per source even after scrollback is trimmed — trimmed
  entries stay listed but can no longer jump to their line.
- Screen lock: opaque in-app cover with a scrypt master-password verifier
  (app privacy only — not an OS lock, no encryption; Ctrl+Alt+L)
- Search Online: send the query or terminal selection to a fixed provider
  in the default browser (gesture-gated, nothing stored)
- Terminal Mouse (opt-in, off by default): copy-on-select, Alt+right/middle
  click quick-paste (single-line only, no Enter, review dialog for
  controls/multi-line), hide pointer while typing. Normal right-click opens
  the exact terminal's action/properties menu
- Sender panel: sends explicit typed text to the active terminal (optional
  Enter suffix), disabled with no live target. Schedule… arms one delayed
  job per window from a compact dialog that pins the exact target and
  payload (1–100 rounds, second-resolution waits, 24h cap) — cancelable
  with the same Cancel, never persisted
- Agent dock (left sidebar, lower group): optional local CLI bridge that lets a
  same-machine agent (e.g. DeepSeek Harness) *propose* shell lines for a
  chosen terminal — a real user reviews the exact command and target and
  approves each send in Harbor, with an append-only audit log. Off by
  default, never reads terminal output; see [docs/agent-cli.md](docs/agent-cli.md)
- Focus Mode and per-dock View toggles
- Disconnect banner with manual Enter/button reconnect per session
- Local Filer: native folder chooser, directory-first listing of one
  chosen folder (enter subdirectories, up, refresh, filter, select), capped
  at 500 entries. Current-directory CRUD only: new folder, new empty file
  (create-exclusive), copy a file to a new exclusive name, and move a file
  or *empty* folder to the system Trash after a native confirmation —
  symlinks are refused, no rename/move, no recursion, files are never
  opened or launched
- Remote SFTP Filer: graphical browse/download/upload bound to a live SSH
  or SFTP tab, opened directly from the terminal context row or right-click
  menu. The built-in SSH client reuses the authenticated connection;
  System OpenSSH uses a separate `ssh -s sftp` channel in BatchMode with
  the configured keys or agent. Drop files or entire folders into the
  Remote Filer or onto an SSH pane after a native confirmation. Nested
  and empty folders are preserved; existing files are not overwritten.
  The Remote Filer follows the selected SSH/SFTP terminal: selecting
  another live SSH tab swaps the browser to that connection, a non-SSH
  selection shows no remote listing, and an explicit Disconnect stops
  following until Connect or Remote is chosen again. When the shell
  reports its working directory (OSC 7 `file://…` or OSC 1337
  `CurrentDir=…`), the Filer lists that path on the same pinned
  connection — the reported authority is never used as an endpoint —
  otherwise it starts in the SFTP login directory. `Go to path…`
  navigates to an absolute path you type (run `pwd` in the terminal and
  paste it when the shell does not report one); `Terminal folder`
  resumes following the reported directory after manual browsing.
  Listings are capped at 500 entries. Picker-based SFTP file transfers
  remain single-file, capped at 64 MiB; remote entries of
  kind `link` are refused. Current-directory
  CRUD: new folder, touch (create-exclusive empty file), standard v3
  rename (never overwrites an existing target), and remove/rmdir of a
  single file or empty folder — always after an explicit native
  confirmation naming host + path; no recursive delete. One remote browser per
  window, torn down with its session
- Session management: saved-session one-click open/group/rename/actions,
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
- Structured ProxyJump on SSH sessions (`-J`), carried into that tab's
  remote SFTP browser; saved in SSH profiles and workspaces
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
  page. Key bytes are never stored; Account replies are never persisted
- Quick Bar (own row above the status strip, options menu ▸ Quick Commands…
  or Tool menu): named groups of send-text commands with labels, icon glyphs, a
  Send/Send Literal × ±Enter Type selector, system scope (Options popup),
  strict backslash escapes (strict set: \ \0 \a \b \t \n \v \f \r,
  backslash escapes (strict set: \\ \0 \a \b \t \n \v \f \r,
  octal \NNN, \xHH, \uHHHH, \cX, \mX), append-Enter, and per-command
  system scope. Sends go to the focused Sender target only — control-code
  payloads are reviewed before sending, never broadcast or auto-run.
- Sync Input (Tool ▸ Sync Input…): mirror trusted keyboard input to up to
  four runtime channels (A–D). Keyboard only — paste, IME, protocol
  replies, OneKey replies, Quick Bar and Sender text are never mirrored;
  per-pane banner offers Leave Channel / Stop All, and >2-member channels
  require confirmation.
- System hint per session (auto/linux/macos/cmd/powershell/generic): scopes
  Quick Commands and Sender suggestions only; "auto" maps local shell to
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
- Manual session output logging: native pickers + warning, exclusive `wx`
  file, output-only capture after enable (never typed input), 16 MiB cap,
  stops on backpressure instead of stalling the terminal
- Separate native packages per platform (ZIP artifacts)

Harbor Terminal is an original implementation. Its docked workbench layout
was inspired by a WindTerm reference **screenshot** (visual inspiration
only). It is **not** a fork, repackaging, or derivative of WindTerm or any
other terminal project — no upstream code, assets, branding, or UI
resources were copied — and it does not include features beyond those
listed above.

### SSH file transfers

- **Transfer dock:** SFTP/ZMODEM drops and Remote Filer uploads/downloads open the
  bottom Transfer dock. Uploads require a native confirmation naming the SSH
  target and remote directory. The dock shows byte progress, observed
  average rate and time remaining when known, and the SSH target. Use
  **View → Transfer** to reopen it. Hiding it does not cancel; **Cancel**
  stops the job's SFTP channel without dropping the SSH session or Remote
  Filer. A canceled or failed upload can leave partial files or folders on
  the server. One SFTP transfer is active per window; only the last 20 jobs
  are kept in memory. **Clear finished** clears history, and locking clears
  the dock.
- **SFTP drop:** Drop files and folders on an SSH pane or in Remote Filer.
  The confirmation names the host and the matching Filer directory, or
  the SFTP login directory if no matching Filer is connected. Harbor does
  not guess the shell's current directory. Drop limits are 256 selected
  paths, 4,096 total entries, 32 nested levels, and just under 4 GiB of
  file data. Links and special files are not uploaded. On a built-in SSH
  pane, if the SFTP subsystem cannot open before any destination is resolved,
  Harbor offers a confirmed ZMODEM fallback on a separate `rz` channel of the
  same authenticated connection; once SFTP planning or mutation has started,
  failures never silently change transport or destination.
- **ZMODEM upload:** Run `rz` (or `lrz`) on the SSH host. Drop regular
  files onto the requesting terminal for the default **Skip** policy, or
  set a policy and select **Choose files...**. A remote `rz` offer
  accepts files, not directories. Use SFTP to upload directories. The
  SFTP-unavailable fallback uses regular files in the remote login directory;
  folders and unsafe/non-ASCII ZMODEM leaf names remain SFTP-only.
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

### Compatibility gaps vs. WindTerm

This is **not** a WindTerm clone and does not claim parity. Notable gaps:

- The remote Filer has recursive SFTP drop uploads, but no recursive
  download/delete, SFTP resume, chmod, or list multi-select.
- Local Filer has no rename/move (no safe cross-platform no-replace)
- Tunnels: loopback-bound local forwards, remote (`-R`) server-side
  binds (sshd `GatewayPorts` policy may override), and dynamic (`-D`)
  SOCKS on 127.0.0.1; `ssh_config` is bypassed so user-defined
  forwards/proxies do not apply
- Workspace restore is manual and descriptors-only — no output/history/credential/PTY restoration, no startup auto-reconnect, no synchronized input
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
- TCP and Telnet use direct sockets with strict host/port validation and a
  ~10s connect timeout; Telnet implements incremental RFC 854 parsing in
  `telnet.cjs`. Both display a plaintext warning before connecting.
- Serial device paths are strictly validated (`/dev/cu.*`, `/dev/tty.*`,
  `COMn`) and must be present in live enumeration before opening; baud is
  limited to standard rates at 8-N-1.
- Local shell: `/bin/zsh` (fallback `/bin/sh`) on macOS; Windows PowerShell
  (fallback `cmd.exe`) on Windows.

## Build

Requires Node.js **24.22.3** (the version used in CI).

```sh
npm ci
npm test          # pure descriptor/telnet/transport unit tests (node --test)
npm run bundle    # esbuild renderer bundle (bundle.js + bundle.css)
npm run dist      # electron-builder ZIP for the current platform
```

Output lands in `dist/`:

- macOS: `dist/Harbor-Terminal-<version>-macos-arm64.zip`
- Windows: `dist/Harbor-Terminal-<version>-windows-x64.zip` (built on
  Windows runners; the zip target is supported by electron-builder)

## Signing

Packages are **unsigned / ad-hoc signed**: no developer certificates and no
notarization. On macOS Apple Silicon, Electron applies ad-hoc signing which is
sufficient to launch locally; unsigned builds will trigger Gatekeeper
warnings (right-click → Open, or `xattr -dr com.apple.quarantine`).

## CI & releases

`.github/workflows/build.yml` builds both platforms on a matching preview tag
(`v<version>` for `x.y.z-dev.N`) or on manual dispatch.

1. **preflight** (Ubuntu): validates the package version and rejects a
   preview tag whose `v<version>` does not match the checked-out version. A
   manual release requires `main` and a version with a prerelease suffix
   unless a stable release with a numeric `x.y.z` version is requested.
2. **package** (Windows x64, macOS ARM64): runs `npm ci`, tests, bundling,
   and `electron-builder --publish never`; extracts each ZIP and checks that
   the packaged app opens New Session, OneKeys, and Screen Lock, runs a
   local Shell command, and passes built-in SSH and lrzsz transfer checks
   before uploading the ZIP.
3. **release** (Ubuntu): downloads both ZIPs, verifies their integrity, and
   generates `SHA256SUMS.txt`. A tag build publishes its draft prerelease. A
   manual release refuses an existing tag and includes both ZIPs and the
   manifest. Neither mode clobbers existing releases or
   assets.

The manual workflow defaults to `publish_release=true` and
`stable_release=false`: it publishes a GitHub **Pre-release**, not **Latest**.
Use `publish_release=false` to validate both platforms and upload Actions
artifacts without creating a tag or GitHub Release. Also set
`upload_artifacts=false` to run the same checks without retaining ZIPs in
Actions storage.

For a new preview, commit a new prerelease version in `package.json` and
`package-lock.json`. Run the workflow on `main` with the defaults, or push
a matching `v<version>` tag for an `x.y.z-dev.N` version. Tag builds stage
each ZIP in a draft Release instead of using Actions artifact storage.
Both platforms must pass before the prerelease is published.

If Actions artifact storage is unavailable, create a draft prerelease named
`v<version>` that targets the exact commit on the development branch. Dispatch
with `publish_release=false` and `upload_preview=true`. Each platform attaches
its ZIP only after smoke testing. The workflow neither overwrites assets nor
publishes the draft; verify both ZIPs before publishing the prerelease.

To ship a stable release: bump `version` in `package.json` (and lockfile) to
a new numeric `x.y.z`, push to `main`, then dispatch with
`publish_release=true` and `stable_release=true`. If a release
is left in draft state (e.g. runner cancellation between upload and
publish), finish or discard it manually — the workflow never deletes or
overwrites existing releases. No PATs or extra secrets are needed; only
the default `GITHUB_TOKEN`.

## License

MIT
