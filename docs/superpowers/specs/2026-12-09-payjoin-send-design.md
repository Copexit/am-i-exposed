# Pay a Payjoin request from a watch-only wallet

Status: design, 2026-12-09, reviewed once against rust-payjoin HEAD 4cb8471 and this repo at 7500d9b. PR 2 of 2; builds on PR 1 (`2026-12-09-payjoin-view-design.md`) and on Create transaction (v0.45.0, `2026-12-09-psbt-builder-design.md`).

## Intent

A user with an xpub or descriptor loaded scans or pastes a payment request with a `pj=` parameter (a BIP21 URI from Bull Bitcoin, Cake Wallet, payjoin-cli or any BIP77 receiver). am-i.exposed offers coin plans suited to a Payjoin, builds the Original PSBT, has it signed on the user's signer, runs the BIP77 exchange through an OHTTP relay, checks the recipient's proposal, has it signed a second time, and broadcasts it after Before You Send.

The payment in progress survives page reloads, app restarts and a closed laptop, and it always ends in a known state: paid by Payjoin, paid normally (the recipient used the fallback, or the user sent it), or stopped with the duplicate-payment risk explained and the coins kept locked until they are spent.

## Goals

- BIP21/BIP321 entry in the coin selector's recipient field: paste or scan; address, amount and label fill in; a v2 `pj` switches the advisor into Payjoin mode.
- Payjoin-aware plans and options, each explained.
- A Payjoin dialog extending Create transaction: Review, Sign 1 (original), Recipient (waiting), Check, Sign 2, Send.
- Persistence of every payment in progress, with a resume entry point anywhere in the app.
- Duplicate-payment safety: coins locked, request reuse blocked, chain watched until the payment confirms.
- Website, desktop apps and Android.
- After broadcast, the PR 1 card shows the payment with "You" on the sender side.

## Non-goals

- BIP78 (v1) sending. BTCPay is removing Payjoin (btcpayserver#7899, merged 2026-12-03), Wasabi removed it, Bull Bitcoin moved to v2. A v1-only `pj` gets "This Payjoin version is not supported; you can pay normally."
- Legacy P2PKH wallets (their originals carry full parent transactions and often exceed the BIP77 size limit). They pay normally.
- Receiving Payjoin.
- Cancelling a sent original by double-spend (wallet roadmap Phase 2). The stop screen explains how to do it in the user's wallet.
- Polling while the app is closed, or while hidden on Android (the WebView suspends timers).
- Multisig wallets.

## Anti-goals

- Leaking the xpub, derivations or labels to the recipient, relay or directory.
- Querying the recipient's coins or addresses before broadcast (it would tie them to this user's IP and wallet at the backend, and leak a coin that never appears on chain if the payment falls back).
- A state where the user does not know whether they paid.
- A silent second payment.

## Facts this design rests on (verified in source)

