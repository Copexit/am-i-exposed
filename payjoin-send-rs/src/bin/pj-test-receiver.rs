//! Test-only BIP77 v2 receiver (feature `test-env`). Never used in a build
//! that ships. It holds one fixed test key and one fabricated mainnet P2WPKH
//! UTXO, answers through a real directory and relay, and never talks to a
//! Bitcoin backend.
//!
//! Usage:
//!   pj-test-receiver --directory http://localhost:3501 \
//!     --ohttp-relay http://localhost:3502 [--expiry <secs>]
//!
//! Control API on 127.0.0.1:3510:
//!   POST /mode      body `answer` | `delay:<s>` | `never` | `substitute`
//!   GET  /uri       a fresh mailbox (BIP21 URI) per call; `/uri?expiry=<secs>`
//!                   overrides --expiry for that mailbox; in `substitute` mode
//!                   the URI has no `pjos=0` (set the mode first)
//!   GET  /original  the last received Original as raw tx hex (404 before one)
//!   GET  /utxo      the receiver UTXO as mempool.space prevout JSON
//!
//! `tests/roundtrip.rs` includes this file as a module and drives the same
//! helpers in-process.

use std::io::{BufRead, BufReader, Read, Write};
use std::time::{Duration, Instant};

use payjoin::bitcoin::consensus::encode::serialize_hex;
use payjoin::bitcoin::hashes::{sha256d, Hash};
use payjoin::bitcoin::secp256k1::{Message, PublicKey, Secp256k1, SecretKey};
use payjoin::bitcoin::sighash::{EcdsaSighashType, SighashCache};
use payjoin::bitcoin::{
    ecdsa, Address, Amount, CompressedPublicKey, FeeRate, Network, OutPoint, Psbt, ScriptBuf,
    Transaction, TxOut, Txid, Witness,
};
use payjoin::persist::{InMemoryPersister, OptionalTransitionOutcome, SessionPersister};
use payjoin::receive::v2::{
    Initialized, Receiver, ReceiverBuilder, SessionEvent, UncheckedOriginalPayload,
};
use payjoin::receive::InputPair;
use payjoin::{OhttpKeys, Request};

pub type Persister = InMemoryPersister<SessionEvent>;

/// How the receiver answers an Original.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Reply {
    Answer,
    Substitute,
    /// Refuse the Original with a replyable error (the sender sees a receiver error).
    Error,
}

const UTXO_VALUE_SAT: u64 = 50_000;

fn secret(byte: u8) -> SecretKey {
    SecretKey::from_slice(&[byte; 32]).expect("valid test key")
}

fn p2wpkh(byte: u8) -> (SecretKey, PublicKey, Address) {
    let sk = secret(byte);
    let pk = PublicKey::from_secret_key(&Secp256k1::new(), &sk);
    let address = Address::p2wpkh(&CompressedPublicKey(pk), Network::Bitcoin);
    (sk, pk, address)
}

/// The receiver's own receiving address (mainnet P2WPKH).
pub fn receive_address() -> Address {
    p2wpkh(0x22).2
}

/// Where `substitute` mode moves the payment.
pub fn substitute_script() -> ScriptBuf {
    p2wpkh(0x33).2.script_pubkey()
}

/// The receiver's single UTXO (fabricated outpoint, P2WPKH under key 0x11).
pub fn utxo() -> (OutPoint, TxOut) {
    let txid = Txid::from_raw_hash(sha256d::Hash::hash(b"pj-test-receiver utxo"));
    let txout = TxOut {
        value: Amount::from_sat(UTXO_VALUE_SAT),
        script_pubkey: p2wpkh(0x11).2.script_pubkey(),
    };
    (OutPoint { txid, vout: 0 }, txout)
}

