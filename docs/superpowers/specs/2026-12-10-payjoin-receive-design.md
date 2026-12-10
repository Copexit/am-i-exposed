# Receive a Payjoin into a watch-only wallet

Status: design, 2026-12-10, written against rust-payjoin rev 4cb8471 (the pin of `payjoin-send-rs`, crate `payjoin` 1.3.0 plus the unreleased `changelog.d` fixes) and this repo at e3a9b91 (v0.46.0). Builds on Payjoin sending (`2026-12-09-payjoin-send-design.md`), the Payjoin view (`2026-12-09-payjoin-view-design.md`) and Create transaction (`2026-12-09-psbt-builder-design.md`). Desktop and Android apps first; the website is a later phase. Builder questions settled 2026-12-10 (marked "builder's call settled 2026-12-10"). Owner decisions 2026-12-10 (marked "owner decision 2026-12-10"): bundled OHTTP keys plus the repo JSON, no app-run endpoint; the shared Receive screen built here; Android polls only while open.

## Intent

A user with an xpub or descriptor loaded asks for a payment. With "Receive with Payjoin" turned on for that wallet, am-i.exposed opens a BIP77 v2 session at a Payjoin directory (through an OHTTP relay), and only then shows one BIP321 QR: the address plus `pj=`. Any BIP77 sender (Bull Bitcoin, Cake Wallet, payjoin-cli, Coconut, am-i.exposed itself) or BIP78 sender through the directory can pay it. When the sender's Original arrives, the app checks it, adds one of the wallet's confirmed coins, has the proposal signed on the user's signer (USB, QR or file) within a countdown, and posts it back. It then watches the wallet's own address data until the Payjoin or the Original confirms.

The receive in progress survives leaving the screen, reloads and restarts, and always ends in a known state: received with Payjoin, received normally (the sender or the app broadcast the Original, or the sender paid the address without Payjoin), or ended with nothing received. A coin that joined is shown as "In Payjoin" and is released as soon as it cannot be spent by the Payjoin any more.

## Goals

