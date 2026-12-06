fn main() {
    // App commands need a capability entry (capabilities/default.json), like plugin commands
    tauri_build::try_build(
        tauri_build::Attributes::new()
            .app_manifest(tauri_build::AppManifest::new().commands(&["http_fetch", "http_cancel", "electrum_call"])),
    )
    .expect("failed to run tauri-build");
}
