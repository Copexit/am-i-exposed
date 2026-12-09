# Design: create a PSBT from the Coin Selection Advisor

Date: 2026-12-09. Status: approved and built (see "As built" at the end).

## Intent

A tester (Arkad) asked: "when you pick the options in the spending advisor (I want to spend this many sats, give me the private options), it could create a PSBT to export and sign." Both the tester and the maintainer assumed it existed. Today the advisor ends at a read-only plan; the user has to rebuild the same transaction by hand in Sparrow or the signer's own app, which loses the coin choice the advisor was for.

The goal is the missing middle of an already-existing loop:

```
watch-only wallet -> advisor plan -> [NEW: PSBT] -> hardware signer -> Before You Send -> broadcast
     exists             exists                        external            exists           exists
```

Same feature on the website, the desktop apps and the Android app.

## Goals

- "Create transaction" on every advisor plan, on the Stonewall option, and on a manual coin selection that covers amount plus fee.
- An unsigned PSBT that common single-sig hardware and software signers accept without edits: Coldcard (Mk4 file, Q via BBQr), Keystone, Passport, Jade, SeedSigner (UR `crypto-psbt`), Sparrow, Electrum, Specter (file or base64).
- The signer shows the change as the user's own (no "unknown output" scare).
- Export: animated QR (UR and BBQr), `.psbt` file, copy as base64.
- Return: scan, paste or open the signed PSBT; it must match the draft exactly before it can be analyzed and broadcast.
- Correct for all four single-sig script types: p2wpkh, p2tr, p2sh-p2wpkh, p2pkh.

## Non-goals (this version)

- Multisig PSBTs (wallet-roadmap Phase 3). Multisig wallets show the button disabled with one line why.
- Signing over USB (native roadmap 6.9), fee bumping (RBF/CPFP), saved drafts across sessions, PayJoin, silent payments, batch payments (several recipients).
- Any key material: no seed or xprv input, ever.

## Anti-goals (a failure even if it works)

