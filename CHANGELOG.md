# Changelog

Notable changes to am-i.exposed (website, apps, CLI and Umbrel/Start9 packages).
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow the `vX.Y.Z` tags.
Each release's GitHub notes are built from its section here (`scripts/release-notes.mjs`).
Releases before 0.44.0 are listed only as tags: https://github.com/Copexit/am-i-exposed/tags

## [Unreleased]

## [0.48.0] - 2026-12-17

### Added

- **Migrate to another wallet (Experimental).** A single-sig wallet can move every coin to another wallet of the user without tying the moves together: one transaction per coin (coins on one address go together), no change, to the destination's change addresses, each at its own random height over 7 to 90 days (nLockTime = that height) with its own fee. Transactions are signed in waves (per row or as a batch of PSBT files) and broadcast in-app when their height comes, or held by a Broadcast Pool (desktop, Electrum backend). The plan warns when the backend can see the whole batch, and BIP329 labels record each coin's origin for the destination wallet.
- **Payjoin tab in the Observatory.** Weekly Payjoin v2 usage from the Payjoin Dev Kit public dashboard: "At most about N Payjoin v2 sessions got a reply last week, across all networks" (half of the mailbox entries the reporting mailrooms stored), the raw entries count, weekly stacked bars by operator since October 2026, the latest week per operator (mailbox entries, requests completed and started, tunnels shed) and requests completed per week. A "What these numbers mean" box is always shown: the counts are voluntary relay reports, an upper bound, not transactions seen on chain, and Payjoin v1 is not counted. am-i.exposed still never tries to detect Payjoins on chain. On the website the data comes through the am-i.exposed relay and on a self-hosted node through Tor. The desktop and Android apps ask payjoin.grafana.net directly, so it sees the device's IP address unless the app's Tor is on. The request is the same fixed query for everyone and carries no address, transaction or wallet data.
- **Observatory overview.** `/observatory/` is now an overview with one card per tab: what it covers, its source, one live number (WabiSabi coordinators online and 24 h volume, Whirlpool pool liquidity, the Payjoin session ceiling) and a link into the tab. Old links to the hub with a WabiSabi state (`#period=7`, `#view=table`) open the WabiSabi tab.

### Changed

- "CoinJoin Observatory" is now the **Privacy Observatory** (titles, footer, page section). The tab strip scrolls sideways on phones. The footer links to the Observatory and to each of its tabs (Whirlpool was missing).
- The relay worker drops its old `/whirlpool/*` and `/liquisabi/api` routes; everything goes through `/svc/`.

### Fixed

- Desktop apps: right-click menus open again. Paste, Cut, Copy and Select all in text fields, and Copy, Scan and Open in Graph on a txid or address, were blocked by a missing menu permission.

## [0.47.0] - 2026-12-13

### Added

