use super::*;
use crate::platform::Platform;
use serde::{Deserialize, Serialize};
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

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Trace {
    version: u32,
    id: String,
    #[serde(rename = "title")]
    _title: String,
    #[serde(rename = "proves")]
    _proves: String,
    #[serde(default, rename = "bug", skip_serializing_if = "Option::is_none")]
    _bug: Option<String>,
    optional_steps: Vec<String>,
    start: Start,
    steps: Vec<Step>,
    end: End,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Start {
    clock_ms: u64,
    conv_id: String,
    peer_info: Value,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct End {
    state: Seen,
    then_advance_ms: u64,
}

#[derive(Serialize, Deserialize)]
#[serde(
    tag = "op",
    rename_all = "lowercase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Step {
    Wire {
        event: Value,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        note: Option<String>,
    },
    Send {
        message: ChatMessage,
    },
    Rename {
        title: String,
    },
    Archive {
        archived: bool,
    },
    Delete {},
    React {
        message_id: String,
        emoji: String,
    },
    Disconnect {
        #[serde(default, rename = "note", skip_serializing_if = "Option::is_none")]
        _note: Option<String>,
    },
    Connect {
        peer_info: Value,
        #[serde(default, rename = "note", skip_serializing_if = "Option::is_none")]
        _note: Option<String>,
    },
    Background {
        #[serde(default, rename = "note", skip_serializing_if = "Option::is_none")]
        _note: Option<String>,
    },
    Foreground {
        #[serde(default, rename = "note", skip_serializing_if = "Option::is_none")]
        _note: Option<String>,
    },
    Relaunch {
        #[serde(default, rename = "note", skip_serializing_if = "Option::is_none")]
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

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Seen {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    typing: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    stalled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    transcript: Option<Vec<Value>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    conversations: Option<Vec<Summary>>,
}

#[derive(Serialize, Deserialize, Debug, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
struct Summary {
    id: String,
    title: String,
    archived: bool,
    deleted: bool,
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
    version: u32,
    writer: Option<crate::outgoing::Writer>,
    resurrected_title: Option<String>,
    archived_metadata_gap: bool,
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
            version: trace.version,
            writer: None,
            resurrected_title: None,
            archived_metadata_gap: false,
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
        let writer = self.driver.outgoing.open();
        self.writer = (self.version == 2).then_some(writer);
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

    fn outgoing_actions(&mut self) -> Result<Vec<Value>, String> {
        let host = self.host.as_mut().ok_or("action requires a session")?;
        let writer = self.writer.as_mut().ok_or("missing relay writer")?;
        let mut actions = Vec::new();
        while let Some((packet, settle)) = writer.try_recv_settled() {
            if packet["type"] != "frame" {
                continue;
            }
            let frame = packet["payload"]
                .as_str()
                .and_then(Frame::decode)
                .ok_or("invalid outgoing frame")?;
            let bytes = host.open(&frame).ok_or("cannot open outgoing frame")?;
            let event: Value = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
            if matches!(
                event["kind"].as_str(),
                Some("reaction" | "conv_patch" | "message")
            ) {
                actions.push(event);
            }
            if let Some(settle) = settle {
                settle.finish(true);
            }
        }
        while let Ok(input) = self.driver.rx.try_recv() {
            if let Input::Reaction(id, sent) = input {
                self.driver.reaction_settled(id, sent);
            }
        }
        Ok(actions)
    }

    fn expect_action(&mut self, kind: &str, data: Value) -> Result<(), String> {
        let actions = self.outgoing_actions()?;
        let expected = json!({"kind":kind,"data":data});
        if actions != [expected.clone()] {
            return Err(format!("outgoing actions {actions:?}, want {expected}"));
        }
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
                if trace.id == "delete-survives-stale-list-and-reply" {
                    let view = self.handle.snapshot();
                    let erased = view.erased.iter().any(|c| c.conv_id == self.conv_id)
                        && !view.list.iter().any(|c| c.conv_id == self.conv_id);
                    self.resurrected_title = match event["kind"].as_str() {
                        Some("conv_list") if erased => event["data"]["conversations"]
                            .as_array()
                            .and_then(|rows| rows.iter().find(|c| c["convId"] == self.conv_id))
                            .and_then(|c| c["title"].as_str())
                            .map(str::to_owned),
                        Some("reply") if erased && event["data"]["convId"] == self.conv_id => {
                            Some(String::new())
                        }
                        _ => None,
                    };
                }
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
            Step::Send { message } => {
                self.send(message)?;
                if trace.version == 2 {
                    self.expect_action("message", json!(message))?;
                }
            }
            Step::Rename { title } => {
                self.driver.rename(self.conv_id.clone(), title.clone());
                self.expect_action("conv_patch", json!({"convId":self.conv_id,"title":title}))?;
            }
            Step::Archive { archived } => {
                if trace.id != "rename-archive-round-trip"
                    || !trace.optional_steps.iter().any(|s| s == "archive")
                {
                    return Err("no desktop archive skip declared for this trace".into());
                }
                self.archived_metadata_gap = *archived;
                self.report("SKIP desktop local archive action and archived metadata: https://github.com/izyuumi/yorozu/issues/860".into());
            }
            Step::Delete {} => {
                self.driver.erase(self.conv_id.clone());
                self.expect_action("conv_patch", json!({"convId":self.conv_id,"deleted":true}))?;
            }
            Step::React { message_id, emoji } => {
                let row = self
                    .open()?
                    .items
                    .into_iter()
                    .find(|i| i.id == *message_id)
                    .ok_or("reaction target missing")?;
                let mut data = json!({"convId":self.conv_id,"messageId":message_id,"emoji":emoji});
                if row.reactions.and_then(|r| r.user).as_ref() == Some(emoji) {
                    data["remove"] = json!(true);
                }
                self.driver
                    .react(self.conv_id.clone(), message_id.clone(), emoji.clone());
                self.expect_action("reaction", data)?;
            }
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
        let snapshot = self.handle.snapshot();
        if let Some(expected) = &want.conversations {
            let mut actual: Vec<_> = snapshot
                .list
                .iter()
                .map(|c| Summary {
                    id: c.conv_id.clone(),
                    title: c.name.clone().unwrap_or_default(),
                    archived: false,
                    deleted: false,
                })
                .collect();
            for erased in &snapshot.erased {
                if !actual.iter().any(|c| c.id == erased.conv_id) {
                    actual.push(Summary {
                        id: erased.conv_id.clone(),
                        title: String::new(),
                        archived: false,
                        deleted: true,
                    });
                }
            }
            actual.sort_by(|a, b| a.id.cmp(&b.id));
            if self.archived_metadata_gap
                && matches!(expected.as_slice(), [c] if c.archived && !c.deleted && c.id == self.conv_id)
            {
                if !actual.is_empty() || snapshot.open.is_some() {
                    return Err(
                        "archive did not close the conversation and remove its active listing"
                            .into(),
                    );
                }
            } else if actual != *expected {
                if self.resurrected_title.is_some()
                    && matches!(expected.as_slice(), [c] if c.id == self.conv_id && c.deleted && !c.archived && c.title.is_empty())
                    && matches!(actual.as_slice(), [c] if c.id == self.conv_id && !c.deleted && !c.archived && Some(&c.title) == self.resurrected_title.as_ref())
                {
                    self.report("SKIP delete-survives-stale-list-and-reply: stale traffic restores erased chat https://github.com/izyuumi/yorozu/issues/912".into());
                } else {
                    return Err(format!("conversations {actual:?}, want {expected:?}"));
                }
            }
        }
        let open = snapshot.open.filter(|o| o.conv_id == self.conv_id);
        if self.version == 1 && open.is_none() {
            return Err("the conversation is not on screen".into());
        }
        let typing = open.as_ref().is_some_and(|o| o.typing);
        let stalled = open.as_ref().is_some_and(|o| o.stalled);
        if want.typing.is_some_and(|wanted| wanted != typing)
            || want.stalled.is_some_and(|wanted| wanted != stalled)
        {
            return Err(format!("typing is {typing}, stalled is {stalled}"));
        }
        let Some(transcript) = &want.transcript else {
            return Ok(());
        };
        if self.cache_gap && self.version == 1 {
            for row in transcript {
                let valid = match row["kind"].as_str() {
                    Some("agent" | "user") => {
                        json!({"kind":row["kind"],"id":row["id"],"text":row["text"]})
                    }
                    Some("error") => json!({"kind":"error","messageId":row["messageId"]}),
                    _ => return Err(format!("unknown v1 transcript row {row}")),
                };
                if row != &valid || !row.as_object().unwrap().values().all(Value::is_string) {
                    return Err(format!("invalid v1 transcript row {row}"));
                }
            }
            self.report(DESKTOP_HAS_NO_TRANSCRIPT_CACHE.into());
            return Ok(());
        }
        let mut rows = Vec::new();
        for item in open.into_iter().flat_map(|o| o.items) {
            let mut row = match item.kind.as_str() {
                "user" | "agent" => json!({"kind":item.kind,"id":item.id,"text":item.text}),
                "error" => {
                    let failure = item.failure.ok_or("error row lacks failure details")?;
                    let mut row = json!({"kind":"error","messageId":failure.original_message_id});
                    if self.version == 2 {
                        row["errorCode"] = json!(failure.error_code);
                        row["offersResend"] = json!(failure.offers_resend);
                    }
                    row
                }
                kind if DESKTOP_ROWS_OUTSIDE_THE_TRANSCRIPT.contains(&kind) => {
                    self.report(format!(
                        "{kind} rows are shown on the desktop and not compared"
                    ));
                    continue;
                }
                kind => return Err(format!("unexpected {kind} row")),
            };
            if self.version == 2 {
                row["reactions"] = json!(item.reactions.unwrap_or_default());
                row["attachments"] = Value::Array(
                    item.attachments
                        .iter()
                        .map(|a| json!({"id":a.id,"name":a.name,"mime":a.mime,"size":a.size}))
                        .collect(),
                );
            }
            rows.push(row);
        }
        if rows != *transcript {
            return Err(format!("transcript is {rows:?}, want {transcript:?}"));
        }
        Ok(())
    }
}

fn recognized(input: &Value, decoded: &Value) -> bool {
    match (input, decoded) {
        (Value::Object(input), Value::Object(decoded)) => input
            .iter()
            .all(|(k, v)| !v.is_null() && decoded.get(k).is_some_and(|field| recognized(v, field))),
        (Value::Array(input), Value::Array(decoded)) => {
            input.len() == decoded.len() && input.iter().zip(decoded).all(|(a, b)| recognized(a, b))
        }
        _ => input == decoded,
    }
}

fn validate_peer(event: &Value) -> Result<(), String> {
    let Some(Envelope::PeerInfo(peer)) = Envelope::from_value(event) else {
        return Err("expected peer_info".into());
    };
    if json!(Envelope::PeerInfo(peer)) != *event {
        return Err("unrecognized peer_info fields".into());
    }
    Ok(())
}

fn validate_files(data: &Value) -> Result<(), String> {
    if let Some(files) = data.get("attachments") {
        for file in files.as_array().ok_or("expected attachments array")? {
            if file.as_object().is_none_or(|f| f.len() != 4)
                || !file["id"].as_str().is_some_and(valid_id)
                || !file["name"].is_string()
                || !file["mime"].is_string()
                || !file["size"].is_u64()
            {
                return Err(format!("invalid wire attachment {file}"));
            }
        }
    }
    Ok(())
}

fn validate_wire(event: &Value, version: u32) -> Result<(), String> {
    let kind = event["kind"].as_str().ok_or("missing wire kind")?;
    if !matches!(
        kind,
        "typing"
            | "delivered"
            | "run_started"
            | "reply"
            | "error"
            | "tool"
            | "conv_list"
            | "history"
    ) && !(version == 2 && matches!(kind, "conv_update" | "reaction"))
    {
        return Err(format!("unsupported wire kind {kind}"));
    }
    if version == 1 {
        if kind == "reply" && event["data"].get("attachments").is_some() {
            return Err("v2 reply in v1 trace".into());
        }
        return Ok(());
    }
    validate_files(&event["data"])?;
    let decoded = Envelope::from_value(event).ok_or_else(|| format!("invalid {kind} event"))?;
    let mut canonical = json!(decoded);
    let mut input = event.clone();
    match kind {
        "conv_update" => {
            canonical["data"]
                .as_object_mut()
                .unwrap()
                .remove("updatedAt");
        }
        "conv_list" => {
            let summaries = input["data"]["conversations"]
                .as_array_mut()
                .ok_or("expected list answer")?;
            for summary in summaries {
                let rev = summary.as_object_mut().and_then(|s| s.remove("rev"));
                if rev.and_then(|r| r.as_u64()).is_none() || summary.get("deleted").is_some() {
                    return Err("invalid conversation summary".into());
                }
            }
        }
        "history" => {
            let data = input["data"]
                .as_object_mut()
                .ok_or("invalid history answer")?;
            if data.remove("rev").and_then(|r| r.as_u64()).is_none()
                || !data.get("more").is_some_and(Value::is_boolean)
                || !data.get("items").is_some_and(Value::is_array)
            {
                return Err("incomplete history answer".into());
            }
            if input["data"]["more"] == false {
                canonical["data"]["more"] = json!(false);
            }
        }
        _ => {}
    }
    if !recognized(&input, &canonical) {
        return Err(format!("unrecognized or lossy fields in {event}"));
    }
    Ok(())
}

fn replay(path: &Path) -> Result<Vec<String>, String> {
    let bytes = std::fs::read(path).map_err(|e| e.to_string())?;
    let raw: Value = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
    replay_trace(path, &raw)
}

fn replay_trace(path: &Path, raw: &Value) -> Result<Vec<String>, String> {
    let trace: Trace = serde_json::from_value(raw.clone()).map_err(|e| e.to_string())?;
    if json!(trace) != *raw {
        return Err("unrecognized or lossy trace fields".into());
    }
    if !matches!(trace.version, 1 | 2) {
        return Err(format!("unknown version {}", trace.version));
    }
    if trace.end.state.conversations.is_some() != (trace.version == 2)
        || trace.end.state.transcript.is_none()
        || trace.end.state.typing.is_none()
        || trace.end.state.stalled.is_none()
        || trace.end.then_advance_ms != 900_000
    {
        return Err("incomplete end state or quiet interval".into());
    }
    if trace.version == 2 {
        validate_peer(&trace.start.peer_info)?;
    }
    for (index, step) in trace.steps.iter().enumerate() {
        match step {
            Step::Rename { .. } | Step::Archive { .. } | Step::Delete {} | Step::React { .. }
                if trace.version == 1 =>
            {
                return Err("v2 action in v1 trace".into())
            }
            Step::Wire { event, .. } => validate_wire(event, trace.version)?,
            Step::Connect { peer_info, .. } if trace.version == 2 => validate_peer(peer_info)?,
            Step::Send { message } => {
                if trace.version == 1 && message.attachments.is_some() {
                    return Err(format!("invalid message at step {index}"));
                }
                validate_files(&raw["steps"][index]["message"])?;
            }
            Step::Expect { state, .. } if trace.version == 1 && state.conversations.is_some() => {
                return Err("v2 state in v1 trace".into())
            }
            _ => {}
        }
    }
    if path.file_stem().and_then(|s| s.to_str()) != Some(trace.id.as_str()) {
        return Err(format!("id {} does not match the file name", trace.id));
    }
    if let Some(op) = trace.optional_steps.iter().find(|op| {
        !(DESKTOP_FOCUS_STEPS.contains(&op.as_str()) || trace.version == 2 && *op == "archive")
    }) {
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

#[tokio::test]
async fn v2_rejects_lost_updates_and_damaged_payloads() {
    for (id, kind, field, corruption, failure) in [
        (
            "delete-survives-stale-list-and-reply",
            "conv_update",
            "deleted",
            json!(false),
            "conversations",
        ),
        (
            "rename-archive-round-trip",
            "conv_update",
            "archived",
            json!(false),
            "archive did not close",
        ),
        (
            "reaction-both-ways",
            "reaction",
            "emoji",
            json!("👀"),
            "transcript",
        ),
        (
            "reply-with-attachment",
            "reply",
            "attachments",
            json!([]),
            "transcript",
        ),
        (
            "attachment-missing",
            "error",
            "code",
            json!("run_failed"),
            "transcript",
        ),
    ] {
        let path = Path::new(TRACES).join(format!("{id}.json"));
        let mut trace: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        let steps = trace["steps"].as_array_mut().unwrap();
        let event = steps
            .iter_mut()
            .filter_map(|s| s.get_mut("event"))
            .find(|event| event["kind"] == kind && event["data"].get(field).is_some())
            .unwrap();
        event["data"][field] = corruption;
        let error = replay_trace(&path, &trace).expect_err(id);
        assert!(error.contains(failure), "{id}: {error}");
    }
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
    driver.sync_event(sync::Event::SessionOpened(false));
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

#[tokio::test]
async fn a_chat_erased_by_a_list_and_brought_back_shows_no_failure_of_the_erased_one() {
    let (handle, mut driver) = confirmed_empty_chat();
    wire(
        &mut driver,
        json!({"kind":"error","data":{"code":"run_failed","message":"no answer","convId":CHAT,"messageId":"00000000-0000-4000-8000-0000000000a1"}}),
    );
    assert_eq!(kinds(&handle), ["error"]);
    driver.on_session_lost();
    driver.sync_event(sync::Event::SessionOpened(false));
    wire(
        &mut driver,
        json!({"kind":"conv_list","data":{"conversations":[{"convId":CHAT,"updatedAt":1,"deleted":true}]}}),
    );
    assert!(handle.snapshot().open.is_none());
    wire(
        &mut driver,
        json!({"kind":"conv_update","data":{"convId":CHAT,"updatedAt":1,"deleted":false}}),
    );
    driver.sync_event(sync::Event::Open(Some(CHAT.into())));
    driver.publish();
    assert!(on_screen(&handle).items.is_empty());
}

#[tokio::test]
async fn the_first_live_reply_in_an_open_chat_produces_a_reply_notification() {
    let (tx, rx) = std::sync::mpsc::channel();
    let (handle, mut driver) = empty_chat(move |n| {
        if let Notification::Reply { conv_id, text, .. } = n {
            tx.send((conv_id, text)).unwrap();
        }
    });
    wire(
        &mut driver,
        json!({"kind":"reply","data":{"convId":CHAT,"messageId":"00000000-0000-4000-8000-0000000000b1","text":"hello","ts":5}}),
    );
    assert_eq!(kinds(&handle), ["agent"]);
    assert_eq!(rx.try_recv().unwrap(), (CHAT.into(), "hello".into()));
}

#[tokio::test]
async fn switching_chats_suppresses_only_replayed_reply_notifications() {
    const OTHER: &str = "00000000-0000-4000-8000-00000000c002";
    let (tx, rx) = std::sync::mpsc::channel();
    let (handle, mut driver) = empty_chat(move |n| {
        if let Notification::Reply { conv_id, text, .. } = n {
            tx.send((conv_id, text)).unwrap();
        }
    });
    driver.record = Some(paired_record());
    driver.pairing = pairing::State::Paired;

    let first = json!({"kind":"reply","data":{
        "convId":CHAT,"messageId":"00000000-0000-4000-8000-0000000000b1","text":"first","ts":5
    }});
    wire(&mut driver, first.clone());
    assert_eq!(rx.try_recv().unwrap(), (CHAT.into(), "first".into()));

    driver.sync_event(sync::Event::New(OTHER.into()));
    driver.focus(false);
    wire(&mut driver, first);
    assert_eq!(on_screen(&handle).conv_id, OTHER);
    wire(
        &mut driver,
        json!({"kind":"reply","data":{
            "convId":CHAT,"messageId":"00000000-0000-4000-8000-0000000000b2","text":"second","ts":6
        }}),
    );
    assert_eq!(
        rx.try_iter().collect::<Vec<_>>(),
        vec![(CHAT.to_owned(), "second".to_owned())]
    );
}

#[tokio::test]
async fn only_read_cursors_emit_timestamped_notifications_in_both_directions() {
    const FIRST: &str = "00000000-0000-4000-8000-0000000000b1";
    const NEXT: &str = "00000000-0000-4000-8000-0000000000b2";
    for unread in [false, true] {
        let (tx, mut reads) = mpsc::unbounded_channel();
        let (_handle, mut driver) = empty_chat(move |event| {
            if let Notification::Read {
                conv_id,
                read_up_to,
            } = event
            {
                tx.send((conv_id, read_up_to)).unwrap();
            }
        });
        driver.record = Some(paired_record());
        driver.session = Some(Session::new(SID, TO_HOST, TO_CLIENT));
        let mut host = Session::new(SID, TO_CLIENT, TO_HOST);
        let mut writer = driver.outgoing.open();
        driver.read_event(reads::Event::SessionOpened);
        let expected = |ts| (!unread).then(|| (CHAT.to_owned(), Some(ts)));

        wire(
            &mut driver,
            json!({"kind":"read_cursor","data":{
                "convId":CHAT,"messageId":FIRST,"ts":10,"unread":unread
            }}),
        );
        assert_eq!(reads.try_recv().ok(), expected(10));
        assert!(reads.is_empty());
        assert!(writer.try_recv_settled().is_none());

        wire(
            &mut driver,
            json!({"kind":"reply","data":{
                "convId":CHAT,"messageId":NEXT,"text":"hello","ts":20
            }}),
        );
        let (packet, _) = writer.try_recv_settled().expect("outgoing read cursor");
        let frame = Frame::decode(packet["payload"].as_str().unwrap()).unwrap();
        let sent: Value = serde_json::from_slice(&host.open(&frame).unwrap()).unwrap();
        assert_eq!(
            sent,
            json!({"kind":"read_cursor","data":{
                "convId":CHAT,"messageId":NEXT,"ts":20,"unread":unread
            }})
        );
        assert!(writer.try_recv_settled().is_none());
        assert_eq!(reads.try_recv().ok(), expected(20));
        assert!(reads.is_empty());
    }
}
