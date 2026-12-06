use super::*;
use crate::platform::Platform;
use serde::Deserialize;
use std::{
    future::Future,
    path::{Path, PathBuf},
    pin::Pin,
    sync::atomic::{AtomicU64, Ordering},
};

const TRACES: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../../testdata/chat-turn");
const TICK_MS: u64 = 1_000;
const DELIVERY_TIMEOUT: Duration = Duration::from_secs(60);
const SID: [u8; 8] = [7; 8];
const TO_HOST: [u8; 32] = [0x61; 32];
const TO_CLIENT: [u8; 32] = [0x62; 32];
const DESKTOP_FOCUS_STEPS: [&str; 2] = ["background", "foreground"];
const DESKTOP_ROWS_OUTSIDE_THE_TRANSCRIPT: [&str; 1] = ["tools"];
const DESKTOP_HAS_NO_TRANSCRIPT_CACHE: &str =
    "transcript not asserted between a relaunch and its first history page";

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Trace {
    version: u32,
    id: String,
    #[serde(rename = "title")]
    _title: String,
    #[serde(rename = "proves")]
    _proves: String,
    #[serde(default, rename = "bug")]
    _bug: Option<String>,
    optional_steps: Vec<String>,
    start: Start,
    steps: Vec<Step>,
    end: End,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Start {
    clock_ms: u64,
    conv_id: String,
    peer_info: Value,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct End {
    state: Seen,
    then_advance_ms: u64,
}

#[derive(Deserialize)]
#[serde(
    tag = "op",
    rename_all = "lowercase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Step {
    Wire {
        event: Value,
        #[serde(default)]
        note: Option<String>,
    },
    Send {
        message: ChatMessage,
    },
    Disconnect {
        #[serde(default, rename = "note")]
        _note: Option<String>,
    },
    Connect {
        peer_info: Value,
        #[serde(default, rename = "note")]
        _note: Option<String>,
    },
    Background {
        #[serde(default, rename = "note")]
        _note: Option<String>,
    },
    Foreground {
        #[serde(default, rename = "note")]
        _note: Option<String>,
    },
    Relaunch {
        #[serde(default, rename = "note")]
        _note: Option<String>,
    },
    Advance {
        ms: u64,
    },
    Expect {
        invariant: bool,
        state: Seen,
        why: String,
    },
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Seen {
    #[serde(default)]
    typing: Option<bool>,
    #[serde(default)]
    stalled: Option<bool>,
    #[serde(default)]
    transcript: Option<Vec<Row>>,
}

#[derive(Deserialize, Debug, PartialEq, Eq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Row {
    kind: String,
    #[serde(default)]
    id: Option<String>,
    #[serde(default)]
    text: Option<String>,
    #[serde(default)]
    message_id: Option<String>,
}

struct Plain;
impl Protector for Plain {
    fn protect(&self, data: &[u8]) -> std::io::Result<Vec<u8>> {
        Ok(data.to_vec())
    }
    fn unprotect(&self, data: &[u8]) -> std::io::Result<Vec<u8>> {
        Ok(data.to_vec())
    }
}

struct Clock {
    dir: PathBuf,
    now: AtomicU64,
}
impl Platform for Clock {
    fn now_ms(&self) -> u64 {
        self.now.load(Ordering::Relaxed)
    }
    fn random_bytes(&self, bytes: &mut [u8]) {
        bytes.fill(9);
    }
    fn computer_name(&self) -> String {
        "test".into()
    }
    fn data_dir(&self) -> PathBuf {
        self.dir.clone()
    }
    fn sleep(&self, _: Duration) -> Pin<Box<dyn Future<Output = ()> + Send>> {
        Box::pin(std::future::pending())
    }
    fn interfaces(&self) -> Vec<crate::direct::LocalInterface> {
        Vec::new()
    }
    fn network_kind(&self) -> &'static str {
        "wifi"
    }
}

