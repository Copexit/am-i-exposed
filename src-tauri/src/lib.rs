#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        // External requests (the user's backend, Observatory APIs) go through Rust:
        // no CORS or mixed-content limits, optional SOCKS5 proxy for Tor.
        .plugin(tauri_plugin_http::init())
        .run(tauri::generate_context!())
        .expect("error while running am-i-exposed");
}
