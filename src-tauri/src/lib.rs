#[cfg(desktop)]
use tauri::Manager;

mod boltzmann;
mod http;
mod store;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();

    // Desktop: a second launch focuses the running window instead of opening another app.
    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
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
            #[cfg(desktop)]
            if let Some(w) = app.get_webview_window("main") {
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_secs(3));
                    if !w.is_visible().unwrap_or(true) {
                        let _ = w.show();
                    }
                });
            }
            #[cfg(not(desktop))]
            let _ = app;
            Ok(())
        })
        // External requests (the user's backend, Observatory APIs) go through Rust:
        // no CORS or mixed-content limits, optional SOCKS5 proxy for Tor.
        .manage(http::Http::default())
        // Encrypted store (SQLCipher) for saved wallets, bookmarks, history, cache
        .manage(store::Store::default())
        // External links open in the system browser.
        .plugin(tauri_plugin_opener::init())
        // Native save dialogs and yes/no prompts; fs writes only to the path the user picked.
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        // Boltzmann LPM in Rust on all cores (the website runs it in WASM workers)
        .invoke_handler(tauri::generate_handler![
            http::http_fetch,
            http::http_cancel,
            boltzmann::boltzmann_compute,
            boltzmann::boltzmann_cancel,
            store::store_open,
            store::store_verify,
            store::store_set_passphrase,
            store::store_get,
            store::store_get_all,
            store::store_write,
            store::store_clear,
            store::store_count,
            store::store_evict,
            store::store_wipe
        ]);
    #[cfg(target_os = "android")]
    let builder = builder.plugin(tauri_plugin_android_extras::init());
    // Desktop: opt-in one-click update (signature-checked) and relaunch after it
    #[cfg(desktop)]
    let builder = builder
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init());
    builder
        .run(tauri::generate_context!())
        .expect("error while running am-i-exposed");
}
