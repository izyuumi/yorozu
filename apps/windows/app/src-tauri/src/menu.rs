use tauri::{
    menu::{
        AboutMetadata, Menu, MenuEvent, MenuItem, PredefinedMenuItem, Submenu, WINDOW_SUBMENU_ID,
    },
    AppHandle, Manager, Wry,
};

const SETTINGS: &str = "settings";
const QUIT: &str = "quit";
const ZOOM_IN: &str = "zoom_in";
const ZOOM_IN_EQUALS: &str = "zoom_in_equals";
const ZOOM_OUT: &str = "zoom_out";
const ACTUAL_SIZE: &str = "actual_size";

pub const ZOOM_IN_PLUS: &str = "CmdOrCtrl+Shift+Equal";
pub const ZOOM_IN_ALIAS: &str = "CmdOrCtrl+Equal";

pub struct ZoomItems {
    zoom_in: [MenuItem<Wry>; 2],
    zoom_out: MenuItem<Wry>,
    actual_size: MenuItem<Wry>,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Enabled {
    pub zoom_in: bool,
    pub zoom_out: bool,
    pub actual_size: bool,
}

pub fn enabled(step: i32) -> Enabled {
    Enabled {
        zoom_in: step < crate::zoom::HIGHEST,
        zoom_out: step > crate::zoom::LOWEST,
        actual_size: step != 0,
    }
}

pub fn about(version: &str, build: &str) -> AboutMetadata<'static> {
    if cfg!(target_os = "macos") {
        AboutMetadata {
            name: Some("Yorozu".into()),
            version: Some(version.into()),
            short_version: Some(build.into()),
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

pub fn build(app: &AppHandle) -> tauri::Result<Menu<Wry>> {
    let separator = || PredefinedMenuItem::separator(app);
    let about = about(yorozu_core::VERSION, env!("YOROZU_BUILD_SHA"));

    let yorozu = Submenu::new(app, "Yorozu", true)?;
    yorozu.append_items(&[
        &PredefinedMenuItem::about(app, Some("About Yorozu"), Some(about))?,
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
    yorozu.append(&MenuItem::with_id(
        app,
        QUIT,
        "Quit Yorozu",
        true,
        Some("CmdOrCtrl+Q"),
    )?)?;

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

    let items = ZoomItems {
        zoom_in: [
            MenuItem::with_id(app, ZOOM_IN, "Zoom In", true, Some(ZOOM_IN_PLUS))?,
            MenuItem::with_id(app, ZOOM_IN_EQUALS, "Zoom In", true, Some(ZOOM_IN_ALIAS))?,
        ],
        zoom_out: MenuItem::with_id(app, ZOOM_OUT, "Zoom Out", true, Some("CmdOrCtrl+-"))?,
        actual_size: MenuItem::with_id(app, ACTUAL_SIZE, "Actual Size", true, Some("CmdOrCtrl+0"))?,
    };
    let view = Submenu::with_items(
        app,
        "View",
        true,
        &[
            &items.zoom_in[0],
            &items.zoom_in[1],
            &items.zoom_out,
            &items.actual_size,
        ],
    )?;
    app.manage(items);
    sync(app, crate::zoom::step(app));

    let window = Submenu::with_id_and_items(
        app,
        WINDOW_SUBMENU_ID,
        "Window",
        true,
        &[
            &PredefinedMenuItem::minimize(app, None)?,
            &PredefinedMenuItem::maximize(app, Some("Zoom"))?,
            &PredefinedMenuItem::close_window(app, None)?,
        ],
    )?;
    if cfg!(target_os = "macos") {
        window.append_items(&[
            &separator()?,
            &PredefinedMenuItem::bring_all_to_front(app, None)?,
        ])?;
    }

    Menu::with_items(app, &[&yorozu, &edit, &view, &window])
}

pub fn sync(app: &AppHandle, step: i32) {
    let Some(items) = app.try_state::<ZoomItems>() else {
        return;
    };
    let want = enabled(step);
    let results = items
        .zoom_in
        .iter()
        .map(|item| item.set_enabled(want.zoom_in))
        .chain([
            items.zoom_out.set_enabled(want.zoom_out),
            items.actual_size.set_enabled(want.actual_size),
        ]);
    for result in results {
        if let Err(error) = result {
            eprintln!("Yorozu could not update the View menu: {error}");
        }
    }
}

pub fn handle(app: &AppHandle, event: MenuEvent) {
    match event.id().as_ref() {
        SETTINGS => crate::settings::open(app),
        QUIT => app.exit(0),
        ZOOM_IN | ZOOM_IN_EQUALS => crate::zoom::change(app, Some(1)),
        ZOOM_OUT => crate::zoom::change(app, Some(-1)),
        ACTUAL_SIZE => crate::zoom::change(app, None),
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use muda::accelerator::{Accelerator, Modifiers};

    #[test]
    fn zoom_in_takes_the_plus_chord_and_the_equals_alias() {
        let plus: Accelerator = ZOOM_IN_PLUS.parse().unwrap();
        let equals: Accelerator = ZOOM_IN_ALIAS.parse().unwrap();
        assert_eq!(plus.key(), equals.key());
        assert!(plus.modifiers().contains(Modifiers::SHIFT));
        assert!(!equals.modifiers().contains(Modifiers::SHIFT));
    }

    #[test]
    fn zoom_commands_disable_at_their_limits_like_the_mac_app() {
        assert_eq!(
            enabled(0),
            Enabled {
                zoom_in: true,
                zoom_out: true,
                actual_size: false
            }
        );
        assert_eq!(
            enabled(crate::zoom::HIGHEST),
            Enabled {
                zoom_in: false,
                zoom_out: true,
                actual_size: true
            }
        );
        assert_eq!(
            enabled(crate::zoom::LOWEST),
            Enabled {
                zoom_in: true,
                zoom_out: false,
                actual_size: true
            }
        );
    }

    #[test]
    fn about_shows_version_then_build() {
        let about = about("1.2.3", "abc1234");
        if cfg!(target_os = "macos") {
            assert_eq!(about.version.as_deref(), Some("1.2.3"));
            assert_eq!(about.short_version.as_deref(), Some("abc1234"));
        } else {
            assert_eq!(about.version.as_deref(), Some("1.2.3 (abc1234)"));
        }
    }
}
