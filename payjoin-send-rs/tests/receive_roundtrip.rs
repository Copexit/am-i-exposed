//! Receiver round trip through the JSON API (`json_api::recv_*`, the same
//! strings the Tauri commands return) against a real local
//! stack (see `tests/common`), with this crate's rust-payjoin sender paying.
//!
//!   PAYJOIN_MAILROOM_BIN=/path/to/payjoin-mailroom cargo test --locked --test receive_roundtrip
//!
//! Without `PAYJOIN_MAILROOM_BIN` the tests are skipped with a message, or
//! fail when `CI` is set.

mod common;

use std::str::FromStr;

use payjoin::bitcoin::base64::engine::general_purpose::STANDARD as B64;
use payjoin::bitcoin::base64::Engine as _;
use payjoin::bitcoin::psbt::Psbt;
use payjoin::bitcoin::{Address, Network, ScriptBuf};
use payjoin_send_rs::{json_api as api, Engine, HttpReq, SendOptions};
use serde_json::{json, Value};

use common::{receiver, send, stack, Stack};

// BIP78 test vector (as in tests/roundtrip.rs): one P2SH-P2WPKH input,
// output 0 the sender's change, output 1 pays the receiver.
const ORIGINAL_PSBT: &str = "cHNidP8BAHMCAAAAAY8nutGgJdyYGXWiBEb45Hoe9lWGbkxh/6bNiOJdCDuDAAAAAAD+////AtyVuAUAAAAAF6kUHehJ8GnSdBUOOv6ujXLrWmsJRDCHgIQeAAAAAAAXqRR3QJbbz0hnQ8IvQ0fptGn+votneofTAAAAAAEBIKgb1wUAAAAAF6kU3k4ekGHKWRNbA1rV5tR5kEVDVNCHAQcXFgAUx4pFclNVgo1WWAdN1SYNX8tphTABCGsCRzBEAiB8Q+A6dep+Rz92vhy26lT0AjZn4PRLi8Bf9qoB/CMk0wIgP/Rj2PWZ3gEjUkTlhDRNAQ0gXwTO7t9n+V14pZ6oljUBIQMVmsAaoNWHVMS02LfTSe0e388LNitPa1UQZyOihY+FFgABABYAFEb2Giu6c4KO5YW0pfw3lGp9jMUUAAA=";
const ID: &str = "r1";
const POLLS: usize = 20;

fn payee_script() -> ScriptBuf {
    Psbt::from_str(ORIGINAL_PSBT)
        .expect("vector")
        .unsigned_tx
        .output[1]
        .script_pubkey
        .clone()
}

fn payee_address() -> Address {
    Address::from_script(&payee_script(), Network::Bitcoin).expect("address")
}

/// The `ok` value of a JSON reply, or a panic with the whole reply.
fn ok(reply: String) -> Value {
    let v: Value = serde_json::from_str(&reply).expect("reply json");
    v.get("ok").cloned().unwrap_or_else(|| panic!("{reply}"))
}

fn keys_b64(keys: &payjoin::OhttpKeys) -> String {
    B64.encode(keys.encode().expect("encode keys"))
}

fn create(e: &mut Engine, st: &Stack, keys_b64: &str) -> Value {
    ok(api::recv_create(
        e,
        ID,
        &payee_address().to_string(),
        &st.directory,
        keys_b64,
        3600,
        None,
    ))
}

/// One receiver request through the relay; the outcome object.
fn recv_exchange(e: &mut Engine, relay: &str) -> Value {
    let req: HttpReq =
        serde_json::from_value(ok(api::recv_next_request(e, ID, relay))).expect("request");
    let (status, body) = send(&req);
    ok(api::recv_process_response(
        e,
        ID,
        &req.req_id,
        status,
        &body,
    ))
}

fn outcome(v: &Value) -> &str {
    v["outcome"].as_str().expect("outcome")
}

fn send_opts() -> SendOptions {
    SendOptions {
        fee_contribution_sat: 0,
        change_index: None,
        min_fee_rate_sat_vb: 1.0,
        lock_output: false,
    }
}

