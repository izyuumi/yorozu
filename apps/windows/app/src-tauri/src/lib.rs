mod attachments;
#[cfg(any(target_os = "macos", test))]
mod badge;
mod commands;
mod conversations;
mod downloads;
mod local_network;
mod menu;
mod notice;
pub mod notify;
#[cfg(target_os = "macos")]
mod notify_macos;
mod quit;
mod settings;
mod smoke;
#[cfg(target_os = "macos")]
mod terminate;
mod zoom;

use std::sync::Arc;
use tauri::{Emitter, Manager, RunEvent};
#[cfg(target_os = "macos")]
use yorozu_core::store::{KeychainProtector, DESKTOP_KEYCHAIN_SERVICE};
use yorozu_core::{
    driver::{Driver, Notification, Options},
    platform::SystemPlatform,
    store::Protector,
};

#[cfg(not(any(windows, target_os = "macos")))]
struct UnsupportedProtector;
#[cfg(not(any(windows, target_os = "macos")))]
impl Protector for UnsupportedProtector {
    fn protect(&self, _: &[u8]) -> std::io::Result<Vec<u8>> {
        Err(std::io::Error::other("DPAPI requires Windows"))
    }
    fn unprotect(&self, _: &[u8]) -> std::io::Result<Vec<u8>> {
        Err(std::io::Error::other("DPAPI requires Windows"))
    }
}

pub fn allowed_navigation(url: &tauri::Url) -> bool {
    matches!(
        (url.scheme(), url.host_str(), url.port()),
        ("http", Some("tauri.localhost"), None) | ("tauri", Some("localhost"), None)
    )
}

