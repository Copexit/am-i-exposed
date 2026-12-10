# Payjoin Receive Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let a watch-only wallet receive a BIP77 v2 Payjoin in the desktop app, then Android, then the website: one BIP321 QR, one coin contributed, one signature on the user's signer, the Original broadcast whenever the Payjoin cannot happen.

**Architecture:** A receive module in the existing no-I/O Rust engine (`payjoin-send-rs`, rust-payjoin rev 4cb8471) exposes `recv_*` JSON functions, reached through Tauri commands (apps) or WASM exports (website, Phase 3). TS answers the receiver checklist from wallet data, drives a pure state machine through the existing compare-and-set store, watches only the wallet's own address data, and reuses `SignStep` with a countdown. OHTTP keys come from a relay CONNECT bootstrap (apps), the repo's raw JSON, then a bundled JSON.

**Tech Stack:** Rust (rust-payjoin 1.3.0 at rev 4cb8471, tokio-rustls, Tauri 2), TypeScript strict, React, Next.js 16 static export, @scure/btc-signer, Vitest, Playwright, react-i18next.

**Spec:** `docs/superpowers/specs/2026-12-10-payjoin-receive-design.md` (read it with this plan; section numbers below refer to it).

## Global Constraints

- rust-payjoin pin stays at rev `4cb8471d7d6ef618ba4ba1812d6afbd4544c999d`, `[patch]` entries unchanged; no `io` feature.
- No new dependency in `src-tauri/Cargo.toml` or `package.json`; the tunnel reuses `tokio`, `rustls` 0.23 (ring), `tokio-rustls` 0.26, `webpki-roots` 1, `socks5_connect`, `tor::proxy_url`, `base64`.
- Supported wallets: single-sig P2WPKH, P2TR (key path), P2SH-P2WPKH; no P2PKH, no multisig.
- Fee ceiling: `max_fee_rate = min(50, max(1, fastest))` sat/vB (`fastest` unavailable: 50); min fee rate `None` (sender's `minfeerate` passes through).
- Timers: session 24 h, signature window 15 min from the Original's arrival, proposal window 15 min after posting.
- Open receive sessions: at most 5 per wallet; given-out addresses are never reused; gap warning at 20 consecutive unused given-out addresses.
- Network: backend (mempool.space or the user's own), the payjoin.org/mailroom relays and directories, and `https://raw.githubusercontent.com/Copexit/am-i-exposed/main/src/lib/payjoin/ohttp-keys.json` (fetched only when a receive session is about to start). Never a lookup of the Original's or the Payjoin's txid or of the sender's outpoints; never a direct request to a directory from a user's device.
- All Bitcoin amounts in sats as integers.
- TypeScript strict, no `any`; `"use client"` on interactive components; Tailwind semantic tokens; `motion/react`.
- Copy: never "we", "us" or "our"; no em dashes (the U+2014 character, its `\u2014` escape, `&mdash;`) anywhere; never "proprietary"; "may join", "less reliably" wording; every new key in all six locales (`public/locales/{en,es,pt,de,fr,pl}/common.json`); Spanish Castilian tuteo and "billetera" for wallet; Portuguese "você".
- Memory is very tight: never run `pnpm build`, the full `pnpm test`, or any Playwright run locally; run only the targeted Vitest file (`pnpm exec vitest run <file>`); Rust tests only in `payjoin-send-rs` with `nice cargo test -j 2 --locked ...`; `src-tauri` tests and e2e specs are written here and run in CI.
- Git: `git add <specific files>` only; commit with the repo's configured identity (never `-c user.email` / `-c user.name`); no `Co-Authored-By` or any AI attribution in messages; never push; commit after every task.

## Review Focus

1. Laptop asleep through the signature window, signed copy arriving after the deadline: expected the Original broadcast after a chain check, never a late proposal posted (test in Task 11).
2. The wallet is not loaded when a signature is needed (session resumed from the pill): expected "Open this wallet to sign" with the countdown still running, no crash (test in Task 17).
3. The user switches the app's network while a mainnet session runs: expected the runner keeps using the session's network for every backend call (test in Task 12).
4. A second, unrelated payment to the session address while `posted`: expected it does not decide the Payjoin outcome (only transactions spending the sender's outpoints do), though it shows in the wallet (test in Task 12).
5. Repo key JSON older than the bundled file (the repo's main behind a release): expected the newer `fetchedAt` wins, never a downgrade (test in Task 6).

---

## Phase 0: Spike (engine, round trip, bootstrap)

### Task 1: Receiver session create, poll and resume in the engine

**Files:**
- Create: `payjoin-send-rs/src/receive.rs`
- Modify: `payjoin-send-rs/src/lib.rs` (add `pub mod receive;`, a `recv: HashMap<String, RecvLive>` field on `Engine`, `EngineError::NoPayjoin(String)` with kind `"no-payjoin"`)
- Test: `payjoin-send-rs/src/receive.rs` (`#[cfg(test)] mod tests`)

**Interfaces:**
- Consumes: `HttpReq`, `EngineError`, `ENGINE_VERSION` from `lib.rs`.
- Produces:
  - `pub struct RecvCreated { pub events: Vec<String>, pub uri: String, pub expires_at: u64, pub mailbox_hash: String }`
  - `pub struct RecvProcessed { pub events_appended: Vec<String>, pub outcome: String, pub relay_suspect: bool, pub error: Option<String> }` with outcome one of `"waiting" | "original" | "posted" | "error-posted" | "fallback" | "fatal" | "transient" | "key-rejected"`
  - `pub struct RecvResumed { pub state: String, pub fallback_tx_hex: Option<String> }` with state one of `"polling" | "checking" | "contribute" | "sign" | "posting" | "monitor" | "error" | "fallback" | "closed" | "expired"`
  - `Engine::recv_create(&mut self, id: &str, address: &str, directory: &str, ohttp_keys_b64: &str, expiry_secs: u64, amount_sat: Option<u64>) -> Result<RecvCreated, EngineError>`
  - `Engine::recv_next_request(&mut self, id: &str, relay: &str) -> Result<HttpReq, EngineError>`
  - `Engine::recv_process_response(&mut self, id: &str, req_id: &str, status: u16, body_b64: &str) -> Result<RecvProcessed, EngineError>`
  - `Engine::recv_resume(&mut self, id: &str, events: &[String]) -> Result<RecvResumed, EngineError>`

- [ ] **Step 1: Write the failing tests**

```rust
#[test] fn create_returns_uri_with_pjos0_and_expiry() {
    let mut e = Engine::new();
    let c = e.recv_create("s1", TEST_ADDR, "https://payjo.in", TEST_KEYS_B64, 86_400, Some(120_000)).unwrap();
    assert!(c.uri.to_lowercase().contains("pjos=0"));
    assert!(c.uri.contains("amount=0.0012"));
    assert!(c.expires_at > now_secs() + 86_000);
    assert_eq!(c.events.len(), 1);
}
#[test] fn bad_keys_are_refused() {
    assert_eq!(Engine::new().recv_create("s", TEST_ADDR, "https://payjo.in", "AAAA", 60, None).unwrap_err().kind(), "invalid-options");
}
#[test] fn status_400_with_ohttp_key_problem_is_key_rejected() {
    let mut e = created(); let r = e.recv_next_request("s1", "https://relay.example").unwrap();
    let body = B64.encode(br#"{"type":"https://iana.org/assignments/http-problem-types#ohttp-key","title":"key identifier unknown"}"#);
    assert_eq!(e.recv_process_response("s1", &r.req_id, 400, &body).unwrap().outcome, "key-rejected");
}
#[test] fn other_400_is_transient() {
    let mut e = created(); let r = e.recv_next_request("s1", "https://relay.example").unwrap();
    assert_eq!(e.recv_process_response("s1", &r.req_id, 400, &B64.encode(b"nope")).unwrap().outcome, "transient");
}
#[test] fn resume_after_create_is_polling_and_expired_after_expiry() {
    let c = created_events(); let mut e = Engine::new();
    assert_eq!(e.recv_resume("s1", &c).unwrap().state, "polling");
    assert_eq!(e.recv_resume("s2", &created_events_expiring_in(0)).unwrap().state, "expired");
}
```

`TEST_KEYS_B64` is a key config generated once by the test helper (`payjoin::OhttpKeys` from an `ohttp::KeyConfig` with a fixed seed) and kept as a constant.

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd payjoin-send-rs && nice cargo test -j 2 --locked --lib receive::`
Expected: FAIL (module `receive` not found)

- [ ] **Step 3: Implement the four functions in `receive.rs`**

`ReceiverBuilder::new(address, directory, OhttpKeys::decode(b64))` with `with_expiration(expiry_secs)` and `with_amount`; events through `InMemoryPersister` as `lib.rs` `build` does; `mailbox_hash` = hex SHA-256 of the receiver public key (same as `PjInfo.mailbox_id_hash`). In `recv_process_response`, before the library: `status == 400` and the decoded body contains `http-problem-types#ohttp-key` gives `key-rejected`; any other non-200, a bad base64 body or a body length other than `ENCAPSULATED_MESSAGE_BYTES` is `transient` (the last with `relay_suspect: true`), mirroring `Engine::process_response`. Keep the OHTTP context per `req_id` in memory as the sender does. `recv_resume` maps every `ReceiveSession` variant to the state names above and `Expired(_, fallback)` to `"expired"` with `fallback_tx_hex`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd payjoin-send-rs && nice cargo test -j 2 --locked --lib receive::`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add payjoin-send-rs/src/receive.rs payjoin-send-rs/src/lib.rs
git commit -m "feat(payjoin): receiver create, poll and resume in the engine"
```

### Task 2: Original info and the checklist

**Files:**
- Modify: `payjoin-send-rs/src/receive.rs`
- Test: `payjoin-send-rs/src/receive.rs`

**Interfaces:**
- Consumes: Task 1 `RecvLive` holding `ReceiveSession`.
- Produces:
  - `pub struct OrigInput { pub outpoint: String, pub script_hex: String, pub value: u64, pub script_type: String }` (`"p2wpkh" | "p2tr" | "p2sh-p2wpkh" | "p2sh" | "p2pkh" | "p2wsh" | "other"`)
  - `pub struct OrigOutput { pub script_hex: String, pub value: u64 }`
  - `pub struct OrigParams { pub min_fee_rate_sat_vb: f64, pub max_additional_fee_sat: Option<u64>, pub fee_output_index: Option<usize>, pub output_substitution: bool }`
  - `pub struct OriginalInfo { pub original_psbt_b64: String, pub fallback_tx_hex: String, pub fee_rate_sat_vb: f64, pub version: u8, pub inputs: Vec<OrigInput>, pub outputs: Vec<OrigOutput>, pub params: OrigParams }`
  - `pub struct CheckAnswers { pub broadcast_ok: bool, pub owned: Vec<bool>, pub seen: Vec<bool>, pub outputs: Vec<bool> }`
  - `pub struct RecvChecked { pub events_appended: Vec<String>, pub state: String, pub error: Option<String> }` (`"wants-outputs" | "replyable-error"`)
  - `Engine::recv_original(&self, id: &str) -> Result<OriginalInfo, EngineError>`
  - `Engine::recv_check(&mut self, id: &str, a: &CheckAnswers) -> Result<RecvChecked, EngineError>`

- [ ] **Step 1: Write the failing tests** (fixtures: a P2WPKH Original built in the test with one input carrying only `witness_utxo` and one carrying only `non_witness_utxo`, injected through a `RetrievedOriginalPayload` event)

```rust
#[test] fn original_reports_script_type_from_either_utxo_field() {
    let e = with_original(); let o = e.recv_original("s1").unwrap();
    assert_eq!(o.inputs.iter().map(|i| i.script_type.as_str()).collect::<Vec<_>>(), ["p2wpkh", "p2tr"]);
    assert!(o.inputs.iter().all(|i| !i.script_hex.is_empty() && i.value > 0));
}
#[test] fn checks_pass_to_wants_outputs() {
    let mut e = with_original();
    let r = e.recv_check("s1", &CheckAnswers { broadcast_ok: true, owned: vec![false, false], seen: vec![false, false], outputs: vec![true, false] }).unwrap();
    assert_eq!(r.state, "wants-outputs");
}
#[test] fn owned_input_is_replyable_error() {
    let mut e = with_original();
    let r = e.recv_check("s1", &CheckAnswers { broadcast_ok: true, owned: vec![true, false], seen: vec![false, false], outputs: vec![true, false] }).unwrap();
    assert_eq!(r.state, "replyable-error");
}
#[test] fn wrong_answer_length_is_refused() {
    let mut e = with_original();
    assert_eq!(e.recv_check("s1", &CheckAnswers { broadcast_ok: true, owned: vec![false], seen: vec![false, false], outputs: vec![true, false] }).unwrap_err().kind(), "invalid-options");
}
```

- [ ] **Step 2: Run to verify failure**

Run: `cd payjoin-send-rs && nice cargo test -j 2 --locked --lib receive::`
Expected: FAIL (`recv_original` not defined)

- [ ] **Step 3: Implement `recv_original` and `recv_check`**

`recv_check` applies `apply_broadcast_suitability(Some(FeeRate::BROADCAST_MIN), broadcast_ok)`, then the owned, seen and outputs checklists in that order, marking each `ChecklistItem` with the answer at its index; a length mismatch is `InvalidOptions` before any transition. A replyable error leaves the live state in `HasReplyableError` (Task 4 posts it).

- [ ] **Step 4: Run to verify pass**

Run: `cd payjoin-send-rs && nice cargo test -j 2 --locked --lib receive::`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add payjoin-send-rs/src/receive.rs
git commit -m "feat(payjoin): receiver original info and checklist"
```

