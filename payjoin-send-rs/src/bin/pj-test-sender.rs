//! Test-only BIP77 v2 sender (feature `test-env`) for the receive e2e. Never used in
//! a build that ships. It holds one fixed test key and fabricated mainnet P2TR coins,
//! pays through this crate's own sender engine over a real relay and directory, and
//! never talks to a Bitcoin backend: what it "broadcasts" is listed on its control
//! API, where the e2e chain mock (e2e/helpers/payjoin-stack.ts) picks it up and
//! serves it as the receiving address's history.
//!
//! Usage:
//!   pj-test-sender --ohttp-relay http://localhost:3503
//!
//! Control API on 127.0.0.1:3511:
//!   POST /mode   body, for the next payments:
//!                `answer`       sign the proposal and publish the Payjoin (patient for 1 h)
//!                `patient:<s>`  as answer, but publish the Original when no proposal came within s seconds
//!                `give-up:<s>`  never take the proposal: publish the Original s seconds after posting it
//!                `never`        post the Original, then nothing (no poll, nothing published)
//!                `reuse`        as answer, spending the previous payment's coins again
//!                `own-input`    as answer, with one more input paying from the receiver's own address
//!                `high-minfee`  as answer, asking for a 60 sat/vB minimum and contributing nothing
//!                `v1`           a BIP78 request (plain PSBT, `v=1`) posted to the directory's mailbox
//!   POST /pay    body: a BIP21 URI with `pj=`; pays it in the background with the current mode
//!   GET  /state  `{"published": [tx hex], "prevouts": [mempool.space vin prevout JSON per coin]}`
//!   GET  /original  the last Original as raw tx hex (404 before one)
//!   POST /reset  forget published txs, prevouts, the last Original and coins, mode back to `answer`;
//!                payments still running from before never publish (one e2e test per reset)

use std::io::{BufRead, BufReader, Read, Write};
use std::str::FromStr;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use payjoin::bitcoin::base64::engine::general_purpose::STANDARD as B64;
use payjoin::bitcoin::base64::Engine as _;
use payjoin::bitcoin::consensus::encode::serialize_hex;
use payjoin::bitcoin::hashes::{sha256d, Hash};
use payjoin::bitcoin::key::{Keypair, TapTweak};
use payjoin::bitcoin::psbt::{Input, Psbt};
use payjoin::bitcoin::secp256k1::{Message, Secp256k1, SecretKey};
use payjoin::bitcoin::sighash::{Prevouts, SighashCache, TapSighashType};
use payjoin::bitcoin::{
    absolute, taproot, transaction, Address, Amount, Network, OutPoint, ScriptBuf, Sequence,
    Transaction, TxIn, TxOut, Txid, Witness,
};
use payjoin::Uri;
use payjoin_send_rs::{Engine, HttpReq, SendOptions};

const COIN_SAT: u64 = 200_000;
const FEE_SAT: u64 = 500;
/// Paid when the URI has no amount
const DEFAULT_PAY_SAT: u64 = 50_000;
const ANSWER_PATIENCE: Duration = Duration::from_secs(3600);

fn keypair() -> Keypair {
    let sk = SecretKey::from_slice(&[0x66; 32]).expect("valid test key");
    Keypair::from_secret_key(&Secp256k1::new(), &sk)
}

/// The sender's own address (mainnet P2TR, key path): its coins and its change.
fn own_script() -> ScriptBuf {
    let (xonly, _) = keypair().x_only_public_key();
    Address::p2tr(&Secp256k1::new(), xonly, None, Network::Bitcoin).script_pubkey()
}

/// The n-th fabricated coin of the sender.
fn coin(n: u64) -> (OutPoint, TxOut) {
    let txid = Txid::from_raw_hash(sha256d::Hash::hash(
        format!("pj-test-sender coin {n}").as_bytes(),
    ));
    let txout = TxOut {
        value: Amount::from_sat(COIN_SAT),
        script_pubkey: own_script(),
    };
    (OutPoint { txid, vout: 0 }, txout)
}

fn prevout_json(outpoint: &OutPoint, txout: &TxOut) -> serde_json::Value {
    let address = Address::from_script(&txout.script_pubkey, Network::Bitcoin)
        .map(|a| a.to_string())
        .unwrap_or_default();
    serde_json::json!({
        "txid": outpoint.txid.to_string(),
        "vout": outpoint.vout,
        "prevout": {
            "scriptpubkey": txout.script_pubkey.to_hex_string(),
            "scriptpubkey_asm": "",
            "scriptpubkey_type": "v1_p2tr",
            "scriptpubkey_address": address,
            "value": txout.value.to_sat(),
        }
    })
}