- BIP77 status Draft. Sender: Original PSBT **fully signed** (the fallback), HPKE to the receiver key `RK`, OHTTP to the directory key `OH`, POST through a relay to the receiver's mailbox, then poll its own reply mailbox (about 30 s long-poll). Expiry `EX` in the URI (rust-payjoin receivers default 24 h).
- Message A is padded to 7168 bytes: the base64 Original plus parameters must fit, so the binary PSBT is limited to about 5.2 KB (`PayloadTooLarge` otherwise).
- The receiver mailbox is write-once: a second Original to the same `pj` gets 200 and is silently dropped.
- Mailbox reads do not delete: a proposal fetched but not saved is fetched again on the next poll. Re-POSTing the same Original after a crash is harmless.
- The sender session is an event log (`SessionEvent`, serde) replayed with `replay_event_log`. Replay returns `Expired` for any non-closed session after `EX`, and the library refuses to poll after `EX` even if a proposal waits. The OHTTP response context cannot be persisted. Event JSON has no stability guarantee across versions.
- Every fatal error (receiver error, failed proposal check, bad response) closes the library session as aborted; in crates.io 1.3.0 an OHTTP decapsulation failure is fatal too (a relay can kill a session). Unreleased fixes in `payjoin/changelog.d/` add receiver-input finalization and UTXO checks, transient decapsulation failures, `req-pj` parsing and case-insensitive URI keys. The workspace `[patch]`es `bitcoin-hpke` and `bitcoin-ohttp` to git revisions.
- `clear_unneeded_fields` strips xpubs and keypaths from the Original but keeps `non_witness_utxo`. The library's metadata restore is weak for a finalized Original (finalizers clear derivations; `redeem_script` is not restored; outputs only when byte-identical).
- `build_recommended` clamps the fee contribution to the whole change value, which can make change dust.
- `payjoin` builds for wasm32 (`web-time` there; clang needed for `secp256k1-sys`). `payjoin-test-utils` depends on `bitcoind` with `download` at build time (`BITCOIND_SKIP_DOWNLOAD` / `BITCOIND_EXE`); Bitcoin Core is not needed at runtime. A mailroom refuses a relay forwarding to itself: tests need two instances.
- Public v2 infrastructure answers CORS `*` (payjo.in; relays pj.bobspacebkk.com, pj.benalleng.com, ohttp.achow101.com).
- Repo: the web CSP has no `wasm-unsafe-eval` (WASM in a worker); the native CSP allows only IPC (Rust commands); native request bodies are strings (`platform.ts` `req.text()`, `http.rs Req.body`); the Electrum backend's `/txs/test` does not check scripts; `saved-wallets walletKey` includes the backend URL.
- Hardware wallets: Ledger, Coldcard, Jade, KeepKey sign PSBTs with foreign inputs; Trezor (PSBT path) and BitBox02 do not. Coldcard over QR returns a finalized raw transaction. Keystone, Passport, SeedSigner: unverified (signet test).

## Approaches considered (protocol engine)

1. **Own thin Rust crate over rust-payjoin, built like Boltzmann (chosen).** `payjoin-send-rs/`: a few JSON-in/JSON-out functions, no I/O. Web: wasm-pack build run in `public/workers/payjoin.worker.js`. Native: linked into `src-tauri` as commands. CI builds from source. One protocol implementation everywhere, an existing repo pattern, no npm package with a GitHub-pinned runtime dependency, sender-only WASM.
2. Official `payjoin` npm package (0.26.0, "EXPERIMENTAL"). 3.5 MB WASM plus 750 KB glue, a runtime dependency on a GitHub fork commit, a bundler-specific WASM import, and unusable under the native CSP (native would still need the Rust crate: two engines).
3. Pure TypeScript BIP77. Re-implements security-critical crypto. Rejected.

**Version:** pin rust-payjoin to a git revision that includes the unreleased fixes above, with the workspace's `[patch]` entries copied, locked in `Cargo.lock`. Move to the next crates.io release when it ships. The app adds its own checks for what the pinned version still lacks.

## Design

### 1. Engine: `payjoin-send-rs/`

```text
parse_uri(uri) -> { address, amount_sat?, label?, message?, pj: { version: "v2"|"v1"|null, expires_at?, mailbox_id_hash?, output_substitution } }
check(original_psbt_b64, uri, options) -> ok | { error }          // dry run at Review: builder checks (payee output and value, etc.), size
start(session_id, original_psbt_b64, uri, options) -> { events }
next_request(session_id, relay_url) -> { req_id, url, body_b64, content_type }   // POST until posted, then polls
process_response(session_id, req_id, status, body_b64) -> { events_appended, outcome: "posted"|"waiting"|"proposal"|"fatal"|"transient", proposal_psbt_b64?, error? }
resume(session_id, events) -> { state: "posting"|"polling"|"closed"|"expired" } | { error: "replay" }
```

