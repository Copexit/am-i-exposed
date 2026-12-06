const COMMANDS: &[&str] = &["share", "secure", "tick", "installer", "download", "install"];

fn main() {
    tauri_plugin::Builder::new(COMMANDS).android_path("android").build();
}
