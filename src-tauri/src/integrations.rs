//! OS integrations: the bitcoin: link the app was started with, the opt-in
//! bitcoin: handler (desktop), and clearing the clipboard after a copy
//! (desktop, opt-in). am-i-exposed:// links come from the deep-link plugin.

use tauri::{AppHandle, Runtime};

pub fn is_bitcoin_uri(s: &str) -> bool {
    s.get(..8).is_some_and(|p| p.eq_ignore_ascii_case("bitcoin:"))
}

/// Desktop: a bitcoin: link the OS started the app with (passed as the only
/// argument). The deep-link plugin only knows the schemes in tauri.conf.json,
/// and bitcoin: is deliberately not there (it would be registered at install).
#[tauri::command]
pub fn startup_link() -> Option<String> {
    let mut args = std::env::args().skip(1);
    let first = args.next()?;
    (args.next().is_none() && is_bitcoin_uri(&first)).then_some(first)
}

/// Desktop: make the app the bitcoin: handler, or stop being it. Called only
/// from the Settings switch (off by default). Linux and Windows only: macOS
/// reads URL schemes from Info.plist at install time, so it is unsupported there.
#[tauri::command]
pub fn set_bitcoin_handler<R: Runtime>(app: AppHandle<R>, on: bool) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    {
        use tauri_plugin_deep_link::DeepLinkExt;
        let dl = app.deep_link();
        let r = if on { dl.register("bitcoin") } else { dl.unregister("bitcoin") };
        r.map_err(|e| e.to_string())
    }
    #[cfg(windows)]
    {
        use tauri_plugin_deep_link::DeepLinkExt;
        if on {
            return app.deep_link().register("bitcoin").map_err(|e| e.to_string());
        }
        // Only the per-user key the switch wrote, and only while it still points at
        // this app: the plugin's unregister also deletes the machine-wide key, which
        // belongs to another wallet (and fails without admin rights).
        if app.deep_link().is_registered("bitcoin").unwrap_or(false) {
            windows_registry::CURRENT_USER
                .remove_tree("Software\\Classes\\bitcoin")
                .map_err(|e| e.to_string())?;
        }
        Ok(())
    }
    #[cfg(not(any(target_os = "linux", windows)))]
    {
        let _ = (app, on);
        Err("unsupported".into())
    }
}

/// Desktop: clears the clipboard if it still holds `expected` (what the app
/// copied). The current text is compared here and never returned to the page.
#[tauri::command]
pub fn clipboard_clear_if(expected: String) -> bool {
    #[cfg(desktop)]
    {
        let Ok(mut cb) = arboard::Clipboard::new() else { return false };
        if cb.get_text().ok().as_deref() != Some(expected.as_str()) {
            return false;
        }
        cb.clear().is_ok()
    }
    #[cfg(not(desktop))]
    {
        let _ = expected;
        false
    }
}

#[cfg(test)]
mod tests {
    use super::is_bitcoin_uri;

    #[test]
    fn bitcoin_uri() {
        assert!(is_bitcoin_uri("bitcoin:bc1qxyz?amount=1"));
        assert!(is_bitcoin_uri("BITCOIN:BC1QXYZ"));
        assert!(!is_bitcoin_uri("am-i-exposed://tx/abc"));
        assert!(!is_bitcoin_uri("bitcoi"));
        assert!(!is_bitcoin_uri("bitcoín:x"));
    }
}