struct Replay {
    clock: Arc<Clock>,
    handle: Handle,
    driver: Driver,
    host: Option<Session>,
    conv_id: String,
    next_tick: u64,
    cache_gap: bool,
    reported: Vec<String>,
}

fn paired_record() -> Pairing {
    let link = crate::link::Link::parse(&format!(
        "yorozu://pair?v=3&relay=ws://127.0.0.1:9&key={}&token=AAAA&room={}&secret=AAAA",
        b64([0x44; 32]),
        b64([0x55; 32]),
    ))
    .unwrap();
    let mut record = Pairing::new(&link, [3; 32], [4; 32]);
    record.standing = Standing::Known;
    record.token = None;
    record.secret = None;
    record.paired_at = Some(100);
    record.pq = true;
    record
}

fn boot(clock: &Arc<Clock>) -> (Handle, Driver) {
    let (handle, mut driver) = Driver::new(
        clock.clone(),
        Box::new(Plain),
        Options {
            fast: false,
            direct_enabled: false,
        },
        "test",
        |_| {},
    );
    driver.race.browse = Box::new(|_, _| None);
    driver.launch();
    assert_eq!(driver.pairing, pairing::State::Paired);
    driver.conn_event(EventKind::Stop, None);
    (handle, driver)
}

fn shut(driver: &mut Driver) {
    driver.close();
    for (_, task) in driver.timers.drain() {
        task.abort();
    }
}

impl Replay {
    fn start(dir: &Path, trace: &Trace) -> Result<Self, String> {
        let clock = Arc::new(Clock {
            dir: dir.to_path_buf(),
            now: AtomicU64::new(trace.start.clock_ms),
        });
        FileStore::new(dir.to_path_buf(), Box::new(Plain))
            .save(&paired_record())
            .map_err(|e| e.to_string())?;
        let (handle, driver) = boot(&clock);
        let mut replay = Self {
            next_tick: trace.start.clock_ms + TICK_MS,
            clock,
            handle,
            driver,
            host: None,
            conv_id: trace.start.conv_id.clone(),
            cache_gap: false,
            reported: Vec::new(),
        };
        replay
            .driver
            .sync_event(sync::Event::New(replay.conv_id.clone()));
        replay.driver.focus(true);
        replay.connect(&trace.start.peer_info)?;
        replay.sealed(&json!({"kind":"conv_list","data":{"conversations":[]}}))?;
        replay.sealed(
            &json!({"kind":"history","data":{"convId":replay.conv_id,"items":[],"more":false}}),
        )?;
        replay.driver.publish();
        let open = replay.open()?;
        if !open.items.is_empty() || open.typing {
            return Err("the start state is not an empty, quiet conversation".into());
        }
        Ok(replay)
    }

    fn open(&self) -> Result<crate::OpenConv, String> {
        self.handle
            .snapshot()
            .open
            .filter(|o| o.conv_id == self.conv_id)
            .ok_or_else(|| "the conversation is not on screen".to_owned())
    }

    fn connect(&mut self, peer_info: &Value) -> Result<(), String> {
        self.driver.session = Some(Session::new(SID, TO_HOST, TO_CLIENT));
        self.host = Some(Session::new(SID, TO_CLIENT, TO_HOST));
        drop(self.driver.outgoing.open());
        self.driver.conn.state = State::Handshaking { keys: true };
        self.sealed(peer_info)?;
        if self.driver.conn.state != State::Open {
            return Err(format!(
                "peer_info left the connection {}",
                self.driver.conn.state.name()
            ));
        }
        Ok(())
    }

    fn sealed(&mut self, event: &Value) -> Result<(), String> {
        let frame = self
            .host
            .as_mut()
            .and_then(|host| host.seal(event.to_string().as_bytes()))
            .ok_or("a wire step arrived without a session")?;
        let before = self.driver.session.as_ref().and_then(|s| s.last_received);
        let generation = self.driver.conn.socket_generation;
        self.driver
            .relay(json!({"type":"frame","payload":frame.encode()}), generation);
        let after = self.driver.session.as_ref().and_then(|s| s.last_received);
        if self.driver.session.is_some() && after == before {
            return Err(format!("the core did not open the frame of {event}"));
        }
        Ok(())
    }

