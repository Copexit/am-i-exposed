const COMMANDS: &[&str] = &["share", "secure", "tick"];

fn main() {
    tauri_plugin::Builder::new(COMMANDS).android_path("android").build();
}