### Task 3: Contribute one coin under the fee ceiling

**Files:**
- Modify: `payjoin-send-rs/src/receive.rs`
- Test: `payjoin-send-rs/src/receive.rs`

**Interfaces:**
- Consumes: Task 2 state `WantsOutputs`.
- Produces:
  - `pub struct Candidate { pub outpoint: String, pub value: u64, pub script_hex: String, pub kind: String, pub redeem_script_hex: Option<String> }` (`kind`: `"p2wpkh" | "p2tr" | "p2sh-p2wpkh"`)
  - `pub struct Contributed { pub events_appended: Vec<String>, pub to_sign_b64: String, pub chosen: String, pub receiver_fee_sat: u64, pub sender_fee_sat: u64 }`
  - `Engine::recv_contribute(&mut self, id: &str, candidates: &[Candidate], max_fee_rate_sat_vb: f64) -> Result<Contributed, EngineError>` (errors `NoPayjoin("no-coin" | "fee-limit" | "too-large")`)
  - `Engine::recv_to_sign(&self, id: &str) -> Result<String, EngineError>`

- [ ] **Step 1: Write the failing tests** (P2WPKH receiver input, 68 vB, ceiling 50)

```rust
#[test] fn own_sender_covering_full_fee_at_20_succeeds() {
    let mut e = checked_with(minfeerate(20.0), contribution(1_360));
    let c = e.recv_contribute("s1", &[p2wpkh_candidate(300_000)], 50.0).unwrap();
    assert_eq!((c.receiver_fee_sat, c.sender_fee_sat), (0, 1_360));
}
#[test] fn minfeerate_60_without_coverage_is_fee_limit() {
    let mut e = checked_with(minfeerate(60.0), no_contribution());
    let err = e.recv_contribute("s1", &[p2wpkh_candidate(300_000)], 50.0).unwrap_err();
    assert_eq!((err.kind(), err.message().as_str()), ("no-payjoin", "fee-limit"));
}
#[test] fn empty_candidates_is_no_coin() {
    assert_eq!(checked().recv_contribute("s1", &[], 50.0).unwrap_err().message(), "no-coin");
}
#[test] fn uih2_safe_candidate_preferred_else_first() { /* two-output original: assert chosen == the UIH2-safe outpoint; three-output: chosen == candidates[0] */ }
#[test] fn nested_p2wpkh_candidate_builds() { /* kind "p2sh-p2wpkh" with redeem script: Ok, to_sign input has redeem_script */ }
#[test] fn to_sign_has_bare_sender_inputs() {
    let mut e = checked(); e.recv_contribute("s1", &[p2wpkh_candidate(300_000)], 50.0).unwrap();
    let p = Psbt::from_str(&e.recv_to_sign("s1").unwrap()).unwrap();
    assert!(sender_indexes(&p).all(|i| p.inputs[i].final_script_witness.is_none() && p.inputs[i].witness_utxo.is_some()));
}
```