#[test]
fn receive_round_trip_against_a_rust_sender() {
    let Some(st) = stack() else { return };
    let mut rx = Engine::new();
    let created = create(&mut rx, &st, &keys_b64(&st.keys));
    let uri = created["uri"].as_str().expect("uri").to_string();

    // The session counts as open once the gateway answers the first poll.
    let first = recv_exchange(&mut rx, &st.relay);
    assert_eq!(outcome(&first), "waiting", "{first}");

    // The sender (rust-payjoin v2 through the same engine) posts the Original.
    let mut tx = Engine::new();
    tx.start("s1", ORIGINAL_PSBT, &uri, &send_opts())
        .expect("sender start");
    let req = tx.next_request("s1", &st.relay).expect("sender request");
    let (status, body) = send(&req);
    let posted = tx
        .process_response("s1", &req.req_id, status, &body)
        .expect("sender post");
    assert_eq!(posted.outcome, "posted", "{posted:?}");

    let got = (0..POLLS)
        .map(|_| recv_exchange(&mut rx, &st.relay))
        .find(|p| outcome(p) != "waiting")
        .expect("the Original within the polls");
    assert_eq!(outcome(&got), "original", "{got}");

    // recv_original on a library-produced session: the serde mirror of
    // RetrievedOriginalPayload reads the real event.
    let orig = ok(api::recv_original(&mut rx, ID));
    let inputs = orig["inputs"].as_array().expect("inputs");
    let outputs = orig["outputs"].as_array().expect("outputs");
    assert_eq!(inputs.len(), 1);
    assert_eq!(inputs[0]["script_type"], "p2sh-p2wpkh");
    assert_eq!(orig["version"], 2);
    assert_eq!(orig["params"]["output_substitution"], false);
    assert!(orig["fallback_tx_hex"]
        .as_str()
        .is_some_and(|h| !h.is_empty()));

    let payee = payee_script().to_hex_string();
    let mine: Vec<bool> = outputs
        .iter()
        .map(|o| o["script_hex"] == payee.as_str())
        .collect();
    assert_eq!(mine, [false, true]);
    let answers =
        json!({ "broadcast_ok": true, "owned": [false], "seen": [false], "outputs": mine });
    let checked = ok(api::recv_check(&mut rx, ID, &answers.to_string()));
    assert_eq!(checked["state"], "wants-outputs", "{checked}");

    let (outpoint, txout) = receiver::utxo();
    let candidates = json!([{
        "outpoint": outpoint.to_string(),
        "value": txout.value.to_sat(),
        "script_hex": txout.script_pubkey.to_hex_string(),
        "kind": "p2wpkh",
    }]);
    let contributed = ok(api::recv_contribute(
        &mut rx,
        ID,
        &candidates.to_string(),
        50.0,
    ));
    assert_eq!(contributed["chosen"], outpoint.to_string());
    // The sender contributes nothing: the receiver pays its input at 1 sat/vB.
    assert_eq!(contributed["sender_fee_sat"], 0, "{contributed}");
    assert!(
        contributed["receiver_fee_sat"]
            .as_u64()
            .is_some_and(|f| f > 0),
        "{contributed}"
    );

    let to_sign =
        Psbt::from_str(contributed["to_sign_b64"].as_str().expect("to_sign")).expect("psbt");
    let signed = receiver::sign_own_input(&to_sign);
    ok(api::recv_finalize(&mut rx, ID, &signed.to_string()));

    let post = recv_exchange(&mut rx, &st.relay);
    assert_eq!(outcome(&post), "posted", "{post}");

    let proposal = (0..POLLS)
        .find_map(|_| {
            let req = tx.next_request("s1", &st.relay).expect("sender poll");
            let (status, body) = send(&req);
            let p = tx
                .process_response("s1", &req.req_id, status, &body)
                .expect("sender response");
            match p.outcome.as_str() {
                "waiting" => None,
                "proposal" => p.proposal_psbt_b64,
                other => panic!("sender outcome {other}: {p:?}"),
            }
        })
        .expect("a proposal within the polls");
    let proposal = Psbt::from_str(&proposal).expect("proposal psbt");
    assert!(
        proposal
            .unsigned_tx
            .input
            .iter()
            .any(|t| t.previous_output == outpoint),
        "the proposal spends the receiver's coin"
    );
    eprintln!(
        "spike: unsigned proposal {} bytes, signed proposal {} bytes",
        to_sign.serialize().len(),
        signed.serialize().len()
    );
}

#[test]
fn wrong_keys_get_key_rejected_from_the_directory() {
    let Some(st) = stack() else { return };
    // The relay mailroom's key config: same key id, another key.
    let other = receiver::fetch_ohttp_keys(&st.relay);
    let mut rx = Engine::new();
    create(&mut rx, &st, &keys_b64(&other));
    let first = recv_exchange(&mut rx, &st.relay);
    assert_eq!(outcome(&first), "key-rejected", "{first}");
}