pub fn utxo_json() -> String {
    let (outpoint, txout) = utxo();
    let address = Address::from_script(&txout.script_pubkey, Network::Bitcoin).expect("address");
    serde_json::json!({
        "txid": outpoint.txid.to_string(),
        "vout": outpoint.vout,
        "prevout": {
            "scriptpubkey": txout.script_pubkey.to_hex_string(),
            "scriptpubkey_asm": txout.script_pubkey.to_asm_string(),
            "scriptpubkey_type": "v0_p2wpkh",
            "scriptpubkey_address": address.to_string(),
            "value": txout.value.to_sat(),
        }
    })
    .to_string()
}

/// POST an OHTTP request; an HTTP error yields an empty body (the library
/// then reports a transient error).
pub fn post(req: &Request) -> Vec<u8> {
    let res = match ureq::post(&req.url)
        .set("Content-Type", req.content_type)
        .send_bytes(&req.body)
    {
        Ok(res) => res,
        Err(ureq::Error::Status(_, res)) => res,
        Err(_) => return Vec::new(),
    };
    let mut body = Vec::new();
    let _ = res.into_reader().read_to_end(&mut body);
    body
}

pub fn fetch_ohttp_keys(directory: &str) -> OhttpKeys {
    let mut keys = Vec::new();
    ureq::get(&format!("{directory}/.well-known/ohttp-gateway"))
        .call()
        .expect("fetch ohttp keys")
        .into_reader()
        .read_to_end(&mut keys)
        .expect("read ohttp keys");
    OhttpKeys::decode(&keys).expect("decode ohttp keys")
}

/// Open a fresh receiver session (a new mailbox) paying to `address`.
pub fn open(
    directory: &str,
    keys: OhttpKeys,
    address: Address,
    expiry: Option<Duration>,
) -> (Receiver<Initialized>, Persister, String) {
    let persister = Persister::default();
    let mut builder = ReceiverBuilder::new(address, directory, keys).expect("receiver builder");
    if let Some(expiry) = expiry {
        builder = builder.with_expiration(expiry);
    }
    let session = builder.build().save(&persister).expect("save");
    let uri = session.pj_uri().to_string();
    (session, persister, uri)
}

/// Poll the mailbox until the Original arrives, the session fails or `max` passes.
pub fn wait_original(
    relay: &str,
    persister: &Persister,
    mut session: Receiver<Initialized>,
    max: Duration,
) -> Option<Receiver<UncheckedOriginalPayload>> {
    let end = Instant::now() + max;
    while Instant::now() < end {
        let (req, ctx) = session.create_poll_request(relay).ok()?;
        match session.process_response(&post(&req), ctx).save(persister) {
            Ok(OptionalTransitionOutcome::Progress(unchecked)) => return Some(unchecked),
            Ok(OptionalTransitionOutcome::Stasis(same)) => session = same,
            Err(e) => {
                eprintln!("receiver poll failed: {e}");
                return None;
            }
        }
    }
    None
}

/// The Original payload (PSBT and sender parameters) exactly as the receiver
/// decrypted it, read back from the receiver's own session events.
pub fn received_payload(persister: &Persister) -> serde_json::Value {
    for event in persister.load().expect("load") {
        let value = serde_json::to_value(&event).expect("event json");
        if let Some(original) = value.pointer("/RetrievedOriginalPayload/original") {
            return original.clone();
        }
    }
    panic!("receiver has no Original")
}

pub fn received_original(persister: &Persister) -> Psbt {
    psbt_from_json(&received_payload(persister)["psbt"])
}

/// A PSBT as serde_json writes it inside session events.
pub fn psbt_from_json(value: &serde_json::Value) -> Psbt {
    serde_json::from_value(value.clone()).expect("psbt json")
}

/// Sign the receiver's P2WPKH input for real.
pub fn sign_own_input(psbt: &Psbt) -> Psbt {
    let (outpoint, txout) = utxo();
    let mut psbt = psbt.clone();
    let i = psbt
        .unsigned_tx
        .input
        .iter()
        .position(|t| t.previous_output == outpoint)
        .expect("receiver input present");
    let sighash = SighashCache::new(&psbt.unsigned_tx)
        .p2wpkh_signature_hash(i, &txout.script_pubkey, txout.value, EcdsaSighashType::All)
        .expect("sighash");
    let secp = Secp256k1::new();
    let (sk, pk, _) = p2wpkh(0x11);
    let signature = ecdsa::Signature {
        signature: secp.sign_ecdsa(&Message::from_digest(sighash.to_byte_array()), &sk),
        sighash_type: EcdsaSighashType::All,
    };
    psbt.inputs[i].final_script_witness = Some(Witness::p2wpkh(&signature, &pk));
    psbt
}

