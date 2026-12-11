# Design: "Connect a wallet", watch-only onboarding

Date: 2026-12-10. Status: approved direction (option B), not built. Branch: `feat/connect-wallet`.

## Intent

am-i.exposed has grown from a privacy scanner into a capable watch-only wallet: saved wallets with quick refresh, coin control, BIP329 labels, Create transaction (PSBT), Payjoin sending, USB signing in the desktop app, wallet watching in the apps (see `docs/wallet-roadmap.md`, "Already in place"). All of it is reachable only one way: paste an xpub or descriptor into the scan field. Nothing on the landing page, the header or the app's first screen says a wallet can be connected, which device exports what, or what the connection reveals to whom. An experienced user (Sparrow + Coldcard) does not guess that the scan field is a wallet import; a newer user does not know what an xpub is.

This feature adds one guided path, "Connect a wallet", that walks from "which device do you have" to a synced wallet home, and on the way tells the user, honestly and in one sentence, what their setup exposes. It also closes three storage leaks found while auditing the import path (raw xpub in the URL hash, clear-text wallet snapshots in IndexedDB, wallet names in clear beside a locked vault).

Users it is aimed at: a Spanish-speaking Sparrow + Coldcard user who expects device menu paths, fingerprints and derivation paths shown plainly; and a less technical hardware wallet owner who needs the numbered export steps.

## Goals

- Wallet features are discoverable without knowing what an xpub is: a visible "Connect a wallet" entry on the landing page, in the header, and on the app's first launch.
- One sheet, seven steps, from device choice to a synced wallet home, the same on desktop and at 390 px.
- Every import method the code already supports, offered per device in the best order: animated QR (UR and BBQr), wallet export file, USB (desktop app), paste.
- The key origin (master fingerprint, derivation path) is captured once at import, so Create transaction stops asking for it.
- The user sees, before the first lookup, who will see their IP and their addresses, as one graded chip and one sentence.
- "Remember this wallet" on the web means encrypted by default: snapshots, labels, names and fingerprints sealed under the wallet lock, unlockable by password and optionally a passkey.
- The raw xpub never lands in the URL hash or browser history.
- A wallet bar on the wallet home gives balance, grade, backend and sync state at a glance.
- On the hosted website, spending carries a proportionate warning that recommends the app or a self-hosted copy.

## Non-goals (this spec)

