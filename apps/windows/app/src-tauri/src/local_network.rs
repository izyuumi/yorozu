use crate::commands::Core;
use tauri::State;
use yorozu_core::{driver::Command, i18n};

pub const PRIVACY_PANE: &str =
    "x-apple.systempreferences:com.apple.preference.security?Privacy_LocalNetwork";
pub const OPEN_FAILED: &str = "Couldn’t open Privacy › Local Network. Open System Settings › Privacy & Security › Local Network.";

fn send(core: State<'_, Core>, cmd: Command) -> Result<(), String> {
    core.0
        .as_ref()
        .ok_or("connection driver unavailable")?
        .command(cmd)
}
#[tauri::command]
pub fn set_local_network(core: State<'_, Core>, allowed: bool) -> Result<(), String> {
    send(core, Command::SetLocalNetwork(allowed))
}
#[tauri::command]
pub fn explain_local_network(core: State<'_, Core>) -> Result<(), String> {
    send(core, Command::ExplainLocalNetwork)
}
#[tauri::command]
pub fn open_local_network_settings() -> Result<(), String> {
    if !cfg!(target_os = "macos") {
        return Ok(());
    }
    std::process::Command::new("/usr/bin/open")
        .arg(PRIVACY_PANE)
        .status()
        .map_err(|error| error.to_string())
        .and_then(|status| {
            if status.success() {
                Ok(())
            } else {
                Err(i18n::t(OPEN_FAILED).to_owned())
            }
        })
}