/// Answer the Original: a proposal (optionally with a substituted output),
/// or a replyable error. `own` is the receiver's payment script.
pub fn respond(
    relay: &str,
    persister: &Persister,
    unchecked: Receiver<UncheckedOriginalPayload>,
    own: &ScriptBuf,
    reply: Reply,
) {
    if reply == Reply::Error {
        let has_error = match unchecked
            .check_broadcast_suitability(None, |_| Ok(false))
            .save(persister)
        {
            Ok(_) => panic!("the refusal must not pass"),
            Err(e) => e.fatal_state().expect("replyable error state"),
        };
        let (req, ctx) = has_error
            .create_error_request(relay)
            .expect("error request");
        let res = post(&req);
        let _ = has_error.process_error_response(&res, ctx).save(persister);
        return;
    }
    let (outpoint, txout) = utxo();
    let input = InputPair::new_p2wpkh(txout, outpoint).expect("input pair");
    let mut outputs = unchecked
        .check_broadcast_suitability(None, |_| Ok(true))
        .save(persister)
        .expect("broadcast suitability")
        .check_inputs_not_owned(&mut |_| Ok(false))
        .save(persister)
        .expect("inputs not owned")
        .check_no_inputs_seen_before(&mut |_| Ok(false))
        .save(persister)
        .expect("inputs not seen")
        .identify_receiver_outputs(&mut |s| Ok(s == own))
        .save(persister)
        .expect("receiver outputs");
    if reply == Reply::Substitute {
        match outputs
            .clone()
            .substitute_receiver_script(&substitute_script())
        {
            Ok(substituted) => outputs = substituted,
            Err(e) => eprintln!("substitution refused: {e}"),
        }
    }
    let proposal = outputs
        .commit_outputs()
        .save(persister)
        .expect("commit outputs")
        .contribute_inputs([input])
        .expect("contribute inputs")
        .commit_inputs()
        .save(persister)
        .expect("commit inputs")
        .apply_fee_range(None, Some(FeeRate::from_sat_per_vb_u32(1000)))
        .save(persister)
        .expect("fee range")
        .finalize_proposal(|psbt| Ok(sign_own_input(psbt)))
        .save(persister)
        .expect("finalize");
    let (req, ctx) = proposal
        .create_post_request(relay)
        .expect("proposal request");
    let res = post(&req);
    proposal
        .process_response(&res, ctx)
        .save(persister)
        .expect("post proposal");
}

// --- binary: control server ---------------------------------------------

struct Shared {
    mode: String,
    original: Option<Transaction>,
}

fn arg(args: &[String], name: &str) -> Option<String> {
    args.iter()
        .position(|a| a == name)
        .and_then(|i| args.get(i + 1))
        .cloned()
}

fn serve_session(
    directory: String,
    relay: String,
    keys: OhttpKeys,
    expiry: Duration,
    shared: std::sync::Arc<std::sync::Mutex<Shared>>,
) -> String {
    let address = receive_address();
    let own = address.script_pubkey();
    let (session, persister, uri) = open(&directory, keys, address, Some(expiry));
    std::thread::spawn(move || {
        let Some(unchecked) = wait_original(&relay, &persister, session, expiry) else {
            return;
        };
        let mode = {
            let mut s = shared.lock().expect("lock");
            s.original = Some(unchecked.extract_tx_to_check_broadcast_suitability());
            s.mode.clone()
        };
        let reply = match mode.as_str() {
            "never" => return,
            "substitute" => Reply::Substitute,
            m => {
                if let Some(secs) = m.strip_prefix("delay:").and_then(|s| s.parse().ok()) {
                    std::thread::sleep(Duration::from_secs(secs));
                }
                Reply::Answer
            }
        };
        respond(&relay, &persister, unchecked, &own, reply);
    });
    uri
}