pub fn run() {
    let smoke = smoke::from_args(std::env::args());

    let mut builder = tauri::Builder::default();
    if smoke.is_none() {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
        }));
    }

    let nav = tauri::plugin::Builder::<tauri::Wry>::new("nav")
        .on_navigation(|_, url| allowed_navigation(url))
        .build();

    builder
        .plugin(nav)
        .plugin(tauri_plugin_dialog::init())
        .plugin(
            tauri_plugin_opener::Builder::new()
                .open_js_links_on_click(false)
                .build(),
        )
        .menu(menu::build)
        .on_menu_event(menu::handle)
        .setup(move |app| {
            #[cfg(target_os = "macos")]
            if let Err(error) = terminate::install(app.handle()) {
                eprintln!("Yorozu could not hold Dock Quit for unsent messages: {error}");
            }
            let zoom_problem = zoom::manage(app.handle());
            if let Some(window) = app.get_webview_window("main") {
                zoom::apply(&window)?;
            }
            let (core, notifier) = if smoke.is_none() {
                let dir = app.path().app_local_data_dir()?;
                let bridge_dir = dir.clone();
                #[cfg(windows)]
                let protector: Box<dyn Protector> = Box::new(yorozu_core::store::DpapiProtector);
                #[cfg(target_os = "macos")]
                let protector: Box<dyn Protector> =
                    Box::new(KeychainProtector::new(DESKTOP_KEYCHAIN_SERVICE));
                #[cfg(not(any(windows, target_os = "macos")))]
                let protector: Box<dyn Protector> = Box::new(UnsupportedProtector);
                let open_app = app.handle().clone();
                let notifier = notify::create(Arc::new(move |conv_id| {
                    let app = open_app.clone();
                    let _ = open_app.run_on_main_thread(move || {
                        if let Some(core) = app.try_state::<commands::Core>() {
                            if let Some(handle) = &core.0 {
                                let open =
                                    yorozu_core::driver::Command::OpenConversation(Some(conv_id));
                                if handle.command(open).is_ok() {
                                    let _ = app.emit_to("main", "notification-open", ());
                                }
                            }
                        }
                        if let Some(window) = app.get_webview_window("main") {
                            let _ = window.unminimize();
                            let _ = window.show();
                            let _ = window.set_focus();
                        }
                    });
                }));
                let driver_notifier = Arc::clone(&notifier);
                let events = app.handle().clone();
                let (handle, driver) = Driver::new(
                    Arc::new(SystemPlatform { dir }),
                    protector,
                    Options::default(),
                    env!("YOROZU_BUILD_SHA"),
                    move |event| match event {
                        Notification::Changed(scope) => {
                            let _ = events.emit("changed", serde_json::json!({"scope":scope}));
                            #[cfg(target_os = "macos")]
                            if scope == "chat" {
                                if let Some(core) = events.try_state::<commands::Core>() {
                                    if let Some(handle) = &core.0 {
                                        badge::update(&events, handle.unread());
                                    }
                                }
                            }
                        }
                        Notification::Chat(value) => {
                            attachments::handle_chat_notification(&events, &value);
                        }
                        Notification::Pairing(state) => {
                            attachments::handle_pairing_notification(&events, state);
                        }
                        Notification::Notice { text, .. } => {
                            let _ = events.emit("notice", serde_json::json!({"text":text}));
                        }
                        Notification::Reply {
                            conv_id,
                            title,
                            text,
                        } => {
                            driver_notifier.notify_reply(notify::ReplyNotification {
                                conv_id,
                                title,
                                text,
                            });
                        }
                        Notification::Read {
                            conv_id,
                            read_up_to,
                        } => {
                            driver_notifier.remove_delivered(&conv_id, read_up_to);
                        }
                        _ => {}
                    },
                );
                #[cfg(target_os = "macos")]
                let driver =
                    driver.with_macos_importer(yorozu_core::import_macos::Importer::production());
                let focused = app
                    .get_webview_window("main")
                    .and_then(|w| w.is_focused().ok())
                    .unwrap_or(false);
                notifier.set_focused(focused);
                let _ = handle.command(yorozu_core::driver::Command::Focus(focused));
                let identity = app.handle().clone();
                app.manage(
                    attachments::AttachmentBridge::new(bridge_dir).identified_by(move || {
                        let core = identity.try_state::<commands::Core>()?;
                        let host = core.0.as_ref()?.snapshot().host?;
                        Some(downloads::pairing_key(
                            &host.relay,
                            &host.fingerprint,
                            host.paired_at,
                            host.instance.as_deref(),
                        ))
                    }),
                );
                tauri::async_runtime::spawn(driver.run());
                (Some(handle), Some(notifier))
            } else {
                app.manage(attachments::AttachmentBridge::new(
                    std::env::temp_dir()
                        .join(format!("yorozu-smoke-attachments-{}", std::process::id())),
                ));
                (None, None)
            };
            app.manage(commands::Core(core));
            app.manage(notify::AppNotifier(notifier));
            if let Some(problem) = zoom_problem {
                notice::show(app.handle(), &problem);
            }
            app.manage(smoke);
            Ok(())
        })
        .on_window_event(|window, event| {
            attachments::handle_window_event(window, event);
            if let Some(focused) = settings::chat_focus(window.label(), event) {
                if let Some(notifier) = window.try_state::<notify::AppNotifier>() {
                    notifier.set_focused(focused);
                }
                if let Some(core) = window.try_state::<commands::Core>() {
                    if let Some(handle) = &core.0 {
                        let _ = handle.command(yorozu_core::driver::Command::Focus(focused));
                    }
                }
            }
            if window.label() == "main" && matches!(event, tauri::WindowEvent::Destroyed) {
                settings::close(window.app_handle());
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::snapshot,
            commands::submit_link,
            commands::start_device_code,
            commands::stop_device_code,
            commands::confirm_pairing,
            commands::cancel_pairing,
            commands::forget_pairing,
            commands::pair_again,
            #[cfg(target_os = "macos")]
            commands::import_pairing,
            #[cfg(target_os = "macos")]
            commands::skip_import,
            commands::pair_with_this_mac,
            commands::retry_connection,
            commands::retry_upload,
            commands::open_conversation,
            commands::new_conversation,
            commands::load_older,
            commands::send_message,
            commands::retry_message,
            commands::resend_message,
            commands::refresh_devices,
            commands::rename_device,
            commands::set_section,
            commands::remove_device,
            commands::request_invite,
            commands::revoke_this_device,
            commands::react,
            commands::dismiss_sign_in,
            commands::refresh_crons,
            commands::ack_erased,
            conversations::rename_conversation,
            conversations::erase_conversation,
            conversations::search_conversations,
            settings::open_settings,
            local_network::set_local_network,
            local_network::explain_local_network,
            local_network::open_local_network_settings,
            attachments::pick_attachments,
            attachments::stage_dropped_attachments,
            attachments::stage_pasted_attachments,
            attachments::discard_staged_attachment,
            attachments::send_attachments,
            attachments::fetch_attachment,
            attachments::read_attachment_preview,
            attachments::open_attachment,
            attachments::save_attachment_as,
            attachments::reveal_attachment,
            attachments::start_attachment_drag,
            downloads::list_downloads,
            downloads::remove_downloads
        ])
        .build(tauri::generate_context!())
        .expect("failed to run Yorozu")
        .run(|app, event| {
            if let RunEvent::ExitRequested { api, .. } = &event {
                quit::exit_requested(app, api);
            }
        });
}
