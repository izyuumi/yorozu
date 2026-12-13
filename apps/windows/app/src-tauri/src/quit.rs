use crate::commands::Core;
use std::{future::Future, sync::Mutex, time::Duration};
use tauri::{AppHandle, ExitRequestApi, Manager};
use tokio::time::Instant;
use yorozu_core::driver::Handle;

pub const LIMIT: Duration = Duration::from_secs(10);
const POLL: Duration = Duration::from_millis(200);

#[derive(Default)]
pub struct Guard {
    draining: bool,
    released: bool,
    reply: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Ask {
    Allow,
    Start,
    Wait,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Done {
    Exit,
    Reply,
}

impl Guard {
    pub const fn new() -> Self {
        Self {
            draining: false,
            released: false,
            reply: false,
        }
    }
    pub fn ask(&mut self, native: bool) -> Ask {
        if self.released {
            return Ask::Allow;
        }
        self.reply |= native;
        if std::mem::replace(&mut self.draining, true) {
            Ask::Wait
        } else {
            Ask::Start
        }
    }
    pub fn done(&mut self) -> Done {
        self.released = true;
        if std::mem::take(&mut self.reply) {
            Done::Reply
        } else {
            Done::Exit
        }
    }
}

static GUARD: Mutex<Guard> = Mutex::new(Guard::new());

fn ask(native: bool) -> Ask {
    GUARD.lock().unwrap_or_else(|e| e.into_inner()).ask(native)
}

fn core(app: &AppHandle) -> Option<Handle> {
    app.try_state::<Core>().and_then(|core| core.0.clone())
}

fn start(app: &AppHandle, handle: Handle) {
    let app = app.clone();
    handle.close_sends();
    tauri::async_runtime::spawn(async move {
        drain(|| handle.unsent(), LIMIT).await;
        let done = GUARD.lock().unwrap_or_else(|e| e.into_inner()).done();
        #[cfg(target_os = "macos")]
        if done == Done::Reply {
            crate::terminate::reply(&app);
            return;
        }
        let _ = done;
        app.exit(0);
    });
}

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
    let Some(handle) = core(app) else {
        return;
    };
    match ask(false) {
        Ask::Allow => {}
        Ask::Wait => api.prevent_exit(),
        Ask::Start => {
            api.prevent_exit();
            start(app, handle);
        }
    }
}

#[cfg(target_os = "macos")]
pub fn native_terminate(app: &AppHandle) -> bool {
    let Some(handle) = core(app) else {
        return false;
    };
    match ask(true) {
        Ask::Allow => false,
        Ask::Wait => true,
        Ask::Start => {
            start(app, handle);
            true
        }
    }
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

    #[test]
    fn menu_quit_drains_once_then_exits() {
        let mut guard = Guard::new();
        assert_eq!(guard.ask(false), Ask::Start);
        assert_eq!(guard.ask(false), Ask::Wait);
        assert_eq!(guard.done(), Done::Exit);
        assert_eq!(guard.ask(false), Ask::Allow);
    }

    #[test]
    fn dock_quit_drains_then_answers_the_deferred_termination() {
        let mut guard = Guard::new();
        assert_eq!(guard.ask(true), Ask::Start);
        assert_eq!(guard.done(), Done::Reply);
        assert_eq!(guard.ask(true), Ask::Allow);

        let mut guard = Guard::new();
        assert_eq!(guard.ask(false), Ask::Start);
        assert_eq!(guard.ask(true), Ask::Wait);
        assert_eq!(guard.done(), Done::Reply);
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

        let started = Instant::now();
        drain(|| async { None }, LIMIT).await;
        assert_eq!(started.elapsed(), Duration::ZERO);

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

    const CONV: &str = "aaaaaaaa-0000-4000-8000-000000000001";

    fn spawn_driver(name: &str) -> (Handle, tokio::task::JoinHandle<()>) {
        let (handle, driver) = Driver::new(
            Arc::new(SystemPlatform {
                dir: std::env::temp_dir().join(format!("yorozu-{name}-{}", std::process::id())),
            }),
            Box::new(Refuses),
            Options::default(),
            "test",
            |_| {},
        );
        (handle, tokio::spawn(driver.run()))
    }

    fn send(handle: &Handle) -> Result<(), String> {
        handle.command(Command::SendMessage {
            conv_id: CONV.into(),
            text: "hello".into(),
            drop_on_accepted: false,
        })
    }

    fn retry(handle: &Handle) -> Result<(), String> {
        handle.command(Command::RetryMessage {
            conv_id: CONV.into(),
            message_id: "bbbbbbbb-0000-4000-8000-000000000002".into(),
        })
    }

    fn resend(handle: &Handle) -> Result<(), String> {
        handle.command(Command::ResendMessage {
            conv_id: CONV.into(),
            original_message_id: "bbbbbbbb-0000-4000-8000-000000000002".into(),
            item_id: "error:bbbbbbbb-0000-4000-8000-000000000002".into(),
        })
    }

    #[tokio::test]
    async fn a_send_admitted_before_quit_is_drained() {
        let (handle, task) = spawn_driver("quit-before");
        send(&handle).unwrap();
        handle.close_sends();
        let limit = Duration::from_millis(400);
        let started = std::time::Instant::now();
        drain(|| handle.unsent(), limit).await;
        assert!(started.elapsed() >= limit, "quit did not wait for the send");
        assert_eq!(handle.unsent().await, Some(1));
        handle.command(Command::Quit).unwrap();
        task.await.unwrap();
    }

    #[tokio::test]
    async fn a_send_after_quit_starts_is_refused_not_lost() {
        let (handle, task) = spawn_driver("quit-after");
        handle.close_sends();
        let started = std::time::Instant::now();
        drain(|| handle.unsent(), LIMIT).await;
        assert!(started.elapsed() < LIMIT);
        let refused = send(&handle).unwrap_err();
        assert_eq!(retry(&handle).unwrap_err(), refused);
        assert_eq!(resend(&handle).unwrap_err(), refused);
        assert_eq!(handle.unsent().await, Some(0));
        handle.command(Command::Quit).unwrap();
        task.await.unwrap();
    }
}
