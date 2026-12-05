use tauri::{
    menu::{AboutMetadata, Menu, MenuEvent, MenuItem, PredefinedMenuItem, Submenu},
    AppHandle,
};

const SETTINGS: &str = "settings";
const QUIT: &str = "quit";
const ZOOM_IN: &str = "zoom_in";
const ZOOM_OUT: &str = "zoom_out";
const ACTUAL_SIZE: &str = "actual_size";

fn about() -> AboutMetadata<'static> {
    let version = yorozu_core::VERSION;
    let build = env!("YOROZU_BUILD_SHA");
    if cfg!(target_os = "macos") {
        AboutMetadata {
            name: Some("Yorozu".into()),
            short_version: Some(version.into()),
            version: Some(build.into()),
            ..Default::default()
        }
    } else {
        AboutMetadata {
            name: Some("Yorozu".into()),
            version: Some(format!("{version} ({build})")),
            ..Default::default()
        }
    }
}

pub fn build(app: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let separator = || PredefinedMenuItem::separator(app);

    let yorozu = Submenu::new(app, "Yorozu", true)?;
    yorozu.append_items(&[
        &PredefinedMenuItem::about(app, Some("About Yorozu"), Some(about()))?,
        &separator()?,
        &MenuItem::with_id(app, SETTINGS, "Settings…", true, Some("CmdOrCtrl+,"))?,
        &separator()?,
    ])?;
    if cfg!(target_os = "macos") {
        yorozu.append_items(&[
            &PredefinedMenuItem::services(app, None)?,
            &separator()?,
            &PredefinedMenuItem::hide(app, Some("Hide Yorozu"))?,
            &PredefinedMenuItem::hide_others(app, None)?,
            &PredefinedMenuItem::show_all(app, None)?,
            &separator()?,
        ])?;
    }
    let quit = MenuItem::with_id(app, QUIT, "Quit Yorozu", true, Some("CmdOrCtrl+Q"))?;
    yorozu.append(&quit)?;

    let edit = Submenu::with_items(
        app,
        "Edit",
        true,
        &[
            &PredefinedMenuItem::undo(app, None)?,
            &PredefinedMenuItem::redo(app, None)?,
            &separator()?,
            &PredefinedMenuItem::cut(app, None)?,
            &PredefinedMenuItem::copy(app, None)?,
            &PredefinedMenuItem::paste(app, None)?,
            &PredefinedMenuItem::select_all(app, None)?,
        ],
    )?;

    let view = Submenu::with_items(
        app,
        "View",
        true,
        &[
            &MenuItem::with_id(app, ZOOM_IN, "Zoom In", true, Some("CmdOrCtrl+="))?,
            &MenuItem::with_id(app, ZOOM_OUT, "Zoom Out", true, Some("CmdOrCtrl+-"))?,
            &MenuItem::with_id(app, ACTUAL_SIZE, "Actual Size", true, Some("CmdOrCtrl+0"))?,
        ],
    )?;

    let window = Submenu::with_items(
        app,
        "Window",
        true,
        &[
            &PredefinedMenuItem::minimize(app, None)?,
            &PredefinedMenuItem::maximize(app, Some("Zoom"))?,
        ],
    )?;
    #[cfg(target_os = "macos")]
    window.set_as_windows_menu_for_nsapp()?;

    Menu::with_items(app, &[&yorozu, &edit, &view, &window])
}

pub fn handle(app: &AppHandle, event: MenuEvent) {
    match event.id().as_ref() {
        SETTINGS => crate::settings::open(app),
        QUIT => app.exit(0),
        ZOOM_IN => crate::zoom::change(app, Some(1)),
        ZOOM_OUT => crate::zoom::change(app, Some(-1)),
        ACTUAL_SIZE => crate::zoom::change(app, None),
        _ => {}
    }
}
