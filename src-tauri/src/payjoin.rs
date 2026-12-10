//! Payjoin sender commands (BIP77 v2): payjoin-send-rs behind Tauri. Every
//! command returns the same JSON string as the WASM export of that name.

use std::sync::{Mutex, MutexGuard};

use payjoin_send_rs::{json_api as api, Engine};
use tauri::State;

#[derive(Default)]
pub struct Payjoin(Mutex<Engine>);

impl Payjoin {
    fn engine(&self) -> MutexGuard<'_, Engine> {
        // A panic in one call must not brick later ones: the engine is rebuilt per session from events
        self.0.lock().unwrap_or_else(|p| p.into_inner())
    }
}

#[tauri::command]
pub fn payjoin_parse_uri(state: State<'_, Payjoin>, uri: String) -> String {
    api::parse_uri(&mut state.engine(), &uri)
}

#[tauri::command]
pub fn payjoin_check(state: State<'_, Payjoin>, psbt: String, uri: String, opts: String) -> String {
    api::check(&mut state.engine(), &psbt, &uri, &opts)
}

#[tauri::command]
pub fn payjoin_start(state: State<'_, Payjoin>, id: String, psbt: String, uri: String, opts: String) -> String {
    api::start(&mut state.engine(), &id, &psbt, &uri, &opts)
}

#[tauri::command]
pub fn payjoin_next_request(state: State<'_, Payjoin>, id: String, relay: String) -> String {
    api::next_request(&mut state.engine(), &id, &relay)
}

#[tauri::command]
pub fn payjoin_process_response(
    state: State<'_, Payjoin>,
    id: String,
    req_id: String,
    status: u16,
    body_b64: String,
) -> String {
    api::process_response(&mut state.engine(), &id, &req_id, status, &body_b64)
}

#[tauri::command]
pub fn payjoin_resume(state: State<'_, Payjoin>, id: String, events: String) -> String {
    api::resume(&mut state.engine(), &id, &events)
}

#[tauri::command]
pub fn payjoin_version() -> String {
    api::version()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn payjoin_commands_roundtrip_parse_uri() {
        let state = Payjoin::default();
        // Same helper the wasm export uses, through the managed engine
        let out = api::parse_uri(&mut state.engine(), "bitcoin:not-an-address");
        let v: serde_json::Value = serde_json::from_str(&out).unwrap();
        assert!(v.get("error").is_some() || v.get("ok").is_some(), "{out}");
        let ver: serde_json::Value = serde_json::from_str(&payjoin_version()).unwrap();
        assert_eq!(ver["ok"], payjoin_send_rs::ENGINE_VERSION);
        let bad: serde_json::Value = serde_json::from_str(&api::check(&mut state.engine(), "", "", "{")).unwrap();
        assert_eq!(bad["error"]["kind"], "invalid-options");
    }
}