- [ ] **Step 2: Run to verify failure**

Run: `cd payjoin-send-rs && nice cargo test -j 2 --locked --lib receive::`
Expected: FAIL

- [ ] **Step 3: Implement `recv_contribute` and `recv_to_sign`**

`commit_outputs`, `try_preserving_privacy`, `contribute_inputs` (one `InputPair`: `new_p2wpkh`, `new_p2tr_keyspend`, or `InputPair::new` with `witness_utxo` + `redeem_script` and `None` weight for nested), `commit_inputs`, `apply_fee_range(None, Some(FeeRate::from_sat_per_kwu((max * 250.0).round() as u64)))`; `FeeTooHigh` gives `NoPayjoin("fee-limit")`. `receiver_fee_sat` and `sender_fee_sat` from the proposal against the Original (sender fee output decrease; receiver output value vs payment plus coin). Reject `max_fee_rate_sat_vb` outside `1.0..=50.0` as `InvalidOptions`.

- [ ] **Step 4: Run to verify pass**

Run: `cd payjoin-send-rs && nice cargo test -j 2 --locked --lib receive::`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add payjoin-send-rs/src/receive.rs
git commit -m "feat(payjoin): receiver coin contribution with a fee ceiling"
```

### Task 4: Finalize, post, error reply, cancel, classify and close

**Files:**
- Modify: `payjoin-send-rs/src/receive.rs`
- Test: `payjoin-send-rs/src/receive.rs`

**Interfaces:**
- Consumes: Tasks 1 to 3.
- Produces:
  - `pub struct Appended { pub events_appended: Vec<String> }`
  - `pub struct RecvCancelled { pub events_appended: Vec<String>, pub fallback_tx_hex: Option<String> }`
  - `Engine::recv_finalize(&mut self, id: &str, signed_b64: &str) -> Result<Appended, EngineError>`
  - `Engine::recv_cancel(&mut self, id: &str) -> Result<RecvCancelled, EngineError>`
  - `Engine::recv_classify(&self, id: &str, tx_hex: &str) -> Result<Option<String>, EngineError>` (`"payjoin" | "fallback" | "unrecognized"`)
  - `Engine::recv_close(&mut self, id: &str, tx_hex: &str) -> Result<Appended, EngineError>`
  - `recv_next_request` now also builds the proposal POST (`PayjoinProposal`) and the error POST (`HasReplyableError`); `recv_process_response` returns `posted`, `error-posted`, `fallback`.

- [ ] **Step 1: Write the failing tests**

```rust
#[test] fn finalize_refuses_signed_sender_input() {
    let mut e = contributed(); let mut p = signed_own(&e); put_placeholder_finals_on_sender_inputs(&mut p);
    assert!(e.recv_finalize("s1", &p.to_string()).is_err());
}
#[test] fn finalize_accepts_stripped_copy_and_refuses_changed_ntxid() {
    let mut e = contributed();
    assert!(e.recv_finalize("s1", &tamper_output(&signed_own(&e)).to_string()).is_err());
    assert_eq!(e.recv_finalize("s1", &signed_own(&e).to_string()).unwrap().events_appended.len(), 1);
}
#[test] fn cancel_after_checks_returns_fallback_and_before_original_closes() {
    assert!(contributed().recv_cancel("s1").unwrap().fallback_tx_hex.is_some());
    assert!(created().recv_cancel("s1").unwrap().fallback_tx_hex.is_none());
}
#[test] fn classify_and_close() {
    let mut e = posted();
    assert_eq!(e.recv_classify("s1", &payjoin_tx_hex(&e)).unwrap().as_deref(), Some("payjoin"));
    assert_eq!(e.recv_classify("s1", &fallback_hex(&e)).unwrap().as_deref(), Some("fallback"));
    assert_eq!(e.recv_classify("s1", &unrelated_hex()).unwrap(), None);
    assert!(e.recv_close("s1", &payjoin_tx_hex(&e)).is_ok());
}
#[test] fn replyable_error_gets_an_error_request() {
    let mut e = with_owned_input_error(); let r = e.recv_next_request("s1", "https://relay.example").unwrap();
    assert_eq!(r.content_type, "message/ohttp-req");
}
```

- [ ] **Step 2: Run to verify failure**

Run: `cd payjoin-send-rs && nice cargo test -j 2 --locked --lib receive::`
Expected: FAIL

- [ ] **Step 3: Implement**

Map library outcomes exactly as spec Facts list them: post fatal gives `PendingFallback` (`fallback`), error post success gives `error-posted` (then `PendingFallback` when a fallback exists, closed otherwise). `recv_close` calls `ReceiveSession::close(classify_tx(...))`, and `Receiver<PendingFallback>::close()` in that state.

- [ ] **Step 4: Run to verify pass**

Run: `cd payjoin-send-rs && nice cargo test -j 2 --locked --lib receive::`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add payjoin-send-rs/src/receive.rs
git commit -m "feat(payjoin): receiver finalize, cancel, classify and close"
```

### Task 5: JSON API, round trip, Tauri commands and the OHTTP tunnel

**Files:**
- Modify: `payjoin-send-rs/src/json_api.rs` (one function per `recv_*`, JSON in and out, `reply`)
- Create: `payjoin-send-rs/tests/receive_roundtrip.rs`
- Modify: `src-tauri/src/payjoin.rs` (commands `payjoin_recv_create`, `_next_request`, `_process_response`, `_original`, `_check`, `_contribute`, `_to_sign`, `_finalize`, `_cancel`, `_classify`, `_close`, `_resume`, and `payjoin_ohttp_keys`), `src-tauri/src/lib.rs` (register them), `src-tauri/capabilities/*.json` if commands are listed there
- Modify: `src-tauri/src/electrum.rs` (make `socks5_connect` `pub(crate)` if it is not)
- Modify: `docs/development-guide.md` (spike record: proposal sizes, nested P2WPKH weight path, CONNECT against an `http` local directory, public mailroom over Tor)

**Interfaces:**
- Consumes: Tasks 1 to 4.
- Produces:
  - `json_api::recv_*(e: &mut Engine, ...) -> String` with args as JSON strings for structs (`answers`, `candidates`, `events`).
  - Tauri: `payjoin_recv_<fn>(state, ...) -> String`; `async fn payjoin_ohttp_keys(relay: String, directory: String, proxy: Option<String>) -> Result<String, String>` (base64 body; errors `"relay:<reason>"`, `"directory:<status>"`, `"timeout"`, `"too-large"`, `"invalid"`).

- [ ] **Step 1: Write the failing round-trip test** (`receive_roundtrip.rs`, two in-process mailrooms as in `tests/roundtrip.rs`, `PAYJOIN_MAILROOM_BIN` required)

```rust
#[test] fn receive_round_trip_against_a_rust_sender() {
    // recv_create -> poll until "waiting" -> sender posts Original -> poll -> "original"
    // -> recv_check(all false/true as fixture) -> recv_contribute -> sign own input with test key
    // -> recv_finalize -> post -> "posted"; sender process_response yields a proposal PSBT
    assert!(sender_got_proposal);
}
#[test] fn wrong_keys_get_key_rejected_from_the_directory() {
    // recv_create with keys of another KeyConfig; first poll answer -> outcome "key-rejected"
}
```

- [ ] **Step 2: Run to verify failure**

Run: `cd payjoin-send-rs && nice cargo test -j 2 --locked --test receive_roundtrip`
Expected: FAIL (json_api functions missing)

- [ ] **Step 3: Implement the JSON API and the Tauri commands**

The tunnel in `payjoin_ohttp_keys` follows spec section 4 "Relay bootstrap" exactly (TCP or SOCKS to relay:443, TLS, `CONNECT host:443`, TLS to the directory, hand-written `GET /.well-known/ohttp-gateway`, 200 only, no redirects, body cap 65,602 bytes, 15 s). `http://` relay and directory are accepted only under `cfg(debug_assertions)`. Rust unit tests in `src-tauri/src/payjoin.rs`: a local plain CONNECT stub, a SOCKS stub, non-2xx CONNECT, oversize body, timeout, release refusal of `http://` (run in CI: `cd src-tauri && cargo test --locked payjoin::`).