    fn decoded(&mut self, event: &Value) -> Result<(), String> {
        let envelope =
            Envelope::from_value(event).ok_or_else(|| format!("the core cannot decode {event}"))?;
        self.driver.conn_event(
            EventKind::RelayFrame {
                flow_bytes: None,
                payload: Payload::Box(envelope),
            },
            None,
        );
        Ok(())
    }

    fn send(&mut self, message: &ChatMessage) -> Result<(), String> {
        self.driver
            .outbox_event(outbox::Event::Send(message.clone()));
        let sig = self
            .driver
            .outbox
            .rows
            .iter()
            .find(|r| r.message.message_id == message.message_id)
            .and_then(|r| r.sig.clone())
            .ok_or("the message was not framed for the relay")?;
        let generation = self.driver.conn.socket_generation;
        self.driver
            .relay(json!({"type":"accepted","sig":sig}), generation);
        Ok(())
    }

    fn relaunch(&mut self) {
        shut(&mut self.driver);
        let (handle, driver) = boot(&self.clock);
        self.handle = handle;
        self.driver = driver;
        self.host = None;
        self.next_tick = self.clock.now_ms() + TICK_MS;
        self.driver
            .sync_event(sync::Event::Open(Some(self.conv_id.clone())));
        self.driver.focus(true);
        self.cache_gap = true;
    }

    fn advance(&mut self, ms: u64, hold: Option<&Seen>) -> Result<(), String> {
        let target = self.clock.now_ms() + ms;
        while self.next_tick <= target {
            self.clock.now.store(self.next_tick, Ordering::Relaxed);
            self.next_tick += TICK_MS;
            self.driver.tick(DELIVERY_TIMEOUT);
            if let Some(state) = hold {
                self.check(state)?;
            }
        }
        self.clock.now.store(target, Ordering::Relaxed);
        Ok(())
    }

    fn step(&mut self, trace: &Trace, step: &Step) -> Result<(), String> {
        match step {
            Step::Wire { event, note } => {
                let injected = note
                    .as_deref()
                    .is_some_and(|n| n.starts_with("injected decoded event"));
                if injected {
                    self.decoded(event)?;
                } else {
                    self.sealed(event)?;
                }
                if event["kind"] == "history" {
                    self.cache_gap = false;
                }
            }
            Step::Send { message } => self.send(message)?,
            Step::Disconnect { .. } => {
                let generation = self.driver.conn.socket_generation;
                self.driver.conn_event(EventKind::Error, Some(generation));
                self.host = None;
                if self.driver.session.is_some() || self.driver.conn.state == State::Open {
                    return Err("the session survived a disconnect".into());
                }
            }
            Step::Connect { peer_info, .. } => self.connect(peer_info)?,
            Step::Background { .. } | Step::Foreground { .. } => {
                let (op, focused) = match step {
                    Step::Background { .. } => ("background", false),
                    _ => ("foreground", true),
                };
                if !trace.optional_steps.iter().any(|o| o == op)
                    || !DESKTOP_FOCUS_STEPS.contains(&op)
                {
                    return Err(format!("{op} is not optional in this trace"));
                }
                self.report(format!("{op} replayed as window focus {focused}"));
                self.driver.focus(focused);
            }
            Step::Relaunch { .. } => self.relaunch(),
            Step::Advance { ms } => self.advance(*ms, None)?,
            Step::Expect {
                invariant,
                state,
                why,
            } => {
                if !invariant {
                    return Err("no accepted-limit checkpoint is listed for the desktop".into());
                }
                self.driver.publish();
                self.check(state).map_err(|e| format!("{e} ({why})"))?;
            }
        }
        self.driver.publish();
        Ok(())
    }

