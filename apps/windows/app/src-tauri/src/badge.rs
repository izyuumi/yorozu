use std::sync::Mutex;

static SHOWN: Mutex<u32> = Mutex::new(0);

pub fn label(total: u32) -> Option<String> {
    (total > 0).then(|| total.to_string())
}

pub fn show<E>(total: u32, set: impl FnOnce(Option<String>) -> Result<(), E>) -> Result<(), E> {
    let mut shown = SHOWN.lock().unwrap_or_else(|e| e.into_inner());
    if *shown == total {
        return Ok(());
    }
    set(label(total))?;
    *shown = total;
    Ok(())
}

#[cfg(target_os = "macos")]
pub fn update(app: &tauri::AppHandle, total: u32) {
    use tauri::Manager;
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    if let Err(error) = show(total, |label| window.set_badge_label(label)) {
        eprintln!("Yorozu could not update the Dock badge: {error}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn badge_clears_at_zero() {
        assert_eq!(label(0), None);
        assert_eq!(label(1).as_deref(), Some("1"));
        assert_eq!(label(42).as_deref(), Some("42"));
    }

    #[test]
    fn caches_only_after_the_update_succeeds() {
        assert_eq!(
            show(3, |_| Err("dock unavailable")),
            Err("dock unavailable")
        );
        let mut seen = None;
        assert_eq!(
            show(3, |label| {
                seen = label;
                Ok::<_, ()>(())
            }),
            Ok(())
        );
        assert_eq!(seen.as_deref(), Some("3"));
        assert_eq!(show(3, |_| Err("not called")), Ok(()));
        let mut cleared = Some(String::new());
        assert_eq!(
            show(0, |label| {
                cleared = label;
                Ok::<_, ()>(())
            }),
            Ok(())
        );
        assert_eq!(cleared, None);
    }
}
