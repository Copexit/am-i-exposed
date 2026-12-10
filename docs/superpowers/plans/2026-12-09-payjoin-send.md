# Payjoin Sending Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A user with a watch-only wallet loaded pays a BIP77 (v2) Payjoin request: plans suited to Payjoin, two signatures on their own signer, the exchange through an OHTTP relay, local checks of the proposal, broadcast after Before You Send, and a payment in progress that survives reloads and always ends in a known state.

**Architecture:** A thin Rust crate over rust-payjoin (`payjoin-send-rs/`, JSON in and out, no I/O) runs as WASM in a lazy-loaded worker on the web and as Tauri commands in the apps. TypeScript does all I/O (relay POSTs, chain watch), all PSBT work on the user's side (metadata rebuild, Sign 2 check, signature checks) and persistence (two xpub-free records per session in IndexedDB or the native store). A pure state machine drives the session; React hooks run it and the `PayjoinDialog` shows it.

**Tech Stack:** Rust (payjoin crate at a pinned git rev, wasm-bindgen, wasm-pack), Tauri 2 commands, TypeScript strict, React 19, @scure/btc-signer 2, @noble/curves 2, IndexedDB (fake-indexeddb in tests), Vitest, Playwright, payjoin-mailroom.

**Spec:** `docs/superpowers/specs/2026-12-09-payjoin-send-design.md` (and PR 1's `docs/superpowers/specs/2026-12-09-payjoin-view-design.md` for the card reused here).

Branch: `feat/payjoin-send`, created from `feat/payjoin-view` once PR 1's plan is done. Worktree `/home/user/am-i-exposed/.claude/worktrees/native-apps`. Never `git stash`. Never push without asking.

## Global Constraints

- v2 (BIP77) only. A v1-only `pj` gets "This Payjoin version is not supported; you can pay normally." P2PKH wallets and multisig pay normally.
- No record, request or log contains the xpub, derivations or labels. The Original sent to the recipient has no xpub, keypath or (for segwit inputs) `non_witness_utxo`.
- No backend request about the recipient's inputs or outputs before broadcast (including Before You Send lookups).
- The BIP21 URI (receiver mailbox and key) is never written to the URL hash.
- Session created atomically (lock + progress with the `start` events + used-mailbox hash) before the first POST; every later change is one compare-and-set `transition`; proposal saved before Check shows; `payjoinTxid` saved before the Payjoin is broadcast.
- Records stored whatever the "Persist cache" setting; deleted only after a terminal state is shown and the payment has 1 confirmation; the used-mailbox hash is kept forever.
- Fee contribution = `min(recommended, change - dust)`, passed with `clamp = false`; `recommended = feeRate * INPUT_VB[recipient script type]` (`src/lib/analysis/coin-selection.ts`).
- Defaults: fee help on (when the plan has change); "Keep the payment address fixed" on.
- Signers: Trezor and BitBox02 blocked ("This device cannot sign Payjoin transactions"); Keystone, Passport, SeedSigner allowed with a note.
- Size: signed Original after stripping at most `PJ_MAX_ORIGINAL_BYTES = 5200` binary bytes (message A is padded to 7168 bytes and carries base64).
- Relays: https only (http://localhost only when `NEXT_PUBLIC_PAYJOIN_TEST=1`); random per session from the built-in list (`https://pj.bobspacebkk.com`, `https://pj.benalleng.com`, `https://ohttp.achow101.com`), never the directory's host; custom relay setting overrides.
- Lazy loading: the worker, WASM and engine module load only when a v2 `pj` URI is entered in a loaded wallet, or at start-up when an open session exists.
- Copy: no em dashes, no "we/us/our", never "proprietary"; six locales, Castilian tuteo in es; keys under `wallet.payjoin.*`.
- Commits as Copexit, no AI attribution, no `-c user.*`.

## Review Focus

1. A reload or a second tab opened between "session created" and "first POST answered" must resume cleanly: the session record (lock + progress with the `start` events, which hold the reply key) is written atomically before any POST; a crash after a POST but before its response is saved may re-POST the same Original (harmless, the mailbox is write-once), never a different one; one poller (Task 8 tests).
2. A recipient whose proposal arrives after `EX` (the library refuses to poll) must land on the stop screen with "Send the original now", never on a spinner (Task 8 test with a clock past expiry and a waiting proposal).
3. A user who changes the fee rate or amount after a URI with a fixed amount was pasted must see the mismatch at Review, before signing (Task 10 test).
4. A signer that returns the Sign 2 copy with the recipient's `final_script_witness` removed, or with its own inputs reordered, must be accepted in the first case and refused in the second (Task 6 tests).
5. A wallet opened from a different backend (Electrum vs mempool.space, so a different `walletKey`) must still find its open session by outpoints, and its coins must still be locked (Task 12 test).

## Prerequisite (ask the user)

`clang` is not installed on this machine and no CI job installs it; `secp256k1-sys` needs it for wasm32. Before Task 0, ask the user to approve `sudo apt-get install -y clang` (suggest `! sudo apt-get install -y clang`). CI gets an `apt-get install clang` step in Task 2.

---

### Task 0: Spike (throwaway until the gate passes)

**Files:** `payjoin-send-rs/` skeleton only (kept if the gate passes).

- [ ] **Step 1:** `cargo new --lib payjoin-send-rs`; `Cargo.toml`: crate-type `["cdylib", "rlib"]`; `payjoin = { git = "https://github.com/payjoin/rust-payjoin", rev = "<rev>", default-features = false, features = ["v2"] }` (no `io`: the engine does no I/O, and `io` pulls reqwest/rustls/aws-lc-rs, which threaten the wasm32 build) with `<rev>` = the newest commit that contains the `changelog.d/` entries for receiver-input finalization, transient decapsulation, `req-pj` and case-insensitive keys (check the scratch clone `/tmp/claude-1000/s/723615678081/scratchpad/rp`, HEAD 4cb8471, or re-clone); copy the workspace `[patch.crates-io]` entries for `bitcoin-hpke` and `bitcoin-ohttp` verbatim; `wasm-bindgen`, `serde`, `serde_json`, `getrandom` with the `js`/`wasm_js` feature the dependency tree needs.
- [ ] **Step 2:** One exported fn `parse_uri(uri: &str) -> String` (JSON). Run `wasm-pack build --target web --release --out-dir /tmp/claude-1000/s/723615678081/scratchpad/pjwasm`. Expected: builds. Record `ls -l *_bg.wasm` (raw and gzip -9 size).
- [ ] **Step 3:** Install the mailroom at the same rev: `cargo install --git https://github.com/payjoin/rust-payjoin --rev <rev> payjoin-mailroom --locked --root /tmp/claude-1000/s/723615678081/scratchpad/pjbin`. Start two instances (directory :3501, relay :3502) per its README.
- [ ] **Step 4:** A Rust integration test (native target) doing a full send against them with a rust-payjoin v2 receiver in the same test: post, poll in stasis, proposal.
- [ ] **Step 5: Gate.** Pass = wasm builds, gzip size noted, round trip green. Write the numbers into the PR description draft (`/tmp/claude-1000/s/723615678081/scratchpad/payjoin-pr2-notes.md`). Fail = record why, stop and tell the user (spec fallback: npm `payjoin` on the web only).
- [ ] **Step 6: Commit** the skeleton and the integration test: `git commit -m "feat(payjoin-send): payjoin-send-rs skeleton pinned to rust-payjoin <rev>"`

---

### Task 1: Engine API in Rust

**Files:**
- Create: `payjoin-send-rs/src/lib.rs` (engine, pure Rust), `payjoin-send-rs/src/wasm.rs` (wasm-bindgen wrappers, `cfg(target_arch = "wasm32")`), `payjoin-send-rs/src/bin/pj-test-receiver.rs` (feature `test-env`)
- Test: `payjoin-send-rs/tests/roundtrip.rs`, `payjoin-send-rs/tests/fixtures/events-<rev>.json`

**Interfaces (all JSON in and out; the TS facade in Task 4 mirrors these types):**
- `pub struct Engine { sessions: HashMap<String, Live> }` with `Live` holding `Sender<WithReplyKey>` or `Sender<PollingForProposal>` and `HashMap<String /*req_id*/, ohttp ctx>`.
- `Engine::parse_uri(&self, uri: &str) -> Result<ParsedUri, EngineError>`; `ParsedUri { address: String, amount_sat: Option<u64>, label: Option<String>, message: Option<String>, pj: Option<PjInfo> }`, `PjInfo { version: "v2"|"v1", expires_at: Option<u64 /*unix s*/>, mailbox_id_hash: Option<String /*hex sha256*/>, output_substitution: bool }`.
  - `PjParam::expiration()` and the mailbox `id` are `pub(crate)` at the pinned rev (`payjoin/src/core/uri/v2.rs`): parse `EX1` (bech32) from the `pj` URL fragment in the crate itself; `mailbox_id_hash` = hex SHA-256 of `receiver_pubkey()` (public, documented for reuse checks). v1 detection: with only the `v2` feature, a `pj` that fails with NotV2 is reported as `version: "v1"`.
- `Engine::check(&self, original_psbt_b64: &str, uri: &str, opts: &SendOptions) -> Result<(), EngineError>` (builder checks plus the size of the base64 against the message A limit).
- `Engine::start(&mut self, session_id: &str, original_psbt_b64: &str, uri: &str, opts: &SendOptions) -> Result<Vec<String> /*events*/, EngineError>`; `SendOptions { fee_contribution_sat: u64, change_index: Option<usize>, min_fee_rate_sat_vb: f64, lock_output: bool }` (0 = `build_non_incentivizing`; otherwise `build_with_additional_fee(.., clamp = false)`; the fee rate is converted to `FeeRate` in sat/kwu (×250); `lock_output` → `always_disable_output_substitution`).
- `Engine::next_request(&mut self, session_id: &str, relay_url: &str) -> Result<HttpReq, EngineError>`; `HttpReq { req_id: String, url: String, body_b64: String, content_type: String }`.
- `Engine::process_response(&mut self, session_id: &str, req_id: &str, status: u16, body_b64: &str) -> Result<Processed, EngineError>`; `Processed { events_appended: Vec<String>, outcome: "posted"|"waiting"|"proposal"|"fatal"|"transient", proposal_psbt_b64: Option<String>, error: Option<String> }`.
- `Engine::resume(&mut self, session_id: &str, events: &[String]) -> Result<ResumeState, EngineError>`; `ResumeState = "posting"|"polling"|"closed"|"expired"`, `EngineError::Replay` for an unreplayable log.
- `pub const ENGINE_VERSION: &str` = `"<crate version>+<rev short>"`.
- Classification: any outer non-200 status (relay 4xx/5xx, HTML bodies), network failures (status 0) and malformed outer bodies are `transient`; an OHTTP decapsulation failure is `transient` with `relay_suspect: true` in `Processed` (the TS runner switches to another relay from the list); receiver errors and proposal check failures are `fatal`. A `next_request`/`process_response` for an unknown session id returns `{error: {kind: "unknown-session"}}`; `resume` replaces any live session with the same id.
- wasm exports: `pj_parse_uri(uri) -> String`, `pj_check(psbt, uri, opts_json) -> String`, `pj_start(id, psbt, uri, opts_json) -> String`, `pj_next_request(id, relay) -> String`, `pj_process_response(id, req_id, status, body_b64) -> String`, `pj_resume(id, events_json) -> String`, `pj_version() -> String`; each returns `{"ok": ...}` or `{"error": {"kind", "message"}}`, never throws. One `thread_local!` Engine.
- `pj-test-receiver` (feature `test-env`): a v2 receiver holding one test key and one mainnet P2WPKH UTXO; args `--directory`, `--ohttp-relay`, `--expiry <secs>` (short expiry for the expiry e2e, instead of faking time in the worker); control on `127.0.0.1:3510`: `POST /mode` with `answer|delay:<s>|never|substitute`, `GET /uri` (fresh mailbox each call), `GET /original` (the last received Original as raw tx hex, for the fallback e2e), `GET /utxo` (its UTXO as mempool.space prevout JSON). Its proposal input carries `witness_utxo` (P2TR signers in Node need every prevout). It never talks to a backend.

- [ ] **Step 1: Write the failing tests** in `tests/roundtrip.rs` (two mailroom instances started by the test from `PAYJOIN_MAILROOM_BIN`, skipped with a message when unset locally, failing when `CI` is set):
  - `roundtrip_post_poll_proposal`; `resume_after_post_and_after_poll` (drop the Engine, new Engine, `resume` from stored events, continue to proposal);
  - `fixture_events_replay` (the committed fixture from this rev resumes to `polling`);
  - `expired_uri_resume_is_expired`; `v1_uri_parses_as_v1_and_start_refuses`;
  - `garbage_relay_response_is_transient`; `receiver_error_is_fatal`;
  - `oversize_original_fails_check` (PSBT with a 10 kB `non_witness_utxo`) and `stripped_original_passes_check`;
  - `original_at_receiver_has_no_xpub_keypath_or_nwu` (inspect the decrypted Original in the test receiver);
  - `contribution_never_leaves_dust_change` (change 600 sats above dust, recommended 1,000 → contribution 600 accepted, change stays at dust limit).
- [ ] **Step 2: Run** `cd payjoin-send-rs && PAYJOIN_MAILROOM_BIN=/tmp/claude-1000/s/723615678081/scratchpad/pjbin/bin/payjoin-mailroom cargo test --locked`. Expected: FAIL.
- [ ] **Step 3: Implement** the engine, the wasm wrappers and the test receiver.
- [ ] **Step 4: Run** the same. Expected: PASS. Also `cargo build --target wasm32-unknown-unknown --release`. Expected: builds.
- [ ] **Step 5: Commit** `git commit -m "feat(payjoin-send): sender engine over rust-payjoin with resume and error classes"`

---

### Task 2: Web build, worker and CI

**Files:**
- Create: `scripts/build-payjoin-wasm.sh`, `public/wasm/payjoin/*` (generated, committed), `public/workers/payjoin.worker.js` (hand-written plain JS)
- Modify: `package.json` (`"build:wasm"` runs both scripts; add `"build:wasm:payjoin"`), `.github/workflows/ci.yml` (job `payjoin-rs`: `apt-get install -y clang`, rust toolchain with `wasm32-unknown-unknown`, `Swatinem/rust-cache` workspaces `payjoin-send-rs`, `cargo test --locked` with the mailroom installed from the pinned rev, then `bash scripts/build-payjoin-wasm.sh` to prove the wasm builds (artifacts committed, as for Boltzmann; no byte diff check)), `CLAUDE.md` (build notes next to Boltzmann)

**Interfaces:**
- Worker protocol: request `{ id: number, fn: "parse_uri"|"check"|"start"|"next_request"|"process_response"|"resume"|"version", args: unknown[] }`, reply `{ id, result: string /*JSON*/ }` or `{ id, error: string }` for load failures. WASM loaded exactly like `public/workers/boltzmann.worker.js` `initWasm()` (fetch glue, blob import, `module_or_path` absolute URL).

- [ ] **Step 1:** Script: `cd payjoin-send-rs && wasm-pack build --target web --release --out-dir ../public/wasm/payjoin -- --no-default-features --features wasm && rm -f ../public/wasm/payjoin/{.gitignore,package.json}`.
- [ ] **Step 2: Run** `pnpm build:wasm:payjoin`. Expected: `public/wasm/payjoin/payjoin_send_rs_bg.wasm` exists; note its size in the PR notes.
- [ ] **Step 3:** Write the worker. Test it in Task 4 through the facade.
- [ ] **Step 4: Commit** `git commit -m "build(payjoin-send): WASM build, worker and CI job"`

---

### Task 3: Native commands and binary request bodies

**Files:**
- Modify: `src-tauri/Cargo.toml` (`payjoin-send-rs = { path = "../payjoin-send-rs" }`, copy the `[patch.crates-io]` entries), `src-tauri/src/lib.rs` (register commands, `.manage(payjoin::Payjoin::default())`), `src-tauri/src/http.rs:26` (`Req.body_b64: Option<String>`, decoded and sent as bytes when present; `body` unchanged), `src/lib/platform.ts:102-110` (`nativeFetch`: when the request body is binary, send `body_b64` instead of `body`)
- Create: `src-tauri/src/payjoin.rs`
- Test: Rust unit tests in `src-tauri/src/http.rs` and `src-tauri/src/payjoin.rs`; `src/lib/__tests__/platform-binary-body.test.ts`

**Interfaces:**
- Commands (each returns the same JSON string as the wasm export): `payjoin_parse_uri(uri)`, `payjoin_check(psbt, uri, opts)`, `payjoin_start(id, psbt, uri, opts)`, `payjoin_next_request(id, relay)`, `payjoin_process_response(id, req_id, status, body_b64)`, `payjoin_resume(id, events)`, `payjoin_version()`. State: `pub struct Payjoin(Mutex<payjoin_send_rs::Engine>)`.
- `nativeFetch` binary rule: body is binary when `init.body` is a `Uint8Array`/`ArrayBuffer`/`Blob` or `content-type` is `message/ohttp-req`; read with `req.arrayBuffer()` and base64-encode.

- [ ] **Step 1: Write failing tests:** Rust `http_body_b64_sends_exact_bytes` (local test server echoes bytes), `payjoin_commands_roundtrip_parse_uri`; TS `binary body goes as body_b64, text body unchanged` (mock `invoke`).
- [ ] **Step 2: Run** `cd src-tauri && cargo test --locked` and `pnpm vitest run src/lib/__tests__/platform-binary-body.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** both. Expected: PASS. Then `pnpm type-check`.
- [ ] **Step 5: Commit** `git commit -m "feat(payjoin-send): native Payjoin commands and binary request bodies"`

---

### Task 4: TS engine facade (lazy) and the fake engine

**Files:**
- Create: `src/lib/payjoin/engine.ts`, `src/lib/payjoin/engine-web.ts`, `src/lib/payjoin/engine-native.ts`, `src/lib/payjoin/types.ts`, `src/lib/payjoin/__tests__/fake-engine.ts`
- Test: `src/lib/payjoin/__tests__/engine.test.ts`

**Interfaces:**
- `types.ts`: `ParsedUri`, `PjInfo`, `SendOptions` (camelCase: `feeContributionSat`, `changeIndex?`, `minFeeRate`, `lockOutput`), `HttpReq`, `Processed`, `ResumeState`, `EngineError { kind: string; message: string }` mirroring Task 1.
- `engine.ts`: `export interface PayjoinEngine { parseUri(uri: string): Promise<ParsedUri>; check(psbtB64: string, uri: string, o: SendOptions): Promise<void>; start(id: string, psbtB64: string, uri: string, o: SendOptions): Promise<string[]>; nextRequest(id: string, relay: string): Promise<HttpReq>; processResponse(id: string, reqId: string, status: number, bodyB64: string): Promise<Processed>; resume(id: string, events: string[]): Promise<ResumeState>; version(): Promise<string> }` and `export function loadPayjoinEngine(): Promise<PayjoinEngine>` (singleton; `IS_NATIVE = process.env.NEXT_PUBLIC_DESKTOP === "1"` inlined like `boltzmann-compute.ts:30`; each side reached by dynamic `import()` so neither is in a shared chunk). An `unknown-session` error (worker restarted, webview reloaded while the native engine kept or lost state) makes the caller `resume` from stored events and retry once. Errors from the JSON `{error}` are thrown as `PayjoinEngineError` (`kind`, `message`).
- `fake-engine.ts`: `createFakeEngine(script: Partial<Record<keyof PayjoinEngine, ...>>): PayjoinEngine` for unit and component tests.
- `export async function relayPost(req: HttpReq): Promise<{ status: number; bodyB64: string }>`: `fetch(req.url, { method: "POST", body: base64ToBytes(req.bodyB64), headers: { "content-type": req.contentType } })`; network errors returned as status 0.

- [ ] **Step 1: Write failing tests:** facade picks native when the env flag is set (mock both modules); JSON error becomes `PayjoinEngineError`; singleton loads once; `relayPost` sends bytes and maps a network error to status 0.
- [ ] **Step 2: Run** `pnpm vitest run src/lib/payjoin/__tests__/engine.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "feat(payjoin-send): lazy engine facade for web and apps"`

---

### Task 5: BIP21 / BIP321 parsing

**Files:**
- Create: `src/lib/payjoin/bip21.ts`
- Test: `src/lib/payjoin/__tests__/bip21.test.ts`

**Interfaces:**
- `export interface PaymentRequest { address: string; amountSat: number | null; label: string | null; message: string | null; pj: string | null; pjos: boolean | null; uri: string }`
- `export type Bip21Error = "not-bip21" | "bad-amount" | "unknown-required" | "network"`
- `export function parseBip21(text: string, network: BitcoinNetwork): PaymentRequest | { error: Bip21Error }` - scheme and keys case-insensitive; address lowercased when bech32; `amount` parsed as an exact decimal string to sats (no floats; at most 8 decimals); `pj`/`req-pj` and `pjos`/`req-pjos` accepted; any other `req-` key → `unknown-required`; address validated with the app's network-aware validator.

- [ ] **Step 1: Write failing tests:** `"BITCOIN:BC1Q...?AMOUNT=0.0001&PJ=HTTPS%3A..."` (uppercase whole URI) → amount 10,000 and pj decoded; `amount=0.1` → 10,000,000 (no float error); `amount=0.000000001` → bad-amount; `req-pj` accepted; `req-foo` → unknown-required; `pj` percent-decoded once; testnet address on mainnet → network; plain address → `not-bip21`.
- [ ] **Step 2: Run** `pnpm vitest run src/lib/payjoin/__tests__/bip21.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "feat(payjoin-send): BIP21/BIP321 payment request parser"`

---

### Task 6: PSBT work on the user's side

**Files:**
- Create: `src/lib/payjoin/psbt.ts`
- Modify: `src/lib/wallet/psbt-builder.ts` (export the private `payment(key, chain, index)` at l.71 as `walletPayment`, and the private reservation id at l.301 as `walletId(key: WalletKey): string`)
- Test: `src/lib/payjoin/__tests__/psbt.test.ts`

**Interfaces:**
- `export const PJ_MAX_ORIGINAL_BYTES = 5200`
- `export function stripForPayjoin(psbtB64: string): string` - drops `nonWitnessUtxo` from inputs that have `witnessUtxo` and a segwit script, plus global xpubs and all derivations.
- `export function rawToFinalizedPsbt(unsignedPsbtB64: string, rawTxHex: string): string` - copies each input's scriptSig/witness into `finalScriptSig`/`finalScriptWitness`; throws when the unsigned tx differs.
- `export function estimateSignedOriginalBytes(nIn: number, nOut: number, scriptType: ScriptType): number`
- `export interface OwnInput { outpoint: string; chain: 0 | 1; index: number }`
- `export function rebuildMetadata(proposalB64: string, key: WalletKey, own: OwnInput[], changeIndex: number | null, prevTxHex: Map<string, string>): string` - for own inputs: `bip32Derivation` or `tapBip32Derivation`/`tapInternalKey`, `witnessUtxo`, `nonWitnessUtxo` (non-taproot), `redeemScript` (p2sh-p2wpkh); change output found by script regains its derivation; `PSBT_GLOBAL_XPUB`; recipient inputs: must be finalized and carry UTXO data, `witnessUtxo` derived from `nonWitnessUtxo` when absent.
- `export type RecipientSigCheck = { index: number; result: "valid" | "invalid" | "unchecked" }`
- `export function verifyRecipientInputs(proposalB64: string, ownOutpoints: Set<string>): RecipientSigCheck[]` - P2WPKH (BIP143 sighash) and P2TR key path (BIP341 sighash, needs every prevout) verified with @noble/curves; other types `unchecked`.
- `export type Sign2Mismatch = "inputs" | "outputs" | "locktime" | "version" | "sequence" | "unsigned-own-input" | "not-tx"`
- `export function checkSign2(proposalB64: string, returned: string, ownOutpoints: Set<string>, network: BitcoinNetwork): { ok: true; finalTxHex: string } | { ok: false; diffs: Sign2Mismatch[] }` - compares the unsigned transaction (outpoints in order, sequences, outputs, locktime, version); accepts PSBT (b64/hex) or raw tx; re-inserts the recipient's `final_script_*` from the proposal; finalizes and extracts.
- `export function claimFromSession(originalTxHex: string, proposalB64: string): PayjoinClaim` - inputs: original outpoints `s`, others `r`; outputs: an output whose script matches an original non-payment output is `s`, the rest `r`.
- `export function feeContribution(change: number | null, changeAddress: string | null, feeRate: number, recipientType: ScriptType): number` - `0` without change; else `max(0, min(feeRate * INPUT_VB[vbKey(recipientType)], change - dustLimit(changeAddress)))`.
- `INPUT_VB` keys are `p2tr|p2wpkh|p2sh|p2pkh` (`coin-selection.ts:270`): `vbKey(t: ScriptType)` maps `p2sh-p2wpkh` → `p2sh`.

- [ ] **Step 1: Write failing tests** (build PSBTs with @scure/btc-signer and the `wallet-create-tx` test key pattern): strip keeps `witnessUtxo`, drops `nonWitnessUtxo` for p2wpkh, keeps it for p2pkh; raw→finalized round trip and refusal on a different tx; metadata rebuild for p2wpkh, p2tr, p2sh-p2wpkh; reduced change regains its derivation; recipient `witnessUtxo` derived from `nonWitnessUtxo`; non-finalized recipient input refused; recipient sig valid/invalid for P2WPKH and P2TR; Sign 2: tampered output, extra input, reordered own inputs, unsigned own input refused, dropped recipient finals accepted, raw tx return accepted; claim from session; fee contribution at dust edge and without change.
- [ ] **Step 2: Run** `pnpm vitest run src/lib/payjoin/__tests__/psbt.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS. Also `pnpm vitest run src/lib/wallet` (builder unchanged).
- [ ] **Step 5: Commit** `git commit -m "feat(payjoin-send): strip, rebuild, verify and check the Payjoin PSBTs"`

---

### Task 7: Session records and storage

**Files:**
- Create: `src/lib/payjoin/store.ts`
- Modify: `src/lib/platform.ts` (`wipeNativeData` deletes IDB `aie-payjoin` too; the encrypted backup never includes `payjoin-sessions` or `aie-payjoin`, add a test if the backup enumerates namespaces), `src/components/settings/CacheSettingsPanel.tsx` (its clear leaves Payjoin records alone; the panel states "Payments in progress are kept until they finish.")
- Test: `src/lib/payjoin/__tests__/store.test.ts` (`import "fake-indexeddb/auto"`; native path via `_resetStoreForTest`)

**Interfaces:**
- `PayjoinLock` and `PayjoinProgress` exactly as in spec section 7 (`state` union included).
- `export interface PayjoinStore { open(): Promise<{ lock: PayjoinLock; progress: PayjoinProgress | null }[]> /* throws StoreUnavailable when IDB fails or the native store is still locked; never returns [] on error */; create(s: { lock: PayjoinLock; progress: PayjoinProgress }): Promise<void> /* one atomic write: lock, progress (with the start events) and the used-mailbox hash */; transition(id: string, expectedUpdatedAt: number, lockPatch: Partial<PayjoinLock>, progressPatch?: Partial<PayjoinProgress>): Promise<"ok" | "conflict"> /* compare-and-set on updatedAt, one transaction, serialized per session by an in-tab mutex (on native the read-modify-write runs inside the same queued chain as `nativeStore.write`) */; remove(id: string): Promise<void> /* refuses unless lock.seenAt is set */; isMailboxUsed(hash: string): Promise<boolean> }`
- `PayjoinLock` gains `seenAt?: number` (set when the terminal outcome is displayed) and `sent?: "original" | "payjoin"` (what was broadcast, set before the broadcast request); `state` gains nothing else.
- `export function payjoinStore(): PayjoinStore` - web: IDB `aie-payjoin` with stores `locks`, `progress`, `mailboxes`; native: `nativeStore` namespace `payjoin-sessions` with keys `lock:<id>`, `progress:<id>`, `mailbox:<hash>`, written with one `write(ns, entries)` call per transition.
- `export async function storageIsPersistent(): Promise<boolean>` - `navigator.storage.persisted()` then `persist()`; true on native.

- [ ] **Step 1: Write failing tests:** create/open round trip on both backends; `create` is all-or-nothing (inject a failure: no lock, no progress, no mailbox mark); lock without progress returned as such; `transition` with a stale `updatedAt` returns `conflict` and changes nothing; `remove` without `seenAt` refused; `open` throws `StoreUnavailable` when IDB open fails and while the native store is locked; `storageIsPersistent` true/false/refused paths; mailbox set survives `remove`; records survive the cache clear; `wipeNativeData` deletes the IDB.
- [ ] **Step 2: Run** `pnpm vitest run src/lib/payjoin/__tests__/store.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "feat(payjoin-send): xpub-free session records on web and in the apps"`

---

### Task 8: Session machine, runner and chain watch

**Files:**
- Create: `src/lib/payjoin/machine.ts` (pure), `src/lib/payjoin/runner.ts` (I/O loop), `src/lib/payjoin/lease.ts`, `src/hooks/usePayjoinSessions.ts`
- Test: `src/lib/payjoin/__tests__/machine.test.ts`, `runner.test.ts`, `lease.test.ts`

**Interfaces:**
- `machine.ts`: `export type PjEvent = { t: "posted" } | { t: "waiting" } | { t: "proposal"; psbt: string } | { t: "fatal"; error: string } | { t: "transient" } | { t: "expired" } | { t: "replay-failed" } | { t: "signed"; tx: string } | { t: "broadcast"; txid: string } | { t: "spent"; by: "original" | "payjoin" | "other"; confirmed: boolean } | { t: "dropped" } | { t: "stop" } | { t: "keep-waiting" } | { t: "cancel-in-wallet" }` and `export function step(lock: PayjoinLock, e: PjEvent, now: number): { lock: Partial<PayjoinLock>; screen: PjScreen }` with `PjScreen = "waiting" | "check" | "sign2" | "send" | "stop" | "paid-payjoin" | "paid-fallback" | "spent-elsewhere" | "watching"`. Rules from spec sections 6 and 8 (fatal after first POST → stop; expiry → stop; replay failure → stop; `spent` decides terminal states; `confirming` + `dropped` → stop).
  - Machine rules added after review: `signed` stores `payjoinTxid` and `signedPayjoin` (from `checkSign2().finalTxHex`) before any broadcast; a spend of an own outpoint by `payjoinTxid` in any state → `confirming`/`paid-payjoin`, by `originalTxid` → `paid-fallback` (or confirming it when `sent === "original"`); by any other tx → `spent-elsewhere`, terminal, every coin of the session unlocked (one input spent elsewhere kills the original). `dropped` only after the sent tx is missing from both outspends and `/tx/<txid>/status` on two checks at least 10 minutes apart. A lock without progress (crash inside `create` is impossible, but a progress read failure is not) → stop screen with "Send the original now".
- `runner.ts`: `export function runSession(id: string, deps: { engine: PayjoinEngine; store: PayjoinStore; relayPost: typeof relayPost; outspends: (network: BitcoinNetwork, txid: string) => Promise<MempoolOutspend[]>; txStatus: (network: BitcoinNetwork, txid: string) => Promise<"not-found" | "error" | "confirmed" | "mempool">; now: () => number; sleep: (ms: number) => Promise<void>; visible: () => boolean }, signal: AbortSignal): AsyncIterable<{ lock: PayjoinLock; screen: PjScreen }>`. One cycle: chain watch (outspends of each own outpoint's parent tx, indexed by vout), then engine request/response; `events_appended` and the lock patch written via `store.transition` before yielding. Backoff for transient: 2 s doubling to 60 s; poll requests back to back (long-poll). After a restart, `resume` first; never re-sends a stored request.
  - The chain watch runs for every non-deleted session on every cycle, expired and "cancel in my wallet" ones included, using the session's own network; only relay polling stops at expiry. All writes go through `store.transition` with the last `updatedAt`; on `conflict` the runner reloads the record and re-evaluates.
- `lease.ts`: `export function acquireLease(id: string, onLost: () => void): Promise<{ release(): void } | null>` - Web Locks `navigator.locks.request("aie-payjoin:" + id, { ifAvailable: true })` when available, else a localStorage lease `{ tab, until }` refreshed every 10 s with 30 s expiry; `BroadcastChannel("aie-payjoin")` mirrors `{ id, lock, screen }` to other tabs.
- `PayjoinSessionsProvider` (mounted once in `AppShell`, above both `SiteHeader` and `NativeShell`) and `usePayjoinSessions(): { sessions: { lock: PayjoinLock; screen: PjScreen }[]; openCount: number; status: "ok" | "unavailable"; register(id: string): void; act(id: string, e: PjEvent): void; markSeen(id: string): void }`. Start-up load waits for the native store unlock (AppLock `openStore`) and loads the engine only when a record exists; `StoreUnavailable` sets `status: "unavailable"` ("A Payjoin payment on this device cannot be tracked right now") instead of showing no sessions. `register` hands a session created by the dialog to the runner. `act` from a tab without the lease is sent over the BroadcastChannel to the lease holder, which applies it; with no holder, the tab acquires the lease first. Relay polling only while `document.visibilityState === "visible"` (native desktop: always; Android: on resume).

- [ ] **Step 1: Write failing tests:**
  - machine: every transition in the spec table, including `confirming` → `dropped` → stop and fatal before the first POST attempt vs after.
  - runner (fake engine, fake store, fake clock): happy path writes lock before the first `relayPost`; crash after lock write → resume posts once; crash after POST → resume polls, no second POST; transient backoff sequence; expiry with a waiting proposal → stop; replay failure → stop; outspends: by original → paid-fallback, by payjoin → paid-payjoin, by other → spent-elsewhere; terminal + 1 confirmation → `store.remove` called, mailbox kept; hidden tab does not poll.
  - lease: second tab cannot acquire; takeover after expiry; channel mirrors state.
  - added after review: reload between broadcast and the `confirming` write → outspends by `payjoinTxid` → confirming (not spent-elsewhere); expired session + outspends by the original → paid-fallback; terminal outcome not removed until `markSeen`; one outspends miss right after broadcast does not fire `dropped`, two misses 10 minutes apart do; one own input spent by a third tx → spent-elsewhere, all coins unlocked; signet session watched with signet; two runners racing (Stop vs proposal) → one wins via `conflict`, the other re-evaluates, nothing lost; `act` from a non-holder tab is applied by the holder; `unknown-session` → resume and retry; `StoreUnavailable` → `status: "unavailable"`; provider mounted once → one runner per session in a tab.
- [ ] **Step 2: Run** `pnpm vitest run src/lib/payjoin/__tests__`. Expected: new tests FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "feat(payjoin-send): session machine, runner, chain watch and tab lease"`

---

### Task 9: Shared signing pieces

**Files:**
- Create: `src/components/wallet/sign/SignStep.tsx` (moved `SignStep`, `AnimatedQr`, `Built`, the warnings builder as `buildWarnings(...)`)
- Modify: `src/components/wallet/CreateTxDialog.tsx` (imports them; behavior unchanged)
- Test: existing `src/components/wallet/__tests__/CreateTxDialog.test.tsx` and `e2e/wallet-create-tx.spec.ts` stay green

**Interfaces:**
- `export function SignStep(p: { built: Built; amount: number; network: BitcoinNetwork; onExported: () => void; onSigned: (payload: string) => void; check?: (payload: string) => { ok: true; payload: string } | { ok: false; diffs: string[] }; deviceLines?: React.ReactNode })` - `check` defaults to today's `matchSigned` + `parseLocalTx` logic; `deviceLines` replaces the one-output device-verify block when given.

- [ ] **Step 1: Run** `pnpm vitest run src/components/wallet` to record the baseline. Expected: PASS.
- [ ] **Step 2: Move** the pieces; add the two optional props.
- [ ] **Step 3: Run** the same plus `pnpm type-check`. Expected: PASS, unchanged.
- [ ] **Step 4: Commit** `git commit -m "refactor(wallet): share the signing step with the Payjoin dialog"`

---

### Task 10: Entry, signer question and Payjoin plans

**Files:**
- Modify: `src/components/wallet/CoinSelector.tsx` (recipient field: URI paste and an `InputExtras` QR button; banner; plan chips and fit sort; `PlanCard` create button opens `PayjoinDialog` in Payjoin mode), `src/components/wallet/useCoinControl.ts` (holds `request: PaymentRequest | null` in memory; `to=` keeps the address only)
- Create: `src/lib/payjoin/plans.ts`, `src/lib/payjoin/signer.ts`, `src/components/wallet/payjoin/PayjoinBanner.tsx`, `src/components/wallet/payjoin/SignerQuestion.tsx`
- Test: `src/lib/payjoin/__tests__/plans.test.ts`, `src/components/wallet/__tests__/PayjoinEntry.test.tsx` (jsdom, fake engine)

**Interfaces:**
- `plans.ts`: `export interface PayjoinFit { sameType: boolean; oneInput: boolean; hasChange: boolean; fitsSize: boolean; roundAmount: boolean; score: number }`, `export function payjoinFit(plan: CoinSelectionPlan, walletType: ScriptType, recipientType: ScriptType): PayjoinFit` (score = 4·sameType + 2·oneInput + 2·hasChange; `fitsSize` false removes the plan from Payjoin mode), `export function rankForPayjoin(entries, fits): entries` (stable sort by score within the privacy-first order).
- `signer.ts`: `export type SignerDevice = "ledger"|"coldcard"|"jade"|"keepkey"|"keystone"|"passport"|"seedsigner"|"software"|"trezor"|"bitbox02"|"other"`; `getSigner(walletId: string): SignerDevice | null`, `setSigner(walletId, d)` in localStorage `ami-signer-<walletId>` (walletId = the psbt-builder reservation id, independent of backend); `signerSupport(d): "ok" | "unverified" | "blocked"`.
- Mode switch: when the recipient field parses as `PaymentRequest` with `pj`, the facade's `parseUri` decides: v2 not expired + wallet not p2pkh + signer not blocked → Payjoin mode; otherwise a one-line reason and normal mode. "Pay normally instead" clears Payjoin mode, keeps address and amount.
- Fixed amount: amount field filled; when edited to a different value, "The request asks for X" shows, and the dry run refuses it at Review.
- Same-address guard: an open session to the same address blocks with "Open it". The used-mailbox check runs here too, at entry, before any signing ("This payment request was already used. Ask the recipient for a new one.").
- Coins locked by an open session are excluded from `adviseCoinSelection` input, cannot be ticked in manual coin control (`useCoinControl.toggle` refuses them, row shows the chip from Task 12), and `CreateTxDialog` refuses a plan containing one (all by outpoint).
- Resume banner above the coin selector when an open session's outpoints belong to the loaded wallet: "A Payjoin payment from this wallet is in progress" with "Open it" (spec section 8).
- en strings for every new key go in `public/locales/en/common.json` in this task (likewise Tasks 11 and 12).

- [ ] **Step 1: Write failing tests:** fit and ranking; used mailbox refused at entry; locked coin cannot be ticked manually; resume banner shown for the matching wallet only; oversize plan hidden in Payjoin mode; paste URI fills address, amount, label and shows the banner; uppercase QR result works; v1-only, expired, P2PKH wallet, Trezor each show their reason and stay normal; signer question asked once per wallet and editable; edited fixed amount shows the note; open session blocks same address; locked coins absent from plans; the URI never appears in `location.hash`.
- [ ] **Step 2: Run** `pnpm vitest run src/lib/payjoin/__tests__/plans.test.ts src/components/wallet/__tests__/PayjoinEntry.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "feat(payjoin-send): payment request entry, signer question and Payjoin plans"`

---

### Task 11: PayjoinDialog

**Files:**
- Create: `src/components/wallet/payjoin/PayjoinDialog.tsx`, `src/components/wallet/payjoin/StopScreen.tsx`, `src/components/wallet/payjoin/CheckStep.tsx`
- Test: `src/components/wallet/__tests__/PayjoinDialog.test.tsx` (jsdom, fake engine, fake store)

**Interfaces:**
- `PayjoinDialog(p: { sessionId?: string; plan?: CoinSelectionPlan; request?: PaymentRequest; feeRate?: number; query?: string; scriptType?: ScriptType; infos?: readonly WalletAddressInfo[] /* absent when opened from the pill without a wallet: waiting, watching, stop and send-the-original work; Check asks to open the wallet */; onSigned: (payload: string, opts: { payjoin: { claim: PayjoinClaim; sessionId: string; sent: "original" | "payjoin" } }) => void /* payload: the finalized PSBT with witnessUtxo on every input (own and recipient), never raw hex, so the local result knows every prevout and the fee with no backend lookup */; onClose: () => void })` - new payment from `plan` + `request`, or resume from `sessionId` at the session's screen.
- Steps and copy per spec section 6 (stepper "Review · Sign 1 · Recipient · Check · Sign 2 · Send"; Review adds options, endpoint host, expiry, signer, the two-signature line, the persistence line and the non-persistent storage warning from Task 7). Review runs `engine.check(stripForPayjoin(unsigned))` and shows any error before signing.
- Sign 1: `SignStep` with `check` accepting a fully signed PSBT or a raw tx (`rawToFinalizedPsbt`); then, in order: `stripForPayjoin`, size check, `engine.start` (in memory, gives the events with the reply key), `store.create({ lock (state waiting), progress (with those events), mailbox hash })` in one atomic write, `register(id)`; only then the runner makes the first POST. If `create` fails: no POST, the session is dropped from the engine and the dialog says "This payment could not be saved on this device. Pay normally instead." with the signed original offered through the normal send path.
- Check: fetches the own inputs' parent tx hex (non-taproot) from the backend, which already knows them from the wallet scan, then `rebuildMetadata` (needs the wallet loaded: otherwise "Open this wallet to continue" with the wallet's name if saved), `verifyRecipientInputs`, plain-words summary (added coins, payment unchanged, extra fee vs the limit), substitution confirm when allowed, PR 1 `PayjoinCard` on the proposal with `you: "s"` (add an optional `you?: Party` prop to `PayjoinCard` and `TxStage`'s `payjoin` prop that relabels that party "You"), "Send the original instead".
- Sign 2: `SignStep` with `check = checkSign2` and `deviceLines` listing payment output (now with the recipient's added amount), change, fee, net cost.
- Stop screen: three choices (spec section 8). "Send the original now" sets `sent: "original"` via `transition`, then goes through `onSigned(originalAsFinalizedPsbt, { payjoin: { ..., sent: "original" } })` → local result → Before You Send → BroadcastDialog (BroadcastDialog needs a `ScoringResult`, so it is never opened directly). After success the session shows "Sent normally, confirming", never the stop screen again.
- Review also shows: "Your backend (mempool.space or your own) already knows these coins from the wallet scan. Payjoin hides who owns what from everyone else." (spec section 2), the persistence line and, when `storageIsPersistent()` is false, the warning.
- Waiting screen shows elapsed time, expiry, relay host and "Waiting for the recipient's wallet. Bull Bitcoin and Cake Wallet answer when the recipient's app is open."

- [ ] **Step 1: Write failing tests:** each step and transition; call order on fakes: start → create → register → first POST; `create` rejects → no POST and the pay-normally message; opened from the pill with no wallet props → waiting/stop work, Check asks to open the wallet; "Send the original now" success → "Sent normally, confirming"; onSigned payload is a PSBT with witnessUtxo on every input; waiting screen shows elapsed, expiry, relay host and the wallet-app line; non-persistent storage warning shown at Review; backend line shown at Review; dry-run error at Review; the two-signature copy; defaults (fee help on with change, off without; fixed address on); reuse refused; Check without the wallet loaded asks to open it; substitution confirm; "Send the original instead" from Check and Sign 2; stop screen's three paths; resume from a stored session lands on the right step.
- [ ] **Step 2: Run** `pnpm vitest run src/components/wallet/__tests__/PayjoinDialog.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement** (frontend-design pass for the stepper and the waiting screen).
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "feat(payjoin-send): the Payjoin dialog from Review to Sign 2 and the stop screen"`

---

### Task 12: Send path, resume entry points and coin locks

**Files:**
- Modify: `src/components/wallet/CoinSelector.tsx`, `src/components/flows/WalletResults.tsx:95-99` (`spend.onSigned` gains the optional `opts`), `src/hooks/useScanner.ts` (`ScanOptions` from PR 1 gains `payjoin?: { claim: PayjoinClaim; sessionId: string }`; `handleSubmit` accepts `opts.payjoin` for a local payload and keeps it in state; `handleBroadcastSuccess` writes `tx=<txid>&pj=<formatPayjoinClaim(claim)>` and moves the session to `confirming`), `src/hooks/useAnalysis.ts` + `src/lib/analysis/run-local-analysis.ts:44-48` (`parentIds`/`outputAddresses` skip inputs and outputs the claim marks `r`; `countLookups` matches), `src/components/results/Results.tsx` and `EvidencePanel.tsx` (a local tx with a claim shows the card with "You"; a hash-routed `#tx=..&pj=..` whose txid equals an open or recently finished session's `payjoinTxid` also gets `you: "s"`), `src/components/flows/BroadcastDialog.tsx` (on `rejected` or `unknown` for a Payjoin: outspends of own outpoints decide `paid-fallback` or the stop screen), `src/components/chrome/SiteHeader.tsx:135` and `src/components/native/NativeShell.tsx` (pill "Payjoin payment in progress (n)", like `TorPill`), `src/components/wallet/WalletUtxoList.tsx` + `HintChip.tsx` (`{ kind: "payjoin" }` chip "In a Payjoin payment"), `src/components/settings/AdvancedSettings.tsx` and the native `SettingsPane` ("Payjoin relay": optional https URL, validated)
- Create: `src/components/wallet/payjoin/PayjoinPill.tsx`, `src/lib/payjoin/relays.ts` (`RELAYS`, `pickRelay(directoryOrigin: string, custom: string | null, exclude?: string[], random?: () => number): string /* compares full origins (scheme, host, port), so localhost:3502 is allowed next to a localhost:3501 directory; `exclude` holds relays that failed decapsulation */`)
- Test: `src/components/__tests__/PayjoinPill.test.tsx`, `src/lib/analysis/__tests__/run-local-analysis-payjoin.test.ts`, `src/lib/payjoin/__tests__/relays.test.ts`, additions to `src/hooks/__tests__/useScanner.test.tsx`

- [ ] **Step 1: Write failing tests:** local analysis with a claim never requests recipient parents or output addresses; broadcast success writes the `pj` hash and state `confirming`; broadcast rejected + original seen in outspends → paid-fallback; broadcast "unknown" + outspends show the Payjoin → confirming; `#tx=<payjoinTxid>&pj=..` shows "You" when a session matches; local result from the finalized PSBT shows totals with zero backend requests; rejected + nothing → stop screen; pill shows the count and opens the dialog at the session's step; UTXO chip and advisor exclusion work with a wallet from another backend (different `walletKey`, same outpoints); relay pick never returns the directory origin but allows another port on the same host, skips excluded relays, honors the custom relay, rejects non-https.
- [ ] **Step 2: Run** the listed tests. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** them plus `pnpm test`. Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "feat(payjoin-send): broadcast, resume pill, coin locks and relay setting"`

---

### Task 13: Translations

- [ ] **Step 1:** Run `pnpm vitest run src/lib/__tests__/locale-parity.test.ts`; expected FAIL on `wallet.payjoin.*`.
- [ ] **Step 2:** Translate into es (Castilian tuteo), fr, de, pt, pl. "Payjoin" untranslated, placeholders kept, no em dashes.
- [ ] **Step 3:** Rerun parity and `grep -P "\x{2014}" public/locales/*/common.json`. Expected: PASS, no output.
- [ ] **Step 4: Commit** `git commit -m "i18n(payjoin-send): translate Payjoin sending"`

---

### Task 14: End-to-end against a real local Payjoin stack

**Files:**
- Create: `e2e/payjoin-send.spec.ts`, `e2e/helpers/payjoin-stack.ts`, `scripts/payjoin-test-stack.sh`
- Modify: `playwright.config.ts` (when `PAYJOIN_E2E=1`: `webServer` entries for the stack script, ports 3501 directory, 3502 relay, 3510 bot control), `e2e/bundle-split.spec.ts`, `e2e/native/` (a `payjoin.spec.ts` using `mockTauri` with `payjoin_*` commands answered by the Task 4 fake engine), `.github/workflows/ci.yml` (`e2e` job: build mailroom and bot at the pinned rev with `BITCOIND_SKIP_DOWNLOAD=1`, set `PAYJOIN_E2E=1`)
- Build: the e2e web build uses `NEXT_PUBLIC_PAYJOIN_TEST=1` so the relay list is `http://localhost:3502` (a separate `out-payjoin/` if a flag-free `out/` is needed for the rest of the suite)

**Interfaces:**
- `payjoin-stack.ts`: `export async function botMode(m: "answer" | `delay:${number}` | "never" | "fallback" | "substitute"): Promise<void>`, `export async function botUri(): Promise<string>` (fresh mailbox per test), `export function relayRequestCount(): Promise<number>` (via the mailroom's log or a counting proxy in the stack script).
- Wallet and signing reuse `e2e/wallet-create-tx.spec.ts` (`mockWallet`, mainnet P2TR test key, Node-side `Transaction.fromPSBT(..).sign(MASTER)`); the bot uses mainnet addresses.
- The backend is Playwright `page.route`, unreachable from the bot, so `payjoin-stack.ts` holds a stateful mock: `export function chainMock(page: Page): Promise<{ mine(): void; injectBroadcast(hex: string): void; broadcasts: string[] }>` records `POST /api/tx`, serves `/api/tx/<txid>` for broadcast txs with prevouts (the wallet's own plus the bot's from `GET /utxo`), `/status`, and outspends from the recorded spends; `mine()` confirms them. The fallback test reads `GET /original` and calls `injectBroadcast`.

- [ ] **Step 1: Write the specs** (each with request listeners for the leak checks):
  - happy path at 1440 and 390: paste URI → plan → Sign 1 → waiting → Check (both card views) → Sign 2 → Before You Send → broadcast → confirming → paid; hash `#tx=..&pj=..` shows "You".
  - reload while waiting → pill → resume → completes; new browser context with the same storage state → resumes; wallet not loaded at Check → asks to open it → continues.
  - bot `never`, then `injectBroadcast(original)` → paid-fallback; bot started with `--expiry 20` and the test waiting past it → stop screen → "Send the original now" → BroadcastDialog with the stored tx; broadcast route returns 400 → outspends decide.
  - reuse of a used URI refused; same-address guard; locked coins absent from plans; two tabs → `relayRequestCount` grows as for one.
  - leaks: no request contains the xpub (from the descriptor) or `pj=`/the URI; no backend request for the bot's input txid or the bot's output address before broadcast; `location.hash` never contains `pj=https`.
  - bundle-split: `/`, a tx scan and a wallet scan without a URI never request `/workers/payjoin.worker.js`, `/wasm/payjoin/` or a chunk containing the marker `loadPayjoinEngine`.
  - native: happy path and reload resume with `http_fetch` `body_b64` bodies and the in-memory store, the `payjoin_*` commands answered in tauri-mock by the fake engine from Task 4 (the Rust engine itself is covered by Task 1 and `cargo test`).
- [ ] **Step 2: Run** `bash scripts/payjoin-test-stack.sh check && NEXT_PUBLIC_PAYJOIN_TEST=1 pnpm build && PAYJOIN_E2E=1 pnpm exec playwright test e2e/payjoin-send.spec.ts e2e/bundle-split.spec.ts`. Expected: PASS after fixes; review the screenshots.
- [ ] **Step 3: Run** `pnpm build:desktop && mv out out-native && pnpm test:e2e --project=native`. Expected: PASS.
- [ ] **Step 4: Commit** `git commit -m "test(payjoin-send): end-to-end against a local Payjoin stack, leak and lazy-load checks"`

---

### Task 15: Docs, verification, review, manual signet run

**Files:** `docs/wallet-roadmap.md` (Phase 4: Payjoin sending v2 done), `docs/development-guide.md` (engine, records, worker, native commands, relay list, version pin), `CLAUDE.md` (payjoin-send-rs build notes), the in-app help entry (what Payjoin is, the two signatures, signer table), `CHANGELOG.md` `[Unreleased]`.

- [ ] **Step 1: Write the docs.**
- [ ] **Step 2: Run** `pnpm test && pnpm lint && pnpm type-check && pnpm build`, `cd payjoin-send-rs && cargo test --locked`, `cd src-tauri && cargo test --locked`. Expected: all pass.
- [ ] **Step 3: Run** the full e2e (`pnpm test:e2e`, plus `PAYJOIN_E2E=1` and native projects). Expected: PASS.
- [ ] **Step 4: Run** `pnpm leak-gate`. Expected: clean.
- [ ] **Step 5: Commit** `git commit -m "docs(payjoin-send): Payjoin sending"`
- [ ] **Step 6: Whole-branch review** (fresh reviewer, superpowers:requesting-code-review); fix; rerun Step 2.
- [ ] **Step 7: Manual signet run** against a payjoin-cli v2 receiver (local build): one payment end to end, one reload mid-wait, one fallback. Record results in the PR notes.
- [ ] **Step 8: Stop.** Report to the user; ask before pushing, opening the PR, or asking the tester Arkad for the hardware-wallet signet run.