    fn report(&mut self, line: String) {
        if !self.reported.contains(&line) {
            self.reported.push(line);
        }
    }

    fn check(&mut self, want: &Seen) -> Result<(), String> {
        let open = self.open()?;
        if want.typing.is_some_and(|typing| typing != open.typing) {
            return Err(format!("typing is {}", open.typing));
        }
        if want.stalled.is_some_and(|stalled| stalled != open.stalled) {
            return Err(format!("stalled is {}", open.stalled));
        }
        let Some(transcript) = &want.transcript else {
            return Ok(());
        };
        if self.cache_gap {
            self.report(DESKTOP_HAS_NO_TRANSCRIPT_CACHE.into());
            return Ok(());
        }
        let mut rows = Vec::new();
        for item in &open.items {
            match item.kind.as_str() {
                "user" | "agent" => rows.push(Row {
                    kind: item.kind.clone(),
                    id: Some(item.id.clone()),
                    text: Some(item.text.clone()),
                    message_id: None,
                }),
                "error" => rows.push(Row {
                    kind: "error".into(),
                    id: None,
                    text: None,
                    message_id: item.failure.as_ref().map(|f| f.original_message_id.clone()),
                }),
                kind if DESKTOP_ROWS_OUTSIDE_THE_TRANSCRIPT.contains(&kind) => {
                    self.report(format!(
                        "{kind} rows are shown on the desktop and not compared"
                    ));
                }
                kind => return Err(format!("unexpected {kind} row")),
            }
        }
        if rows != *transcript {
            return Err(format!("transcript is {rows:?}, want {transcript:?}"));
        }
        Ok(())
    }
}

fn replay(path: &Path) -> Result<Vec<String>, String> {
    let bytes = std::fs::read(path).map_err(|e| e.to_string())?;
    let trace: Trace = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
    if trace.version != 1 {
        return Err(format!("unknown version {}", trace.version));
    }
    if path.file_stem().and_then(|s| s.to_str()) != Some(trace.id.as_str()) {
        return Err(format!("id {} does not match the file name", trace.id));
    }
    if let Some(op) = trace
        .optional_steps
        .iter()
        .find(|op| !DESKTOP_FOCUS_STEPS.contains(&op.as_str()))
    {
        return Err(format!("unknown optional step {op}"));
    }
    let dir = std::env::temp_dir().join(format!("yorozu-chat-turn-{}", uuid::Uuid::new_v4()));
    let result = (|| {
        let mut replay = Replay::start(&dir, &trace)?;
        let run = (|| {
            for (index, step) in trace.steps.iter().enumerate() {
                replay
                    .step(&trace, step)
                    .map_err(|e| format!("step {index}: {e}"))?;
            }
            replay
                .check(&trace.end.state)
                .map_err(|e| format!("end state: {e}"))?;
            replay
                .advance(trace.end.then_advance_ms, Some(&trace.end.state))
                .map_err(|e| format!("quiet period: {e}"))?;
            replay.driver.tick(DELIVERY_TIMEOUT);
            replay.driver.publish();
            replay
                .check(&trace.end.state)
                .map_err(|e| format!("after the quiet period: {e}"))
        })();
        shut(&mut replay.driver);
        run.map(|()| replay.reported)
    })();
    let _ = std::fs::remove_dir_all(&dir);
    result
}

#[tokio::test]
async fn every_shared_chat_turn_trace_reaches_its_end_state() {
    let mut paths: Vec<PathBuf> = std::fs::read_dir(TRACES)
        .expect("testdata/chat-turn is readable")
        .map(|entry| entry.expect("read chat-turn directory entry").path())
        .filter(|path| path.extension().is_some_and(|e| e == "json"))
        .collect();
    paths.sort();
    assert!(!paths.is_empty(), "no trace found in {TRACES}");
    let mut failures = Vec::new();
    for path in &paths {
        let name = path.file_name().unwrap_or_default().to_string_lossy();
        match replay(path) {
            Ok(reported) => {
                println!("ok {name}");
                for line in reported {
                    println!("   desktop: {line}");
                }
            }
            Err(error) => {
                println!("FAIL {name}: {error}");
                failures.push(format!("{name}: {error}"));
            }
        }
    }
    assert!(
        failures.is_empty(),
        "{} of {} traces failed:\n{}",
        failures.len(),
        paths.len(),
        failures.join("\n")
    );
}

