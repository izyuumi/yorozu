use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};

pub const LABEL: &str = "settings";

pub fn open(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(LABEL) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let built = WebviewWindowBuilder::new(&app, LABEL, WebviewUrl::App("settings.html".into()))
            .title("Settings")
            .inner_size(520.0, 440.0)
            .min_inner_size(420.0, 320.0)
            .minimizable(false)
            .maximizable(false)
            .build();
        if let Ok(window) = built {
            #[cfg(windows)]
            let _ = window.remove_menu();
            crate::zoom::apply(&window);
        }
    });
}