- The engine keeps the live sender (`Sender<WithReplyKey>` or `Sender<PollingForProposal>`, both Clone) and the OHTTP response context per `req_id` in memory; it replays the stored events only on `resume`. A request is never re-sent: after a restart, a fresh one is created.
- `options`: `fee_contribution_sat` (0 = non-incentivizing), `change_index`, `min_fee_rate`, `lock_output` (`always_disable_output_substitution`). Contribution is computed by the app as `min(recommended, change - dust)` and passed to `build_with_additional_fee(..., clamp = false)`.
- Errors are classified: transient (network, 5xx, decapsulation) retry with backoff; fatal ends the library session, never the app session (section 8).
- Web: worker + `public/wasm/payjoin/` (committed like Boltzmann, rebuilt by `pnpm build:wasm`; CI builds from source with clang). Native: `src-tauri` depends on the crate path; commands `payjoin_*`.
- TS facade `src/lib/payjoin/engine.ts`, chosen with the inlined `IS_NATIVE` like `boltzmann-compute.ts`. **Lazy:** loaded only when a v2 `pj` URI is entered in a loaded wallet, or at start-up when an open session exists. `e2e/bundle-split.spec.ts` asserts the home page, a tx scan and a wallet scan never request the worker or the WASM.
- Plan step 0 (spike): build for wasm32, record the size, run a full send against two local mailroom instances. If it fails, record why and use approach 2 for the web only.

### 2. Network