const CHAT: &str = "00000000-0000-4000-8000-00000000c001";

fn wire(driver: &mut Driver, event: Value) {
    let envelope = Envelope::from_value(&event).expect("the core decodes the event");
    driver.execute(Effect::Chat(envelope));
    driver.publish();
}

fn row(kind: &str, seq: u64) -> Value {
    let id = format!("00000000-0000-4000-8000-0000000000a{seq}");
    json!({"kind":kind,"id":id,"seq":seq,"ts":seq,"text":"text"})
}

fn history(items: &[Value]) -> Value {
    json!({"kind":"history","data":{"convId":CHAT,"items":items,"more":false}})
}

fn typing() -> Value {
    json!({"kind":"typing","data":{"convId":CHAT,"active":true}})
}

fn listed(driver: &mut Driver) {
    driver.sync_event(sync::Event::SessionOpened);
    wire(
        driver,
        json!({"kind":"conv_list","data":{"conversations":[]}}),
    );
}

fn on_screen(handle: &Handle) -> crate::OpenConv {
    handle
        .snapshot()
        .open
        .expect("the conversation is on screen")
}

fn kinds(handle: &Handle) -> Vec<String> {
    on_screen(handle)
        .items
        .into_iter()
        .map(|i| i.kind)
        .collect()
}

fn confirmed_empty_chat() -> (Handle, Driver) {
    empty_chat(|_| {})
}

fn empty_chat(notify: impl Fn(Notification) + Send + Sync + 'static) -> (Handle, Driver) {
    let clock = Arc::new(Clock {
        dir: std::env::temp_dir().join(format!("yorozu-chat-turn-{}", uuid::Uuid::new_v4())),
        now: AtomicU64::new(1_000),
    });
    let (handle, mut driver) = Driver::new(
        clock,
        Box::new(Plain),
        Options {
            fast: false,
            direct_enabled: false,
        },
        "test",
        notify,
    );
    driver.focus(true);
    driver.sync_event(sync::Event::New(CHAT.into()));
    listed(&mut driver);
    wire(&mut driver, history(&[]));
    let open = on_screen(&handle);
    assert!(open.items.is_empty() && !open.fresh && !open.typing);
    (handle, driver)
}

#[tokio::test]
async fn an_accepted_page_with_a_new_reply_before_a_follow_up_ends_typing() {
    let (handle, mut driver) = confirmed_empty_chat();
    wire(&mut driver, typing());
    assert!(on_screen(&handle).typing);
    listed(&mut driver);
    assert!(on_screen(&handle).typing);
    wire(&mut driver, history(&[row("agent", 1), row("user", 2)]));
    assert_eq!(kinds(&handle), ["agent", "user"]);
    assert!(!on_screen(&handle).typing);
}

#[tokio::test]
async fn a_requested_page_with_a_new_reply_below_the_shown_rows_ends_typing() {
    let (handle, mut driver) = confirmed_empty_chat();
    listed(&mut driver);
    wire(&mut driver, history(&[row("user", 2)]));
    assert_eq!(kinds(&handle), ["user"]);
    wire(&mut driver, typing());
    assert!(on_screen(&handle).typing);
    listed(&mut driver);
    wire(&mut driver, history(&[row("agent", 1), row("user", 2)]));
    assert_eq!(kinds(&handle), ["agent", "user"]);
    assert!(!on_screen(&handle).typing);
}

