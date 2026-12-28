# WindTerm runtime observations (live AX inspection)

Observed directly against a running WindTerm instance via macOS Accessibility
(AX) queries — **not** a code or asset inspection, and **not** a pixel capture
(screen-recording permission was denied, so no screenshot comparison exists).
This page records exactly what was seen; Harbor Terminal borrows the
observable interaction shape only.

## Transfer UI reference

The official [ZMODEM demos](https://kingtoolbox.github.io/2021/05/27/modem-zmodem/)
show an in-terminal progress strip, centered progress text, and a Cancel
button on the right. Sampling the painted blue fill at an unobstructed
column gives `#028efc` to `#007adb` in upload frame 42 and `#028dfc` to
`#0079d9` in download frame 42 (zero-based indices in the multi-file GIFs).
Both samples span 36 raster rows. The old [SFTP upload demo](https://kingtoolbox.github.io/2020/06/21/transfer-upload/)
shows a separate Transfer dock; its blue fill spans 18 raster rows in
frame 16. These demos are not matched 2.7.0 renders at a known device scale.

Harbor's ZMODEM progress is scoped to the requesting terminal pane, above
its bottom edge, with a blue fill and a Cancel button. Harbor's separate
SFTP Transfer dock follows the reference structure: full-width bottom dock,
cyan header marker, per-job direction and metadata, and a blue progress
track. Frame 16 at x=188 paints #028cf9 to #007bdc in rows 1108–1125; this
is a published historical frame, not a 2.7.0 capture at a verified display
scale. Native pickers, font rasterization, and other child windows have not
been pixel-matched. The dock shows just one job or its result. The current macOS session could not
capture live WindTerm window pixels, so the public frames are a visual
reference, not whole-window acceptance.

## New Session dialog

- Invoked via AXPress on `Session → New Session`. Opens a modal dialog
  whose default protocol is **SSH**. The menu advertises `Meta+N`.
- A horizontal radio group, in this exact observed order:
  `Shell, SSH, Telnet, Tcp, Serial`.
- Footer buttons: **Connect** and **Cancel**. `Escape` closes the dialog
  without connecting.
- Other fields observed: Host, Port, **Label**, **Group**, Description,
  terminal type/platform, encoding. Label/Group/Description are implemented
  as Harbor profile/tab metadata (Label = client-side tab title override,
  Group = single-level saved-profile grouping, Description = saved-profile
  note). Terminal type/platform and encoding remain unimplemented.

## Observed menu accelerators

| Menu | Item | Shortcut |
|---|---|---|
| Session | New Session | Meta+N |
| Session | Close View | Meta+Shift+W |
| View | Command Palette… | Alt+; |
| Mode | Focus Mode | Alt+Return |
| Tool | Tunnels… | Meta+Shift+U |
| Search | Find… | Meta+F |
| Search | Next | Alt+F3 |
| Search | Previous | Alt+Shift+F3 |

("Meta" is Command on macOS.)

## Harbor Terminal mapping (implemented)

- Same radio order in a `radiogroup`, plus Harbor's existing `SFTP` and
  `tmux` choices in a "More" row.
- Footer `Connect`/`Cancel`; `Escape` and the × button cancel without
  spawning. Opening the dialog defaults to SSH and focuses the Host field.
- Added aliases: ⌘/Ctrl+N New Session, ⌘/Ctrl+Shift+U Tunnels, ⌥⏎ Focus
  Mode, ⌥; Command Palette, ⌥F3 Find Next, ⌥⇧F3 Find Previous. Existing
  Harbor shortcuts (⌘F, ⌘⇧P, ⌘⇧O) are retained.
- SSH sessions offer a client choice on the Connection tab: **Built-in**
  (default; an embedded SSH byte channel carrying the shell plus same
  connection SFTP/SCP, with password, public key, agent, and
  keyboard-interactive prompts shown as dialogs) or **System OpenSSH**
  (previous behavior — spawns the platform `ssh` client inside the
  terminal). The built-in client keeps an independent host-key store
  (`userData/ssh-hosts.v1`, first-contact confirm) and does not read
  OpenSSH configuration, known_hosts, or aliases — pick System OpenSSH for
  those.
- No "Close View" accelerator: WindTerm's ⌘⇧W semantics (close a docked view
  vs. the window) don't map cleanly to Harbor's tab model; not added rather
  than guessed.

## Screenshot-based layout alignment

The dark workbench chrome (dock widths, row heights, separators, tint colors,
compact 9px Menlo text, icon-only context controls, in-flow disconnect
banner, status strip) is aligned to a **supplied historical 1024×566
screenshot** — not to newer live pixels. Native window
chrome (traffic lights on macOS, native frame on Windows), terminal
text/cursor rendering, and states/OS combinations not present in the
reference still differ; no pixel-equality claim is made.

## Limitations

- Accessibility tree verified; **no live raster capture** (screen
  recording denied).
- Exact running WindTerm version **not verified** — installed-bundle plist
  metadata reads 2.6.0 but the live runtime version was not confirmed and is
  not inferred.
- Dialog field set implemented: Host, Port, Label (tab-title override,
  client-only), Group + Description (saved-profile metadata — deliberately
  not serialized into workspaces). Residual observed-but-unimplemented:
  terminal type/platform and encoding.
- No hostnames, session titles, captures, or user data were read or retained.

## OneKeys (Tool > OneKeys…)

- **SSH OneKey**: optional preset username (overrides the manual User field
  when nonempty) and an optional identity *file path* per client OS
  (Linux/macOS/Windows rows) chosen via a native picker — validated as a
  literal absolute path (`-i` + `IdentitiesOnly=yes`) and inherited by that
  tab's SFTP drop uploads and SCP transfers. Key bytes are never persisted;
  the built-in client reads the selected key only to authenticate. With
  the built-in SSH client a preset can
  also hold a saved password (a switch plus a masked field; the eye reveals
  the stored value only on a user gesture) and a Keyboard Interactive
  challenge/response table — responses are encrypted by the OS credential
  store (safeStorage) in `onekeys.v1.json` and auto-answered on exact
  prompt-text matches, with fallback to the interactive prompt when a
  preset misses or the server repeats a challenge. The Manager opens
  read-only; clicking the lock enables editing, and everything stays
  draft-only until OK. System OpenSSH sessions get only the username and
  identity path — no password autofill, no Master Password, no Expect
  scripting.
- **Account OneKey**: for tcp/telnet/serial only — a sequential list of
  literal (case-sensitive, non-regex) prompt patterns. On connect, a nested
  dialog collects the replies once; a bounded matcher fires each reply when
  its pattern appears in the incoming stream (once-through, ≤45 s, discards
  the matched chunk's tail). Replies live in memory only and are cleared on
  stop/exit/close — they are never persisted, but terminal output/session
  logging can still capture echoes on plaintext sessions.
- **Bindings**: the Manager's Sessions page assigns one compatible OneKey
  per exact `[profile name, protocol, host, port, path, jumpHost, jumpPort]`
  fingerprint (`path` serial-only, `jumpHost`/`jumpPort` SSH-only) — an
  edited profile detaches rather than migrating the assignment, and editing
  host/port/device/jump in New Session drops an auto-applied binding so it
  cannot follow the endpoint. SSH OneKeys may be shared by independent SSH
  and serial bindings. On serial, the selected id only preselects a saved
  password after a password prompt; every send still needs user confirmation.
  The New Session dropdown selects for the next connection only.
- Session/Recent metadata storage: `userData/sessions.v1.json` — an
  independent atomic file (0o600 temporary file + rename, bounded size and
  entry counts, strict v1 shape) beside but never merged into the OneKey
  vault. Profiles contain only protocol/endpoint fields plus label, group,
  and description; Recent rows contain only title, endpoint, and an optional
  OneKey entry id reference. Passwords, private keys, challenge responses,
  terminal output, and Account replies are schema-excluded. The first launch
  imports legacy `harbor.profiles` / `harbor.recentSessions` localStorage
  only while this file is absent; once even an empty file exists, deletions
  are authoritative and legacy entries cannot resurrect.
- Storage: `userData/onekeys.v1.json` — one atomic file written via a
  0o600 temp + rename, combining sanitized metadata (≤40 entries, names
  ≤64, ≤8 rules/entry, 64 KiB serialized bound) with safeStorage-encrypted
  password/response rows keyed by entry id, so a failed save can never
  commit mismatched metadata. Revision/ownership checks run before and
  after every crypto call (nonblocking `safeStorage` async API — on an
  unsigned macOS build the first save can surface a system Keychain
  authorization prompt, which is conditional OS consent, not app UI).
  Electron 45 stores the OS key under service `harbor-terminal Safe
  Storage`, account `harbor-terminal Key`; its upstream migration can copy
  an older unsuffixed account to that name and then remove the old item.
  The macOS packaged smoke uses Chromium's in-memory `--use-mock-keychain`
  test double because a headless runner cannot approve the GUI prompt; this
  still validates the async encryption/decryption and vault logic, not
  production signing, real Keychain storage, or ACL behavior. The legacy
  `harbor.onekeys.v1` localStorage
  copy is dropped on the first successful save. No reply, key, or
  plaintext credential material is ever persisted.
- At a 1180×760 Harbor viewport the 704×657 Manager and 640×636 New
  Session were shaped against macOS Accessibility measurements of the
  sampled regions (dialog, tables, field rows) — rendered at a different
  scale, no pixel-equality claim. At 640×400 both dialogs fit with inner
  scrolling. Dark
  palette samples were taken from older public references, including the
  [official SSH OneKey demo](https://kingtoolbox.github.io/2023/06/07/onekey_ssh_onekey/);
  Screen Recording was unavailable for WindTerm, so this does not
  establish pixel equality.
- Dock edges: thin separators resize the left sidebar, its Explorer and
  Session/Outline/Agent groups, and the Shell/Sender dock — pointer drag, keyboard
  ±8px / Home / End, Enter or double-click reset, persisted pixel sizes;
  the bottom dock keeps a 112px minimum and its resize limit normally
  reserves 124px for the workbench (180px with the ZMODEM bar).
  Font zoom follows the installed WindTerm keymap: Cmd/Ctrl +/-/0 (mac
  also accepts Ctrl); a single 6–32px size applies to every pane and is
  persisted — not measured against any live WindTerm build. The default is
  15px. Upgrades keep a saved size; zoom reset restores the default.
  As of dev.15 the larger chrome and separate Quick Bar/status rows
  intentionally trade some of the historical compact geometry for
  readability.
- Quick Commands / Sync Input shapes follow older public WindTerm frames
  (quickbar_commands-2.png, sync_input_join_channels-2.png): group list +
  right-hand editor, per-pane channel banner. Scope differences are
  deliberate: single-target sends only, strict escape set, keyboard-only
  mirroring via xterm onKey, no remote-system guessing.
- Terminal settings: shared `src/core/terminal/settings.cjs` is the single source
  for TERM choices (xterm-256color/xterm/vt100/vt220/vt340/vt420/vt520 —
  names only, not emulators) and encoding (utf8 + six legacy charsets via
  iconv-lite). `resolveSession` validates centrally; ConPTY/SFTP/tunnel are
  UTF-8-only by rule.
- GitHub Releases packages the Windows x64 ZIP after startup checks. macOS
  packages can still be built locally, but are not part of the CI release
  pipeline. Local macOS ZIPs have no Developer ID signing or Apple notarization.
