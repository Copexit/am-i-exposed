//! Android-only extras: system share sheet, privacy screen (FLAG_SECURE),
//! haptic tick. The commands live in Kotlin (android/); the webview invokes
//! them directly as `plugin:android-extras|<command>`. Desktop: not registered.

use tauri::{
    plugin::{Builder, TauriPlugin},
    Runtime,
};

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("android-extras")
        .setup(|_app, _api| {
            #[cfg(target_os = "android")]
            _api.register_android_plugin("exposed.ami.extras", "ExtrasPlugin")?;
            Ok(())
        })
        .build()
}
