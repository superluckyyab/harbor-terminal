# Harbor Terminal

An independent, minimal tabbed terminal for **macOS** and **Windows** with:

- Multiple terminal tabs (create, switch, close)
- Local interactive shell (system default shell per platform)
- Standard SSH via the operating system's own OpenSSH client
- Separate native packages per platform (ZIP artifacts)

Harbor Terminal is an original implementation. It is **not** a fork,
repackaging, or derivative of WindTerm or any other terminal project, and it
does not include features beyond those listed above (no SFTP, file manager,
session manager, snippets, or synchronization).

## Security model

- Renderer runs fully sandboxed (`contextIsolation`, `sandbox`, no Node
  integration); only a small typed IPC surface is exposed (session
  create/write/resize/close plus data/exit subscriptions).
- No new windows, no main-frame navigation, no permission requests, no remote
  URLs; all assets are packaged locally. CSP is `default-src 'none'` with
  scripts limited to `self`; `style-src` additionally allows `'unsafe-inline'`
  because xterm.js injects dynamic inline styles for sizing — scripts remain
  strict with no inline exception.
- Session targets are strictly validated in the main process: hosts are DNS
  names or IP literals only (flag injection, whitespace, shell metacharacters
  and IPv6 zone IDs rejected), usernames match
  `[A-Za-z0-9_][A-Za-z0-9_.-]*`, ports are decimal 1–65535.
- SSH is spawned as `ssh -p <port> [-l <user>] -- <host>` — an argument array,
  never a shell string — using the system client (`/usr/bin/ssh` on macOS,
  `%SystemRoot%\System32\OpenSSH\ssh.exe` on Windows; a clear error is shown
  when the Windows optional OpenSSH Client feature is not installed). No
  credentials are stored and no host-key verification is overridden.
- Local shell: `/bin/zsh` (fallback `/bin/sh`) on macOS; Windows PowerShell
  (fallback `cmd.exe`) on Windows.

## Build

Requires Node.js **24.22.3** (the version used in CI).

```sh
npm ci
npm test          # pure session-descriptor unit tests (node --test)
npm run bundle    # esbuild renderer bundle (bundle.js + bundle.css)
npm run dist      # electron-builder ZIP for the current platform
```

Output lands in `dist/`:

- macOS: `dist/Harbor Terminal-<version>-arm64-mac.zip`
- Windows: `dist/Harbor Terminal-<version>-win.zip` (built on Windows runners)

## Signing

Packages are **unsigned / ad-hoc signed**: no developer certificates and no
notarization. On macOS Apple Silicon, Electron applies ad-hoc signing which is
sufficient to launch locally; unsigned builds will trigger Gatekeeper
warnings (right-click → Open, or `xattr -dr com.apple.quarantine`).

## CI

`.github/workflows/build.yml` is `workflow_dispatch`-only (deliberate manual
trigger). It runs `npm ci`, tests, bundling, and `electron-builder` on native
runners (`windows-2025` x64, `macos-15` arm64) and uploads only the ZIP
artifacts. No publishing, no secrets required.

## License

MIT
