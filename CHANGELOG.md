# Changelog

Notable changes to am-i.exposed (website, apps, CLI and Umbrel/Start9 packages).
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow the `vX.Y.Z` tags.
Each release's GitHub notes are built from its section here (`scripts/release-notes.mjs`).
Releases before 0.44.0 are listed only as tags: https://github.com/Copexit/am-i-exposed/tags

## [Unreleased]

## [0.44.0] - 2026-12-06

### Added

**am-i.exposed is now an app: Linux, Windows, macOS and Android.** The same privacy engine as the website, running on your device, with no browser in between, no server to trust, Tor built in, and your own node or Electrum server one tap away.

Private by default
- **Tor built in, on by default.** No Orbot, no Tor Browser, nothing to install: the app connects through its own Tor (Arti), and the public backend is reached at mempool.space's onion address. A progress screen shows the circuit being built, with a clearly labeled way to continue without Tor.
- **Your own server, any way you reach it.** One screen, two questions: which server (your own mempool, your own Electrum server, or mempool.space) and how to reach it (built-in Tor, Orbot or external Tor, or direct). `.onion` addresses always go through Tor; home-network addresses go direct. A route diagram shows exactly who sees what.
- **Electrum backend.** Point the app at electrs or Fulcrum, on your Umbrel, Start9 or anywhere, no mempool instance needed. Tested against real servers: the same grades, scores and findings as mempool.space on every documented example, wallet audits included.
- **Encrypted storage and app lock.** Recent scans, bookmarks and watched wallets live in an encrypted database (SQLCipher), unlocked by fingerprint, face or screen lock on Android and by the system keyring or a passphrase on desktop. One switch wipes everything.
- **Privacy screen (Android)**: hides the app in recent apps and blocks screenshots. **Clipboard clearing**: an address, txid or xpub copied from the app is cleared after 60 s unless something else was copied since.
- Nothing is requested from any server until a backend is chosen, and there is no telemetry of any kind.

Faster and deeper
- **Native Boltzmann.** The Link Probability Matrix is computed in multi-threaded Rust: a 9x9 CoinJoin in about 0.2 s, 10x10 in about 2 s, exact, on a phone too.
- **Entity data in the app.** Known-entity detection runs locally from compact data files that update separately, so the desktop package shrank from 92 MB to 12 MB.
- **CoinJoin Observatory without a middleman.** The apps query coordinator stats directly instead of through a relay.

Part of your system
- **Check before you pay.** Optionally open `bitcoin:` payment links in am-i.exposed first: the destination is checked (sanctions, reuse, history) before you continue to your wallet.
- **Watch a wallet.** Saved wallet scans can be watched for new activity, with system notifications. On desktop the watch keeps running in the tray and can start at login; on Android it checks whenever the app is opened.
- **Deep links** (`am-i-exposed://tx/...`, `am-i-exposed://address/...`), a native QR scanner, the system share sheet, haptic feedback and Android Back handling.
- **Its own window frame on desktop**: no system title bar; the app draws its own minimize, maximize and close buttons (Linux, Windows) or keeps the macOS traffic lights inside the window.
- **App shell made for each platform:** sidebar with Recent scans and Bookmarks, find in page, context menus on txids and addresses, save dialogs and window state on desktop; a bottom tab bar and drag-to-dismiss sheets on phones.

Verifiable
- Every app is built by CI from the tagged source and attached to the release with SHA256SUMS and build provenance attestations. PGP signing of SHA256SUMS starts with a later release.
- **Update available, one click to update.** Opt-in (asked once after the first scan, off until you say yes): the app checks for a new release, through Tor when Tor is on, and installs it in one click on Linux (AppImage), Windows and macOS, or downloads the APK and hands it to the Android installer; the .deb package gets a link to the new release. Every update is signature-checked before it is installed, and apps installed from a store are left to the store.
- Tip jar (Support), opened only by the user, with a dismissable reminder on the Scan screen now and then.

### Fixed
- Chainalysis has restricted its sanctions API to approved IP addresses: the Chainalysis check now says so instead of showing a connection error. The OFAC sanctions list check runs on the device as before.
- Graph: dragging a box on a touch screen no longer also pans the view.
- Graph: the first visit loads its example; toolbar buttons are larger on touch screens.
- Result Share and bookmark menus open on-screen on phones; Share menu items are labeled.
- The transaction flow band no longer overflows its card on phones.
- The fallback recommendation no longer points to findings "above"; block times are shown without seconds.
- Settings use one heading style for every section; Learn tabs are labeled on phones.
