# Wallet positioning: scanner first, watch-only wallet second

Date: 2026-12-10. Branch: `feat/wallet-positioning`.

## Problem

am-i.exposed is a capable watch-only wallet (import an xpub, descriptor or hardware wallet export; balance, coins, BIP329 labels, privacy audit; Coin Selection Advisor; Create transaction builds a PSBT; sign by QR, file or USB in the desktop app; Payjoin (BIP77) sending; broadcast through your own node). The only public hints were "Also works with an xpub" in How it works and the scan placeholder. On the native phone app the placeholder "Address or txid" hid wallet support entirely.

## Scope and boundaries

- This track: positioning and copy around the wallet.
- Not this track (see `connect-wallet` brief): the guided "Connect a wallet" sheet, the header Wallets icon, the landing outline button under the scan field, `/#connect` deep links, the NativeHome first-launch card, the wallet bar, the connection "who sees what" table. Copy below links to that sheet once it exists, never re-implements it.
- Naming (shared with the connect-wallet track): feature name "watch-only wallet"; button "Connect a wallet". Locales: es "billetera de solo lectura (watch-only)" / "Conectar billetera" (owner decision: "billetera", the existing UI word), pt "carteira somente leitura (watch-only)", de "Watch-only-Wallet", fr "portefeuille en lecture seule (watch-only)", pl "portfel tylko do podglądu (watch-only)".
- Receive is not built: no copy may claim it.

## Accuracy rules for every wallet claim

- Keys never enter the app: only public keys (xpub/descriptor) are loaded; seeds and private keys are never entered or stored.
- The xpub stays on the device; the derived addresses are looked up on the configured backend. On the hosted site that is mempool.space unless the user sets their own node. Name the recipient: "mempool.space (or your own node) sees the addresses".
- That backend sees the IP with every address and can link them as one wallet; Tor hides the IP, not the link.
- Broadcast is opt-in and goes to the configured backend.
- USB signing is desktop app only (not the website, not Android). Multisig is not supported.
- Spending is safer from the desktop/Android app or a self-hosted copy (Umbrel, StartOS) than from the hosted site. Releases publish SHA-256 hashes (PGP signing is still pending: do not say "signed releases").

## Surface audit and proposed copy

Status: **Done** = implemented in this branch; **Owner** = needs the owner's pick; **Proposed** = text ready, not applied (low priority or overlaps another track).

### 1. Landing hero (`src/components/home/Home.tsx`)

- Headline "Am I exposed?": unchanged (by instruction).
- Tagline `page.tagline`: **Done**, owner picked A, "The Bitcoin privacy scanner you were afraid to run. Now a watch-only wallet too." (all locales). Options offered:
  - A. "The Bitcoin privacy scanner you were afraid to run. Now a watch-only wallet too." (keeps the brand line, adds the wallet as a second sentence; safest)
  - B. "Bitcoin privacy scanner and watch-only wallet. Keys stay on your device." (plain, SEO-aligned with the new metadata)
  - C. "Scan any transaction. Watch your wallet. Spend without leaking." (three verbs, scanner first; the most "product", the least brand)
- Kicker `home.kicker` ("The chain is public. Someone is always looking."): keep.
- Status line `home.status_checks` (desktop only): keep; it is about the scan.
- Below the field: the connect-wallet track adds the outline "Connect a wallet" button. No extra hint line needed once that exists. Until then, **Proposed** a muted line under the field: "Have a hardware wallet? Paste its xpub or scan its export QR to open it as a watch-only wallet." (drop it when the button ships).

### 2. Scan inputs

- `home.placeholder` (AddressInput, web + desktop): "Address, txid, xpub, descriptor, PSBT or raw tx". At 390 px the visible part is "Address, txid, xpub". **Done**.
- `native.home.placeholderShort` (phone app): "Address, txid, xpub" (es "Dirección/txid/xpub", pt "Endereço/txid/xpub" to fit about 19 mono characters). **Done**.
- `input.placeholderScan` (results page search bar): already names xpub. Keep.
- File button: new `input.openFileWallet` "Open a PSBT, transaction or wallet export file" on the scan fields only. **Done**.
- QR button: new `qr.openWallet` "Scan a QR code: address, PSBT or wallet export" on the scan fields only. **Done**. The sign step and the recipient field keep "Open a PSBT or transaction file" / "Scan a QR code" (a wallet export makes no sense there): `InputExtras` takes a `wallet` prop.

### 3. Trust row (Home.tsx, under the hero)

Today: "100% client-side" (mobile "{{count}} checks, all local") · "No tracking" · "Open source". **Proposed** add a fourth item, desktop only (`hidden sm:flex`) to keep the phone row on one line: "Keys never leave your device" (`page.trust_keys`). Risk: a reader may take it as "the app holds keys". Alternative: "Watch-only: no keys". Owner may prefer leaving the row as is.

### 4. How it works (`HowItWorks.tsx`)

