use payjoin::{PjParam, Uri};
use serde_json::json;
use wasm_bindgen::prelude::*;

/// Parse a BIP21 URI and report its Payjoin support as JSON.
#[wasm_bindgen]
pub fn parse_uri(uri: &str) -> String {
    let parsed = match Uri::try_from(uri) {
        Ok(u) => u.assume_checked(),
        Err(e) => return json!({ "ok": false, "error": e.to_string() }).to_string(),
    };
    let address = parsed.address().to_string();
    let amount_sat = parsed.amount().map(|a| a.to_sat());
    let pj = match parsed.check_pj_supported() {
        Ok(pj) => match pj.extras().pj_param() {
            PjParam::V2(_) => Some("v2"),
            _ => Some("other"),
        },
        Err(_) => None,
    };
    json!({ "ok": true, "address": address, "amountSat": amount_sat, "pj": pj }).to_string()
}
