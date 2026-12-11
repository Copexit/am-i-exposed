# Wallet roadmap: from privacy scanner to privacy-first watch-only wallet

Goal: a user with a hardware signer can receive, choose coins and spend from am-i.exposed without needing Sparrow, with privacy analysis built into every step. Keys never touch the browser: am-i.exposed stays a watch-only coordinator, and the hardware signer signs.

## Already in place

| Area | What exists |
|---|---|
| Watch-only wallet | xpub/zpub/tpub and single-sig descriptors, gap limit up to 1000, script-type detection, backend network detection |
| Coins | UTXO list, on-chain links, BIP329 labels (import/export, Sparrow-compatible), freezing |
| Coin control | Ranked plans, manual selection, small change to miners, spending decision tree with recipient checks |
| Persistence | Saved wallets with quick refresh, opt-in wallet bookmarks, wallet lock (vault v2: one data key wrapped by a password and optional passkeys) that seals bookmarked keys and saved scans |
| Connect a wallet | One sheet from device choice to a synced wallet (QR, wallet file, paste; the device list is `src/lib/connect/devices.ts`), a connection step naming who sees the addresses, a storage step (remember encrypted, remember in clear, or only this session), a wallet bar with balance, grade and sync state, and a spending warning on the hosted website |
| Transactions | PSBT parsing and privacy analysis before sending (Before You Send), opt-in broadcast |
| Signer I/O | Animated QR scanning: BBQr (Coldcard) and UR (Keystone, Passport, Jade, SeedSigner) |
| Backends | mempool.space, own node (Umbrel/StartOS/custom URL), Tor |

`@scure/btc-signer` is already a dependency, so building PSBTs needs no new library.

**Status (2026-12-09):** Phase 1 items 2-4 are built (single-sig): Create transaction on every plan (`src/components/wallet/CreateTxDialog.tsx`, `src/lib/wallet/psbt-builder.ts`, QR encoders in `src/lib/input/qr-export.ts`; design in `docs/superpowers/specs/2026-12-09-psbt-builder-design.md`). Item 1 is partly built: descriptor and wallet-export imports keep the master fingerprint; a bare xpub asks for it in the dialog. Item 5 (receive flow) is open.

## Phase 1: spend MVP (single-sig)

1. **Wallet import with key origin.** A bare xpub has no master fingerprint or derivation path, and signers need both to sign. Import:
   - Coldcard generic JSON;
   - descriptors with `[fingerprint/path]`;
   - UR `crypto-account` / `crypto-output` QR;
   - a Sparrow wallet export.
2. **Build the PSBT from a plan.** "Create transaction" on any coin-selector plan or manual selection:
   - outputs, plus change to the next unused change address;
   - fee rate, RBF on by default, anti-fee-sniping locktime, randomized output order;
   - BIP32 derivations and global xpub, so the signer proves the change is yours.
3. **Send to the signer:**
   - animated QR (BBQr for Coldcard Q, UR `crypto-psbt` for Keystone/Passport/Jade/SeedSigner);
   - a `.psbt` file (Coldcard Mk4 SD card);
   - copy as base64.
4. **Bring it back:** scan the signed QR or load the file, then finalize. A final check confirms the signed transaction equals the planned one (same inputs, outputs, fee), with a privacy re-analysis. Then broadcast.
5. **Receive:** next unused address as a QR, a "verify on your device" step, a label for whom it was given to, and gap tracking.

Testing: the tester's Coldcard on signet, plus signer emulators where they exist.

## Phase 2: transaction lifecycle

- Pending transactions view.
- Fee bump with RBF, CPFP, and cancel (RBF to self).
- PSBT drafts saved with the wallet (under the cache setting).

## Phase 3: multisig

- `wsh(sortedmulti)` and `tr` multisig descriptors.
- Import of cosigner xpubs.
- A coordinator flow: PSBT combine across signers, and progress per cosigner.
- Multisig-aware privacy analysis and coin selection.

## Phase 4: optional

- Sending Payjoin (BIP77 v2): done. Sending only; detecting Payjoin stays out by design. See the Payjoin sending section of `development-guide.md`. BIP78 (v1) is not supported, a v1-only link is paid normally.
- Receiving Payjoin (BIP77 v2): built for the website and the desktop and Android apps (Android only while the app is open), Experimental. A switch on the Receive screen; one coin joins, signed on the user's device within 15 minutes, and once the sender's payment passed the checks (the wallet must be open for them), it is broadcast whenever the Payjoin cannot happen. See the Payjoin receiving section of `development-guide.md`.
- Silent payments (sending).
- Message signing and verification through the signer.

## Security model

A website that builds transactions is a target: a tampered build could swap the destination or change address.

- **Watch-only forever:** private keys and seeds are never entered or stored.
- **Signer as the source of truth:** the user verifies outputs on the signer screen. The change is proven by derivation data, so the signer shows it as change.
- **Self-hosting recommended for spending:** the Umbrel and StartOS packages serve the app from your own node.
- **Release integrity:** reproducible builds, signed releases, and published hashes for the static build.
- **The privacy analysis runs on the final signed transaction,** not just the plan.

## Open questions for testers

- Which signers matter most first (Coldcard Q/Mk4, Keystone, Passport, Jade, SeedSigner)?
- Is the phase order right: spend before fee bumping, multisig later?
- Is a web coordinator acceptable for spending if self-hosted, or is a desktop build needed?