- `home.how_1_body`: "Mainnet, testnet4 or signet, or a PSBT or raw transaction before it is broadcast. Paste an xpub, a descriptor or a hardware wallet export and it opens as a watch-only wallet: balance, coins, labels and transactions to sign on your device. Keys never enter am-i.exposed." **Done**.
- `home.how_1_title` "Paste a txid or address": keep (step one is still the scan).
- `home.how_lead_muted` ("Only the blockchain lookup ever leaves this browser" + broadcast caveat): keep; the copy-claims test guards it.

### 5. Analyst Lens (`LensExplainer.tsx`)

The lens already contrasts "Wallet view" (what your wallet shows you) with "Analyst view". **Proposed** one sentence under the lens intro, after the connect-wallet button exists: "Open your own wallet the same way: am-i.exposed shows each coin with what an analyst can link to it, before you spend it." Low priority; the section is about one transaction.

### 6. Self-host row (`SelfHostRow.tsx`)

Today: "Run am-i.exposed on your own node" / "Now in the official Umbrel & StartOS app stores - 100% local and private." **Proposed** second line: "Now in the official Umbrel & StartOS app stores. Scans and the watch-only wallet stay on your node, the safest place to spend from." This is the natural home for "self-host is safer for spending" (decision 3 of the connect-wallet brief).

### 7. About page (`/about`)

