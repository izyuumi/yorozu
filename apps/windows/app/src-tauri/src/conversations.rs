use crate::commands::Core;
use tauri::State;
use yorozu_core::{driver::Command, patch::ConvPatch, search::MAX_QUERY};

fn send(core: State<'_, Core>, cmd: Command) -> Result<(), String> {
    core.0
        .as_ref()
        .ok_or("connection driver unavailable")?
        .command(cmd)
}
#[tauri::command]
pub fn patch_conversation(
    core: State<'_, Core>,
    conv_id: String,
    title: Option<String>,
    archived: Option<bool>,
    deleted: Option<bool>,
) -> Result<(), String> {
    send(
        core,
        Command::PatchConversation(ConvPatch {
            conv_id,
            title,
            archived,
            pinned: None,
            deleted: deleted.filter(|d| *d),
        }),
    )
}
#[tauri::command]
pub fn search_conversations(core: State<'_, Core>, query: String) -> Result<(), String> {
    if query.chars().count() > MAX_QUERY {
        return Err(format!("Search is limited to {MAX_QUERY} characters."));
    }
    send(core, Command::Search(query))
}