- [ ] **Step 4: Run to verify pass**

Run: `cd payjoin-send-rs && nice cargo test -j 2 --locked --test receive_roundtrip`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add payjoin-send-rs/src/json_api.rs payjoin-send-rs/tests/receive_roundtrip.rs src-tauri/src/payjoin.rs src-tauri/src/lib.rs src-tauri/src/electrum.rs docs/development-guide.md
git commit -m "feat(payjoin): receiver JSON API, Tauri commands and OHTTP key tunnel"
```

(Add the capabilities file to `git add` only if it changed.)

## Phase 1: Desktop app

### Task 6: OHTTP key sources

**Files:**
- Create: `src/lib/payjoin/ohttp-keys.json`, `scripts/update-ohttp-keys.mjs`, `scripts/__tests__/update-ohttp-keys.test.mjs`, `src/lib/payjoin/receive/keys.ts`
- Modify: `CLAUDE.md` (release process: run `node scripts/update-ohttp-keys.mjs` and commit the file before tagging), `scripts/payjoin-test-stack.sh` (writes the local stack's keys to `src/lib/payjoin/__tests__/ohttp-keys.local.json`, which test builds read instead of the bundled file)
- Test: `src/lib/payjoin/receive/__tests__/keys.test.ts`

**Interfaces:**
- Consumes: Task 5 `payjoin_ohttp_keys` (native, via `invoke`); `RELAYS`, `operatorOf` from `relays.ts`.
- Produces:
  - `export const DIRECTORIES: readonly string[]` (the three mailroom origins; `http://localhost:3501` in test builds)
  - `export const KEYS_URL = "https://raw.githubusercontent.com/Copexit/am-i-exposed/main/src/lib/payjoin/ohttp-keys.json"`
  - `export interface KeyFile { version: 1; fetchedAt: string; directories: { url: string; keys: string }[] }`
  - `export function parseKeyFile(text: string): KeyFile | null`
  - `export type KeySourceName = "relay" | "repo" | "bundled"`
  - `export function keyOrder(native: boolean): KeySourceName[]` (`["relay","repo","bundled"]` / `["repo","bundled"]`)
  - `export async function keysFor(directory: string, source: KeySourceName, deps: KeyDeps): Promise<string | null>` (base64 or null)
  - `export interface KeyDeps { fetchText(url: string): Promise<string | null>; viaRelay(relay: string, directory: string): Promise<string | null>; relayFor(directory: string): string; now(): number; storage: Pick<Storage, "getItem" | "setItem"> }`
  - `export const KEYS_CACHE_KEY = "ami-payjoin-ohttp-keys"`, `export const KEYS_MAX_AGE_MS = 86_400_000`

- [ ] **Step 1: Write the failing tests**

```ts
it("accepts only version 1, under 16 KiB, known directories", () => {
  expect(parseKeyFile(JSON.stringify({ version: 2, fetchedAt: "2026-12-10", directories: [] }))).toBeNull();
  expect(parseKeyFile("x".repeat(16_385))).toBeNull();
  const f = parseKeyFile(JSON.stringify({ version: 1, fetchedAt: "2026-12-10", directories: [{ url: "https://evil.example", keys: "AA" }, { url: DIRECTORIES[0], keys: "AQID" }] }))!;
  expect(f.directories.map(d => d.url)).toEqual([DIRECTORIES[0]]);
});
it("order: native relay, repo, bundled; web repo, bundled", () => {
  expect(keyOrder(true)).toEqual(["relay", "repo", "bundled"]);
  expect(keyOrder(false)).toEqual(["repo", "bundled"]);
});
it("repo file fetched at most once per 24 h and cached", async () => { /* two keysFor("repo") calls 1 h apart -> fetchText called once; 25 h -> twice */ });
it("never downgrades: a repo file older than the bundled one is ignored", async () => { /* repo fetchedAt 2026-11-01 < bundled -> keysFor returns bundled keys */ });
it("a bad repo file falls back to null so the next source is used", async () => { /* fetchText returns "{" -> null */ });
```

Plus `scripts/__tests__/update-ohttp-keys.test.mjs` (`node:test`, local HTTP stub): writes the file with today's date on 200; on 500 or a body over 65,602 bytes exits non-zero and leaves the file unchanged.

- [ ] **Step 2: Run to verify failure**

Run: `pnpm exec vitest run src/lib/payjoin/receive/__tests__/keys.test.ts && node --test scripts/__tests__/update-ohttp-keys.test.mjs`
Expected: FAIL

- [ ] **Step 3: Implement** `keys.ts` and the script (`--relay <url>` optional, `--out <path>` for tests); generate the initial `ohttp-keys.json` by running the script once (developer machine; commit the result).

- [ ] **Step 4: Run to verify pass**

