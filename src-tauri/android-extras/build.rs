const COMMANDS: &[&str] = &[
    "share", "secure", "tick", "installer", "download", "install", "link", "linkhandler", "clipmark", "clipclear",
    "unwrap", "authenticate", "protect", "wipe",
];

fn main() {
    tauri_plugin::Builder::new(COMMANDS).android_path("android").build();
}