/// Key-path signatures on every input paying from the sender's own script; others stay as they are.
fn sign_own(psbt: &mut Psbt, prevouts: &[TxOut]) {
    let secp = Secp256k1::new();
    let tweaked = keypair().tap_tweak(&secp, None).to_keypair();
    let own = own_script();
    let mut cache = SighashCache::new(psbt.unsigned_tx.clone());
    for (i, prev) in prevouts.iter().enumerate() {
        if prev.script_pubkey != own {
            continue;
        }
        let sighash = cache
            .taproot_key_spend_signature_hash(i, &Prevouts::All(prevouts), TapSighashType::Default)
            .expect("sighash");
        let signature =
            secp.sign_schnorr_no_aux_rand(&Message::from_digest(sighash.to_byte_array()), &tweaked);
        psbt.inputs[i].final_script_witness = Some(Witness::p2tr_key_spend(&taproot::Signature {
            signature,
            sighash_type: TapSighashType::Default,
        }));
    }
}

/// The signed Original: `coins` (plus `extra`, signed with a dummy witness), the payment, the change.
fn original(
    coins: &[(OutPoint, TxOut)],
    extra: Option<(OutPoint, TxOut)>,
    payee: ScriptBuf,
    amount: u64,
) -> Psbt {
    let mut ins = coins.to_vec();
    ins.extend(extra.clone());
    let total: u64 = ins.iter().map(|(_, o)| o.value.to_sat()).sum();
    let tx = Transaction {
        version: transaction::Version::TWO,
        lock_time: absolute::LockTime::ZERO,
        input: ins
            .iter()
            .map(|(op, _)| TxIn {
                previous_output: *op,
                sequence: Sequence::ENABLE_RBF_NO_LOCKTIME,
                ..Default::default()
            })
            .collect(),
        output: vec![
            TxOut {
                value: Amount::from_sat(amount),
                script_pubkey: payee,
            },
            TxOut {
                value: Amount::from_sat(total - amount - FEE_SAT),
                script_pubkey: own_script(),
            },
        ],
    };
    let mut psbt = Psbt::from_unsigned_tx(tx).expect("unsigned psbt");
    for (input, (_, txout)) in psbt.inputs.iter_mut().zip(&ins) {
        *input = Input {
            witness_utxo: Some(txout.clone()),
            ..Default::default()
        };
    }
    let prevouts: Vec<TxOut> = ins.iter().map(|(_, o)| o.clone()).collect();
    sign_own(&mut psbt, &prevouts);
    if extra.is_some() {
        // The receiver's coin cannot be signed here: a zero placeholder witness, which fails the receiver's local signature check
        let last = psbt.inputs.len() - 1;
        psbt.inputs[last].final_script_witness = Some(Witness::from_slice(&[[0u8; 64]]));
    }
    psbt
}

/// The transaction of a PSBT whose inputs are all final.
fn extract(psbt: &Psbt) -> Transaction {
    let mut tx = psbt.unsigned_tx.clone();
    for (txin, input) in tx.input.iter_mut().zip(&psbt.inputs) {
        txin.witness = input.final_script_witness.clone().unwrap_or_default();
        txin.script_sig = input.final_script_sig.clone().unwrap_or_default();
    }
    tx
}

/// POST through the relay; status 0 on a network failure.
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
    let _ = res.into_reader().read_to_end(&mut out);
    (status, B64.encode(out))
}

// --- one payment ---------------------------------------------------------

#[derive(Default)]
struct Shared {
    mode: String,
    /// Fabricated coins handed out so far
    next_coin: u64,
    last_coins: Vec<(OutPoint, TxOut)>,
    /// Every coin ever spent by an Original (the chain mock's prevouts)
    prevouts: Vec<serde_json::Value>,
    published: Vec<String>,
    original: Option<String>,
    /// Bumped by /reset: a payment started before it publishes nothing
    generation: u64,
}

type State = Arc<Mutex<Shared>>;

fn publish(state: &State, generation: u64, tx: &Transaction) {
    let mut s = state.lock().expect("lock");
    if s.generation == generation {
        s.published.push(serialize_hex(tx));
    }
}

