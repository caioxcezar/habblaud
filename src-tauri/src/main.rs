#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    habblaud_desktop_lib::apply_linux_env_workarounds();
    habblaud_desktop_lib::run()
}
