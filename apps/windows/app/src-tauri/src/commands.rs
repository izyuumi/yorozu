use crate::{attachments::AttachmentBridge, smoke::Smoke};
use tauri::{AppHandle, State};
use yorozu_core::{
    driver::{Command, Handle},
    Snapshot,
};

pub struct Core(pub Option<Handle>);
#[tauri::command]
pub fn snapshot(
    app: AppHandle,
    smoke: State<'_, Option<Smoke>>,
    core: State<'_, Core>,
) -> Snapshot {
    if let Some(smoke) = smoke.inner() {
        smoke.ready(&app);
    }
    core.0
        .as_ref()
        .map(Handle::snapshot)
        .unwrap_or_else(|| Snapshot::initial(yorozu_core::VERSION, env!("YOROZU_BUILD_SHA")))
}
fn send(core: State<'_, Core>, cmd: Command) -> Result<(), String> {
    core.0
        .as_ref()
        .ok_or_else(|| yorozu_core::i18n::t("connection driver unavailable").to_owned())?
        .command(cmd)
}
#[tauri::command]
pub fn submit_link(core: State<'_, Core>, link: String) -> Result<(), String> {
    send(core, Command::SubmitLink(link))
}
#[tauri::command]
pub fn start_device_code(core: State<'_, Core>) -> Result<(), String> {
    send(core, Command::StartDeviceCode)
}
#[tauri::command]
pub fn stop_device_code(core: State<'_, Core>) -> Result<(), String> {
    send(core, Command::StopDeviceCode)
}
#[tauri::command]
pub fn confirm_pairing(core: State<'_, Core>) -> Result<(), String> {
    send(core, Command::Confirm)
}
#[tauri::command]
pub fn cancel_pairing(core: State<'_, Core>) -> Result<(), String> {
    send(core, Command::Cancel)
}
#[tauri::command]
pub fn forget_pairing(
    core: State<'_, Core>,
    bridge: State<'_, AttachmentBridge>,
) -> Result<(), String> {
    bridge.leave(|| send(core, Command::Forget))
}
#[tauri::command]
pub fn pair_again(core: State<'_, Core>) -> Result<(), String> {
    send(core, Command::PairAgain)
}
#[cfg(target_os = "macos")]
#[tauri::command]
pub fn import_pairing(core: State<'_, Core>) -> Result<(), String> {
    send(core, Command::ImportPairing)
}
#[cfg(target_os = "macos")]
#[tauri::command]
pub fn skip_import(core: State<'_, Core>) -> Result<(), String> {
    send(core, Command::SkipImport)
}
#[tauri::command]
pub fn pair_with_this_mac(core: State<'_, Core>) -> Result<(), String> {
    send(core, Command::PairWithThisMac)
}
#[tauri::command]
pub fn retry_upload(core: State<'_, Core>) -> Result<(), String> {
    send(core, Command::RetryUpload)
}
#[tauri::command]
pub fn retry_connection(core: State<'_, Core>) -> Result<(), String> {
    send(core, Command::Retry)
}
#[tauri::command]
pub fn open_conversation(core: State<'_, Core>, conv_id: Option<String>) -> Result<(), String> {
    send(core, Command::OpenConversation(conv_id))
}
#[tauri::command]
pub fn new_conversation(core: State<'_, Core>, conv_id: Option<String>) -> Result<(), String> {
    send(core, Command::NewConversation(conv_id))
}
#[tauri::command]
pub fn load_older(core: State<'_, Core>, conv_id: String) -> Result<(), String> {
    send(core, Command::LoadOlder(conv_id))
}
#[tauri::command]
pub fn send_message(core: State<'_, Core>, conv_id: String, text: String) -> Result<(), String> {
    send(
        core,
        Command::SendMessage {
            conv_id,
            text,
            drop_on_accepted: false,
        },
    )
}
#[tauri::command]
pub fn refresh_devices(core: State<'_, Core>) -> Result<(), String> {
    send(core, Command::RefreshDevices)
}
#[tauri::command]
pub fn rename_device(core: State<'_, Core>, id: String, name: String) -> Result<(), String> {
    send(core, Command::RenameDevice { id, name })
}
#[tauri::command]
pub fn set_section(core: State<'_, Core>, conv_id: String, section: String) -> Result<(), String> {
    send(core, Command::SetSection { conv_id, section })
}
#[tauri::command]
pub fn remove_device(core: State<'_, Core>, id: String) -> Result<(), String> {
    send(core, Command::RemoveDevice(id))
}
#[tauri::command]
pub fn request_invite(core: State<'_, Core>) -> Result<(), String> {
    send(core, Command::RequestInvite)
}
#[tauri::command]
pub fn revoke_this_device(core: State<'_, Core>) -> Result<(), String> {
    send(core, Command::RevokeThisDevice)
}
#[tauri::command]
pub fn react(
    core: State<'_, Core>,
    conv_id: String,
    message_id: String,
    emoji: String,
) -> Result<(), String> {
    send(
        core,
        Command::React {
            conv_id,
            message_id,
            emoji,
        },
    )
}
#[tauri::command]
pub fn retry_message(
    core: State<'_, Core>,
    conv_id: String,
    message_id: String,
) -> Result<(), String> {
    send(
        core,
        Command::RetryMessage {
            conv_id,
            message_id,
        },
    )
}
#[tauri::command]
pub fn resend_message(
    core: State<'_, Core>,
    conv_id: String,
    original_message_id: String,
    item_id: String,
) -> Result<(), String> {
    send(
        core,
        Command::ResendMessage {
            conv_id,
            original_message_id,
            item_id,
        },
    )
}
#[tauri::command]
pub fn dismiss_sign_in(core: State<'_, Core>, ids: Vec<String>) -> Result<(), String> {
    send(core, Command::DismissSignIn(ids))
}
#[tauri::command]
pub fn ack_erased(core: State<'_, Core>, seq: u64) -> Result<(), String> {
    send(core, Command::AckErased(seq))
}
#[tauri::command]
pub fn refresh_crons(core: State<'_, Core>) -> Result<(), String> {
    send(core, Command::RefreshCrons)
}
