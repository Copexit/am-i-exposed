//! JSON-string API shared by the wasm exports and the Tauri commands, so both
//! return byte-identical `{"ok": ...}` / `{"error": {"kind", "message"}}`.

use serde::de::DeserializeOwned;
use serde::Serialize;
use serde_json::json;

use crate::receive::{Candidate, CheckAnswers};
use crate::{Engine, EngineError, SendOptions, ENGINE_VERSION};

pub fn reply<T: Serialize>(result: Result<T, EngineError>) -> String {
    match result {
        Ok(v) => json!({ "ok": v }),
        Err(e) => json!({ "error": { "kind": e.kind(), "message": e.message() } }),
    }
    .to_string()
}

fn options(opts_json: &str) -> Result<SendOptions, EngineError> {
    serde_json::from_str(opts_json).map_err(|e| EngineError::InvalidOptions(e.to_string()))
}

pub fn parse_uri(e: &mut Engine, uri: &str) -> String {
    reply(e.parse_uri(uri))
}

pub fn check(e: &mut Engine, psbt: &str, uri: &str, opts_json: &str) -> String {
    reply(options(opts_json).and_then(|o| e.check(psbt, uri, &o)))
}

pub fn start(e: &mut Engine, id: &str, psbt: &str, uri: &str, opts_json: &str) -> String {
    reply(options(opts_json).and_then(|o| e.start(id, psbt, uri, &o)))
}

pub fn next_request(e: &mut Engine, id: &str, relay: &str) -> String {
    reply(e.next_request(id, relay))
}

pub fn process_response(e: &mut Engine, id: &str, req_id: &str, status: u16, body_b64: &str) -> String {
    reply(e.process_response(id, req_id, status, body_b64))
}

fn events(events_json: &str) -> Result<Vec<String>, EngineError> {
    serde_json::from_str(events_json).map_err(|e| EngineError::Replay(e.to_string()))
}

pub fn resume(e: &mut Engine, id: &str, events_json: &str) -> String {
    reply(events(events_json).and_then(|events| e.resume(id, &events)))
}

// --- receive -------------------------------------------------------------

fn arg<T: DeserializeOwned>(what: &str, json: &str) -> Result<T, EngineError> {
    serde_json::from_str(json).map_err(|e| EngineError::InvalidOptions(format!("{what}: {e}")))
}

pub fn recv_create(
    e: &mut Engine,
    id: &str,
    address: &str,
    directory: &str,
    ohttp_keys_b64: &str,
    expiry_secs: u64,
    amount_sat: Option<u64>,
) -> String {
    reply(e.recv_create(id, address, directory, ohttp_keys_b64, expiry_secs, amount_sat))
}

pub fn recv_next_request(e: &mut Engine, id: &str, relay: &str) -> String {
    reply(e.recv_next_request(id, relay))
}

pub fn recv_process_response(e: &mut Engine, id: &str, req_id: &str, status: u16, body_b64: &str) -> String {
    reply(e.recv_process_response(id, req_id, status, body_b64))
}

pub fn recv_original(e: &mut Engine, id: &str) -> String {
    reply(e.recv_original(id))
}

/// `answers_json`: `{ broadcast_ok, owned: bool[], seen: bool[], outputs: bool[] }`.
pub fn recv_check(e: &mut Engine, id: &str, answers_json: &str) -> String {
    reply(arg::<CheckAnswers>("answers", answers_json).and_then(|a| e.recv_check(id, &a)))
}

/// `candidates_json`: `[{ outpoint, value, script_hex, kind, redeem_script_hex? }]`.
pub fn recv_contribute(e: &mut Engine, id: &str, candidates_json: &str, max_fee_rate_sat_vb: f64) -> String {
    reply(
        arg::<Vec<Candidate>>("candidates", candidates_json)
            .and_then(|c| e.recv_contribute(id, &c, max_fee_rate_sat_vb)),
    )
}

pub fn recv_to_sign(e: &mut Engine, id: &str) -> String {
    reply(e.recv_to_sign(id))
}

pub fn recv_finalize(e: &mut Engine, id: &str, signed_psbt_b64: &str) -> String {
    reply(e.recv_finalize(id, signed_psbt_b64))
}

pub fn recv_cancel(e: &mut Engine, id: &str) -> String {
    reply(e.recv_cancel(id))
}

pub fn recv_classify(e: &mut Engine, id: &str, tx_hex: &str) -> String {
    reply(e.recv_classify(id, tx_hex))
}

pub fn recv_close(e: &mut Engine, id: &str, tx_hex: &str) -> String {
    reply(e.recv_close(id, tx_hex))
}

pub fn recv_resume(e: &mut Engine, id: &str, events_json: &str) -> String {
    reply(events(events_json).and_then(|events| e.recv_resume(id, &events)))
}

pub fn version() -> String {
    reply::<&str>(Ok(ENGINE_VERSION))
}
