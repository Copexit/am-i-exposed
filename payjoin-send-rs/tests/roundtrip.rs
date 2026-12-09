//! Engine tests against a real local Payjoin stack: two payjoin-mailroom
//! instances (directory and relay; a mailroom refuses to relay to itself)
//! started per test from `PAYJOIN_MAILROOM_BIN`, and the in-process test
//! receiver from `src/bin/pj-test-receiver.rs`. The sender is the BIP78
//! test vector (P2SH-P2WPKH, mainnet); signatures are not verified by the
//! library, so editing its values is fine.
//!
//!   PAYJOIN_MAILROOM_BIN=/path/to/payjoin-mailroom cargo test --locked
//!
//! Without `PAYJOIN_MAILROOM_BIN` the stack tests are skipped with a message,
//! or fail when `CI` is set.

#[allow(dead_code)]
#[path = "../src/bin/pj-test-receiver.rs"]
mod receiver;

use std::collections::BTreeMap;
use std::io::Read;
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::str::FromStr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use payjoin::bitcoin::base64::engine::general_purpose::STANDARD as B64;
use payjoin::bitcoin::base64::Engine as _;
use payjoin::bitcoin::bip32::{DerivationPath, Fingerprint, Xpub};
use payjoin::bitcoin::hashes::{sha256, Hash};
use payjoin::bitcoin::psbt::Psbt;
use payjoin::bitcoin::secp256k1::{PublicKey, Secp256k1, SecretKey};
use payjoin::bitcoin::{
    absolute, transaction, Address, Amount, Network, ScriptBuf, Transaction, TxIn, TxOut,
};
use payjoin::{OhttpKeys, PjParam};
use payjoin_send_rs::{Engine, EngineError, HttpReq, Processed, ResumeState, SendOptions};
use receiver::Reply;

// BIP78 test vector, as in payjoin-test-utils. Output 0 is the sender's
// change, output 1 pays the receiver (2,000,000 sat).
const ORIGINAL_PSBT: &str = "cHNidP8BAHMCAAAAAY8nutGgJdyYGXWiBEb45Hoe9lWGbkxh/6bNiOJdCDuDAAAAAAD+////AtyVuAUAAAAAF6kUHehJ8GnSdBUOOv6ujXLrWmsJRDCHgIQeAAAAAAAXqRR3QJbbz0hnQ8IvQ0fptGn+votneofTAAAAAAEBIKgb1wUAAAAAF6kU3k4ekGHKWRNbA1rV5tR5kEVDVNCHAQcXFgAUx4pFclNVgo1WWAdN1SYNX8tphTABCGsCRzBEAiB8Q+A6dep+Rz92vhy26lT0AjZn4PRLi8Bf9qoB/CMk0wIgP/Rj2PWZ3gEjUkTlhDRNAQ0gXwTO7t9n+V14pZ6oljUBIQMVmsAaoNWHVMS02LfTSe0e388LNitPa1UQZyOihY+FFgABABYAFEb2Giu6c4KO5YW0pfw3lGp9jMUUAAA=";
const FIXTURE: &str = "tests/fixtures/events-4cb8471.json";
const WAIT: Duration = Duration::from_secs(30);

// --- local stack ---------------------------------------------------------

struct Proc(Child);

