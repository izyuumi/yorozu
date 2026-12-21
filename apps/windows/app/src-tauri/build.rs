fn main() {
    println!("cargo:rerun-if-env-changed=GITHUB_SHA");
    let sha = std::env::var("GITHUB_SHA").unwrap_or_default();
    let build = sha.get(..7).unwrap_or("dev");
    println!("cargo:rustc-env=YOROZU_BUILD_SHA={build}");

    let manifest = tauri_build::AppManifest::new().commands(&[
        "snapshot",
        "submit_link",
        "start_device_code",
        "stop_device_code",
        "confirm_pairing",
        "cancel_pairing",
        "forget_pairing",
        "pair_again",
        "import_pairing",
        "skip_import",
        "pair_with_this_mac",
        "retry_connection",
        "open_conversation",
        "new_conversation",
        "load_older",
        "send_message",
        "retry_message",
        "resend_message",
        "refresh_devices",
        "remove_device",
        "request_invite",
        "revoke_this_device",
        "react",
        "dismiss_sign_in",
        "refresh_crons",
        "ack_erased",
        "rename_conversation",
        "erase_conversation",
        "search_conversations",
        "open_settings",
        "set_local_network",
        "explain_local_network",
        "open_local_network_settings",
        "pick_attachments",
        "stage_dropped_attachments",
        "stage_pasted_attachment",
        "discard_staged_attachment",
        "send_attachments",
        "retry_upload",
        "fetch_attachment",
        "read_attachment_preview",
        "open_attachment",
        "save_attachment_as",
        "reveal_attachment",
        "start_attachment_drag",
        "list_downloads",
        "remove_downloads",
    ]);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(manifest))
        .expect("tauri-build failed");
}
