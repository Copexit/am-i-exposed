//! Wallet watch (roadmap 6.7). The checks and the analysis run in TypeScript
//! while the app is open (or hidden in the tray); Rust only says whether this
//! launch came from the login autostart entry (4.19), which passes `--hidden`.

pub const HIDDEN_ARG: &str = "--hidden";

pub fn hidden_start() -> bool {
    std::env::args().skip(1).any(|a| a == HIDDEN_ARG)
}

/// Started at login: the window stays in the tray until the user opens it.
#[tauri::command]
pub fn launched_hidden() -> bool {
    hidden_start()
}
