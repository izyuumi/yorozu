use tauri::{
    menu::{
        AboutMetadata, Menu, MenuEvent, MenuItem, PredefinedMenuItem, Submenu, WINDOW_SUBMENU_ID,
    },
    AppHandle, Manager, Wry,
};
use yorozu_core::i18n::{self, Locale};

const SETTINGS: &str = "settings";
const QUIT: &str = "quit";
const ZOOM_IN: &str = "zoom_in";
#[cfg(not(windows))]
const ZOOM_IN_EQUALS: &str = "zoom_in_equals";
const ZOOM_OUT: &str = "zoom_out";
const ACTUAL_SIZE: &str = "actual_size";

pub const ZOOM_IN_PLUS: &str = "CmdOrCtrl+Shift+Equal";
#[cfg(not(windows))]
pub const ZOOM_IN_ALIAS: &str = "CmdOrCtrl+Equal";

pub struct ZoomItems {
    zoom_in: MenuItem<Wry>,
    #[cfg(not(windows))]
    zoom_in_alias: MenuItem<Wry>,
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

#[derive(Debug, PartialEq, Eq)]
pub struct Labels {
    pub app: &'static str,
    pub about: &'static str,
    pub settings: &'static str,
    pub hide: &'static str,
    pub quit: &'static str,
    pub edit: &'static str,
    pub view: &'static str,
    pub zoom_in: &'static str,
    pub zoom_out: &'static str,
    pub actual_size: &'static str,
    pub window: &'static str,
    pub zoom: &'static str,
}

pub fn labels(locale: Locale) -> Labels {
    Labels {
        app: i18n::lookup(locale, "Yorozu"),
        about: i18n::lookup(locale, "About Yorozu"),
        settings: i18n::lookup(locale, "Settings…"),
        hide: i18n::lookup(locale, "Hide Yorozu"),
        quit: i18n::lookup(locale, "Quit Yorozu"),
        edit: i18n::lookup(locale, "Edit"),
        view: i18n::lookup(locale, "View"),
        zoom_in: i18n::lookup(locale, "Zoom In"),
        zoom_out: i18n::lookup(locale, "Zoom Out"),
        actual_size: i18n::lookup(locale, "Actual Size"),
        window: i18n::lookup(locale, "Window"),
        zoom: i18n::lookup(locale, "Zoom"),
    }
}

pub fn about(version: &str, build: &str) -> AboutMetadata<'static> {
    let app_name = i18n::t("Yorozu");
    if cfg!(target_os = "macos") {
        AboutMetadata {
            name: Some(app_name.into()),
            version: Some(version.into()),
            short_version: Some(build.into()),
            ..Default::default()
        }
    } else {
        AboutMetadata {
            name: Some(app_name.into()),
            version: Some(format!("{version} ({build})")),
            ..Default::default()
        }
    }
}

pub fn build(app: &AppHandle) -> tauri::Result<Menu<Wry>> {
    let separator = || PredefinedMenuItem::separator(app);
    let about = about(yorozu_core::VERSION, env!("YOROZU_BUILD_SHA"));
    let text = labels(Locale::system());

    let yorozu = Submenu::new(app, text.app, true)?;
    yorozu.append_items(&[
        &PredefinedMenuItem::about(app, Some(text.about), Some(about))?,
        &separator()?,
        &MenuItem::with_id(app, SETTINGS, text.settings, true, Some("CmdOrCtrl+,"))?,
        &separator()?,
    ])?;
    if cfg!(target_os = "macos") {
        yorozu.append_items(&[
            &PredefinedMenuItem::services(app, None)?,
            &separator()?,
            &PredefinedMenuItem::hide(app, Some(text.hide))?,
            &PredefinedMenuItem::hide_others(app, None)?,
            &PredefinedMenuItem::show_all(app, None)?,
            &separator()?,
        ])?;
    }
    yorozu.append(&MenuItem::with_id(
        app,
        QUIT,
        text.quit,
        true,
        Some("CmdOrCtrl+Q"),
    )?)?;

    let edit = Submenu::with_items(
        app,
        text.edit,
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
        zoom_in: MenuItem::with_id(app, ZOOM_IN, text.zoom_in, true, Some(ZOOM_IN_PLUS))?,
        #[cfg(not(windows))]
        zoom_in_alias: MenuItem::with_id(
            app,
            ZOOM_IN_EQUALS,
            text.zoom_in,
            true,
            Some(ZOOM_IN_ALIAS),
        )?,
        zoom_out: MenuItem::with_id(app, ZOOM_OUT, text.zoom_out, true, Some("CmdOrCtrl+-"))?,
        actual_size: MenuItem::with_id(
            app,
            ACTUAL_SIZE,
            text.actual_size,
            true,
            Some("CmdOrCtrl+0"),
        )?,
    };
    let view = Submenu::with_items(
        app,
        text.view,
        true,
        &[
            &items.zoom_in,
            #[cfg(not(windows))]
            &items.zoom_in_alias,
            &items.zoom_out,
            &items.actual_size,
        ],
    )?;
    app.manage(items);
    sync(app, crate::zoom::step(app));

    let window = Submenu::with_id_and_items(
        app,
        WINDOW_SUBMENU_ID,
        text.window,
        true,
        &[
            &PredefinedMenuItem::minimize(app, None)?,
            &PredefinedMenuItem::maximize(app, Some(text.zoom))?,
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
    let results = [
        items.zoom_in.set_enabled(want.zoom_in),
        #[cfg(not(windows))]
        items.zoom_in_alias.set_enabled(want.zoom_in),
        items.zoom_out.set_enabled(want.zoom_out),
        items.actual_size.set_enabled(want.actual_size),
    ];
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
        ZOOM_IN => crate::zoom::change(app, Some(1)),
        #[cfg(not(windows))]
        ZOOM_IN_EQUALS => crate::zoom::change(app, Some(1)),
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
    fn native_zoom_in_keeps_the_plus_chord() {
        let plus: Accelerator = ZOOM_IN_PLUS.parse().unwrap();
        assert!(plus.modifiers().contains(Modifiers::SHIFT));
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

    #[test]
    fn menu_labels_localize_with_english_fallback() {
        let en = labels(Locale::En);
        assert_eq!(en.about, "About Yorozu");
        assert_eq!(en.zoom_in, "Zoom In");
        assert_eq!(en.zoom_out, "Zoom Out");
        assert_eq!(en.actual_size, "Actual Size");
        assert_eq!(en.quit, "Quit Yorozu");

        let ja = labels(Locale::Ja);
        assert_eq!(ja.about, i18n::lookup(Locale::Ja, "About Yorozu"));
        assert_ne!(ja.about, en.about);
        assert_eq!(ja.zoom_in, i18n::lookup(Locale::Ja, "Zoom In"));
        assert_ne!(ja.zoom_in, en.zoom_in);
        assert_eq!(ja.quit, "Quit Yorozu");
        assert_eq!(ja.edit, "Edit");
    }
}