- A per-wallet "Receive with Payjoin" switch with a one-time consent sheet.
- Sessions that run while the app is open, independent of the receive screen, listed in the existing Payjoin pill and wallet banner.
- The receiver checklist answered from wallet data, one privacy-preserving coin contributed, a real fee ceiling.
- One signing round trip on the user's signer, reusing `SignStep` with a countdown, and a strict check of what comes back.
- The Original broadcast by the app whenever the Payjoin cannot happen (timeouts, Stop, no coin, fee ceiling), so the receiver is always paid.
- Desktop app (Phase 1), Android app (Phase 2), website (Phase 3, with OHTTP keys from the bundled file and the repo JSON, no server of the app's own).
- A shared minimal Receive screen (next unused address, QR, Payjoin switch), built by this track and reusable by Connect wallet (owner decision 2026-12-10).

## Non-goals

- Multisig wallets, and legacy P2PKH wallets (the contributed input would carry a full parent transaction in message B, and P2PKH wallets cannot send Payjoin here either). Supported: single-sig P2WPKH, P2TR (key path) and P2SH-P2WPKH, the script types the coin selector and PSBT builder already support.
- Receiving BIP78 (v1) directly (a v1 endpoint needs a public server). A v1 sender can still pay the v2 URI through the directory (rust-payjoin supports it, with output substitution forced off).
- Output substitution, batching, or contributing more than one coin. The URI carries `pjos=0`.
- A self-hosted directory setting (the built-in list only; the custom relay setting applies).
- Polling while the app is closed, or while hidden on Android: Android polls only while the app is open, no foreground service (owner decision 2026-12-10).
- An app-run endpoint for anything Payjoin (owner decision 2026-12-10: OHTTP keys come bundled or from the repo's raw GitHub file).
- Pre-reserving a URI and testing the connection in the background before the receive screen opens (reviewer suggestion upstream; later).

## Anti-goals

- Leaking the xpub, derivations or labels to the sender, relay or directory. The label typed for a request stays on the device and never enters the URI.
- Looking up the Original's or the Payjoin's txid, or the sender's outpoints, on the backend. The session is watched only through the wallet's own address data.
- Contacting a directory directly from the user's IP address (key bootstrap included).
- A state where the user does not know whether they were paid, or a coin locked with no way out.
- Signing anything other than the exact proposal the engine built.

## Facts this design rests on (verified in source)

All paths are in the rust-payjoin checkout at rev 4cb8471 (`~/.cargo/git/checkouts/rust-payjoin-*/4cb8471/payjoin/src/core/`).

- **The pinned rev has the whole v2 receiver; no bump is needed.** `receive/v2/mod.rs` exposes `ReceiverBuilder::new(address, directory, ohttp_keys)` with `with_expiration` (default 24 h), `with_amount`, `with_max_fee_rate`, and the typestates `Initialized -> UncheckedOriginalPayload -> MaybeInputsOwned -> MaybeInputsSeen -> OutputsUnknown -> WantsOutputs -> WantsInputs -> WantsFeeRange -> ProvisionalProposal -> PayjoinProposal -> Monitor`, plus `HasReplyableError`, `PendingFallback` and `Closed(SessionOutcome)`, wrapped in `ReceiveSession`. `Receiver<Initialized>::pj_uri()` builds the URI with output substitution disabled.
- **Checks without synchronous callbacks.** Every check has a checklist form: `inputs_owned_checklist` / `apply_inputs_owned_checklist`, `inputs_seen_checklist` / `apply_inputs_seen_checklist`, `outputs_owned_checklist` / `apply_outputs_owned_checklist`. Items are `ChecklistItem<K>` (value `OutPoint` or `ScriptBuf`, private constructor, not serde), marked with `mark(bool)`, and must come back complete and in order (`validate_checklist`). The broadcast check has `extract_tx_to_check_broadcast_suitability` / `apply_broadcast_suitability(min_fee_rate, bool)`; `assume_interactive_receiver` skips it. So a JSON engine can hold the live receiver, hand the values to TS, and apply the answers.
- **Signing without a callback.** `Receiver<ProvisionalProposal>::psbt_to_sign()` returns the proposal with the sender's final scripts and signatures cleared (UTXO data kept); `finalize_signed_proposal(&psbt)` requires the same ntxid, **refuses any signature material on a sender input** (`psbt_input_is_signed`: final scriptSig or witness, partial sigs, taproot sigs), and keeps only `witness_utxo`, `non_witness_utxo` and final scripts per input (`prepare_psbt`), so the receiver's own input must be **finalized**, not just partially signed. The session parks in `ProvisionalProposal` (event `AppliedFeeRange`) for as long as signing takes.
- **Fee range semantics** (`receive/common/mod.rs` `calculate_psbt_with_fee_range`): the extra fee is `contributed weight x max(min_fee_rate, sender's minfeerate)`; the sender's `maxadditionalfeecontribution` pays first, the rest comes from the receiver's output; the receiver's part must stay under `contributed weight x max_effective_fee_rate`, else `FeeTooHigh`, which is a transient error (the session stays in `WantsFeeRange`). `apply_fee_range(None, None)` does not mean "no maximum": `None` falls back to the builder's `max_fee_rate`, which defaults to `FeeRate::BROADCAST_MIN` (1 sat/vB). With that default, any Original whose sender does not cover the whole input fee fails; an explicit maximum is needed either way.
- **Coin selection.** `try_preserving_privacy(candidates)` picks a candidate that avoids UIH2 for 2-output transactions and otherwise returns the first candidate, so the candidate order is the fallback policy. `InputPair::new_p2wpkh(txout, outpoint)` and `new_p2tr_keyspend(txout, outpoint)` predict the weight; nested P2WPKH goes through `InputPair::new(txin, psbtin_with_witness_utxo_and_redeem_script, None)`. The fix "keep inputs contributed through `contribute_inputs` unsigned" and the drain-script fix (`changelog.d/fix-receiver-proposal.md`) are in the pin.
- **Fallback and monitoring.** `cancel()` from any state holding a fallback moves to `PendingFallback { fallback_tx }`, then `close()`. `classify_tx(tx)` returns `Payjoin`, `Fallback` or `Unrecognized` for any transaction spending the sender's original inputs (script_sigs stripped before comparing txids), and `close(resolution)` closes the session; both work on `ReceiveSession`. `Monitor::check_for_transaction` (which looks up txids) is deprecated in 1.3.0 in favour of `classify_tx` + `close`.
- **Persistence.** The session is an event log (`receive/v2/session.rs`, `SessionEvent`, serde) replayed with `replay_event_log` (an `InMemoryPersister` per call works, as the sender does). Replay of a non-closed session after expiry returns `Expired(expiration, fallback_tx)`. `SessionHistory::fallback_tx()` exists once broadcast suitability passed. The `Created` event holds the `SessionContext`: address, directory, OHTTP keys and **the receiver's HPKE secret key**. Events also hold the Original PSBT and the committed inputs. No stability guarantee across versions.
- **Errors.** Polling: a non-fatal directory error is transient, anything else closes the session as aborted. Posting the proposal: fatal moves to `PendingFallback`. An OHTTP decapsulation failure is transient (`is_ohttp_decapsulation_failure`). Replyable errors (inputs owned, seen, no payment output) go through `create_error_request` / `process_error_response`, then `PendingFallback` when a fallback exists.
- **Sizes.** Messages are padded to 7168 bytes (`hpke.rs`; plaintext B is 7168 minus 48), the OHTTP envelope is 8192. A proposal over the limit fails `create_post_request`.
- **OHTTP keys.** `io::fetch_ohttp_keys(relay, directory)` (feature `io`) is `reqwest` with `Proxy::all(relay)`, i.e. an HTTP CONNECT tunnel through the relay, GET `/.well-known/ohttp-gateway`, `Accept: application/ohttp-keys`, 10 s timeout, body cap `MAX_OHTTP_KEYS_BODY_LEN` (`1 + 2 + 65 + 2 + u16::MAX - 3` = 65,602 bytes). The `io` feature pulls rustls with aws-lc-rs (C compiler, CMake on some targets). `OhttpKeys::decode(bytes)` is available without `io`.
- **Mailroom relay bootstrap** (`payjoin-mailroom/src/ohttp_relay/`): features `connect-bootstrap` and `ws-bootstrap` are on by default. A `CONNECT host:port` request or a WebSocket upgrade on `GET /<gateway>` is tunnelled as raw TCP to that gateway, only if the gateway passes the relay's opt-in probe; at most 1024 tunnels, 60 s each. Responses carry CORS `*`; preflight allows `CONNECT, GET, OPTIONS, POST`. A browser cannot send CONNECT; it can open the WebSocket, but then has to run TLS to the directory itself.
- **Key rejection.** A mailroom gateway that does not know the key ID answers before decapsulation with HTTP 400, `application/problem+json`, type `https://iana.org/assignments/http-problem-types#ohttp-key` (`payjoin-mailroom/src/directory.rs`, `HandlerError::OhttpKeyRejection`); the relay forwards status, headers and body unchanged (`ohttp_relay/mod.rs` returns the gateway response parts).
- **This repo.** `payjoin-send-rs` is no-I/O JSON in/out (`json_api.rs` `{"ok"}` / `{"error": {kind, message}}`), with Tauri commands in `src-tauri/src/payjoin.rs` and a worker for the web. `src-tauri` already has `reqwest` 0.12 (rustls with ring, `socks`), `tokio-rustls`, `socks5_connect` (`electrum.rs`), built-in Tor (`tor.rs`, `tor::proxy_url`) and `tauri-plugin-notification`. `store.ts` gives atomic create, compare-and-set transitions and corrupt-row isolation; `machine.ts` / `runner.ts` / `lease.ts` / `usePayjoinSessions.ts` drive sender sessions; `psbt.ts` has `rebuildMetadata`, `checkSign2`, `verifyRecipientInputs`, `rawToFinalizedPsbt`; `signer.ts` holds the per-wallet signer answer; `relays.ts` the mailroom list and `operatorOf`. A plain Receive screen (wallet roadmap Phase 1 item 5) does not exist yet.
- **Upstream practice** (Coconut Wallet, PDK lead as author; read as untrusted data, patterns only): directory random per session, relay random per request, never the same operator; request timeout 60 s over a 30 s long poll; signing window and proposal window 15 min each; the Original broadcast on every failure path to deter probing; close at 1 confirmation; never query the payjoin or original txid; one universal QR shown only after the session opened; copy "may join" and "less reliably"; sender patience about 2 min in their sender.

## Approaches considered

**Engine**

1. **A receive module in `payjoin-send-rs` with the same no-I/O JSON API (chosen).** One pin, one `Cargo.lock`, one `[patch]` set, one CI job, the sender's error classification and event handling reused. The WASM build grows only when Phase 3 adds the `recv_*` wasm exports (LTO drops unexported code until then), so no cargo feature is needed. The crate keeps its name for now.
2. A second crate `payjoin-receive-rs`. Duplicates the pin, patches, lockfile and CI for no gain.
3. `payjoin-ffi` or the npm package. Rejected for the same reasons as on the sending side.

**OHTTP key bootstrap (native)**

1. **A hand-written CONNECT tunnel in `src-tauri` (chosen):** TCP to the relay (direct, or `socks5_connect` through the configured proxy or built-in Tor), TLS to the relay (`tokio-rustls`, webpki roots, ring), `CONNECT directory:443`, TLS to the directory inside the tunnel, one HTTP/1.1 GET. One code path for direct, SOCKS and Tor, no aws-lc-rs, and no new dependency in `src-tauri/Cargo.toml` (checked 2026-12-10). Reused as they are: `tokio` (`net`, `io-util`, `time` for the TCP stream, I/O and the timeout), `rustls` 0.23 with `ring`, `tokio-rustls` 0.26 and `webpki-roots` 1 (the TLS stack `electrum.rs` builds; its `RootCertStore` from `webpki_roots::TLS_SERVER_ROOTS`, here without the trust-on-first-use pin), `electrum.rs`'s `socks5_connect` for the proxy hop, `tor::proxy_url` for built-in Tor, `base64` for the reply, and `payjoin-send-rs` (`OhttpKeys::decode`, through the engine). The HTTP/1.1 request and response are hand-written (a request line, three headers, a status line and a capped body), so no HTTP client crate is added for the tunnel.
2. `payjoin` feature `io`. Pulls aws-lc-rs (CMake, Android cross-compiles) and cannot chain the user's SOCKS proxy in front of the relay (reqwest takes one proxy).
3. `reqwest` with `Proxy::all(relay)`. Works without a user proxy only; the Tor case would still need option 1.

**Key sources and their order** in section 4 (owner decision 2026-12-10: bundled file, repo JSON, relay bootstrap in the apps; the `/svc` route and the WebSocket bootstrap are dropped).

## Design

### 1. Engine: `payjoin-send-rs/src/receive.rs`

The receiver lives beside the sender in the same `Engine` (separate session map), exported through `json_api.rs` with the same reply format and error kinds (plus `no-payjoin`). All amounts in sats, scripts and transactions in hex, PSBTs in base64.

```text
recv_create(id, address, directory, ohttp_keys_b64, expiry_secs, amount_sat?) -> { events, uri, expires_at, mailbox_hash }
recv_next_request(id, relay_url) -> { req_id, url, body_b64, content_type }      // poll (Initialized), post proposal, or post error
recv_process_response(id, req_id, status, body_b64)
  -> { events_appended, outcome: "waiting"|"original"|"posted"|"error-posted"|"fallback"|"fatal"|"transient", relay_suspect, error? }
recv_original(id) -> { original_psbt_b64, fallback_tx_hex, fee_rate_sat_vb, version,
                       inputs: [{ outpoint, script_hex, value, script_type }], outputs: [{ script_hex, value }],
                       params: { min_fee_rate_sat_vb, max_additional_fee_sat?, fee_output_index?, output_substitution } }
recv_check(id, { broadcast_ok, owned: bool[], seen: bool[], outputs: bool[] })
  -> { events_appended, state: "wants-outputs"|"replyable-error", error? }
recv_contribute(id, candidates: [{ outpoint, value, script_hex, kind: "p2wpkh"|"p2tr"|"p2sh-p2wpkh", redeem_script_hex? }], max_fee_rate_sat_vb)
  -> { events_appended, to_sign_b64, chosen, receiver_fee_sat, sender_fee_sat } | error "no-payjoin" { reason: "no-coin"|"fee-limit"|"too-large" }
recv_to_sign(id) -> to_sign_b64                                                  // after resume in ProvisionalProposal
recv_finalize(id, signed_psbt_b64) -> { events_appended }                        // finalize_signed_proposal
recv_cancel(id) -> { events_appended, fallback_tx_hex? }                         // cancel(): PendingFallback, or closed when none
recv_classify(id, tx_hex) -> "payjoin"|"fallback"|"unrecognized"|null
recv_close(id, tx_hex) -> { events_appended }                                    // classify + close; PendingFallback.close()
recv_resume(id, events) -> { state: "polling"|"checking"|"contribute"|"sign"|"posting"|"monitor"|"error"|"fallback"|"closed"|"expired", fallback_tx_hex? }
```

- `recv_original` exposes every sender input's script type (builder's call settled 2026-12-10): `script_type` is one of `p2wpkh`, `p2tr`, `p2sh-p2wpkh`, `p2sh`, `p2pkh`, `p2wsh`, `other`, read from the input's `witness_utxo`, or from the matching output of `non_witness_utxo` when only that is present; `script_hex` and `value` come from the same place. They are required: an Original with an input carrying neither UTXO field is refused by the library before this point (BIP78 requires the data), so the engine never returns an input without them.
- `recv_check` applies, in order: `apply_broadcast_suitability(Some(1 sat/vB), broadcast_ok)`, the owned, seen and outputs checklists. Each array must match the item count of its checklist (the engine re-reads the values from the live state, marks them in order, and the library validates again). The TS side computes the answers (section 3).
- `broadcast_ok` comes from local checks only (every sender input finalized and carrying UTXO data; P2WPKH and P2TR signatures valid, as `verifyRecipientInputs` does for the sender; fee rate at least 1 sat/vB). No `testmempoolaccept` (`/txs/test` would hand the Original to the backend, which could then link it to the Payjoin) and no outspend lookups of the sender's coins.
- `recv_contribute` runs `commit_outputs` (no substitution), `try_preserving_privacy`, `contribute_inputs` (one coin), `commit_inputs` and `apply_fee_range(None, Some(max))`. The minimum stays `None` on purpose (builder's call settled 2026-12-10): the library then prices the contributed input at the sender's `minfeerate` (its default behaviour, `max(1 sat/vB, minfeerate)`), and only the maximum is the app's. `FeeTooHigh`, an empty candidate list or a proposal over the size limit return `no-payjoin`; the TS side then cancels and broadcasts the Original. `receiver_fee_sat` and `sender_fee_sat` are computed from the proposal against the Original so the sign screen can show them.
- **Fee ceiling: `max_fee_rate = min(50, max(1, fastest))` sat/vB**, where `fastest` is the backend's current fastest estimate (the one Create transaction already fetches; if it cannot be fetched, 50). Why: the contributed coin would cost the same weight to spend later, so paying for it at today's fast rate is break-even for the receiver (the coin is consolidated into the payment); paying more is a premium chosen by the sender's `minfeerate`. The hard 50 sat/vB bounds a spike or a wrong estimate: at most 3,400 sats for a P2WPKH input (68 vB), 2,875 for P2TR (57.5 vB), 4,550 for P2SH-P2WPKH (91 vB). The receiver's actual share is usually far lower: am-i.exposed's own sender pays the whole input fee by default. The number is shown on the sign screen ("Your share of the fee: 140 sats, limit 3,400").
- The live receiver and the OHTTP response context per `req_id` stay in memory like the sender's; `recv_resume` replays the stored events; a request is never re-sent after a restart.
- `ENGINE_VERSION` is shared with the sender and stored with each receive session.
- Native: `src-tauri/src/payjoin.rs` gains `payjoin_recv_*` commands (same JSON strings) and `payjoin_ohttp_keys` (section 4). Web (Phase 3): the same functions as wasm exports in `wasm.rs`, run by `public/workers/payjoin.worker.js` (its `{ id, fn, args }` dispatch already covers new names).
- TS facade: `src/lib/payjoin/receive/engine.ts`, a `ReceiveEngine` built from the same `JsonCall` as `json-engine.ts` (snake_case converted in one place), loaded lazily like the sender's: only when a receive session is opened or one exists at start-up. On the website before Phase 3 the facade throws `unsupported` and the UI is not shown.

### 2. Network and servers

- **Directory:** random per session from the payjoin.org/mailroom list (the same three hosts as `RELAYS`), stored in the session. Test builds use `http://localhost:3501`.
- **Relay:** random **per request** among the built-in relays whose `operatorOf` differs from the directory's (so with three operators, two relays), or the "Payjoin relay" setting when set and not the directory's operator. A relay that fails or is `relay_suspect` is skipped for the next request. Per request rather than per session because a receive session polls for up to 24 h, and one relay should not see the whole polling pattern of one IP.
- Relay POSTs reuse `relayPost` (60 s timeout over the 30 s long poll; native through `http_fetch` with binary bodies and the user's proxy or Tor).
- Cadence: back-to-back long polls while the session is open and the app is visible (desktop: also hidden), backoff on errors as the sender runner does. Nothing is polled at the directory after the proposal is posted.

### 3. Answering the checklist from wallet data

- **Owned inputs** (`owned[i]`): true if the outpoint is in the wallet's UTXO set or among the outputs of any wallet transaction paying a wallet address, or if the input's prevout script (from the Original's UTXO data) is a wallet address (derived range plus lookahead). This covers locked, frozen and unconfirmed coins, as the library documentation requires. A true answer is a replyable error; the Original is not broadcast.
- **Seen inputs** (`seen[i]`): true if `sha256(outpoint)` is in the permanent seen set (section 7), unless the session has a cached answer. Before the answer is applied, the session's outpoints are added to the set and the answer is cached in the session record, in one write; a resumed session reuses its cached answer and so never rejects its own sender. A true answer is a replyable error; the Original is not broadcast.
- **Seen set is permanent and strict** (builder's call settled 2026-12-10): anti-probing comes first. A legitimate retry by the same sender with the same coins on a new URI is refused as seen and becomes a normal payment (the sender's wallet broadcasts its Original). This is intended, and the help entry says so.
- **Owned outputs** (`outputs[i]`): true if the script is the session address or another wallet address. The engine refuses an Original with no owned output. The TS side additionally reads the amount paid to the session address; less than a requested amount is not a check failure (it is still money received) and is shown as such.
- **Fresh coin data** (builder's call settled 2026-12-10): entering `contribute` forces one quick refresh of the wallet's address data through the existing wallet refresh path (own addresses only, no txid lookups), and candidates come only from the refreshed UTXO set, so a coin spent since the last scan is never offered. If the refresh fails, or no candidate remains after it, the session goes to `fallback` (the Original is broadcast). The refresh runs inside the signature window: `signDeadline` is counted from the Original's arrival, so a slow refresh shortens the time left to sign, and the countdown shows the real remainder.
- **Script type match** (builder's call settled 2026-12-10): candidates must have the sender's input script type, from `recv_original`'s required `script_type`. With mixed sender input types, the majority type is matched; a tie (no majority) means no Payjoin. The wallet has one script type, so in practice: a sender whose (majority) type differs from the wallet's gets no Payjoin. With no matching candidate the ruling is: tell the sender (it then broadcasts its Original) and broadcast the Original as fallback too. The pinned library can post an error reply only from the check states (`HasReplyableError` is built only by the broadcast, owned, seen and outputs checks; its fields are crate-private), so from `WantsInputs` the engine cannot post one without misreporting a check. Until an upstream API or a later pin allows it, the engine cancels (`PendingFallback`) and the receiver broadcasts the Original; the sender learns from its payment appearing on chain, or falls back on its own timeout. The script-type decision is made right after `recv_original`, before any coin is chosen.
- **Candidates for the contributed coin**, in this order (the order is the fallback when `try_preserving_privacy` finds no UIH2-safe coin): in the refreshed UTXO set, confirmed (1+ confirmation), not frozen, not reserved by another receive session or a send session (`lockedOutpoints` extended to receive sessions), not in the Original, of the sender's (majority) input script type, value above dust plus its fee at the ceiling; sorted by closeness to the payment amount (a coin much larger than the payment tells the sender more about the wallet), at most 10 passed. With no candidate: no Payjoin, the Original is broadcast.
- Underpayment, overpayment and a v1 sender are shown, never blocking.

### 4. OHTTP keys: sources, order, staleness

Owner decision 2026-12-10: no app-run endpoint. Keys come from three sources, all ending in the same check (`OhttpKeys::decode` in the engine, then the first poll must be answered by the directory's gateway).

**Bundled keys (every build).** `src/lib/payjoin/ohttp-keys.json`, checked in:

```json
{ "version": 1, "fetchedAt": "2026-12-10",
  "directories": [ { "url": "https://pj.bobspacebkk.com", "keys": "<base64 of the key config bytes>" }, ... ] }
```

One entry per built-in directory (the three mailroom hosts). `scripts/update-ohttp-keys.mjs` rewrites it: for each directory it GETs `/.well-known/ohttp-gateway` with `Accept: application/ohttp-keys` (directly, or through a relay with `--relay`; it runs on a developer machine or in CI, never on a user's device), checks status 200 and the size cap, writes the base64 and today's date, and exits non-zero on any failure without touching the file. Run before every release (added to the release checklist in `CLAUDE.md` and to the `/deploy` steps); the test build points the file at the local stack instead (a test fixture written by `scripts/payjoin-test-stack.sh`).

**Fresh keys from the repo (no server of the app's own).** The same JSON at `https://raw.githubusercontent.com/Copexit/am-i-exposed/main/src/lib/payjoin/ohttp-keys.json`, a fixed URL in `src/lib/payjoin/receive/keys.ts`:

- Fetched only when a receive session is about to start (never at app start-up, so users who never receive make no request), at most once per 24 h; the result is cached in local storage (`ami-payjoin-ohttp-keys`, the JSON plus the time fetched), cleared with "Clear all data".
- Used only if it parses, has `version` 1, is under 16 KiB, every `url` is one of the built-in directories (unknown entries ignored, so the file cannot add a server), and the chosen directory's `keys` decode in the engine. Otherwise ignored, and the next source is used.
- Requested with plain `fetch` (web) or through `http_fetch` with the configured proxy or built-in Tor (apps, as every other app request). The web CSP already allows `https:` in `connect-src`.
- Privacy: GitHub sees the IP address that fetches it (the proxy's or Tor's in the apps when set), and learns only that a receive is about to start somewhere. The consent sheet says so (section 10).

**Order.**

- **Apps:** relay bootstrap (below), then the cached or freshly fetched repo JSON, then the bundled file. The relay bootstrap goes first because it returns the directory's live key and involves no third party besides the relay.
- **Website:** cached or freshly fetched repo JSON, then the bundled file. The browser cannot send CONNECT; the WebSocket bootstrap (TLS to the directory inside WASM) is not built.
- The directory is never contacted directly from a user's device.

**Relay bootstrap (apps): `payjoin_ohttp_keys(relay, directory, proxy)` in `src-tauri/src/payjoin.rs`.**

- Opens TCP to the relay host on 443: direct, or `socks5_connect` through the configured SOCKS proxy or built-in Tor (`tor::proxy_url`), the same choice `http_fetch` makes.
- TLS to the relay with `tokio-rustls` (ring, webpki roots, the config `electrum.rs` builds without pinning), then `CONNECT <directory host>:443 HTTP/1.1` with `Host` of the same value; anything but a 2xx is an error naming the relay.
- TLS to the directory host inside the tunnel, then `GET /.well-known/ohttp-gateway HTTP/1.1`, `Accept: application/ohttp-keys`, `Connection: close`; status 200 required; no redirects; body capped at the library's bound (`MAX_OHTTP_KEYS_BODY_LEN`, 65,602 bytes); whole exchange 15 s.
- Returns the body as base64. A failure on one relay retries once on the other relay, then the next source in the order is used.
- Test builds: `http://` relay and directory on localhost are allowed (plain CONNECT and plain HTTP inside), never in release builds (`NEXT_PUBLIC_PAYJOIN_TEST`-gated on the TS side, a `debug_assertions` or test-env check on the Rust side).

**When the session counts as open.** The QR is shown only after the first poll got an answer from the directory's gateway (an encapsulated "nothing yet" response), so a wrong key is caught before anyone sees the request.

**Stale key.** When the directory does not know the key ID, the mailroom gateway answers before decapsulation with an unencapsulated **HTTP 400**, `Content-Type: application/problem+json`, body `{"type":"https://iana.org/assignments/http-problem-types#ohttp-key", "title": "key identifier unknown"}` (`payjoin-mailroom/src/directory.rs`, `HandlerError::OhttpKeyRejection`, RFC 9458 key-rejection problem type), and the relay passes status, headers and body through. The library never sees it as such (a non-200 never reaches it; its body would count as `InvalidSize`, transient). So `recv_process_response` checks it first: status 400 and a body containing `http-problem-types#ohttp-key` -> outcome `key-rejected`. A relay could forge that answer, so it counts only when a second relay returns it too. Then:

1. if a source later in the order has not been tried for this session, the session is recreated with the next source's keys (a new mailbox; nothing was shown yet);
2. otherwise the session ends (`endKind: "key-rejected"`) and the screen shows the plain address with "The Payjoin server's key changed. Update the app or try again later. This request works as a normal payment."

A decapsulation failure of a 200 answer stays transient (`relay_suspect`), as for sending.

### 5. Receive state machine

Pure, in `src/lib/payjoin/receive/machine.ts` (event and stored record in, patch and screen out), written by a runner through the store's compare-and-set, exactly like `machine.ts` / `runner.ts`.

```text
open ──original──> checking ──checks ok──> contribute ──to_sign──> sign ──signed──> posting ──posted──> posted
  │                   │                        │                    │                 │                 │
  │             replyable error           no-payjoin           window over        fatal post      window over
  │                   │                        │                 or Stop           or Stop          or Stop
  │                   v                        v                    v                 v                 v
  │                 ended                fallback (broadcast the Original) <────────────────────────────┘
  │                                            │
  ├──paid without pj──> confirming <───────────┴── a tx paying the address seen (payjoin, original or other)
  ├──Stop / 24 h──> ended                          │
  │                                         1 confirmation
  v                                                v
expired                        received-payjoin | received-plain
```

| State | Meaning | Leaves on |
|---|---|---|
| `open` | URI shown, polling for the Original | Original; Stop or expiry -> `ended`; a payment to the address without an Original -> `confirming` |
| `checking` | Original stored, checks running (seconds) | `contribute`, or replyable error -> error posted -> `ended` |
| `contribute` | Wallet address data refreshed, coin chosen from it (seconds; resumable) | `sign`; refresh failed, script type mismatch or `no-payjoin` -> `fallback` |
| `sign` | Waiting for the signature, countdown | signed -> `posting`; window over, Stop, signer blocked -> `fallback` |
| `posting` | Signed proposal being posted | posted -> `posted`; fatal -> `fallback` |
| `posted` | Watching the address for the Payjoin or the Original | seen -> `confirming`; window over or Stop -> `fallback` |
| `fallback` | Broadcasting the stored Original (`sent: "original"` written before the request) | broadcast ok or already seen -> `confirming`; rejected -> chain check decides |
| `confirming` | A tx paying the session address is in the mempool; tracks whichever of Payjoin or Original the address history shows last | first confirmation of either -> outcome; dropped -> back to `fallback` while the Original is still valid |
| `received-payjoin`, `received-plain`, `ended`, `expired` | Terminal | records deleted once shown (`seenAt`) and confirmed |

**Timers** (all from the record, so a restart resumes them; overdue timers fire on start-up after a chain check):

- **Session: 24 h** (`with_expiration(24 h)`, the URI's `EX`). With no Original by then: `expired`. With an Original held: the Original is broadcast (from the record; replay after expiry would fail, so the record holds `originalTx` itself).
- **Signature window: 15 min** from the Original's arrival (`signDeadline`). It includes the checks and the `contribute` refresh of the wallet's address data (seconds, bounded by the backend timeout); the countdown shows what is left after them. A QR round trip takes one to three minutes; 15 min also bounds how long a prober's Original holds a coin back. Over: the Original is broadcast.
- **Proposal window: 15 min** after the proposal was posted (`proposalDeadline`). Neither the Payjoin nor the Original seen on the address by then: the Original is broadcast. No coin refresh happens in this window (the coin is already reserved); only the address watch below runs. If the sender's Payjoin arrives later it conflicts with the Original; whichever confirms pays the receiver.

**When the Original is broadcast, and how.** Signature window over; proposal window over; Stop after the Original arrived; no candidate coin, fee ceiling, size limit, signer blocked; library `PendingFallback` after a fatal post; session expiry while holding it. Never after a failed owned-inputs or seen-inputs check (a probing or replayed Original). Before broadcasting, the runner does one address-data check: if a transaction already spends the sender's outpoints, it is classified instead. The broadcast goes through the wallet's backend (mempool.space or the user's own instance or Electrum server, through the user's proxy or Tor in the apps), the same `broadcastTx` path BroadcastDialog uses, without a dialog: it is the sender's signed payment to this wallet.

**Monitoring.** Only the session address's history, through the request the wallet refresh already makes (`/address/:addr/txs` or Electrum `get_history`), every 30 s while `posted`, `fallback` or `confirming`, every 60 s while `open`. Each transaction that spends a sender outpoint goes to `recv_classify`. Outcome rule (builder's call settled 2026-12-10): before confirmation, `confirming` tracks whichever of Payjoin or Original the address history shows last (a replacement in the mempool updates it, and the status line follows); the session closes on the first confirmation of either, and `paidBy` is the txid that confirmed: `payjoin` -> `received-payjoin`, `fallback` or `unrecognized` paying the address -> `received-plain`. In `open`, any transaction paying the address ends the session as `received-plain` (the sender ignored `pj`). At 1 confirmation `recv_close` closes the library session (best effort; the record is authoritative). The Payjoin and Original txids are never requested from the backend.

**Coin reservation.** The chosen coin is written as `reservedOutpoint` in the same write as the contribution events, before the sign screen shows. It is excluded from the coin selector's plans and shows an "In Payjoin" chip; manual coin control may still include it, with "Spending this coin ends the Payjoin. The sender's normal payment can still arrive." Released when the Payjoin confirms (coin spent), when the Original confirms, when the coin is spent by anything else, or at Stop once the Original is broadcast (from then on, spending the coin is a valid way to make sure only the Original can confirm).

### 6. The signing round trip

**What the signer gets.** The engine's `to_sign` (sender inputs carry UTXO data and nothing else; the receiver's input carries its UTXO data) goes through a receive variant of `rebuildMetadata`: the receiver's input regains its BIP32 or taproot derivation, `witnessUtxo`, `nonWitnessUtxo` (fetched for own non-taproot inputs from the backend, which already knows them) and `redeemScript`; the receiver's output (the session address, payment plus the coin, minus its fee share) regains its derivation only when the re-derived address matches exactly, so the signer shows it as its own; `PSBT_GLOBAL_XPUB` as for sending. Sender inputs that carry only `nonWitnessUtxo` get a derived `witnessUtxo` (taproot signers need every prevout). Nothing is added for the sender's inputs or outputs. The rebuilt PSBT is never stored.

**Checks before signing (TS, defence in depth over the library):** exactly the Original's inputs plus the reserved coin; the Original's outputs unchanged except the session output (raised by at most the coin's value) and the sender's fee output (lowered by at most `maxadditionalfeecontribution`); receiver fee share at most the ceiling. A mismatch ends in `fallback`.

**Foreign unsigned inputs per signer family.** BIP143 (segwit v0) and BIP341 (taproot) sighashes do not commit to other inputs' witnesses or scriptSigs, and the receiver's input is always segwit, so final scripts on the sender's inputs never change the receiver's signature. That makes the upstream trick possible: copy the sender's witnesses from the Original onto the sender's inputs as placeholder finals so the PSBT looks complete, then strip them before `recv_finalize` (the library refuses any signature on a sender input). Evaluated:

| Signer | Plain PSBT (sender inputs unsigned, with UTXO data) | With placeholder finals |
|---|---|---|
| Ledger, Coldcard, Jade, KeepKey (USB, file, QR) | Signs own input (the sending-side signer table: they sign with foreign inputs) | Not needed; Coldcard would then finalize a raw tx carrying stale sender witnesses |
| Sparrow and other software | Signs own input | Not needed; Sparrow would show the tx as complete and offer a broadcast that fails |
| Trezor (PSBT path) | Refuses: external inputs need ownership proofs | Refuses: it verifies presigned external inputs, and the placeholders do not verify for this tx |
| BitBox02 | Refuses: no external inputs | Same |
| Keystone, Passport, SeedSigner, Specter-DIY, other | Unverified | Unverified; helps signers that accept only "every input mine or finalized" |

**Decision:** the default copy is the plain, BIP174-correct PSBT. Trezor and BitBox02 stay blocked (`signerSupport`). For unverified devices, a "My device refused this" link on the sign screen re-exports a **compatibility copy** with placeholder finals; the choice is remembered with the wallet's signer answer. Whatever comes back, sender-input fields are ignored.

**Device lines** (the receiver's device shows a transaction that looks like a send): "Your device may show an amount leaving to an address you do not know: that is the sender's change, paid from the sender's coins, not yours. Check instead that X sats come back to your address bc1q...xyz: your coin of Y sats plus the payment, minus your fee share."

**SignStep reuse.** `SignStep` gains `deadline?: number` and `onDeadline?: () => void` (a "Sign within m:ss" line, amber under 2 min; at zero the step disables and the machine moves to `fallback`). It is used with `check`, `deviceLines` and `payjoin` as for Sign 2. Tabs as today (USB on desktop, animated QR, BBQr, file, copy).

**Strict check of the answer: `checkReceiveSign(toSignB64, returned, ownOutpoint)`** in `src/lib/payjoin/receive/psbt.ts`, sharing the core of `checkSign2` (refactored to return per-input finals): the returned copy (PSBT base64 or hex, or a raw transaction from Coldcard over QR) must have the identical unsigned transaction (outpoints in order, sequences, outputs, locktime, version); the receiver's input must carry a valid `SIGHASH_ALL` (or taproot default) signature verified locally; it is finalized in TS (`ownFinals`: P2WPKH, P2SH-P2WPKH, P2TR key path); the result is `to_sign` plus that input's final scripts, with every sender input bare. Only that goes to `recv_finalize`. Diffs are shown in plain words, as at Sign 2.

### 7. Storage

The receive records live in the same store as the sender's (`store.ts`: web IndexedDB `aie-payjoin`, apps the `payjoin-sessions` namespace of the SQLCipher-encrypted native store), discriminated by `role: "receive"` (a record without `role` is a send). Same guarantees: stored whatever the "Persist cache" setting, atomic create, compare-and-set transitions, corrupt rows isolated, the xpub text scan, never in the backup, removed by "Clear all data".

```ts
interface ReceiveLock {           // no xpub, derivations or labels
  role: "receive"; id: string; network: BitcoinNetwork;
  walletId: string;               // psbt-builder reservation id, to find the wallet and its signer answer
  address: string; amount?: number;
  directory: string; uri: string; mailboxHash: string;   // the URI is public (shown as QR); no secret in it
  state: "open" | "checking" | "contribute" | "sign" | "posting" | "posted" | "fallback" | "confirming"
       | "received-payjoin" | "received-plain" | "ended" | "expired";
  originalTx?: string; originalTxid?: string; senderOutpoints?: string[]; originalAt?: number;
  reservedOutpoint?: string; payjoinTxid?: string;        // unsigned-proposal txid, for display
  signDeadline?: number; postedAt?: number; proposalDeadline?: number;
  sent?: "original";              // written before the broadcast request
  watching?: string;              // while confirming: the Payjoin or Original txid the address history shows last
  paidBy?: string;                // the txid that confirmed first (Payjoin or Original)
  endKind?: "stopped" | "check-failed" | "unreachable" | "key-rejected";
  createdAt: number; expiresAt: number; updatedAt: number; seenAt?: number;
}
interface ReceiveProgress {       // protocol state
  id: string; events: string[]; engineVersion: string;
  seenAnswer?: boolean[];         // cached per session
  toSign?: string;                // engine output, without own derivations
}
```

- **Key material.** No wallet key data is ever stored. The engine's `Created` event holds the session's HPKE secret key (it decrypts this session's mailbox only, for at most 24 h); in the apps it is inside the encrypted store. Records are deleted after the outcome is shown and confirmed.
- **Given-out addresses** (builder's call settled 2026-12-10): every address handed out by a receive session is added to a permanent `givenOut` list per wallet (keys `given:<walletId>:<address>`, no other data), written in the same transaction as the session's create. It survives the session's deletion, whether the session was received, ended, expired or stopped, and such an address is never offered again for a new request.
- **Seen set:** keys `seen:<sha256(outpoint)>`, permanent, no other data, written in the same transaction as `seenAnswer`. Hashes rather than outpoints, so the set cannot be read back as a list of other people's coins.
- **Write order:** create (lock + `Created` events) before the QR shows; the Original (`originalTx`, `senderOutpoints`, `signDeadline`, events) in one write before any check; seen marks with `seenAnswer`; `reservedOutpoint` with the contribution events and `toSign` before the sign screen; `FinalizedProposal` before the POST; `sent: "original"` before a broadcast.
- **Replay failure** (engine version changed): with `originalTx` stored and the proposal not yet posted, the Original is broadcast and the session watched to its end; without an Original, the session ends (a sender that posted later falls back on its own).
- Two tabs: the existing lease (web phase); the apps have one window.

### 8. Privacy rules

- The backend sees only what a wallet refresh already sends: the session address (a wallet address), own coins' parent transactions, and the Original at broadcast if it comes to that. Never a lookup of the Payjoin txid, the Original's txid, or the sender's outpoints or parent transactions.
- Relay random per request, never run by the directory's operator; the directory never sees the user's IP (key bootstrap included); the only other party is GitHub, which sees the IP that fetches the repo key file (fetched only when a receive is about to start, through the proxy or Tor in the apps); built-in servers are exactly the payjoin.org/mailroom list (`https://pj.bobspacebkk.com`, `https://pj.pow.plan-b.foundation`, `https://payjoin.lab.vinteum.org`), so a client using them cannot be told apart from other wallets that do.
- The URI never enters the URL hash or a share link; the local label never enters the URI.
- The coin offered is chosen to say as little as possible (closeness to the payment, UIH2 avoidance); frozen coins are never offered.
- After the outcome, the existing Payjoin view can open the Payjoin with an ownership claim (`#tx=<txid>&pj=...`, "You" on the receiver side), built from the session; it never reaches a request or storage.

### 9. UI

**Consent** (once per wallet, from the Payjoin switch on the receive screen; stored with the wallet's local settings, encrypted in the apps like the signer answer): text in section 10. Turning on asks the signer question if the wallet has none (`SignerQuestion`); Trezor and BitBox02 cannot turn it on.

**Receive screen** (desktop and Android apps; the shared minimal Receive screen, `src/components/wallet/receive/ReceiveScreen.tsx`, built here and reused by Connect wallet; the Payjoin parts plug into it):

```text
Receive                                              [x]
  Amount (optional)  [ 120 000 ] sats
  Label, kept on this device  [ Ana, invoice 12 ]
  Payjoin  [on]  Experimental   About Payjoin

  ( Connecting to a Payjoin server... )        <- no QR until the session is open

  ┌──────────┐   bc1q8x...k2m
  │   QR     │   [Copy request]  [Copy address]
  └──────────┘
  Payjoin on. Valid until 14:32 tomorrow.
  Waiting for the sender. Keep am-i.exposed open while they pay.
                                              [Stop Payjoin]
```

**Session address and limits** (builder's call settled 2026-12-10): the request uses the next unused external address that is not in the wallet's `givenOut` list (section 7); given-out addresses are never reused. At most 5 open receive sessions per wallet: a sixth request is refused with "5 Payjoin requests are already open for this wallet. Stop one or wait for a payment." When 20 consecutive given-out addresses are still unused, the receive screen warns: "20 addresses handed out in a row have not been paid yet. Wallets that scan with a gap of 20 may not find later payments; am-i.exposed scans this wallet with a larger gap." and wallet scans of that wallet then use a gap of the unused given-out run plus 20.

**Signature needed** (opens on its own when the receive screen is up; otherwise the pill turns amber and, in the apps, an OS notification "Payjoin: signature needed" via `tauri-plugin-notification`):

```text
Payment arriving                                     [x]
  120 000 sats from the sender
  Signature needed. Sign within 12:41

  One coin from this wallet joins:   300 000 sats  (bc1q...:1)
  Back to your address bc1q8x...k2m: 419 860 sats
  Your share of the fee:             140 sats  (limit 3 400)

  [ Device (USB) | Animated QR | BBQr | File | Copy ]
  Your device may show an amount leaving to an address you do not know: ...
  My device refused this

                               [Receive without Payjoin]
```

**Status lines** (receive screen, pill menu, wallet banner): "Connecting to a Payjoin server...", "Payjoin on. Waiting for the sender.", "Signature needed. Sign within m:ss", "Sent to the sender. Waiting for the payment to appear.", "Payment seen. Waiting for 1 confirmation.", "Received with Payjoin.", "Received without Payjoin."

**Outcome screens:** received with Payjoin (amounts, coin that joined, fee share, "See it as others see it" opening the Payjoin view); received without Payjoin (why, in one line: the sender sent a normal payment, the signature window passed, no coin could join, ...; the coin is free again); ended (nothing received; the address stays in the wallet and still accepts payments).

**Coin chip:** "In Payjoin" on the reserved coin in the UTXO list, with "Stop" (confirm: "Stop this Payjoin? The sender's normal payment is broadcast now and this coin is free again.").

**Sessions in the shell:** `PayjoinPill` counts send and receive sessions ("Payjoin in progress (n)"), list entries "Paying ..." / "Receiving ...", amber when a signature is needed; the wallet view shows a banner per receive session ("Receiving with Payjoin, 23 h left. [Open] [Stop]"). Sessions keep running when the receive screen closes.

### 10. Copy drafts

Keys under `wallet.payjoin.receive.*`, six locales (Castilian tuteo), no "we/us/our", no em dashes, never "proprietary".

- Consent title: "Receive with Payjoin"
- "When someone pays a Payjoin request, one coin from this wallet may join the payment. Outsiders then cannot tell who paid how much as reliably."
- "The sender sees the coin that joins. Freeze any coin you do not want a sender to see."
- "The sender pays the extra fee for that coin up to the limit their wallet allows; any rest comes out of the amount you receive, never more than spending that coin would cost at today's fast rate."
- "Payjoin servers pass encrypted messages between both wallets for up to 24 hours. They cannot read the transaction, and a relay keeps your IP address from the server that holds the messages."
- "To start a Payjoin request, an up-to-date list of Payjoin server keys may be downloaded from GitHub (raw.githubusercontent.com), which sees your IP address, or your proxy's or Tor's in the apps when set. The list is kept on this device for a day."
- "Keep am-i.exposed open while the sender pays. Your signing device has 15 minutes to sign once the payment arrives. Some sender wallets wait only about 2 minutes and then send a normal payment."
- "If the Payjoin does not happen, the payment arrives as a normal payment."
- Buttons: "Turn on", "Not now".
- About Payjoin: "A Payjoin looks like a payment of a larger amount. Your coin goes in and comes back together with the payment, so the amounts on chain no longer show what was paid. It is not a CoinJoin: only the sender and you take part. The relay sees your IP address but not where the message goes; the server sees the message box but not your IP address. If anything fails, it is a normal payment."
- Unreachable: "Payjoin servers cannot be reached right now. This request works as a normal payment."
- Key changed: "The Payjoin server's key changed. Update the app or try again later. This request works as a normal payment."
- No coin: "No coin can join right now (it needs a confirmed coin that is not frozen). The payment was received without Payjoin."
- Window over: "The signature window passed. The sender's normal payment was broadcast."
- Device refused: "Some devices refuse a transaction with inputs from another wallet. Try the compatibility copy, or receive without Payjoin."
- Blocked signer: "This device cannot sign Payjoin transactions." (existing key)
- Experimental note, as on the sending side.

### 11. Docs

- `docs/wallet-roadmap.md` Phase 4: Payjoin receiving (v2), with the phase reached.
- `docs/development-guide.md`: a "Payjoin receiving" section (engine functions, key sources and order, `scripts/update-ohttp-keys.mjs`, bootstrap command, records, timers, test stack).
- `CLAUDE.md` release process: run `node scripts/update-ohttp-keys.mjs` and commit the file before tagging.
- `CLAUDE.md`: no new build step (same crate).
- Help entry: receiving, signer table for receiving (updated from the signet test). CHANGELOG.

## Testing

**Rust (`payjoin-send-rs`)**
- Round trip in `tests/receive_roundtrip.rs` against two in-process mailroom instances and a rust-payjoin v2 sender: create, poll in stasis, Original, checks answered from fixtures, contribute, sign with a test key, finalize, post, sender receives a valid proposal.
- Resume after every stored step; stored-event fixtures from the pinned version replay; replay after expiry returns the fallback.
- Checklist answers: wrong length refused; owned input -> replyable error -> error posted -> no fallback broadcast; seen input likewise; no owned output refused.
- Fee ceiling: within the ceiling the receiver's share is exactly `weight x max(1, minfeerate) - contribution`. Two fixed cases (builder's call settled 2026-12-10), with a P2WPKH receiver input (272 wu, 68 vB) and a 50 sat/vB ceiling:
  - am-i.exposed's own sender at a 20 sat/vB market: `minfeerate` 20, `maxadditionalfeecontribution` 1,360 sats (68 vB x 20) -> extra fee 1,360, all paid by the sender, receiver share 0 -> success (`receiver_fee_sat` 0, `sender_fee_sat` 1,360).
  - A sender with `minfeerate` 60 and no contribution: extra fee 68 x 60 = 4,080 sats from the receiver, above the cap 68 x 50 = 3,400 -> `FeeTooHigh` -> `no-payjoin` `fee-limit` -> `recv_cancel` returns the fallback, and the TS machine test checks that the Original is broadcast.
- Script types: `recv_original` reports `script_type` for inputs carrying only `witness_utxo` and only `non_witness_utxo`; majority and tie cases decide match or no Payjoin.
- Candidates: UIH2-safe coin chosen when one exists, first candidate otherwise; P2WPKH, P2TR, P2SH-P2WPKH input pairs.
- `recv_finalize` refuses a sender input with placeholder finals, partial sigs or taproot sigs; accepts the stripped copy; refuses a changed ntxid.
- `recv_classify` / `recv_close` for payjoin, fallback, unrecognized, and a tx spending nothing of the sender.
- `src-tauri`: `payjoin_ohttp_keys` against a local mailroom relay (plain CONNECT) and through a SOCKS test server; non-2xx CONNECT, redirect, oversize body and timeout are errors; release builds refuse `http://`.
- Engine: `recv_process_response` with status 400 and the `#ohttp-key` problem body -> `key-rejected`; a 400 with any other body stays transient.

**Unit (TS)**
- Checklist answers from a wallet fixture (owned by outpoint, by script, unconfirmed and frozen coins counted; seen set and cached answer).
- Candidate ranking and exclusions (frozen, reserved by send or receive, unconfirmed, wrong type, dust); candidates come only from the refreshed UTXO set (a coin spent since the last scan is not offered); a failed refresh goes to `fallback`.
- Address choice: given-out addresses skipped after the session ended, expired or was stopped; the sixth open session refused; the gap warning at 20 consecutive unused given-out addresses.
- Outcome: Original seen, then replaced by the Payjoin in the mempool -> `watching` follows; the first confirmation of either sets `paidBy`.
- Receive `rebuildMetadata`: own input derivation and UTXO data, own output derivation only on exact match, `witnessUtxo` derived for sender inputs; nothing added to sender fields.
- Pre-sign checks: extra input, changed sender output, fee share over the ceiling refused.
- `checkReceiveSign`: tampered output, extra input, missing or `SIGHASH_NONE` signature refused; Coldcard raw tx accepted; placeholders and any sender-input data from the device stripped; nested P2WPKH finals.
- Machine: every transition and timer, overdue timers on start-up after a chain check, never a broadcast after a failed owned/seen check, reservation release rules, `received-plain` when an `open` session's address is paid directly.
- Store: `role` discrimination, write order, seen set permanence, xpub scan on receive records, corrupt receive rows isolated.

**Sender bot for the local stack:** `pj-test-sender` (binary in `payjoin-send-rs`, feature `test-env`, beside `pj-test-receiver`), control API on 127.0.0.1:3511: `POST /pay` with a URI; modes `answer` (sign the proposal, publish the Payjoin to the chain mock), `patient:<s>`, `give-up:<s>` (publish the Original after s seconds), `never`, `reuse` (same inputs on a second request), `own-input` (includes the receiver's coin), `high-minfee`, `v1` (BIP78 body through the directory). It holds a fixed test key and fabricated UTXOs, like the receiver bot, and writes published transactions where the e2e chain mock (`e2e/helpers/payjoin-stack.ts`) serves them as the session address's history.

**E2E (Playwright)**
- Native wiring, every phase (`e2e/native/payjoin-receive.spec.ts`, tauri-mock): `payjoin_recv_*` answered by a scripted fake receive engine, `payjoin_ohttp_keys` answered in Node, relay requests through `http_fetch`, sessions in the in-memory store: consent, QR only after open, signature countdown, USB sign (tauri-mock `hw`), outcome, reload resume in each state, Stop.
- Real engine against the real stack: the test web build (`NEXT_PUBLIC_PAYJOIN_TEST=1`) exposes receiving with `recv_*` WASM exports and the bundled key file replaced by the local stack's keys (written by `scripts/payjoin-test-stack.sh`; the repo fetch is pointed at a local stub in test builds), so `e2e/payjoin-receive.spec.ts` runs the Rust receiver in the browser against two mailrooms and the sender bot: happy path at 1440 and 390 (Original -> sign in Node -> posted -> Payjoin on the chain mock -> 1 confirmation -> received with Payjoin); `give-up` -> received without Payjoin, coin released; signature window via `page.clock` -> Original broadcast (backend mock receives it); proposal window -> Original broadcast; `reuse` -> refused, no broadcast; `own-input` -> refused; `high-minfee` -> no Payjoin, Original broadcast; no candidate coin -> Original broadcast; reload in `sign` -> countdown resumes with the remaining time; compatibility copy round trip.
- Keys (unit, TS): repo JSON accepted only with `version` 1, size under 16 KiB, known directory URLs and keys that decode; an unknown URL entry ignored; a bad file falls back to the bundled copy; fetched only when a session starts and at most once per 24 h (no request at app start-up); order apps relay -> repo -> bundled, web repo -> bundled; `key-rejected` on one relay alone does not end the session, on two it moves to the next source, with none left it ends with the "key changed" copy and the plain address.
- `scripts/update-ohttp-keys.mjs` (`node --test scripts/__tests__/update-ohttp-keys.test.mjs` against a local HTTP stub): writes the file on success, leaves it untouched and exits non-zero on a failed or oversized answer.
- Leak checks: no request carries the xpub or a derivation; no backend request for the Original's or the Payjoin's txid or the sender's outpoints; no request to the directory host except through the relay; no request to raw.githubusercontent.com at app start-up or on a wallet scan; the URI never in the hash.
- `bundle-split.spec.ts`: home, tx scan and wallet scan never load the receive engine.

**Native, manual before each phase ships:** desktop (Linux, macOS, Windows) and Android on signet against payjoin-cli as sender and am-i.exposed as sender; built-in Tor on and off; the signet tester with his device; record each signer's behaviour (plain copy, compatibility copy) in the help table. Ledger: check whether it asks for full previous transactions of the sender's segwit v0 inputs (they cannot be fetched without a lookup this design forbids).

## Phases (each shippable on its own)

0. **Spike (no UI):** `receive.rs` with the JSON API, the round-trip test against two mailrooms, `payjoin_ohttp_keys` against the local relay with an `http` directory and against a public mailroom over Tor. Record the proposal sizes and the P2SH-P2WPKH input weight path. Gate for everything below.
1. **Desktop app:** store role, machine, runner, provider integration, receive screen with Payjoin, sign step with countdown, chip, pill and banner, copy in six locales, tests, help. Marked Experimental. Includes the shared minimal Receive screen (owner decision 2026-12-10; wallet roadmap Phase 1 item 5): next unused external address not given out, QR, copy, local label, the Payjoin switch; a component Connect wallet reuses as is. Also the key sources of section 4 (bundled file, update script, repo JSON, relay bootstrap).
2. **Android app:** the same code plus lifecycle: polling and timers resume on foreground (timers are wall-clock, so an overdue window fires on resume), QR signing with the camera, OS notification. Polls only while the app is open, no foreground service (owner decision 2026-12-10).
3. **Website:** no server needed (owner decision 2026-12-10): keys from the repo JSON then the bundled file (section 4, already built in Phase 1), `recv_*` WASM exports, the hosted-site warning used for spending, IndexedDB records (the HPKE secret is stored unencrypted there unless the Connect wallet lock has shipped, in which case under that lock).
4. **Later, not designed here:** background URI pre-reservation and connection test, more than one contributed coin, output substitution for batching.

## Risks

- **Sender patience versus QR signing time.** Some senders give up after about 2 minutes (Coconut's sender does) and broadcast the Original or ask their user; a QR round trip often takes longer. Effect: received without Payjoin, never a loss. Mitigations: the sign step opens on its own, notification, USB signing on desktop takes seconds, the consent says so; measure Bull Bitcoin's and Cake Wallet's patience in the signet test.
- **Signers refusing foreign inputs.** Trezor and BitBox02 cannot receive Payjoin; unverified devices get the compatibility copy; Ledger may want sender parent transactions. Effect: the user receives without Payjoin.
- **Probing.** A prober can learn one coin per Original by never broadcasting. The seen set, the Original broadcast on every timeout, and no broadcast after failed checks raise the cost; without a mempool test the Original can be invalid (its inputs already spent), in which case the broadcast fails and the coin was shown for nothing. Accepted to keep the Original away from the backend.
- **RBF.** A fee-bumped Original can replace a Payjoin in the mempool and the other way round; both pay the receiver, the outcome follows the confirmed one.
- **App closed during a session.** Nothing moves until it opens again; the sender sees no answer and falls back. Overdue timers broadcast the Original on the next start if nothing paid the address.
- **Event JSON across versions.** Covered by the stored Original and the replay-failure path; fixtures guard upgrades.
- **Public mailroom availability.** Three operators; with one down, sessions use the other two (the relay and directory then share no operator still, with one fewer choice).

## Effort

| Part | Estimate |
|---|---|
| Phase 0 spike (engine module, round-trip test, bootstrap command, key rejection on the local stack) | 3 days |
| Key sources (bundled JSON, update script, repo fetch and validation, order, key-rejected path) | 2 days |
| Engine completion and Rust tests | 3 days |
| Store role, machine, runner, provider | 4 days |
| PSBT preparation, compatibility copy, `checkReceiveSign` | 2 days |
| UI (consent, receive, sign with countdown, outcomes, chip, pill, banner) and copy | 4 days |
| Sender bot, Playwright and native e2e | 4 days |
| Shared minimal Receive screen | 2 days |
| Phase 1 total | about 4.5 weeks |
| Phase 2 Android lifecycle and testing | 1 week |
| Phase 3 web (WASM exports, storage, hosted-site warning; no server) | 3 to 4 days |

## Calls made in this design (check these)

- Receive module inside `payjoin-send-rs`, no cargo feature, crate not renamed.
- No mempool test and no lookup of the sender's coins before broadcast (privacy over probing resistance).
- Fee ceiling `min(50, max(1, fastest))` sat/vB on the receiver's share.
- Signature window and proposal window 15 min each; session 24 h.
- The Original is broadcast by the app on its own on every failure path after the checks passed, never after a failed owned or seen check.
- Plain PSBT by default; placeholder finals only as a remembered compatibility copy; Trezor and BitBox02 blocked.
- Relay random per request for receiving (the sender keeps per-session relays).
- OHTTP keys: apps relay bootstrap, then repo JSON, then bundled; web repo JSON, then bundled; no app-run endpoint (owner decision 2026-12-10).
- Up to 5 receive sessions may be open per wallet, each with its own never-reused address and at most one reserved coin (builder's call settled 2026-12-10).

## Left to the builder

- Layout of the receive and sign screens (frontend-design pass), countdown styling.
- Poll backoff and the watch cadence beyond the rules above.
- Tie-breaks in candidate ranking.
- Notification wording per platform.
- Whether the OHTTP keys are cached for the app's lifetime (fetched per session is the default).

## Open questions

None left: the three earlier questions (web bootstrap, plain Receive, Android background) were settled by owner decision 2026-12-10 (sections 4, 9 and Phases).
