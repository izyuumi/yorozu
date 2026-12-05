use crate::commands::Core;
use std::sync::atomic::{AtomicU32, Ordering};
use tauri::{AppHandle, Manager};

static SHOWN: AtomicU32 = AtomicU32::new(0);

pub fn label(total: u32) -> Option<String> {
    (total > 0).then(|| total.to_string())
}

pub fn update(app: &AppHandle) {
    let Some(total) = app
        .try_state::<Core>()
        .and_then(|core| core.0.as_ref().map(|handle| handle.snapshot().unread))
    else {
        return;
    };
    if SHOWN.swap(total, Ordering::SeqCst) == total {
        return;
    }
    if cfg!(not(windows)) {
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.set_badge_label(label(total));
        }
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
}