- **Wallets tab.** The watch-only wallet is now one of the main sections everywhere: Scan, Wallets, Graph, Observatory on the website header, the desktop sidebar and the Android tab bar. The Wallets page lists the saved wallets (or one Unlock row while they are locked) and connects a new one. Guide, Install, About and Tutorial move under More on the website; on Android, More holds Learn, Settings, Support and About. The desktop and Android apps open on Wallets when a wallet is saved and the app was started without a link.
- **Connect a wallet.** A guided sheet (from the landing, the Wallets tab or a `#connect` link) walks from "which device do you have" to a synced watch-only wallet: an export file, an animated QR code or, in the desktop app, the device over USB; then a check of the wallet (type, network, derivation path, master fingerprint), a "Who sees this wallet" step that names where the lookups go (mempool.space, Tor, or your own server: "Private only if you run this server"), and the choice to keep the wallet on this device or only for this session. The wallet opens under a sticky wallet bar (Receive, Send, Coins, Labels, connection, sync).
- **Wallets kept encrypted by default.** On the website a kept wallet is sealed under a password (and, where the browser supports it, a passkey): the key, its name, its saved scans, fingerprint and signer answers. The address bar, history and a shared link hold a placeholder, never the xpub. Lock removes the unlocked keys from the tab; "Forgot password" removes the locked wallets.
- **Receive screen.** A loaded single-signature wallet gets a Receive button: the next unused address that was not handed out before, its QR code, an optional amount and a local label saved with the wallet's labels (never part of the payment request). On the website, the desktop apps and Android. In the desktop app, "Verify on device" shows the address on the connected USB hardware wallet (it must hold this wallet) and says whether it matches.
- **Payjoin receiving (Experimental, on the website and in the desktop and Android apps, on Android only while the app is open; try it on testnet4 or signet first).** Turn on Payjoin on the Receive screen to hand out a Payjoin (BIP77 v2) request: when the sender's wallet supports it, one coin from this wallet joins the payment, so the amounts on chain no longer show what was paid. The sender's payment is checked on this device, a confirmed coin is chosen, and your signing device signs within 15 minutes (USB in the desktop app, QR code or file); the receiver's share of the fee is capped. The wallet must stay open while the payment is checked and signed; once the sender's payment passed the checks, whenever the Payjoin cannot happen (no answer, window over, no coin can join, a refused proposal), it is broadcast through your backend, so the payment still arrives. If the wallet is not open for the checks, nothing is broadcast from this device and the sender's wallet is left to broadcast its normal payment; the header pill then says the wallet must be opened, with the time left to sign. Messages go through payjoin.org/mailroom servers and a relay run by another operator; the server keys may be refreshed from GitHub (raw.githubusercontent.com) when a request starts, and never at start-up. A sender coin is answered only once: a retry with the same coins on a new request is received as a normal payment. Trezor and BitBox02 cannot sign a Payjoin; a compatibility copy helps devices that refuse inputs from another wallet. The request, its session and the reserved coin survive restarts; up to 5 open requests per wallet, each valid for 24 hours. On the website the engine runs in the browser (WASM in a worker), keys come from the GitHub copy or the bundled file, the session key is stored unencrypted in the browser until the request ends (it works for at most 24 hours), and on mainnet the experimental warning is confirmed on every turn-on.

### Changed

- The recipient reuse check answers a plain green "All good: this address has never been used." when the server shows no history for the address.
- Desktop apps: right-clicking a text field shows the app's own short menu (Cut, Copy, Paste, Select all, in the app's language) instead of the system's, which on Linux added Insert Emoji and Unicode control characters in English.

## [0.46.1] - 2026-12-11

### Added

- **Payjoin send polish.** The review screen shows the highest fee the payment can reach and that the recipient may add one of their own coins; a "What is Payjoin?" panel explains the flow in the dialog; a confirming Payjoin notes that only the original coins can replace it.

### Changed

- **The watch-only wallet is named where people meet am-i.exposed.** The scan field placeholders name xpub (and descriptor), the file and QR buttons say they take wallet exports, How it works says an xpub or hardware wallet export opens as a watch-only wallet, four new FAQ entries (what it does, what leaves the device, which hardware wallets work, spending safety on the hosted site vs the apps and self-hosting), a Watch-only Wallet glossary entry, metadata and JSON-LD that say "Bitcoin privacy scanner and watch-only wallet", and a README section listing what the wallet does today.
- **Tagline and title.** The landing tagline adds "Now a watch-only wallet too." and the site title becomes "am-i.exposed - Bitcoin Privacy Scanner and Watch-only Wallet". The About card "Wallet Audit" is now "Watch-only Wallet", and the glossary adds xpub, PSBT, Output Descriptor and Master Fingerprint.
- **FAQ structured data matches the page.** The FAQPage JSON-LD is built from the same strings the page shows, so its answers can no longer drift.
- **Spanish says "billetera" throughout** (no more mixed "cartera" and "monedero").

### Fixed

- **Camera in the Linux desktop app.** The AppImage and the .deb now get camera access (the microphone is always refused), the AppImage bundles the GStreamer plugins it needs, and the .deb depends on gstreamer1.0-plugins-good. If a camera never starts, the scanner offers photo and paste after 10 s instead of waiting forever.
- **Scanner resolutions.** 4K is gone (a saved 4K choice becomes 1080p); in the desktop app, when the camera does not report what it supports, only 480p and 720p are offered.
- **USB signing result in view.** After signing on the device the result and "Analyze and broadcast" scroll into view, and the device controls come back after a manual check.
- **No "path m" warning on Trezor.** The master fingerprint is read from the account path instead of exporting the root key (older firmware still falls back to m).
- **Reuse check.** A reused recipient reads as a neutral note in the check line; the warning card below it stays.

## [0.46.0] - 2026-12-10

### Added

