# Harbor Terminal vs WindTerm 2.7.0 — capability checklist

Independent, clean-room implementation. This checklist is derived from the
public WindTerm 2.7.0 README feature list
(`github.com/kingToolbox/WindTerm`, tag `2.7.0`) and observable behavior.
Reference screenshots, public demos, and accessibility measurements inform
the layout. No WindTerm source, branding, or bundled UI assets are part of
Harbor. "Compatibility" is a goal, not a parity claim.

Legend: **yes** implemented · **partial** implemented with stated limits ·
**no** not implemented.

## Protocols / transport

| WindTerm feature | Status | Harbor Terminal equivalent |
| --- | --- | --- |
| SSH v2 sessions | partial | Two client choices per profile: **Built-in SSH** (default for new profiles; embedded `ssh2` with agent → key files → password (≤3) → keyboard-interactive auth, its own SHA-256 host-key trust store with a per-host trust prompt, and a real PTY shell) and **System** (interactive OpenSSH in a real PTY; retained for existing profiles and ConPTY on Windows). No auto-exec on auth, ControlMaster, ProxyCommand, X11, or agent-forwarding controls. Single structured `-J` ProxyJump hop supported. |
| SSH agent / auto login | partial | Built-in: agent (SSH_AUTH_SOCK/Windows pipe, one attempt), default + explicit key files (incl. one passphrase prompt), password, keyboard-interactive — one authenticated connection shared with SFTP/SCP. System: whatever OpenSSH agent/keys/`known_hosts` provide. No credential storage in either. |
| Telnet | yes | Built-in incremental RFC 854 client (NAWS/TTYPE/ECHO/SGA negotiation, plaintext warning shown). |
| Raw TCP | yes | Bounded socket transport, selectable text encoding (UTF-8 by default), plaintext warning. |
| Shell | yes | Local PTY (`zsh`/`sh`, `powershell.exe`/`cmd.exe`) — center tabs plus one dedicated bottom shell. |
| Serial | partial | `serialport` with configurable data bits (5-8), stop bits (1-2), parity (none/even/odd), flow (none/RTS-CTS/XON-XOFF), standard bauds, device refresh; defaults 8-N-1. Real hardware untested. |
| tmux integration | partial | macOS only: attach (`attach-session -t =name`) or create-or-attach (`new-session -A -s name`) from fixed trusted binary paths; closing detaches the client only. Workspace restore is attach-only (never creates). No control mode or server management. |
| X/Y/ZMODEM, Kermit | partial | Tool → Modem Transfer…: manual X/Y/ZMODEM, one file ≤ 8 MiB on an eligible 8-bit terminal. **Automatic SSH ZMODEM**: detects `rz`/`lrz` and `sz`/`lsz` without typing a command, then waits for a file drop or picker action. Streams batches up to 4,096 files, each ≤ 4 GiB minus one byte, with no aggregate byte cap. Supports safe ASCII names, cancel, CRC-verified resume, and local conflict policies. On Windows use Built-in SSH, not System OpenSSH/ConPTY. No directory transfers via ZMODEM, persisted default download folder, or Kermit. See [transfer policies](#zmodem-conflict-policies). |

## Forwarding / proxy

| Feature | Status | Notes |
| --- | --- | --- |
| Direct/local port forwarding | available | `ssh -N -L` loopback-bound only (`127.0.0.1` bind fixed), `ssh_config` bypassed (`-F none`), no non-localhost binds; start/stop on a real terminal tab. |
| Reverse/remote forwarding (`-R`) | partial | `ssh -N -R` with 127.0.0.1 server-side bind *request*; sshd `GatewayPorts` policy may override the bind — documented, trusted servers only. |
| Dynamic forwarding (`-D`) | partial | `ssh -N -D` SOCKS bind on 127.0.0.1; no separate proxy-config UI. |
| HTTP / SOCKS5 proxy | no | — |
| Jump server proxy | partial | Single structured `-J` hop on SSH tabs (validated host/user/port), carried into that tab's SFTP browser, persisted in profiles/workspaces; no multi-hop chains or ProxyCommand. |

## File transfer

| Feature | Status | Notes |
| --- | --- | --- |
| Integrated SFTP | partial | Graphical SFTP v3 browser uses the built-in SSH connection or a separate `ssh -s sftp` process in System OpenSSH mode. Lists, navigates, downloads/uploads single files, and supports mkdir, touch, no-overwrite rename, and confirmed single-file/empty-folder deletion. **Drag-and-drop upload** on an SSH pane or Remote Filer streams regular files and directory trees, including empty folders. Requires native confirmation; lands in the matching Filer directory or the SFTP login directory, not a guessed shell cwd. No file overwrite or symlink traversal. Up to 256 drop roots, 4,096 entries, 32 levels, and just under 4 GiB aggregate. Also an interactive `sftp` CLI tab. Missing: recursive download/delete, chmod, multi-select and SFTP resume. Listings capped at 500. A separate bottom Transfer dock tracks drops and single-file picker operations (cancelable wire stage, bounded in-memory history, no queue). |
| SCP client | partial | Single-file legacy SCP up/download pinned to a live SSH/SFTP tab (same authenticated connection under the built-in client); absolute ASCII remote paths only; downloads validate the full bounded payload before an exclusive local `wx` create; uploads warn about remote overwrite; 64 MiB cap, one transfer per window. No recursion, timestamps/metadata, rename, or arbitrary remote paths (no `..`, globs, tildes, metacharacters). |
| Integrated local file manager | partial | Local Filer: folder picker + directory-first browse (500 cap) plus current-directory mkdir, exclusive empty-file create, exclusive file copy, and move-to-Trash for a file or *empty* folder (native confirm, symlinks refused). Missing: rename/move, recursive ops, file open/launch, cut/paste, multi-select. |

### ZMODEM conflict policies

For downloads Harbor supports Skip (default), Overwrite, Overwrite if
newer, Overwrite if newer and larger, Append, Resume, and Rename. A
download is staged and published only when complete. Resume reuses a
previously interrupted download in the same folder only after the peer
confirms its CRC prefix; it does not treat an ordinary visible file as
a partial download.

For uploads the native picker passes the policy as ZMODEM management
flags. The receiver can override them. The [WindTerm reference][zmodem-ref]
describes a conjunction ("newer and longer"); the `lrzsz` `ZMNEWL` flag
actually means "newer or longer." The upload picker labels it accordingly.
CRC-verified upload resume also depends on the receiver: some `lrz`
builds with an LP64 CRC comparison issue resend from offset zero.
Dropping directly onto a waiting `rz` offer uses the default Skip request.

[zmodem-ref]: https://kingtoolbox.github.io/2021/05/27/modem-zmodem/

## Sessions & profiles

| Feature | Status | Notes |
| --- | --- | --- |
| Session dialog / session tree | partial | Modal New Session + saved-profile dock list (localStorage metadata only, no secrets); no tree. |
| Rename / duplicate session | partial | Rename = display name only (endpoint unchanged); duplicate = explicit click, same validated request, tunnels excluded. |
| Restore sessions & layouts on restart | partial | Explicit Save/Restore Workspace: whitelisted descriptors + split/prefs in localStorage (≤15 tabs, ≤16 KiB, versioned); restore is manual, refuses while tabs are open, starts remotes on confirm (a spawned tab may still be connecting). No auto-reopen, no output/credential restore. |
| Open specific sessions on startup | partial | One local bottom shell starts automatically; saved workspaces restore only via explicit action — no remote auto-start. |
| Send Text trigger | partial | One manually armed literal matcher per tab (RAM only, ≤60s): fires a bounded reply on pattern match, next line break, or next OSC 133 ;B shell-prompt marker — never guessed from `$`/`>`. Refuses to coexist with a Sender job, Account arm, Sync membership, or read-only tab; payload and pattern are cleared before the single write. No persistence, autostart, rearm, or regexp. |
| Session logging | partial | Manual per-session output log plus optional app-run auto-logging (native folder grant, future sessions only, never persisted): exclusive files, output-only after enable, 16 MiB cap, no structured formats. |
| OneKeys | partial | OneKey Manager (SSH + Account + Sessions pages, read-only until the footer lock is clicked): SSH presets apply an optional username, a per-OS identity *file path* (`ssh -i` + `IdentitiesOnly`, inherited by that tab's SFTP browser/SCP), and — for the built-in SSH client only — a saved password and keyboard-interactive challenge/response rules stored OS-encrypted in `onekeys.v1.json` and auto-answered on exact prompt matches with manual-prompt fallback; Account presets arm a once-through literal prompt→reply matcher on tcp/telnet/serial with per-connection masked replies. Bindings key off the saved profile, protocol, destination and SSH jump endpoint; editing any endpoint field detaches a credential-carrying preset. No stored key bytes/replies, no Master Password, Expect scripting, or autofill into system OpenSSH. The separate app screen lock does not unlock or supply SSH credentials. |

## Workbench UI

| Feature | Status | Notes |
| --- | --- | --- |
| Tabbed sessions | yes | Up to 16, plus one dedicated bottom shell. |
| Split views | partial | One secondary pane — side-by-side or stacked (menu or Shift+select); direction persisted in workspaces. No grid/nested splits. |
| Explorer pane | yes | Open center sessions with state icons, filter, select. |
| Shell pane | yes | Dedicated bottom shell dock; local sessions may pick a shell from a fixed list (zsh/bash/sh on macOS, PowerShell/cmd on Windows — built-in paths only, no arbitrary binaries). |
| Sender / command sender | partial | Multiline editor to the captured Sender target only: all-at-once, line-by-line, or character-by-character pacing (bounded units/interval/duration, one active job per window, explicit Send/Cancel, snapshot target; a staged paste draft pins its original target until cleared or replaced). Strict backslash escapes optional; suggestions cover system-scoped Quick Commands plus opt-in in-memory history only — no terminal-wide completion, no broadcast/macros. Schedule… arms one trusted delayed job per window (exact pinned target + payload preview, 1–100 rounds, 24h cap, same Cancel/status line) — never persisted, stopped by close/exit, Local Mode, lock, transfer prep, or Sync join. |
| Quick Bar | partial | Status-strip-anchored command bar (shown by default, options menu ▸ Quick Commands…/Hide Quick Bar) plus Quick Commands manager (680×440, group row, command list + editor, Type select Send/Send Literal ±Enter, display prefs + Options popup with System scope and Duplicate Group, labeled commands with fixed safe glyphs, strict escapes, per-command system scope). Sends only to the captured live Sender target; control-code/enter payloads get an explicit review dialog. Bounded versioned localStorage. |
| Outline / bookmarks | partial | Manual cursor-line markers plus semantic command entries from OSC 133 shell-integration markers (A/B/C/D) on local/SSH/tmux tabs — requires the user's own shell config to emit markers; ≤100 entries, marker-pruned with scrollback; no prompt heuristics. |
| Search | partial | In-terminal buffer search (prev/next), open-tabs switcher, and Search → Search Online…: fixed-provider URL (Google/Bing/GitHub/Stack Overflow/Wikipedia/DuckDuckGo) opened in the default browser via `shell.openExternal`; explicit gesture-gated submit only, nothing persisted. No preview pane. |
| Focus Mode | yes | Hides side docks. |
| Command palette | partial | ⌘⇧P palette over a safe action subset (no destructive/input-sending actions) + ⌘⇧O open-tabs switcher filtering by title/endpoint; native `<dialog>` with wrap-around arrows. |
| Multilingual UI | out of scope — English only | Acceptance scope is English-only; no localization planned for this work. |
| Themes / color schemes / tab color | partial | Three built-in themes (Workbench Dark default, Harbor Light, Harbor Contrast) applied live to docks and all terminals; persisted in localStorage. Per-tab indicator colors from a fixed named palette (+Default) applied to tab and Explorer entry, persisted via workspace. No custom theme files or free-form colors. |
| Free Type / vim key modes | partial | Local Mode only: per-tab read-only browsing (arrows/j/k, PgUp/PgDn, Home/End, gg/G scroll; `i` resumes input, Alt+Shift+Enter toggles). Input/paste/sends are suspended; it is a browse mode, not full vim or WindTerm Free Type. |
| Sync input | partial | Four runtime-only channels (A–D) assigned per ready terminal; trusted keyboard events (incl. arrows) mirror to exact same-channel peers — keyboard only, no IME/paste/generated output. Per-tab banner with Leave Channel and Stop All; membership dies with the tab and is never persisted. |
| Paste dialog / select-to-copy / middle-click paste | partial | Edit→Paste… opens an editable review dialog backed by a single tightly-scoped clipboard read (own frame, 24 KiB UTF-8 bound, controls limited to CR/LF/TAB): EOL conversion, tab expansion, bracketed-paste wrap when the remote advertises it, and "Send Line by Line" staging into the Sender. Native xterm paste stays untouched for single-line printable text; multiline/control content routes to the dialog. |
| Time stamps / folding / delimiter highlight | no | — |
| Auto completion | no | — |
| Close tabs to the right | partial | Closes tabs after the active one with an explicit confirm and running-session warning; exited tabs dispose directly, running tabs go through the close IPC. |
| Window transparency | partial | View→Window Opacity offers fixed steps (100–50%); whole-window only, macOS/Windows, persisted per device. No per-pane transparency. |
| Mouse copy/paste/selection controls | partial | Opt-in prefs (Edit → Terminal Mouse…, all off by default): copy selection on left-drag release (focused-window + gesture gated `clipboard:copy-selection`), right/middle-click quick paste for single-line printable text (honors bracketed paste, never adds Enter; controls/multi-line fall back to the review dialog), hide pointer while typing. No free-type/right-click-menu emulation; remote mouse-tracking modes (tmux/vim) are never intercepted. Alt-click positioning remains xterm's own. |
| Screen lock | partial | Tool/status Lock Screen + Ctrl+Alt+L: opaque in-app cover, scrypt (N=2^17) master-password verifier in `screen-lock.v1.json` (never the password), set/change/unlock, 30-min idle + OS lock/suspend triggers, failed-attempt backoff, all privileged IPC gated while locked. App privacy only — no OS lock, no encryption of sessions/logs; the screen lock guards but never supplies OneKey credentials; sessions keep running. |
| Credential protection | yes by design | SSH OneKey presets may hold a saved password and keyboard-interactive challenge/response rules, OS-encrypted (safeStorage) in `onekeys.v1.json` behind the Manager's edit lock and auto-answered by the built-in client only — unrelated to the app screen lock. Otherwise no credentials stored: System SSH delegates auth to OpenSSH prompts in the terminal; Built-in SSH prompts in-window for password/passphrase/keyboard-interactive once per connection, wipes buffers after use, and stores only host-key fingerprints in its own trust store (separate from `known_hosts`). |

## Terminal emulation

| Feature | Status | Notes |
| --- | --- | --- |
| xterm / xterm-256color | partial | @xterm/xterm 6; Unicode/emoji/truecolor/mouse as xterm.js provides. Session-selectable TERM name (xterm-256color/xterm/vt100/vt220/vt340/vt420/vt520 — the env var / Telnet TTYPE, not alternate emulators) plus bidirectional charsets (UTF-8 plus latin-1, Windows-1252, GB18030, Shift-JIS, Big5, EUC-KR) on PTY and byte transports; UTF-8-only where ConPTY or SFTP rules require it. |
| Auto wrap | yes | xterm.js default. |
| vttest | untested | Not run; no Tektronix claim. |
| Powerline glyphs | partial | Renders if the system font has the glyphs; no bundled font. |

## Platforms

| Feature | Status | Notes |
| --- | --- | --- |
| Windows / macOS / Linux | partial | Packaged Windows x64 + macOS arm64 only; no Linux build. |

## Performance

| Feature | Status | Notes |
| --- | --- | --- |
| Dynamic memory compression / benchmarks | no | No comparable optimization or published numbers; honest single-stream SFTP (≤32 KiB chunks, one request in flight). |

*Items marked "partial", "no", or "untested" are gaps, not completed parity.
Full-window pixel matching, other dialog states, and Windows raster
comparison are not established.*
