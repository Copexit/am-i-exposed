#[cfg(desktop)]
use tauri::Manager;

mod boltzmann;
mod electrum;
mod entity;
mod http;
mod hw;
mod integrations;
mod payjoin;
mod store;
mod tor;
mod watch;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();

    // Desktop: a second launch focuses the running window instead of opening another app.
    // With its deep-link feature, am-i-exposed:// links of the second launch reach the
    // running app; an opted-in bitcoin: link is forwarded here on the same event.
    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
        use tauri::Emitter;
        if let [_, link] = args.as_slice() {
            if integrations::is_bitcoin_uri(link) {
                let _ = app.emit("deep-link://new-url", vec![link.clone()]);
            }
        }
        if let Some(w) = app.get_webview_window("main") {
            let _ = w.unminimize();
            let _ = w.show();
            let _ = w.set_focus();
        }
    }));

    // Desktop: window size and position survive restarts. The window starts hidden
    // (no white flash) and the frontend shows it after the first paint, so the
    // plugin must not show it on restore.
    #[cfg(desktop)]
    let builder = builder.plugin(
        tauri_plugin_window_state::Builder::new()
            .with_state_flags(
                tauri_plugin_window_state::StateFlags::all() - tauri_plugin_window_state::StateFlags::VISIBLE,
            )
            .build(),
    );

    let builder = builder
        .setup(|app| {
            // The frontend shows the window once rendered; if it never does (a script
            // error), show it anyway so the app cannot stay invisible.
            // A login start with the tray watch on (--hidden) stays in the tray.
            #[cfg(desktop)]
            if let (false, Some(w)) = (watch::hidden_start(), app.get_webview_window("main")) {
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_secs(3));
                    if !w.is_visible().unwrap_or(true) {
                        let _ = w.show();
                    }
                });
            }
            // AppImage: no installer wrote the am-i-exposed:// handler (deb, rpm, msi, nsis
            // and the macOS bundle do), so register it, off the startup path.
            #[cfg(target_os = "linux")]
            if app.env().appimage.is_some() {
                use tauri_plugin_deep_link::DeepLinkExt;
                let handle = app.handle().clone();
                std::thread::spawn(move || {
                    let _ = handle.deep_link().register_all();
                });
            }
            // Linux: getUserMedia needs MediaStream on in WebKitGTK (off by default in some
            // releases); the camera grant itself is on_permission_request below.
            #[cfg(target_os = "linux")]
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.with_webview(|wv| {
                    use webkit2gtk::{SettingsExt, WebViewExt};
                    if let Some(settings) = WebViewExt::settings(&wv.inner()) {
                        settings.set_enable_media_stream(true);
                    }
                });
            }
            // BitBox02 pairing codes reach the webview as an event
            #[cfg(desktop)]
            hw::set_pairing_prompt(app.handle().clone());
            #[cfg(not(desktop))]
            let _ = app;
            Ok(())
        })
        // External requests (the user's backend, Observatory APIs) go through Rust:
        // no CORS or mixed-content limits, optional SOCKS5 proxy for Tor.
        .manage(http::Http::default())
        // Electrum servers (roadmap 6.8): pooled TCP/TLS connections, same proxy rule
        .manage(electrum::Electrum::default())
        // Encrypted store (SQLCipher) for saved wallets, bookmarks, history, cache
        .manage(store::Store::default())
        // Entity data memory-mapped in Rust; the matching logic stays in TypeScript
        .manage(entity::Entity::default())
        // Payjoin engine (BIP77 v2, sender and receiver), same crate as the website's WASM
        .manage(payjoin::Payjoin::default())
        // USB hardware wallets (desktop; the commands answer "unsupported" on Android)
        .manage(hw::Hw::default())
        // External links open in the system browser.
        .plugin(tauri_plugin_opener::init())
        // Native save dialogs and yes/no prompts; fs writes only to the path the user picked.
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        // am-i-exposed://tx/<txid> and ://address/<addr> open a scan
        .plugin(tauri_plugin_deep_link::init())
        // Wallet watch alerts (generic text only)
        .plugin(tauri_plugin_notification::init())
        // Boltzmann LPM in Rust on all cores (the website runs it in WASM workers)
        .invoke_handler(tauri::generate_handler![
            http::http_fetch,
            http::http_cancel,
            electrum::electrum_call,
            boltzmann::boltzmann_compute,
            boltzmann::boltzmann_cancel,
            integrations::startup_link,
            integrations::set_bitcoin_handler,
            integrations::clipboard_clear_if,
            store::store_open,
            store::store_verify,
            store::store_set_passphrase,
            store::store_get,
            store::store_get_all,
            store::store_write,
            store::store_clear,
            store::store_count,
            store::store_evict,
            store::store_wipe,
            entity::entity_core,
            entity::entity_lookup,
            entity::entity_full_open,
            entity::entity_full_check,
            entity::entity_full_download,
            tor::tor_start,
            tor::tor_stop,
            tor::tor_status,
            tor::tor_proxy,
            tor::tor_wipe,
            payjoin::payjoin_parse_uri,
            payjoin::payjoin_check,
            payjoin::payjoin_start,
            payjoin::payjoin_next_request,
            payjoin::payjoin_process_response,
            payjoin::payjoin_resume,
            payjoin::payjoin_version,
            payjoin::payjoin_recv_create,
            payjoin::payjoin_recv_next_request,
            payjoin::payjoin_recv_process_response,
            payjoin::payjoin_recv_original,
            payjoin::payjoin_recv_check,
            payjoin::payjoin_recv_contribute,
            payjoin::payjoin_recv_to_sign,
            payjoin::payjoin_recv_finalize,
            payjoin::payjoin_recv_cancel,
            payjoin::payjoin_recv_classify,
            payjoin::payjoin_recv_close,
            payjoin::payjoin_recv_resume,
            payjoin::payjoin_ohttp_keys,
            hw::hw_list,
            hw::hw_fingerprint,
            hw::hw_xpub,
            hw::hw_sign_psbt,
            hw::hw_display_address,
            watch::launched_hidden
        ]);
    // Linux: WebKitGTK has no camera prompt of its own, so without an answer the QR scanner's
    // getUserMedia() was denied or never settled. The camera is only opened by the QR scanner, on
    // a user click; every other permission keeps the webview default. Other platforms already
    // prompt (macOS, Windows) or are handled natively (Android), so no handler is registered there.
    #[cfg(target_os = "linux")]
    // The microphone is denied, not left to the default: wry grants a combined audio+video
    // request whole when the camera is allowed and the microphone answers Default.
    let builder = builder.on_permission_request(|_, kind| match kind {
        tauri::webview::PermissionKind::Camera => tauri::webview::PermissionResponse::Allow,
        tauri::webview::PermissionKind::Microphone => tauri::webview::PermissionResponse::Deny,
        _ => tauri::webview::PermissionResponse::Default,
    });
    #[cfg(target_os = "android")]
    let builder = builder
        .plugin(tauri_plugin_android_extras::init())
        .plugin(tauri_plugin_barcode_scanner::init());
    // Desktop: opt-in one-click update (signature-checked) and relaunch after it
    #[cfg(desktop)]
    let builder = builder
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        // Opt-in start at login, hidden in the tray (only offered with the tray watch)
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec![watch::HIDDEN_ARG]),
        ));
    builder
        .run(tauri::generate_context!())
        .expect("error while running am-i-exposed");
}
