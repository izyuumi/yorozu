use crate::commands::Core;
use std::{
    future::Future,
    sync::atomic::{AtomicBool, Ordering},
    time::Duration,
};
use tauri::{AppHandle, ExitRequestApi, Manager};
use tokio::time::Instant;

pub const LIMIT: Duration = Duration::from_secs(10);
const POLL: Duration = Duration::from_millis(200);
static DRAINING: AtomicBool = AtomicBool::new(false);
static RELEASED: AtomicBool = AtomicBool::new(false);

pub fn keep_waiting(unsent: usize, waited: Duration, limit: Duration) -> bool {
    unsent > 0 && waited < limit
}

pub async fn drain<F, Fut>(mut unsent: F, limit: Duration)
where
    F: FnMut() -> Fut,
    Fut: Future<Output = Option<usize>>,
{
    let started = Instant::now();
    let deadline = started + limit;
    loop {
        let Ok(Some(count)) = tokio::time::timeout_at(deadline, unsent()).await else {
            return;
        };
        if !keep_waiting(count, started.elapsed(), limit) {
            return;
        }
        tokio::time::sleep_until(deadline.min(Instant::now() + POLL)).await;
    }
}

pub fn exit_requested(app: &AppHandle, api: &ExitRequestApi) {
    if RELEASED.load(Ordering::SeqCst) {
        return;
    }
    let Some(handle) = app.try_state::<Core>().and_then(|core| core.0.clone()) else {
        return;
    };
    api.prevent_exit();
    if DRAINING.swap(true, Ordering::SeqCst) {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        drain(|| handle.unsent(), LIMIT).await;
        RELEASED.store(true, Ordering::SeqCst);
        app.exit(0);
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use yorozu_core::{
        driver::{Command, Driver, Options},
        platform::SystemPlatform,
        store::Protector,
    };

    #[test]
    fn waits_only_for_unsent_messages_and_at_most_ten_seconds() {
        assert!(!keep_waiting(0, Duration::ZERO, LIMIT));
        assert!(keep_waiting(1, Duration::ZERO, LIMIT));
        assert!(keep_waiting(3, Duration::from_millis(9_999), LIMIT));
        assert!(!keep_waiting(3, Duration::from_secs(10), LIMIT));
        assert!(!keep_waiting(3, Duration::from_secs(60), LIMIT));
        assert!(!keep_waiting(0, Duration::from_secs(5), LIMIT));
    }

    struct Refuses;
    impl Protector for Refuses {
        fn protect(&self, _: &[u8]) -> std::io::Result<Vec<u8>> {
            Err(std::io::Error::other("no store in this test"))
        }
        fn unprotect(&self, _: &[u8]) -> std::io::Result<Vec<u8>> {
            Err(std::io::Error::other("no store in this test"))
        }
    }

    #[tokio::test(start_paused = true)]
    async fn drain_stops_at_zero_or_at_the_limit() {
        let started = Instant::now();
        drain(|| async { Some(0) }, LIMIT).await;
        assert_eq!(started.elapsed(), Duration::ZERO);

        let started = Instant::now();
        drain(|| async { Some(1) }, LIMIT).await;
        assert_eq!(started.elapsed(), LIMIT);

        let started = Instant::now();
        drain(std::future::pending, LIMIT).await;
        assert_eq!(started.elapsed(), LIMIT);

        let mut left = 3;
        let started = Instant::now();
        drain(
            || {
                left -= 1;
                async move { Some(left) }
            },
            LIMIT,
        )
        .await;
        assert_eq!(started.elapsed(), POLL * 2);
    }

    #[tokio::test]
    async fn quit_right_after_send_waits_for_that_send() {
        let (handle, driver) = Driver::new(
            Arc::new(SystemPlatform {
                dir: std::env::temp_dir().join(format!("yorozu-quit-{}", std::process::id())),
            }),
            Box::new(Refuses),
            Options::default(),
            "test",
            |_| {},
        );
        let task = tokio::spawn(driver.run());
        handle
            .command(Command::SendMessage {
                conv_id: "aaaaaaaa-0000-4000-8000-000000000001".into(),
                text: "hello".into(),
                drop_on_accepted: false,
            })
            .unwrap();
        let limit = Duration::from_millis(400);
        let started = std::time::Instant::now();
        drain(|| handle.unsent(), limit).await;
        assert!(started.elapsed() >= limit, "quit did not wait for the send");
        handle.command(Command::Quit).unwrap();
        task.await.unwrap();
    }
}