Run: `pnpm exec vitest run src/lib/payjoin/receive/__tests__/keys.test.ts && node --test scripts/__tests__/update-ohttp-keys.test.mjs`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/lib/payjoin/ohttp-keys.json scripts/update-ohttp-keys.mjs scripts/__tests__/update-ohttp-keys.test.mjs src/lib/payjoin/receive/keys.ts src/lib/payjoin/receive/__tests__/keys.test.ts CLAUDE.md scripts/payjoin-test-stack.sh
git commit -m "feat(payjoin): bundled and repo OHTTP keys with a refresh script"
```

### Task 7: TS receive engine facade and fake

**Files:**
- Create: `src/lib/payjoin/receive/types.ts`, `src/lib/payjoin/receive/engine.ts`, `src/lib/payjoin/receive/__tests__/fake-receive-engine.ts`
- Test: `src/lib/payjoin/receive/__tests__/engine.test.ts`

**Interfaces:**
- Consumes: `JsonCall` from `json-engine.ts`; `PayjoinEngineError`; Task 5 command names.
- Produces (camelCase mirrors of Tasks 1 to 4):
  - `ReceiveEngine` with `recvCreate(id, a: { address: string; directory: string; ohttpKeysB64: string; expirySecs: number; amountSat?: number }): Promise<RecvCreated>`, `recvNextRequest(id, relay): Promise<HttpReq>`, `recvProcessResponse(id, reqId, status, bodyB64): Promise<RecvProcessed>`, `recvOriginal(id): Promise<OriginalInfo>`, `recvCheck(id, a: CheckAnswers): Promise<RecvChecked>`, `recvContribute(id, c: Candidate[], maxFeeRate: number): Promise<Contributed>`, `recvToSign(id): Promise<string>`, `recvFinalize(id, signedB64): Promise<string[]>`, `recvCancel(id): Promise<{ eventsAppended: string[]; fallbackTxHex: string | null }>`, `recvClassify(id, txHex): Promise<"payjoin" | "fallback" | "unrecognized" | null>`, `recvClose(id, txHex): Promise<string[]>`, `recvResume(id, events): Promise<{ state: RecvState; fallbackTxHex: string | null }>`
  - `createReceiveEngine(call: JsonCall): ReceiveEngine`; `loadReceiveEngine(): Promise<ReceiveEngine>` (native: `invoke("payjoin_recv_<fn>")`; web before Phase 3: rejects with `PayjoinEngineError("unsupported")`)
  - `createFakeReceiveEngine(script)` for tests, same shape as `fake-engine.ts`.

- [ ] **Step 1: Write the failing test**: snake_case reply strings from a stub `JsonCall` come back camelCase for every method; an `{"error":{"kind":"no-payjoin","message":"fee-limit"}}` reply throws `PayjoinEngineError` with that kind and message; web `loadReceiveEngine` rejects `unsupported`.

- [ ] **Step 2: Run to verify failure**

Run: `pnpm exec vitest run src/lib/payjoin/receive/__tests__/engine.test.ts`
Expected: FAIL

- [ ] **Step 3: Implement** (conversion only in `engine.ts`, lazy import like `loadPayjoinEngine`).

- [ ] **Step 4: Run to verify pass** (same command, PASS)

- [ ] **Step 5: Commit**

```bash
git add src/lib/payjoin/receive/types.ts src/lib/payjoin/receive/engine.ts src/lib/payjoin/receive/__tests__/fake-receive-engine.ts src/lib/payjoin/receive/__tests__/engine.test.ts
git commit -m "feat(payjoin): receive engine facade"
```

### Task 8: Receive records in the store

**Files:**
- Modify: `src/lib/payjoin/store.ts`
- Test: `src/lib/payjoin/__tests__/store.test.ts` (new `describe("receive records")`)

**Interfaces:**
- Consumes: spec section 7 `ReceiveLock` / `ReceiveProgress` (copy the interfaces verbatim into `store.ts`, `endKind` including `"key-rejected"`, plus `openedAt?: number` and `keySource?: KeySourceName`).
- Produces on `PayjoinStore`:
  - `openReceive(): Promise<{ records: ReceiveRecord[]; corrupt: string[] }>` (`open()` keeps returning send records only)
  - `createReceive(s: { lock: ReceiveLock; progress: ReceiveProgress }): Promise<void>` (also writes `given:<walletId>:<address>` in the same transaction)
  - `transitionReceive(id, expectedUpdatedAt, lockPatch, progressPatch?, seenHashes?: string[]): Promise<TransitionResult>`
  - `removeReceive(id): Promise<void>` (terminal and `seenAt` required; given and seen marks stay)
  - `isSeen(hash: string): Promise<boolean>`, `givenOut(walletId: string): Promise<Set<string>>`
  - IndexedDB `aie-payjoin` version bump adding object stores `seen` and `given`; native keys `rlock:<id>`, `rprogress:<id>`, `seen:<hash>`, `given:<walletId>:<address>`.

- [ ] **Step 1: Write the failing tests** (fake-indexeddb and fake nativeStore, both backends): create then openReceive returns it and `open()` does not; CAS conflict on a stale `updatedAt`; `seenHashes` written with the progress patch and visible to `isSeen`; `givenOut` keeps the address after `removeReceive`; a receive lock containing an xpub string is refused; a corrupt receive row is listed in `corrupt` without hiding others.

- [ ] **Step 2: Run to verify failure**

Run: `pnpm exec vitest run src/lib/payjoin/__tests__/store.test.ts`
Expected: FAIL

- [ ] **Step 3: Implement** reusing the existing transaction and CAS helpers.

- [ ] **Step 4: Run to verify pass** (same command, PASS, including the existing send tests)

- [ ] **Step 5: Commit**

```bash
git add src/lib/payjoin/store.ts src/lib/payjoin/__tests__/store.test.ts
git commit -m "feat(payjoin): receive records, seen set and given-out addresses in the store"
```

### Task 9: Receive address choice and limits

**Files:**
- Create: `src/lib/payjoin/receive/address.ts`
- Modify: `src/hooks/useWalletAnalysis.ts` (gap passed to the scan: `max(current, scanGapFor(run))`)
- Test: `src/lib/payjoin/receive/__tests__/address.test.ts`

**Interfaces:**
- Consumes: `WalletAddressInfo`, `walletPayment` (`psbt-builder.ts`), Task 8 `givenOut`.
- Produces: `nextReceiveAddress(key: WalletKey, infos: readonly WalletAddressInfo[], given: ReadonlySet<string>): { address: string; index: number }`; `MAX_OPEN_RECEIVE = 5`; `GAP_WARN = 20`; `unusedGivenRun(infos, given): number` (consecutive unused given-out external addresses ending at the highest given index); `scanGapFor(run: number): number` (`run + 20`).

- [ ] **Step 1: Write the failing tests**: skips used and given-out addresses (index 3 given, 0 to 2 used gives index 4); a given-out address of an ended session is still skipped; `unusedGivenRun` counts 20 for twenty unused given addresses; `scanGapFor(20) === 40`.
- [ ] **Step 2: Run to verify failure**: `pnpm exec vitest run src/lib/payjoin/receive/__tests__/address.test.ts` (FAIL)
- [ ] **Step 3: Implement** (external chain only).
- [ ] **Step 4: Run to verify pass** (same command, PASS)
- [ ] **Step 5: Commit**

```bash
git add src/lib/payjoin/receive/address.ts src/lib/payjoin/receive/__tests__/address.test.ts src/hooks/useWalletAnalysis.ts
git commit -m "feat(payjoin): receive address choice, session cap and gap warning"
```

### Task 10: Checklist answers, script type and candidates

**Files:**
- Create: `src/lib/payjoin/receive/checks.ts`, `src/lib/payjoin/receive/coins.ts`
- Modify: `src/lib/payjoin/plans.ts` (`lockedOutpoints` also takes receive records: reserved coins while `coinsLockedReceive(lock)`)
- Test: `src/lib/payjoin/receive/__tests__/checks.test.ts`, `src/lib/payjoin/receive/__tests__/coins.test.ts`

**Interfaces:**
- Consumes: `OriginalInfo`, `CheckAnswers`, `Candidate` (Task 7); `verifyRecipientInputs` logic from `psbt.ts`; labels' frozen flag; Task 8 `isSeen`.
- Produces:
  - `answerChecks(o: OriginalInfo, w: { infos: readonly WalletAddressInfo[]; utxos: ReadonlySet<string> }, isSeen: (hash: string) => Promise<boolean>, cached?: boolean[]): Promise<CheckAnswers>`
  - `localBroadcastOk(o: OriginalInfo): boolean` (all sender inputs final with UTXO data, P2WPKH/P2TR signatures valid, fee rate at least 1 sat/vB)
  - `outpointHash(outpoint: string): string` (hex SHA-256)
  - `majorityType(o: OriginalInfo): ScriptType | null` (null on a tie or a type the wallet cannot have)
  - `pickCandidates(p: { utxos: readonly MempoolUtxo[]; walletType: ScriptType; senderType: ScriptType; frozen: ReadonlySet<string>; locked: ReadonlySet<string>; originalOutpoints: ReadonlySet<string>; payment: number; maxFeeRate: number; key: WalletKey; infos: readonly WalletAddressInfo[] }): Candidate[]` (confirmed, unfrozen, unlocked, matching type, value above dust plus fee at the ceiling, sorted by `|value - payment|`, at most 10; empty when `walletType !== senderType`)
  - `feeCeiling(fastest: number | null): number` (`min(50, max(1, fastest ?? 50))`)

- [ ] **Step 1: Write the failing tests**: owned by outpoint, by script, unconfirmed and frozen counted; cached seen answer reused (isSeen not called); majority of `[p2wpkh, p2wpkh, p2tr]` is p2wpkh, tie is null; candidates exclude frozen, locked by send and by receive, unconfirmed, wrong type, dust; sorted by closeness; at most 10; `feeCeiling(20) === 20`, `feeCeiling(80) === 50`, `feeCeiling(null) === 50`, `feeCeiling(0.5) === 1`.
- [ ] **Step 2: Run to verify failure**: `pnpm exec vitest run src/lib/payjoin/receive/__tests__/checks.test.ts src/lib/payjoin/receive/__tests__/coins.test.ts` (FAIL)
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run to verify pass** (same command plus `pnpm exec vitest run src/lib/payjoin/__tests__/plans.test.ts`, PASS)
- [ ] **Step 5: Commit**

```bash
git add src/lib/payjoin/receive/checks.ts src/lib/payjoin/receive/coins.ts src/lib/payjoin/plans.ts src/lib/payjoin/receive/__tests__/checks.test.ts src/lib/payjoin/receive/__tests__/coins.test.ts
git commit -m "feat(payjoin): receiver checklist answers and coin candidates"
```

### Task 11: Receive state machine

**Files:**
- Create: `src/lib/payjoin/receive/machine.ts`
- Test: `src/lib/payjoin/receive/__tests__/machine.test.ts`

**Interfaces:**
- Consumes: `ReceiveLock` (Task 8).
- Produces:
  - `SIGN_WINDOW_MS = 900_000`, `PROPOSAL_WINDOW_MS = 900_000`, `SESSION_SECS = 86_400`
  - `type RxEvent = { t: "opened" } | { t: "original"; originalTx: string; originalTxid: string; senderOutpoints: string[] } | { t: "checked" } | { t: "check-failed" } | { t: "contributed"; outpoint: string; payjoinTxid: string } | { t: "no-payjoin"; reason: string } | { t: "signed" } | { t: "posted" } | { t: "post-failed" } | { t: "tick" } | { t: "stop" } | { t: "key-rejected" } | { t: "unreachable" } | { t: "seen-tx"; txid: string; kind: "payjoin" | "fallback" | "unrecognized" | "plain"; confirmed: boolean } | { t: "broadcast"; txid: string } | { t: "dropped" } | { t: "replay-failed" }`
  - `type RxScreen = "connecting" | "open" | "working" | "sign" | "waiting" | "received-payjoin" | "received-plain" | "ended" | "expired"`
  - `stepReceive(lock: ReceiveLock, e: RxEvent, now: number): { lock: Partial<ReceiveLock>; screen: RxScreen; broadcastOriginal: boolean }`
  - `coinsLockedReceive(lock: ReceiveLock): boolean`
  - `isReceiveOutcome(s: RxScreen): boolean`

- [ ] **Step 1: Write the failing tests** (one `it` per row of the spec section 5 table and per timer):
  - `tick` in `sign` at `originalAt + SIGN_WINDOW_MS` gives `fallback` and `broadcastOriginal: true`; same in `posted` at `postedAt + PROPOSAL_WINDOW_MS`.
  - `check-failed` gives `ended` (`endKind: "check-failed"`) and `broadcastOriginal: false`.
  - **Review Focus 1:** `signed` arriving when `now > signDeadline` is refused (patch `{}` beyond moving to `fallback`, `broadcastOriginal: true`).
  - `seen-tx` fallback unconfirmed then payjoin unconfirmed: `watching` follows the last; first `confirmed` sets `paidBy` and the outcome.
  - In `open`, `seen-tx` `plain` gives `confirming` then `received-plain`.
  - `stop` in `open` gives `ended` without broadcast; in `sign` gives `fallback` with broadcast.
  - `key-rejected` gives `ended` with `endKind: "key-rejected"`.
  - `coinsLockedReceive` false after `received-*`, after Stop once `sent: "original"`, true in `sign`/`posting`/`posted`.
  - `tick` past `expiresAt` in `open` gives `expired`; with `originalTx` held gives `fallback`.
- [ ] **Step 2: Run to verify failure**: `pnpm exec vitest run src/lib/payjoin/receive/__tests__/machine.test.ts` (FAIL)
- [ ] **Step 3: Implement** as a pure function in the style of `machine.ts` (only real changes in the patch; `seenAt` cleared on a screen change).
- [ ] **Step 4: Run to verify pass** (same command, PASS)
- [ ] **Step 5: Commit**

```bash
git add src/lib/payjoin/receive/machine.ts src/lib/payjoin/receive/__tests__/machine.test.ts
git commit -m "feat(payjoin): receive state machine with windows and outcomes"
```

### Task 12: Receive runner

**Files:**
- Create: `src/lib/payjoin/receive/runner.ts`
- Test: `src/lib/payjoin/receive/__tests__/runner.test.ts`

**Interfaces:**
- Consumes: Tasks 6 to 11; `relayPost` (`engine.ts`); `operatorOf`, `customRelay` (`relays.ts`).
- Produces:
  - `interface ReceiveDeps { engine: ReceiveEngine; store: PayjoinStore; relayPost: typeof relayPost; keys: { order: KeySourceName[]; get(directory: string, s: KeySourceName): Promise<string | null> }; addressTxs(network: BitcoinNetwork, address: string): Promise<MempoolTransaction[]>; refreshWallet(walletId: string): Promise<{ utxos: MempoolUtxo[]; infos: WalletAddressInfo[] } | null>; broadcast(network: BitcoinNetwork, hex: string): Promise<"ok" | "rejected" | "error">; fastest(network: BitcoinNetwork): Promise<number | null>; now(): number; sleep(ms: number): Promise<void>; visible(): boolean; random(): number }`
  - `startReceive(p: { walletId: string; network: BitcoinNetwork; address: string; amount?: number }, deps: ReceiveDeps): Promise<string>` (session id; tries key sources in order; recreates on `key-rejected` confirmed by a second relay)
  - `runReceive(id: string, deps: ReceiveDeps, signal: AbortSignal): Promise<void>`
  - `pickReceiveRelay(directory: string, exclude: readonly string[], random: () => number): string` (per request, never the directory's operator)

- [ ] **Step 1: Write the failing tests** (fake receive engine, fake store, fake clock):
  - relay differs from the directory's operator on every request and varies across requests;
  - `key-rejected` on one relay retries on the other; on both moves to the next key source; with none left the lock ends `key-rejected`;
  - first gateway answer sets `openedAt` (QR may show);
  - Original: one write with `originalTx`, `senderOutpoints`, `signDeadline` before `recvCheck` is called;
  - `contribute` calls `refreshWallet` first; a failed refresh or empty candidates gives `fallback` and `broadcast` called once with `originalTx`; `fastest` 20 passes `maxFeeRate` 20;
  - script type mismatch: `recvCancel` and broadcast, no `recvContribute`;
  - before broadcasting, `addressTxs` is checked; a tx already spending the sender outpoints is classified instead;
  - **Review Focus 3:** with the app network switched to signet, every `addressTxs`, `broadcast` and `fastest` call uses the session's `mainnet`;
  - **Review Focus 4:** an unrelated payment to the address while `posted` does not change the outcome;
  - no call ever passes the Original's or the Payjoin's txid to a backend function (only `addressTxs(address)`).
- [ ] **Step 2: Run to verify failure**: `pnpm exec vitest run src/lib/payjoin/receive/__tests__/runner.test.ts` (FAIL)
- [ ] **Step 3: Implement** in the style of `runner.ts` (`commit` with CAS retry, `untilAbort`, backoff 2 s to 60 s, watch 30 s while `posted`/`fallback`/`confirming`, 60 s while `open`).
- [ ] **Step 4: Run to verify pass** (same command, PASS)
- [ ] **Step 5: Commit**

```bash
git add src/lib/payjoin/receive/runner.ts src/lib/payjoin/receive/__tests__/runner.test.ts
git commit -m "feat(payjoin): receive runner"
```

### Task 13: Receive PSBT preparation and the strict check

**Files:**
- Create: `src/lib/payjoin/receive/psbt.ts`
- Modify: `src/lib/payjoin/psbt.ts` (extract `signedOwnFinals(proposalB64, returned, ownOutpoints): { ok: true; finals: Map<number, Finals> } | { ok: false; diffs: Sign2Mismatch[] }` from `checkSign2`; `checkSign2` uses it, behaviour unchanged)
- Test: `src/lib/payjoin/receive/__tests__/psbt.test.ts`, existing `src/lib/payjoin/__tests__/psbt.test.ts`

**Interfaces:**
- Consumes: `rebuildMetadata` helpers, `OwnInput`, `WalletKey`.
- Produces:
  - `rebuildForReceive(toSignB64: string, key: WalletKey, own: OwnInput, ownOutput: { address: string; chain: 0; index: number }, prevTxHex: Map<string, string>): string`
  - `preSignCheck(toSignB64: string, o: OriginalInfo, reserved: string, sessionScriptHex: string, ceilingSat: number): { ok: true } | { ok: false; reason: string }`
  - `compatibilityCopy(rebuiltB64: string, originalPsbtB64: string): string` (sender witnesses from the Original as placeholder finals)
  - `checkReceiveSign(toSignB64: string, returned: string, ownOutpoint: string): { ok: true; finalizedB64: string } | { ok: false; diffs: Sign2Mismatch[] }` (result: `to_sign` plus own final scripts, sender inputs bare)

- [ ] **Step 1: Write the failing tests**: own input regains derivation and `nonWitnessUtxo`; own output gets a derivation only on exact address match; sender inputs gain only a derived `witnessUtxo`; `preSignCheck` refuses an extra input, a changed sender output, a fee share over the ceiling; `checkReceiveSign` refuses a tampered output, a missing or `SIGHASH_NONE` own signature, accepts a Coldcard raw tx, strips placeholder finals and partial sigs on sender inputs, finalizes nested P2WPKH; existing `checkSign2` tests unchanged.
- [ ] **Step 2: Run to verify failure**: `pnpm exec vitest run src/lib/payjoin/receive/__tests__/psbt.test.ts src/lib/payjoin/__tests__/psbt.test.ts` (FAIL on the new file)
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run to verify pass** (same command, PASS)
- [ ] **Step 5: Commit**

```bash
git add src/lib/payjoin/receive/psbt.ts src/lib/payjoin/psbt.ts src/lib/payjoin/receive/__tests__/psbt.test.ts src/lib/payjoin/__tests__/psbt.test.ts
git commit -m "feat(payjoin): receive PSBT preparation, compatibility copy and strict check"
```

### Task 14: Sessions provider, pill and banner

**Files:**
- Modify: `src/hooks/usePayjoinSessions.ts` (load receive records, one controller per receive session through `runReceive`, `startReceive` and `stopReceive(id)` on the context), `src/components/wallet/payjoin/PayjoinPill.tsx` (counts both roles, "Paying ..." / "Receiving ...", amber when a signature is needed)
- Test: `src/hooks/__tests__/usePayjoinSessions.test.ts`, `src/components/__tests__/PayjoinPill.test.tsx`

**Interfaces:**
- Consumes: Tasks 11 and 12.
- Produces on `PayjoinSessionsValue`: `receives: ReceiveView[]` (`{ lock: ReceiveLock; screen: RxScreen }`), `startReceive(p): Promise<string>`, `stopReceive(id: string): Promise<void>`; `openCount` includes receive sessions needing the user.

- [ ] **Step 1: Write the failing tests**: a stored receive record resumes at start-up and its runner starts; the pill shows "Payjoin in progress (2)" with one send and one receive; a receive in `sign` makes the pill amber; nothing loads on a device with no `PAYJOIN_USED_KEY` (existing lazy test extended).
- [ ] **Step 2: Run to verify failure**: `pnpm exec vitest run src/hooks/__tests__/usePayjoinSessions.test.ts src/components/__tests__/PayjoinPill.test.tsx` (FAIL)
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run to verify pass** (same command plus `pnpm exec vitest run src/hooks/__tests__/usePayjoinSessions-lazy.test.ts`, PASS)
- [ ] **Step 5: Commit**

```bash
git add src/hooks/usePayjoinSessions.ts src/components/wallet/payjoin/PayjoinPill.tsx src/hooks/__tests__/usePayjoinSessions.test.ts src/components/__tests__/PayjoinPill.test.tsx
git commit -m "feat(payjoin): receive sessions in the provider and pill"
```

### Task 15: Shared minimal Receive screen

**Files:**
- Create: `src/components/wallet/receive/ReceiveScreen.tsx`
- Modify: the wallet view toolbar that hosts Create transaction (`src/components/wallet/CoinSelector.tsx` or its parent; add a "Receive" button opening the screen)
- Test: `src/components/wallet/__tests__/ReceiveScreen.test.tsx`

**Interfaces:**
- Consumes: Task 9 `nextReceiveAddress`, `givenOut`.
- Produces: `ReceiveScreen({ walletId, network, walletKey, infos, onClose, payjoinSlot? }: { ...; payjoinSlot?: (p: { address: string; amount?: number; label?: string }) => React.ReactNode })` (Connect wallet reuses it without `payjoinSlot`). Shows the address, a QR of `bitcoin:<address>[?amount=]`, copy, optional amount (sats), a local label (stored with wallet labels, never in the URI).

- [ ] **Step 1: Write the failing test**: renders the next unused non-given address; amount 120000 makes the QR value `bitcoin:<addr>?amount=0.0012`; the label never appears in the QR value; copying writes the address; no Payjoin UI without `payjoinSlot`.
- [ ] **Step 2: Run to verify failure**: `pnpm exec vitest run src/components/wallet/__tests__/ReceiveScreen.test.tsx` (FAIL)
- [ ] **Step 3: Implement** with `qrcode.react` (already used by `SignStep`).
- [ ] **Step 4: Run to verify pass** (same command, PASS)
- [ ] **Step 5: Commit**

```bash
git add src/components/wallet/receive/ReceiveScreen.tsx src/components/wallet/__tests__/ReceiveScreen.test.tsx src/components/wallet/CoinSelector.tsx
git commit -m "feat(wallet): shared minimal Receive screen"
```

### Task 16: Payjoin on the Receive screen

**Files:**
- Create: `src/components/wallet/payjoin/receive/ReceivePayjoin.tsx`, `src/components/wallet/payjoin/receive/ReceiveConsent.tsx`, `src/lib/payjoin/receive/consent.ts`
- Test: `src/components/wallet/__tests__/ReceivePayjoin.test.tsx`

**Interfaces:**
- Consumes: Task 14 `startReceive`, `stopReceive`, `receives`; `SignerQuestion`, `getSigner`, `signerSupport`; Task 9 `MAX_OPEN_RECEIVE`, `unusedGivenRun`, `GAP_WARN`.
- Produces: `ReceivePayjoin` as the `payjoinSlot`; `getReceiveConsent(walletId): boolean`, `setReceiveConsent(walletId, on: boolean)` (key `ami-payjoin-receive-<walletId>`, in the apps' encrypted local prefixes like `ami-signer-`).

- [ ] **Step 1: Write the failing tests**: the switch opens the consent once (copy of spec section 10, including the GitHub line); Trezor or BitBox02 cannot turn it on; "Connecting to a Payjoin server..." and no QR until `openedAt`; the QR value is the session `uri`; the sixth session is refused with the cap copy; the gap warning shows at 20; "Payjoin servers cannot be reached right now..." and the "key changed" copy fall back to the plain QR; the web build without Phase 3 shows no switch.
- [ ] **Step 2: Run to verify failure**: `pnpm exec vitest run src/components/wallet/__tests__/ReceivePayjoin.test.tsx` (FAIL)
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run to verify pass** (same command, PASS)
- [ ] **Step 5: Commit**

```bash
git add src/components/wallet/payjoin/receive/ReceivePayjoin.tsx src/components/wallet/payjoin/receive/ReceiveConsent.tsx src/lib/payjoin/receive/consent.ts src/components/wallet/__tests__/ReceivePayjoin.test.tsx
git commit -m "feat(payjoin): Receive with Payjoin switch, consent and session QR"
```

### Task 17: Signature step with countdown

**Files:**
- Modify: `src/components/wallet/sign/SignStep.tsx` (props `deadline?: number`, `onDeadline?: () => void`)
- Create: `src/components/wallet/payjoin/receive/ReceiveSign.tsx`
- Test: `src/components/wallet/__tests__/ReceiveSign.test.tsx`, existing `src/components/wallet/__tests__/SignStepUsb.test.tsx`

**Interfaces:**
- Consumes: Task 13 (`rebuildForReceive`, `preSignCheck`, `compatibilityCopy`, `checkReceiveSign`); Task 7 `recvFinalize`; Task 14 context.
- Produces: `ReceiveSign({ id }: { id: string })`; `SignStep` renders "Sign within m:ss" (amber under 2 min) and disables at zero, calling `onDeadline`.

- [ ] **Step 1: Write the failing tests**: countdown text from a fake clock; at zero the export area is disabled and `onDeadline` fires; amounts block (coin joining, back to your address, fee share and limit); device lines text; "My device refused this" switches to the compatibility copy and remembers it; a valid signed copy calls `recvFinalize` with the stripped PSBT; **Review Focus 2:** with the wallet not loaded, "Open this wallet to sign" shows and the countdown keeps running; existing USB tests still pass.
- [ ] **Step 2: Run to verify failure**: `pnpm exec vitest run src/components/wallet/__tests__/ReceiveSign.test.tsx src/components/wallet/__tests__/SignStepUsb.test.tsx` (FAIL on the new file)
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run to verify pass** (same command, PASS)
- [ ] **Step 5: Commit**

```bash
git add src/components/wallet/sign/SignStep.tsx src/components/wallet/payjoin/receive/ReceiveSign.tsx src/components/wallet/__tests__/ReceiveSign.test.tsx
git commit -m "feat(payjoin): receive signature step with countdown"
```

### Task 18: Outcomes, coin chip, banner, notification and copy

**Files:**
- Create: `src/components/wallet/payjoin/receive/ReceiveOutcome.tsx`
- Modify: `src/components/wallet/WalletUtxoList.tsx` ("In Payjoin" chip with Stop), the wallet view banner area next to `PayjoinBanner`, `public/locales/{en,es,pt,de,fr,pl}/common.json` (all `wallet.payjoin.receive.*` keys)
- Test: `src/components/wallet/__tests__/ReceiveOutcome.test.tsx`, `src/lib/__tests__/locale-parity.test.ts` (existing), `src/lib/__tests__/copy-claims.test.ts` (existing; extend it to scan `wallet.payjoin.receive.*` in every locale if it does not already)

**Interfaces:**
- Consumes: Tasks 11, 14; `tauri-plugin-notification` through a `notifySignatureNeeded()` helper in `src/lib/platform.ts`.
- Produces: `ReceiveOutcome({ id })`; `notifySignatureNeeded(): Promise<void>` (no-op on the web).

- [ ] **Step 1: Write the failing tests**: received with Payjoin shows amounts and "See it as others see it" linking `#tx=<paidBy>&pj=...`; received without Payjoin shows the reason line per `endKind`/cause; the chip appears on the reserved coin and Stop asks the confirm then calls `stopReceive`; banner "Receiving with Payjoin, 23 h left"; locale parity passes for all six locales; no new string contains U+2014, "proprietary", or a standalone "we"/"us"/"our".
- [ ] **Step 2: Run to verify failure**: `pnpm exec vitest run src/components/wallet/__tests__/ReceiveOutcome.test.tsx src/lib/__tests__/locale-parity.test.ts src/lib/__tests__/copy-claims.test.ts` (FAIL)
- [ ] **Step 3: Implement**; translations: Spanish tuteo with "billetera", Portuguese "você".
- [ ] **Step 4: Run to verify pass** (same command, PASS)
- [ ] **Step 5: Commit**

