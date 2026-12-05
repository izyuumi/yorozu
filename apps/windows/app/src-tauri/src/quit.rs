use crate::commands::Core;
use std::{
    sync::atomic::{AtomicBool, Ordering},
    time::{Duration, Instant},
};
use tauri::{AppHandle, ExitRequestApi, Manager};

pub const LIMIT: Duration = Duration::from_secs(10);
static DRAINING: AtomicBool = AtomicBool::new(false);
static RELEASED: AtomicBool = AtomicBool::new(false);

pub fn keep_waiting(unsent: usize, waited: Duration) -> bool {
    unsent > 0 && waited < LIMIT
}

fn unsent(app: &AppHandle) -> usize {
    app.try_state::<Core>()
        .and_then(|core| core.0.as_ref().map(|handle| handle.snapshot().unsent))
        .unwrap_or(0)
}

pub fn exit_requested(app: &AppHandle, api: &ExitRequestApi) {
    if RELEASED.load(Ordering::SeqCst) || !keep_waiting(unsent(app), Duration::ZERO) {
        return;
    }
    api.prevent_exit();
    if DRAINING.swap(true, Ordering::SeqCst) {
        return;
    }
    let app = app.clone();
    std::thread::spawn(move || {
        let started = Instant::now();
        while keep_waiting(unsent(&app), started.elapsed()) {
            std::thread::sleep(Duration::from_millis(200));
        }
        RELEASED.store(true, Ordering::SeqCst);
        app.exit(0);
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn waits_only_for_unsent_messages_and_at_most_ten_seconds() {
        assert!(!keep_waiting(0, Duration::ZERO));
        assert!(keep_waiting(1, Duration::ZERO));
        assert!(keep_waiting(3, Duration::from_millis(9_999)));
        assert!(!keep_waiting(3, Duration::from_secs(10)));
        assert!(!keep_waiting(3, Duration::from_secs(60)));
        assert!(!keep_waiting(0, Duration::from_secs(5)));
    }
}
