# Desktop apps

am-i.exposed ships as a desktop app for Linux, Windows and macOS, built with [Tauri v2](https://v2.tauri.app). It is the same app as the website, running in the operating system's webview, with two differences:

- **A first-run window to choose the backend.** Nothing external is requested until a backend is chosen: an own node, Tor, or the public mempool.space (after an explicit risk acknowledgement). The choice is kept permanently and can be changed in Settings > Backend.
- **Requests go through Rust instead of the webview.** This removes the CORS and mixed-content limits of browsers (a node at `http://umbrel.local:3006/api` works without extra nginx config) and allows a SOCKS5 proxy for Tor.

## Install

Download the file for your system from the [latest release](https://github.com/Copexit/am-i-exposed/releases/latest):

| System | File |
|---|---|
| Linux | `.AppImage` (any distribution) or `.deb` (Debian, Ubuntu) |
| Windows | `.msi` or `-setup.exe` |
| macOS (Intel and Apple Silicon) | `.dmg` |

### Verify the download

Each release has a `SHA256SUMS` file and a build provenance attestation proving the files were built by this repository's GitHub Actions workflow from the tagged source:

```bash
sha256sum -c SHA256SUMS --ignore-missing
gh attestation verify <file> --repo Copexit/am-i-exposed
```

### First launch (unsigned binaries)

The binaries are not code-signed: signing requires a developer identity registered with Apple or Microsoft. The operating system warns on first launch:

- **macOS:** "cannot be opened" or "is damaged". Right-click the app > Open, or run `xattr -cr /Applications/am-i-exposed.app` once.
- **Windows:** SmartScreen "Windows protected your PC". Click "More info" > "Run anyway".
- **Linux (AppImage):** `chmod +x am-i-exposed_*.AppImage`, then run it.

## Backends

| Option | Who sees the lookups | Setup |
|---|---|---|
| Own node | Only your node | URL of the mempool API on your node, e.g. `http://umbrel.local:3006/api` |
| Tor | The onion service, without your IP address | A running Tor: the Tor service (`socks5h://127.0.0.1:9050`) or Tor Browser (`socks5h://127.0.0.1:9150`) |
| Public mempool.space | mempool.space, together with your IP address | None |

When a SOCKS5 proxy is set, every external request goes through it (backend and Observatory data); if the proxy is down, requests fail instead of going direct.

Self-hosted mempool instances backed by `romanz/electrs` (Umbrel's default) return less data than mempool.space: see [mempool-self-hosted-differences.md](./mempool-self-hosted-differences.md).

## Data on disk

Settings, the saved backend, the response cache and saved wallets live in the webview profile of the app (localStorage and IndexedDB), like on the website:

| System | Folder |
|---|---|
| Linux | `~/.local/share/exposed.ami.app/` |
| Windows | `%LOCALAPPDATA%\exposed.ami.app\` |
| macOS | `~/Library/WebKit/exposed.ami.app/` and `~/Library/Caches/exposed.ami.app/` |

Deleting the folder wipes everything. The app sends no telemetry, crash reports or update checks.

## Development

```bash
pnpm tauri dev      # runs `pnpm dev:desktop` (next dev with NEXT_PUBLIC_DESKTOP=1) in a native window
pnpm tauri build    # runs `pnpm build:desktop`, then bundles for the current OS
```

Linux needs the WebKitGTK development packages: `libwebkit2gtk-4.1-dev libappindicator3-dev librsvg2-dev patchelf`.

How it is wired:

- `NEXT_PUBLIC_DESKTOP=1` (set by `scripts/desktop.mjs`) is inlined at build time as `IS_NATIVE` (`src/lib/platform.ts`). The web build drops every native branch.
- `installNativeFetch()` replaces `window.fetch` once at startup: the app's own files load through the webview, every other http(s) origin goes through `@tauri-apps/plugin-http`. Before a backend is chosen, external origins are blocked, except the one being tested in the first-run window. Feature code never imports Tauri APIs directly.
- The Umbrel `/api/local-info` probe and Tor detection are skipped in native builds.
- `src-tauri/` holds the Rust shell (`src/lib.rs` registers the HTTP plugin), `tauri.conf.json` (version read from `package.json`) and `capabilities/default.json` (HTTP allowed to any URL, since the user picks the backend).
- The page CSP (`src/app/layout.tsx`) is the only CSP (`app.security.csp` is `null`); native builds add `ipc: http://ipc.localhost` for Tauri IPC.
- Videos (`out/media/`) are removed from native builds.

## Releases

`.github/workflows/apps.yml` runs on every `v*` tag: it creates a draft release, builds the bundles on Linux, Windows and macOS, uploads them, adds `SHA256SUMS` and provenance attestations, then publishes the release. A manual run (`workflow_dispatch`) builds the bundles as workflow artifacts without a release.