- **Payjoin view.** Open a Bull Bitcoin explorer link or a `#tx=..&pj=..` link to switch between the clear view and what everyone else sees. The ownership claim stays in the link's `#` part: it is never sent anywhere, never stored and never changes the score.
- **Sign on a USB hardware wallet (desktop app).** Create transaction and Payjoin get a Device (USB) tab: the connected Ledger, Coldcard, Trezor, KeepKey, BitBox02 or Specter-DIY is listed, its master fingerprint is checked against the wallet, and the signed copy goes through the same "must match what you reviewed" check as a QR code or file. A wallet imported as a bare xpub can read its master fingerprint from the device. A BitBox02 shows its pairing code next to the device to compare. Trezor Model T and Safe sign with the PIN entered on the device; a Trezor One or KeepKey that needs a PIN matrix or a passphrase from the computer shows "locked" and is not supported yet. The device that signs must hold the wallet that was checked, and a Ledger must run the Bitcoin app of the wallet's network. Linux needs the HWI udev rules. Jade keeps signing by QR code or file: its unlock would contact the Blockstream PIN server outside the app's proxy and Tor.
- **Camera scanner like Sparrow's.** Resolution picker (480p, 720p, 1080p, 4K), camera select, "n of m parts" progress for animated QR codes, zoom, torch, viewfinder and mirror. On Android, "Use in-app camera" scans without leaving the app.
- **Master fingerprint step.** Create transaction asks for the master fingerprint when the wallet does not carry it and remembers it per wallet. A device-filled fingerprint needs a valid account path and is cleared when the path changes.
- **Before you send: Broadcast is the primary action.** The analysis ends in one clear Broadcast button.
- **QR scan in the recipient fields.** Scan an address or payment link with the camera instead of pasting it.
- **Update banner.** The apps show when a newer version is available; Android also checks on return to the app, with retries.
- **Payjoin outcome summary.** The result screen states what was paid to the recipient and the transaction fee when it can be read from the record.
- **Payjoin sending (Experimental, try it on testnet4 or signet first).** Paste a payment link with a Payjoin (BIP77 v2) request into Create transaction in a loaded wallet: the recipient adds one of their own coins through an encrypted relay, and the payment no longer reads as one person spending their coins together. Two signatures (the original, then the Payjoin version, checked against the original before it is shown). If the recipient does not answer, the original can be sent normally. The session survives reload and restart and never contains the xpub, derivations or labels. Trezor and BitBox02 cannot sign Payjoin transactions and are blocked. The relay can be set in Advanced settings. On the website, the desktop apps and Android.

### Fixed

- **Payjoin relays.** Now exactly the payjoin.org/mailroom list (Bob Space, Plan B, Vinteum), so the relay choice no longer sets am-i.exposed apart, and a relay is never run by the same operator as the directory.
- **Coin Selection Advisor.** Exact fees by output type, a faster Suggest, plans that refresh when an address is entered, the effective fee rate shown, and fee rates down to 0.1 sat/vB.

## [0.45.0] - 2026-12-09

### Added

**Create the transaction the Coin Selection Advisor suggests.** Pick a plan (or your own coin selection), press **Create transaction**, sign it on your hardware wallet, and bring it back to broadcast. On the website, the desktop apps and Android.
- **Review first.** Recipient, amount, fee, change and coins in one screen. The coins are checked again with your backend right before the transaction is built, and a coin spent since the scan stops it. Unusual fees, a recipient that is one of your own addresses, and frozen coins need an explicit confirm.
- **Signer-ready PSBT.** Master fingerprint and derivation paths on every input and on the change, so the signer shows the change as yours; full previous transactions for non-taproot inputs, each checked against its txid; replace-by-fee on, anti-fee-sniping locktime, inputs and outputs in random order. Change goes to the next unused change address. Works for native SegWit, Taproot, wrapped SegWit and legacy single-signature wallets.
- **Any signer.** Animated QR as UR (Keystone, Passport, Jade, SeedSigner, Sparrow) or BBQr (Coldcard Q), a `.psbt` file (save dialog on desktop, share sheet on Android, download on the web, for a Coldcard SD card), or base64 to copy.
- **The signed copy must match.** Scan, open or paste the signed PSBT: it is compared with what you reviewed (coins, outputs, amounts, locktime, fee) and anything different is refused with the difference shown. A match goes to the usual Before you send analysis and the Broadcast confirmation.
- Wallets imported as a bare xpub ask once for the master fingerprint; descriptors and Coldcard or Sparrow exports already carry it. The app never asks for or handles a seed or private key.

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