- I/O in TS: `fetch(url, { method: "POST", body: bytes, headers: { "content-type": "message/ohttp-req" } })`.
- Native bridge gains binary request bodies (`body_b64` in `nativeFetch` and `http.rs Req`); the string path is unchanged. Tested in Rust and `e2e/native`.
- Relay: random per session from a built-in list, never the directory's host, stored in the session. Advanced setting "Payjoin relay" (custom https URL) for self-hosters.
- Tor/proxy: native requests use the user's proxy (routeFetch). Web: the browser's network.
- `https://` only; `http://localhost` allowed in test builds.
- Copy on Review: the backend (mempool.space by default, or the user's own) already knows these coins from the wallet scan; Payjoin hides ownership from everyone else.

### 3. Entry: BIP21 / BIP321

- `src/lib/payjoin/bip21.ts` (pure TS): scheme and keys case-insensitive (uppercase QR codes), `amount` as an exact decimal to sats, `label`, `message`, `pj`, `pjos`, `req-pj` and `req-pjos` accepted, other unknown `req-` keys refused. Address checked against the app's network. The engine's `parse_uri` re-validates `pj`.
- Recipient field: paste a URI, or a QR button reusing `InputExtras`/`QrScanner`. The address goes to the field, the amount fills the amount (a fixed amount shows "The request asks for X" when edited, and the dry run refuses a mismatch), label under the field.
- The URI (it holds the receiver's mailbox and key) stays in memory and in the session record, never in the hash (`to=` keeps the address).
- Banner: "This recipient accepts Payjoin." with "Pay normally instead". v1-only, expired, P2PKH wallet, or signer marked unsupported: a one-line reason and a normal payment.

### 4. Signer support

- Once per wallet (remembered with the wallet's local settings): "Which device signs for this wallet?" with Ledger, Coldcard, Jade, KeepKey, Keystone, Passport, SeedSigner, Sparrow or other software, Trezor, BitBox02, Other. Trezor and BitBox02: Payjoin off ("This device cannot sign Payjoin transactions"). Unverified devices: allowed with a note. The answer is editable from the banner.

### 5. Plans and options

In Payjoin mode the advisor adds a fit score and chips per plan and sorts by it within the privacy-first order:

- **Same address type as the recipient** (from the URI address).
- **One input when possible.**
- **Has change** (needed for fee help).
- **Fits the size limit** (estimated signed Original size, after stripping `non_witness_utxo` from segwit inputs; plans over the limit are not offered for Payjoin).
- Round amount note (informational).

Review options and defaults:

- **Fee help: on** when the plan has change: the recipient may take up to `min(recommended, change - dust)` for their input. Off otherwise.
- **Keep the payment address fixed: on.** The device then shows the same address as the QR at both signatures. Turning it off allows output substitution (more private for the recipient) and Check then requires an explicit confirm of the new address.
- Fee rate from the form; the minimum fee rate sent is the original's.

### 6. The dialog: `PayjoinDialog`

Stepper **Review · Sign 1 · Recipient · Check · Sign 2 · Send**, reusing `buildPsbt`, `SignStep`, `freshCoins` and the Create transaction warnings.

1. **Review**: as Create transaction, plus options, recipient endpoint host, expiry ("valid until 14:32 tomorrow"), signer, and: "You will sign twice. First a normal payment the recipient can use as a fallback, then the Payjoin version. Only one of them can ever confirm." The engine dry run (`check`) runs on the unsigned PSBT; any error shows here, before signing.
2. **Sign 1 (original)**: `SignStep`. The copy must be fully signed and match (`matchSigned`). A raw finalized tx (Coldcard QR) is accepted and turned into a finalized PSBT from the unsigned one plus each input's scriptSig/witness. Then:
   - the **lock record** is written (section 7) before anything is sent;
   - `non_witness_utxo` is dropped from segwit inputs, the size is checked, and `start` runs.
3. **Recipient (waiting)**: post, then poll. "Waiting for the recipient's wallet. Bull Bitcoin and Cake Wallet answer when the recipient's app is open." Elapsed, expiry, relay host. The dialog can be closed; polling continues while the app is open and resumes after reload. Buttons: "Send the original now", "Stop".
4. **Check**: the engine's BIP78 checks passed. The app then:
   - rebuilds signing metadata from the wallet (section 7: the record holds only chain/index per input and the change index): `bip32Derivation`/`tapBip32Derivation`, `witnessUtxo`, `nonWitnessUtxo` (re-fetched for own non-taproot inputs from the backend, which already knows them), `redeemScript`, change output derivation by script, `PSBT_GLOBAL_XPUB`;
   - for recipient inputs: requires them finalized with UTXO data; derives `witnessUtxo` from `nonWitnessUtxo` when only the latter is present (taproot signers need every prevout); checks the script type and notes a mismatch;
   - verifies recipient signatures for P2WPKH and P2TR key-path inputs locally (@scure/btc-signer sighash, @noble/curves verify); other types are verified only by the network at broadcast;
   - does **not** query the backend about recipient inputs or outputs;
   - explains in plain words: "The recipient added 1 coin (0.003 BTC). Your payment: unchanged. You pay 140 more sats of fee for their input (your limit: 150)." A substituted address (only if the user allowed it) needs a confirm;
   - shows the PR 1 card on the proposal (claim from the session: original inputs and original non-payment outputs are `s`, the rest `r`; "You" = sender);
   - offers "Send the original instead".
5. **Sign 2 (payjoin)**: `SignStep` on the rebuilt proposal, with a device line listing exactly what the device will show: the payment output now carries the recipient's added amount too, your change, the fee, and your net cost. The returned copy (PSBT or raw tx) must match the proposal's **unsigned transaction** (outpoints, sequences, outputs, locktime, version) with every own input signed; recipient `final_script_*` are re-inserted from the stored proposal, so signers that drop or rewrite foreign-input fields still work. "Send the original instead" stays available.
6. **Send**: "Analyze and broadcast" → the normal `onSigned` path (Results `local`, Before You Send, BroadcastDialog) with the claim passed through. For a Payjoin, Before You Send's lookups skip the recipient's inputs and outputs (the claim marks them). On success: hash `#tx=<txid>&pj=<claim>`, state `confirming`. On a broadcast error: check the outspends of own inputs; if the original is in the mempool or chain → `paid-fallback`; otherwise the stop screen with "Send the original now".

### 7. Persistence

Two records, both keyed by session id, stored in IndexedDB `aie-payjoin` on the web and `nativeStore` namespace `payjoin-sessions` in the apps (SQLCipher):

```ts
interface PayjoinLock {          // always stored, no xpub
  id: string; network: BitcoinNetwork;
  outpoints: string[];           // own inputs of the original
  recipient: { address: string; amount: number; label?: string };
  mailboxHash: string;           // SHA-256 of the pj mailbox id
  originalTx: string; originalTxid: string;   // signed fallback
  state: "waiting" | "proposal" | "signed" | "confirming" | "paid-payjoin" | "paid-fallback" | "stopped" | "expired";
  payjoinTxid?: string;
  createdAt: number; expiresAt: number; updatedAt: number;
}
interface PayjoinProgress {      // protocol state, no xpub
  id: string; uri: string; relay: string;
  options: { feeContribution: number; changeIndex?: number; lockOutput: boolean; feeRate: number };
  inputs: { outpoint: string; chain: 0 | 1; index: number }[];
  changeIndex?: number;
  events: string[]; engineVersion: string;
  proposal?: string;             // received proposal (unsigned, without own metadata)
  signedPayjoin?: string;        // after Sign 2, until broadcast
}
```

- No record contains the xpub. Rebuilding signing metadata at Check/Sign 2 requires the wallet to be loaded (the user opens it from the resume entry; the session matches by outpoints). Waiting, watching, sending the original and stopping work without it.
- The records are stored whatever the "Persist cache" setting, because losing them can cause a double payment; the Review step says "This payment is kept on this device until it finishes." When the browser storage is not persistent (`navigator.storage.persisted()` false and `persist()` refused, private windows, Tor Browser), Review warns: "Closing this window loses track of this payment. The recipient can still complete it with the original."
- A permanent set of used mailbox hashes (no other data) refuses a request that was already paid or attempted: "This payment request was already used. Ask the recipient for a new one."
- Write order: lock record before the first POST; `events` appended in the same transaction as each state change; proposal saved before Check shows.
- Terminal states delete both records once the result has been shown and the payment has 1 confirmation; the mailbox hash stays. "Clear all data" and app wipe remove the namespace. Not in the encrypted backup.
- Two tabs: `BroadcastChannel` plus Web Locks (lease timestamp fallback) so one tab polls a session; others mirror it.
- Engine version: a stored `engineVersion` that the engine cannot replay goes straight to the stop screen with the stored `originalTx` (never a dead end).

### 8. Resume, watch, stop

- `usePayjoinSessions()` loads open records at start-up and polls each while the page is visible (desktop apps: also while hidden; Android: on resume). Expired sessions are not polled.
- Entry points: a header pill (web and native shell) "Payjoin payment in progress (1)" opening the dialog at the right step; a banner above the coin selector in the matching wallet.
- Chain watch on each cycle and on resume, via **outspends of own outpoints** (one call covers both outcomes and "spent elsewhere"):
  - spent by the original → `paid-fallback` ("The recipient sent your original payment. You paid normally, without Payjoin.");
  - spent by the Payjoin → `paid-payjoin`;
  - spent by another transaction → `stopped` ("These coins were spent in another transaction").
  - `confirming` keeps the coin lock and request guard until 1 confirmation; if the transaction leaves the mempool unconfirmed, the session returns to the stop screen with "Send the original now".
- Coins in an open session show as "In a Payjoin payment" in the UTXO list and are excluded from the advisor, keyed by outpoint (independent of wallet key and backend).
- Paying the same address while a session to it is open: blocked with "Open it".
- **Stop screen** (from Stop, any fatal engine error after the first POST attempt, a failed replay, expiry, or a lost broadcast), coins still locked:
  1. **Send the original now** (recommended): broadcasts the stored fallback via BroadcastDialog.
  2. **Keep waiting** (before expiry and while the library session is alive).
  3. **I will cancel it in my wallet**: the recipient can broadcast the original as long as those coins are unspent; to cancel, spend the same coins to yourself with a higher fee in your wallet. The session stays as "waiting for these coins to be spent" and closes itself when the watch sees them spent.

### 9. Copy and i18n

Keys under `wallet.payjoin.*`, six locales (Castilian tuteo, no em dashes, no "we").

### 10. Docs

- `docs/wallet-roadmap.md` Phase 4: Payjoin sending (v2) done.
- `docs/development-guide.md`: engine, records, worker, native commands, relay list, version pin.
- `CLAUDE.md`: `payjoin-send-rs` build notes next to Boltzmann.
- Help entry: what Payjoin is, the two signatures, signer table (updated from the signet test).
- CHANGELOG.

## Testing

**Rust (`payjoin-send-rs`)**
- Round trip against two in-process mailroom instances (directory, relay) and a rust-payjoin v2 receiver with stubbed callbacks: post, polls in stasis, proposal.
- Resume after each step from stored events; stored-event fixtures from the pinned version replay (guards upgrades).
- Expired URI; v1 URI; replay after `EX`; fatal and transient classification; a relay returning garbage is transient.
- Size limit: a PSBT with a large `non_witness_utxo` fails `check`; stripped succeeds.
- The decrypted Original at the test receiver contains no xpub, derivation or `non_witness_utxo` for segwit inputs.
- Contribution: change near dust never ends below the dust limit.

**Unit (TS)**
- `bip21.ts`: decimals, uppercase whole URI, `req-pj`, unknown `req-`, `pj` percent-encoding, network mismatch.
- Metadata rebuild for p2wpkh, p2tr, p2sh-p2wpkh (redeemScript); change output reduced by contribution regains its derivation; recipient `witnessUtxo` derived from `nonWitnessUtxo`.
- Sign 2 check: tampered output, extra input, unsigned own input refused; a signer that dropped recipient finals accepted (re-inserted); raw tx return.
- Raw-tx Original → finalized PSBT.
- Claim from a session; recipient signature verification (valid, invalid) for P2WPKH and P2TR.

**Sessions (unit, fake-indexeddb and fake nativeStore)**
- Every state transition; write order; terminal deletion after confirmation; mailbox reuse refused; two-tab lease takeover; chain-watch outcomes from outspends (original, payjoin, other); confirming → dropped from mempool → stop screen; failed replay → stop screen; non-persistent storage warning.

**Component (jsdom, fake engine)**
- All steps and transitions; dry-run error at Review; two-signature copy; defaults; signer question and Trezor/BitBox02 block; substitution confirm; "Send the original instead" on Check and Sign 2; stop screen's three paths.

**E2E (Playwright) against a real local Payjoin stack**
- Two `payjoin-mailroom` instances (directory on http localhost, relay) and a receiver bot (test binary in `payjoin-send-rs`, feature `test-env`), started by Playwright `webServer`; built in CI with `BITCOIND_SKIP_DOWNLOAD`. The test build's relay list points at localhost. The bot can answer, delay, never answer, broadcast the fallback (mock backend outspends), or substitute the output.
- Happy path at 1440 and 390: BIP21 paste → plan → Sign 1 (signed in Node) → waiting → Check with both views → Sign 2 → Before You Send → broadcast → confirming → paid, `#tx=..&pj=..` with "You".
- Reload while waiting → pill → resume → completes. New browser context with the same storage → resumes. Wallet not loaded at Check → asks to open it → continues.
- Fallback broadcast by the recipient → `paid-fallback`. Expiry via `page.clock` → stop screen → "Send the original now". Broadcast rejected → outspends → right outcome.
- Request reuse refused; same-address guard; locked coins excluded from the advisor; two tabs poll once (relay request counter).
- Leak checks: no request contains the xpub; no request to the backend for the recipient's inputs or outputs before broadcast; the hash never contains the URI.
- Lazy-load check in `bundle-split.spec.ts`.
- Native (`e2e/native`, tauri-mock): happy path and reload resume with binary `http_fetch` bodies and the in-memory store.

**Manual before release:** a payment to a payjoin-cli v2 receiver on signet, then tester Arkad on signet with his hardware wallet; record each device's behaviour in the help table.

## Calls made in this design (check these)

- v2 only; P2PKH wallets excluded.
- Own Rust crate pinned to a git revision with the upstream `[patch]` entries.
- The xpub-free lock record is stored even with "Persist cache" off (it prevents double payments); the xpub is never stored, so continuing at Check needs the wallet loaded.
- "Keep the payment address fixed" on by default (hardware-wallet address check) at some privacy cost to the recipient.
- A session is terminal at 1 confirmation.
- Signer question once per wallet; Trezor and BitBox02 blocked.

## Left to the builder

- Stepper and waiting-screen layout (frontend-design pass).
- Poll backoff beyond the rules above.
