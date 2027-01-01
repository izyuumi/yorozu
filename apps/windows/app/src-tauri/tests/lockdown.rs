use std::fs;
use std::path::Path;

use serde_json::{json, Value};
use tauri::utils::{acl::capability::Capability, platform::Target};
use tauri::Url;
use yorozu_windows_lib::allowed_navigation;

const CSP: &str = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src ipc: http://ipc.localhost; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

fn read(relative: &str) -> String {
    fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join(relative)).unwrap()
}

fn json_file(relative: &str) -> Value {
    serde_json::from_str(&read(relative)).unwrap()
}

#[test]
fn csp_is_exact() {
    assert_eq!(json_file("tauri.conf.json")["app"]["security"]["csp"], CSP);
}

#[test]
fn permissions_are_exact() {
    let capability = json_file("capabilities/default.json");
    assert_eq!(capability["windows"], json!(["main"]));
    assert!(capability.get("remote").is_none(), "no remote origins");
    assert!(capability.get("platforms").is_none());
    let want = [
        "core:event:allow-listen",
        "core:event:allow-unlisten",
        "allow-snapshot",
        "allow-submit-link",
        "allow-start-device-code",
        "allow-stop-device-code",
        "allow-confirm-pairing",
        "allow-cancel-pairing",
        "allow-forget-pairing",
        "allow-pair-again",
        "allow-pair-with-this-mac",
        "allow-retry-connection",
        "allow-open-conversation",
        "allow-new-conversation",
        "allow-load-older",
        "allow-send-message",
        "allow-retry-message",
        "allow-resend-message",
        "allow-refresh-devices",
        "allow-remove-device",
        "allow-request-invite",
        "allow-revoke-this-device",
        "allow-react",
        "allow-dismiss-sign-in",
        "allow-refresh-crons",
        "allow-ack-erased",
        "allow-rename-conversation",
        "allow-erase-conversation",
        "allow-search-conversations",
        "allow-open-settings",
        "allow-set-local-network",
        "allow-explain-local-network",
        "allow-open-local-network-settings",
        "allow-pick-attachments",
        "allow-stage-dropped-attachments",
        "allow-stage-pasted-attachment",
        "allow-discard-staged-attachment",
        "allow-send-attachments",
        "allow-retry-upload",
        "allow-fetch-attachment",
        "allow-read-attachment-preview",
        "allow-open-attachment",
        "allow-save-attachment-as",
        "allow-reveal-attachment",
        "allow-start-attachment-drag",
        "allow-list-downloads",
        "allow-remove-downloads",
    ];
    assert_eq!(capability["permissions"], json!(want.as_slice()));

    let import: Capability =
        serde_json::from_value(json_file("capabilities/macos-import.json")).unwrap();
    assert_eq!(import.windows, ["main"]);
    assert!(import.webviews.is_empty());
    assert!(import.local && import.remote.is_none());
    assert_eq!(import.platforms, Some(vec![Target::MacOS]));
    assert!(import.is_active(&Target::MacOS));
    assert!(!import.is_active(&Target::Windows));
    assert!(!import.is_active(&Target::Linux));
    assert_eq!(
        json!(import.permissions),
        json!(["allow-import-pairing", "allow-skip-import"])
    );

    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("capabilities");
    assert_eq!(fs::read_dir(dir).unwrap().count(), 2);
}

#[test]
fn settings_window_keeps_the_app_menu_for_its_shortcuts() {
    let settings = read("src/settings.rs");
    assert!(!settings.contains("remove_menu"));
    assert!(!settings.contains(".menu("));
    assert!(read("src/lib.rs").contains(".menu(menu::build)"));
}

#[test]
fn the_gear_and_the_menu_open_the_same_settings_window() {
    assert!(read("src/menu.rs").contains("SETTINGS => crate::settings::open(app)"));
    assert!(
        read("src/settings.rs").contains("pub fn open_settings(app: AppHandle) {\n    open(&app);")
    );
    let app = read("../src/App.tsx");
    assert!(app.contains(
        r#"aria-label={t("Settings")} title={t("Settings")} onClick={() => act(command("open_settings"))}"#
    ));
    assert!(app.contains(r#"<h2 id="windows-settings">{t("Connection")}</h2>"#));
    assert!(app.contains("<Status key={settingsSession} snapshot={snapshot} act={act} />"));
}

#[test]
fn opener_plugin_does_not_inject_js_link_handler() {
    let lib = read("src/lib.rs");
    assert!(lib.contains(".open_js_links_on_click(false)"));
    let capability = read("capabilities/default.json");
    assert!(!capability.contains("opener:"));
    assert!(!capability.contains("dialog:"));
}

#[test]
fn no_dev_tools_feature() {
    assert!(!read("Cargo.toml").contains("devtools"));
}

#[test]
fn no_global_tauri_and_a_relative_frontend() {
    let config = json_file("tauri.conf.json");
    assert_eq!(config["app"]["withGlobalTauri"], false);
    let dist = config["build"]["frontendDist"].as_str().unwrap();
    assert!(!dist.contains("://"), "frontendDist must not be a URL");
    assert!(Path::new(dist).is_relative());
    assert!(config["build"].get("devUrl").is_none());
}

#[test]
fn navigation_stays_in_the_app_origin() {
    let allowed = [
        "http://tauri.localhost",
        "http://tauri.localhost/",
        "tauri://localhost",
        "tauri://localhost/assets/index.js",
    ];
    for url in allowed {
        assert!(allowed_navigation(&Url::parse(url).unwrap()), "{url}");
    }
    let refused = [
        "https://example.com",
        "https://tauri.localhost/index.html",
        "file:///C:/Windows/System32/drivers/etc/hosts",
        "about:blank",
        "http://localhost:1420",
        "http://tauri.localhost.evil.com",
        "http://tauri.localhost:8080",
        "http://localhost",
        "tauri://example.com",
        "ipc://localhost",
    ];
    for url in refused {
        assert!(!allowed_navigation(&Url::parse(url).unwrap()), "{url}");
    }
}

#[test]
fn ui_uses_no_network_and_stores_only_the_send_shortcut() {
    let banned = [
        "localStorage",
        "sessionStorage",
        "indexedDB",
        "fetch(",
        "WebSocket",
    ];
    let mut files = 0;
    let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("../src");
    let mut dirs = vec![src.clone()];
    while let Some(dir) = dirs.pop() {
        for entry in fs::read_dir(&dir).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                dirs.push(path);
                continue;
            }
            files += 1;
            let mut text = fs::read_to_string(&path).unwrap();
            if path == src.join("sendShortcut.ts") {
                assert!(text.contains(r#"const key = "yorozu.sendWithCtrlEnter";"#));
                text = text
                    .replacen("window.localStorage.getItem(key)", "", 1)
                    .replacen("window.localStorage.setItem(key, String(enabled))", "", 1);
            }
            for word in banned {
                assert!(!text.contains(word), "{} uses {word}", path.display());
            }
        }
    }
    assert!(files > 0, "found no UI sources");
}