impl Drop for Proc {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

struct Stack {
    directory: String,
    relay: String,
    keys: OhttpKeys,
    _procs: [Proc; 2],
}

fn free_port() -> u16 {
    TcpListener::bind("127.0.0.1:0")
        .expect("bind")
        .local_addr()
        .expect("addr")
        .port()
}

fn mailroom(bin: &str, port: u16) -> Proc {
    static N: AtomicUsize = AtomicUsize::new(0);
    let dir = PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join(format!(
        "mailroom-{}-{}-{port}",
        std::process::id(),
        N.fetch_add(1, Ordering::SeqCst)
    ));
    std::fs::create_dir_all(&dir).expect("mailroom dir");
    let child = Command::new(bin)
        .current_dir(&dir)
        .env("PJ_LISTENER", format!("127.0.0.1:{port}"))
        .env("PJ_STORAGE_DIR", dir.join("data"))
        // Empty polls long-poll 30 s by default; 1 s keeps the tests short.
        // The engine itself assumes nothing about this timeout.
        .env("PJ_TIMEOUT", "1")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn payjoin-mailroom");
    let proc = Proc(child);
    let end = Instant::now() + Duration::from_secs(20);
    while TcpStream::connect(("127.0.0.1", port)).is_err() {
        assert!(Instant::now() < end, "mailroom on {port} did not start");
        std::thread::sleep(Duration::from_millis(100));
    }
    proc
}

fn stack() -> Option<Stack> {
    let Ok(bin) = std::env::var("PAYJOIN_MAILROOM_BIN") else {
        assert!(
            std::env::var("CI").is_err(),
            "PAYJOIN_MAILROOM_BIN must be set in CI"
        );
        eprintln!("skipped: set PAYJOIN_MAILROOM_BIN to run the Payjoin stack tests");
        return None;
    };
    let (dp, rp) = (free_port(), free_port());
    let procs = [mailroom(&bin, dp), mailroom(&bin, rp)];
    let directory = format!("http://localhost:{dp}");
    let keys = receiver::fetch_ohttp_keys(&directory);
    Some(Stack {
        directory,
        relay: format!("http://localhost:{rp}"),
        keys,
        _procs: procs,
    })
}

// --- sender helpers ------------------------------------------------------

fn original() -> Psbt {
    Psbt::from_str(ORIGINAL_PSBT).expect("vector")
}

fn payee_script() -> ScriptBuf {
    original().unsigned_tx.output[1].script_pubkey.clone()
}

fn payee_address() -> Address {
    Address::from_script(&payee_script(), Network::Bitcoin).expect("address")
}

fn opts() -> SendOptions {
    SendOptions {
        fee_contribution_sat: 0,
        change_index: None,
        min_fee_rate_sat_vb: 1.0,
        lock_output: false,
    }
}

fn send(req: &HttpReq) -> (u16, String) {
    let body = B64.decode(&req.body_b64).expect("request body base64");
    let res = match ureq::post(&req.url)
        .set("Content-Type", &req.content_type)
        .send_bytes(&body)
    {
        Ok(res) => res,
        Err(ureq::Error::Status(_, res)) => res,
        Err(_) => return (0, String::new()),
    };
    let status = res.status();
    let mut out = Vec::new();
    res.into_reader()
        .read_to_end(&mut out)
        .expect("read response");
    (status, B64.encode(out))
}

fn exchange(engine: &mut Engine, id: &str, relay: &str) -> Processed {
    let req = engine.next_request(id, relay).expect("next_request");
    let (status, body) = send(&req);
    engine
        .process_response(id, &req.req_id, status, &body)
        .expect("process_response")
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock")
        .as_secs()
}

/// A copy of the vector whose input carries a `non_witness_utxo` padded to
/// about `pad` bytes. The prevout txid is rewritten to match it.
/// `segwit = false` also drops the witness data, so the input looks legacy.
fn with_nwu(pad: usize, segwit: bool) -> Psbt {
    let mut psbt = original();
    let wu = psbt.inputs[0].witness_utxo.clone().expect("witness_utxo");
    let vout = psbt.unsigned_tx.input[0].previous_output.vout as usize;
    let mut output: Vec<TxOut> = (0..vout).map(|_| wu.clone()).collect();
    output.push(wu);
    output.push(TxOut {
        value: Amount::ZERO,
        script_pubkey: ScriptBuf::from_bytes(vec![0x6a; pad]),
    });
    let prev = Transaction {
        version: transaction::Version::TWO,
        lock_time: absolute::LockTime::ZERO,
        input: vec![TxIn::default()],
        output,
    };
    psbt.unsigned_tx.input[0].previous_output.txid = prev.compute_txid();
    psbt.inputs[0].non_witness_utxo = Some(prev);
    if !segwit {
        psbt.inputs[0].witness_utxo = None;
        psbt.inputs[0].final_script_witness = None;
    }
    psbt
}

// --- tests ---------------------------------------------------------------

#[test]
fn roundtrip_post_poll_proposal() {
    let Some(st) = stack() else { return };
    let (session, rp, uri) = receiver::open(&st.directory, st.keys.clone(), payee_address(), None);
    let mut engine = Engine::new();

    let parsed = engine.parse_uri(&uri).expect("parse");
    assert_eq!(parsed.address, payee_address().to_string());
    let pj = parsed.pj.expect("pj");
    assert_eq!(pj.version, "v2");
    assert!(pj.expires_at.expect("expiry") > now());
    let hash = pj.mailbox_id_hash.expect("mailbox hash");
    let session_uri = session.pj_uri();
    let PjParam::V2(param) = session_uri.extras().pj_param() else {
        panic!("receiver session is not v2")
    };
    let expected = sha256::Hash::hash(&param.receiver_pubkey().to_compressed_bytes());
    assert_eq!(
        hash,
        expected.to_string(),
        "SHA-256 of the receiver session key"
    );
    assert_eq!(
        engine.parse_uri(&uri).unwrap().pj.unwrap().mailbox_id_hash,
        Some(hash)
    );

    engine.check(ORIGINAL_PSBT, &uri, &opts()).expect("check");
    let events = engine
        .start("s1", ORIGINAL_PSBT, &uri, &opts())
        .expect("start");
    assert_eq!(events.len(), 1);

    let p = exchange(&mut engine, "s1", &st.relay);
    assert_eq!(p.outcome, "posted", "{p:?}");
    assert_eq!(p.events_appended.len(), 1);

    let p = exchange(&mut engine, "s1", &st.relay);
    assert_eq!(p.outcome, "waiting", "{p:?}");
    assert!(p.events_appended.is_empty());

    let unchecked = receiver::wait_original(&st.relay, &rp, session, WAIT).expect("original");
    receiver::respond(&st.relay, &rp, unchecked, &payee_script(), Reply::Answer);

    let p = exchange(&mut engine, "s1", &st.relay);
    assert_eq!(p.outcome, "proposal", "{p:?}");
    assert_eq!(p.events_appended.len(), 1);
    let proposal = Psbt::from_str(&p.proposal_psbt_b64.expect("proposal")).expect("psbt");
    assert_eq!(proposal.unsigned_tx.input.len(), 2);
    let (outpoint, _) = receiver::utxo();
    let i = proposal
        .unsigned_tx
        .input
        .iter()
        .position(|t| t.previous_output == outpoint)
        .expect("receiver input");
    assert!(
        proposal.inputs[i].witness_utxo.is_some(),
        "receiver input carries witness_utxo"
    );

    assert_eq!(
        engine.next_request("s1", &st.relay),
        Err(EngineError::Closed)
    );
}

#[test]
fn resume_after_post_and_after_poll() {
    let Some(st) = stack() else { return };
    let (session, rp, uri) = receiver::open(&st.directory, st.keys.clone(), payee_address(), None);

    let mut events = Engine::new()
        .start("s1", ORIGINAL_PSBT, &uri, &opts())
        .expect("start");

    // Restart before the POST.
    let mut engine = Engine::new();
    assert_eq!(engine.resume("s1", &events), Ok(ResumeState::Posting));
    let p = exchange(&mut engine, "s1", &st.relay);
    assert_eq!(p.outcome, "posted", "{p:?}");
    events.extend(p.events_appended);

    // Restart after the POST.
    let mut engine = Engine::new();
    assert_eq!(engine.resume("s1", &events), Ok(ResumeState::Polling));
    let p = exchange(&mut engine, "s1", &st.relay);
    assert_eq!(p.outcome, "waiting", "{p:?}");
    events.extend(p.events_appended);

    let unchecked = receiver::wait_original(&st.relay, &rp, session, WAIT).expect("original");
    receiver::respond(&st.relay, &rp, unchecked, &payee_script(), Reply::Answer);

    // Restart after a poll; resume replaces the live session.
    let mut engine = Engine::new();
    assert_eq!(engine.resume("s1", &events), Ok(ResumeState::Polling));
    assert_eq!(engine.resume("s1", &events), Ok(ResumeState::Polling));
    let p = exchange(&mut engine, "s1", &st.relay);
    assert_eq!(p.outcome, "proposal", "{p:?}");
    events.extend(p.events_appended);

    assert_eq!(Engine::new().resume("s1", &events), Ok(ResumeState::Closed));
}

/// Writes the replay fixture (run once per rust-payjoin rev bump):
///   PAYJOIN_MAILROOM_BIN=... cargo test --test roundtrip -- --ignored write_events_fixture
#[test]
#[ignore = "writes tests/fixtures; run on a rust-payjoin rev bump"]
fn write_events_fixture() {
    let st = stack().expect("PAYJOIN_MAILROOM_BIN");
    // Expire in 2100 so the fixture stays replayable.
    let expiry = Duration::from_secs(4_102_444_800 - now());
    let (_s, _rp, uri) = receiver::open(
        &st.directory,
        st.keys.clone(),
        payee_address(),
        Some(expiry),
    );
    let mut engine = Engine::new();
    let mut events = engine
        .start("fixture", ORIGINAL_PSBT, &uri, &opts())
        .expect("start");
    let p = exchange(&mut engine, "fixture", &st.relay);
    assert_eq!(p.outcome, "posted", "{p:?}");
    events.extend(p.events_appended);
    std::fs::write(
        FIXTURE,
        serde_json::to_string_pretty(&events).unwrap() + "\n",
    )
    .unwrap();
}

#[test]
fn fixture_events_replay() {
    let events: Vec<String> =
        serde_json::from_str(&std::fs::read_to_string(FIXTURE).expect("fixture")).expect("json");
    let mut engine = Engine::new();
    assert_eq!(engine.resume("f", &events), Ok(ResumeState::Polling));
    // A poll request can be built offline from the replayed session.
    let req = engine
        .next_request("f", "https://relay.example")
        .expect("poll request");
    assert!(req.url.starts_with("https://relay.example/"), "{}", req.url);
    assert_eq!(req.content_type, "message/ohttp-req");
}

#[test]
fn expired_uri_resume_is_expired() {
    let Some(st) = stack() else { return };
    let (_s, _rp, uri) = receiver::open(
        &st.directory,
        st.keys.clone(),
        payee_address(),
        Some(Duration::from_secs(3)),
    );
    let mut engine = Engine::new();
    let expires_at = engine
        .parse_uri(&uri)
        .unwrap()
        .pj
        .unwrap()
        .expires_at
        .unwrap();
    let mut events = engine
        .start("s1", ORIGINAL_PSBT, &uri, &opts())
        .expect("start");
    let p = exchange(&mut engine, "s1", &st.relay);
    assert_eq!(p.outcome, "posted", "{p:?}");
    events.extend(p.events_appended);

    while now() <= expires_at + 1 {
        std::thread::sleep(Duration::from_millis(250));
    }
    assert_eq!(
        engine.next_request("s1", &st.relay),
        Err(EngineError::Expired)
    );
    let mut engine = Engine::new();
    assert_eq!(engine.resume("s1", &events), Ok(ResumeState::Expired));
    assert!(engine.next_request("s1", &st.relay).is_err());
    assert_eq!(
        engine.check(ORIGINAL_PSBT, &uri, &opts()),
        Err(EngineError::Expired)
    );
    assert_eq!(
        engine.start("s2", ORIGINAL_PSBT, &uri, &opts()),
        Err(EngineError::Expired)
    );
}

#[test]
fn v1_uri_parses_as_v1_and_start_refuses() {
    let address = payee_address().to_string();
    let uri = format!(
        "bitcoin:{address}?amount=0.02&label=Shop&message=Order%201&pj=https://example.com/pj&pjos=0"
    );
    let mut engine = Engine::new();
    let parsed = engine.parse_uri(&uri).expect("v1 parses");
    assert_eq!(parsed.address, address);
    assert_eq!(parsed.amount_sat, Some(2_000_000));
    assert_eq!(parsed.label.as_deref(), Some("Shop"));
    assert_eq!(parsed.message.as_deref(), Some("Order 1"));
    let pj = parsed.pj.expect("pj");
    assert_eq!(pj.version, "v1");
    assert_eq!(pj.expires_at, None);
    assert_eq!(pj.mailbox_id_hash, None);
    assert!(!pj.output_substitution);

    assert_eq!(
        engine.check(ORIGINAL_PSBT, &uri, &opts()),
        Err(EngineError::UnsupportedVersion)
    );
    assert_eq!(
        engine.start("s1", ORIGINAL_PSBT, &uri, &opts()),
        Err(EngineError::UnsupportedVersion)
    );

    // No pj at all: parses, nothing to start.
    let plain = engine
        .parse_uri(&format!("bitcoin:{address}?amount=0.02"))
        .expect("plain");
    assert_eq!(plain.pj, None);
    assert_eq!(
        engine.start("s2", ORIGINAL_PSBT, &format!("bitcoin:{address}"), &opts()),
        Err(EngineError::UnsupportedVersion)
    );
    assert_eq!(
        engine
            .parse_uri("bitcoin:notanaddress")
            .map(|_| ())
            .unwrap_err()
            .kind(),
        "invalid-uri"
    );
}

#[test]
fn garbage_relay_response_is_transient() {
    let Some(st) = stack() else { return };
    let (_s, _rp, uri) = receiver::open(&st.directory, st.keys.clone(), payee_address(), None);
    let mut engine = Engine::new();
    engine
        .start("s1", ORIGINAL_PSBT, &uri, &opts())
        .expect("start");

    let html = B64.encode("<html>Bad gateway</html>");
    for (status, body) in [
        (502, html.as_str()),
        (404, html.as_str()),
        (0, ""),
        (200, "not base64 !!"),
    ] {
        let req = engine.next_request("s1", &st.relay).unwrap();
        let p = engine
            .process_response("s1", &req.req_id, status, body)
            .unwrap();
        assert_eq!(p.outcome, "transient", "{status} {p:?}");
        assert!(p.events_appended.is_empty());
        assert!(!p.relay_suspect, "{status} {p:?}");
        assert!(p.error.is_some());
    }

    // A 200 that is not an OHTTP response (wrong size, or the right size but
    // not decapsulable) did not come from the gateway: the relay is suspect.
    let mut used = String::new();
    for body in [html.clone(), B64.encode([0x5a; 8192])] {
        let req = engine.next_request("s1", &st.relay).unwrap();
        let p = engine
            .process_response("s1", &req.req_id, 200, &body)
            .unwrap();
        assert_eq!(p.outcome, "transient", "{p:?}");
        assert!(p.relay_suspect, "{p:?}");
        assert!(p.events_appended.is_empty());
        used = req.req_id;
    }

    // A used or unknown req_id, and an unknown session.
    assert_eq!(
        engine.process_response("s1", &used, 200, ""),
        Err(EngineError::UnknownRequest)
    );
    assert_eq!(
        engine.next_request("nope", &st.relay),
        Err(EngineError::UnknownSession)
    );
    assert_eq!(
        engine.process_response("nope", "x", 200, ""),
        Err(EngineError::UnknownSession)
    );

    // The session survived all of it.
    let p = exchange(&mut engine, "s1", &st.relay);
    assert_eq!(p.outcome, "posted", "{p:?}");
}

#[test]
fn receiver_error_is_fatal() {
    let Some(st) = stack() else { return };
    let (session, rp, uri) = receiver::open(&st.directory, st.keys.clone(), payee_address(), None);
    let mut engine = Engine::new();
    let mut events = engine
        .start("s1", ORIGINAL_PSBT, &uri, &opts())
        .expect("start");
    let p = exchange(&mut engine, "s1", &st.relay);
    assert_eq!(p.outcome, "posted", "{p:?}");
    events.extend(p.events_appended);

    let unchecked = receiver::wait_original(&st.relay, &rp, session, WAIT).expect("original");
    receiver::respond(&st.relay, &rp, unchecked, &payee_script(), Reply::Error);

    let p = exchange(&mut engine, "s1", &st.relay);
    assert_eq!(p.outcome, "fatal", "{p:?}");
    assert!(p.error.is_some());
    assert!(!p.relay_suspect);
    assert_eq!(p.events_appended.len(), 1);
    events.extend(p.events_appended);

    assert_eq!(
        engine.next_request("s1", &st.relay),
        Err(EngineError::Closed)
    );
    assert_eq!(Engine::new().resume("s1", &events), Ok(ResumeState::Closed));
}

#[test]
fn oversize_original_fails_check() {
    let Some(st) = stack() else { return };
    let (_s, _rp, uri) = receiver::open(&st.directory, st.keys.clone(), payee_address(), None);
    // A 10 kB non_witness_utxo on an input without witness data stays in.
    let big = with_nwu(10_000, false).to_string();
    let mut engine = Engine::new();
    let err = engine.check(&big, &uri, &opts()).unwrap_err();
    assert_eq!(err.kind(), "too-large", "{err:?}");
    assert_eq!(
        engine.start("s1", &big, &uri, &opts()).unwrap_err().kind(),
        "too-large"
    );
    assert_eq!(
        engine.next_request("s1", &st.relay),
        Err(EngineError::UnknownSession)
    );
}

#[test]
fn stripped_original_passes_check() {
    let Some(st) = stack() else { return };
    let (_s, _rp, uri) = receiver::open(&st.directory, st.keys.clone(), payee_address(), None);
    let engine = Engine::new();
    // Stripped by the caller.
    let mut stripped = with_nwu(10_000, true);
    stripped.inputs[0].non_witness_utxo = None;
    engine
        .check(&stripped.to_string(), &uri, &opts())
        .expect("caller-stripped passes");
    // A segwit input's non_witness_utxo is stripped by the engine.
    engine
        .check(&with_nwu(10_000, true).to_string(), &uri, &opts())
        .expect("segwit nwu stripped");
}

#[test]
fn original_at_receiver_has_no_xpub_keypath_or_nwu() {
    let Some(st) = stack() else { return };
    let (session, rp, uri) = receiver::open(&st.directory, st.keys.clone(), payee_address(), None);

    let mut psbt = with_nwu(200, true);
    let xpub = Xpub::from_str("xpub661MyMwAqRbcFtXgS5sYJABqqG9YLmC4Q1Rdap9gSE8NqtwybGhePY2gZ29ESFjqJoCu1Rupje8YtGqsefD265TMg7usUDFdp6W1EGMcet8").unwrap();
    let origin = (
        Fingerprint::from([1, 2, 3, 4]),
        DerivationPath::from_str("m/84'/0'/0'/1/7").unwrap(),
    );
    let key = PublicKey::from_secret_key(
        &Secp256k1::new(),
        &SecretKey::from_slice(&[0x44; 32]).unwrap(),
    );
    psbt.xpub.insert(
        xpub,
        (origin.0, DerivationPath::from_str("m/84'/0'/0'").unwrap()),
    );
    psbt.inputs[0].bip32_derivation = BTreeMap::from([(key, origin.clone())]);
    psbt.outputs[0].bip32_derivation = BTreeMap::from([(key, origin.clone())]);
    psbt.outputs[1].bip32_derivation = BTreeMap::from([(key, origin)]);
    // Change-revealing scripts on the change output.
    psbt.outputs[0].redeem_script = Some(ScriptBuf::from_bytes(vec![0x00, 0x14, 0x11]));
    psbt.outputs[0].witness_script = Some(ScriptBuf::from_bytes(vec![0x51]));

    let mut engine = Engine::new();
    let events = engine
        .start("s1", &psbt.to_string(), &uri, &opts())
        .expect("start");
    // The stored Created event carries no xpub, derivation or nwu either.
    let created: serde_json::Value = serde_json::from_str(&events[0]).unwrap();
    let stored = created
        .pointer("/Created/psbt_ctx/original_psbt")
        .expect("stored original");
    let stored = receiver::psbt_from_json(stored);
    assert!(stored.xpub.is_empty());
    assert!(stored.inputs[0].bip32_derivation.is_empty());
    assert!(stored.inputs[0].non_witness_utxo.is_none());
    assert!(stored.outputs.iter().all(|o| o.bip32_derivation.is_empty()));
    assert!(stored
        .outputs
        .iter()
        .all(|o| o.redeem_script.is_none() && o.witness_script.is_none() && o.tap_tree.is_none()));

    let p = exchange(&mut engine, "s1", &st.relay);
    assert_eq!(p.outcome, "posted", "{p:?}");
    let _unchecked = receiver::wait_original(&st.relay, &rp, session, WAIT).expect("original");
    let got = receiver::received_original(&rp);
    // The URI says pjos=0: the sender disables substitution even with lock_output off.
    let params = &receiver::received_payload(&rp)["params"];
    assert_eq!(params["output_substitution"], "Disabled", "{params}");
    assert!(got.xpub.is_empty(), "xpub reached the receiver");
    assert!(
        got.inputs[0].bip32_derivation.is_empty(),
        "input keypath reached the receiver"
    );
    assert!(
        got.inputs[0].non_witness_utxo.is_none(),
        "nwu reached the receiver"
    );
    assert!(got.inputs[0].witness_utxo.is_some());
    assert!(
        got.outputs.iter().all(|o| o.bip32_derivation.is_empty()),
        "output keypath"
    );
    assert!(
        got.outputs
            .iter()
            .all(|o| o.redeem_script.is_none() && o.witness_script.is_none()),
        "output scripts mark the change"
    );
}

#[test]
fn contribution_never_leaves_dust_change() {
    let Some(st) = stack() else { return };
    let (session, rp, uri) = receiver::open(&st.directory, st.keys.clone(), payee_address(), None);

    // Change 600 sat above dust; inputs pay a 2,000 sat fee (~15 sat/vB).
    let mut psbt = original();
    let change_spk = psbt.unsigned_tx.output[0].script_pubkey.clone();
    let dust = change_spk.minimal_non_dust().to_sat();
    let change = dust + 600;
    let payee = psbt.unsigned_tx.output[1].value.to_sat();
    psbt.unsigned_tx.output[0].value = Amount::from_sat(change);
    psbt.inputs[0].witness_utxo.as_mut().unwrap().value = Amount::from_sat(payee + change + 2_000);

    // The app's rule: min(recommended, change - dust).
    let recommended = 1_000;
    let contribution = recommended.min(change - dust);
    assert_eq!(contribution, 600);
    let options = SendOptions {
        fee_contribution_sat: contribution,
        change_index: Some(0),
        min_fee_rate_sat_vb: 10.0,
        lock_output: true,
    };
    let mut engine = Engine::new();
    engine
        .check(&psbt.to_string(), &uri, &options)
        .expect("check");
    // clamp = false: a contribution above the change is refused, not clamped.
    let too_much = SendOptions {
        fee_contribution_sat: change + 1,
        ..options.clone()
    };
    assert_eq!(
        engine
            .check(&psbt.to_string(), &uri, &too_much)
            .unwrap_err()
            .kind(),
        "build"
    );
    assert_eq!(
        engine
            .start("x", &psbt.to_string(), &uri, &too_much)
            .unwrap_err()
            .kind(),
        "build"
    );
    let events = engine
        .start("s1", &psbt.to_string(), &uri, &options)
        .expect("start");
    // 10 sat/vB = 2500 sat/kwu.
    let created: serde_json::Value = serde_json::from_str(&events[0]).unwrap();
    assert_eq!(
        created.pointer("/Created/psbt_ctx/min_fee_rate"),
        Some(&serde_json::json!(2500))
    );
    assert_eq!(exchange(&mut engine, "s1", &st.relay).outcome, "posted");

    let unchecked = receiver::wait_original(&st.relay, &rp, session, WAIT).expect("original");
    receiver::respond(&st.relay, &rp, unchecked, &payee_script(), Reply::Answer);
    let p = exchange(&mut engine, "s1", &st.relay);
    assert_eq!(p.outcome, "proposal", "{p:?}");
    let proposal = Psbt::from_str(&p.proposal_psbt_b64.unwrap()).unwrap();
    let out = proposal
        .unsigned_tx
        .output
        .iter()
        .find(|o| o.script_pubkey == change_spk)
        .expect("change kept");
    assert_eq!(
        out.value.to_sat(),
        dust,
        "the receiver took the whole contribution, no more"
    );
}

#[test]
fn engine_version_matches_pinned_rev() {
    let manifest = include_str!("../Cargo.toml");
    let line = manifest
        .lines()
        .find(|l| l.starts_with("payjoin ="))
        .expect("payjoin dependency");
    let rev = line
        .split("rev = \"")
        .nth(1)
        .expect("rev")
        .split('"')
        .next()
        .unwrap();
    let (version, short) = payjoin_send_rs::ENGINE_VERSION
        .split_once('+')
        .expect("+rev");
    assert_eq!(version, env!("CARGO_PKG_VERSION"));
    assert_eq!(short.len(), 7);
    assert!(
        rev.starts_with(short),
        "ENGINE_VERSION {short} vs Cargo.toml rev {rev}"
    );
}

#[test]
fn uppercase_qr_uri_parses_as_v2() {
    // The whole URI uppercased, as a QR code in alphanumeric mode carries it. The pj
    // fragment is uppercase by BIP77; the address must be bech32 to survive this.
    let uri = "bitcoin:bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4?amount=0.0005&label=shop\
               &pj=https://example.com/txjcgktkxluuz%23ex1c4uc6es-oh1qypm5jxyns754y4r45qwe336qfx6zr8dqgvqculvztv20tfveydmfqc\
               -rk1q0djs3vvdxwqqtlq8022qgxsx7ml9phz6edsf6akewqg758jps2ev"
        .to_uppercase();
    let parsed = Engine::new().parse_uri(&uri).expect("uppercase URI parses");
    assert_eq!(parsed.address, "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4");
    assert_eq!(parsed.amount_sat, Some(50_000));
    let pj = parsed.pj.expect("pj");
    assert_eq!(pj.version, "v2");
    assert!(pj.expires_at.is_some());
    assert!(pj.mailbox_id_hash.is_some());
}