```bash
git add src/components/wallet/payjoin/receive/ReceiveOutcome.tsx src/components/wallet/WalletUtxoList.tsx src/lib/platform.ts public/locales/en/common.json public/locales/es/common.json public/locales/pt/common.json public/locales/de/common.json public/locales/fr/common.json public/locales/pl/common.json src/components/wallet/__tests__/ReceiveOutcome.test.tsx
git commit -m "feat(payjoin): receive outcomes, coin chip, banner and copy in six locales"
```

(Add the banner host file to `git add` once identified.)

### Task 19: Sender bot, e2e specs and docs

**Files:**
- Create: `payjoin-send-rs/src/bin/pj-test-sender.rs` (feature `test-env`, `[[bin]]` in `Cargo.toml`), `e2e/payjoin-receive.spec.ts`, `e2e/native/payjoin-receive.spec.ts`
- Modify: `payjoin-send-rs/Cargo.toml`, `scripts/payjoin-test-stack.sh` (start the sender bot on 3511), `e2e/helpers/payjoin-stack.ts` (published txs as address history), `e2e/native/tauri-mock.ts` (`payjoin_recv_*`, `payjoin_ohttp_keys`), `e2e/bundle-split.spec.ts`, `docs/development-guide.md`, `docs/wallet-roadmap.md`, `CHANGELOG.md`, the help entry for Payjoin
- Test: the specs above (CI only)

