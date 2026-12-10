// Every command of generate_handler! in src/lib.rs. With an app manifest, Tauri checks
// every app command against the capabilities (capabilities/*.json): a command missing
// here or there is rejected at runtime ("not allowed by ACL").
// src/lib/__tests__/tauri-acl.test.ts keeps the three lists in step.
const COMMANDS: &[&str] = &[
    "http_fetch",
    "http_cancel",
    "electrum_call",
    "tor_start",
    "tor_stop",
    "tor_status",
    "tor_proxy",
    "tor_wipe",
    "launched_hidden",
    "boltzmann_compute",
    "boltzmann_cancel",
    "payjoin_parse_uri",
    "payjoin_check",
    "payjoin_start",
    "payjoin_next_request",
    "payjoin_process_response",
    "payjoin_resume",
    "payjoin_version",
    "hw_list",
    "hw_fingerprint",
    "hw_xpub",
    "hw_sign_psbt",
    "hw_display_address",
    "startup_link",
    "set_bitcoin_handler",
    "clipboard_clear_if",
    "store_open",
    "store_verify",
    "store_set_passphrase",
    "store_get",
    "store_get_all",
    "store_write",
    "store_clear",
    "store_count",
    "store_evict",
    "store_wipe",
    "entity_core",
    "entity_lookup",
    "entity_full_open",
    "entity_full_check",
    "entity_full_download",
];

fn main() {
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(COMMANDS)))
        .expect("failed to run tauri-build");
}
