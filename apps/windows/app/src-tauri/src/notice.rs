use crate::commands::Core;
use tauri::{AppHandle, Emitter, Manager};

pub fn show(app: &AppHandle, text: &str) {
    eprintln!("{text}");
    if let Some(handle) = app.try_state::<Core>().and_then(|core| core.0.clone()) {
        handle.notice(text);
        let _ = app.emit("changed", serde_json::json!({"scope":"status"}));
    }
}