- **Receive** (next unused address, QR, verify on device, label): deferred (wallet-roadmap Phase 1 item 5). The wallet bar reserves no visible slot for it; the action list is a plain array so it can be added later.
- **Multisig:** refused politely at import (wallet-roadmap Phase 3). No multisig tile in the device grid.
- **A new navigation tab:** the header gets an icon button, not a "Wallet" tab.
- New import formats: the parsers stay as they are (`walletJsonToPayload`, `urToPayload`, `parseXpub`).
- A new KDF: PBKDF2-SHA256 at 600,000 iterations stays (matches OWASP's current recommendation).
- Changing the native encrypted store (`src-tauri/src/store.rs`): reused as is.
- The CLI.

## Anti-goals (never, even if it looks helpful)

- Anything that weakens privacy: no new third-party request, no telemetry of which device was picked, no "check your xpub" against any service, no default that stores more than today.
- Red scare walls and "I understand the risks" buttons. Severity colors carry meaning; the worst connection is `high` (orange), never `critical`. "Continue anyway" is a plain text button.
- Analytics, funnels, success counters, A/B flags. Success is not measured in the product.
- Per-device React components. Devices are data in one table.
- Asking for, accepting or storing seeds or private keys. A pasted seed phrase or xprv is rejected by the existing parser; the sheet adds no field that could take one.

## Constraints

- **Copy:** never "we", "us", "our"; passive voice or "am-i.exposed". No em dash character anywhere (code, comments, copy, locale JSON, this doc). Never "proprietary". All strings through `t("<area>.<key>", { defaultValue })`; keys land in all 6 locales (`public/locales/{en,es,de,fr,pl,pt}`) before merge (locale-parity test). Spanish: standard Castilian tuteo ("conecta", "escanea", "elige"), never voseo; the word for wallet is "billetera", never "cartera" or "monedero" (the button is "Conectar billetera") (owner decision 2026-12-10). Portuguese: Brazilian.
- **Severity colors** (`docs/ui/design.md` tokens): critical red, high orange, medium amber, low blue, good green. Meaning only. Orange `--bitcoin` stays the single accent for the primary action.
- **Static export:** Next.js 16 `output: "export"`, every component `"use client"`. Deep links are hash URLs (`/#connect`, `/#connect=coldcard-q`).
- **Backends:** mempool.space only on the web (own instance allowed). The apps keep their backend choice (public mempool direct or via Tor, own mempool, own Electrum) from `src/components/native/BackendSetup.tsx`.
- **Networks:** mainnet, testnet4, signet; addresses and xpub prefixes are network-aware (existing `parseXpub` and backend network detection).
- **Amounts** in satoshis, tabular mono (`.num`).
- **Motion:** 150-250 ms step transitions, `prefers-reduced-motion` honored; every direct child of `AnimatePresence` keyed at the call site.
- **Touch targets** 44 px minimum; keyboard reachable; focus trapped in the sheet; Escape closes (with the same close animation, `SheetPanel` `closeRef`).

## Approaches considered

| | A. Wallet tab | **B. Connect sheet (chosen)** | C. Smart input |
|---|---|---|---|
| What | New top-level "Wallet" route with its own home, device list and settings | A guided sheet opened from several entry points; ends in the existing WalletResults | Teach the existing scan field: detect an xpub, offer the steps inline, replace the red xpub modal |
| Size | L | M | S |
| Discoverability | High (nav) | High (landing button, header icon, app card, deep links) | Low: still needs the user to have an xpub in hand |
| Reuse | Low: new route, new state machine, duplicates WalletResults | High: SheetPanel, QrScanner, wallet-json, UR registry, src/lib/hw, RouteLine, WalletLoading, WalletResults | Highest |
| Device guidance | Yes | Yes (DEVICES table) | No room for numbered steps |
| Risk | Splits the app into "scanner" and "wallet"; second nav system on phones | One more modal surface | Overloads the field that every scan uses |

**Why B.** It answers the real problem (nobody finds the wallet) at medium cost, ends in screens that already work, and keeps the scanner as the product's center. From C, two parts are folded in: the graded connection matrix replaces the red xpub modal for onboarding users (the paste path keeps `XpubPrivacyWarning`), and the placeholder in the URL hash. A is rejected for now: a nav tab is a commitment the wallet feature set does not yet justify (no Receive).

## Design

### Entry points

1. **Landing (web, `src/components/home/Home.tsx`):** an outline button "Connect a wallet" directly under the hero's `AddressInput`. Outline (`border-hairline-strong`, `text-foreground`), never orange: the scan stays the primary action. Icon: lucide `Wallet`.
2. **Header (`src/components/chrome/SiteHeader.tsx`):** a "Wallets" icon button next to `PayjoinPill` / `ApiSettings` (44 px, `aria-label` "Wallets"). It opens a popover (`bg-surface-float`, `shadow-(--shadow-pop)`) listing saved wallet bookmarks and a "Connect a wallet" row at the bottom. Clear wallets show name (or "Wallet"), script type and network. While the lock is on and locked, the popover shows only one row "N locked wallets" with an Unlock button: no names, script types or networks; the per-wallet rows appear after unlock (builder's call settled 2026-12-10). Picking a saved wallet runs the existing bookmark submit (`handleSubmit(bookmark.input)`, which already resolves placeholders and asks for the password). Shown in the native shell too.
3. **Native first launch (`src/components/native/NativeHome.tsx`):** a card above the input while the user has no wallet bookmark: title "Connect a wallet", one line "Watch a hardware wallet's balance and privacy from this device.", button. Dismissible (`ami-connect-card-dismissed`, local only).
4. **Deep links:** `/#connect` opens the sheet at the device grid; `/#connect=<deviceId>` opens it at that device's export step (unknown id: grid). Handled in `src/hooks/useHashRouting.ts` beside `#xpub=`. Closing the sheet clears the hash (`setHash("", { replace: true })`).

### The sheet

One component, `ConnectWalletSheet`, rendered through `SheetPanel` (`src/components/native/SheetPanel.tsx`): centered dialog >= 640 px, bottom sheet with drag handle below. Max width 560 px on desktop; on phones full width, max height `calc(100svh - 24px)`, content scrolls inside. A header row shows the step title, a back arrow (from step 2), and a close button. Progress is a quiet "Step 3 of 7" eyebrow, not a stepper bar.

State lives in one reducer (`connect/state.ts`, pure, unit tested): `{ step, deviceId, method, payload, parsed, fingerprint, accountPath, network, connectionAck, storage, error }`. Leaving the sheet mid-way discards everything. Steps 1-6 write nothing about the wallet: choices are held in memory, and the bookmark (with its name, fingerprint and signer answer) is written only when the first scan completes, because grade, score and `snapshotKey` exist only then. The one earlier write is the vault itself when "encrypt" is chosen and no vault exists: it is created (password set) at step 5, empty of this wallet (builder's call settled 2026-12-10).

Steps:

| # | Step | Leaves with |
|---|---|---|
| 1 | Device | `deviceId` (or "other", or "xpub") |
| 2 | Export and import | `payload` (string the parser accepts) |
| 3 | Confirm | parsed key, fingerprint, path, signer answer |
| 4 | Connection | acknowledged backend (or changed it) |
| 5 | Storage | remember (encrypted / clear) or session only |
| 6 | First sync | completed scan in `useWalletAnalysis` |
| 7 | Done | sheet closes into WalletResults with the wallet bar |

Step 7 is not a screen: the sheet closes as the scan completes, and the wallet home appears. Steps 4 and 5 are skipped when they have nothing to ask (see each).

### Step 1: device grid and the DEVICES table

A grid of tiles (3 columns desktop, 2 at 390 px), device name and a small line of methods ("QR, file, USB"). The last two tiles span full width: "Sparrow or another wallet" and "I have an xpub or descriptor".

All device knowledge is one data table, `src/lib/connect/devices.ts`. No per-device components.

```ts
type ImportVia = "qr-ur" | "qr-bbqr" | "file" | "usb" | "paste";
interface DeviceSpec {
  id: string;                    // deep-link id, e.g. "coldcard-q"
  name: string;                  // brand name, not translated
  importVia: ImportVia[];        // best first; drives the method tabs
  steps: string[];               // i18n keys, 3-5 numbered lines
  signer: SignerDevice | null;   // src/lib/payjoin/signer.ts; null = ask later
  usbKind?: string;              // HwDevice.kind in src/lib/hw when USB is offered
  verified: boolean;             // menu paths checked on real firmware; false until a tester confirms
}
```

Payjoin support is not duplicated: it is read from `signerSupport(spec.signer)`.

A device is a hint, not a gate: every method tab accepts every input, and the parser decides what it is. Picking "Keystone" and then loading a Coldcard JSON file works.

Menu paths below are from vendor documentation and community guides. **Every menu path is "to verify on real firmware"**: the strings ship in phase 1 marked for verification (`verified: false` in the DEVICES table, never shown to users); a tester checks them on a Coldcard after phase 1, and each device flips to `verified: true` once its paths are confirmed on the device (owner decision 2026-12-10).

| id | Name | importVia (best first) | Export steps (menu paths in mono, to verify on real firmware) | signer | USB |
|---|---|---|---|---|---|
| `coldcard-q` | Coldcard Q | qr-bbqr, file, usb | 1. Unlock. 2. `Advanced/Tools > Export Wallet > Generic JSON` (or `Sparrow Wallet`). 3. Choose "Show QR" (BBQr) or save to SD card / microSD. 4. Scan the animated QR here or load the `.json` file. | coldcard | yes (`coldcard`) |
| `coldcard-mk4` | Coldcard Mk4 | file, usb | 1. Unlock. 2. `Advanced/Tools > Export Wallet > Generic JSON`. 3. Save to the SD card. 4. Load the `.json` file here. | coldcard | yes (`coldcard`) |
| `passport` | Passport | qr-ur, file | 1. Unlock. 2. `Manage Account > Connect Wallet > Sparrow > Single-sig`. 3. Choose `QR Code` (or `microSD`). 4. Scan the animated QR here. | passport | no |
| `keystone` | Keystone | qr-ur | 1. Unlock. 2. Open the menu (`...`) `> Connect Software Wallet > Sparrow`. 3. Scan the QR here. | keystone | no |
| `jade` | Jade | qr-ur, paste | 1. Unlock (QR or USB PIN). 2. `Options > Wallet > Export Xpub`. 3. Pick the script type (Native SegWit). 4. Scan the QR here. | jade | no (Jade is not compiled into the USB layer, see development-guide "USB hardware wallets") |
| `seedsigner` | SeedSigner | qr-ur | 1. Load the seed (`Scan` a SeedQR or enter it). 2. `Seeds > [your seed] > Export Xpub > Single Sig > Native Segwit > Sparrow`. 3. Scan the animated QR here. | seedsigner | no |
| `ledger` | Ledger | usb, paste | Desktop app: 1. Connect and unlock. 2. Open the Bitcoin app (Bitcoin Test on test networks). 3. Read it here. Website: in Ledger Live `Accounts > [account] > ... > Edit account > Advanced`, copy the xpub, paste it here. | ledger | yes (`ledger`) |
| `trezor` | Trezor | usb, paste | Desktop app: connect, unlock on the device, read it here. Website: in Trezor Suite `Accounts > [account] > Details > Show public key (xpub)`, confirm on the device, paste it here. | trezor | yes (`trezor`) |
| `bitbox02` | BitBox02 | usb, paste | Desktop app: connect, unlock, compare the pairing code shown here with the device, read it. Website: in the BitBoxApp `Account > Account info`, copy the extended public key, paste it here. | bitbox02 | yes (`bitbox02`) |
| `other` | Sparrow or another wallet | file, qr-ur, paste | Sparrow: `[wallet] > Settings > Export... > Output Descriptor` (show QR or save the file). Electrum, Bitcoin Core, Wasabi: export the wallet file or the descriptor. | software | no |
| `xpub` | I have an xpub or descriptor | paste, qr-ur, file | One line: "Paste an xpub, zpub, ypub, tpub or an output descriptor. Descriptors with a fingerprint (`[73c5da0a/84'/0'/0']`) are best." | null | no |

Order of the grid: as listed (Coldcard first for the target user; QR-native devices next; USB-first devices; then the generic tiles). Brand names stay untranslated; the step lines are translated with the mono menu paths kept as code spans inside the string (`<mono>` tags rendered by the step list, so translators do not move them).

KeepKey and Specter (present in `SIGNER_DEVICES` and the USB layer) have no tile: they go through "Sparrow or another wallet" or the xpub tile. When USB finds one, it still works (the USB tab lists any device kind).

### Step 2: export steps and import methods

Top: the device's numbered steps (`ol`, 3-5 lines, mono menu paths, "to verify on real firmware" tracked in review, not shown to users). Below: method tabs from `importVia`, best first, as a segmented control. The selected tab persists per device in memory only.

| Tab | Web | Desktop app | Android app | Implementation |
|---|---|---|---|---|
| Scan QR | camera | camera | camera (webview scanner hand-off already in QrScanner) | `QrScanner` (`src/components/QrScanner.tsx`) rendered inline in the sheet instead of its own overlay. This is a refactor, not a prop flip: the component is built as a portal overlay (its own backdrop, close button, Escape and focus handling), so split the camera + assembler body from the overlay shell and keep the overlay as a thin wrapper used by `InputExtras`. It already assembles BBQr and UR parts with "n of m parts" progress and screen-reader announcements, and reports multisig. |
| Load file | file picker + drop zone | same | file picker | `readInputFile` (`src/lib/input/file.ts`) and `useFileDrop` (`src/components/InputExtras.tsx`); wallet JSON goes through `walletJsonToPayload` (`src/lib/input/wallet-json.ts`: Coldcard generic JSON, Sparrow, Bitcoin Core, Electrum, Wasabi; picks bip84 > bip86 > bip49 > bip44, widens `/0/*` to `/<0;1>/*`, returns `MULTISIG` for multisig exports). |
| USB | not offered: a line "USB needs the desktop app." with a link to the download page, and the Paste tab selected | `hwList` / `hwFingerprint` / `hwXpub` (`src/lib/hw/index.ts`) | not offered (`HW_AVAILABLE` false) | see below |
| Paste | textarea | textarea | textarea | the existing input detection (`isXpubOrDescriptor`), UR strings via `urToPayload` (`src/lib/input/ur/registry.ts`) |

On the web the USB tab is not hidden for USB-first devices: it is shown disabled-looking with the one line, so a Ledger user learns why they are pasting.

Every tab hands a string to one function, `toWalletPayload(text)`, which wraps what exists: wallet JSON first, then UR, then `parseXpub`. Results:

- a single-sig xpub or descriptor: go to step 3;
- `MULTISIG`: inline message "Multisig wallets are not supported yet. Single-signature wallets only, for now." (reuse `qr.multisig` wording where it fits), stay on step 2;
- anything else: "This is not a wallet export. Expected an xpub, a descriptor, or a wallet file." (a PSBT or txid pasted here gets "This looks like a transaction. Scan it from the main field instead.").

**USB (desktop app, phase 6).** One device at a time, as `UsbPanel` already does for signing:

1. `hwList()`; none: "No device found. Connect it and unlock it." plus, on Linux, the existing udev rules link; several: a list to pick from.
2. Script type select, default Native SegWit (p2wpkh); options Taproot, Nested SegWit, Legacy. Account number field, default 0, under "Advanced".
3. Path: `m/84'/c'/a'` (p2wpkh), `m/86'/c'/a'` (p2tr), `m/49'/c'/a'` (p2sh-p2wpkh), `m/44'/c'/a'` (p2pkh); `c` = 0 on mainnet, 1 on testnet4 and signet; network = the current app network.
4. `hwFingerprint(id, network)` then `hwXpub(id, path, network)`. For a BitBox02, subscribe with `onPairingCode` first and show the code large in mono: "Check that the BitBox02 shows the same code."
5. Build the descriptor `wpkh([fp/84h/0h/0h]xpub.../<0;1>/*)` (or `tr`, `sh(wpkh())`, `pkh`) with `descriptorChecksum`, and continue as if it had been pasted. The fingerprint and path are known, so step 3 shows them read-only.

Errors map from `HwCode` to short lines (reuse the SignStep USB strings): `locked` "Unlock the device and try again.", `wrong-network` "Open the Bitcoin app for this network on the device.", `busy`, `rejected`, `not-found`, `transport`.

### Step 3: confirm card

A card that states what was imported, so the user can compare with the device:

| Row | Source | Notes |
|---|---|---|
| Wallet type | parsed script type | "Native SegWit (bc1q...)", "Taproot (bc1p...)", ... |
| Master fingerprint | descriptor origin / wallet JSON `xfp` / USB | 8 lowercase hex, mono, copyable |
| Derivation path | descriptor origin / USB | `m/84'/0'/0'`; when the import had none or it was guessed (`accountPathGuessed` in the key), an editable field, as `useKeyOrigin` (`src/components/wallet/sign/build.tsx`) already decides |
| Network | key version bytes vs app network | mismatch: "This key is for testnet. Switch to testnet4 or signet to watch it." with a switch button; no continue |
| First receive address | derived index 0, receive chain | mono, full, copyable. Under it: "Does the device show the same address?" and a short hint per device where to look (e.g. Coldcard `Address Explorer`, to verify on real firmware) |

Primary button "Yes, continue". Secondary text button "Different address: go back".

**Bare xpub** (no origin): the fingerprint row is an empty field labeled "Master fingerprint", helper "Needed to sign. Shown on the device as XFP or fingerprint.", validated with `isFingerprint`. It is skippable: "Skip: watch only. Create transaction will ask for it later." Skipping is fine and not nagged.

**Fingerprint memory.** The confirmed fingerprint is held in the sheet state and written when the first scan completes (with the bookmark) (builder's call settled 2026-12-10) through the existing `rememberFingerprint(query, fp)` (`src/components/wallet/sign/build.tsx`): onto the wallet bookmark when one is saved, else the hashed fallback entry (`src/lib/wallet/fingerprint-memory.ts`). With the lock on, phase 4 changes the destination from session memory to the vault entry (see "Storage fixes"), so CreateTxDialog no longer asks after a reload. Descriptor and USB imports carry the fingerprint inside the key itself; nothing extra is stored.

**Signer pre-answer.** If the device tile maps to a `SignerDevice`, the sheet calls `setSigner(walletId(key), spec.signer)` (`src/lib/payjoin/signer.ts`, `walletId` from `src/lib/wallet/psbt-builder.ts`) when the first scan completes, together with the bookmark (builder's call settled 2026-12-10) (session-only keeps it in module memory for the tab, see step 5). PayjoinDialog stops asking which device signs. On the confirm card, one line by `signerSupport`:

- `blocked` (Trezor, BitBox02): low-severity note "Trezor cannot sign a Payjoin. Normal payments work." (device name interpolated).
- `unverified` (Keystone, Passport, SeedSigner, other): faint note "Payjoin signing on Keystone is untested."
- `ok`: nothing.

**Multisig** never reaches this step (refused in step 2).

### Step 4: connection

Shows where the lookups go before any lookup happens. Content, top to bottom:

1. `RouteLine` (today a private function in `src/components/native/BackendSetup.tsx`; export it, or move it to `src/components/connect/RouteLine.tsx` and import it back). Device, optional Tor hop, server.
2. One severity chip (the matrix below) and one sentence.
3. A 3-row "who sees what" table.
4. Buttons, best option first.

**Setup detection** (pure function `connectionGrade(ctx)` in `src/lib/connect/connection.ts`, unit tested over the whole matrix):

- `IS_NATIVE`: the saved setup (`savedSetup()` / `backendChoiceStore`, `proxyStore`, `customApiStore` in BackendSetup.tsx): public direct, public via Tor, own mempool, own Electrum.
- Web: `isUmbrel` from `useNetwork()` (the hook exported by `src/context/NetworkContext.tsx`; true on the Umbrel and StartOS packages, which serve `/api` from the node: `src/hooks/useLocalApi.ts`) means self-hosted; else `backendClass({ isUmbrel, customApiUrl })` (`src/lib/api/backend-class.ts`) `self-hosted` means hosted site + own node; else public, and Tor when the page itself is an onion or `useTorDetection()` reports `tor`, or the custom URL is mempool.space's onion.
- Tor is tri-state in `connectionGrade`'s input: `tor: "checking" | true | false` (`useTorDetection`'s `checking` maps to `"checking"`, `unknown` to `false`). While it is `"checking"` and the setup would otherwise grade on Tor (web, public backend), the step shows a neutral chip "Checking connection..." (`text-muted`, no severity color), the sentence and table are withheld, and Continue is disabled; it never flashes "Exposed" first (builder's call settled 2026-12-10).

**Matrix (binding copy, English source):**

| Setup | Chip | Sentence |
|---|---|---|
| Hosted site + mempool.space | high | "mempool.space sees this IP with every address of this wallet." |
| Tor Browser + mempool.space (clearnet or onion) | medium | "Tor hides the IP, not the lookups: mempool.space can still link these addresses as one wallet." |
| Hosted site + own node | good, plus a low note | "Lookups go only to your node." Low note: "The page itself still loads from am-i.exposed on every visit." |
| Self-hosted (Umbrel, StartOS) | good | "Lookups and the app stay on your node." |
| App + public mempool, direct | high | same sentence as row 1 |
| App + public mempool via Tor | medium | existing `native.setup.seesLookups` |
| App + own Electrum or own mempool | good | existing `native.setup.private`; with Electrum, footnote `native.setup.electrumGaps` |

Chip labels: high "Exposed", medium "Partly private", good "Private". (Not "critical": nothing here is an emergency, and `high` already reads orange.)

**Who sees what** (rows; values per setup):

| Row | Hosted + mempool.space | Tor + mempool.space | Hosted + own node | Self-hosted | App + public direct | App + Tor + public | App + own server |
|---|---|---|---|---|---|---|---|
| Your IP address | mempool.space | hidden by Tor | your node | your node | mempool.space | hidden by Tor | your server |
| Your addresses, linked as one wallet | mempool.space | mempool.space | your node only | your node only | mempool.space | mempool.space | your server only |
| App code comes from | am-i.exposed, every visit | am-i.exposed (or its onion), every visit | am-i.exposed, every visit | your node | installed app | installed app | installed app |

Cells that are a concern take the row's severity text color; the rest are `text-muted`.

**Buttons:**

- high, web: "Use my node" (primary outline; expands `NetworkSettings` (`src/components/settings/NetworkSettings.tsx`) in place inside the step; the grade recomputes live as the URL is saved), "Get the app" (link to the existing install page, constant `APP_INSTALL_PATH = "/install/"`, `src/app/install/`) (builder's call settled 2026-12-10), "Continue anyway" (plain text button, `text-muted`, underline on hover).
- high, app: "Change server" (opens the app's backend setup, `reopenBackendSetup()`), "Continue anyway".
- medium: "Use my node" / "Change server", then "Continue" (plain text button).
- good: "Continue" (orange primary). The step still shows, briefly, so the user sees it is private; no extra click is asked beyond Continue.

**Acknowledgment and the scan entry.** Continuing from this step counts as the xpub privacy acknowledgment for the scan that follows. A new function in `src/hooks/useScanner.ts`:

```ts
startWalletScan(input: string, opts: { persist: boolean; acknowledged: boolean; source: "connect" | "paste" }): void
```

It owns the hash placeholder logic (Fix 1), skips `XpubPrivacyWarning` when `acknowledged`, and passes `{ persist }` into the scan. `startXpubScan` becomes a thin wrapper (`startWalletScan(input, { persist: true, acknowledged: false, source: "paste" })`). There is no scanner React context today: `src/app/page.tsx` calls `useScanner()` directly, so `startWalletScan` is added to the hook's return value and page.tsx passes it to `ConnectWalletSheet` as a prop. This refactor lands in phase 3, where acknowledgment starts (builder's call settled 2026-12-10). It does not set the session-wide ack (`isXpubPrivacyAcked`), so a later paste in the main field still shows the warning. The paste path is unchanged.

### Step 5: storage

**Web.** Two choices (radio cards), the first preselected:

1. **"Remember on this device"**, with a checkbox under it, checked by default: "Encrypt with a password". 
   - Lock off and checked: password + repeat (min 8 characters, `MIN_PASSWORD_LENGTH`), then a checkbox "Also unlock with a passkey" (shown only when passkey unlock is possible, phase 7, see "Passkey unlock"). Pressing "Save and sync" turns the wallet lock on (`enableLock`, which runs `sealAllClearRecords`, see Fix 2) before the scan starts; the wallet's own entry is added to the vault (`saveWalletBookmark`) only when the scan completes (builder's call settled 2026-12-10).
   - Lock already on and unlocked: no fields; one line "Saved under your wallet lock."
   - Lock on and locked: password field (or "Unlock with passkey"); the unlock happens at step 5, the entry is added at scan completion.
   - Unchecked (lock off only; with the lock on there is no clear option, as today `walletAllowed` refuses clear wallets beside a vault): a faint line "Anyone using this browser profile can open this wallet and see its addresses and balance." Saves a clear bookmark as today.
2. **"Only this session"**: nothing is written. No bookmark, no snapshot, no fingerprint entry, no signer entry (both kept in module memory for the tab). Mechanism: a per-scan options object `{ persist: false }` threaded from `startWalletScan` into `useWalletAnalysis` (every `saveSnapshot` call site, including quick refresh, checks it) and into the response cache: the scan's API client is built with `createApiClient`'s existing `{ fresh: true }` option (`src/lib/api/client.ts`), so `aie-cache` is neither read nor written for it (same mechanism as the lock-on rule in Fix 2). No module-level ephemeral mode exists (builder's call settled 2026-12-10). Line: "Closing or reloading this tab forgets the wallet."

Wallet name field (optional, 40 characters, as bookmark labels today) above the choices, placeholder "My Coldcard".

Copy under the encrypted option, always visible (honest about what the lock does):

> "Encrypted with your password. While unlocked, the key stays in this tab's memory and cannot be copied out, but code running on this page can still use it. Reloading the page locks it again."

**Safari note.** When the browser is Safari (WebKit, not in standalone display mode), a low note under the choices:

> "Safari deletes this site's stored data after 7 days without a visit. To keep this wallet longer, use the app or add this site to the Home Screen."

(WebKit's 7-day cap on script-writable storage does not apply to Home Screen web apps.)

**Persist cache off.** If "Persist cache across sessions" is off (`getAnalysisSettings().enableCache`), "Remember" still saves the bookmark, and one line says "Saved wallets need 'Persist cache' for instant reopening; it is off, so each open rescans." with a link to the setting. No silent change of the setting.

**Native.** Two choices:

1. "Remember in this app": bookmark, snapshot, fingerprint and signer answer go to the encrypted store (SQLCipher, key in the OS keychain / Android Keystore, or Argon2id passphrase; `src-tauri/src/store.rs`, `SECURE_LOCAL_KEYS` / `SECURE_LOCAL_PREFIXES` in `src/lib/platform.ts`). A status line: "App lock: on" (good) or "App lock: off. Anyone who can open this app sees this wallet." with "Turn on app lock" (opens the existing app lock setting). The browser-storage wallet lock is not offered in the apps (as `WalletLockSettings` already hides it).
2. "Only this session": as on the web.

### Step 6: first sync

The sheet runs the scan itself and shows progress inside the sheet, reusing `WalletLoading`'s phase list (`src/components/flows/WalletLoading.tsx`: derive, fetch, trace, analyze; extract its phase list into a component both use). Header line names the host: "Looking up 40 addresses on mempool.space" (host from `endpointHost(config.mempoolBaseUrl)`; own node shows its host in mono; self-hosted shows "your node"). The existing hosted slow note (`wallet.hostedSlowNote`) shows on public APIs. A "Cancel" button aborts (`wallet.reset()`) and returns to step 5. Nothing about the wallet is written: no bookmark, no vault entry, no snapshot (the snapshot is only written on a complete scan, as today). A vault created at step 5 stays (it is the user's lock, now on), holding no entry for this wallet (builder's call settled 2026-12-10).

When `useWalletAnalysis` completes, the sheet closes (close animation) and the page shows WalletResults with the wallet bar. A failed or partial scan closes the sheet too: WalletResults already explains partial scans (`wallet-scan-partial`).

### Wallet home: the wallet bar

`WalletResults` (`src/components/flows/WalletResults.tsx`) gains a sticky bar above the verdict band (`sticky top-[var(--header-h)]`, `z` below the header, `bg-surface-1/90 backdrop-blur`, hairline bottom border). It replaces the current top row's scattered pieces for connected wallets (`NewScanLink` stays at the left of the row above).

Contents, left to right:

- Name (bookmark label, else "Wallet" + script type), with a lock glyph when locked bookmarks are involved.
- Balance in sats (`.num`), from `result.totalBalance`.
- Grade chip (`GRADE_COLORS`), clicking scrolls to the verdict.
- Backend chip: host + severity dot from `connectionGrade`; clicking reopens the connection explanation (step 4 content in a SheetPanel, read-only, with the same buttons).
- Sync: the existing `SavedScanBar` (saved time, "Up to date", refresh, full rescan, forget), moved into the bar.
- Actions: **Send** (scrolls to and opens the Coin Selection Advisor in `WalletWorkspace`, with a hint line "Paste a payment link; BIP77 links pay by Payjoin"), **Coins** (opens the addresses/UTXO list, `onAddressesOpenChange(true)`), **Labels** (opens the labels panel). Receive is not shown (deferred).

The bar shows for every wallet scan, connected through the sheet or pasted.

### Spending warning on the hosted website

Shown at the top of the review step of `CreateTxDialog` and `PayjoinDialog`, only when the page is the hosted website: `!IS_NATIVE && !isUmbrel`. Hidden in the apps and on self-hosted copies. Non-blocking, never a modal, never a checkbox.

- **testnet4 / signet:** low, faint text with an info icon: "Practice network. For real funds, the desktop or Android app, or a copy on your own node, is safer for spending."
- **mainnet:** medium (amber) panel: "This page loads from am-i.exposed on every visit. A changed copy could swap the address being paid. Check the address and amount on the signer's screen before approving. For spending, the desktop or Android app, or a copy on your own node, is safer." Links: "Get the app" (`APP_INSTALL_PATH`), "Self-host".

### Privacy and storage fixes

#### Fix 1: no raw xpub in the URL hash (phase 4)

Today `startXpubScan` writes `#xpub=<raw key>` unless the wallet is a locked bookmark (`lockedPlaceholder(input) ?? input`, `src/hooks/useScanner.ts`; same in `src/hooks/useHashRouting.ts` when returning to a running scan). With the lock off, the raw key lands in browser history, session restore and sync.

Change:

- Every wallet scan writes `#xpub=<placeholderFor(input)>` (`src/lib/backup/wallet-vault.ts`; same `wallet-locked:<16 hex>` format, so `isPlaceholder` and bookmarks keep working; the prefix is historical).
- A session map in `src/hooks/walletVault.ts`: `sessionWallets: Map<placeholder, input>`, module memory only, filled by `startXpubScan`.
- `resolvePlaceholder(ph)` looks up, in order: the unlocked vault entries, the session map, clear wallet bookmarks (`placeholderFor(b.input) === ph`).
- An unresolvable placeholder after a reload: if the lock is on and locked, the existing password prompt (`pendingLocked`); otherwise a small notice "This wallet was opened only for that session. Connect it again to see it." with "Connect a wallet" (opens the sheet). No password prompt when there is no vault.
- An incoming `#xpub=<raw>` link (shared or typed) still works, and the hash is immediately replaced (`setHash(..., { replace: true })`) with the placeholder, so the session history entry no longer holds the key. (A typed URL may still be in the browser's address bar history; that is outside the page's reach.)
- The placeholder is a truncated, domain-tagged SHA-256 of the key: it reveals nothing to someone without the key; someone who has the key can confirm the wallet was opened. Accepted.

#### Fix 2: encrypt wallet data at rest when the lock is on (phase 4)

Today, with "Persist cache" on (the default), `aie-wallets` (`src/lib/wallet/saved-wallets.ts`) stores each snapshot (all derived addresses, UTXOs, transactions, BIP329 labels) as clear JSON; the wallet lock seals only the xpubs; bookmark names (`label`) stay in clear in `bookmarks`; the signer answer sits in clear under `ami-signer-<walletId>`; and the `aie-cache` response cache holds address responses in clear.

Change, while the lock is on:

| Data | Today | With the lock on |
|---|---|---|
| Raw xpub / descriptor | vault | vault (unchanged) |
| Snapshot `data` record (addresses, UTXOs, txs, traces, labels) | clear JSON | sealed under the vault data key (format below); `meta` record stays clear (key hash, script type, backend, time, size: no addresses) |
| Bookmark name | clear `label` | moved into the vault entry; the bookmark keeps no label |
| Bookmark `scriptType` / `network` | clear | v2: moved into the vault entry for locked wallets (`isValidWallet` in `src/hooks/useBookmarks.ts` currently requires both as strings: relax it for v2 locked entries); v1 vaults keep them on the bookmark as today for compatibility (builder's call settled 2026-12-10) |
| Master fingerprint (bare xpub) | session memory only | vault entry |
| Signer answer | clear `ami-signer-<walletId>` | vault entry (key by `walletId`); `getSigner` reads the vault first while unlocked |
| `aie-cache` address responses from wallet scans | clear | skipped: wallet scans neither read nor write the response cache while the lock is on (`createApiClient(..., { fresh: true })`); the cache is not encrypted (owner decision 2026-12-10). Enabling the lock offers "Also clear the response cache" |

Rules:

- **Locked (lock on, not unlocked in this tab):** no snapshot is read or written. Opening a remembered wallet needs the unlock anyway (its key is in the vault), so nothing changes for the user.
- **One sealing pass, `sealAllClearRecords(dek)`** (builder's call settled 2026-12-10): idempotent (already sealed records are skipped), it seals every clear bookmark name (and v2 `scriptType`/`network`), snapshot `data` record, fingerprint fallback entry and signer answer present at that moment into the vault / under the DEK, then deletes the clear copies. Snapshots hold no raw key, so no xpub is needed. It runs (a) whenever the lock is turned on, including mid-flow from the sheet's step 5, and (b) on the first unlock after the v2 upgrade (v1 migration, below).
- **v1 users before their first unlock:** their clear records stay exactly as today (names, snapshots, fingerprints, signer answers in clear beside the v1 vault) until they unlock once. This is v1 behavior unchanged, not a regression.
- **Turning the lock off:** records are decrypted back to clear, entries move back to bookmarks and fallback keys (mirror of `disableLock`).
- **Forgot password (`forgetLockedWallets`):** sealed `data` records and their `meta` are deleted with the vault.
- **Backups** (builder's call settled 2026-12-10): `exportSavedWallets` carries sealed records as they are, next to the vault (already in full backups). Restore never relies on `kid` equality. A restored record is opened by trying the device's in-memory DEK first; if that fails, the user is asked for the backup's password: v2 backups unwrap the backup vault's password wrap to the backup DEK; v1 backups derive the key from the v1 envelope's own salt. Opened records are re-sealed under the device DEK. When the backup's password is not given, its locked wallets and sealed snapshots are skipped and those wallets rescan.
- **Native:** unchanged. The whole store is already SQLCipher; nothing is sealed twice.
- Onboarding defaults to encrypted (step 5).

### Crypto

#### Today

`src/lib/crypto/envelope.ts`: PBKDF2-SHA256, 600,000 iterations (accepted range 100k-10M), 16-byte random salt, password NFC-normalized, derived to a non-extractable AES-GCM-256 key; 12-byte random IV per seal; optional gzip; JSON envelope `{format:"am-i-exposed-sealed", v:1, kdf, iterations, salt, iv, gzip, ct}`. The vault (`ami-wallet-vault`, localStorage) is one such envelope whose plaintext is `{ entries: { placeholder: rawInput } }`, sealed directly with the password-derived key. The unlocked tab keeps the derived key (`SealKey`), never the password (`src/hooks/walletVault.ts`), and writes with compare-and-swap.

Direct sealing means only a password can open it. A passkey needs a second way to the same plaintext, so the vault moves to key wrapping.

#### Vault v2: one data key, several wraps

```
vault v2 = {
  format: "am-i-exposed-vault", v: 2,
  kid: base64(16 random bytes),          // identifies the data key ("same lock")
  wraps: [
    { kind: "password", kdf: "PBKDF2-SHA256", iterations: 600000,
      salt: b64(16), iv: b64(12), wrapped: b64(48) },
    { kind: "passkey", credId: b64url, prfSalt: b64(32), label: string,
      createdAt: number, iv: b64(12), wrapped: b64(48) }   // zero or more
  ],
  body: { iv: b64(12), gzip: boolean, ct: b64 }            // entries, sealed under the DEK
}
entries v2 = { [placeholder]: { input: string, label?: string, fingerprint?: string,
                                signer?: SignerDevice } }
```

- **DEK** (data key): 32 bytes from `crypto.getRandomValues`, imported as a non-extractable AES-GCM-256 key for use. The raw bytes exist only transiently while wrapping (created, wrapped under each KEK, then the buffer is zero-filled, best effort).
- **Wrap** = AES-GCM-256 encryption of the 32 raw DEK bytes under a KEK, 12-byte random IV, with additional authenticated data `"ami-vault-v2|" + kid + "|" + kind` (so a wrap cannot be moved to another vault or kind). Output 48 bytes (32 + 16 tag).
- **Unwrap** = `subtle.decrypt` of the wrap (same IV and additional data) into the 32 raw bytes, `importKey("raw", ..., "AES-GCM", false, ["encrypt", "decrypt"])`, then the raw buffer is zero-filled. A failed tag is `WrongPasswordError` (password) or a passkey error (passkey). (`wrapKey`/`unwrapKey` would avoid the transient raw bytes but need an extractable DEK at wrap time and different KEK usages; plain encrypt/decrypt keeps today's `deriveKey` untouched and lets migration reuse the v1 key.)
- **Password KEK:** PBKDF2-SHA256(NFC password, salt, 600,000) to a non-extractable AES-GCM-256 key with usages `encrypt`/`decrypt`: exactly today's `deriveKey`. Unlock cost is unchanged.
- **Passkey KEK:** HKDF-SHA256(ikm = PRF output (32 bytes), salt = empty, info = `"ami-vault-v2|passkey|" + credId`) to AES-GCM-256.
- **Body and snapshots** are sealed with the DEK, fresh 12-byte random IV per seal. Sealed snapshot records use `{ format: "am-i-exposed-dek", v: 1, kid, iv, gzip, ct }` as the stored `json` string. Random 96-bit IVs are safe for this volume (one seal per save; far below 2^32 seals per key).
- **"Same lock"** (backup restore, `openVaultWithKey` today compares salt and iterations): no longer decided by `kid`. `kid` is only a hint for messages; the test is a successful decrypt (device DEK, else the backup's password), see the Backups rule under Fix 2 (builder's call settled 2026-12-10).
- **Rewrapping:** changing the password or adding a passkey rewraps the DEK only; body and snapshots are untouched. Both require the current password (or an unlock in the same tab followed by the password for adding a passkey, see below), because the in-memory DEK is non-extractable and cannot be rewrapped from memory.

Implementation home: extend `src/lib/crypto/envelope.ts` with `newDataKey()`, `wrapDataKey(rawDek, kek, aad)`, `unwrapDataKey(...)`, `sealWithDek` / `openWithDek`; vault logic in `src/lib/backup/wallet-vault.ts`; `walletVault.ts` keeps `{ dek, kid, entries, raw }` in memory instead of `SealKey`. The CAS write discipline stays exactly as it is.

**`VaultEntries` changes shape** (builder's call settled 2026-12-10): from `Record<placeholder, string>` to `Record<placeholder, { input, label?, fingerprint?, signer?, scriptType?, network? }>`. Every reader of the entries must move to `.input` (or the new fields). Consumers found by grep (`resolvePlaceholder`, `resolveBookmarkInput`, `current()?.entries`, `VaultEntries`) on 2026-12-10:

- `src/hooks/walletVault.ts`: `resolveBookmarkInput`, `resolvePlaceholder`, `commit` (pruning), `lockWallets`, `unlock`, `disableLock`, `prepareWalletImport` (`fileEntries[b.input] ?? u.entries[b.input]`)
- `src/lib/backup/wallet-vault.ts`: `VaultEntries`, `toEntries`, `sealVault`, `openVault`, `openVaultWithKey`
- `src/hooks/useScanner.ts` (`handleSubmit`, `handleLockedUnlocked`), `src/hooks/useHashRouting.ts` (`#xpub=` placeholder)
- `src/components/flows/WalletResults.tsx` (spend query), `src/components/wallet/useCoinControl.ts` (hash check)
- `src/components/wallet/payjoin/PayjoinDialog.tsx` and `CheckStep.tsx` (`savedWalletName(rec, bookmarks, resolvePlaceholder)`: the name of a locked wallet now comes from the vault entry, not `bookmark.label`)
- `src/components/history/BookmarkList.tsx` (`resolveBookmarkInput`; also shows labels, which move into the vault for locked wallets)
- `src/components/wallet/sign/build.tsx` (`rememberedFingerprint`: vault entry first while unlocked), `src/lib/payjoin/signer.ts` (`getSigner`: vault entry first)

Keep `resolvePlaceholder` returning the raw input string so most callers do not change; add `vaultEntry(ph)` for the new fields.

#### Migration of existing vaults (v1 to v2)

- `parseVault` accepts both v1 (`am-i-exposed-sealed`) and v2.
- On the first successful password unlock of a v1 vault: the PBKDF2 key just derived from the v1 salt becomes the password KEK (same usages, no second 600k run; the v1 salt and iterations go into the password wrap record), a new DEK and `kid` are created, entries are converted to the v2 shape (`{ input }`), `sealAllClearRecords(dek)` runs, and the v2 vault is written with the same compare-and-swap `commit`. If the write loses a race, the unlock still succeeds on v1 and migration retries next unlock.
- **Legacy wrap** (builder's call settled 2026-12-10): the password wrap created by migration uses the v1 salt and iterations and is marked `legacy: true`. It is kept across later rewraps (adding or removing passkeys), so a password typed for an old v1 backup derives a key that opens both. Spec refinement: a password change drops it (keeping it would let the old password open the vault); after that, v1 backups still open by their own password because each v1 envelope carries its own salt.
- Backup files carrying a v1 vault still restore (opened by password, then re-sealed under the device DEK).
- **Downgrade:** an older build sees a v2 vault as unparseable and treats the lock as off. Release notes say a v2 vault needs this version or newer; backups made after the upgrade do not restore in older versions. No downgrade path is built.

#### Passkey unlock (WebAuthn PRF, phase 7)

An optional second way in. The password is always the fallback and is never removed when a passkey is added.

- **Availability:** web only (the apps use their own store and app lock), secure context only (`https:` or `localhost`; an HTTP self-hosted copy at `umbrel.local:port` does not get the option), `PublicKeyCredential` present. Where `PublicKeyCredential.getClientCapabilities()` exists and reports `extension:prf` false, the option is hidden; otherwise it is offered and verified on creation.
- **Create:** `navigator.credentials.create({ publicKey: { rp: { name: "am-i.exposed" } (id defaults to the current host), user: { id: 16 random bytes, name: "Wallet lock", displayName: "am-i.exposed wallet lock" }, challenge: 32 random bytes, pubKeyCredParams: ES256, RS256, authenticatorSelection: { userVerification: "required", residentKey: "preferred" }, extensions: { prf: { eval: { first: prfSalt } } } } })`. `prfSalt` = 32 fresh random bytes per credential, stored in clear in the wrap record (a salt, not a secret; the browser hashes it with the "WebAuthn PRF" context before it reaches the authenticator).
- **PRF result:** if `getClientExtensionResults().prf.results.first` is present at creation, use it. If `prf.enabled` is true but no result came back (common on authenticators that only evaluate during assertion), run one `navigator.credentials.get({ publicKey: { allowCredentials: [{ id: credId, type: "public-key" }], userVerification: "required", extensions: { prf: { eval: { first: prfSalt } } } } })` immediately.
- **PRF unsupported** (`prf.enabled` false or no result after the get): no wrap is stored, the password-only lock stands, and a message says "This passkey cannot unlock wallets here (its password manager does not support it). The password still works." Where `PublicKeyCredential.signalUnknownCredential` exists, the useless credential is signalled so the password manager can drop it; otherwise the copy suggests deleting "am-i.exposed wallet lock" from the password manager.
- **Unlock:** `get()` with every stored `credId` in `allowCredentials` and `prf.evalByCredential` mapping each `credId` to its `prfSalt`; the returned credential id selects the wrap; HKDF; unwrap. Failure (cancelled, `NotAllowedError`, no PRF result, bad tag) falls back to the password field with "Passkey unlock did not work. Use the password."
- **Adding later:** Settings > Wallet lock > "Add a passkey" asks for the password (the DEK must be decrypted to raw bytes once to wrap it; `subtle.decrypt` of the password wrap, wrap under the PRF KEK, zero-fill).
- **Removing:** deletes the wrap record (the credential remains in the password manager; signalled where supported). Several passkeys may be added (one wrap each), listed by label and date.
- **What it protects and what it does not** (said in the settings copy): "A passkey unlocks the same encrypted data as the password. It does not make the unlocked wallet safer: while unlocked, code running on this page can use the key."

#### What non-extractable keys do and do not protect

A non-extractable `CryptoKey` cannot be exported by JavaScript (`exportKey` fails), so a script cannot copy the key out to decrypt later elsewhere. It does not stop any same-origin script running while the tab is unlocked from calling `decrypt` with it (OWASP: non-extractability prevents export, not use). Therefore: a malicious or tampered build served while unlocked can read everything; the lock protects data at rest (another person or program reading the browser profile while the tab is closed or locked). Copy in step 5 and Settings states this in plain words (see step 5 text). This is also why the spending warning recommends the app or a self-hosted copy.

## Wireframes

Text wireframes, desktop sheet (560 px) and 390 px bottom sheet. `[ ]` buttons, `( )` radio, `[x]` checkbox, `<mono>` monospaced.

### 1. Device grid

Desktop:

```
+--------------------------------------------------------------+
|  Step 1 of 7                                             [x] |
|  Connect a wallet                                            |
|  Watch-only: keys stay on the device.                        |
|                                                              |
|  +----------------+ +----------------+ +----------------+    |
|  | Coldcard Q     | | Coldcard Mk4   | | Passport       |    |
|  | QR, file, USB  | | File, USB      | | QR, file       |    |
|  +----------------+ +----------------+ +----------------+    |
|  +----------------+ +----------------+ +----------------+    |
|  | Keystone       | | Jade           | | SeedSigner     |    |
|  | QR             | | QR             | | QR             |    |
|  +----------------+ +----------------+ +----------------+    |
|  +----------------+ +----------------+ +----------------+    |
|  | Ledger         | | Trezor         | | BitBox02       |    |
|  | USB, paste     | | USB, paste     | | USB, paste     |    |
|  +----------------+ +----------------+ +----------------+    |
|  +-------------------------------------------------------+   |
|  | Sparrow or another wallet          File, QR, paste    |   |
|  +-------------------------------------------------------+   |
|  +-------------------------------------------------------+   |
|  | I have an xpub or descriptor                  Paste   |   |
|  +-------------------------------------------------------+   |
|  Multisig is not supported yet.                              |
+--------------------------------------------------------------+
```

390 px:

```
+------------------------------------+
|              ----                  |
| Step 1 of 7                    [x] |
| Connect a wallet                   |
| Watch-only: keys stay on the       |
| device.                            |
| +---------------+ +---------------+|
| | Coldcard Q    | | Coldcard Mk4  ||
| | QR, file, USB | | File, USB     ||
| +---------------+ +---------------+|
| +---------------+ +---------------+|
| | Passport      | | Keystone      ||
| +---------------+ +---------------+|
| | Jade          | | SeedSigner    ||
| +---------------+ +---------------+|
| | Ledger        | | Trezor        ||
| +---------------+ +---------------+|
| | BitBox02      |                  |
| +---------------+                  |
| +--------------------------------+ |
| | Sparrow or another wallet      | |
| +--------------------------------+ |
| | I have an xpub or descriptor   | |
| +--------------------------------+ |
+------------------------------------+
```

### 2. Export steps and import (Coldcard Q, QR tab)

Desktop:

```
+--------------------------------------------------------------+
| <-  Step 2 of 7                                          [x] |
|  Export from Coldcard Q                                      |
|  1. Unlock the Coldcard.                                     |
|  2. <Advanced/Tools > Export Wallet > Generic JSON>          |
|  3. Choose "Show QR".                                        |
|  4. Scan the animated QR below.                              |
|                                                              |
|  [ Scan QR ] [ Load file ] [ USB ] [ Paste ]                 |
|  +--------------------------------------------------------+  |
|  |                                                        |  |
|  |                  camera preview                        |  |
|  |                                                        |  |
|  +--------------------------------------------------------+  |
|  7 of 12 parts                                       58%     |
|  [=================                ]                         |
+--------------------------------------------------------------+
```

390 px (website, Ledger, USB tab):

```
+------------------------------------+
| <- Step 2 of 7                 [x] |
| Export from Ledger                 |
| 1. In Ledger Live open the         |
|    account.                        |
| 2. <... > Edit account > Advanced> |
| 3. Copy the xpub and paste it.     |
|                                    |
| [ USB ][ Paste ]                   |
| USB needs the desktop app.         |
| Get the app                        |
| +--------------------------------+ |
| | Paste an xpub or descriptor    | |
| |                                | |
| +--------------------------------+ |
| [          Continue             ]  |
+------------------------------------+
```

### 3. Confirm card (bare xpub)

Desktop:

```
+--------------------------------------------------------------+
| <-  Step 3 of 7                                          [x] |
|  Check the wallet                                            |
|  +--------------------------------------------------------+  |
|  | Wallet type      Native SegWit (bc1q...)               |  |
|  | Network          Mainnet                               |  |
|  | Derivation path  [ m/84'/0'/0'          ]  (guessed)   |  |
|  | Master fingerprint [ ________ ]                        |  |
|  |   Needed to sign. Shown on the device as XFP.          |  |
|  |   Skip: watch only                                     |  |
|  |--------------------------------------------------------|  |
|  | First receive address                                  |  |
|  | <bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh>  [copy]   |  |
|  | Does the device show the same address?                 |  |
|  | Coldcard: <Address Explorer>                           |  |
|  +--------------------------------------------------------+  |
|  i Trezor cannot sign a Payjoin. Normal payments work.       |
|                                                              |
|  Different address: go back         [ Yes, continue ]        |
+--------------------------------------------------------------+
```

390 px:

```
+------------------------------------+
| <- Step 3 of 7                 [x] |
| Check the wallet                   |
| Wallet type                        |
|   Native SegWit (bc1q...)          |
| Network           Mainnet          |
| Derivation path                    |
| [ m/84'/0'/0'            ]         |
| Master fingerprint                 |
| [ ________ ]                       |
| Needed to sign. Skip: watch only   |
| ---------------------------------- |
| First receive address              |
| <bc1qxy2kgdygjrsqtzq2n0yrf2493p8>  |
| <3kkfjhx0wlh>               [copy] |
| Does the device show the same      |
| address?                           |
| [        Yes, continue          ]  |
| Different address: go back         |
+------------------------------------+
```

### 4. Connection (hosted site + mempool.space)

Desktop:

```
+--------------------------------------------------------------+
| <-  Step 4 of 7                                          [x] |
|  Where the lookups go                                        |
|  +--------------------------------------------------------+  |
|  |  (This device) ------------------------ (mempool.space)|  |
|  +--------------------------------------------------------+  |
|  [ Exposed ]  mempool.space sees this IP with every          |
|               address of this wallet.                        |
|                                                              |
|  Your IP address                       mempool.space         |
|  Your addresses, linked as one wallet  mempool.space         |
|  App code comes from                   am-i.exposed, every   |
|                                        visit                 |
|                                                              |
|  [ Use my node ]  [ Get the app ]          Continue anyway   |
+--------------------------------------------------------------+
```

390 px (app + own Electrum):

```
+------------------------------------+
| <- Step 4 of 7                 [x] |
| Where the lookups go               |
| +--------------------------------+ |
| | (This device) ---- (fulcrum.lan)| |
| +--------------------------------+ |
| [ Private ]                        |
| Lookups go only to your server.    |
|                                    |
| Your IP address                    |
|                       your server  |
| Your addresses, linked             |
|                  your server only  |
| App code comes from                |
|                     installed app  |
| Without mempool: no fiat prices,   |
| address autocomplete or            |
| pre-broadcast check.               |
| [           Continue            ]  |
+------------------------------------+
```

### 5. Storage (web, lock off)

Desktop:

```
+--------------------------------------------------------------+
| <-  Step 5 of 7                                          [x] |
|  Keep this wallet?                                           |
|  Name (optional)  [ My Coldcard                  ]           |
|                                                              |
|  (o) Remember on this device                                 |
|      [x] Encrypt with a password                             |
|          Password        [ ************ ]                    |
|          Repeat          [ ************ ]                    |
|          [x] Also unlock with a passkey                      |
|      Encrypted with your password. While unlocked, the key   |
|      stays in this tab's memory and cannot be copied out,    |
|      but code running on this page can still use it.         |
|      Reloading the page locks it again.                      |
|                                                              |
|  ( ) Only this session                                       |
|      Closing or reloading this tab forgets the wallet.       |
|                                                              |
|  i Safari deletes this site's stored data after 7 days       |
|    without a visit. ...                                      |
|                                       [ Save and sync ]      |
+--------------------------------------------------------------+
```

390 px (native app):

```
+------------------------------------+
| <- Step 5 of 7                 [x] |
| Keep this wallet?                  |
| Name (optional)                    |
| [ My Coldcard              ]       |
| (o) Remember in this app           |
|     Stored in the app's encrypted  |
|     store.                         |
|     App lock: off. Anyone who can  |
|     open this app sees this        |
|     wallet. Turn on app lock       |
| ( ) Only this session              |
| [         Save and sync         ]  |
+------------------------------------+
```

### Wallet bar (reference)

```
Desktop:
| My Coldcard  1,250,000 sats  [B]  [* mempool.space]  Saved 2 min ago (refresh) | Send  Coins  Labels |
390 px (two rows, wraps, no horizontal scroll):
| My Coldcard              [B]    |
| 1,250,000 sats   [* mempool.sp] |
| Send   Coins   Labels    (sync) |
```

## Phases

Each phase merges on its own, behind no flag, and leaves the app working. Tests named per phase are the minimum.

### Phase 1: DEVICES table and the sheet with paste, file, QR

- `src/lib/connect/devices.ts` (table above), `src/lib/connect/state.ts` (reducer), `src/lib/connect/payload.ts` (`toWalletPayload`).
- `ConnectWalletSheet` with steps 1 and 2 (QR via inline `QrScanner`, file via `readInputFile` / `useFileDrop`, paste); USB tab shows the "needs the desktop app" line on the web and is absent in the apps until phase 6.
- Entry points: landing button, header "Wallets" popover, NativeHome card, `#connect` / `#connect=<id>` deep links.
- Until phases 2-5 land, a valid payload ends the sheet by handing it to the existing `handleSubmit` (xpub warning, scan, results as today).
- `QrScanner` split into body + overlay shell (refactor, see step 2).
- Tests: reducer and `toWalletPayload` units (xpub, descriptor, Coldcard JSON, Sparrow JSON, UR crypto-account, multisig refused, PSBT redirected); DEVICES table test (every id unique, every step key exists in `en`, every `signer` in `SIGNER_DEVICES`, no USB on `jade`); e2e `connect-wallet.spec.ts`: open from landing, pick Coldcard Mk4, load a fixture JSON, land on results; deep link opens the right device. Locale parity.

### Phase 2: confirm card, fingerprint, signer pre-answer

- Step 3 as specified; network mismatch blocks with a switch; bare xpub fingerprint field (skippable); path field when guessed; first receive address.
- Fingerprint and signer held in sheet state, written through `rememberFingerprint` and `setSigner` when the sheet hands off (phase 5 storage moves the write point).
- Tests: confirm card unit tests (descriptor shows read-only origin; bare xpub shows field; skip works; Trezor note; mismatch blocks); e2e: bare xpub + fingerprint, then Create transaction does not ask for the fingerprint.

### Phase 3: connection matrix

- Export `RouteLine`; `src/lib/connect/connection.ts` `connectionGrade(ctx)`; step 4 with chip, sentence, who-sees-what table, buttons; inline `NetworkSettings` on the web; `reopenBackendSetup` in the apps.
- `startWalletScan(input, { persist, acknowledged, source })` added to `useScanner` (returned by the hook, passed from `src/app/page.tsx` to the sheet); `startXpubScan` becomes a wrapper; the sheet scans with `acknowledged: true` (skips `XpubPrivacyWarning` for this scan only). `persist` is threaded but always true until phase 4.
- Tri-state Tor input and the neutral "Checking connection..." chip.
- Tests: `connectionGrade` table test over all 7 rows (and onion custom URL = medium, mempool.space onion = public; `tor: "checking"` yields the neutral state, never `high`); component test that "Continue anyway" is a text button with no severity-critical classes; e2e: onboarding scan shows no xpub warning, a later paste does.

### Phase 4: storage step, placeholder hash, encrypted snapshots

- Step 5 (web and native), including Safari note and Persist-cache line; `persist: false` scan option for session-only.
- Fix 1: placeholder hash, session map, `resolvePlaceholder` order, unresolvable-placeholder notice.
- Vault v2 (data key + password wrap, legacy v1 wrap) with v1 migration; entries v2 (name, fingerprint, signer, scriptType, network); `sealAllClearRecords`; backup restore by decrypt attempt then password; header popover locked state; bookmark written at scan completion; sealed snapshot records; response cache skipped (no read, no write) for wallet scans while the lock is on; lock on/off/forget passes over `aie-wallets`.
- Tests: envelope units (wrap/unwrap round trip, AAD binding: a wrap moved to another `kid` or kind fails, wrong password = `WrongPasswordError`); v1 vault fixture migrates and still opens; `walletVault` CAS tests extended for v2; saved-wallets tests: sealed record round trip, locked = no read/no write, enable seals all, disable restores, forget deletes; useScanner/useHashRouting tests: hash never contains an xpub (assert on every `setHash` call across a scan, bookmark open, return-to-scan); e2e: reload of a session-only wallet shows the notice; IndexedDB contains no address string after a locked save (scan the stored JSON for the fixture's first address).

### Phase 5: wallet bar and spending warning

- Sticky bar in WalletResults (name, balance, grade, backend chip reopening step 4 content, SavedScanBar, Send/Coins/Labels); first sync inside the sheet (step 6) with host line and Cancel.
- Spending warning in CreateTxDialog and PayjoinDialog review steps (`!IS_NATIVE && !isUmbrel`), light on test networks, medium on mainnet.
- Tests: bar renders for pasted and connected wallets; Send opens the advisor; warning absent in native and self-hosted test renders, low on signet, medium on mainnet; e2e at 390 px: no horizontal scroll with the bar (existing layout check), sheet closes into the bar after sync; Cancel during sync writes nothing.

### Phase 6: USB import (desktop app)

- USB tab: `hwList`, script type and account, standard path, `hwFingerprint`, `hwXpub`, descriptor build, BitBox02 pairing code; error mapping.
- Tests: unit for path and descriptor building per script type and network; `e2e/native/connect-usb.spec.ts` with tauri-mock's `hw` option (Coldcard and BitBox02 pairing event); a real device check by the tester.

### Phase 7: passkey unlock

- PRF passkey wraps (create, verify, unlock, add later, remove), capability gating, fallbacks, settings list; checkbox in step 5.
- Tests: unit with a mocked `navigator.credentials` (PRF at create, PRF only at get, PRF unsupported leaves no wrap, unlock picks the wrap by credential id, cancelled falls back to password); Playwright with a CDP virtual authenticator (`WebAuthn.addVirtualAuthenticator`, `hasPrf: true`) on Chromium for create + unlock; manual check on Safari/iCloud Keychain, Chrome/Google Password Manager, 1Password, Bitwarden.

## Left to the builder

- Component file layout under `src/components/connect/` and how `WalletLoading`'s phase list is shared.
- Whether `RouteLine` is exported from BackendSetup.tsx or moved.
- Exact i18n key names (`connect.*` area suggested) and the `<mono>` markup for menu paths in translations.
- Safari detection method (UA plus `navigator.standalone` / `display-mode: standalone`).
- Popover component for the header (an existing one, or a SheetPanel on phones).
- Icons (lucide) and the exact tile layout at 640-900 px.

## Open questions

1. **Menu paths:** resolved 2026-12-10: the strings ship in phase 1 marked `verified: false`; a tester checks them on a Coldcard after phase 1 (Coldcard Q/Mk4 first), other devices as testers are found.
2. **Response cache with the lock on:** resolved 2026-12-10: wallet scans skip `aie-cache` entirely (no read, no write) while the lock is on; no cache encryption. Non-snapshot repeat scans are slower; accepted.
