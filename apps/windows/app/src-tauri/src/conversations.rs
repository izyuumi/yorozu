use crate::commands::Core;
use tauri::State;
use yorozu_core::{
    driver::Command,
    i18n::{self, Arg},
    search::MAX_QUERY,
};

fn send(core: State<'_, Core>, cmd: Command) -> Result<(), String> {
    core.0
        .as_ref()
        .ok_or_else(|| i18n::t("connection driver unavailable").to_owned())?
        .command(cmd)
}
#[tauri::command]
pub fn rename_conversation(
    core: State<'_, Core>,
    conv_id: String,
    title: String,
) -> Result<(), String> {
    send(core, Command::Rename { conv_id, title })
}
#[tauri::command]
pub fn erase_conversation(core: State<'_, Core>, conv_id: String) -> Result<(), String> {
    send(core, Command::Erase(conv_id))
}
#[tauri::command]
pub fn search_conversations(core: State<'_, Core>, query: String) -> Result<(), String> {
    if query.chars().count() > MAX_QUERY {
        return Err(i18n::t_fmt(
            "Search is limited to %lld characters.",
            &[Arg::from(MAX_QUERY)],
        ));
    }
    send(core, Command::Search(query))
}