- `about.cap_5_title` "Wallet Audit" -> "Watch-only Wallet". **Done**.
- `about.cap_5_desc` -> **Done**: "Import an xpub, descriptor or hardware wallet export (Coldcard, Sparrow, BC-UR or BBQr QR). Balance, coins, BIP329 labels and a privacy audit of the whole wallet; choose coins, create a PSBT, sign it on your hardware wallet by QR, file or USB (desktop app), pay Payjoin, broadcast through your own node. Keys never enter the app."
- `about.subtitle` and the story: keep (the OXT/KYCP story is the scanner's origin).
- Metadata `about/layout.tsx` description: **Proposed** append "Now also a watch-only wallet for hardware wallet users."

### 8. FAQ (`/faq`)

Four entries added, in all six locales and in the FAQPage JSON-LD (`src/app/faq/layout.tsx`). **Done**:
- `watch-only`: "Can am-i.exposed be used as a Bitcoin wallet?" (what watch-only means, import formats, what it does, keys never entered, multisig not yet).
- `wallet-data`: "What leaves my device when I use a watch-only wallet?" (addresses to the configured backend, xpub never sent, IP + address linking, Tor caveat, local storage, wallet lock, broadcast opt-in).
- `hw-wallets`: "Which hardware wallets work with the watch-only wallet?" (import and sign paths, USB list for the desktop app).
- `spend-safety`: "Is it safe to spend from the website?" (verify on device, tampered page risk, hosted site vs app/self-host).

FAQ JSON-LD: **Done**. Items and defaults live in `src/data/faq.ts`; `src/app/faq/layout.tsx` builds the FAQPage JSON-LD at build time from the en locale for every item the page shows, so the old "No data is sent to any server" answer is gone and the two cannot drift. `copy-claims.test.ts` checks the JSON-LD text and that the defaults equal the en locale.

### 9. Guide (`/guide`)

- `guide.subtitle`: keep.
- **Later** (owner): a short topic page "Spend privately from a watch-only wallet" (`/guide/watch-only/`): import from your device, label coins by origin (link to the labeling topic), choose coins (link to spending), sign and verify on the device, Payjoin when the recipient supports it, and where to run it (app or own node). Follows the existing `guide/spending` and `guide/labeling` pattern (layout with Article JSON-LD and sitemap lastmod). Separate PR.

### 10. Glossary (`/glossary`)

"Watch-only Wallet" entry added (`glossary.term_watch_only` / `glossary.def_watch_only`), in all locales and in the DefinedTermSet JSON-LD. **Done**. Also **Done**: "xpub (Extended Public Key)", "PSBT", "Output Descriptor", "Master Fingerprint".

### 11. Metadata, OpenGraph, JSON-LD

**Done**:
- Root (`src/app/layout.tsx`) description, OpenGraph and Twitter: "Bitcoin privacy scanner and watch-only wallet. Paste an address, txid or xpub for a privacy score, or watch a wallet and build PSBTs for your hardware wallet. Client-side, no tracking." Keyword "bitcoin watch-only wallet". The old text's "33 heuristics" contradicted the JSON-LD's 34, so the count was dropped.
- WebApplication JSON-LD: description names the wallet; featureList adds the watch-only wallet, coin selection + PSBT signing, Payjoin sending; dateModified 2026-12-10.
- `public/manifest.json` description adds xpub and the watch-only wallet.
- Install and FAQ descriptions.

Site title (root metadata, OpenGraph, Twitter): **Done**, "am-i.exposed - Bitcoin Privacy Scanner and Watch-only Wallet". Other page titles unchanged.

**Later** (owner): the OpenGraph/Twitter images (`src/app/opengraph-image.tsx`, `twitter-image.tsx`) say "33 heuristics"; change the second line to "Bitcoin privacy scanner and watch-only wallet." when the tagline is picked. `welcome/` (campaign landing) stays scanner-only.

### 12. Install page (`/install`)

Metadata description: **Done**. **Later** (owner) page lead: under each platform card, one line on what the platform adds for the wallet: Desktop "USB signing (Ledger, Coldcard, Trezor, KeepKey, BitBox02, Specter-DIY) and Electrum backends"; Android "Camera QR import and signing, Electrum backends"; Umbrel/StartOS "Wallet lookups stay on your node". Verify each against `docs/desktop.md` before applying.

### 13. NativeHome (native apps)

- Placeholder: **Done** (see 2).
- `native.home.subtitle` "Paste a Bitcoin address or transaction ID. xpub/zpub, PSBT and raw transactions work too. {{n}} checks run on this device." **Proposed**: "Paste a Bitcoin address or transaction ID, or an xpub to open a watch-only wallet. PSBT and raw transactions work too. {{n}} checks run on this device." Left for the connect-wallet track, which owns the NativeHome first-launch card, so the two read together.

### 14. README

Intro paragraph and a "Watch-only wallet" section (import, see, labels, choose coins, create a PSBT, sign, Payjoin, broadcast, saved wallets, what leaves the device, not built yet). Each claim was checked in code (`src/lib/input/wallet-json.ts`, `src/lib/input/ur/registry.ts`, `src/lib/wallet/psbt-builder.ts`, `src/components/wallet/sign/build.tsx`, `src/lib/hw/index.ts`, `src/lib/api/broadcast.ts`, `src/lib/api/electrum.ts`). **Done**. **Proposed**: the bold tagline at the top follows the hero tagline pick.

### 15. Umbrel store (`copexit-umbrel-app-store/copexit-am-i-exposed/umbrel-app.yml`, text only, not edited; **Later**, with a release)

- `tagline` (today "Bitcoin privacy scanner - see what the blockchain reveals about you"): **Proposed** "Bitcoin privacy scanner and watch-only wallet" (Umbrel taglines are short; the old second half moves into the description).
- `description`, **Proposed** (replaces the first paragraph, keeps the rest):

  > Paste a Bitcoin address, transaction ID, xpub or descriptor, or an unsigned PSBT and get a privacy score from 0 to 100 with clear findings and fixes. The engine runs 34 heuristics and 10 chain analysis modules covering address reuse, change detection, CoinJoin detection (Whirlpool, WabiSabi, JoinMarket), script types, timing, wallet fingerprinting and entity proximity, plus Boltzmann entropy computed on-device and an interactive transaction graph explorer.
  >
  > It is also a watch-only wallet for your hardware wallet: import an xpub, descriptor or wallet export (Coldcard, Sparrow, or an animated QR code from Keystone, Passport, Jade or SeedSigner) to see the balance, coins, BIP329 labels and privacy of the whole wallet, choose coins, create a PSBT, sign it on the device by QR code or file, pay Payjoin (BIP77) links and broadcast. Keys never enter the app. On Umbrel every lookup and broadcast goes to your own mempool instance, the safest place to spend from.

- The second paragraph ("All analysis runs client-side ...") stays.

### 16. Start9 / StartOS

No StartOS manifest lives in this repo (only links in `src/lib/install.ts`). **Proposed** reuse the Umbrel tagline and wallet paragraph in the StartOS package description wherever it is maintained.

### 17. docs/README.md

**Proposed**: under "Technical Reference", add "**[wallet-roadmap.md](./wallet-roadmap.md)** - Watch-only wallet: what exists, phases, security model" next to `xpub-analysis.md` (it is listed today only under feature specs), and link this spec under the specs list.

## Implemented in this branch

1. Input placeholders and file/QR labels (`AddressInput`, `NativeHome`, `InputExtras` with a `wallet` prop on the scan fields).
2. How it works wallet sentence.
3. Four FAQ entries; FAQ JSON-LD derived from the en locale (`src/data/faq.ts`).
4. Glossary: Watch-only Wallet, xpub, PSBT, Output Descriptor, Master Fingerprint.
5. Metadata, JSON-LD, manifest, install and FAQ descriptions; site title.
6. Landing tagline (option A).
7. About card "Watch-only Wallet".
8. Spanish wallet word "billetera" everywhere (93 strings: 12 from this branch, 81 pre-existing "cartera"/"monedero").
9. README intro and Watch-only wallet section, CHANGELOG.

## Left for later (owner)

- Trust row fourth item (section 3), Lens line (5), self-host row line (6), About metadata (7).
- Guide topic page (9), install page lines (12), OG/Twitter images (11), Umbrel and StartOS store text (15, 16), docs/README links (17).
- NativeHome subtitle (13), with the connect-wallet track.
- README top tagline line to match the new hero tagline (14).
