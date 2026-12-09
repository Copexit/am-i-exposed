//! JSON-string API shared by the wasm exports and the Tauri commands, so both
//! return byte-identical `{"ok": ...}` / `{"error": {"kind", "message"}}`.

use serde::Serialize;
use serde_json::json;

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

pub fn resume(e: &mut Engine, id: &str, events_json: &str) -> String {
    reply(
        serde_json::from_str::<Vec<String>>(events_json)
            .map_err(|e| EngineError::Replay(e.to_string()))
            .and_then(|events| e.resume(id, &events)),
    )
}

pub fn version() -> String {
    reply::<&str>(Ok(ENGINE_VERSION))
}