fn reply_http(stream: &mut std::net::TcpStream, code: u16, content_type: &str, body: &str) {
    let reason = if code == 200 { "OK" } else { "Error" };
    let _ = write!(
        stream,
        "HTTP/1.1 {code} {reason}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nAccess-Control-Allow-Origin: *\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
}

#[allow(dead_code)]
fn main() {
    let args: Vec<String> = std::env::args().collect();
    let directory = arg(&args, "--directory").expect("--directory");
    let relay = arg(&args, "--ohttp-relay").expect("--ohttp-relay");
    let expiry = Duration::from_secs(
        arg(&args, "--expiry")
            .map(|s| s.parse().expect("--expiry secs"))
            .unwrap_or(3600),
    );
    let keys = fetch_ohttp_keys(&directory);
    let shared = std::sync::Arc::new(std::sync::Mutex::new(Shared {
        mode: "answer".into(),
        original: None,
    }));
    let listener = std::net::TcpListener::bind("127.0.0.1:3510").expect("bind 127.0.0.1:3510");
    eprintln!(
        "pj-test-receiver: control on 127.0.0.1:3510, address {}",
        receive_address()
    );
    for stream in listener.incoming() {
        let Ok(mut stream) = stream else { continue };
        let mut reader = BufReader::new(stream.try_clone().expect("clone stream"));
        let mut line = String::new();
        if reader.read_line(&mut line).is_err() {
            continue;
        }
        let mut length = 0usize;
        loop {
            let mut header = String::new();
            if reader.read_line(&mut header).is_err() || header.trim().is_empty() {
                break;
            }
            if let Some((k, v)) = header.split_once(':') {
                if k.eq_ignore_ascii_case("content-length") {
                    length = v.trim().parse().unwrap_or(0);
                }
            }
        }
        let mut body = vec![0u8; length.min(1024)];
        let _ = reader.read_exact(&mut body);
        let body = String::from_utf8_lossy(&body).trim().to_string();
        let mut parts = line.split_whitespace();
        let (method, path) = (parts.next().unwrap_or(""), parts.next().unwrap_or(""));
        match (method, path) {
            ("POST", "/mode") => {
                let valid = matches!(body.as_str(), "answer" | "never" | "substitute")
                    || body
                        .strip_prefix("delay:")
                        .is_some_and(|s| s.parse::<u64>().is_ok());
                if valid {
                    shared.lock().expect("lock").mode = body;
                    reply_http(&mut stream, 200, "text/plain", "ok");
                } else {
                    reply_http(&mut stream, 400, "text/plain", "bad mode");
                }
            }
            ("GET", p) if p == "/uri" || p.starts_with("/uri?expiry=") => {
                let expiry = p
                    .strip_prefix("/uri?expiry=")
                    .and_then(|s| s.parse().ok())
                    .map(Duration::from_secs)
                    .unwrap_or(expiry);
                let uri = serve_session(
                    directory.clone(),
                    relay.clone(),
                    keys.clone(),
                    expiry,
                    shared.clone(),
                );
                // The library writes pjos=0; substitution needs a URI that allows it
                let uri = if shared.lock().expect("lock").mode == "substitute" {
                    uri.replace("pjos=0&", "").replace("&pjos=0", "")
                } else {
                    uri
                };
                reply_http(&mut stream, 200, "text/plain", &uri);
            }
            ("GET", "/original") => match &shared.lock().expect("lock").original {
                Some(tx) => reply_http(&mut stream, 200, "text/plain", &serialize_hex(tx)),
                None => reply_http(&mut stream, 404, "text/plain", "no original yet"),
            },
            ("GET", "/utxo") => reply_http(&mut stream, 200, "application/json", &utxo_json()),
            _ => reply_http(&mut stream, 404, "text/plain", "not found"),
        }
    }
}
