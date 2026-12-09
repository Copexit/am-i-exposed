//! wasm-bindgen wrappers: JSON strings in and out. Each returns
//! `{"ok": ...}` or `{"error": {"kind", "message"}}` and never throws.

use std::cell::RefCell;

use serde::Serialize;
use serde_json::json;
use wasm_bindgen::prelude::*;

use crate::{Engine, EngineError, SendOptions, ENGINE_VERSION};

thread_local! {
    static ENGINE: RefCell<Engine> = RefCell::new(Engine::new());
}

fn reply<T: Serialize>(result: Result<T, EngineError>) -> String {
    match result {
        Ok(v) => json!({ "ok": v }),
        Err(e) => json!({ "error": { "kind": e.kind(), "message": e.message() } }),
    }
    .to_string()
}

fn with<T: Serialize>(f: impl FnOnce(&mut Engine) -> Result<T, EngineError>) -> String {
    ENGINE.with(|e| reply(f(&mut e.borrow_mut())))
}

fn options(opts_json: &str) -> Result<SendOptions, EngineError> {
    serde_json::from_str(opts_json).map_err(|e| EngineError::InvalidOptions(e.to_string()))
}

#[wasm_bindgen]
pub fn pj_parse_uri(uri: &str) -> String {
    with(|e| e.parse_uri(uri))
}

#[wasm_bindgen]
pub fn pj_check(psbt: &str, uri: &str, opts_json: &str) -> String {
    with(|e| e.check(psbt, uri, &options(opts_json)?))
}

#[wasm_bindgen]
pub fn pj_start(id: &str, psbt: &str, uri: &str, opts_json: &str) -> String {
    with(|e| e.start(id, psbt, uri, &options(opts_json)?))
}

#[wasm_bindgen]
pub fn pj_next_request(id: &str, relay: &str) -> String {
    with(|e| e.next_request(id, relay))
}

#[wasm_bindgen]
pub fn pj_process_response(id: &str, req_id: &str, status: u16, body_b64: &str) -> String {
    with(|e| e.process_response(id, req_id, status, body_b64))
}

#[wasm_bindgen]
pub fn pj_resume(id: &str, events_json: &str) -> String {
    with(|e| {
        let events: Vec<String> =
            serde_json::from_str(events_json).map_err(|e| EngineError::Replay(e.to_string()))?;
        e.resume(id, &events)
    })
}

#[wasm_bindgen]
pub fn pj_version() -> String {
    reply::<&str>(Ok(ENGINE_VERSION))
}
