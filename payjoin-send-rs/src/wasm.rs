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