**Interfaces:**
- Consumes: everything above.
- Produces: bot control API on 127.0.0.1:3511: `POST /pay` (URI body), `POST /mode` with `answer | patient:<s> | give-up:<s> | never | reuse | own-input | high-minfee | v1`.

- [ ] **Step 1: Write the specs** listed in spec "Testing" (E2E and leak checks, including no request to raw.githubusercontent.com at app start-up or on a wallet scan).
- [ ] **Step 2: Build only the bot locally**: `cd payjoin-send-rs && nice cargo build -j 2 --features test-env --bin pj-test-sender` (expected: builds). The Playwright specs run in CI.
- [ ] **Step 3: Write the docs** (development guide "Payjoin receiving" section, roadmap Phase 4 entry, CHANGELOG, help entry with the receive signer table and the seen-set retry note).
- [ ] **Step 4: Lint the touched TS files**: `pnpm exec eslint e2e/payjoin-receive.spec.ts e2e/native/payjoin-receive.spec.ts e2e/helpers/payjoin-stack.ts e2e/native/tauri-mock.ts` (expected: no output)
- [ ] **Step 5: Commit**

```bash
git add payjoin-send-rs/src/bin/pj-test-sender.rs payjoin-send-rs/Cargo.toml scripts/payjoin-test-stack.sh e2e/payjoin-receive.spec.ts e2e/native/payjoin-receive.spec.ts e2e/helpers/payjoin-stack.ts e2e/native/tauri-mock.ts e2e/bundle-split.spec.ts docs/development-guide.md docs/wallet-roadmap.md CHANGELOG.md
git commit -m "test(payjoin): receive sender bot, e2e specs and docs"
```