fn pay(state: State, relay: String, uri: String) {
    let parsed = match Uri::try_from(uri.as_str()) {
        Ok(u) => u.assume_checked(),
        Err(e) => return eprintln!("pj-test-sender: bad URI: {e}"),
    };
    let payee = parsed.address().script_pubkey();
    let amount = parsed
        .amount()
        .map(|a| a.to_sat())
        .unwrap_or(DEFAULT_PAY_SAT);
    let (mode, coins, generation) = {
        let mut s = state.lock().expect("lock");
        let coins = if s.mode == "reuse" && !s.last_coins.is_empty() {
            s.last_coins.clone()
        } else {
            s.next_coin += 1;
            vec![coin(s.next_coin)]
        };
        s.last_coins = coins.clone();
        for (op, out) in &coins {
            s.prevouts.push(prevout_json(op, out));
        }
        (s.mode.clone(), coins, s.generation)
    };
    // From the receiver's own address, with a zero placeholder witness: the receiver refuses it at
    // the local signature check of the Original (localBroadcastOk), before the owned-inputs answer
    let extra = (mode == "own-input").then(|| {
        let txid = Txid::from_raw_hash(sha256d::Hash::hash(b"pj-test-sender receiver coin"));
        (
            OutPoint { txid, vout: 0 },
            TxOut {
                value: Amount::from_sat(COIN_SAT),
                script_pubkey: payee.clone(),
            },
        )
    });
    let psbt = original(&coins, extra, payee, amount);
    let original_tx = extract(&psbt);
    state.lock().expect("lock").original = Some(serialize_hex(&original_tx));

    if mode == "v1" {
        return pay_v1(&state, &parsed, &psbt, &original_tx, &coins, generation);
    }

    let opts = SendOptions {
        fee_contribution_sat: 0,
        change_index: None,
        min_fee_rate_sat_vb: if mode == "high-minfee" { 60.0 } else { 1.0 },
        lock_output: false,
    };
    let mut engine = Engine::new();
    if let Err(e) = engine.start("s", &psbt.to_string(), &uri, &opts) {
        return eprintln!("pj-test-sender: start failed: {e:?}");
    }
    // The Original's POST, retried while transient
    let posted_at = Instant::now();
    loop {
        if posted_at.elapsed() > Duration::from_secs(60) {
            return eprintln!("pj-test-sender: the Original could not be posted");
        }
        let Ok(req) = engine.next_request("s", &relay) else {
            return;
        };
        let (status, body) = send(&req);
        match engine.process_response("s", &req.req_id, status, &body) {
            Ok(p) if p.outcome == "posted" => break,
            Ok(p) if p.outcome == "transient" => std::thread::sleep(Duration::from_secs(1)),
            other => return eprintln!("pj-test-sender: post failed: {other:?}"),
        }
    }

    let patience = match mode.as_str() {
        "never" => return,
        m if m.starts_with("give-up:") => {
            let secs = m["give-up:".len()..].parse().unwrap_or(0);
            std::thread::sleep(Duration::from_secs(secs));
            return publish(&state, generation, &original_tx);
        }
        m if m.starts_with("patient:") => {
            Duration::from_secs(m["patient:".len()..].parse().unwrap_or(0))
        }
        _ => ANSWER_PATIENCE,
    };
    let end = Instant::now() + patience;
    while Instant::now() < end {
        let Ok(req) = engine.next_request("s", &relay) else {
            return;
        };
        let (status, body) = send(&req);
        match engine.process_response("s", &req.req_id, status, &body) {
            Ok(p) if p.outcome == "proposal" => {
                let b64 = p.proposal_psbt_b64.unwrap_or_default();
                match Psbt::from_str(&b64) {
                    Ok(proposal) => publish(&state, generation, &sign_proposal(proposal, &coins)),
                    Err(e) => eprintln!("pj-test-sender: unreadable proposal: {e}"),
                }
                return;
            }
            Ok(p) if p.outcome == "waiting" => {}
            Ok(p) if p.outcome == "transient" => std::thread::sleep(Duration::from_secs(1)),
            // The receiver refused the Original (an error reply): nothing more
            other => return eprintln!("pj-test-sender: poll ended: {other:?}"),
        }
    }
    publish(&state, generation, &original_tx);
}

/// The sender's signatures on the Payjoin proposal (the receiver's input is already final).
fn sign_proposal(mut proposal: Psbt, coins: &[(OutPoint, TxOut)]) -> Transaction {
    let prevouts: Vec<TxOut> = proposal
        .unsigned_tx
        .input
        .iter()
        .zip(&proposal.inputs)
        .map(|(txin, input)| {
            coins
                .iter()
                .find(|(op, _)| *op == txin.previous_output)
                .map(|(_, o)| o.clone())
                .or_else(|| input.witness_utxo.clone())
                .expect("prevout of every proposal input")
        })
        .collect();
    sign_own(&mut proposal, &prevouts);
    extract(&proposal)
}

