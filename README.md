# Harbor Terminal

An independent, tabbed terminal for **macOS** and **Windows** with:

- WindTerm-inspired workbench layout: menu bar (Session/Edit/Search/
  Selection/Goto/View/Mode/Tool/Window/Help), Explorer + Filer and
  Session + Outline side docks, Sender + Shell bottom dock, context row,
  and a status strip
- Multiple terminal tabs (create, switch, close) plus a two-column split view
- Local interactive shell (system default shell per platform)
- Standard SSH via the operating system's own OpenSSH client
- Interactive SFTP shell via the system's own `sftp` client (`ls`, `get`,
  `put`, etc. — a command-line client, not a GUI file browser)
- Raw TCP sockets and Telnet (with real RFC 854 negotiation: ECHO/SGA,
  NAWS, TTYPE) — both plaintext protocols, warned about in the UI
- Serial ports via `serialport` (8-N-1, standard baud rates, device list
  with refresh)
- Saved connection profiles (localStorage; hosts/ports/users/paths/baud
  only — never passwords, keys, or commands)
- In-terminal search (Ctrl/Cmd+F, previous/next)
- Outline bookmarks: mark the active buffer line and jump back to it
- Sender panel: sends explicit typed text to the active terminal (optional
  Enter suffix), disabled with no live target
- Focus Mode and per-dock View toggles
- Disconnect banner with manual Enter/button reconnect per session
- Separate native packages per platform (ZIP artifacts)

Harbor Terminal is an original implementation. It is **not** a fork,
repackaging, or derivative of WindTerm or any other terminal project, and it
does not include features beyond those listed above.

### Compatibility gaps vs. WindTerm

This is **not** a WindTerm clone and does not claim parity. Notable gaps:

- SFTP is the interactive system `sftp` CLI, not a dual-pane GUI file
  manager / drag-and-drop transfer view (the Filer dock browses local
  folders read-only and links to live SFTP command-line tabs; there is no
  remote file browser)
- Tunnels are loopback-bound local forwards only: no remote (`-R`),
  dynamic (`-D`), or non-localhost binds; `ssh_config` is bypassed so
  user-defined forwards/proxies do not apply; no tunnel manager beyond
  start/stop on its own terminal tab
- No tab/remote session restore, no synchronized input
- No remote (`-R`) or dynamic (`-D`) forwarding, jump hosts, ProxyJump
  UI, agent-forwarding controls, or SSH key management — tunnels are
  loopback local forwards only and bypass `ssh_config`
- No tmux/screen integration, no session restore
- No modem file-transfer protocols (X/Y/ZMODEM, Kermit)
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
- SSH is spawned as `ssh -p <port> [-l <user>] -- <host>` and SFTP as
  `sftp -P <port> -- [user@]host` (IPv6 bracketed) — argument arrays,
  never shell strings — using the system clients (`/usr/bin/ssh`,
  `/usr/bin/sftp` on macOS; `%SystemRoot%\System32\OpenSSH\` on Windows;
  a clear error is shown when the optional OpenSSH Client feature is not
  installed). No credentials are stored and no host-key verification is
  overridden.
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

`.github/workflows/build.yml` is `workflow_dispatch`-only (deliberate manual
trigger, non-cancelling `harbor-release` concurrency group):

1. **preflight** (ubuntu): refuses non-`main` refs and non-`x.y.z`
   versions, exports the package version.
2. **package** (windows-2025 x64, macos-15 arm64): `npm ci`, tests,
   bundling, `electron-builder --publish never`, uploads only the exact
   expected ZIP per platform.
3. **release** (ubuntu, `contents: write` scoped to this job): downloads
   both ZIPs, verifies `test -s` + `unzip -tq`, generates
   `SHA256SUMS.txt`, refuses if `v<version>` tag already exists, and
   creates the GitHub Release with both ZIPs and the sums file via
   `gh release create` (draft-then-publish; nothing is clobbered or
   deleted).

To ship a release: bump `version` in `package.json` (and lockfile) to a new
numeric `x.y.z`, push to `main`, then dispatch the workflow. If a release
is left in draft state (e.g. runner cancellation between upload and
publish), finish or discard it manually — the workflow never deletes or
overwrites existing releases. No PATs or extra secrets are needed; only
the default `GITHUB_TOKEN`.

## License

MIT
