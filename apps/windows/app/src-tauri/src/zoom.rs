use std::{fs, io, path::PathBuf, sync::Mutex};
use tauri::{AppHandle, Manager, WebviewWindow};
use yorozu_core::i18n::{self, Arg};

const FACTORS: [f64; 7] = [0.75, 0.875, 1.0, 1.25, 1.5, 1.75, 2.0];
pub const LOWEST: i32 = -2;
pub const HIGHEST: i32 = LOWEST + FACTORS.len() as i32 - 1;

pub struct Zoom(Mutex<i32>);

pub fn clamped(step: i32) -> i32 {
    step.clamp(LOWEST, HIGHEST)
}

pub fn factor(step: i32) -> f64 {
    FACTORS[(clamped(step) - LOWEST) as usize]
}

fn file(app: &AppHandle) -> tauri::Result<PathBuf> {
    Ok(app.path().app_config_dir()?.join("zoom"))
}

fn unreadable(error: impl std::fmt::Display) -> Option<String> {
    let detail = error.to_string();
    Some(i18n::t_fmt(
        "Yorozu could not read the saved zoom level, so it uses Actual Size: %@",
        &[Arg::from(detail.as_str())],
    ))
}

pub fn load(path: &std::path::Path) -> (i32, Option<String>) {
    match fs::read_to_string(path) {
        Ok(text) => match text.trim().parse::<i32>() {
            Ok(step) => (clamped(step), None),
            Err(error) => (0, unreadable(error)),
        },
        Err(error) if error.kind() == io::ErrorKind::NotFound => (0, None),
        Err(error) => (0, unreadable(error)),
    }
}

pub fn manage(app: &AppHandle) -> Option<String> {
    let (step, problem) = match file(app) {
        Ok(path) => load(&path),
        Err(error) => (0, unreadable(error)),
    };
    app.manage(Zoom(Mutex::new(step)));
    crate::menu::sync(app, step);
    problem
}

pub fn step(app: &AppHandle) -> i32 {
    app.try_state::<Zoom>()
        .map_or(0, |zoom| *zoom.0.lock().unwrap_or_else(|e| e.into_inner()))
}

pub fn apply(window: &WebviewWindow) -> tauri::Result<()> {
    window.set_zoom(factor(step(window.app_handle())))
}

pub fn save(path: &std::path::Path, step: i32) -> io::Result<()> {
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir)?;
    }
    fs::write(path, step.to_string())
}

pub fn change(app: &AppHandle, delta: Option<i32>) {
    let Some(zoom) = app.try_state::<Zoom>() else {
        return;
    };
    let step = {
        let mut step = zoom.0.lock().unwrap_or_else(|e| e.into_inner());
        *step = delta.map_or(0, |delta| clamped(*step + delta));
        *step
    };
    crate::menu::sync(app, step);
    for window in app.webview_windows().values() {
        if let Err(error) = apply(window) {
            let detail = error.to_string();
            crate::notice::show(
                app,
                &i18n::t_fmt(
                    "Yorozu could not change the zoom: %@",
                    &[Arg::from(detail.as_str())],
                ),
            );
        }
    }
    let saved = file(app)
        .map_err(io::Error::other)
        .and_then(|path| save(&path, step));
    if let Err(error) = saved {
        let detail = error.to_string();
        crate::notice::show(
            app,
            &i18n::t_fmt(
                "Yorozu could not save the zoom level, so it resets on the next launch: %@",
                &[Arg::from(detail.as_str())],
            ),
        );
    }
}

#[cfg(windows)]
pub fn install_alias(window: &WebviewWindow) -> tauri::Result<()> {
    use webview2_com::{
        AcceleratorKeyPressedEventHandler,
        Microsoft::Web::WebView2::Win32::{
            COREWEBVIEW2_KEY_EVENT_KIND, COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN,
        },
    };
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        GetKeyState, VIRTUAL_KEY, VK_CONTROL, VK_LMENU, VK_LWIN, VK_OEM_PLUS, VK_RMENU, VK_RWIN,
        VK_SHIFT,
    };

    let app = window.app_handle().clone();
    window.with_webview(move |webview| {
        let app_for_key = app.clone();
        let handler = AcceleratorKeyPressedEventHandler::create(Box::new(move |_, args| {
            let Some(args) = args else {
                return Ok(());
            };
            let mut key = 0;
            let mut kind = COREWEBVIEW2_KEY_EVENT_KIND::default();
            unsafe {
                args.VirtualKey(&mut key)?;
                args.KeyEventKind(&mut kind)?;
            }
            let pressed = |key: VIRTUAL_KEY| unsafe { GetKeyState(i32::from(key.0)) < 0 };
            if key != u32::from(VK_OEM_PLUS.0)
                || kind != COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN
                || !pressed(VK_CONTROL)
                || [VK_SHIFT, VK_LMENU, VK_RMENU, VK_LWIN, VK_RWIN]
                    .into_iter()
                    .any(pressed)
            {
                return Ok(());
            }
            unsafe { args.SetHandled(true)? };
            let app = app_for_key.clone();
            let _ = app_for_key.run_on_main_thread(move || {
                if step(&app) < HIGHEST {
                    change(&app, Some(1));
                }
            });
            Ok(())
        }));
        let mut token = 0;
        if let Err(error) = unsafe {
            webview
                .controller()
                .add_AcceleratorKeyPressed(&handler, &mut token)
        } {
            eprintln!("Yorozu could not register its Ctrl+= shortcut: {error}");
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn steps_match_the_mac_app() {
        assert_eq!(factor(0), 1.0);
        assert_eq!(factor(-2), 0.75);
        assert_eq!(factor(4), 2.0);
        assert_eq!((LOWEST, HIGHEST), (-2, 4));
        assert_eq!(clamped(-9), -2);
        assert_eq!(clamped(9), 4);
        assert_eq!(factor(9), 2.0);
    }

    #[test]
    fn save_reports_failures() {
        let dir = std::env::temp_dir().join(format!("yorozu-zoom-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let blocker = dir.join("file");
        fs::write(&blocker, "").unwrap();
        assert!(save(&blocker.join("zoom"), 1).is_err());
        let path = dir.join("nested").join("zoom");
        save(&path, 2).unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "2");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn load_defaults_silently_only_when_missing() {
        let dir = std::env::temp_dir().join(format!("yorozu-zoom-load-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        assert_eq!(load(&dir.join("absent")), (0, None));
        let saved = dir.join("saved");
        fs::write(&saved, "3\n").unwrap();
        assert_eq!(load(&saved), (3, None));
        fs::write(&saved, "9").unwrap();
        assert_eq!(load(&saved), (4, None));
        let malformed = dir.join("malformed");
        fs::write(&malformed, "large").unwrap();
        let (step, problem) = load(&malformed);
        assert_eq!(step, 0);
        assert!(problem
            .unwrap()
            .contains("could not read the saved zoom level"));
        let unreadable = dir.join("directory");
        fs::create_dir_all(&unreadable).unwrap();
        let (step, problem) = load(&unreadable);
        assert_eq!(step, 0);
        assert!(problem
            .unwrap()
            .contains("could not read the saved zoom level"));
        fs::remove_dir_all(dir).unwrap();
    }
}