/// BIP78 through the directory: the plain PSBT to the mailbox; the answer is the proposal, else the Original goes out.
fn pay_v1(
    state: &State,
    parsed: &Uri<payjoin::bitcoin::address::NetworkChecked>,
    psbt: &Psbt,
    original_tx: &Transaction,
    coins: &[(OutPoint, TxOut)],
    generation: u64,
) {
    let Ok(pj) = parsed.clone().check_pj_supported() else {
        return eprintln!("pj-test-sender: no pj endpoint");
    };
    let endpoint = pj.extras().endpoint();
    let endpoint = endpoint.split('#').next().unwrap_or_default();
    let url = format!("{endpoint}?v=1&minfeerate=1");
    let answer = ureq::post(&url)
        .set("Content-Type", "text/plain")
        .timeout(Duration::from_secs(120))
        .send_string(&psbt.to_string())
        .ok()
        .and_then(|r| r.into_string().ok());
    match answer.as_deref().map(Psbt::from_str) {
        Some(Ok(proposal)) => publish(state, generation, &sign_proposal(proposal, coins)),
        _ => publish(state, generation, original_tx),
    }
}

// --- control server ------------------------------------------------------

fn arg(args: &[String], name: &str) -> Option<String> {
    args.iter()
        .position(|a| a == name)
        .and_then(|i| args.get(i + 1))
        .cloned()
}

fn valid_mode(m: &str) -> bool {
    let secs = |p: &str| m.strip_prefix(p).is_some_and(|s| s.parse::<u64>().is_ok());
    matches!(
        m,
        "answer" | "never" | "reuse" | "own-input" | "high-minfee" | "v1"
    ) || secs("patient:")
        || secs("give-up:")
}

fn reply_http(stream: &mut std::net::TcpStream, code: u16, content_type: &str, body: &str) {
    let reason = if code == 200 { "OK" } else { "Error" };
    let _ = write!(
        stream,
        "HTTP/1.1 {code} {reason}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nAccess-Control-Allow-Origin: *\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let relay = arg(&args, "--ohttp-relay").expect("--ohttp-relay");
    let state: State = Arc::new(Mutex::new(Shared {
        mode: "answer".into(),
        ..Default::default()
    }));
    let listener = std::net::TcpListener::bind("127.0.0.1:3511").expect("bind 127.0.0.1:3511");
    eprintln!("pj-test-sender: control on 127.0.0.1:3511");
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
        let mut body = vec![0u8; length.min(4096)];
        let _ = reader.read_exact(&mut body);
        let body = String::from_utf8_lossy(&body).trim().to_string();
        let mut parts = line.split_whitespace();
        let (method, path) = (parts.next().unwrap_or(""), parts.next().unwrap_or(""));
        match (method, path) {
            ("POST", "/mode") if valid_mode(&body) => {
                state.lock().expect("lock").mode = body;
                reply_http(&mut stream, 200, "text/plain", "ok");
            }
            ("POST", "/mode") => reply_http(&mut stream, 400, "text/plain", "bad mode"),
            ("POST", "/pay") => {
                let (state, relay) = (state.clone(), relay.clone());
                std::thread::spawn(move || pay(state, relay, body));
                reply_http(&mut stream, 200, "text/plain", "ok");
            }
            ("GET", "/state") => {
                let s = state.lock().expect("lock");
                let json = serde_json::json!({ "published": s.published, "prevouts": s.prevouts })
                    .to_string();
                drop(s);
                reply_http(&mut stream, 200, "application/json", &json);
            }
            ("POST", "/reset") => {
                let mut s = state.lock().expect("lock");
                *s = Shared {
                    mode: "answer".into(),
                    next_coin: s.next_coin,
                    generation: s.generation + 1,
                    ..Shared::default()
                };
                drop(s);
                reply_http(&mut stream, 200, "text/plain", "ok");
            }
            ("GET", "/original") => match state.lock().expect("lock").original.clone() {
                Some(hex) => reply_http(&mut stream, 200, "text/plain", &hex),
                None => reply_http(&mut stream, 404, "text/plain", "no original yet"),
            },
            _ => reply_http(&mut stream, 404, "text/plain", "not found"),
        }
    }
}
