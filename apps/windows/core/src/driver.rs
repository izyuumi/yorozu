use crate::{
    connection::{self, Effect, Event, EventKind, Machine, Payload, State, Timer},
    device_code,
    events::{Envelope, PeerInfo},
    events::{Message as ChatMessage, ReadCursor},
    frame::{b64, Frame},
    liveness::{self, ResendOutcome},
    model::valid_id,
    outbox,
    pairing::{self, Effect as PairEffect, Event as PairEvent},
    platform::Platform,
    reads,
    store::{FileStore, Loaded, Pairing, Protector, Standing},
    sync,
    wire::{
        self,
        pq::{PqError, PqHandshake},
        ClientHandshake, Session,
    },
    DeviceCodeView, Notice, PairingView, Snapshot,
};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    sync::{Arc, RwLock},
    time::Duration,
};
use tokio::{sync::mpsc, task::JoinHandle};
use tokio_tungstenite::{
    connect_async_with_config,
    tungstenite::{protocol::WebSocketConfig, Message},
};

#[derive(Clone, Debug)]
pub enum Command {
    SubmitLink(String),
    StartDeviceCode,
    StopDeviceCode,
    Confirm,
    Cancel,
    Forget,
    PairAgain,
    Retry,
    Drop,
    Quit,
    NewConversation,
    OpenConversation(Option<String>),
    LoadOlder(String),
    SendMessage {
        conv_id: String,
        text: String,
        drop_on_accepted: bool,
    },
    RetryMessage {
        conv_id: String,
        message_id: String,
    },
    ResendMessage {
        conv_id: String,
        original_message_id: String,
        item_id: String,
    },
    Focus(bool),
}
#[derive(Clone, Debug)]
pub enum Notification {
    Changed(&'static str),
    Chat(Value),
    Notice {
        state: &'static str,
        text: String,
    },
    Pairing(&'static str),
    Connection(&'static str),
    Close(u16, String),
    File {
        standing: Standing,
        has_token: bool,
        has_secret: bool,
    },
}
#[derive(Clone)]
pub struct Handle {
    tx: mpsc::UnboundedSender<Input>,
    snapshot: Arc<RwLock<Snapshot>>,
}
impl Handle {
    pub fn command(&self, cmd: Command) -> Result<(), String> {
        self.tx
            .send(Input::Command(cmd))
            .map_err(|_| "connection driver stopped".into())
    }
    pub fn snapshot(&self) -> Snapshot {
        self.snapshot
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }
}
#[derive(Clone, Copy, Default)]
pub struct Options {
    pub fast: bool,
}
enum Input {
    Command(Command),
    Socket(u64, SocketEvent),
    DeviceCode(u64, device_code::Outcome),
    Timer(Timer, u64),
}
enum SocketEvent {
    Open,
    Json(Value),
    Close(u16, String),
    Error,
}
struct Receiver {
    view: DeviceCodeView,
    deadline: tokio::time::Instant,
    task: JoinHandle<()>,
}
impl Drop for Receiver {
    fn drop(&mut self) {
        self.task.abort();
    }
}
enum PendingHandshake {
    Classical(Box<ClientHandshake>),
    Pq(Box<PqHandshake>),
}

pub struct Driver {
    platform: Arc<dyn Platform>,
    store: FileStore,
    options: Options,
    notify: Arc<dyn Fn(Notification) + Send + Sync>,
    handle: Handle,
    rx: mpsc::UnboundedReceiver<Input>,
    pairing: pairing::State,
    receiver: Option<Receiver>,
    receiver_generation: u64,
    conn: Machine,
    record: Option<Pairing>,
    socket: Option<JoinHandle<()>>,
    outgoing: Option<mpsc::UnboundedSender<Value>>,
    timers: HashMap<Timer, JoinHandle<()>>,
    handshake: Option<PendingHandshake>,
    session: Option<Session>,
    chat: sync::Machine,
    outbox: outbox::Machine,
    reads: reads::Machine,
    liveness: liveness::Machine,
    host_capabilities: Option<Vec<String>>,
    drop_on_accepted: Option<String>,
}
impl Driver {
    pub fn new(
        platform: Arc<dyn Platform>,
        protector: Box<dyn Protector>,
        options: Options,
        build: &str,
        notify: impl Fn(Notification) + Send + Sync + 'static,
    ) -> (Handle, Self) {
        let (tx, rx) = mpsc::unbounded_channel();
        let handle = Handle {
            tx,
            snapshot: Arc::new(RwLock::new(Snapshot::initial(crate::VERSION, build))),
        };
        let store = FileStore::new(platform.data_dir(), protector);
        let driver = Self {
            platform,
            store,
            options,
            notify: Arc::new(notify),
            handle: handle.clone(),
            rx,
            pairing: pairing::State::Unpaired,
            receiver: None,
            receiver_generation: 0,
            conn: Machine::new(Standing::CodeOnly),
            record: None,
            socket: None,
            outgoing: None,
            timers: HashMap::new(),
            handshake: None,
            session: None,
            chat: sync::Machine::default(),
            outbox: outbox::Machine::default(),
            reads: reads::Machine::default(),
            liveness: liveness::Machine::default(),
            host_capabilities: None,
            drop_on_accepted: None,
        };
        (handle, driver)
    }
    fn launch(&mut self) {
        (self.notify)(Notification::Pairing("Unpaired"));
        let loaded = self.store.load();
        if let Loaded::Pairing(record) = &loaded {
            if record.secret.is_none() {
                self.liveness.load_file(&self.platform.data_dir());
            }
            self.record = Some(record.clone());
            self.conn = Machine {
                pq: record.pq,
                ..Machine::new(record.standing)
            };
        }
        self.pair_event(PairEvent::Launch(loaded));
        self.publish();
    }
    pub async fn run(mut self) {
        self.launch();
        let mut tick = tokio::time::interval(Duration::from_secs(1));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            let input = tokio::select! {
                input = self.rx.recv() => match input { Some(input) => input, None => break },
                _ = tick.tick() => {
                    let now = self.platform.now_ms();
                    let mut changed = false;
                    if self.chat.due(now) {
                        self.sync_event(sync::Event::Tick);
                        changed = true;
                    }
                    if self.liveness.due(now) && self.liveness.tick(now) {
                        changed = true;
                    }
                    if changed {
                        self.publish();
                    }
                    continue;
                }
            };
            match input {
                Input::Command(Command::Quit) => break,
                Input::Command(cmd) => match cmd {
                    Command::SubmitLink(link) => {
                        self.receiver = None;
                        self.pair_event(PairEvent::LinkSubmitted(link));
                    }
                    Command::StartDeviceCode => self.start_device_code(),
                    Command::StopDeviceCode => self.receiver = None,
                    Command::Confirm => self.pair_event(PairEvent::Confirm),
                    Command::Cancel => self.pair_event(PairEvent::Cancel),
                    Command::Forget => self.pair_event(PairEvent::Forget),
                    Command::PairAgain => self.pair_event(PairEvent::PairAgain),
                    Command::Retry => {
                        if self.pairing == pairing::State::Paired
                            && self.conn.state
                                == State::Idle(Some(connection::Terminal::UpdateRequired))
                        {
                            self.conn_event(EventKind::Start, None);
                        }
                    }
                    Command::Drop => self.conn_event(EventKind::Error, None),
                    Command::NewConversation => {
                        let id = uuid::Uuid::new_v4().to_string();
                        self.sync_event(sync::Event::New(id.clone()));
                        (self.notify)(Notification::Chat(json!({"ev":"conv","convId":id})));
                    }
                    Command::OpenConversation(id) => {
                        if id.as_deref().is_none_or(valid_id) {
                            self.sync_event(sync::Event::Open(id));
                        }
                    }
                    Command::LoadOlder(id) => {
                        if valid_id(&id) {
                            self.sync_event(sync::Event::Older(id));
                        }
                    }
                    Command::SendMessage {
                        conv_id,
                        text,
                        drop_on_accepted,
                    } => {
                        if valid_id(&conv_id) {
                            let id = uuid::Uuid::new_v4().to_string();
                            if drop_on_accepted {
                                self.drop_on_accepted = Some(id.clone());
                            }
                            self.outbox_event(outbox::Event::Send(ChatMessage {
                                conv_id,
                                message_id: id,
                                text,
                                attachments: Vec::new(),
                                reply_to: None,
                            }));
                        }
                    }
                    Command::RetryMessage {
                        conv_id,
                        message_id,
                    } => {
                        self.outbox_event(outbox::Event::Retry {
                            conv_id,
                            message_id,
                            new_id: uuid::Uuid::new_v4().to_string(),
                        });
                    }
                    Command::ResendMessage {
                        conv_id,
                        original_message_id,
                        item_id,
                    } => {
                        if valid_id(&conv_id) && valid_id(&original_message_id) {
                            let open_items: &[crate::model::Item] = self
                                .chat
                                .open
                                .as_ref()
                                .filter(|o| o.conv_id == conv_id)
                                .map_or(&[], |o| o.items.as_slice());
                            match self.liveness.prepare_resend(
                                &conv_id,
                                &original_message_id,
                                &item_id,
                                self.conn.state == State::Open,
                                open_items,
                                &self.outbox.rows,
                            ) {
                                ResendOutcome::Ignored => {}
                                ResendOutcome::CollapsedOnly => self.persist_liveness(),
                                ResendOutcome::Send(message) => {
                                    self.persist_liveness();
                                    self.outbox_event(outbox::Event::Send(message));
                                }
                            }
                        }
                    }
                    Command::Focus(focused) => self.read_event(reads::Event::Focus(focused)),
                    Command::Quit => unreachable!(),
                },
                Input::DeviceCode(generation, result) => {
                    self.device_code_finished(generation, result)
                }
                Input::Timer(timer, generation) => {
                    self.conn_event(EventKind::Timer(timer), Some(generation))
                }
                Input::Socket(generation, event) => {
                    if generation != self.conn.socket_generation {
                        continue;
                    }
                    match event {
                        SocketEvent::Open => {
                            self.conn_event(EventKind::SocketOpen, Some(generation))
                        }
                        SocketEvent::Error => self.conn_event(EventKind::Error, Some(generation)),
                        SocketEvent::Close(code, reason) => {
                            (self.notify)(Notification::Close(code, reason.clone()));
                            self.conn_event(EventKind::Close { code, reason }, Some(generation));
                        }
                        SocketEvent::Json(value) => self.relay(value, generation),
                    }
                }
            }
            self.publish();
        }
        self.close();
        for (_, task) in self.timers.drain() {
            task.abort();
        }
    }
    fn start_device_code(&mut self) {
        if self.pairing != pairing::State::Unpaired {
            return;
        }
        self.receiver_generation = self.receiver_generation.wrapping_add(1);
        let generation = self.receiver_generation;
        let code = device_code::Code::new(self.platform.as_ref());
        let view = code.view.clone();
        let deadline = tokio::time::Instant::now() + device_code::TTL;
        let tx = self.handle.tx.clone();
        self.receiver = Some(Receiver {
            view,
            deadline,
            task: tokio::spawn(async move {
                let result = code.receive(deadline).await;
                let _ = tx.send(Input::DeviceCode(generation, result));
            }),
        });
    }
    fn device_code_finished(&mut self, generation: u64, result: device_code::Outcome) {
        if generation != self.receiver_generation || self.pairing != pairing::State::Unpaired {
            return;
        }
        let Some(receiver) = self.receiver.take() else {
            return;
        };
        if tokio::time::Instant::now() >= receiver.deadline {
            self.notice("This pairing code expired. Show a new code to try again.");
            return;
        }
        match result {
            device_code::Outcome::Invite(link) => self.pair_event(PairEvent::LinkSubmitted(link)),
            device_code::Outcome::Invalid => self.notice("This code did not receive a valid Windows pairing link. Show a new code and try again."),
            device_code::Outcome::Expired => self.notice("This pairing code expired. Show a new code to try again."),
        }
    }
    fn pair_event(&mut self, event: PairEvent) {
        let before = self.pairing.clone();
        let (state, effects) = pairing::step(self.pairing.clone(), event);
        self.pairing = state;
        if self.pairing != pairing::State::Unpaired {
            self.receiver = None;
        }
        if self.pairing != before {
            (self.notify)(Notification::Pairing(self.pairing.name()));
        }
        for effect in effects {
            match effect {
                PairEffect::Create(link) => {
                    let mut ed = [0; 32];
                    let mut x = [0; 32];
                    self.platform.random_bytes(&mut ed);
                    self.platform.random_bytes(&mut x);
                    let record = Pairing::new(&link, ed, x);
                    if self.store.save(&record).is_err() {
                        self.pair_event(PairEvent::SaveFailed { initial: true });
                        continue;
                    }
                    self.record = Some(record);
                    self.conn = Machine {
                        pq: link.pq,
                        socket_generation: self.conn.socket_generation,
                        timer_generations: self.conn.timer_generations,
                        ..Machine::new(Standing::CodeOnly)
                    };
                    self.file_notice();
                    self.conn_event(EventKind::Start, None);
                }
                PairEffect::Start => self.conn_event(EventKind::Start, None),
                PairEffect::Stop => self.conn_event(EventKind::Stop, None),
                PairEffect::Wipe => {
                    if self.store.wipe().is_err() {
                        self.notice(pairing::S13);
                    }
                    self.record = None;
                    self.conn.pq = false;
                    self.conn.pq_error = None;
                    self.chat = sync::Machine::default();
                    self.outbox = outbox::Machine::default();
                    self.reads.reset();
                    self.liveness.clear();
                    self.host_capabilities = None;
                    let _ = liveness::Machine::wipe_file(&self.platform.data_dir());
                    self.drop_on_accepted = None;
                }
                PairEffect::Notice(text) => self.notice(text),
                PairEffect::PersistKnown => {
                    if let Some(record) = &mut self.record {
                        record.standing = Standing::Known;
                        record.token = None;
                    }
                    self.persist();
                }
                PairEffect::PersistPaired(now) => {
                    if let Some(record) = &mut self.record {
                        record.secret = None;
                        record.paired_at = Some(now);
                    }
                    self.persist();
                }
            }
        }
    }
    fn notice(&mut self, text: &str) {
        let mut snapshot = self
            .handle
            .snapshot
            .write()
            .unwrap_or_else(|e| e.into_inner());
        let seq = snapshot.notice.as_ref().map_or(1, |n| n.seq + 1);
        snapshot.notice = Some(Notice {
            seq,
            text: text.into(),
        });
        drop(snapshot);
        (self.notify)(Notification::Notice {
            state: self.pairing.name(),
            text: text.into(),
        });
    }
    fn file_notice(&self) {
        if let Some(record) = &self.record {
            (self.notify)(Notification::File {
                standing: record.standing,
                has_token: record.token.is_some(),
                has_secret: record.secret.is_some(),
            });
        }
    }
    fn persist(&mut self) {
        if let Some(record) = &self.record {
            if self.store.save(record).is_err() {
                self.notice(pairing::S13);
            } else {
                self.file_notice();
            }
        }
    }
    fn conn_event(&mut self, kind: EventKind, generation: Option<u64>) {
        let before = self.conn.state.clone();
        let (machine, effects) = connection::step(
            self.conn.clone(),
            Event {
                kind,
                generation,
                now_ms: self.platform.now_ms(),
            },
        );
        self.conn = machine;
        if self.conn.state != before {
            (self.notify)(Notification::Connection(self.conn.state.name()));
        }
        if matches!(
            self.conn.state,
            State::Joined | State::Idle(_) | State::Backoff
        ) {
            self.session = None;
            self.handshake = None;
        }
        if before == State::Open && self.conn.state != State::Open {
            self.host_capabilities = None;
            self.liveness.on_session_lost(self.platform.now_ms());
            self.outbox_event(outbox::Event::SessionLost);
            self.read_event(reads::Event::SessionLost);
            self.sync_event(sync::Event::SessionLost);
        }
        for effect in effects {
            self.execute(effect);
        }
    }
    fn persist_pq(&mut self) -> bool {
        let Some(record) = &mut self.record else {
            return false;
        };
        if record.pq {
            return true;
        }
        record.pq = true;
        if self.store.save(record).is_err() {
            record.pq = false;
            self.notice(pairing::S13);
            return false;
        }
        self.file_notice();
        true
    }
    fn start_handshake(&mut self) {
        self.session = None;
        self.handshake = None;
        let Some(record) = &self.record else { return };
        let Some((ed, x, host)) = record.keys() else {
            return;
        };
        let now = self.platform.now_ms();
        let secret = record.secret.as_deref();
        if self.conn.pq {
            match PqHandshake::new(
                &x,
                &ed,
                &host,
                &record.room,
                now,
                secret,
                self.platform.as_ref(),
            ) {
                Ok((handshake, frame)) => {
                    self.send_frame(&frame);
                    self.handshake = Some(PendingHandshake::Pq(Box::new(handshake)));
                }
                Err(error) => self.conn_event(EventKind::PqFailed(error), None),
            }
        } else {
            match ClientHandshake::new(
                &x,
                &ed,
                &host,
                &record.room,
                now,
                secret,
                self.platform.clone(),
            ) {
                Ok(handshake) => {
                    self.send_frame(&handshake.frame);
                    self.handshake = Some(PendingHandshake::Classical(Box::new(handshake)));
                }
                Err(_) => self.conn_event(EventKind::Error, None),
            }
        }
    }
    fn execute(&mut self, effect: Effect) {
        match effect {
            Effect::Dial => self.dial(),
            Effect::Close => self.close(),
            Effect::Arm(timer, generation, ms) => {
                if let Some(task) = self.timers.remove(&timer) {
                    task.abort();
                }
                let ms = if self.options.fast {
                    match timer {
                        Timer::Backoff => {
                            (50u64 << self.conn.attempt.saturating_sub(1).min(4)).min(500)
                        }
                        Timer::Connect => 2000,
                        _ => 1000,
                    }
                } else {
                    ms
                };
                let tx = self.handle.tx.clone();
                let platform = self.platform.clone();
                self.timers.insert(
                    timer,
                    tokio::spawn(async move {
                        platform.sleep(Duration::from_millis(ms)).await;
                        let _ = tx.send(Input::Timer(timer, generation));
                    }),
                );
            }
            Effect::Cancel(timer) => {
                if let Some(task) = self.timers.remove(&timer) {
                    task.abort();
                }
            }
            Effect::Join { nonce, token } => {
                if let Some(record) = &self.record {
                    if let Some((ed, _, _)) = record.keys() {
                        let mut value = json!({"type":"join","roomId":record.room,"phonePubkey":b64(wire::signing_public(&ed)),"sig":wire::sign(&ed,if token { record.token.as_deref().unwrap_or("") } else { &nonce })});
                        if token {
                            value["token"] = json!(record.token);
                        }
                        self.send(value);
                    }
                }
            }
            Effect::PersistKnown => self.pair_event(PairEvent::Joined),
            Effect::Init => self.start_handshake(),
            Effect::PeerInfo => self.send_envelope(&Envelope::PeerInfo(PeerInfo::client(
                &self.platform.computer_name(),
            ))),
            Effect::SendFlowAck(ack) => {
                if let Ok(value) = serde_json::to_value(ack) {
                    self.send(value);
                }
            }
            Effect::Ping => self.send(json!({"type":"ping"})),
            Effect::SessionOpened => {
                let now = self.platform.now_ms();
                self.pair_event(PairEvent::SessionOpened(now));
                self.liveness
                    .on_session_opened(self.host_capabilities.clone(), now);
                self.outbox_event(outbox::Event::SessionOpened);
                self.read_event(reads::Event::SessionOpened);
                self.sync_event(sync::Event::SessionOpened);
            }
            Effect::Terminal(terminal) => self.pair_event(PairEvent::Terminal(terminal)),
            Effect::SessionLost => {
                self.handshake = None;
                self.session = None;
            }
            Effect::Accepted(sig) => {
                let drop = self.drop_on_accepted.as_ref().is_some_and(|id| {
                    self.outbox
                        .rows
                        .iter()
                        .any(|r| r.message.message_id == *id && r.sig.as_ref() == Some(&sig))
                });
                self.outbox_event(outbox::Event::Accepted(sig));
                if drop {
                    self.drop_on_accepted = None;
                    self.conn_event(EventKind::Error, None);
                }
            }
            Effect::Chat(event) => {
                let now = self.platform.now_ms();
                match &event {
                    Envelope::Delivered(r) => {
                        self.liveness.on_delivered(&r.conv_id, &r.message_id, now);
                        self.outbox_event(outbox::Event::Delivered(r.clone()));
                    }
                    Envelope::RunStarted(r) => {
                        if self.liveness.on_run_started(&r.conv_id, &r.message_id, now) {
                            self.persist_liveness();
                        }
                        self.outbox_event(outbox::Event::Read(r.clone()));
                    }
                    Envelope::Typing(t) => self.liveness.on_typing(&t.conv_id, t.active, now),
                    Envelope::Tool(t) if t.call.known() => self.liveness.on_tool(&t.conv_id, now),
                    Envelope::MessageError(e) => {
                        let resolved = e.conv_id.clone().or_else(|| {
                            let mid = e.message_id.as_deref()?;
                            self.outbox
                                .rows
                                .iter()
                                .find(|r| r.message.message_id == mid)
                                .map(|r| r.message.conv_id.clone())
                                .or_else(|| {
                                    self.chat
                                        .open
                                        .as_ref()
                                        .filter(|o| {
                                            o.items.iter().any(|i| i.kind == "user" && i.id == mid)
                                        })
                                        .map(|o| o.conv_id.clone())
                                })
                        });
                        if let Some(conv_id) = resolved.filter(|c| valid_id(c)) {
                            if self.liveness.on_error(&conv_id, e, now) {
                                self.persist_liveness();
                            }
                        }
                        self.outbox_event(outbox::Event::Error(e.clone()));
                    }
                    Envelope::ReadCursor(c) => {
                        self.liveness.on_read_cursor(c);
                        self.read_event(reads::Event::Answer(c.clone()));
                    }
                    Envelope::ConvUpdate(c) if c.archived || c.deleted => {
                        if self.liveness.forget_conversation(&c.conv_id) {
                            self.persist_liveness();
                        }
                    }
                    Envelope::History(h) => {
                        if let Some(items) = &h.items {
                            if valid_id(&h.conv_id)
                                && self.liveness.on_history(
                                    &h.conv_id,
                                    items,
                                    h.before.is_none(),
                                    now,
                                )
                            {
                                self.persist_liveness();
                            }
                        }
                    }
                    Envelope::Reply(r) => {
                        self.liveness.on_reply(&r.conv_id, now);
                        use sha2::{Digest, Sha256};
                        (self.notify)(Notification::Chat(
                            json!({"ev":"reply","convId":r.conv_id,"messageId":r.message_id,"length":r.text.encode_utf16().count(),"sha256":format!("{:x}",Sha256::digest(r.text.as_bytes()))}),
                        ));
                    }
                    _ => {}
                }
                let reply = matches!(&event, Envelope::Reply(r) if self.chat.open.as_ref().is_some_and(|o|o.conv_id==r.conv_id));
                self.sync_event(sync::Event::Live(event));
                if reply {
                    if let Some(cursor) = self.newest_cursor() {
                        self.read_event(reads::Event::Reply(cursor));
                    }
                }
            }
        }
    }
    fn outbox_event(&mut self, event: outbox::Event) {
        let before: Vec<_> = self
            .outbox
            .rows
            .iter()
            .map(|r| (r.message.message_id.clone(), r.mark.clone()))
            .collect();
        let effects = self.outbox.step(event);
        let added: Vec<_> = self
            .outbox
            .rows
            .iter()
            .filter(|r| !before.iter().any(|(id, _)| *id == r.message.message_id))
            .map(|r| r.message.clone())
            .collect();
        let gone: Vec<_> = before
            .iter()
            .filter(|(id, _)| !self.outbox.rows.iter().any(|r| r.message.message_id == *id))
            .map(|(id, _)| id.clone())
            .collect();
        for id in gone {
            self.sync_event(sync::Event::Retried(id));
        }
        for message in added {
            if self.liveness.on_outgoing(&message, None) {
                self.persist_liveness();
            }
            self.sync_event(sync::Event::Outgoing(message));
        }
        let now = self.platform.now_ms();
        for row in &self.outbox.rows {
            if !before
                .iter()
                .any(|(id, mark)| *id == row.message.message_id && *mark == row.mark)
            {
                match &row.mark {
                    outbox::Mark::Sent => {
                        self.liveness
                            .on_sent(&row.message.conv_id, &row.message.message_id, now);
                    }
                    outbox::Mark::Delivered => {
                        self.liveness.on_delivered(
                            &row.message.conv_id,
                            &row.message.message_id,
                            now,
                        );
                    }
                    outbox::Mark::Failed(_) => {
                        self.liveness
                            .on_rejected(&row.message.conv_id, &row.message.message_id);
                    }
                    _ => {}
                }
                let mut value = json!({"ev":"mark","convId":row.message.conv_id,"messageId":row.message.message_id,"mark":row.mark.name()});
                if let outbox::Mark::Failed(reason) = &row.mark {
                    value["reason"] = json!(reason);
                }
                (self.notify)(Notification::Chat(value));
            }
        }
        for effect in effects {
            match effect {
                outbox::Effect::Refused(reason) => {
                    self.notice(&reason);
                    (self.notify)(Notification::Chat(
                        json!({"ev":"refused","reason":"too_long"}),
                    ));
                }
                outbox::Effect::Send(message) => {
                    if self.conn.state != State::Open {
                        continue;
                    }
                    let frame = serde_json::to_vec(&Envelope::Message(message.clone()))
                        .ok()
                        .and_then(|bytes| self.session.as_mut().and_then(|s| s.seal(&bytes)));
                    if let Some(frame) = frame {
                        if let Some(value) = self.frame_value(&frame) {
                            let encoded = value.to_string();
                            if outbox::relay_fits(&encoded) {
                                if let Some(sig) = value.get("sig").and_then(Value::as_str) {
                                    self.outbox.step(outbox::Event::Frame {
                                        message_id: message.message_id,
                                        sig: sig.into(),
                                    });
                                }
                                self.send(value);
                            } else {
                                self.outbox_event(outbox::Event::RefusedFrame(message.message_id));
                            }
                        }
                    }
                }
            }
        }
    }
    fn newest_cursor(&self) -> Option<ReadCursor> {
        let o = self.chat.open.as_ref()?;
        let i = o.items.iter().rev().find(|i| i.kind == "agent")?;
        Some(ReadCursor {
            conv_id: o.conv_id.clone(),
            message_id: i.id.clone(),
            ts: i.ts,
            unread: false,
        })
    }
    fn read_event(&mut self, event: reads::Event) {
        for cursor in self.reads.step(event) {
            self.liveness.on_read_cursor(&cursor);
            self.send_envelope(&Envelope::ReadCursor(cursor));
        }
    }
    fn persist_liveness(&self) {
        if self.pairing == pairing::State::Paired && self.record.is_some() {
            let _ = self.liveness.save_file(&self.platform.data_dir());
        }
    }
    fn sync_event(&mut self, event: sync::Event) {
        for effect in self.chat.step(event, &self.outbox, self.platform.now_ms()) {
            match effect {
                sync::Effect::Send(e) => self.send_envelope(&e),
                sync::Effect::Notice(text) => self.notice(text),
                sync::Effect::Listed => (self.notify)(Notification::Chat(
                    json!({"ev":"list","convIds":self.chat.list.iter().map(|c|&c.conv_id).collect::<Vec<_>>()}),
                )),
                sync::Effect::Page {
                    conv_id,
                    items,
                    more,
                    opened,
                    ..
                } => {
                    (self.notify)(Notification::Chat(
                        json!({"ev":"history","convId":conv_id,"items":items,"more":more}),
                    ));
                    if opened {
                        if let Some(cursor) = self.newest_cursor() {
                            self.read_event(reads::Event::Opened(cursor));
                        }
                    }
                }
            }
        }
    }
    fn send_envelope(&mut self, envelope: &Envelope) {
        if let Some(frame) = serde_json::to_vec(envelope)
            .ok()
            .and_then(|bytes| self.session.as_mut().and_then(|s| s.seal(&bytes)))
        {
            self.send_frame(&frame);
        }
    }
    fn frame_value(&self, frame: &Frame) -> Option<Value> {
        let (ed, _, _) = self.record.as_ref().and_then(Pairing::keys)?;
        let payload = frame.encode();
        Some(json!({"type":"frame","sig":wire::sign(&ed,&payload),"payload":payload}))
    }
    fn finish_response(&mut self, sid: &[u8; 8], frame: &Frame) -> Result<Payload, PqError> {
        let session = match self.handshake.take() {
            Some(PendingHandshake::Pq(pq)) if pq.sid() == sid => pq.finish(frame)?.0,
            Some(PendingHandshake::Classical(mut client)) => {
                let Some(session) = client.finish(frame) else {
                    self.handshake = Some(PendingHandshake::Classical(client));
                    return Ok(Payload::Ignored);
                };
                session
            }
            pending => {
                self.handshake = pending;
                return Ok(Payload::Ignored);
            }
        };
        self.session = Some(session);
        Ok(Payload::Response)
    }
    fn relay(&mut self, value: Value, generation: u64) {
        let kind = match value.get("type").and_then(Value::as_str) {
            Some("nonce") => value
                .get("nonce")
                .and_then(Value::as_str)
                .map(|s| EventKind::Nonce(s.into())),
            Some("joined") => Some(EventKind::Joined {
                owner_online: value.get("ownerOnline").and_then(Value::as_bool) == Some(true),
                flow_control: value.get("flowControl").and_then(Value::as_bool) == Some(true),
            }),
            Some("owner") => value
                .get("online")
                .and_then(Value::as_bool)
                .map(EventKind::Owner),
            Some("pong") => Some(EventKind::Pong),
            Some("accepted") => value
                .get("sig")
                .and_then(Value::as_str)
                .map(|s| EventKind::Accepted(s.into())),
            Some("frame") => {
                self.conn_event(
                    EventKind::RelayFrame {
                        flow_bytes: value.get("flowBytes").and_then(Value::as_u64),
                        payload: Payload::Ignored,
                    },
                    Some(generation),
                );
                let frame = value
                    .get("payload")
                    .and_then(Value::as_str)
                    .and_then(Frame::decode);
                let payload = match (&self.conn.state, frame.as_ref()) {
                    (
                        State::Handshaking { keys: false },
                        Some(frame @ (Frame::Response { sid, .. } | Frame::PqResponse { sid, .. })),
                    ) => match self.finish_response(sid, frame) {
                        Ok(payload) => payload,
                        Err(error) => {
                            self.conn_event(EventKind::PqFailed(error), Some(generation));
                            return;
                        }
                    },
                    (
                        State::Handshaking { keys: true } | State::Open,
                        Some(frame @ Frame::Box { .. }),
                    ) => {
                        let envelope = self
                            .session
                            .as_mut()
                            .and_then(|s| s.open(frame))
                            .and_then(|bytes| Envelope::decode(&bytes));
                        if let Some(Envelope::PeerInfo(peer)) = &envelope {
                            self.host_capabilities = Some(peer.capabilities.clone());
                        }
                        envelope.map(Payload::Box).unwrap_or(Payload::Ignored)
                    }
                    _ => Payload::Ignored,
                };
                if payload == Payload::Ignored {
                    None
                } else {
                    Some(EventKind::RelayFrame {
                        flow_bytes: None,
                        payload,
                    })
                }
            }
            _ => None,
        };
        if let Some(kind) = kind {
            self.conn_event(kind, Some(generation));
        }
    }
    fn send_frame(&self, frame: &Frame) {
        if let Some(value) = self.frame_value(frame) {
            self.send(value);
        }
    }
    fn send(&self, value: Value) {
        if value.to_string().len() <= 1_048_576 {
            if let Some(tx) = &self.outgoing {
                let _ = tx.send(value);
            }
        }
    }
    fn close(&mut self) {
        self.outgoing = None;
        if let Some(task) = self.socket.take() {
            task.abort();
        }
        self.handshake = None;
        self.session = None;
    }
    fn dial(&mut self) {
        self.close();
        if self.conn.pq && !self.persist_pq() {
            self.conn_event(EventKind::Error, None);
            return;
        }
        let Some(record) = &self.record else {
            return;
        };
        let Ok(mut url) = url::Url::parse(&record.relay) else {
            return;
        };
        url.query_pairs_mut()
            .clear()
            .append_pair("room", &record.room);
        let generation = self.conn.socket_generation;
        let tx = self.handle.tx.clone();
        let (outgoing, mut rx) = mpsc::unbounded_channel::<Value>();
        self.outgoing = Some(outgoing);
        static TLS_PROVIDER: std::sync::Once = std::sync::Once::new();
        TLS_PROVIDER.call_once(|| {
            let _ = rustls::crypto::ring::default_provider().install_default();
        });
        self.socket = Some(tokio::spawn(async move {
            let config = WebSocketConfig::default()
                .max_message_size(Some(2 * 1024 * 1024))
                .max_frame_size(Some(2 * 1024 * 1024));
            let Ok((socket, _)) =
                connect_async_with_config(url.as_str(), Some(config), false).await
            else {
                let _ = tx.send(Input::Socket(generation, SocketEvent::Error));
                return;
            };
            let _ = tx.send(Input::Socket(generation, SocketEvent::Open));
            let (mut write, mut read) = socket.split();
            loop {
                tokio::select! {
                    value=rx.recv()=>match value { Some(value)=>if write.send(Message::Text(value.to_string().into())).await.is_err() { break; },None=>break },
                    incoming=read.next()=>match incoming {
                        Some(Ok(Message::Text(text)))=>if let Ok(value)=serde_json::from_str(&text) { let _=tx.send(Input::Socket(generation,SocketEvent::Json(value))); },
                        Some(Ok(Message::Close(close)))=> { let (code,reason)=close.map_or((1005,String::new()),|c|(u16::from(c.code),c.reason.to_string()));let _=tx.send(Input::Socket(generation,SocketEvent::Close(code,reason)));return; },
                        Some(Ok(Message::Ping(bytes)))=>if write.send(Message::Pong(bytes)).await.is_err() { break; },
                        Some(Ok(_))=>{},_=>break,
                    }
                }
            }
            let _ = tx.send(Input::Socket(generation, SocketEvent::Error));
        }));
    }
    fn publish(&self) {
        let now = self.platform.now_ms();
        let host_ready = self.conn.state == State::Open;
        let mut snapshot = self
            .handle
            .snapshot
            .write()
            .unwrap_or_else(|e| e.into_inner());
        snapshot.list = self
            .chat
            .list
            .iter()
            .map(|c| crate::ConvSummary {
                conv_id: c.conv_id.clone(),
                title: self.chat.title(c),
                needs_attention: self.liveness.needs_attention(&c.conv_id),
            })
            .collect();
        snapshot.open = self.chat.open.as_ref().map(|o| {
            let base_items: Vec<crate::Item> = o
                .items
                .iter()
                .map(|i| crate::Item {
                    id: i.id.clone(),
                    kind: i.kind.clone(),
                    text: i.display_text(),
                    tools: i.tools.clone(),
                    mark: self
                        .outbox
                        .rows
                        .iter()
                        .find(|r| {
                            i.kind == "user"
                                && r.message.conv_id == o.conv_id
                                && r.message.message_id == i.id
                        })
                        .map(|r| r.mark.clone()),
                    run_failed: i.run_failed
                        || self.outbox.rows.iter().any(|r| {
                            i.kind == "user"
                                && r.message.conv_id == o.conv_id
                                && r.message.message_id == i.id
                                && r.run_failed
                        }),
                    notice: None,
                    failure: None,
                })
                .collect();
            let items = self.liveness.merge_open_items(
                &o.conv_id,
                base_items,
                &o.items,
                &self.outbox.rows,
                host_ready,
            );
            crate::OpenConv {
                conv_id: o.conv_id.clone(),
                title: self
                    .chat
                    .list
                    .iter()
                    .find(|c| c.conv_id == o.conv_id)
                    .map_or_else(|| "New conversation".into(), |c| self.chat.title(c)),
                items,
                older_more: o.older_more,
                typing: self.liveness.is_typing(&o.conv_id),
                awaiting: self.liveness.is_awaiting(&o.conv_id, now),
                stalled: self.liveness.is_stalled(&o.conv_id),
            }
        });
        snapshot.device_code = self.receiver.as_ref().map(|receiver| receiver.view.clone());
        snapshot.pairing = match &self.pairing {
            pairing::State::Unpaired => PairingView::Unpaired,
            pairing::State::Confirming(link) => PairingView::Confirming {
                fingerprint: link.fingerprint(),
                relay_host: link.relay_host(),
            },
            pairing::State::Pairing => PairingView::Pairing,
            pairing::State::Paired => PairingView::Paired,
            pairing::State::Removed(reason) => PairingView::Removed {
                reason: match reason {
                    pairing::Removed::Revoked => "revoked",
                    pairing::Removed::Unreadable => "unreadable",
                }
                .into(),
            },
        };
        snapshot.status = crate::status::text(&self.conn);
        snapshot.last_close = crate::status::last_close(&self.conn);
        snapshot.update_required =
            self.conn.state == State::Idle(Some(connection::Terminal::UpdateRequired));
        drop(snapshot);
        (self.notify)(Notification::Changed("pairing"));
        (self.notify)(Notification::Changed("status"));
        (self.notify)(Notification::Changed("chat"));
    }
}

#[cfg(test)]
mod device_code_tests {
    use super::*;
    use crate::{frame::b64, platform::SystemPlatform};

    struct NoWrites;
    impl Protector for NoWrites {
        fn protect(&self, _: &[u8]) -> std::io::Result<Vec<u8>> {
            panic!("device code must not persist a pairing before confirmation")
        }
        fn unprotect(&self, _: &[u8]) -> std::io::Result<Vec<u8>> {
            panic!("device code must not read stored pairing data")
        }
    }
    fn install_receiver(driver: &mut Driver, generation: u64, deadline: tokio::time::Instant) {
        driver.receiver_generation = generation;
        driver.receiver = Some(Receiver {
            view: DeviceCodeView {
                link: "https://example.invalid/demo".into(),
                expires_at: 1000,
            },
            deadline,
            task: tokio::spawn(std::future::pending()),
        });
    }
    fn invite() -> device_code::Outcome {
        device_code::Outcome::Invite(format!(
            "yorozu://pair?v=3&relay=wss%3A%2F%2Frelay.example.invalid&key={}&token=AAAA&room={}&secret=AAAA",
            b64([0x44; 32]), b64([0x55; 32]),
        ))
    }
    #[tokio::test]
    async fn stale_stopped_and_expired_receivers_cannot_confirm_or_overwrite_new_receivers() {
        let (handle, mut driver) = Driver::new(
            Arc::new(SystemPlatform {
                dir: std::env::temp_dir(),
            }),
            Box::new(NoWrites),
            Options::default(),
            "test",
            |_| {},
        );
        let end = tokio::time::Instant::now() + Duration::from_secs(60);
        install_receiver(&mut driver, 2, end);
        driver.device_code_finished(1, invite());
        driver.publish();
        assert!(matches!(handle.snapshot().pairing, PairingView::Unpaired));
        assert!(handle.snapshot().device_code.is_some());

        driver.receiver = None;
        driver.device_code_finished(2, invite());
        driver.publish();
        assert!(matches!(handle.snapshot().pairing, PairingView::Unpaired));
        assert!(handle.snapshot().device_code.is_none());

        install_receiver(&mut driver, 3, tokio::time::Instant::now());
        driver.device_code_finished(3, invite());
        driver.publish();
        assert!(matches!(handle.snapshot().pairing, PairingView::Unpaired));
        assert!(handle.snapshot().notice.unwrap().text.contains("expired"));
        assert!(handle.snapshot().device_code.is_none());

        install_receiver(&mut driver, 4, end);
        driver.device_code_finished(4, invite());
        driver.publish();
        let snapshot = handle.snapshot();
        assert!(
            matches!(snapshot.pairing, PairingView::Confirming {fingerprint, ..} if fingerprint == "4444 4444 4444 4444")
        );
        assert!(snapshot.device_code.is_none());
        assert!(driver.record.is_none());
        assert!(driver.socket.is_none());
    }
}

#[cfg(all(test, feature = "insecure-plaintext-store"))]
#[path = "../tests/pq/negotiation.rs"]
mod pq_tests;