## Phase 2: Android app

### Task 20: Foreground-only lifecycle

**Files:**
- Modify: `src/hooks/usePayjoinSessions.ts` (on `visibilitychange` to visible in the mobile app: one `tick` and one chain check per receive session before polling resumes), `src/components/wallet/payjoin/receive/ReceiveSign.tsx` (camera QR return through `InputExtras` in the mobile app)
- Test: `src/hooks/__tests__/usePayjoinSessions.test.ts`

**Interfaces:**
- Consumes: Tasks 11, 12, 14, 17.
- Produces: no new exports.

- [ ] **Step 1: Write the failing tests** (`NEXT_PUBLIC_NATIVE_TARGET=mobile` stubbed): no relay request while hidden; on return after the signature window, the Original is broadcast after an address check, before any poll; no foreground service is requested.
- [ ] **Step 2: Run to verify failure**: `pnpm exec vitest run src/hooks/__tests__/usePayjoinSessions.test.ts` (FAIL)
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run to verify pass** (same command, PASS)
- [ ] **Step 5: Commit**

```bash
git add src/hooks/usePayjoinSessions.ts src/components/wallet/payjoin/receive/ReceiveSign.tsx src/hooks/__tests__/usePayjoinSessions.test.ts
git commit -m "feat(payjoin): Android receive polls only while open and catches up on resume"
```

## Phase 3: Website

### Task 21: WASM exports and web receive

**Files:**
- Modify: `payjoin-send-rs/src/wasm.rs` (export every `recv_*`), `src/lib/payjoin/receive/engine.ts` (web branch through the existing worker), `src/components/wallet/payjoin/receive/ReceivePayjoin.tsx` (hosted-site warning as for spending; switch shown on the web), `e2e/bundle-split.spec.ts`
- Test: `src/lib/payjoin/receive/__tests__/engine.test.ts`, `src/components/wallet/__tests__/ReceivePayjoin.test.tsx`

**Interfaces:**
- Consumes: Tasks 6, 7, 16.
- Produces: web `loadReceiveEngine()` resolving through `public/workers/payjoin.worker.js`.

- [ ] **Step 1: Write the failing tests**: web `loadReceiveEngine` resolves and calls `recv_version`-style round trip through a stubbed worker; key order on the web is repo then bundled (no relay call); the hosted-site warning shows on mainnet; on the web the consent also says that the session key is stored on this device for up to 24 h.
- [ ] **Step 2: Run to verify failure**: `pnpm exec vitest run src/lib/payjoin/receive/__tests__/engine.test.ts src/components/wallet/__tests__/ReceivePayjoin.test.tsx` (FAIL)
- [ ] **Step 3: Implement**; WASM rebuilt in CI (`pnpm build:wasm:payjoin` there, not locally).
- [ ] **Step 4: Run to verify pass** (same command, PASS)
- [ ] **Step 5: Commit**

```bash
git add payjoin-send-rs/src/wasm.rs src/lib/payjoin/receive/engine.ts src/components/wallet/payjoin/receive/ReceivePayjoin.tsx e2e/bundle-split.spec.ts src/lib/payjoin/receive/__tests__/engine.test.ts src/components/wallet/__tests__/ReceivePayjoin.test.tsx
git commit -m "feat(payjoin): receive on the website with bundled and repo keys"
```
