#[cfg(target_os = "macos")]
use crate::import_macos::{ImportedPairing, InteractiveOutcome, KeychainBytes};
use crate::{
    connection::{self, Effect, Event, EventKind, Machine, Payload, State, Timer},
    device_code, devices,
    direct::{self, DirectConfig, DirectEvent, DirectHints, DirectRoute, DriverDirect},
    events::{Envelope, PeerInfo},
    events::{Message as ChatMessage, ReadCursor},
    frame::{b64, Frame},
    host,
    i18n::{self, Locale},
    liveness::{self, ResendOutcome},
    model::{valid_id, Attachment},
    outbox, outgoing,
    pairing::{self, Effect as PairEffect, Event as PairEvent},
    platform::Platform,
    reads,
    store::{DirectRecovery, FileStore, Loaded, Pairing, Protector, Standing},
    sync, transfer, unread,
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

mod race;

#[derive(Clone, Debug)]
pub enum Command {
    SubmitLink(String),
    StartDeviceCode,
    StopDeviceCode,
    Confirm,
    Cancel,
    Forget,
    PairAgain,
    ImportPairing,
    SkipImport,
    PairWithThisMac,
    Retry,
    Drop,
    Quit,
    NewConversation(Option<String>),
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
    SendAttachments {
        conv_id: String,
        text: String,
        files: Vec<transfer::OutgoingFile>,
    },
    RetryUpload,
    FetchAttachment(Attachment),
    Focus(bool),
    ConnectDirect(Option<String>),
    ConnectRelay,
    RefreshDevices,
    SetDevicePush {
        id: String,
        push: bool,
    },
    RenameDevice {
        id: String,
        name: String,
    },
    SetSection {
        conv_id: String,
        section: String,
    },
    RemoveDevice(String),
    RequestInvite,
    RevokeThisDevice,
    React {
        conv_id: String,
        message_id: String,
        emoji: String,
    },
    DismissSignIn(Vec<String>),
    RefreshCrons,
    AckErased(u64),
    Erase(String),
    Rename {
        conv_id: String,
        title: String,
    },
    Search(String),
    SetLocalNetwork(bool),
    ExplainLocalNetwork,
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
    Reply {
        conv_id: String,
        title: String,
        text: String,
    },
    Read {
        conv_id: String,
        read_up_to: Option<i64>,
    },
}
#[derive(Clone)]
pub struct Handle {
    tx: mpsc::UnboundedSender<Input>,
    snapshot: Arc<RwLock<Snapshot>>,
    direct_route: Arc<RwLock<DirectRoute>>,
    direct_hints: Arc<RwLock<Option<DirectHints>>>,
    closed: Arc<std::sync::Mutex<bool>>,
    locale: Arc<RwLock<Locale>>,
}
impl Handle {
    pub fn locale(&self) -> Locale {
        *self.locale.read().unwrap_or_else(|e| e.into_inner())
    }
    pub fn close_sends(&self) {
        *self.closed.lock().unwrap_or_else(|e| e.into_inner()) = true;
    }
    pub fn command(&self, cmd: Command) -> Result<(), String> {
        let admission = matches!(
            cmd,
            Command::SendMessage { .. }
                | Command::RetryMessage { .. }
                | Command::ResendMessage { .. }
                | Command::SendAttachments { .. }
        );
        self.enqueue(Input::Command(cmd), admission)
    }
    fn enqueue(&self, input: Input, admission: bool) -> Result<(), String> {
        let admission = admission.then(|| self.closed.lock().unwrap_or_else(|e| e.into_inner()));
        if admission.as_deref() == Some(&true) {
            return Err(i18n::lookup(
                self.locale(),
                "Yorozu is quitting, so this message was not sent",
            )
            .to_owned());
        }
        self.tx
            .send(input)
            .map_err(|_| i18n::lookup(self.locale(), "connection driver stopped").to_owned())
    }
    pub async fn send_attachments(
        &self,
        conv_id: String,
        text: String,
        files: Vec<transfer::OutgoingFile>,
    ) -> Result<(), String> {
        let (reply, result) = tokio::sync::oneshot::channel();
        self.enqueue(
            Input::AdmitAttachments {
                conv_id,
                text,
                files,
                reply,
            },
            true,
        )?;
        result
            .await
            .map_err(|_| i18n::lookup(self.locale(), "connection driver stopped").to_owned())?
    }
    pub fn snapshot(&self) -> Snapshot {
        self.snapshot
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }
    pub fn direct_route(&self) -> DirectRoute {
        *self.direct_route.read().unwrap_or_else(|e| e.into_inner())
    }
    pub fn direct_hints(&self) -> Option<DirectHints> {
        self.direct_hints
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }
    pub fn fetch_attachment(&self, attachment: Attachment) -> Result<(), String> {
        self.command(Command::FetchAttachment(attachment))
    }
    pub fn notice(&self, text: &str) {
        let mut snapshot = self.snapshot.write().unwrap_or_else(|e| e.into_inner());
        let seq = snapshot.notice.as_ref().map_or(1, |n| n.seq + 1);
        snapshot.notice = Some(Notice {
            seq,
            text: text.into(),
        });
    }
    pub fn unread(&self) -> u32 {
        self.snapshot
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .unread
    }
    pub async fn unsent(&self) -> Option<usize> {
        let (tx, rx) = tokio::sync::oneshot::channel();
        self.tx.send(Input::Unsent(tx)).ok()?;
        rx.await.ok()
    }
}
#[derive(Clone, Copy)]
pub struct Options {
    pub fast: bool,
    pub direct_enabled: bool,
}
impl Default for Options {
    fn default() -> Self {
        Self {
            fast: false,
            direct_enabled: direct::DIRECT_ENABLED,
        }
    }
}
enum Input {
    AdmitAttachments {
        conv_id: String,
        text: String,
        files: Vec<transfer::OutgoingFile>,
        reply: tokio::sync::oneshot::Sender<Result<(), String>>,
    },
    Unsent(tokio::sync::oneshot::Sender<usize>),
    Command(Command),
    Socket(u64, SocketEvent),
    Direct(DirectEvent),
    DeviceCode(u64, device_code::Outcome),
    Timer(Timer, u64),
    DevicesLater(devices::Event),
    Reaction(u64, bool),
    Race(u64, race::RaceEvent),
    #[cfg(target_os = "macos")]
    ImportFinished(u64, InteractiveOutcome, Option<KeychainBytes>),
    #[cfg(target_os = "macos")]
    ImportTimeout(u64),
    #[cfg(target_os = "macos")]
    LocalPair(u64, Result<(crate::link::Link, String), &'static str>),
}
pub(crate) struct Settle {
    id: u64,
    tx: mpsc::UnboundedSender<Input>,
    done: bool,
}
impl Settle {
    fn finish(mut self, sent: bool) {
        self.done = true;
        let _ = self.tx.send(Input::Reaction(self.id, sent));
    }
}
impl Drop for Settle {
    fn drop(&mut self) {
        if !self.done {
            let _ = self.tx.send(Input::Reaction(self.id, false));
        }
    }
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

fn pairing_key(record: &crate::store::Pairing) -> Option<String> {
    use sha2::{Digest, Sha256};
    if !record.valid() {
        return None;
    }
    let (ed, _, host) = record.keys()?;
    let ed = zeroize::Zeroizing::new(ed);
    let mut hash = Sha256::new();
    hash.update(b"yorozu-liveness-v2\0");
    hash.update((record.room.len() as u64).to_be_bytes());
    hash.update(record.room.as_bytes());
    hash.update(host);
    hash.update(wire::signing_public(&ed));
    Some(format!("v2:{:x}", hash.finalize()))
}

fn host_sign_in_id(host_key: &str) -> String {
    use sha1::{Digest as _, Sha1};
    const NAMESPACE: uuid::Uuid = uuid::uuid!("6c48cdcf-7bf9-4ea1-91b7-458982784f56");
    let mut hash = Sha1::new();
    hash.update(NAMESPACE.as_bytes());
    hash.update(host_key.as_bytes());
    let bytes = hash.finalize();
    uuid::Builder::from_sha1_bytes(bytes[..16].try_into().expect("16 bytes"))
        .into_uuid()
        .to_string()
}

pub struct Driver {
    platform: Arc<dyn Platform>,
    store: FileStore,
    options: Options,
    locale: Locale,
    notify: Arc<dyn Fn(Notification) + Send + Sync>,
    handle: Handle,
    rx: mpsc::UnboundedReceiver<Input>,
    pairing: pairing::State,
    receiver: Option<Receiver>,
    receiver_generation: u64,
    conn: Machine,
    record: Option<Pairing>,
    socket: Option<JoinHandle<()>>,
    outgoing: outgoing::Queue,
    timers: HashMap<Timer, JoinHandle<()>>,
    handshake: Option<PendingHandshake>,
    session: Option<Session>,
    host_peer: Option<PeerInfo>,
    chat: sync::Machine,
    outbox: outbox::Machine,
    reads: reads::Machine,
    liveness: liveness::Machine,
    host_capabilities: Option<Vec<String>>,
    transfers: transfer::Machine,
    host: host::Machine,
    unread: unread::Tally,
    open_read: Option<String>,
    drop_on_accepted: Option<String>,
    direct: DriverDirect,
    deferred_terminal: Option<connection::Terminal>,
    owns_direct_attempt: bool,
    direct_refresh_notified: bool,
    devices: devices::Machine,
    devices_generation: u64,
    host_reactions: bool,
    reactions_pending: Vec<(u64, String, String)>,
    reaction_seq: u64,
    crons: crate::crons::State,
    search: String,
    searched: Option<(String, u64)>,
    race: race::Race,
    #[cfg(target_os = "macos")]
    importer: Option<crate::import_macos::Importer>,
    #[cfg(target_os = "macos")]
    import_generation: u64,
    #[cfg(target_os = "macos")]
    import_timer: Option<JoinHandle<()>>,
    #[cfg(target_os = "macos")]
    import_worker: Option<(std::time::Instant, Arc<std::sync::atomic::AtomicBool>)>,
    #[cfg(target_os = "macos")]
    import_marker: Option<crate::import_macos::ImportMarker>,
    #[cfg(target_os = "macos")]
    local_pair_port: u16,
    #[cfg(target_os = "macos")]
    local_pair_generation: u64,
    #[cfg(target_os = "macos")]
    local_pair_task: Option<JoinHandle<()>>,
    #[cfg(target_os = "macos")]
    local_pair: Option<(crate::link::Link, String)>,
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
        let locale = Locale::system();
        let handle = Handle {
            tx,
            snapshot: Arc::new(RwLock::new(Snapshot::initial(crate::VERSION, build))),
            direct_route: Arc::new(RwLock::new(DirectRoute::Relay)),
            direct_hints: Arc::new(RwLock::new(None)),
            closed: Default::default(),
            locale: Arc::new(RwLock::new(locale)),
        };
        let dir = platform.data_dir();
        let store = FileStore::new(dir.clone(), protector);
        let transfers = transfer::Machine::new(dir.clone()).with_locale(locale);
        let host = host::Machine::load(&dir);
        let driver = Self {
            platform,
            store,
            options,
            locale,
            notify: Arc::new(notify),
            handle: handle.clone(),
            rx,
            pairing: pairing::State::Unpaired,
            receiver: None,
            receiver_generation: 0,
            conn: Machine::new(Standing::CodeOnly),
            record: None,
            socket: None,
            outgoing: Default::default(),
            timers: HashMap::new(),
            handshake: None,
            session: None,
            host_peer: None,
            chat: sync::Machine::default(),
            outbox: outbox::Machine::with_locale(locale),
            reads: reads::Machine::default(),
            liveness: liveness::Machine::with_locale(locale),
            host_capabilities: None,
            transfers,
            host,
            unread: unread::Tally::default(),
            open_read: None,
            drop_on_accepted: None,
            direct: DriverDirect::new(dir.clone(), options.direct_enabled),
            deferred_terminal: None,
            owns_direct_attempt: false,
            direct_refresh_notified: false,
            devices: devices::Machine::with_locale(locale),
            devices_generation: 0,
            host_reactions: false,
            reactions_pending: Vec::new(),
            reaction_seq: 0,
            crons: Default::default(),
            search: String::new(),
            searched: None,
            race: race::Race::new(dir),
            #[cfg(target_os = "macos")]
            importer: None,
            #[cfg(target_os = "macos")]
            import_generation: 0,
            #[cfg(target_os = "macos")]
            import_timer: None,
            #[cfg(target_os = "macos")]
            import_worker: None,
            #[cfg(target_os = "macos")]
            import_marker: None,
            #[cfg(target_os = "macos")]
            local_pair_port: direct::DEFAULT_PORT,
            #[cfg(target_os = "macos")]
            local_pair_generation: 0,
            #[cfg(target_os = "macos")]
            local_pair_task: None,
            #[cfg(target_os = "macos")]
            local_pair: None,
        };
        (handle, driver)
    }
    pub fn with_locale(mut self, locale: Locale) -> Self {
        self.set_locale(locale);
        self
    }
    pub fn set_locale(&mut self, locale: Locale) {
        self.locale = locale;
        *self
            .handle
            .locale
            .write()
            .unwrap_or_else(|e| e.into_inner()) = locale;
        self.outbox.set_locale(locale);
        self.liveness.set_locale(locale);
        self.transfers.set_locale(locale);
        self.devices.set_locale(locale);
    }
    #[cfg(target_os = "macos")]
    pub fn with_local_pair_port(mut self, port: u16) -> Self {
        self.local_pair_port = port;
        self
    }
    #[cfg(target_os = "macos")]
    pub fn with_macos_importer(mut self, importer: crate::import_macos::Importer) -> Self {
        self.importer = Some(importer);
        self
    }
    fn launch(&mut self) {
        (self.notify)(Notification::Pairing("Unpaired"));
        let loaded = self.store.load();
        #[cfg(target_os = "macos")]
        {
            self.import_marker = crate::import_macos::load_marker_record(&self.store.dir);
        }
        #[cfg(target_os = "macos")]
        if matches!(loaded, Loaded::Missing) && self.try_launch_import() {
            self.publish();
            return;
        }
        if let Loaded::Pairing(record) = &loaded {
            if record.secret.is_none()
                && pairing_key(record).is_none_or(|key| {
                    self.liveness
                        .load_file(&self.platform.data_dir(), &key)
                        .is_err()
                })
            {
                self.notice_key(liveness::LOAD_FAILED);
            }
            match self.transfers.restore_pending() {
                Ok(messages) => {
                    for (message, failed) in messages {
                        self.outbox_event(match failed {
                            None => outbox::Event::Send(message),
                            Some(reason) => outbox::Event::Restore(message, reason),
                        });
                    }
                }
                Err(e) => self.notice(&e.to_string()),
            }
            self.record = Some(record.clone());
            self.direct.load_hints(&record.room);
            let recovery = record.recovery();
            self.conn = Machine {
                pq: record.pq,
                direct_paired: recovery == Some(DirectRecovery::HostAccepted),
                retried_as_known: matches!(
                    recovery,
                    Some(DirectRecovery::HostAccepted | DirectRecovery::AwaitingRelayVerdict)
                ),
                ..Machine::new(record.standing)
            };
        }
        self.pair_event(PairEvent::Launch(loaded));
        self.publish();
    }
    pub async fn run(mut self) {
        self.launch();
        self.run_loop().await;
    }
    async fn run_loop(mut self) {
        let mut tick = tokio::time::interval(Duration::from_secs(1));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let delivery_timeout = Duration::from_secs(if self.options.fast { 1 } else { 60 });
        loop {
            let input = tokio::select! {
                input = self.rx.recv() => match input { Some(input) => input, None => break },
                _ = tick.tick() => {
                    self.tick(delivery_timeout);
                    continue;
                }
            };
            match input {
                Input::Command(Command::Quit) => break,
                Input::AdmitAttachments {
                    conv_id,
                    text,
                    files,
                    reply,
                } => {
                    let mut effects = Vec::new();
                    let result = self.transfers.handle_send_files(
                        conv_id,
                        uuid::Uuid::new_v4().to_string(),
                        text,
                        files,
                        self.platform.now_ms(),
                        &mut effects,
                    );
                    self.transfer_effects(effects);
                    let _ = reply.send(result.map_err(|e| e.localized(self.locale)));
                }
                Input::Unsent(reply) => {
                    let _ = reply.send(self.unsent());
                    continue;
                }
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
                    Command::ImportPairing => {
                        #[cfg(target_os = "macos")]
                        self.import_pairing();
                    }
                    Command::SkipImport => {
                        #[cfg(target_os = "macos")]
                        self.skip_import();
                    }
                    Command::PairWithThisMac => {
                        #[cfg(target_os = "macos")]
                        self.pair_with_this_mac();
                    }
                    Command::Retry => {
                        if matches!(
                            self.pairing,
                            pairing::State::Paired | pairing::State::Pairing
                        ) && matches!(
                            self.conn.state,
                            State::Idle(Some(
                                connection::Terminal::UpdateRequired
                                    | connection::Terminal::Replaced
                            ))
                        ) {
                            self.conn_event(EventKind::Start, None);
                        }
                    }
                    Command::Drop => self.drop_session(),
                    Command::NewConversation(id) => {
                        let id = id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
                        if valid_id(&id) {
                            self.sync_event(sync::Event::New(id.clone()));
                            (self.notify)(Notification::Chat(json!({"ev":"conv","convId":id})));
                        }
                    }
                    Command::OpenConversation(id) => {
                        if id.as_deref().is_none_or(valid_id) {
                            if let Some(conv_id) = &id {
                                (self.notify)(Notification::Read {
                                    conv_id: conv_id.clone(),
                                    read_up_to: None,
                                });
                            }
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
                                attachments: None,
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
                    Command::SendAttachments {
                        conv_id,
                        text,
                        files,
                    } => {
                        let message_id = uuid::Uuid::new_v4().to_string();
                        self.transfer_event(transfer::Event::SendFiles {
                            conv_id,
                            message_id,
                            text,
                            files,
                        });
                    }
                    Command::RetryUpload => self.transfer_event(transfer::Event::Resume),
                    Command::FetchAttachment(attachment) => self.fetch(attachment),
                    Command::Focus(focused) => self.focus(focused),
                    Command::RenameDevice { id, name } => {
                        if self.can_organize() {
                            self.devices_event(devices::Event::Rename { id, name });
                        }
                    }
                    Command::SetSection { conv_id, section } => {
                        if valid_id(&conv_id) && self.can_organize() {
                            self.sync_event(sync::Event::Section { conv_id, section });
                        }
                    }
                    Command::RefreshDevices => self.devices_event(devices::Event::Refresh),
                    Command::SetDevicePush { id, push } => self.set_device_push(id, push),
                    Command::RemoveDevice(id) => self.devices_event(devices::Event::Remove(id)),
                    Command::RequestInvite => {
                        self.devices_generation = self.devices_generation.wrapping_add(1);
                        self.devices_event(devices::Event::RequestInvite(self.devices_generation))
                    }
                    Command::RevokeThisDevice => {
                        self.devices_generation = self.devices_generation.wrapping_add(1);
                        self.devices_event(devices::Event::RevokeSelf(self.devices_generation))
                    }
                    Command::React {
                        conv_id,
                        message_id,
                        emoji,
                    } => self.react(conv_id, message_id, emoji),
                    Command::DismissSignIn(shown) => {
                        let now = self.platform.now_ms();
                        let saved = match self.record.as_ref().and_then(host::instance) {
                            Some(pairing) => self.host.dismiss(now, &shown, &pairing),
                            None => Ok(()),
                        };
                        if saved.is_err() {
                            self.notice_key(host::SAVE_FAILED);
                        }
                    }
                    Command::Erase(conv_id) => self.erase(conv_id),
                    Command::AckErased(seq) => self.chat.acknowledge(seq),
                    Command::RefreshCrons => self.refresh_crons(),
                    Command::Rename { conv_id, title } => self.rename(conv_id, title),
                    Command::Search(query) => {
                        if query.chars().count() <= crate::search::MAX_QUERY {
                            self.search = query;
                        }
                    }
                    Command::ConnectDirect(url) => self.connect_direct(url),
                    Command::ConnectRelay => self.connect_relay(),
                    Command::SetLocalNetwork(allowed) => self.set_local_network(allowed),
                    Command::ExplainLocalNetwork => self.explain_local_network(),
                    Command::Quit => unreachable!(),
                },
                Input::Race(round, event) => self.race_event(round, event),
                Input::Direct(event) => self.handle_direct_event(event),
                Input::DeviceCode(generation, result) => {
                    self.device_code_finished(generation, result)
                }
                Input::DevicesLater(event) => self.devices_event(event),
                Input::Timer(timer, generation) => self.timer_fired(timer, generation),
                Input::Reaction(id, sent) => self.reaction_settled(id, sent),
                #[cfg(target_os = "macos")]
                Input::ImportFinished(generation, outcome, wrapped) => {
                    self.import_finished(generation, outcome, wrapped)
                }
                #[cfg(target_os = "macos")]
                Input::ImportTimeout(generation) => self.import_timed_out(generation),
                #[cfg(target_os = "macos")]
                Input::LocalPair(generation, result) => {
                    self.local_pair_finished(generation, result)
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
        self.race_end();
        self.direct.stop();
        self.close();
        #[cfg(target_os = "macos")]
        if let Some(task) = self.import_timer.take() {
            task.abort();
        }
        #[cfg(target_os = "macos")]
        if let Some((_, cancelled)) = self.import_worker.take() {
            cancelled.store(true, std::sync::atomic::Ordering::Release);
        }
        #[cfg(target_os = "macos")]
        if let Some(task) = self.local_pair_task.take() {
            task.abort();
        }
        for (_, task) in self.timers.drain() {
            task.abort();
        }
    }
    fn tick(&mut self, delivery_timeout: Duration) {
        let now = self.platform.now_ms();
        let mut changed = self.race_poll();
        if self.conn.state == State::Open && self.outbox.delivery_overdue(delivery_timeout) {
            self.conn_event(EventKind::DeliveryTimeout, None);
            changed = true;
        }
        if self.chat.due(now) {
            self.sync_event(sync::Event::Tick);
            changed = true;
        }
        if self.liveness.due(now) && self.liveness.tick(now) {
            changed = true;
        }
        if self.transfers.due(now) {
            self.transfer_event(transfer::Event::Tick);
            changed = true;
        }
        if changed {
            self.publish();
        }
    }
    fn timer_fired(&mut self, timer: Timer, generation: u64) {
        let waited = timer == Timer::Backoff && self.conn.state == State::Backoff;
        self.conn_event(EventKind::Timer(timer), Some(generation));
        if waited && self.conn.state == State::Dialing {
            self.race_recover(false);
        }
    }
    #[cfg(target_os = "macos")]
    fn set_pairing_state(&mut self, next: pairing::State) {
        if self.pairing != next {
            self.pairing = next;
            if self.pairing != pairing::State::Unpaired {
                self.receiver = None;
            }
            (self.notify)(Notification::Pairing(self.pairing.name()));
        }
    }
    #[cfg(target_os = "macos")]
    fn try_launch_import(&mut self) -> bool {
        use crate::import_macos::{fingerprint, MarkerState, Outcome, QuietOutcome};
        let Some(importer) = self.importer.clone() else {
            return false;
        };
        let marker = self.import_marker.clone();
        if marker
            .as_ref()
            .is_some_and(|m| m.state == MarkerState::Declined)
        {
            return false;
        }
        match importer.quiet_check() {
            QuietOutcome::Ready(imported) => {
                if fingerprint(imported.as_pairing())
                    .is_some_and(|fp| marker.is_some_and(|m| m.tombstones(&fp)))
                {
                    importer.log_outcome(Outcome::Tombstoned, None);
                    return false;
                }
                self.start_import(importer, Some(imported));
                true
            }
            QuietOutcome::NeedsInteraction => {
                if marker.is_some_and(|m| m.is_tombstone()) {
                    importer.log_outcome(Outcome::Tombstoned, None);
                    return false;
                }
                self.set_pairing_state(pairing::State::ImportOffer);
                true
            }
            QuietOutcome::Unavailable => false,
        }
    }
    #[cfg(target_os = "macos")]
    fn write_marker(
        &mut self,
        state: crate::import_macos::MarkerState,
        fp: Option<String>,
    ) -> bool {
        let marker = crate::import_macos::ImportMarker { state, fp };
        let saved = crate::import_macos::save_marker_record(&self.store.dir, &marker).is_ok();
        self.import_marker = Some(marker);
        saved
    }
    #[cfg(target_os = "macos")]
    fn decline_import(&mut self) -> bool {
        self.import_marker
            .as_ref()
            .is_some_and(|m| m.is_tombstone())
            || self.write_marker(crate::import_macos::MarkerState::Declined, None)
    }
    #[cfg(target_os = "macos")]
    fn imported(&self) -> bool {
        use crate::import_macos::{fingerprint, MarkerState};
        match (&self.import_marker, &self.record) {
            (Some(marker), Some(record)) if marker.state == MarkerState::Imported => {
                marker.fp.is_none() || marker.fp == fingerprint(record)
            }
            _ => false,
        }
    }
    #[cfg(target_os = "macos")]
    fn bury_import(&mut self, state: crate::import_macos::MarkerState) {
        use crate::import_macos::{fingerprint, MarkerState, Outcome};
        let Some(marker) = &self.import_marker else {
            return;
        };
        if marker.state != MarkerState::Imported {
            return;
        }
        let Some(fp) = marker
            .fp
            .clone()
            .or_else(|| self.record.as_ref().and_then(fingerprint))
        else {
            return;
        };
        if !self.write_marker(state, Some(fp)) {
            if let Some(importer) = &self.importer {
                importer.log_outcome(Outcome::SaveFailed, None);
            }
        }
    }
    #[cfg(target_os = "macos")]
    fn import_event(&self, event: PairEvent) -> PairEvent {
        if !self.imported() {
            return event;
        }
        match event {
            PairEvent::Terminal(
                connection::Terminal::Revoked | connection::Terminal::PairingFailed,
            ) => PairEvent::ImportRejected,
            PairEvent::Forget => PairEvent::ForgetImported,
            other => other,
        }
    }
    #[cfg(target_os = "macos")]
    fn pair_with_this_mac(&mut self) {
        if !self.direct.enabled()
            || self.pairing != pairing::State::Unpaired
            || self.local_pair_task.is_some()
        {
            return;
        }
        self.local_pair_generation = self.local_pair_generation.wrapping_add(1);
        let generation = self.local_pair_generation;
        let port = self.local_pair_port;
        let platform = self.platform.clone();
        let tx = self.handle.tx.clone();
        self.local_pair_task = Some(tokio::spawn(async move {
            let result = crate::local_pair::pair(port, crate::local_pair::TIMEOUT, platform).await;
            let _ = tx.send(Input::LocalPair(generation, result));
        }));
    }
    #[cfg(target_os = "macos")]
    fn local_pair_finished(
        &mut self,
        generation: u64,
        result: Result<(crate::link::Link, String), &'static str>,
    ) {
        if generation != self.local_pair_generation {
            return;
        }
        self.local_pair_task = None;
        if self.pairing != pairing::State::Unpaired {
            return;
        }
        match result {
            Ok((link, url)) => {
                self.local_pair = Some((link.clone(), url));
                self.set_pairing_state(pairing::State::Confirming(link));
            }
            Err(text) => self.notice_key(text),
        }
    }
    #[cfg(target_os = "macos")]
    fn import_pairing(&mut self) {
        use crate::import_macos::{QuietOutcome, NOTICE_DIALOG_OPEN, NOTICE_UNAVAILABLE};
        let Some(importer) = self.importer.clone() else {
            return;
        };
        match self.pairing {
            pairing::State::ImportOffer => self.start_import(importer, None),
            pairing::State::Unpaired if self.import_worker.is_some() => {
                self.notice_key(NOTICE_DIALOG_OPEN);
            }
            pairing::State::Unpaired => {
                self.receiver = None;
                match importer.quiet_check() {
                    QuietOutcome::Ready(imported) => self.start_import(importer, Some(imported)),
                    QuietOutcome::NeedsInteraction => {
                        self.set_pairing_state(pairing::State::ImportOffer);
                    }
                    QuietOutcome::Unavailable => {
                        self.notice_key(NOTICE_UNAVAILABLE);
                    }
                }
            }
            _ => {}
        }
    }
    #[cfg(target_os = "macos")]
    fn start_import(
        &mut self,
        importer: crate::import_macos::Importer,
        ready: Option<ImportedPairing>,
    ) {
        use crate::import_macos::{Outcome, NOTICE_UNAVAILABLE};
        use std::sync::atomic::{AtomicBool, Ordering};
        self.import_generation = self.import_generation.wrapping_add(1);
        let generation = self.import_generation;
        let timeout = importer.timeout();
        let deadline = std::time::Instant::now() + timeout;
        let cancelled = Arc::new(AtomicBool::new(false));
        let stopped = cancelled.clone();
        let worker = importer.clone();
        let store = self.store.clone();
        let tx = self.handle.tx.clone();
        if std::thread::Builder::new()
            .name("yorozu-keychain-import".into())
            .spawn(move || {
                let outcome = match ready {
                    Some(record) => InteractiveOutcome::Ready(record),
                    None => worker.read_interactive(),
                };
                let wrapped = match &outcome {
                    InteractiveOutcome::Ready(record)
                        if !stopped.load(Ordering::Acquire)
                            && std::time::Instant::now() < deadline =>
                    {
                        store.prepare_import(record).ok().map(KeychainBytes::new)
                    }
                    _ => None,
                };
                let _ = tx.send(Input::ImportFinished(generation, outcome, wrapped));
            })
            .is_err()
        {
            importer.log_outcome(Outcome::KeychainError, None);
            self.set_pairing_state(pairing::State::Unpaired);
            self.notice_key(NOTICE_UNAVAILABLE);
            return;
        }
        self.set_pairing_state(pairing::State::Importing);
        self.import_worker = Some((deadline, cancelled));
        let tx = self.handle.tx.clone();
        self.import_timer = Some(tokio::spawn(async move {
            tokio::time::sleep_until(deadline.into()).await;
            let _ = tx.send(Input::ImportTimeout(generation));
        }));
    }
    #[cfg(target_os = "macos")]
    fn skip_import(&mut self) {
        use crate::import_macos::Outcome;
        let Some(importer) = self.importer.clone() else {
            return;
        };
        if !matches!(
            self.pairing,
            pairing::State::ImportOffer | pairing::State::Importing
        ) {
            return;
        }
        if let Some((_, cancelled)) = &self.import_worker {
            cancelled.store(true, std::sync::atomic::Ordering::Release);
        }
        self.import_generation = self.import_generation.wrapping_add(1);
        if let Some(task) = self.import_timer.take() {
            task.abort();
        }
        if !self.decline_import() {
            importer.log_outcome(Outcome::SaveFailed, None);
        } else {
            importer.log_outcome(Outcome::Declined, None);
        }
        self.set_pairing_state(pairing::State::Unpaired);
    }
    #[cfg(target_os = "macos")]
    fn import_finished(
        &mut self,
        generation: u64,
        outcome: InteractiveOutcome,
        wrapped: Option<KeychainBytes>,
    ) {
        use crate::import_macos::{InteractiveOutcome, Outcome, NOTICE_DENIED, NOTICE_UNAVAILABLE};
        let Some((deadline, _)) = self.import_worker.take() else {
            return;
        };
        if std::time::Instant::now() >= deadline {
            self.import_timed_out(generation);
        }
        if generation != self.import_generation || self.pairing != pairing::State::Importing {
            return;
        }
        if let Some(task) = self.import_timer.take() {
            task.abort();
        }
        match outcome {
            InteractiveOutcome::Ready(imported) => self.complete_import(imported, wrapped),
            InteractiveOutcome::Denied => {
                if !self.decline_import() {
                    if let Some(importer) = &self.importer {
                        importer.log_outcome(Outcome::SaveFailed, None);
                    }
                }
                self.set_pairing_state(pairing::State::Unpaired);
                self.notice_key(NOTICE_DENIED);
            }
            InteractiveOutcome::Failed => {
                self.set_pairing_state(pairing::State::Unpaired);
                self.notice_key(NOTICE_UNAVAILABLE);
            }
        }
    }
    #[cfg(target_os = "macos")]
    fn import_timed_out(&mut self, generation: u64) {
        use crate::import_macos::{Outcome, NOTICE_TIMEOUT};
        if generation != self.import_generation || self.pairing != pairing::State::Importing {
            return;
        }
        if let Some((_, cancelled)) = &self.import_worker {
            cancelled.store(true, std::sync::atomic::Ordering::Release);
        }
        self.import_generation = self.import_generation.wrapping_add(1);
        self.import_timer = None;
        if let Some(importer) = &self.importer {
            importer.log_outcome(Outcome::Timeout, None);
        }
        self.set_pairing_state(pairing::State::Unpaired);
        self.notice_key(NOTICE_TIMEOUT);
    }
    #[cfg(target_os = "macos")]
    fn complete_import(&mut self, imported: ImportedPairing, wrapped: Option<KeychainBytes>) {
        use crate::import_macos::{fingerprint, MarkerState, Outcome};
        if !wrapped.is_some_and(|bytes| self.store.commit(bytes.as_slice()).is_ok()) {
            if let Some(importer) = &self.importer {
                importer.log_outcome(Outcome::SaveFailed, None);
            }
            self.set_pairing_state(pairing::State::Unpaired);
            self.notice_key(pairing::S13);
            return;
        }
        if !self.write_marker(MarkerState::Imported, fingerprint(imported.as_pairing())) {
            if let Some(importer) = &self.importer {
                importer.log_outcome(Outcome::SaveFailed, None);
            }
        }
        if let Some(importer) = &self.importer {
            importer.log_outcome(Outcome::Imported, None);
        }
        let record = imported.into_inner();
        self.record = Some(record.clone());
        self.conn = Machine {
            pq: record.pq,
            socket_generation: self.conn.socket_generation,
            timer_generations: self.conn.timer_generations,
            ..Machine::new(record.standing)
        };
        self.file_notice();
        self.pair_event(PairEvent::Launch(Loaded::Pairing(record)));
    }
    fn drop_session(&mut self) {
        if self.direct.is_open() || self.direct.is_pending() {
            self.drop_direct();
        } else {
            self.conn_event(EventKind::Error, None);
        }
    }
    fn set_device_push(&mut self, id: String, push: bool) {
        if self.direct.is_open() {
            self.notice_key(direct::RELAY_ONLY);
        } else {
            self.devices_event(devices::Event::SetPush { id, push });
        }
    }
    fn refresh_crons(&mut self) {
        if self.conn.state == State::Open || self.direct.is_open() {
            self.send_envelope(&Envelope::CronList(Default::default()));
        }
    }
    fn erase(&mut self, conv_id: String) {
        if !valid_id(&conv_id) {
            return;
        }
        if self.direct.is_open() {
            self.notice_key(direct::RELAY_ONLY);
        } else if self.conn.state == State::Open {
            self.sync_event(sync::Event::Erase(conv_id));
        }
    }
    fn rename(&mut self, conv_id: String, title: String) {
        if !valid_id(&conv_id) {
            return;
        }
        if self.direct.is_open() {
            self.notice_key(direct::RELAY_ONLY);
        } else if self.conn.state == State::Open {
            self.sync_event(sync::Event::Rename { conv_id, title });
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
            self.notice_key("This pairing code expired. Show a new code to try again.");
            return;
        }
        match result {
            device_code::Outcome::Invite(link) => self.pair_event(PairEvent::LinkSubmitted(link)),
            device_code::Outcome::Invalid => self.notice_key("This code did not receive a valid Windows pairing link. Show a new code and try again."),
            device_code::Outcome::Expired => self.notice_key("This pairing code expired. Show a new code to try again."),
        }
    }
    fn create_pairing(&mut self, link: crate::link::Link) {
        let mut ed = [0; 32];
        let mut x = [0; 32];
        self.platform.random_bytes(&mut ed);
        self.platform.random_bytes(&mut x);
        let record = Pairing::new(&link, ed, x);
        if self.store.save(&record).is_err() {
            self.pair_event(PairEvent::SaveFailed { initial: true });
            return;
        }
        if let Some(hints) = link.hints {
            self.direct.save_hints(&record.room, *hints);
        }
        self.record = Some(record);
        self.conn = Machine {
            pq: link.pq,
            socket_generation: self.conn.socket_generation,
            timer_generations: self.conn.timer_generations,
            ..Machine::new(Standing::CodeOnly)
        };
        self.file_notice();
        self.race_start(false);
    }
    fn pair_event(&mut self, event: PairEvent) {
        if matches!(
            event,
            PairEvent::Terminal(connection::Terminal::PairingFailed)
        ) && self.record.as_ref().and_then(Pairing::recovery) == Some(DirectRecovery::Attempted)
        {
            self.race_end();
            self.notice_key(direct::UNCONFIRMED);
            return;
        }
        #[cfg(target_os = "macos")]
        if matches!(event, PairEvent::Confirm)
            && matches!(self.pairing, pairing::State::Confirming(_))
            && self.import_worker.is_some()
        {
            self.notice_key(crate::import_macos::NOTICE_BUSY);
            return;
        }
        #[cfg(target_os = "macos")]
        let event = self.import_event(event);
        #[cfg(target_os = "macos")]
        let burial = if matches!(event, PairEvent::ImportRejected) {
            crate::import_macos::MarkerState::Revoked
        } else {
            crate::import_macos::MarkerState::Forgotten
        };
        #[cfg(target_os = "macos")]
        let local_url = match (&event, &self.pairing) {
            (PairEvent::Confirm, pairing::State::Confirming(link)) => self
                .local_pair
                .take()
                .filter(|(found, _)| found == link)
                .map(|(_, url)| url),
            (PairEvent::Cancel | PairEvent::LinkSubmitted(_), _) => {
                self.local_pair = None;
                None
            }
            _ => None,
        };
        let before = self.pairing.clone();
        let direct_warning = matches!(event, PairEvent::SessionOpened(_))
            && self.direct.is_open()
            && self
                .host_peer
                .as_ref()
                .is_some_and(|peer| peer.capabilities.iter().any(|c| c == host::AUTH_HEALTH));
        let mut save_failed = false;
        let revoking = self.devices.revoking();
        let (state, effects) = pairing::step(self.pairing.clone(), event);
        self.pairing = state;
        if self.pairing != pairing::State::Unpaired {
            self.receiver = None;
        }
        if self.pairing != before {
            (self.notify)(Notification::Pairing(self.pairing.name()));
        }
        let mut cleanup = Vec::new();
        for effect in effects {
            match effect {
                PairEffect::Create(link) => self.create_pairing(link),
                PairEffect::Start => self.race_start(false),
                PairEffect::Stop => {
                    self.deferred_terminal = None;
                    self.direct.stop();
                    self.race_end();
                    self.conn_event(EventKind::Stop, None);
                }
                PairEffect::Wipe => {
                    self.owns_direct_attempt = false;
                    #[cfg(target_os = "macos")]
                    self.bury_import(burial);
                    let room = self.record.as_ref().map(|r| r.room.clone());
                    self.race_forget(room.as_deref());
                    self.direct.wipe(room.as_deref());
                    if self.store.wipe().is_err() {
                        self.notice_key(pairing::S13);
                    }
                    self.record = None;
                    self.host_peer = None;
                    self.conn.pq = false;
                    self.conn.pq_error = None;
                    self.chat.reset();
                    self.outbox = outbox::Machine::with_locale(self.locale);
                    self.reads.reset();
                    self.liveness.clear();
                    self.host_capabilities = None;
                    if liveness::Machine::wipe_file(&self.platform.data_dir()).is_err() {
                        cleanup.push(i18n::lookup(self.locale, liveness::FORGET_FAILED));
                    }
                    if self.transfers.wipe().is_err() {
                        cleanup.push(i18n::lookup(self.locale, transfer::FORGET_FAILED));
                    }
                    if self.host.forget().is_err() {
                        cleanup.push(i18n::lookup(self.locale, host::FORGET_FAILED));
                    }
                    self.unread.clear();
                    self.open_read = None;
                    self.drop_on_accepted = None;
                    self.devices = devices::Machine::with_locale(self.locale);
                    self.crons = Default::default();
                    self.search.clear();
                    self.searched = None;
                }
                PairEffect::Notice(text) => {
                    let message = pairing::text(self.locale, text);
                    if cleanup.is_empty() {
                        self.notice(message);
                    } else {
                        self.notice(&format!("{message} {}", cleanup.join(" ")));
                        cleanup.clear();
                    }
                }
                PairEffect::PersistKnown => {
                    self.owns_direct_attempt = false;
                    if let Some(record) = &mut self.record {
                        record.standing = Standing::Known;
                        record.token = None;
                        record.direct_recovery = None;
                    }
                    save_failed = !self.persist();
                }
                PairEffect::PersistPaired(now) => {
                    if let Some(record) = &mut self.record {
                        record.secret = None;
                        record.paired_at = Some(now);
                    }
                    save_failed = !self.persist();
                }
            }
        }
        if !cleanup.is_empty() {
            self.notice(&cleanup.join(" "));
        }
        #[cfg(target_os = "macos")]
        if let Some(url) = local_url {
            if self.pairing == pairing::State::Pairing && self.record.is_some() {
                self.start_direct(url);
            }
        }
        match (save_failed, direct_warning) {
            (true, true) => self.notice(&format!(
                "{} {}",
                i18n::lookup(self.locale, pairing::S13),
                i18n::lookup(self.locale, host::DIRECT_UNSEEN)
            )),
            (true, false) => self.notice_key(pairing::S13),
            (false, true) => self.notice_key(host::DIRECT_UNSEEN),
            (false, false) => {}
        }
        if revoking && self.pairing == pairing::State::Removed(pairing::Removed::Revoked) {
            self.pair_event(PairEvent::PairAgain);
        }
    }
    fn notice_key(&mut self, key: &str) {
        let text = i18n::lookup(self.locale, key).to_owned();
        self.notice(&text);
    }
    fn notice(&mut self, text: &str) {
        self.handle.notice(text);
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
    fn persist(&mut self) -> bool {
        if let Some(record) = &self.record {
            if self.store.save(record).is_err() {
                return false;
            }
            self.file_notice();
        }
        true
    }
    fn conn_event(&mut self, kind: EventKind, generation: Option<u64>) {
        let before = self.conn.state.clone();
        let stopping = kind == EventKind::Stop;
        let peer = match &kind {
            EventKind::RelayFrame {
                payload: Payload::Box(Envelope::PeerInfo(peer)),
                ..
            } => Some(peer.clone()),
            _ => None,
        };
        let (machine, effects) = connection::step(
            self.conn.clone(),
            Event {
                kind,
                generation,
                now_ms: self.platform.now_ms(),
            },
        );
        self.conn = machine;
        if before != State::Open && self.conn.state == State::Open {
            if let Some(peer) = peer {
                self.host_peer = Some(peer);
            }
        }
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
            self.on_session_lost();
        }
        self.race_relay_changed(&before, stopping);
        for effect in effects {
            self.execute(effect);
        }
        if before == State::Open && self.conn.state != State::Open {
            self.devices_event(devices::Event::Lost);
        }
        if before != State::Open && self.conn.state == State::Open {
            self.devices_event(devices::Event::Refresh);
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
            self.notice_key(pairing::S13);
            return false;
        }
        self.file_notice();
        true
    }
    fn start_handshake(&mut self) {
        self.session = None;
        self.handshake = None;
        self.host_reactions = false;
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
            Effect::Init => {
                if !self.race_defers_relay() {
                    self.start_handshake();
                }
            }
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
                self.pair_event(PairEvent::SessionOpened(self.platform.now_ms()));
                self.liveness
                    .on_session_opened(self.host_capabilities.clone());
                self.outbox_event(outbox::Event::SessionOpened);
                self.read_event(reads::Event::SessionOpened);
                self.session_opened_followups();
            }
            Effect::Terminal(terminal) => {
                if terminal == connection::Terminal::PairingFailed
                    && self.pairing == pairing::State::Pairing
                    && self.direct.is_pending()
                {
                    self.deferred_terminal = Some(terminal);
                } else {
                    self.stop_direct(false);
                    self.pair_event(PairEvent::Terminal(terminal));
                }
            }
            Effect::SessionLost => {
                self.handshake = None;
                self.session = None;
            }
            Effect::Accepted(sig) => self.handle_accepted(sig),
            Effect::Chat(event) => self.handle_chat_envelope(event),
        }
    }
    fn can_organize(&self) -> bool {
        (self.conn.state == State::Open || self.direct.is_open())
            && self
                .host_peer
                .as_ref()
                .is_some_and(|peer| peer.capabilities.iter().any(|c| c == "thread-sections"))
    }
    fn session_opened_followups(&mut self) {
        if self.direct.is_open() && self.can_organize() {
            if let Some(peer) = &self.host_peer {
                self.devices_event(devices::Event::Peer(peer.capabilities.clone()));
            }
            self.devices_event(devices::Event::Refresh);
        }
        let history_ids = self.host_peer.as_ref().is_some_and(|peer| {
            peer.capabilities
                .iter()
                .any(|c| c == crate::events::HISTORY_REQUEST_ID)
        });
        self.sync_event(sync::Event::SessionOpened(history_ids));
        let (attachments, resumable, media_max_bytes) =
            self.host_peer
                .as_ref()
                .map_or((true, false, transfer::DEFAULT_MAX_BYTES), |peer| {
                    (
                        peer.capabilities.iter().any(|c| c == transfer::CAPABILITY),
                        peer.capabilities
                            .iter()
                            .any(|c| c == transfer::RESUME_CAPABILITY),
                        peer.media_max_bytes.unwrap_or(transfer::DEFAULT_MAX_BYTES),
                    )
                });
        self.transfer_event(transfer::Event::SessionOpened {
            attachments,
            resumable,
            media_max_bytes,
        });
        self.send_envelope(&Envelope::CronList(Default::default()));
    }
    fn on_session_lost(&mut self) {
        self.host_capabilities = None;
        self.liveness.on_session_lost();
        self.outbox_event(outbox::Event::SessionLost);
        self.read_event(reads::Event::SessionLost);
        self.host.session_lost();
        let failed = self
            .chat
            .open
            .as_ref()
            .is_some_and(|o| !o.fresh && !self.liveness.errors(&o.conv_id).is_empty());
        self.sync_event(sync::Event::SessionLost);
        if let Some(o) = self.chat.open.as_mut().filter(|_| failed) {
            o.fresh = false;
        }
        self.transfer_event(transfer::Event::SessionLost);
        self.crons.session_lost();
    }
    fn handle_accepted(&mut self, sig: String) {
        let drop = self.drop_on_accepted.as_ref().is_some_and(|id| {
            self.outbox
                .rows
                .iter()
                .any(|r| r.message.message_id == *id && r.sig.as_ref() == Some(&sig))
        });
        self.outbox_event(outbox::Event::Accepted(sig));
        if drop {
            self.drop_on_accepted = None;
            self.drop_session();
        }
    }
    fn handle_chat_envelope(&mut self, event: Envelope) {
        match event {
            Envelope::UploadAck(ack) => self.transfer_event(transfer::Event::UploadAck(ack)),
            Envelope::UploadState(state) => {
                self.transfer_event(transfer::Event::UploadState(state))
            }
            Envelope::Chunk(chunk) => self.transfer_event(transfer::Event::Chunk(chunk)),
            Envelope::TransferError(err) => self.transfer_event(transfer::Event::Error(err)),
            event if devices::answer(&event) => self.devices_event(devices::Event::Answer(event)),
            event => self.handle_chat_event(event),
        }
    }
    fn handle_chat_event(&mut self, event: Envelope) {
        let now = self.platform.now_ms();
        let mut notify_reply = None;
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
                                .filter(|o| o.items.iter().any(|i| i.kind == "user" && i.id == mid))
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
                if !c.unread {
                    (self.notify)(Notification::Read {
                        conv_id: c.conv_id.clone(),
                        read_up_to: Some(c.ts),
                    });
                }
                self.read_event(reads::Event::Answer(c.clone()));
            }
            Envelope::DirectHints(hints) => {
                if let Some(record) = &self.record {
                    self.direct.save_hints(&record.room, hints.clone());
                    self.race_hints();
                }
            }
            Envelope::ConvUpdate(c) if c.archived || c.deleted => {
                if self.liveness.forget_conversation(&c.conv_id) {
                    self.persist_liveness();
                }
            }
            Envelope::History(h) if self.chat.accepts_unread_page(h) => {}
            Envelope::History(h) if !self.chat.accepts_page(h) => return,
            Envelope::History(h) => {
                if let Some(items) = &h.items {
                    let newest = h.before.is_none();
                    if valid_id(&h.conv_id)
                        && self.liveness.on_history(&h.conv_id, items, newest, now)
                    {
                        self.persist_liveness();
                    }
                }
            }
            Envelope::CronList(list) => {
                if self.crons.answer(list.clone()) {
                    let view = self.crons.view();
                    (self.notify)(Notification::Chat(json!({"ev":"crons","view":view})));
                }
            }
            Envelope::Reply(r) => {
                self.unread.reply(&r.conv_id, &r.message_id, r.ts);
                self.liveness.on_reply(&r.conv_id);
                use sha2::{Digest, Sha256};
                (self.notify)(Notification::Chat(
                    json!({"ev":"reply","convId":r.conv_id,"messageId":r.message_id,"length":r.text.encode_utf16().count(),"sha256":format!("{:x}",Sha256::digest(r.text.as_bytes())),"card":r.presentation.as_ref().and_then(|p| p.shown(&r.text)).map(|(c, only)| json!({"blocks":c.blocks.iter().map(crate::presentation::Block::kind).collect::<Vec<_>>(),"cardOnly":only}))}),
                ));
                let duplicate = self
                    .chat
                    .items(&r.conv_id)
                    .iter()
                    .any(|i| i.kind == "agent" && i.id == r.message_id);
                if !duplicate
                    && self
                        .record
                        .as_ref()
                        .is_none_or(|record| host_sign_in_id(&record.host_key) != r.conv_id)
                {
                    let title = self
                        .chat
                        .list
                        .iter()
                        .find(|c| c.conv_id == r.conv_id)
                        .and_then(|c| self.chat.title_hint(c))
                        .filter(|title| !title.trim().is_empty())
                        .unwrap_or_else(|| i18n::untitled_notification(self.locale).to_owned());
                    notify_reply = Some((r.conv_id.clone(), title, r.text.clone()));
                }
            }
            _ => {}
        }
        let reply = matches!(&event, Envelope::Reply(r) if self.chat.open.as_ref().is_some_and(|o|o.conv_id==r.conv_id));
        self.sync_event(sync::Event::Live(event));
        if let Some((conv_id, title, text)) = notify_reply {
            (self.notify)(Notification::Reply {
                conv_id,
                title,
                text,
            });
        }
        if reply {
            self.advance_open();
        }
    }
    fn connect_direct(&mut self, explicit: Option<String>) {
        if self.record.is_none() {
            return;
        }
        let Some(url) = self.direct.select_candidate(explicit, false) else {
            return;
        };
        self.start_direct(url);
    }
    fn mark_direct_first(&mut self) -> bool {
        let Some(record) = &mut self.record else {
            return false;
        };
        if let Some(recovery) = record.recovery() {
            return recovery != DirectRecovery::AwaitingRelayVerdict;
        }
        if record.standing != Standing::CodeOnly {
            return true;
        }
        record.direct_recovery = Some(DirectRecovery::Attempted);
        if self.store.save(record).is_err() {
            record.direct_recovery = None;
            self.notice_key(pairing::S13);
            return false;
        }
        self.owns_direct_attempt = true;
        true
    }
    fn unmark_direct_first(&mut self) {
        if !std::mem::take(&mut self.owns_direct_attempt) {
            return;
        }
        let Some(record) = &mut self.record else {
            return;
        };
        if record.direct_recovery != Some(DirectRecovery::Attempted) {
            return;
        }
        record.direct_recovery = None;
        if self.store.save(record).is_err() {
            record.direct_recovery = Some(DirectRecovery::Attempted);
            self.notice_key(pairing::S13);
        }
    }
    fn direct_host_accepted(&mut self) {
        self.owns_direct_attempt = false;
        self.deferred_terminal = None;
        if self.conn.standing == Standing::CodeOnly {
            self.conn.direct_paired = true;
            self.conn.retried_as_known = true;
            if let Some(record) = &mut self.record {
                record.direct_recovery = Some(DirectRecovery::HostAccepted);
            }
        }
    }
    fn settle_deferred(&mut self) {
        if self.direct.is_pending() || self.direct.is_open() {
            return;
        }
        if let Some(terminal) = self.deferred_terminal.take() {
            self.pair_event(PairEvent::Terminal(terminal));
        }
    }
    fn start_direct(&mut self, url: String) {
        if !self.direct.enabled() || !self.mark_direct_first() {
            return;
        }
        let Some(config) = self.direct_config(&url) else {
            return;
        };
        self.stop_direct(false);
        let generation = self.direct.next_generation();
        let tx = self.handle.tx.clone();
        let (outgoing, task) =
            direct::spawn_direct(generation, config, self.platform.clone(), move |event| {
                let _ = tx.send(Input::Direct(event));
            });
        self.direct.attach(url, outgoing, task);
    }
    fn direct_config(&self, url: &str) -> Option<DirectConfig> {
        let record = self.record.as_ref()?;
        let (ed, x, host) = record.keys()?;
        let mut config = DirectConfig::new(
            url,
            record.room.clone(),
            host,
            ed,
            x,
            record.secret.clone(),
            self.conn.pq || record.pq,
            PeerInfo::client(&self.platform.computer_name()),
        );
        if self.options.fast {
            config.connect_timeout = Duration::from_secs(2);
            config.handshake_timeout = Duration::from_secs(2);
        }
        Some(config)
    }
    fn stop_direct(&mut self, bounce_relay: bool) {
        let pending = self.direct.is_pending();
        let raced = self.race_release();
        if self.direct.stop() {
            self.on_session_lost();
        }
        let relay_stale = match raced {
            Some(true) if self.conn.state == (State::Handshaking { keys: false }) => {
                self.start_handshake();
                false
            }
            Some(_) => matches!(self.conn.state, State::Handshaking { .. } | State::Open),
            None => self.conn.state.socket(),
        };
        if bounce_relay && pending && relay_stale {
            self.conn_event(EventKind::Error, None);
        }
    }
    fn connect_relay(&mut self) {
        self.stop_direct(true);
        self.unmark_direct_first();
        self.settle_deferred();
        if matches!(
            self.pairing,
            pairing::State::Pairing | pairing::State::Paired
        ) && !self.conn.state.socket()
        {
            self.conn_event(EventKind::Start, None);
        }
    }
    fn drop_direct(&mut self) {
        let lost = self.direct.is_open();
        self.stop_direct(true);
        self.unmark_direct_first();
        self.settle_deferred();
        if lost {
            self.race_lost();
            return;
        }
        self.race_next();
        if matches!(
            self.pairing,
            pairing::State::Pairing | pairing::State::Paired
        ) && self.conn.state == State::Idle(None)
            && self.race_idle()
        {
            self.conn_event(EventKind::Start, None);
        }
    }
    fn handle_direct_event(&mut self, event: DirectEvent) {
        if self.race_leg_event(&event) || event.generation() != self.direct.generation() {
            return;
        }
        match event {
            DirectEvent::Ready { .. } => {}
            DirectEvent::Opened { url, peer, .. } => {
                self.direct_refresh_notified = false;
                self.direct_host_accepted();
                self.conn_event(EventKind::Stop, None);
                self.host_peer = Some(peer);
                self.race_direct_won(&url);
                self.direct.mark_open(url, self.race.network);
                (self.notify)(Notification::Connection("Open"));
                self.pair_event(PairEvent::SessionOpened(self.platform.now_ms()));
                self.outbox_event(outbox::Event::SessionOpened);
                self.read_event(reads::Event::SessionOpened);
                self.session_opened_followups();
            }
            DirectEvent::Envelope { envelope, .. } => {
                if !self.direct.is_open() {
                    return;
                }
                if matches!(&envelope, Envelope::Error(e) if e.code == "update_required")
                    || matches!(&envelope, Envelope::MessageError(e) if e.code == "update_required")
                {
                    if self.direct.stop() {
                        self.on_session_lost();
                    }
                    self.conn_event(EventKind::Stop, None);
                    self.conn.state = State::Idle(Some(connection::Terminal::UpdateRequired));
                    (self.notify)(Notification::Connection(self.conn.state.name()));
                    self.pair_event(PairEvent::Terminal(connection::Terminal::UpdateRequired));
                    return;
                }
                self.handle_chat_envelope(envelope);
            }
            DirectEvent::Accepted { sig, .. } => {
                if self.direct.is_open() {
                    self.handle_accepted(sig);
                }
            }
            DirectEvent::FrameSent {
                message_id, sig, ..
            } => {
                if self.direct.is_open() {
                    self.outbox.step(outbox::Event::Frame { message_id, sig });
                }
            }
            DirectEvent::FrameRefused { message_id, .. } => {
                if self.direct.is_open() {
                    self.outbox_event(outbox::Event::RefusedFrame(message_id));
                }
            }
            DirectEvent::PqUpgradeRequired { .. } => {
                if self.deferred_terminal.is_some() {
                    self.conn_event(EventKind::Stop, None);
                }
                self.direct_host_accepted();
                let url = self.direct.active_url().map(str::to_owned);
                let raced = self.race.granted == Some(self.direct.generation());
                self.conn.pq = true;
                let pinned = self.persist_pq();
                if !pinned {
                    self.race.relay_deferred = false;
                }
                self.stop_direct(false);
                if pinned {
                    match url {
                        Some(url) if raced => {
                            if !self.race_launch(url) {
                                self.drop_direct();
                            }
                        }
                        Some(url) => self.start_direct(url),
                        None if matches!(
                            self.pairing,
                            pairing::State::Pairing | pairing::State::Paired
                        ) && !self.conn.state.socket() =>
                        {
                            self.conn_event(EventKind::Start, None);
                        }
                        None => {}
                    }
                } else if self.conn.state.socket() {
                    self.conn_event(EventKind::Error, None);
                } else if matches!(
                    self.pairing,
                    pairing::State::Pairing | pairing::State::Paired
                ) {
                    self.conn_event(EventKind::Start, None);
                }
            }
            DirectEvent::PqFailed { .. } | DirectEvent::Failed { .. } => {
                self.race_record_failure();
                self.drop_direct();
            }
            DirectEvent::UpdateRequired { .. } => {
                if self.direct.stop() {
                    self.on_session_lost();
                }
                self.conn_event(EventKind::Stop, None);
                self.conn.state = State::Idle(Some(connection::Terminal::UpdateRequired));
                (self.notify)(Notification::Connection(self.conn.state.name()));
                self.pair_event(PairEvent::Terminal(connection::Terminal::UpdateRequired));
            }
            DirectEvent::Closed { code, reason, .. } => {
                if self.direct.is_open()
                    && code == direct::CLOSE_UNAUTHORIZED
                    && reason == "revoked"
                {
                    self.conn.direct_paired = false;
                    if self.conn.standing == Standing::CodeOnly {
                        if let Some(record) = &mut self.record {
                            record.direct_recovery = Some(DirectRecovery::AwaitingRelayVerdict);
                        }
                        if !self.persist() {
                            self.notice_key(pairing::S13);
                        }
                    }
                }
                (self.notify)(Notification::Close(code, reason));
                self.race_record_failure();
                self.drop_direct();
            }
        }
        self.settle_deferred();
    }
    fn outbox_event(&mut self, event: outbox::Event) {
        self.outbox_step(event, None);
    }
    fn outbox_step(&mut self, event: outbox::Event, local: Option<&[Attachment]>) {
        if let outbox::Event::Retry {
            conv_id,
            message_id,
            new_id,
        } = &event
        {
            if self.outbox.rows.iter().any(|row| {
                row.message.conv_id == *conv_id
                    && row.message.message_id == *message_id
                    && matches!(row.mark, outbox::Mark::Failed(_))
            }) {
                if let Err(e) = self.transfers.retry_pending(conv_id, message_id, new_id) {
                    self.handle.notice(&e.to_string());
                    return;
                }
            }
        }
        let before: Vec<_> = self
            .outbox
            .rows
            .iter()
            .map(|r| {
                (
                    r.message.conv_id.clone(),
                    r.message.message_id.clone(),
                    r.mark.clone(),
                )
            })
            .collect();
        let effects = self.outbox.step(event);
        let added: Vec<_> = self
            .outbox
            .rows
            .iter()
            .filter(|r| {
                !before
                    .iter()
                    .any(|(conv, id, _)| *conv == r.message.conv_id && *id == r.message.message_id)
            })
            .map(|r| r.message.clone())
            .collect();
        let gone: Vec<_> = before
            .iter()
            .filter(|(conv, id, _)| {
                !self
                    .outbox
                    .rows
                    .iter()
                    .any(|r| r.message.conv_id == *conv && r.message.message_id == *id)
            })
            .map(|(conv, id, _)| (conv.clone(), id.clone()))
            .collect();
        for (conv_id, message_id) in gone {
            if self.liveness.forget_message(&conv_id, &message_id) {
                self.persist_liveness();
            }
            self.sync_event(sync::Event::Retried {
                conv_id,
                message_id,
            });
        }
        let now = self.platform.now_ms();
        for message in added {
            if self.liveness.on_outgoing(&message, local, now) {
                self.persist_liveness();
            }
            self.sync_event(sync::Event::Outgoing(message));
        }
        for row in &self.outbox.rows {
            if !before.iter().any(|(conv, id, mark)| {
                *conv == row.message.conv_id && *id == row.message.message_id && *mark == row.mark
            }) {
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
                        self.liveness.on_rejected(
                            &row.message.conv_id,
                            &row.message.message_id,
                            now,
                        );
                    }
                    _ => {}
                }
                let journal = match &row.mark {
                    outbox::Mark::Delivered | outbox::Mark::Read => self
                        .transfers
                        .forget_pending(&row.message.conv_id, &row.message.message_id),
                    outbox::Mark::Failed(reason) => self.transfers.fail_pending(
                        &row.message.conv_id,
                        &row.message.message_id,
                        reason,
                    ),
                    outbox::Mark::Queued | outbox::Mark::Sent => Ok(()),
                };
                if let Err(e) = journal {
                    self.handle.notice(&e.to_string());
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
                    if self.direct.is_open() {
                        let _ = self.direct.send_message(
                            &message.conv_id.clone(),
                            message.message_id.clone(),
                            Envelope::Message(message),
                        );
                        continue;
                    }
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
                                self.outgoing.send_for(&message.conv_id, value);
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
        let i = o
            .items
            .iter()
            .filter(|i| i.kind == "agent")
            .max_by_key(|i| i.ts)?;
        Some(ReadCursor {
            conv_id: o.conv_id.clone(),
            message_id: i.id.clone(),
            ts: i.ts,
            unread: false,
        })
    }
    fn devices_event(&mut self, event: devices::Event) {
        if self.direct.is_open() {
            match event {
                devices::Event::Refresh if !self.can_organize() => {
                    if !self.direct_refresh_notified {
                        self.direct_refresh_notified = true;
                        self.notice_key(direct::RELAY_ONLY);
                    }
                    return;
                }
                devices::Event::Remove(_) | devices::Event::RequestInvite(_) => {
                    self.notice_key(direct::RELAY_ONLY);
                    return;
                }
                _ => {}
            }
        }
        let direct = self.direct.is_open()
            && matches!(
                event,
                devices::Event::Refresh | devices::Event::Rename { .. }
            );
        let open =
            (self.conn.state == State::Open || direct) && self.pairing == pairing::State::Paired;
        let mut lost = false;
        for effect in self.devices.step(event, open) {
            match effect {
                devices::Effect::Send(envelope) => lost |= !self.transmit(&envelope),
                devices::Effect::Changed => {
                    (self.notify)(Notification::Chat(self.devices.redacted()))
                }
                devices::Effect::After(seconds, event) => {
                    let tx = self.handle.tx.clone();
                    let platform = self.platform.clone();
                    tokio::spawn(async move {
                        platform.sleep(Duration::from_secs(seconds)).await;
                        let _ = tx.send(Input::DevicesLater(event));
                    });
                }
            }
        }
        if lost {
            self.devices_event(devices::Event::Lost);
        }
    }
    fn react(&mut self, conv_id: String, message_id: String, emoji: String) {
        if !valid_id(&conv_id) || !valid_id(&message_id) || !crate::reactions::emoji_fits(&emoji) {
            return;
        }
        if self.conn.state != State::Open {
            self.notice_key(crate::reactions::NOT_SENT);
            return;
        }
        if !self.host_reactions {
            return;
        }
        let open = self.chat.open.as_mut();
        let Some(item) = open.and_then(|o| o.message_mut(&conv_id, &message_id)) else {
            return;
        };
        let current = item.reactions.as_ref().and_then(|r| r.user.clone());
        let reaction = crate::reactions::Reaction {
            conv_id: conv_id.clone(),
            message_id: message_id.clone(),
            remove: (current.as_deref() == Some(emoji.as_str())).then_some(true),
            emoji,
            by: None,
        };
        let Some(value) = self
            .seal(&Envelope::Reaction(reaction))
            .and_then(|frame| self.frame_value(&frame))
        else {
            self.notice_key(crate::reactions::NOT_SENT);
            return;
        };
        self.reaction_seq += 1;
        let id = self.reaction_seq;
        self.reactions_pending
            .push((id, conv_id.clone(), message_id));
        let settle = Settle {
            id,
            tx: self.handle.tx.clone(),
            done: false,
        };
        if value.to_string().len() <= 1_048_576 {
            self.outgoing.send_settled(&conv_id, value, settle);
        }
    }
    fn reaction_settled(&mut self, id: u64, sent: bool) {
        self.reactions_pending.retain(|(seq, ..)| *seq != id);
        if !sent {
            self.notice_key(crate::reactions::NOT_SENT);
        }
    }
    fn focus(&mut self, focused: bool) {
        self.read_event(reads::Event::Focus(focused));
        if !focused {
            return;
        }
        if !self.recheck_local_network() {
            self.race_recover(false);
        }
        if let Some(open) = &self.chat.open {
            (self.notify)(Notification::Read {
                conv_id: open.conv_id.clone(),
                read_up_to: None,
            });
        }
        let deferred = self.open_read.take();
        match self.newest_cursor() {
            Some(cursor) if deferred.as_deref() == Some(cursor.conv_id.as_str()) => {
                self.read_event(reads::Event::Opened(cursor));
            }
            _ => self.advance_open(),
        }
    }
    fn advance_open(&mut self) {
        let Some(mut cursor) = self.newest_cursor() else {
            return;
        };
        if !self.unread.behind(&cursor.conv_id, cursor.ts) {
            return;
        }
        cursor.unread = self
            .unread
            .cursor(&cursor.conv_id)
            .is_some_and(|c| c.unread);
        self.read_event(reads::Event::Reply(cursor));
    }
    fn read_event(&mut self, event: reads::Event) {
        if let reads::Event::Answer(cursor) = &event {
            self.unread.read(cursor);
        }
        for cursor in self.reads.step(event) {
            self.liveness.on_read_cursor(&cursor);
            if !cursor.unread {
                (self.notify)(Notification::Read {
                    conv_id: cursor.conv_id.clone(),
                    read_up_to: Some(cursor.ts),
                });
            }
            self.send_for(&cursor.conv_id.clone(), &Envelope::ReadCursor(cursor));
        }
        for cursor in self.reads.pending() {
            self.unread.read(cursor);
        }
    }
    fn persist_liveness(&mut self) {
        let Some(record) = &self.record else {
            return;
        };
        if self.pairing != pairing::State::Paired {
            return;
        }
        if pairing_key(record).is_none_or(|key| {
            self.liveness
                .save_file(&self.platform.data_dir(), &key)
                .is_err()
        }) {
            self.notice_key(liveness::SAVE_FAILED);
        }
    }
    fn sync_event(&mut self, event: sync::Event) {
        if matches!(event, sync::Event::Outgoing(_) | sync::Event::Open(_)) {
            self.chat.current_device = self
                .devices
                .current()
                .map(|d| (d.id.clone(), d.name.clone()))
                .or_else(|| {
                    let (ed, _, _) = self.record.as_ref()?.keys()?;
                    Some((b64(wire::signing_public(&ed)), None))
                });
        }
        for effect in self.chat.step(event, &self.outbox, self.platform.now_ms()) {
            match effect {
                sync::Effect::Send(e) => self.send_envelope(&e),
                sync::Effect::Notice(text) => self.notice_key(text),
                sync::Effect::Erased(conv_id) => {
                    self.outbox.forget(&conv_id);
                    self.reads.forget(&conv_id);
                    self.unread.remove(&conv_id);
                    self.outgoing.cancel(&conv_id);
                    self.direct.cancel(&conv_id);
                    self.transfer_event(transfer::Event::EraseConversation(conv_id.clone()));
                    if self.liveness.forget_conversation(&conv_id) {
                        self.persist_liveness();
                    }
                }
                sync::Effect::UnreadPage(conv_id, replies) => {
                    for (message_id, ts) in replies {
                        self.unread.reply(&conv_id, &message_id, ts);
                    }
                }
                sync::Effect::Listed => (self.notify)(Notification::Chat(
                    json!({"ev":"list","convIds":self.chat.list.iter().map(|c|&c.conv_id).collect::<Vec<_>>()}),
                )),
                sync::Effect::Reacted {
                    conv_id,
                    message_id,
                    reactions,
                } => {
                    (self.notify)(Notification::Chat(
                        json!({"ev":"reaction","convId":conv_id,"messageId":message_id,"reactions":reactions}),
                    ));
                }
                sync::Effect::Page {
                    conv_id,
                    items,
                    more,
                    newest,
                    opened,
                    replied,
                    recovered,
                    replies,
                } => {
                    if !self.reads.focused() {
                        for (message_id, ts) in replies {
                            self.unread.reply(&conv_id, &message_id, ts);
                        }
                    }
                    for message_id in recovered {
                        self.outbox_event(outbox::Event::Recovered(crate::events::MessageRef {
                            conv_id: conv_id.clone(),
                            message_id,
                        }));
                    }
                    if replied {
                        self.liveness
                            .on_typing(&conv_id, false, self.platform.now_ms());
                    }
                    (self.notify)(Notification::Chat(
                        json!({"ev":"history","convId":conv_id,"items":items,"more":more,"cards":self.chat.open.as_ref().filter(|o| o.conv_id == conv_id).map_or(0, |o| o.items.iter().filter(|i| i.presentation.as_ref().is_some_and(|p| p.renders())).count())}),
                    ));
                    if opened && !self.reads.focused() {
                        self.open_read = Some(conv_id);
                    } else if opened {
                        if let Some(cursor) = self.newest_cursor() {
                            self.read_event(reads::Event::Opened(cursor));
                        }
                    } else if newest {
                        self.advance_open();
                    }
                }
            }
        }
    }
    fn fetch(&mut self, attachment: Attachment) {
        if self.pairing == pairing::State::Paired {
            self.transfer_event(transfer::Event::Fetch(attachment));
        }
    }
    fn transfer_event(&mut self, event: transfer::Event) {
        let now = self.platform.now_ms();
        let effects = self.transfers.step(event, now);
        self.transfer_effects(effects);
    }
    fn transfer_effects(&mut self, effects: Vec<transfer::Effect>) {
        for effect in effects {
            match effect {
                transfer::Effect::Send(envelope) => self.send_envelope(&envelope),
                transfer::Effect::SendMessage(message, local) => {
                    self.outbox_step(outbox::Event::Send(message), Some(&local));
                }
                transfer::Effect::Notice(text) => self.notice(&text),
                transfer::Effect::Completed {
                    attachment_id,
                    direction,
                    local_path,
                } => {
                    (self.notify)(Notification::Chat(json!({
                        "ev": "transfer_done",
                        "attachmentId": attachment_id,
                        "direction": direction,
                        "path": local_path.to_string_lossy(),
                    })));
                }
                transfer::Effect::Failed {
                    attachment_id,
                    error,
                } => {
                    (self.notify)(Notification::Chat(json!({
                        "ev": "transfer_failed",
                        "attachmentId": attachment_id,
                        "error": error.localized(self.locale),
                    })));
                }
            }
        }
    }
    fn send_envelope(&mut self, envelope: &Envelope) {
        self.transmit(envelope);
    }
    fn transmit(&mut self, envelope: &Envelope) -> bool {
        if self.direct.is_open() {
            return self.direct.send_envelope(envelope);
        }
        self.seal(envelope)
            .and_then(|frame| self.frame_value(&frame))
            .filter(|value| outbox::relay_fits(&value.to_string()))
            .is_some_and(|value| self.outgoing.try_send(value))
    }
    fn seal(&mut self, envelope: &Envelope) -> Option<Frame> {
        serde_json::to_vec(envelope)
            .ok()
            .and_then(|bytes| self.session.as_mut().and_then(|s| s.seal(&bytes)))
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
        let mut host_event = None;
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
                    ) => self
                        .session
                        .as_mut()
                        .and_then(|s| s.open(frame))
                        .and_then(|bytes| {
                            let (envelope, event) = host::open(&bytes)?;
                            host_event = event;
                            Some(envelope)
                        })
                        .inspect(|envelope| {
                            if let Envelope::PeerInfo(peer) = envelope {
                                self.host_reactions = peer
                                    .capabilities
                                    .iter()
                                    .any(|c| c == crate::reactions::CAPABILITY);
                                self.host_capabilities = Some(peer.capabilities.clone());
                            }
                        })
                        .map(Payload::Box)
                        .unwrap_or(Payload::Ignored),
                    _ => Payload::Ignored,
                };
                if let Payload::Box(Envelope::PeerInfo(peer)) = &payload {
                    let capabilities = peer.capabilities.clone();
                    self.devices_event(devices::Event::Peer(capabilities));
                }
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
        if let Some(event) = host_event {
            self.host.step(event, self.conn.state == State::Open);
        }
    }
    fn send_frame(&self, frame: &Frame) {
        if let Some(value) = self.frame_value(frame) {
            self.send(value);
        }
    }
    fn send(&self, value: Value) {
        if value.to_string().len() <= 1_048_576 {
            self.outgoing.send(value);
        }
    }
    fn send_for(&mut self, conv_id: &str, envelope: &Envelope) {
        if let Some(value) = serde_json::to_vec(envelope)
            .ok()
            .and_then(|bytes| self.session.as_mut().and_then(|s| s.seal(&bytes)))
            .and_then(|frame| self.frame_value(&frame))
            .filter(|v| v.to_string().len() <= 1_048_576)
        {
            self.outgoing.send_for(conv_id, value);
        }
    }
    fn close(&mut self) {
        self.outgoing.close();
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
        let mut rx = self.outgoing.open();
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
                    value=rx.recv_settled()=>match value { Some((value,settle))=>{ let sent=write.send(Message::Text(value.to_string().into())).await.is_ok(); if let Some(settle)=settle { settle.finish(sent); }
                        if !sent { break; } },None=>break },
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
    fn unsent(&self) -> usize {
        self.transfers.pending_count()
            + self
                .outbox
                .rows
                .iter()
                .filter(|r| r.mark == outbox::Mark::Queued)
                .count()
    }
    fn publish(&mut self) {
        let now = self.platform.now_ms();
        let host_ready = self.conn.state == State::Open;
        let key = (self.search.clone(), self.chat.revision());
        let search = (self.searched.as_ref() != Some(&key)).then(|| {
            let results = crate::search::run(&self.chat, &self.search);
            self.searched = Some(key);
            results
        });
        let mut snapshot = self
            .handle
            .snapshot
            .write()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(results) = search {
            snapshot.search = results;
        }
        snapshot.can_organize = self.can_organize();
        snapshot.can_patch = self.conn.state == State::Open && self.session.is_some();
        snapshot.list = self
            .chat
            .list
            .iter()
            .map(|c| crate::ConvSummary {
                conv_id: c.conv_id.clone(),
                title: self.chat.title_for(self.locale, c),
                needs_attention: self.liveness.needs_attention(&c.conv_id),
                name: c.title.clone(),
                section: c.section.clone(),
                origin_device_id: c.origin_device_id.clone(),
                origin_device_name: c.origin_device_name.clone(),
                renamable: self.chat.hosted(&c.conv_id),
            })
            .collect();
        snapshot.erased = self
            .chat
            .erased
            .iter()
            .map(|(seq, conv_id)| crate::Erased {
                seq: *seq,
                conv_id: conv_id.clone(),
            })
            .collect();
        snapshot.open = self.chat.open.as_ref().map(|o| {
            let base_items: Vec<crate::Item> = o
                .items
                .iter()
                .map(|i| (i, i.body_view()))
                .map(|(i, (text, presentation))| crate::Item {
                    presentation,
                    sender_device_id: i.sender_device_id.clone(),
                    sender_device_name: i.sender_device_name.clone(),
                    id: i.id.clone(),
                    kind: i.kind.clone(),
                    text,
                    tools: i.tools.clone(),
                    attachments: i.attachments.clone(),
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
                    reactions: i.reactions.clone(),
                    reaction_pending: self
                        .reactions_pending
                        .iter()
                        .any(|(_, c, m)| *c == o.conv_id && *m == i.id),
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
                    .map_or_else(
                        || i18n::lookup(self.locale, "New conversation").to_owned(),
                        |c| self.chat.title_for(self.locale, c),
                    ),
                items,
                older_more: o.older_more,
                typing: self.liveness.is_typing(&o.conv_id, now),
                awaiting: self.liveness.is_awaiting(&o.conv_id, now),
                stalled: self.liveness.is_stalled(&o.conv_id, now),
                fresh: o.fresh,
                opening_refresh_unavailable: self.chat.opening_refresh_unavailable(),
                retry: self.chat.retry(now),
            }
        });
        snapshot.transfers = self.transfers.views();
        if self.pairing == pairing::State::Paired {
            snapshot.attachments_available = Some(self.transfers.attachments_available());
            snapshot.media_max_bytes = Some(self.transfers.media_max_bytes());
        } else {
            snapshot.attachments_available = None;
            snapshot.media_max_bytes = None;
        }
        snapshot.reactions = self.host_reactions && self.conn.state == State::Open;
        if snapshot.crons.as_ref() != self.crons.view() {
            snapshot.crons = self.crons.view().cloned();
        }
        snapshot.unread = self.unread.total();
        snapshot.device_code = self.receiver.as_ref().map(|receiver| receiver.view.clone());
        let paired = self.pairing == pairing::State::Paired;
        snapshot.devices = paired.then(|| self.devices.view(self.conn.state == State::Open));
        snapshot.pairing = match &self.pairing {
            pairing::State::Unpaired => PairingView::Unpaired,
            #[cfg(target_os = "macos")]
            pairing::State::ImportOffer => PairingView::ImportOffer,
            #[cfg(target_os = "macos")]
            pairing::State::Importing => PairingView::Importing,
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
        if self.direct.is_open() {
            snapshot.status = None;
            snapshot.last_close = None;
            snapshot.update_required = false;
        } else {
            snapshot.status = crate::status::text_for(self.locale, &self.conn);
            snapshot.last_close = crate::status::last_close(&self.conn);
            snapshot.update_required =
                self.conn.state == State::Idle(Some(connection::Terminal::UpdateRequired));
        }
        snapshot.replaced = self.conn.state == State::Idle(Some(connection::Terminal::Replaced));
        #[cfg(target_os = "macos")]
        {
            snapshot.can_import_mac_pairing =
                self.importer.is_some() && self.pairing == pairing::State::Unpaired;
            snapshot.can_pair_with_this_mac =
                self.direct.enabled() && self.pairing == pairing::State::Unpaired;
            snapshot.finding_local_host = self.local_pair_task.is_some();
            snapshot.imported_pairing = paired && self.imported();
        }
        #[cfg(not(target_os = "macos"))]
        {
            snapshot.can_import_mac_pairing = false;
        }
        snapshot.host = self
            .record
            .as_ref()
            .filter(|_| self.pairing == pairing::State::Paired)
            .map(|record| {
                let mut view = host::HostView::new(
                    &self.host,
                    record,
                    self.conn.state == State::Open || self.direct.is_open(),
                    self.platform.now_ms(),
                );
                if self.direct.is_open() {
                    view.sign_in = None;
                    view.sign_in_hidden_until = None;
                }
                view
            });
        snapshot.local_network = self.local_network_view();
        snapshot.route =
            (self.conn.state == State::Open || self.direct.is_open()).then(|| self.direct.route());
        drop(snapshot);
        *self
            .handle
            .direct_route
            .write()
            .unwrap_or_else(|e| e.into_inner()) = self.direct.route();
        *self
            .handle
            .direct_hints
            .write()
            .unwrap_or_else(|e| e.into_inner()) = self.direct.hints().cloned();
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

#[cfg(test)]
mod search_tests {
    use super::*;
    use crate::{model::Conversation, platform::SystemPlatform};

    struct Unused;
    impl Protector for Unused {
        fn protect(&self, _: &[u8]) -> std::io::Result<Vec<u8>> {
            Err(std::io::Error::other("unused"))
        }
        fn unprotect(&self, _: &[u8]) -> std::io::Result<Vec<u8>> {
            Err(std::io::Error::other("unused"))
        }
    }
    fn chat(driver: &mut Driver, id: &str, title: &str) {
        driver.chat.list.push(Conversation {
            conv_id: id.into(),
            rev: None,
            updated_at: 1,
            title: Some(title.into()),
            archived: false,
            deleted: false,
            ..Default::default()
        });
    }
    #[tokio::test]
    async fn forgetting_the_pairing_warns_if_attachment_cleanup_fails() {
        for blocked in [false, true] {
            let dir = std::env::temp_dir().join(format!("yorozu-forget-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir(&dir).unwrap();
            let cache = dir.join("attachments");
            if blocked {
                std::fs::write(&cache, b"fixture").unwrap();
            }
            let notices = Arc::new(std::sync::Mutex::new(Vec::new()));
            let observed = Arc::clone(&notices);
            let (_, mut driver) = Driver::new(
                Arc::new(SystemPlatform { dir: dir.clone() }),
                Box::new(Unused),
                Options::default(),
                "test",
                move |event| {
                    if let Notification::Notice { text, .. } = event {
                        observed.lock().unwrap().push(text);
                    }
                },
            );
            driver.pairing = pairing::State::Paired;
            driver.pair_event(PairEvent::Forget);

            std::fs::remove_dir_all(dir).unwrap();
            assert_eq!(driver.pairing, pairing::State::Unpaired);
            assert_eq!(
                notices.lock().unwrap().iter().any(|text| {
                    text.contains("Couldn't remove cached attachments from this PC.")
                }),
                blocked,
            );
        }
    }

    #[tokio::test]
    async fn forgetting_the_pairing_clears_the_search_before_the_next_host() {
        let dir = std::env::temp_dir().join(format!("yorozu-search-{}", uuid::Uuid::new_v4()));
        let (handle, mut driver) = Driver::new(
            Arc::new(SystemPlatform { dir }),
            Box::new(Unused),
            Options::default(),
            "test",
            |_| {},
        );
        driver.pairing = pairing::State::Paired;
        chat(
            &mut driver,
            "00000000-0000-4000-8000-00000000000a",
            "Blue tent",
        );
        driver.search = "blue".into();
        driver.publish();
        let snapshot = handle.snapshot();
        assert_eq!(snapshot.search.unwrap().groups.len(), 1);
        assert_eq!(snapshot.list[0].name.as_deref(), Some("Blue tent"));
        assert!(!snapshot.can_patch);

        driver.pair_event(PairEvent::Forget);
        driver.publish();
        assert!(handle.snapshot().search.is_none());
        assert!(handle.snapshot().list.is_empty());

        driver.pairing = pairing::State::Paired;
        chat(
            &mut driver,
            "00000000-0000-4000-8000-00000000000b",
            "Blue sky",
        );
        driver.publish();
        assert!(handle.snapshot().search.is_none());
        assert_eq!(handle.snapshot().list.len(), 1);
    }
}

#[cfg(test)]
mod desktop_tests {
    use super::*;
    use crate::{events::Reply, platform::SystemPlatform};

    struct Refuses;
    impl Protector for Refuses {
        fn protect(&self, _: &[u8]) -> std::io::Result<Vec<u8>> {
            Err(std::io::Error::other("no store in this test"))
        }
        fn unprotect(&self, _: &[u8]) -> std::io::Result<Vec<u8>> {
            Err(std::io::Error::other("no store in this test"))
        }
    }
    const A: &str = "aaaaaaaa-0000-4000-8000-000000000001";
    const B: &str = "bbbbbbbb-0000-4000-8000-000000000002";
    fn driver() -> (Handle, Driver) {
        Driver::new(
            Arc::new(SystemPlatform {
                dir: std::env::temp_dir().join(uuid::Uuid::new_v4().to_string()),
            }),
            Box::new(Refuses),
            Options::default(),
            "test",
            |_| {},
        )
    }
    fn reply(driver: &mut Driver, conv_id: &str, message_id: &str, ts: i64) {
        driver.execute(Effect::Chat(Envelope::Reply(Reply {
            conv_id: conv_id.into(),
            message_id: message_id.into(),
            text: "hi".into(),
            ts,
            presentation: None,
            attachments: None,
        })));
        driver.publish();
    }
    fn cursor(driver: &mut Driver, conv_id: &str, message_id: &str, ts: i64, unread: bool) {
        driver.execute(Effect::Chat(Envelope::ReadCursor(ReadCursor {
            conv_id: conv_id.into(),
            message_id: message_id.into(),
            ts,
            unread,
        })));
        driver.publish();
    }
    fn update(driver: &mut Driver, conv_id: &str, archived: bool, deleted: bool) {
        driver.execute(Effect::Chat(Envelope::ConvUpdate(
            crate::model::Conversation {
                conv_id: conv_id.into(),
                rev: None,
                updated_at: 0,
                title: None,
                archived,
                deleted,
                ..Default::default()
            },
        )));
        driver.publish();
    }

    #[tokio::test]
    async fn host_sign_in_replies_skip_only_the_native_preview() {
        const SIGN_IN: &str = "1a643426-acbe-5ade-97a6-91188fd6b61a";
        const OTHER: &str = "1a643426-acbe-5ade-97a6-91188fd6b61b";
        const NEXT_SIGN_IN: &str = "f5df6795-9ab1-5f4a-a748-80e5333a8022";
        let (handle, mut driver) = driver();
        let link = crate::link::Link {
            relay: "wss://relay.example.invalid".into(),
            room: b64([0; 32]),
            host_key: std::array::from_fn(|i| i as u8),
            token: String::new(),
            secret: String::new(),
            pq: false,
            hints: None,
        };
        driver.record = Some(Pairing::new(&link, [0; 32], [0; 32]));
        let (tx, mut previews) = mpsc::unbounded_channel();
        driver.notify = Arc::new(move |event| {
            if let Notification::Reply { conv_id, text, .. } = event {
                tx.send((conv_id, text)).unwrap();
            }
        });

        reply(&mut driver, SIGN_IN, "a1", 10);
        assert_eq!(driver.chat.items(SIGN_IN)[0].id, "a1");
        assert!(previews.is_empty());

        reply(&mut driver, OTHER, "b1", 20);
        reply(&mut driver, OTHER, "b1", 20);
        assert_eq!(driver.chat.items(OTHER)[0].id, "b1");
        assert_eq!(handle.unread(), 2);
        assert_eq!(previews.try_recv().unwrap(), (OTHER.into(), "hi".into()));
        assert!(previews.is_empty());

        driver.record.as_mut().unwrap().host_key = b64([0xff; 32]);
        reply(&mut driver, SIGN_IN, "a2", 30);
        assert_eq!(previews.try_recv().unwrap().0, SIGN_IN);
        reply(&mut driver, NEXT_SIGN_IN, "c1", 40);
        assert!(previews.is_empty());
    }

    #[tokio::test]
    async fn native_preview_uses_the_localized_fallback_only_without_a_title() {
        let (_, mut driver) = driver();
        let (tx, mut previews) = mpsc::unbounded_channel();
        driver.notify = Arc::new(move |event| {
            if let Notification::Reply { title, .. } = event {
                tx.send(title).unwrap();
            }
        });

        update(&mut driver, B, false, false);
        driver.set_locale(Locale::En);
        reply(&mut driver, A, "a1", 10);
        reply(&mut driver, B, "b1", 20);
        assert_eq!(previews.try_recv().unwrap(), "New Conversation");
        assert_eq!(previews.try_recv().unwrap(), "New Conversation");

        driver.set_locale(Locale::Ja);
        reply(&mut driver, A, "a2", 30);
        assert_eq!(previews.try_recv().unwrap(), "新しい会話");

        driver.execute(Effect::Chat(Envelope::ConvUpdate(
            crate::model::Conversation {
                conv_id: B.into(),
                title: Some("Project notes".into()),
                ..Default::default()
            },
        )));
        reply(&mut driver, B, "b2", 40);
        assert_eq!(previews.try_recv().unwrap(), "Project notes");
    }

    #[tokio::test]
    async fn unread_total_follows_replies_and_read_cursors_across_conversations() {
        let (handle, mut driver) = driver();
        reply(&mut driver, A, "a1", 10);
        reply(&mut driver, A, "a2", 20);
        reply(&mut driver, B, "b1", 15);
        assert_eq!(handle.unread(), 3);

        cursor(&mut driver, A, "a2", 20, false);
        assert_eq!(handle.unread(), 1);

        driver.focus(true);
        driver.sync_event(sync::Event::Open(Some(B.into())));
        reply(&mut driver, B, "b2", 30);
        assert_eq!(handle.unread(), 0);

        driver.focus(false);
        reply(&mut driver, B, "b3", 40);
        assert_eq!(handle.unread(), 1);

        cursor(&mut driver, A, "a2", 20, true);
        assert_eq!(handle.unread(), 2);
        cursor(&mut driver, B, "b3", 40, false);
        cursor(&mut driver, A, "a2", 20, false);
        assert_eq!(handle.unread(), 0);
    }

    #[tokio::test]
    async fn deleting_a_conversation_erases_its_count_and_pending_cursor() {
        let (handle, mut driver) = driver();
        driver.focus(true);
        driver.sync_event(sync::Event::Open(Some(B.into())));
        reply(&mut driver, B, "b1", 10);
        cursor(&mut driver, B, "b1", 10, true);
        reply(&mut driver, B, "b2", 20);
        reply(&mut driver, A, "a1", 10);
        assert_eq!(handle.unread(), 2);
        assert!(driver.reads.pending().iter().any(|c| c.conv_id == B));

        update(&mut driver, B, false, true);
        assert_eq!(handle.unread(), 1);
        assert!(!driver.reads.pending().iter().any(|c| c.conv_id == B));
    }

    #[tokio::test]
    async fn archiving_keeps_the_count_and_deleting_removes_it() {
        let (handle, mut driver) = driver();
        reply(&mut driver, A, "a1", 10);
        update(&mut driver, A, true, false);
        assert_eq!(handle.unread(), 1);
        update(&mut driver, A, false, false);
        assert_eq!(handle.unread(), 1);
        update(&mut driver, A, false, true);
        assert_eq!(handle.unread(), 0);
    }

    #[tokio::test]
    async fn a_focused_reply_keeps_mark_as_unread_from_another_device() {
        let (handle, mut driver) = driver();
        driver.focus(true);
        driver.sync_event(sync::Event::Open(Some(B.into())));
        reply(&mut driver, B, "b1", 10);
        assert_eq!(handle.unread(), 0);
        cursor(&mut driver, B, "b1", 10, true);
        assert_eq!(handle.unread(), 1);

        reply(&mut driver, B, "b2", 20);
        let sent = driver.reads.pending().last().cloned().unwrap();
        assert_eq!((sent.message_id.as_str(), sent.unread), ("b2", true));
        assert_eq!(handle.unread(), 1);
    }

    #[tokio::test]
    async fn refocusing_reads_the_newest_timestamp_even_if_an_older_reply_arrived_last() {
        let (handle, mut driver) = driver();
        driver.focus(true);
        driver.sync_event(sync::Event::Open(Some(B.into())));
        driver.focus(false);
        reply(&mut driver, B, "b2", 20);
        reply(&mut driver, B, "b1", 10);
        assert_eq!(handle.unread(), 2);
        assert!(driver.reads.pending().is_empty());

        driver.focus(true);
        driver.publish();
        assert_eq!(handle.unread(), 0);
        let sent = driver.reads.pending().last().cloned().unwrap();
        assert_eq!(
            (sent.message_id.as_str(), sent.ts, sent.unread),
            ("b2", 20, false)
        );
    }

    #[tokio::test]
    async fn first_open_clears_unread_even_when_the_live_cursor_has_the_same_timestamp() {
        let (handle, mut driver) = driver();
        let (tx, mut dismissed) = mpsc::unbounded_channel();
        driver.notify = Arc::new(move |event| {
            if let Notification::Read {
                conv_id,
                read_up_to: Some(ts),
            } = event
            {
                tx.send((conv_id, ts)).unwrap();
            }
        });
        driver.focus(true);
        driver.read_event(reads::Event::SessionOpened);
        driver.sync_event(sync::Event::SessionOpened(false));
        driver.execute(Effect::Chat(Envelope::ConvList(crate::events::ConvList {
            conversations: Some(vec![]),
            raw: 0,
        })));
        cursor(&mut driver, B, "b1", 10, true);
        driver.sync_event(sync::Event::Open(Some(B.into())));
        reply(&mut driver, B, "b2", 20);
        let pending = driver.reads.pending().last().unwrap();
        assert_eq!((pending.ts, pending.unread), (20, true));
        assert!(dismissed.is_empty());

        driver.execute(Effect::Chat(Envelope::History(crate::events::History {
            request_id: None,
            conv_id: B.into(),
            items: Some(vec![crate::model::Item::live("agent", "b2", "hi", 20)]),
            more: false,
            before: None,
        })));
        driver.publish();
        let pending = driver.reads.pending().last().unwrap();
        assert_eq!((pending.ts, pending.unread), (20, false));
        assert_eq!(dismissed.try_recv().unwrap(), (B.into(), 20));
        assert!(dismissed.is_empty());
        assert_eq!(handle.unread(), 0);

        cursor(&mut driver, B, "b2", 20, true);
        assert_eq!(handle.unread(), 0);
        assert_eq!(driver.reads.pending().len(), 1);
        assert!(dismissed.is_empty());
        cursor(&mut driver, B, "b2", 20, false);
        assert_eq!(handle.unread(), 0);
        assert!(driver.reads.pending().is_empty());
        assert_eq!(dismissed.try_recv().unwrap(), (B.into(), 20));
        assert!(dismissed.is_empty());
    }

    #[tokio::test]
    async fn a_first_page_behind_settings_reads_only_after_refocus() {
        let (handle, mut driver) = driver();
        driver.focus(true);
        driver.sync_event(sync::Event::Open(Some(B.into())));
        driver.read_event(reads::Event::SessionOpened);
        driver.sync_event(sync::Event::SessionOpened(false));
        driver.execute(Effect::Chat(Envelope::ConvList(crate::events::ConvList {
            conversations: Some(vec![]),
            raw: 0,
        })));
        driver.focus(false);
        reply(&mut driver, B, "b1", 10);
        driver.execute(Effect::Chat(Envelope::History(crate::events::History {
            request_id: None,
            conv_id: B.into(),
            items: Some(vec![crate::model::Item::live("agent", "b1", "hi", 10)]),
            more: false,
            before: None,
        })));
        driver.publish();
        reply(&mut driver, B, "b2", 20);
        assert_eq!(handle.unread(), 2);
        assert!(driver.reads.pending().is_empty());

        driver.focus(true);
        driver.publish();
        assert_eq!(handle.unread(), 0);
        let sent: Vec<_> = driver
            .reads
            .pending()
            .iter()
            .map(|c| (c.message_id.as_str(), c.unread))
            .collect();
        assert_eq!(sent, [("b2", false)]);
    }

    #[tokio::test]
    async fn unread_counts_stay_in_memory() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let (handle, mut driver) = Driver::new(
            Arc::new(SystemPlatform { dir: dir.clone() }),
            Box::new(Refuses),
            Options::default(),
            "test",
            |_| {},
        );
        driver.launch();
        reply(&mut driver, A, "a1", 10);
        cursor(&mut driver, B, "b1", 10, true);
        assert_eq!(handle.unread(), 2);
        let files: Vec<_> = std::fs::read_dir(&dir)
            .map(|entries| entries.flatten().map(|e| e.file_name()).collect())
            .unwrap_or_default();
        assert!(files.is_empty(), "{files:?}");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn unsent_sees_a_send_enqueued_just_before() {
        let (handle, driver) = driver();
        let task = tokio::spawn(driver.run());
        assert_eq!(handle.unsent().await, Some(0));
        handle
            .command(Command::SendMessage {
                conv_id: A.into(),
                text: "hello".into(),
                drop_on_accepted: false,
            })
            .unwrap();
        assert_eq!(handle.unsent().await, Some(1));
        handle.command(Command::Quit).unwrap();
        task.await.unwrap();
        assert_eq!(handle.unsent().await, None);
    }
}

#[cfg(test)]
mod reaction_tests {
    use super::*;
    use crate::{
        link::Link,
        model::{Conversation, Item},
        platform::SystemPlatform,
        reactions::{By, Reaction, NOT_SENT},
    };

    const CONV: &str = "00000000-0000-4000-8000-000000000001";
    const OTHER: &str = "00000000-0000-4000-8000-000000000003";
    const MSG: &str = "00000000-0000-4000-8000-000000000002";

    struct NoStore;
    impl Protector for NoStore {
        fn protect(&self, _: &[u8]) -> std::io::Result<Vec<u8>> {
            panic!("reactions must not touch the store")
        }
        fn unprotect(&self, _: &[u8]) -> std::io::Result<Vec<u8>> {
            panic!("reactions must not touch the store")
        }
    }

    type Writer = crate::outgoing::Writer;

    fn open() -> (Handle, Driver, Writer) {
        let (handle, mut driver) = Driver::new(
            Arc::new(SystemPlatform {
                dir: std::env::temp_dir().join(format!("yorozu-reaction-{}", uuid::Uuid::new_v4())),
            }),
            Box::new(NoStore),
            Options::default(),
            "test",
            |_| {},
        );
        let link = Link::parse(&format!(
            "yorozu://pair?v=3&relay=wss%3A%2F%2Frelay.example.invalid&key={}&token=AAAA&room={}&secret=AAAA",
            b64([0x44; 32]),
            b64([0x55; 32]),
        ))
        .unwrap();
        driver.record = Some(Pairing::new(&link, [3; 32], [4; 32]));
        driver.session = Some(Session::new([1; 8], [2; 32], [3; 32]));
        let rx = driver.outgoing.open();
        driver.conn.state = State::Open;
        driver.host_reactions = true;
        driver.sync_event(sync::Event::Open(Some(CONV.into())));
        let open = driver.chat.open.as_mut().unwrap();
        open.items = vec![Item::live("agent", MSG, "hi", 1)];
        open.fresh = false;
        (handle, driver, rx)
    }

    fn pick(driver: &mut Driver, emoji: &str) {
        driver.react(CONV.into(), MSG.into(), emoji.into());
    }

    fn echo(driver: &mut Driver, emoji: &str, by: By) {
        driver.execute(Effect::Chat(Envelope::Reaction(Reaction {
            conv_id: CONV.into(),
            message_id: MSG.into(),
            emoji: emoji.into(),
            remove: None,
            by: Some(by),
        })));
    }

    fn notices(handle: &Handle) -> u64 {
        handle.snapshot().notice.map_or(0, |n| n.seq)
    }

    fn take(rx: &mut Writer) -> Settle {
        let (value, settle) = rx.try_recv_settled().unwrap();
        assert_eq!(value["type"], "frame");
        settle.unwrap()
    }

    fn write(rx: &mut Writer) {
        while let Some((_, settle)) = rx.try_recv_settled() {
            settle.unwrap().finish(true);
        }
    }

    fn settle(driver: &mut Driver) {
        while let Ok(input) = driver.rx.try_recv() {
            if let Input::Reaction(id, sent) = input {
                driver.reaction_settled(id, sent);
            }
        }
        driver.publish();
    }

    fn pending(handle: &Handle) -> bool {
        handle.snapshot().open.unwrap().items[0].reaction_pending
    }

    #[tokio::test]
    async fn deleting_one_chat_cancels_its_buffered_reaction_only() {
        let (handle, mut driver, mut rx) = open();
        pick(&mut driver, "👍");
        let erased = driver.reaction_seq;
        driver.sync_event(sync::Event::Open(Some(OTHER.into())));
        let open = driver.chat.open.as_mut().unwrap();
        open.items = vec![Item::live("agent", MSG, "hello", 2)];
        open.fresh = false;
        driver.react(OTHER.into(), MSG.into(), "❤️".into());
        let surviving = driver.reaction_seq;
        assert_ne!(erased, surviving);
        driver.sync_event(sync::Event::Live(Envelope::ConvUpdate(Conversation {
            conv_id: CONV.into(),
            rev: None,
            updated_at: 0,
            title: None,
            archived: false,
            deleted: true,
            ..Default::default()
        })));

        let write = take(&mut rx);
        assert_eq!(write.id, surviving);
        assert!(rx.try_recv_settled().is_none());
        settle(&mut driver);
        assert_eq!(notices(&handle), 1);
        assert_eq!(handle.snapshot().notice.unwrap().text, NOT_SENT);
        assert!(pending(&handle));

        write.finish(true);
        settle(&mut driver);
        assert!(!pending(&handle));
        assert!(driver.reactions_pending.is_empty());
        assert_eq!(notices(&handle), 1);
    }

    #[tokio::test]
    async fn written_picks_never_report_failure_and_echoes_update_chips() {
        let (handle, mut driver, mut rx) = open();
        pick(&mut driver, "👍");
        pick(&mut driver, "❤️");
        settle(&mut driver);
        assert!(pending(&handle));
        write(&mut rx);
        settle(&mut driver);
        assert!(!pending(&handle));
        echo(&mut driver, "🎉", By::Agent);
        echo(&mut driver, "👍", By::User);
        let chips = |d: &Driver| d.chat.open.as_ref().unwrap().items[0].reactions.clone();
        let got = chips(&driver).unwrap();
        assert_eq!(
            (got.user.as_deref(), got.agent.as_deref()),
            (Some("👍"), Some("🎉"))
        );
        driver.sync_event(sync::Event::Open(Some(OTHER.into())));
        echo(&mut driver, "❤️", By::User);
        driver.conn_event(EventKind::Stop, None);
        settle(&mut driver);
        assert_ne!(driver.conn.state, State::Open);
        assert_eq!(notices(&handle), 0);
    }

    #[tokio::test]
    async fn a_write_in_flight_across_session_loss_that_completes_is_not_reported() {
        for lost in [EventKind::Stop, EventKind::Error] {
            let (handle, mut driver, mut rx) = open();
            pick(&mut driver, "👍");
            let in_flight = take(&mut rx);
            driver.conn_event(lost, None);
            assert_ne!(driver.conn.state, State::Open);
            settle(&mut driver);
            assert_eq!(notices(&handle), 0);
            assert!(pending(&handle));
            in_flight.finish(true);
            settle(&mut driver);
            assert_eq!(notices(&handle), 0);
            assert!(!pending(&handle));
        }
    }

    #[tokio::test]
    async fn two_identical_picks_before_one_echo_are_not_reported_after_disconnect() {
        let (handle, mut driver, mut rx) = open();
        pick(&mut driver, "👍");
        pick(&mut driver, "👍");
        write(&mut rx);
        echo(&mut driver, "👍", By::User);
        driver.conn_event(EventKind::Stop, None);
        settle(&mut driver);
        assert_eq!(notices(&handle), 0);
    }

    #[tokio::test]
    async fn a_failed_write_reports_failure_despite_a_matching_broadcast() {
        let (handle, mut driver, mut rx) = open();
        pick(&mut driver, "👍");
        echo(&mut driver, "👍", By::User);
        let got = driver.chat.open.as_ref().unwrap().items[0]
            .reactions
            .clone();
        assert_eq!(got.unwrap().user.as_deref(), Some("👍"));
        take(&mut rx).finish(false);
        settle(&mut driver);
        assert_eq!(notices(&handle), 1);
        assert_eq!(handle.snapshot().notice.unwrap().text, NOT_SENT);
        assert!(!pending(&handle));
    }

    #[tokio::test]
    async fn an_abandoned_write_reports_failure_after_earlier_picks_were_written() {
        let (handle, mut driver, mut rx) = open();
        pick(&mut driver, "👍");
        write(&mut rx);
        pick(&mut driver, "❤️");
        echo(&mut driver, "👍", By::Agent);
        driver.conn_event(EventKind::Stop, None);
        settle(&mut driver);
        assert_eq!(notices(&handle), 0);
        drop(rx);
        settle(&mut driver);
        assert_eq!(notices(&handle), 1);
        assert_eq!(handle.snapshot().notice.unwrap().text, NOT_SENT);
        assert!(!pending(&handle));
    }

    #[tokio::test]
    async fn a_write_cancelled_mid_send_reports_failure() {
        let (handle, mut driver, mut rx) = open();
        pick(&mut driver, "👍");
        let in_flight = take(&mut rx);
        settle(&mut driver);
        assert!(pending(&handle));
        drop(in_flight);
        settle(&mut driver);
        assert_eq!(notices(&handle), 1);
        assert!(!pending(&handle));
    }

    #[tokio::test]
    async fn picks_that_cannot_be_written_report_failure() {
        let (handle, mut driver, _rx) = open();
        driver.outgoing.close();
        pick(&mut driver, "👍");
        settle(&mut driver);
        assert_eq!(notices(&handle), 1);
        let (handle, mut driver, _rx) = open();
        driver.conn_event(EventKind::Stop, None);
        pick(&mut driver, "👍");
        assert_eq!(notices(&handle), 1);
        assert_eq!(handle.snapshot().notice.unwrap().text, NOT_SENT);
        driver.react("x".into(), MSG.into(), "👍".into());
        assert_eq!(notices(&handle), 1);
    }
}

#[cfg(all(test, feature = "insecure-plaintext-store"))]
#[path = "../tests/pq/negotiation.rs"]
mod pq_tests;

#[cfg(test)]
#[path = "../tests/transfer_driver/mod.rs"]
mod transfer_driver_tests;

#[cfg(test)]
#[path = "../tests/race_driver/mod.rs"]
mod race_driver_tests;

#[cfg(test)]
#[path = "../tests/chat_turn/mod.rs"]
mod chat_turn_tests;

#[cfg(test)]
mod replaced_and_platform_tests {
    use super::*;
    use crate::{link::Link, platform::SystemPlatform};

    struct Unused;
    impl Protector for Unused {
        fn protect(&self, _: &[u8]) -> std::io::Result<Vec<u8>> {
            Err(std::io::Error::other("unused"))
        }
        fn unprotect(&self, _: &[u8]) -> std::io::Result<Vec<u8>> {
            Err(std::io::Error::other("unused"))
        }
    }

    #[tokio::test]
    async fn relay_acceptance_without_host_delivery_requeues_and_stops() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let (handle, mut driver) = Driver::new(
            Arc::new(SystemPlatform { dir: dir.clone() }),
            Box::new(Unused),
            Options {
                fast: true,
                ..Options::default()
            },
            "test",
            |_| {},
        );
        driver.conn.state = State::Open;
        driver.outbox.step(outbox::Event::SessionOpened);
        driver.outbox.step(outbox::Event::Send(ChatMessage {
            conv_id: "conv".into(),
            message_id: "message".into(),
            text: "keep".into(),
            attachments: None,
            reply_to: None,
        }));
        driver.outbox.step(outbox::Event::Frame {
            message_id: "message".into(),
            sig: "sig".into(),
        });
        driver.handle_accepted("sig".into());
        let task = tokio::spawn(driver.run());
        tokio::time::timeout(Duration::from_secs(4), async {
            while !handle.snapshot().replaced {
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        })
        .await
        .unwrap();
        assert_eq!(handle.unsent().await, Some(1));
        handle.command(Command::Quit).unwrap();
        task.await.unwrap();
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn replaced_4102_stops_reconnect_loop_and_retry_starts_dialing() {
        let dir = std::env::temp_dir().join(format!("yorozu-4102-{}", uuid::Uuid::new_v4()));
        let (handle, mut driver) = Driver::new(
            Arc::new(SystemPlatform { dir: dir.clone() }),
            Box::new(Unused),
            Options::default(),
            "test",
            |_| {},
        );
        let link = Link::parse(&format!(
            "yorozu://pair?v=3&relay=ws://127.0.0.1:9&key={}&token=AAAA&room={}&secret=AAAA",
            b64([0x44; 32]),
            b64([0x55; 32]),
        ))
        .unwrap();
        let mut record = Pairing::new(&link, [3; 32], [4; 32]);
        record.standing = Standing::Known;
        record.token = None;
        record.secret = None;
        driver.record = Some(record);
        driver.pairing = pairing::State::Paired;
        driver.conn.state = State::Open;
        driver.publish();

        driver.conn_event(
            EventKind::Close {
                code: 4102,
                reason: "replaced".into(),
            },
            None,
        );
        driver.publish();

        let snap = handle.snapshot();
        assert!(matches!(snap.pairing, PairingView::Paired));
        assert!(snap.replaced);
        assert_eq!(snap.status.as_deref(), Some(pairing::S14));
        assert_eq!(
            driver.conn.state,
            State::Idle(Some(connection::Terminal::Replaced))
        );
        assert!(!driver.timers.contains_key(&Timer::Backoff));
        assert!(driver.socket.is_none());

        driver.conn_event(EventKind::Start, None);
        driver.publish();
        let after = handle.snapshot();
        assert!(!after.replaced);
        assert_eq!(driver.conn.state, State::Dialing);
        driver.close();
        for (_, task) in driver.timers.drain() {
            task.abort();
        }
        let _ = std::fs::remove_dir_all(dir);
    }

    struct Polls {
        dir: std::path::PathBuf,
        idle: Arc<std::sync::atomic::AtomicBool>,
        late: std::sync::atomic::AtomicUsize,
    }
    impl Polls {
        fn poll(&self) {
            if self.idle.load(std::sync::atomic::Ordering::Relaxed) {
                self.late.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            }
        }
    }
    impl crate::platform::Platform for Polls {
        fn now_ms(&self) -> u64 {
            1_000_000
        }
        fn random_bytes(&self, bytes: &mut [u8]) {
            bytes.fill(7);
        }
        fn computer_name(&self) -> String {
            "test".into()
        }
        fn data_dir(&self) -> std::path::PathBuf {
            self.dir.clone()
        }
        fn sleep(
            &self,
            _: Duration,
        ) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>> {
            Box::pin(std::future::pending())
        }
        fn interfaces(&self) -> Vec<crate::direct::LocalInterface> {
            self.poll();
            Vec::new()
        }
        fn network_kind(&self) -> &'static str {
            self.poll();
            "wifi"
        }
    }

    #[tokio::test]
    async fn a_displaced_paired_client_publishes_replaced_before_any_race_work() {
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
        let dir = std::env::temp_dir().join(format!("yorozu-displaced-{}", uuid::Uuid::new_v4()));
        let idle = Arc::new(AtomicBool::new(false));
        let platform = Arc::new(Polls {
            dir: dir.clone(),
            idle: idle.clone(),
            late: AtomicUsize::new(0),
        });
        let (handle, mut driver) = Driver::new(
            platform.clone(),
            Box::new(Unused),
            Options::default(),
            "test",
            move |notification| {
                if matches!(notification, Notification::Connection("Idle")) {
                    idle.store(true, Ordering::Relaxed);
                }
            },
        );
        let link = Link::parse(&format!(
            "yorozu://pair?v=3&relay=ws://127.0.0.1:9&key={}&token=AAAA&room={}&secret=AAAA",
            b64([0x44; 32]),
            b64([0x55; 32]),
        ))
        .unwrap();
        let mut record = Pairing::new(&link, [3; 32], [4; 32]);
        record.standing = Standing::Known;
        record.token = None;
        record.secret = None;
        driver.record = Some(record);
        driver.pairing = pairing::State::Paired;
        driver.conn.state = State::Open;
        driver.outbox.step(outbox::Event::SessionOpened);
        driver.outbox.step(outbox::Event::Send(ChatMessage {
            conv_id: "conv".into(),
            message_id: "message".into(),
            text: "keep".into(),
            attachments: None,
            reply_to: None,
        }));
        driver.outbox.step(outbox::Event::Frame {
            message_id: "message".into(),
            sig: "sig".into(),
        });
        driver.handle_accepted("sig".into());
        driver.publish();
        let round = driver.race.round;

        driver.tick(Duration::ZERO);

        assert_eq!(
            driver.conn.state,
            State::Idle(Some(connection::Terminal::Replaced))
        );
        assert!(handle.snapshot().replaced);
        assert_eq!(platform.late.load(Ordering::Relaxed), 0);
        assert_eq!(driver.race.round, round);
        assert_eq!(driver.unsent(), 1);

        driver.tick(Duration::ZERO);
        driver.race_recover(false);
        assert_eq!(
            driver.conn.state,
            State::Idle(Some(connection::Terminal::Replaced))
        );
        assert_eq!(driver.race.round, round);
        assert!(!driver.timers.contains_key(&Timer::Backoff));

        driver.conn_event(EventKind::Start, None);
        driver.publish();
        assert!(!handle.snapshot().replaced);
        assert_eq!(driver.conn.state, State::Dialing);
        assert_eq!(driver.unsent(), 1);
        driver.close();
        for (_, task) in driver.timers.drain() {
            task.abort();
        }
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn a_fetch_queued_behind_an_import_rejection_never_reaches_the_replacement_session() {
        let dir = std::env::temp_dir().join(format!("yorozu-stale-fetch-{}", uuid::Uuid::new_v4()));
        let (handle, mut driver) = Driver::new(
            Arc::new(SystemPlatform { dir: dir.clone() }),
            Box::new(Unused),
            Options::default(),
            "test",
            |_| {},
        );
        let link = Link::parse(&format!(
            "yorozu://pair?v=3&relay=ws://127.0.0.1:9&key={}&token=AAAA&room={}&secret=AAAA",
            b64([0x44; 32]),
            b64([0x55; 32]),
        ))
        .unwrap();
        driver.record = Some(Pairing::new(&link, [3; 32], [4; 32]));
        driver.pairing = pairing::State::Paired;
        #[cfg(target_os = "macos")]
        {
            driver.import_marker = Some(crate::import_macos::ImportMarker {
                state: crate::import_macos::MarkerState::Imported,
                fp: None,
            });
            assert!(matches!(
                driver.import_event(PairEvent::Terminal(connection::Terminal::Revoked)),
                PairEvent::ImportRejected
            ));
        }
        let attachment = |id: &str| Attachment {
            id: id.into(),
            name: "report.pdf".into(),
            mime: "application/pdf".into(),
            size: 3,
            uploaded: None,
            failure: None,
        };
        let stale = "aaaaaaaa-0000-4000-8000-00000000000a";
        let fresh = "bbbbbbbb-0000-4000-8000-00000000000b";

        driver.pair_event(PairEvent::Terminal(connection::Terminal::Revoked));
        assert_ne!(driver.pairing, pairing::State::Paired);
        driver.fetch(attachment(stale));
        assert!(driver.transfers.views().is_empty());

        driver.pairing = pairing::State::Paired;
        driver.fetch(attachment(fresh));
        driver.publish();
        let ids: Vec<_> = handle
            .snapshot()
            .transfers
            .into_iter()
            .map(|t| t.attachment_id)
            .collect();
        assert_eq!(ids, [fresh]);
        driver.close();
        for (_, task) in driver.timers.drain() {
            task.abort();
        }
        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(not(target_os = "macos"))]
    #[tokio::test]
    async fn non_macos_has_no_importer_and_import_commands_are_noops() {
        let dir = std::env::temp_dir().join(format!("yorozu-nonmac-{}", uuid::Uuid::new_v4()));
        let (handle, driver) = Driver::new(
            Arc::new(SystemPlatform { dir: dir.clone() }),
            Box::new(Unused),
            Options::default(),
            "test",
            |_| {},
        );
        let task = tokio::spawn(driver.run());
        handle.command(Command::ImportPairing).unwrap();
        handle.command(Command::SkipImport).unwrap();
        let _ = handle.unsent().await;
        let snap = handle.snapshot();
        assert!(matches!(snap.pairing, PairingView::Unpaired));
        assert!(!snap.can_import_mac_pairing);
        assert!(!dir.join("import.json").exists());
        handle.command(Command::Quit).unwrap();
        task.await.unwrap();
        let _ = std::fs::remove_dir_all(dir);
    }
}

#[cfg(test)]
mod liveness_binding_tests;
