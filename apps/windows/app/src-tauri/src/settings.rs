use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use yorozu_core::i18n::{self, Arg};

pub const LABEL: &str = "settings";

#[derive(Default)]
pub struct Opening(AtomicBool);

impl Opening {
    pub const fn new() -> Self {
        Self(AtomicBool::new(false))
    }
    pub fn begin(&self) -> bool {
        !self.0.swap(true, Ordering::SeqCst)
    }
    pub fn finish(&self, main_alive: bool) -> bool {
        self.0.store(false, Ordering::SeqCst);
        main_alive
    }
}

static OPENING: Opening = Opening::new();

pub fn url(version: &str, build: &str) -> String {
    let query: String = tauri::Url::parse("tauri://localhost/settings.html")
        .map(|mut url| {
            url.query_pairs_mut()
                .append_pair("version", version)
                .append_pair("build", build);
            url.query().unwrap_or_default().to_owned()
        })
        .unwrap_or_default();
    format!("settings.html?{query}")
}

pub fn open(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(LABEL) {
        let shown = window
            .unminimize()
            .and_then(|_| window.show())
            .and_then(|_| window.set_focus());
        if let Err(error) = shown {
            let detail = error.to_string();
            crate::notice::show(
                app,
                &i18n::t_fmt(
                    "Yorozu could not show Settings: %@",
                    &[Arg::from(detail.as_str())],
                ),
            );
        }
        return;
    }
    if !OPENING.begin() {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let page = url(yorozu_core::VERSION, env!("YOROZU_BUILD_SHA"));
        let built = WebviewWindowBuilder::new(&app, LABEL, WebviewUrl::App(page.into()))
            .title(i18n::t("Settings"))
            .inner_size(520.0, 260.0)
            .min_inner_size(420.0, 220.0)
            .minimizable(false)
            .maximizable(false)
            .build();
        let keep = OPENING.finish(app.get_webview_window("main").is_some());
        let ready = built.and_then(|window| {
            if !keep {
                return window.close();
            }
            #[cfg(windows)]
            crate::zoom::install_alias(&window)?;
            crate::zoom::apply(&window)
        });
        if let Err(error) = ready {
            let detail = error.to_string();
            crate::notice::show(
                &app,
                &i18n::t_fmt(
                    "Yorozu could not open Settings: %@",
                    &[Arg::from(detail.as_str())],
                ),
            );
        }
    });
}

#[tauri::command]
pub fn open_settings(app: AppHandle) {
    open(&app);
}

pub fn chat_focus(label: &str, event: &WindowEvent) -> Option<bool> {
    match event {
        WindowEvent::Focused(focused) if label == "main" => Some(*focused),
        _ => None,
    }
}

pub fn close(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(LABEL) {
        if let Err(error) = window.close() {
            eprintln!("Yorozu could not close Settings: {error}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settings_url_carries_only_version_and_build() {
        assert_eq!(
            url("1.2.3", "abc1234"),
            "settings.html?version=1.2.3&build=abc1234"
        );
        assert_eq!(url("1 & 2", "x"), "settings.html?version=1+%26+2&build=x");
    }

    #[test]
    fn repeated_opens_while_building_start_one_window() {
        let opening = Opening::new();
        assert!(opening.begin());
        assert!(!opening.begin());
        assert!(!opening.begin());
        assert!(opening.finish(true));
        assert!(opening.begin());
    }

    #[test]
    fn closing_main_while_settings_builds_discards_the_new_window() {
        let opening = Opening::new();
        assert!(opening.begin());
        assert!(!opening.finish(false));
        assert!(opening.begin());
        assert!(opening.finish(true));
    }

    #[test]
    fn moving_from_main_to_settings_unfocuses_the_chat_only() {
        let transition = [
            ("main", WindowEvent::Focused(false)),
            (LABEL, WindowEvent::Focused(true)),
        ];
        let sent: Vec<_> = transition
            .iter()
            .filter_map(|(label, event)| chat_focus(label, event))
            .collect();
        assert_eq!(sent, [false]);
        assert_eq!(chat_focus(LABEL, &WindowEvent::Focused(false)), None);
        assert_eq!(chat_focus("main", &WindowEvent::Focused(true)), Some(true));
    }
}
