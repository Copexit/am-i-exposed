//! wasm-bindgen wrappers: JSON strings in and out (see `json_api`).

use std::cell::RefCell;

use wasm_bindgen::prelude::*;

use crate::{json_api as api, Engine};

thread_local! {
    static ENGINE: RefCell<Engine> = RefCell::new(Engine::new());
}

fn with(f: impl FnOnce(&mut Engine) -> String) -> String {
    ENGINE.with(|e| f(&mut e.borrow_mut()))
}

#[wasm_bindgen]
pub fn pj_parse_uri(uri: &str) -> String {
    with(|e| api::parse_uri(e, uri))
}

#[wasm_bindgen]
pub fn pj_check(psbt: &str, uri: &str, opts_json: &str) -> String {
    with(|e| api::check(e, psbt, uri, opts_json))
}

#[wasm_bindgen]
pub fn pj_start(id: &str, psbt: &str, uri: &str, opts_json: &str) -> String {
    with(|e| api::start(e, id, psbt, uri, opts_json))
}

#[wasm_bindgen]
pub fn pj_next_request(id: &str, relay: &str) -> String {
    with(|e| api::next_request(e, id, relay))
}

#[wasm_bindgen]
pub fn pj_process_response(id: &str, req_id: &str, status: u16, body_b64: &str) -> String {
    with(|e| api::process_response(e, id, req_id, status, body_b64))
}

#[wasm_bindgen]
pub fn pj_resume(id: &str, events_json: &str) -> String {
    with(|e| api::resume(e, id, events_json))
}

#[wasm_bindgen]
pub fn pj_version() -> String {
    api::version()
}

// --- receive: same JSON API as the Tauri commands (src-tauri/src/payjoin.rs) ---
// JS numbers, not BigInt: u64 would cross wasm-bindgen as BigInt, so seconds and sats come in as f64
// (whole numbers far below 2^53) and are cast here.

#[wasm_bindgen]
pub fn pj_recv_create(
    id: &str,
    address: &str,
    directory: &str,
    ohttp_keys_b64: &str,
    expiry_secs: f64,
    amount_sat: Option<f64>,
) -> String {
    with(|e| {
        api::recv_create(
            e,
            id,
            address,
            directory,
            ohttp_keys_b64,
            expiry_secs as u64,
            amount_sat.map(|a| a as u64),
        )
    })
}

#[wasm_bindgen]
pub fn pj_recv_next_request(id: &str, relay: &str) -> String {
    with(|e| api::recv_next_request(e, id, relay))
}

#[wasm_bindgen]
pub fn pj_recv_process_response(id: &str, req_id: &str, status: u16, body_b64: &str) -> String {
    with(|e| api::recv_process_response(e, id, req_id, status, body_b64))
}

#[wasm_bindgen]
pub fn pj_recv_original(id: &str) -> String {
    with(|e| api::recv_original(e, id))
}

#[wasm_bindgen]
pub fn pj_recv_check(id: &str, answers_json: &str) -> String {
    with(|e| api::recv_check(e, id, answers_json))
}

#[wasm_bindgen]
pub fn pj_recv_contribute(id: &str, candidates_json: &str, max_fee_rate_sat_vb: f64) -> String {
    with(|e| api::recv_contribute(e, id, candidates_json, max_fee_rate_sat_vb))
}

#[wasm_bindgen]
pub fn pj_recv_to_sign(id: &str) -> String {
    with(|e| api::recv_to_sign(e, id))
}

#[wasm_bindgen]
pub fn pj_recv_finalize(id: &str, signed_psbt_b64: &str) -> String {
    with(|e| api::recv_finalize(e, id, signed_psbt_b64))
}

#[wasm_bindgen]
pub fn pj_recv_cancel(id: &str) -> String {
    with(|e| api::recv_cancel(e, id))
}

#[wasm_bindgen]
pub fn pj_recv_classify(id: &str, tx_hex: &str) -> String {
    with(|e| api::recv_classify(e, id, tx_hex))
}

#[wasm_bindgen]
pub fn pj_recv_close(id: &str, tx_hex: &str) -> String {
    with(|e| api::recv_close(e, id, tx_hex))
}

#[wasm_bindgen]
pub fn pj_recv_resume(id: &str, events_json: &str) -> String {
    with(|e| api::recv_resume(e, id, events_json))
}