- A PSBT that sends to an address the user did not type, or change to an address not derived from the wallet's own xpub.
- Broadcasting anything that differs from what was reviewed.
- Sending the PSBT, recipient or amount anywhere before the user presses Broadcast (the backend only sees the requests it already sees for a wallet scan: UTXO and raw transaction lookups for the wallet's own coins).
- A signer rejecting the file, or showing the change as an external payment, on the common devices.
- An extra step for the common case: a wallet imported from a descriptor or a Coldcard/Sparrow export goes from plan to QR in two clicks.

## Constraints

- Pure TypeScript in `src/lib/` so web, desktop and Android share it (the engine stays in TS, docs/roadmap-native-apps.md). `@scure/btc-signer` 2.x (already a dependency) builds the PSBT; it supports `bip32Derivation`, `tapBip32Derivation`, `tapInternalKey`, `nonWitnessUtxo`, global xpubs and `lockTime`.
- QR: `@ngraveio/bc-ur` (already a dependency, `UREncoder` for `crypto-psbt`) and `qrcode.react` for rendering. BBQr has only a decoder today (`src/lib/input/bbqr.ts`); the encoder is new code, tested by round-trip through that decoder.
- Platform I/O already exists: native save dialog (`platform.ts`), Android share sheet, browser download on the web, `QrScanner` for the return trip, `local-tx.ts` finalization and `BroadcastDialog` for broadcast.
- Repo rules: no em dashes, no "we/us/our" in UI copy, six locales, Castilian tuteo in Spanish, client-side only, network-aware addresses, amounts in sats.

## Approaches considered

1. **TypeScript in the shared code with `@scure/btc-signer` (chosen).** One implementation for all three platforms, reuses the advisor's types, the existing PSBT parser and the broadcast path; testable in Vitest with a software signer.
2. **Rust (BDK) behind a Tauri command.** Mature wallet library, but native-only: the website would have no PSBT, and plans computed in TS would be rebuilt by another engine (results could differ). Rejected.
3. **Export the coin list for Sparrow** (outpoints plus a "freeze others" label file). Cheap, but it is not what was asked: the user still builds the transaction elsewhere, by hand. Rejected.

## Design

### 1. Key origin (master fingerprint)

Signers match inputs to their keys by master fingerprint plus derivation path. Today:
- `descriptor.ts` `KEY_RE` matches `[fingerprint/path]` but captures only the path: also capture the fingerprint, carry it on `ParsedXpub` and `DescriptorParseResult` as `fingerprint?: string` (8 lowercase hex).
- Coldcard/Sparrow JSON and UR `crypto-account`/`crypto-output` already produce descriptors with the origin (UR's `sourceFp`): make sure the fingerprint survives into the parsed wallet.
- A bare xpub has no fingerprint and maybe no path. The review step then asks for it in one field ("Master fingerprint, 8 characters: shown in Sparrow under Settings, or on the signer's wallet info screen") and, when the xpub is not at a standard depth-3 account path, the account path (prefilled from `accountPathOf` when known). Saved with the saved wallet (if the wallet is saved) by rewriting its stored input as a descriptor with the origin, so the question comes once.
- Without a fingerprint the PSBT is not created: an unmatched PSBT fails on Coldcard and shows change as foreign elsewhere. (Builder's call: allow "Create anyway, for signers that do not need it" behind a disclosure? Default: no.)

### 2. Building the PSBT (`src/lib/wallet/psbt-builder.ts`, new)

Input: the plan's coins (with their `DerivedAddress`: chain and index), recipient, amount, fee rate, change policy from the plan (none, normal, round change), the parsed wallet (xpub, script type, fingerprint, account path), network, tip height.

- **Fresh state first:** re-fetch the UTXOs of the plan's addresses and abort with a clear message if any selected coin is spent or gone ("A coin in this plan was spent since the scan. Refresh the wallet."). Fetch the tip height for the locktime.
- **Inputs:**
  - Re-derive each input's public key from the xpub at its chain/index and check that it produces the coin's address (never trust the cached address alone).
  - Segwit v0 and wrapped: `witnessUtxo` and `nonWitnessUtxo`; p2pkh: `nonWitnessUtxo`; p2sh-p2wpkh also `redeemScript`. Raw previous transactions come from `getTxHex`; check that the hash of each equals its txid before use.
  - Taproot: `witnessUtxo`, `tapInternalKey`, `tapBip32Derivation` (no leaf hashes).
  - `bip32Derivation` / `tapBip32Derivation` with fingerprint and full path `account path + /chain/index`.
  - `nSequence` 0xfffffffd (RBF on, BIP125).
- **Outputs:**
  - Payment to the recipient (validated for the network, `validRecipient`); amount at least the dust limit for its type.
  - Change, when the plan has change, to the **next unused change address**: highest index used on chain or reserved by an earlier draft (see 5), plus one. Derived fresh from the xpub; with its `bip32Derivation` (or `tapBip32Derivation` + `tapInternalKey`) so the signer recognizes it.
  - Output order random (shuffled with `crypto.getRandomValues`).
- **Transaction fields:** version 2; `lockTime` = tip height for anti-fee-sniping, with Bitcoin Core's 10% chance of a random back-off of up to 100 blocks.
- **Global xpub** (PSBT_GLOBAL_XPUB) with fingerprint and account path.
- **Amounts in sats (bigint in the library).** The resulting fee must equal the plan's fee to the sat, else abort (a bug guard: the draft must be the plan the user reviewed).
- Output: the PSBT bytes plus a `Draft` record: inputs (outpoints), outputs (address, amount, isChange), fee, vsize estimate, change index reserved.

### 3. Sanity checks before export (review step)

Blocking:
- recipient invalid for the network; amount below dust; coins spent (fresh check); fingerprint missing; plan fee mismatch.

Warnings that need an explicit confirm checkbox:
- fee rate above 3x the backend's "fastest" estimate, or fee above 5% of the amount (both thresholds named constants);
- recipient is one of this wallet's own addresses (likely a mistake unless consolidating);
- a frozen coin is included;
- the existing spending-checklist alerts (reused recipient, round amount, script-type mismatch, change merge) stay visible above the button, unchanged.

### 4. UI/UX

Entry points: a primary button "Create transaction" at the bottom of each plan card (recommended plan, other options, Stonewall, "Your selection" when it covers the amount). Disabled with a reason when no recipient is filled ("Enter the recipient to create a transaction") or the wallet is multisig.

The flow opens in one surface with three steps: a modal dialog on desktop and wide web, a full-height sheet on Android and narrow screens (existing sheet component). Stepper at top: Review, Sign, Broadcast.

```
┌ Create transaction ─────────────── Review · Sign · Broadcast ┐
│ To        bc1q...x7k2   [copy]                               │
│ Amount    250,000 sats                                       │
│ Fee       1,410 sats (10 sat/vB)                             │
│ Change    48,590 sats -> change address #12 (m/84'/0'/0'/1/12)│
│ Coins     2  (list collapsed, same rows as the plan)          │
│ RBF on · Locktime 927,113                                    │
│ ⚠ Fee is 3.4x the fastest estimate   [ ] I meant this         │
│                                  [Back]  [Create PSBT]        │
└──────────────────────────────────────────────────────────────┘
```

Sign step:
```
┌ Sign on your device ────────────────────────────────────────┐
│ [ QR (UR) | QR (BBQr, Coldcard Q) | File | Copy ]            │
│      ▓▓▓▓▓▓▓▓  animated, frame 3/12   speed [slow|fast]      │
│ "Check on the device: to bc1q...x7k2, 250,000 sats,          │
│  fee 1,410 sats, change shown as yours."                     │
│ Signed it?  [Scan signed QR]  [Open file]  [Paste]           │
└──────────────────────────────────────────────────────────────┘
```
- Defaults: QR (UR) on Android and the web on phones; File on desktop. The last choice is remembered (local setting).
- File name `am-i-exposed-<first 8 of unsigned txid>.psbt`, binary PSBT. Desktop: native save dialog; Android: share sheet (to a file manager or signer app); web: download.
- QR: UR `crypto-psbt` fountain parts sized for scanning (around 200-300 bytes per frame, rendered at a size readable from a phone screen); BBQr in base32 with deflate (`Z`) when smaller, else `2`. Pause on tap. High-contrast in both themes (dark modules on white even in dark mode).
- The "check on the device" line lists exactly what the signer will show.

Broadcast step:
- The signed input goes through the existing `local-tx.ts` finalization.
- **Match check** against the draft, before anything else: same inputs (outpoints, order irrelevant), same outputs (address and amount), same fee, same locktime and sequence. Any difference blocks the flow with a plain diff ("Output 2 changed: 48,590 sats to bc1q...yy instead of change #12"). A partially signed PSBT says "Not fully signed yet".
- Then the existing Before You Send analysis of the signed transaction (privacy grade, findings), and the existing Broadcast button and confirmation through the configured backend (Tor rules unchanged).
- After broadcast: txid with a link to scan it, and "Refresh wallet" to update the coins.

Closing the flow before broadcasting asks to confirm when a PSBT was already exported ("The PSBT stays valid. If you sign it later, open it through Scan to broadcast."). Opening a signed PSBT through the normal Scan input keeps working as today (Before You Send), without the match check.

Accessibility: dialog focus trap and Escape (existing component), the QR has a text alternative (Copy is always one tab away), steps are announced, every control labeled.

### 5. Change-address reservation

A draft reserves its change index, stored per wallet (keyed by xpub hash like coin control) in local storage under the "Persist cache" setting, otherwise in memory. The next draft uses max(used on chain, reserved) + 1. Reservations older than 30 days or below the highest used index are dropped. This avoids two drafts sending change to the same address; the gap stays small (the scan's gap limit covers it).

### 6. Platforms

| | Web | Desktop | Android |
|---|---|---|---|
| Build, checks, match | shared TS | shared TS | shared TS |
| File out | download | save dialog | share sheet |
| File in | file input | open dialog / drop | file picker |
| QR out | yes | yes | yes |
| QR in | camera (`QrScanner`) | camera if present | native barcode scanner |
| Broadcast | existing, opt-in | existing | existing |

## Testing

- Unit (Vitest), with fixed test vectors (BIP84/BIP86/BIP49/BIP44 test mnemonic xpubs):
  - built PSBT parses back with the expected inputs, outputs, fee, sequence, locktime, derivations and global xpub;
  - **round trip with a software signer**: derive the private keys from the test mnemonic in the test only, sign with `@scure/btc-signer`, finalize, and check the match check passes and `local-tx` reports "signed";
  - tampered signed PSBTs (changed output amount, swapped change address, extra input) fail the match check;
  - change index after used and reserved indexes; spent-coin abort; prev-tx hash mismatch abort; fee equals the plan's fee to the sat;
  - BBQr encoder round-trips through the existing decoder; UR parts decode through the existing `QrAssembler`.
- Component tests for the three steps and the disabled states.
- E2E (offline fixtures): plan -> Create transaction -> Copy -> paste a fixture-signed PSBT -> match OK -> Broadcast button shown (broadcast mocked).
- Manual: signet with the tester's signer (any device), via the website and the Android app.

## Left to the builder

- Exact component split and file names beyond `psbt-builder.ts`; reuse of the existing dialog/sheet components.
- QR frame size and animation speed values (tune on a real phone camera).
- Fee-warning thresholds as named constants (start: 3x fastest, 5% of amount).
- Copy wording within the copy rules; all six locales via `/translate`.

## Calls made (for the maintainer to check)

- No PSBT without a master fingerprint (no "create anyway").
- Change reservation stored like coin control, under the Persist cache setting.
- Previous transactions included for every non-taproot input (some signers require it even for segwit), each checked against its txid.
- Multisig, fee bumping, saved drafts and USB signing stay out of this version.

## As built (differences from the draft)

- **Stonewall** is informational in the advisor (no plan with coins), so it has no Create transaction button; the plan cards and "Your selection" do.
- **Round change** stays a suggestion on the card; the PSBT uses the plan's own change and fee.
- **Change reservation is memory only** (per wallet, this session), not stored: an unused reserved address is just an unused address, and a broadcast one shows as used after a refresh. Nothing new is written to storage.
- **Return trip:** after the match check, the signed PSBT is opened through the normal scan (in memory, never in the URL), which runs Before you send and offers Broadcast with its existing confirmation. Opening a signed PSBT through Scan without the dialog still works, without the match check.
- **BBQr** uses base32 without compression (`B$2P`): every Coldcard decodes it, and PSBTs barely compress.
