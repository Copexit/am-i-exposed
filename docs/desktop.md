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

Each release has a `SHA256SUMS` file signed with the Copexit release key (`SHA256SUMS.asc`) and a build provenance attestation proving the files were built by this repository's GitHub Actions workflow from the tagged source:

```bash
gpg --verify SHA256SUMS.asc SHA256SUMS
sha256sum -c SHA256SUMS --ignore-missing
gh attestation verify <file> --repo Copexit/am-i-exposed
```

Importing the key and checking its fingerprint: [SIGNING.md](../SIGNING.md).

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

The Observatory asks each provider directly (no `coinjoin-stats` worker in between): clearnet first, and the RoboSats coordinators that only have an onion address through the SOCKS5 proxy (without one they show as "Tor only"). Nostr order books (WebSocket relays, aggregated by the worker) and HodlHodl (its Cloudflare front answers 403 to clients without a browser User-Agent) still come through the worker.

## Links, clipboard, printing

- **Links:** `am-i-exposed://tx/<txid>` and `am-i-exposed://address/<address>` open a scan (validated; a testnet or signet address switches network or explains the mismatch, as when typed). The installers register the scheme (deb, rpm, msi, nsis, macOS bundle, Android manifest); the AppImage registers it at launch. A second launch hands the link to the running window.
- **`bitcoin:` links (off by default):** Settings, "Open bitcoin: payment links", opens a payment link as a check of the address before paying. Never registered at install.
  - Linux: writes `~/.local/share/applications/am-i-exposed-handler.desktop` and makes it the default with `xdg-mime`; off removes the association, so another installed wallet takes over again.
  - Windows: the per-user key `HKCU\Software\Classes\bitcoin`; off deletes it only while it points to this app, so a machine-wide wallet registration applies again. A wallet's own per-user registration overwritten by the switch must be picked again.
  - macOS: not offered. URL schemes come from the bundle's `Info.plist` at install time, and declaring `bitcoin:` there would register it silently.
  - Android: an `activity-alias` with the `bitcoin:` intent filter, declared disabled in the manifest and enabled by the switch (`PackageManager.setComponentEnabledSetting`); Android then asks which app opens the link, or keeps the default.
- **Clipboard:** the app writes the clipboard and never reads it (no paste on focus or start). Optional setting: clear it 60 s after copying an address, txid or xpub, only if it still holds that copy. Desktop compares the text in Rust (never returned to the page); Android compares the clip's timestamp without reading the clip, and waits until the app is in front again if the 60 s end in the background (Android blocks background clipboard access).
- **Print / Save as PDF** (result Share menu, desktop): a print stylesheet keeps the report only (no sidebar, toolbar, status bar, actions or analyst workspace) in the light palette. Linux (WebKitGTK): the GTK print dialog, "Print to File" writes a PDF. Windows (WebView2): the Edge print preview, printer "Microsoft Print to PDF" or "Save as PDF". macOS: Tauri routes `window.print()` to the native print panel (PDF menu, bottom left); this needs the `core:webview:allow-print` permission (`capabilities/desktop.json`).

## Data on disk

Saved wallets, bookmarks (with labels), scan history, saved graphs, the wallet lock vault and the response cache live in an encrypted SQLite database (SQLCipher, `store.db` in the app data folder, `src-tauri/src/store.rs`). Its key is 32 random bytes kept in the OS keychain (macOS Keychain, Windows Credential Manager, Linux Secret Service); with "Lock the app" on, or on Linux without Secret Service, a passphrase (Argon2id, salt in `store.salt`) replaces the keychain entry. Android keeps the key wrapped by an Android Keystore key, which needs fingerprint, face or the screen lock while the app lock is on. Data from older versions moves into the store once, at the first start, and the plain copies are deleted. Settings and the saved backend stay in the webview profile (localStorage), since they are needed before unlock:

| System | Folder |
|---|---|
| Linux | `~/.local/share/exposed.ami.app/` |
| Windows | `%LOCALAPPDATA%\exposed.ami.app\` |
| macOS | `~/Library/WebKit/exposed.ami.app/` and `~/Library/Caches/exposed.ami.app/` |

Settings > Wipe all data deletes the store, its keychain entry or Keystore key, the webview storage and caches, then restarts at the first-run window. Deleting the folder also wipes everything (the keychain entry `am-i-exposed / store-key` stays behind). The app sends no telemetry, crash reports or update checks.

## Development

```bash
pnpm tauri dev      # runs `pnpm dev:desktop` (next dev with NEXT_PUBLIC_DESKTOP=1) in a native window
pnpm tauri build    # runs `pnpm build:desktop`, then bundles for the current OS
```

Linux needs the WebKitGTK development packages: `libwebkit2gtk-4.1-dev libappindicator3-dev librsvg2-dev patchelf`.

How it is wired:

- `NEXT_PUBLIC_DESKTOP=1` (set by `scripts/desktop.mjs`) is inlined at build time. Turbopack folds the check only inside one module, so every module declares its own `const IS_NATIVE = process.env.NEXT_PUBLIC_DESKTOP === "1"` (and `IS_MOBILE_APP`) instead of importing it from `src/lib/platform.ts` (an ESLint rule enforces this); the web build then drops the native branches.
- `installNativeFetch()` replaces `window.fetch` once at startup: the app's own files load through the webview, every other http(s) origin goes through the app's `http_fetch` command (`src-tauri/src/http.rs`): one reqwest client per proxy setting kept for the whole session (keep-alive, HTTP/2, gzip), one IPC round trip per request with the response in one binary message, no cookie jar and no `Origin` header. Before a backend is chosen, external origins are blocked, except the one being tested in the first-run window. Feature code never imports Tauri APIs directly.
- The Umbrel `/api/local-info` probe and Tor detection are skipped in native builds.
- `src-tauri/` holds the Rust shell (`src/lib.rs`, `src/http.rs` for external requests), `tauri.conf.json` (version read from `package.json`) and the capabilities (below).
- **CSP:** the website's CSP is the meta tag in `src/app/layout.tsx`; native builds have none and use `app.security.csp` in `tauri.conf.json`, sent as a header with every page. `script-src 'self'` without `'unsafe-inline'`: Tauri hashes each inline script of every exported page at compile time (Next.js bootstrap and RSC payload scripts, the theme and prepaint scripts) and adds the hashes to the header, so only those run. `connect-src 'self' ipc: http://ipc.localhost`: every external request goes through `http_fetch` in Rust, so the webview itself reaches nothing outside the app. `style-src` keeps `'unsafe-inline'` (React style attributes in the prerendered HTML) and is excluded from Tauri's changes (`dangerousDisableAssetCspModification: ["style-src"]`): a nonce or hash there would turn `'unsafe-inline'` off. `devCsp` (for `pnpm tauri dev`) allows inline scripts, eval and the dev server's websocket for Next.js dev mode. The native e2e (`e2e/native`) serves every page with this CSP, hashes computed as Tauri does, and fails on any violation.
- **Capabilities** (`src-tauri/capabilities/`, all for the `main` window): `default.json` (every platform), `desktop.json`, `android.json`, each permission listed with its reason in the file's description. No plugin `default` sets: the few core commands the app calls are granted one by one (`core:default` also granted window getters, path, image, tray and the devtools toggle, none of them used). App commands are in the app manifest (`src-tauri/build.rs`), so each one needs a permission: `src/lib/__tests__/tauri-acl.test.ts` checks that `generate_handler!`, the manifest and the capabilities list the same commands. The opener opens `http(s)` URLs only; fs writes only to a path picked in the save dialog (the dialog adds it to the fs scope). `withGlobalTauri` is off and release builds have no devtools (tauri's `devtools` feature is not enabled). The Rust side logs nothing (no log plugin, no `println!` of URLs).
- **Tests:** `pnpm build:desktop && mv out out-native && pnpm test:e2e --project=native` runs the native UI with mocked IPC (`e2e/native/tauri-mock.ts`: `http_fetch` answered from the web e2e fixtures, `store_*` in memory, entity and Boltzmann commands). `cd src-tauri && cargo test` for the Rust side. The real binary runs under tauri-driver in `.github/workflows/native-smoke.yml` (Linux, Xvfb; not runnable without a display).
- Videos (`out/media/`) are removed from native builds.
- Embedded assets are not brotli-compressed (tauri's `compression` feature is off): they are served as static slices with no per-request decoding, which saved 45-95 ms per launch for the core entity index alone. The bundles compress the binary anyway; on Android the release APK deflates the Rust library (`jniLibs.useLegacyPackaging`).

## Releases

`.github/workflows/apps.yml` runs on every `v*` tag: it creates a draft release with notes from `CHANGELOG.md`, builds the bundles on Linux, Windows and macOS and the Android APK, uploads them, adds `SHA256SUMS`, its PGP signature and provenance attestations, then publishes the release. A `vX.Y.Z-rc.N` tag does the same but leaves a draft pre-release for testing. A manual run (`workflow_dispatch`) builds the bundles as workflow artifacts without a release. The full process, key setup included: [SIGNING.md](../SIGNING.md).

## Updates

Opt-in (asked once after the first successful scan, Settings > Check for updates). Off, the app never contacts GitHub. On, it fetches `latest.json` from the latest release at startup and every 24 h, through the configured SOCKS proxy. Desktop (NSIS, MSI, .app, AppImage) updates in one click with `tauri-plugin-updater`, which checks the bundle's minisign signature against `plugins.updater.pubkey` in `src-tauri/tauri.conf.json`; a `.deb` install gets a link to the release page; Android downloads the APK, checks its SHA-256 against `SHA256SUMS` and opens the system installer (hidden when a store installed the app). Release candidates are never offered.

- **Maintainer setup:** a dedicated updater key, made once with `pnpm tauri signer generate -w am-i-exposed-updater.key`. Put its public key (the `.pub` file content) in `plugins.updater.pubkey`, replacing the `TODO-UPDATER-PUBKEY` placeholder: while the placeholder is there the apps offer no update check. Add the repository secrets `TAURI_SIGNING_PRIVATE_KEY` (the private key file content) and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`, and keep an offline copy of the key: apps already installed accept only updates signed with it.
- **Release side:** with the secrets set, `apps.yml` builds the updater `.sig` files, verifies every one against the public key (`scripts/latest-json.mjs verify`) and, for a final release only, uploads `latest.json` last. Without the secrets the run warns and publishes no `latest.json`.

## Android

The same app builds as an APK (`src-tauri/gen/android`, committed; Tauri regenerates only the ignored parts). Below the `sm` breakpoint the shell switches to a bottom tab bar and an app bar with an Up arrow; the Tor option teaches Orbot (official sources only, see `ORBOT_LINKS` in `BackendSetup.tsx`).

- **Build locally:** Android SDK, NDK 28, Java 21 and the Rust Android targets, then
  `ANDROID_HOME=~/Android/sdk NDK_HOME=~/Android/sdk/ndk/28.2.13676358 pnpm tauri android build --debug --target aarch64 --apk`.
  The APK is in `src-tauri/gen/android/app/build/outputs/apk/universal/debug/`. Install with `adb install -r <apk>`.
- **Privacy:** Android backups are off (`allowBackup="false"` and data extraction rules excluding everything), so history and saved wallets never reach a cloud backup or a device transfer. Camera permission is asked only when the QR scanner opens.
- **QR scanner:** the native scanner (`tauri-plugin-barcode-scanner`, camera preview under the transparent webview, which draws the frame and Cancel). It returns one code per scan, so an animated BC-UR or BBQr code hands over to the webview scanner (zxing) after the first part, keeping that part. Desktop and the website keep the zxing scanner.
- **Release signing:** the `android` job in `apps.yml` signs the universal APK with a dedicated release keystore held in four repository secrets: `ANDROID_KEYSTORE_BASE64` (the `.jks` file, base64), `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD`. Create it once with
  `keytool -genkeypair -v -keystore release.jks -alias am-i-exposed -keyalg RSA -keysize 4096 -validity 36500 -dname "CN=Copexit"`
  then add the secrets (`base64 -w0 release.jks | gh secret set ANDROID_KEYSTORE_BASE64 --repo Copexit/am-i-exposed`, and `gh secret set` for the other three)
  and keep an offline copy: every later update must be signed with the same key, or Android refuses to install it over the old version. Without the secrets the APK is built unsigned and kept only as a workflow artifact.