#[tokio::test]
async fn a_page_the_core_discards_leaves_typing_up() {
    let (handle, mut driver) = confirmed_empty_chat();
    wire(&mut driver, typing());
    let page = history(&[row("agent", 1)]);
    let mut unasked = page.clone();
    unasked["data"]["before"] = json!(5);
    wire(&mut driver, unasked);
    assert!(kinds(&handle).is_empty());
    assert!(on_screen(&handle).typing);
    listed(&mut driver);
    wire(&mut driver, page);
    assert_eq!(kinds(&handle), ["agent"]);
    assert!(!on_screen(&handle).typing);
}

#[tokio::test]
async fn an_error_only_chat_stays_confirmed_across_session_loss() {
    let (handle, mut driver) = confirmed_empty_chat();
    wire(
        &mut driver,
        json!({"kind":"error","data":{"code":"run_failed","message":"no answer","convId":CHAT,"messageId":"00000000-0000-4000-8000-0000000000a1"}}),
    );
    assert_eq!(kinds(&handle), ["error"]);
    driver.on_session_lost();
    driver.publish();
    assert_eq!(kinds(&handle), ["error"]);
    let open = on_screen(&handle);
    assert!(!open.fresh && !open.older_more);
}

fn reply(text: &str) -> Value {
    let id = "00000000-0000-4000-8000-0000000000b1";
    json!({"kind":"reply","data":{"convId":CHAT,"messageId":id,"text":text,"ts":5}})
}

fn update(deleted: bool) -> Value {
    json!({"kind":"conv_update","data":{"convId":CHAT,"updatedAt":1,"deleted":deleted}})
}

#[tokio::test]
async fn a_repeated_reply_of_an_erased_chat_notifies_nothing_and_changes_no_state() {
    let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
    let sink = seen.clone();
    let (handle, mut driver) = empty_chat(move |n| sink.lock().unwrap().push(n));
    wire(&mut driver, reply("secret"));
    assert_eq!(kinds(&handle), ["agent"]);
    wire(&mut driver, update(true));
    assert!(handle.snapshot().open.is_none());
    driver.focus(false);
    driver.publish();
    let unread = handle.snapshot().unread;
    seen.lock().unwrap().clear();
    wire(&mut driver, reply("secret"));
    let told = seen.lock().unwrap().clone();
    assert!(!told.iter().any(|n| matches!(n, Notification::Reply { .. })));
    assert!(!told
        .iter()
        .any(|n| matches!(n, Notification::Chat(v) if v["ev"] == "reply")));
    assert!(!format!("{told:?}").contains("secret"));
    assert_eq!(handle.snapshot().unread, unread);
    wire(&mut driver, update(false));
    driver.focus(true);
    driver.sync_event(sync::Event::Open(Some(CHAT.into())));
    wire(&mut driver, typing());
    assert!(on_screen(&handle).typing);
    wire(&mut driver, reply("secret"));
    let open = on_screen(&handle);
    assert!(open.typing);
    assert_eq!(open.items.len(), 0);
}

#[tokio::test]
async fn a_chat_erased_by_a_list_and_brought_back_shows_no_failure_of_the_erased_one() {
    let (handle, mut driver) = confirmed_empty_chat();
    wire(
        &mut driver,
        json!({"kind":"error","data":{"code":"run_failed","message":"no answer","convId":CHAT,"messageId":"00000000-0000-4000-8000-0000000000a1"}}),
    );
    assert_eq!(kinds(&handle), ["error"]);
    driver.on_session_lost();
    driver.sync_event(sync::Event::SessionOpened);
    wire(
        &mut driver,
        json!({"kind":"conv_list","data":{"conversations":[{"convId":CHAT,"updatedAt":1,"deleted":true}]}}),
    );
    assert!(handle.snapshot().open.is_none());
    wire(&mut driver, update(false));
    driver.sync_event(sync::Event::Open(Some(CHAT.into())));
    driver.publish();
    assert_eq!(kinds(&handle).len(), 0);
}
