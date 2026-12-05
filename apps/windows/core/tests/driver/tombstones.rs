use super::*;
use crate::{gate::TOMBSTONES, link::Link, sync::REMOVED};
use rand_core::{OsRng, RngCore};
use std::{
    collections::{BTreeSet, HashMap},
    future::Future,
    path::PathBuf,
    pin::Pin,
    sync::atomic::{AtomicU64, Ordering},
};

const HOST: [u8; 32] = [9; 32];

struct Clock {
    now: AtomicU64,
    dir: PathBuf,
}
impl Platform for Clock {
    fn now_ms(&self) -> u64 {
        self.now.load(Ordering::SeqCst)
    }
    fn random_bytes(&self, bytes: &mut [u8]) {
        OsRng.fill_bytes(bytes);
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
}
struct Refuse;
impl Protector for Refuse {
    fn protect(&self, _: &[u8]) -> std::io::Result<Vec<u8>> {
        Err(std::io::Error::other("test store"))
    }
    fn unprotect(&self, _: &[u8]) -> std::io::Result<Vec<u8>> {
        Err(std::io::Error::other("test store"))
    }
}

#[derive(Default)]
struct Host {
    convs: BTreeSet<String>,
    reads: HashMap<String, ReadCursor>,
    messages: Vec<ChatMessage>,
    cursors: Vec<ReadCursor>,
    lists: usize,
    histories: Vec<String>,
    kinds: Vec<String>,
    deaf: bool,
}

struct Rig {
    driver: Driver,
    clock: Arc<Clock>,
    rx: mpsc::UnboundedReceiver<Value>,
    session: Option<Session>,
    host: Host,
}

fn id(n: u32) -> String {
    format!("00000000-0000-4000-8000-{n:012}")
}

impl Rig {
    fn new() -> Self {
        let clock = Arc::new(Clock {
            now: AtomicU64::new(1_000_000),
            dir: std::env::temp_dir().join(format!("yorozu-tomb-{}", uuid::Uuid::new_v4())),
        });
        let (_, mut driver) = Driver::new(
            clock.clone(),
            Box::new(Refuse),
            Options::default(),
            "test",
            |_| {},
        );
        Self::pair(&mut driver);
        Self {
            driver,
            clock,
            rx: mpsc::unbounded_channel().1,
            session: None,
            host: Host::default(),
        }
    }
    fn pair(driver: &mut Driver) {
        let link = Link {
            relay: "ws://127.0.0.1:9".into(),
            room: b64([7; 32]),
            host_key: wire::static_public(&HOST),
            token: "AQ".into(),
            secret: "Ag".into(),
            pq: false,
        };
        let mut record = Pairing::new(&link, [3; 32], [4; 32]);
        record.standing = Standing::Known;
        record.token = None;
        record.secret = None;
        driver.record = Some(record);
        driver.pairing = pairing::State::Paired;
        driver.conn.standing = Standing::Known;
    }
    fn connect(&mut self) {
        let (tx, rx) = mpsc::unbounded_channel();
        self.rx = rx;
        self.host.deaf = false;
        let d = &mut self.driver;
        d.conn.state = State::Dialing;
        d.outgoing = Some(tx);
        let g = d.conn.socket_generation;
        d.conn_event(EventKind::SocketOpen, Some(g));
        d.relay(json!({"type":"nonce","nonce":"n"}), g);
        d.relay(json!({"type":"joined","ownerOnline":true}), g);
        let mut init = None;
        while let Ok(v) = self.rx.try_recv() {
            if v["type"] == "frame" {
                init = v["payload"].as_str().and_then(Frame::decode);
            }
        }
        let Some(Frame::Init { signing, message }) = init else {
            panic!("no init frame")
        };
        let room = self.driver.record.as_ref().unwrap().room.clone();
        let mut responder = snow::Builder::new("Noise_IK_25519_ChaChaPoly_SHA256".parse().unwrap())
            .local_private_key(&HOST)
            .unwrap()
            .prologue(format!("yorozu|{room}|{}", b64(signing)).as_bytes())
            .unwrap()
            .build_responder()
            .unwrap();
        let mut buf = vec![0; 65535];
        responder.read_message(&message, &mut buf).unwrap();
        let len = responder.write_message(&[], &mut buf).unwrap();
        let sid: [u8; 8] = message[..8].try_into().unwrap();
        self.frame(Frame::Response {
            sid,
            message: buf[..len].to_vec(),
        });
        let (recv, send) = responder.dangerously_get_raw_split();
        self.session = Some(Session::new(sid, send, recv));
        self.pump();
        self.deliver(json!({"kind":"peer_info","data":{"protocolMin":3,"protocolMax":3,"app":"host","capabilities":[]}}));
        assert_eq!(self.driver.conn.state, State::Open);
        let replay: Vec<_> = self.host.reads.values().cloned().collect();
        for cursor in replay {
            self.deliver(json!({"kind":"read_cursor","data":cursor}));
        }
    }
    fn drop_conn(&mut self) {
        self.pump();
        self.driver.conn_event(EventKind::Error, None);
        self.session = None;
    }
    fn frame(&mut self, frame: Frame) {
        let g = self.driver.conn.socket_generation;
        self.driver
            .relay(json!({"type":"frame","payload":frame.encode()}), g);
    }
    fn deliver(&mut self, envelope: Value) {
        let bytes = serde_json::to_vec(&envelope).unwrap();
        let frame = self.session.as_mut().unwrap().seal(&bytes).unwrap();
        self.frame(frame);
        self.pump();
    }
    fn pump(&mut self) {
        while let Ok(v) = self.rx.try_recv() {
            let Some(frame) = v["payload"].as_str().and_then(Frame::decode) else {
                continue;
            };
            let Some(bytes) = self.session.as_mut().and_then(|s| s.open(&frame)) else {
                continue;
            };
            if self.host.deaf {
                continue;
            }
            let envelope: Value = serde_json::from_slice(&bytes).unwrap();
            let data = envelope["data"].clone();
            let kind = envelope["kind"].as_str().unwrap();
            self.host.kinds.push(kind.into());
            match kind {
                "message" => {
                    let m: ChatMessage = serde_json::from_value(data).unwrap();
                    self.host.convs.insert(m.conv_id.clone());
                    self.host.messages.push(m);
                }
                "read_cursor" => {
                    let c: ReadCursor = serde_json::from_value(data).unwrap();
                    let merged = match self.host.reads.get(&c.conv_id) {
                        Some(held) if held.ts > c.ts => ReadCursor {
                            unread: c.unread,
                            ..held.clone()
                        },
                        _ => c.clone(),
                    };
                    self.host.reads.insert(c.conv_id.clone(), merged);
                    self.host.cursors.push(c);
                }
                "conv_list" => self.host.lists += 1,
                "history" => self
                    .host
                    .histories
                    .push(data["convId"].as_str().unwrap().into()),
                _ => {}
            }
        }
    }
    fn cmd(&mut self, command: Command) {
        self.driver.command(command);
        self.pump();
    }
    fn open(&mut self, conv: &str) {
        self.cmd(Command::OpenConversation(Some(conv.into())));
    }
    fn send(&mut self, conv: &str, text: &str) {
        self.cmd(Command::SendMessage {
            conv_id: conv.into(),
            text: text.into(),
            drop_on_accepted: false,
        });
    }
    fn tick(&mut self, ms: u64) {
        let now = self.clock.now.fetch_add(ms, Ordering::SeqCst) + ms;
        if self.driver.chat.due(now) {
            self.driver.sync_event(sync::Event::Tick);
        }
        self.pump();
    }
    fn list(&mut self, ids: &[String]) {
        let rows: Vec<_> = ids
            .iter()
            .map(|c| json!({"convId":c,"updatedAt":1}))
            .collect();
        self.deliver(json!({"kind":"conv_list","data":{"conversations":rows}}));
    }
    fn full_list(&mut self) {
        let ids: Vec<_> = self.host.convs.iter().cloned().collect();
        self.list(&ids);
    }
    fn capped(&mut self) {
        let ids: Vec<_> = (0..2000).map(|n| id(500_000 + n)).collect();
        self.list(&ids);
    }
    fn page(&mut self, conv: &str, message: &str, ts: i64) {
        self.deliver(json!({"kind":"history","data":{"convId":conv,"items":[{"kind":"agent","id":message,"seq":ts,"ts":ts,"text":"hello"}],"more":false}}));
    }
    fn reply(&mut self, conv: &str, message: &str, ts: i64) {
        self.deliver(
            json!({"kind":"reply","data":{"convId":conv,"messageId":message,"text":"late","ts":ts}}),
        );
    }
    fn update(&mut self, conv: &str, extra: Value) {
        let mut data = json!({ "convId": conv });
        data.as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        self.deliver(json!({"kind":"conv_update","data":data}));
    }
    fn delete_elsewhere(&mut self, conv: &str) {
        self.host.convs.remove(conv);
        self.host.reads.remove(conv);
    }
    fn cursors(&self, conv: &str) -> usize {
        self.host
            .cursors
            .iter()
            .filter(|c| c.conv_id == conv)
            .count()
    }
    fn messages(&self, conv: &str) -> Vec<String> {
        self.host
            .messages
            .iter()
            .filter(|m| m.conv_id == conv)
            .map(|m| m.text.clone())
            .collect()
    }
    fn snapshot(&self) -> Snapshot {
        self.driver.publish();
        self.driver.handle.snapshot()
    }
    fn listed(&self, conv: &str) -> bool {
        self.snapshot().list.iter().any(|c| c.conv_id == conv)
    }
    fn opened(&self) -> Option<String> {
        self.snapshot().open.map(|o| o.conv_id)
    }
    fn removed_notice(&self) -> bool {
        self.snapshot().notice.is_some_and(|n| n.text == REMOVED)
    }
    fn read_record(&mut self, conv: &str) -> usize {
        self.host.convs.insert(conv.into());
        self.full_list();
        self.open(conv);
        self.page(conv, &id(900), 10);
        self.cursors(conv)
    }
}
impl Drop for Rig {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.clock.dir);
    }
}

#[tokio::test]
async fn offline_delete_elsewhere_reaches_the_host_through_no_reconnect() {
    let x = id(1);
    let mut r = Rig::new();
    r.connect();
    assert_eq!(r.read_record(&x), 1);
    r.drop_conn();
    r.send(&x, "offline");
    r.delete_elsewhere(&x);
    r.connect();
    assert_eq!((r.cursors(&x), r.messages(&x).len()), (1, 0));
    r.full_list();
    assert!(!r.listed(&x));
    assert_eq!(r.opened(), None);
    assert!(r.removed_notice());
    r.reply(&x, &id(901), 20);
    r.deliver(json!({"kind":"typing","data":{"convId":x,"active":true}}));
    assert!(!r.listed(&x));
    for _ in 0..2 {
        r.drop_conn();
        r.connect();
        r.full_list();
    }
    assert_eq!((r.cursors(&x), r.messages(&x).len()), (1, 0));
    assert!(!r.host.reads.contains_key(&x));
    assert!(!r.host.convs.contains(&x));
    assert!(!r.listed(&x));
}

#[tokio::test]
async fn capped_list_holds_then_a_full_list_releases_once_and_a_full_omission_deletes() {
    let x = id(1);
    let mut r = Rig::new();
    r.connect();
    r.read_record(&x);
    r.drop_conn();
    r.connect();
    r.capped();
    r.cmd(Command::Focus(true));
    r.reply(&x, &id(902), 20);
    r.deliver(json!({"kind":"delivered","data":{"convId":x,"messageId":id(903)}}));
    r.page(&x, &id(902), 20);
    r.send(&x, "two");
    assert_eq!((r.cursors(&x), r.messages(&x).len()), (1, 0));
    assert!(r.listed(&x));
    r.drop_conn();
    r.connect();
    assert_eq!((r.cursors(&x), r.messages(&x).len()), (1, 0));
    r.full_list();
    assert_eq!((r.cursors(&x), r.messages(&x)), (2, vec!["two".into()]));
    assert_eq!(r.host.reads[&x].ts, 20);
    r.update(&x, json!({}));
    r.tick(60_000);
    assert_eq!((r.cursors(&x), r.messages(&x).len()), (2, 1));
    r.drop_conn();
    r.send(&x, "three");
    r.delete_elsewhere(&x);
    r.connect();
    r.full_list();
    assert_eq!((r.cursors(&x), r.messages(&x).len()), (2, 1));
    assert!(!r.listed(&x));
    assert!(r.removed_notice());
}

#[tokio::test]
async fn partly_decoded_list_holds_omitted_chats() {
    let x = id(1);
    let mut r = Rig::new();
    r.connect();
    r.read_record(&x);
    r.drop_conn();
    r.send(&x, "held");
    r.connect();
    r.deliver(json!({"kind":"conv_list","data":{"conversations":[{"convId":"bad","updatedAt":1},{"convId":id(2),"updatedAt":1}]}}));
    assert!(r.messages(&x).is_empty());
    assert!(r.listed(&x));
    r.drop_conn();
    r.connect();
    r.full_list();
    assert_eq!(r.messages(&x), vec!["held".to_string()]);
}

#[tokio::test]
async fn first_catalog_times_out_then_errors_then_succeeds_while_history_proceeds() {
    let (x, b) = (id(1), id(2));
    let mut r = Rig::new();
    r.connect();
    r.host.convs.insert(b.clone());
    r.read_record(&x);
    r.open(&b);
    r.page(&b, &id(910), 5);
    r.drop_conn();
    r.send(&x, "queued");
    r.connect();
    assert_eq!((r.host.lists, r.messages(&x).len()), (2, 0));
    r.tick(30_000);
    assert_eq!(r.host.histories.last(), Some(&b));
    r.page(&b, &id(911), 6);
    assert!(r
        .snapshot()
        .open
        .is_some_and(|o| o.items.iter().any(|i| i.id == id(911))));
    r.tick(1_000);
    assert_eq!(r.host.lists, 3);
    r.deliver(json!({"kind":"error","data":{"code":"internal","message":"list"}}));
    r.tick(1_000);
    assert_eq!(r.host.lists, 3);
    r.tick(1_000);
    assert_eq!((r.host.lists, r.messages(&x).len()), (4, 0));
    r.full_list();
    r.tick(120_000);
    assert_eq!(r.messages(&x), vec!["queued".to_string()]);
    assert_eq!(r.host.lists, 4);
}

#[tokio::test]
async fn new_local_conversation_sends_at_once_and_is_held_after_a_reconnect() {
    let y = id(3);
    let mut r = Rig::new();
    r.cmd(Command::NewConversation(Some(y.clone())));
    r.send(&y, "one");
    r.connect();
    let kinds: Vec<_> = r.host.kinds.iter().map(String::as_str).collect();
    assert_eq!(kinds, ["peer_info", "conv_list", "message", "cron_list"]);
    r.send(&y, "two");
    assert_eq!(r.messages(&y), vec!["one".to_string(), "two".into()]);
    for m in r.host.messages.clone() {
        r.deliver(json!({"kind":"delivered","data":{"convId":m.conv_id,"messageId":m.message_id}}));
    }
    r.drop_conn();
    r.send(&y, "three");
    r.connect();
    assert_eq!(r.messages(&y).len(), 2);
    r.full_list();
    assert_eq!(
        r.messages(&y),
        vec!["one".to_string(), "two".into(), "three".into()]
    );
}

#[tokio::test]
async fn a_lost_delivery_receipt_never_lets_a_second_message_recreate_a_deleted_chat() {
    let y = id(3);
    let mut r = Rig::new();
    r.connect();
    r.full_list();
    r.cmd(Command::NewConversation(Some(y.clone())));
    r.send(&y, "one");
    let first = r.host.messages[0].message_id.clone();
    r.drop_conn();
    r.delete_elsewhere(&y);
    r.send(&y, "two");
    r.connect();
    r.full_list();
    let ids: Vec<_> = r.host.messages.iter().map(|m| &m.message_id).collect();
    assert_eq!(ids, vec![&first]);
    assert!(!r.host.convs.contains(&y));
    assert!(!r.listed(&y));
    assert!(r.removed_notice());
}

#[tokio::test]
async fn unpair_clears_holds_and_tombstones() {
    let (x, z) = (id(1), id(4));
    let mut r = Rig::new();
    r.connect();
    r.host.convs.insert(z.clone());
    r.read_record(&x);
    r.update(&x, json!({"deleted":true}));
    r.drop_conn();
    r.send(&z, "held");
    r.driver.pair_event(PairEvent::Forget);
    Rig::pair(&mut r.driver);
    r.connect();
    r.full_list();
    assert!(r.messages(&z).is_empty());
    r.reply(&x, &id(905), 30);
    assert!(r.listed(&x));
}

#[tokio::test]
async fn tombstones_are_bounded_and_the_oldest_is_evicted() {
    let mut r = Rig::new();
    r.connect();
    r.full_list();
    for n in 0..=TOMBSTONES as u32 {
        r.update(&id(10_000 + n), json!({"deleted":true}));
    }
    r.reply(&id(10_001), &id(906), 1);
    assert!(!r.listed(&id(10_001)));
    r.reply(&id(10_000), &id(907), 1);
    assert!(r.listed(&id(10_000)));
}

#[tokio::test]
async fn a_host_replay_with_the_opposite_unread_flag_does_not_retire_the_local_cursor() {
    let x = id(1);
    let mut r = Rig::new();
    r.connect();
    r.host.convs.insert(x.clone());
    r.full_list();
    r.open(&x);
    r.host.deaf = true;
    r.page(&x, &id(900), 10);
    r.drop_conn();
    r.host.reads.insert(
        x.clone(),
        ReadCursor {
            conv_id: x.clone(),
            message_id: id(900),
            ts: 10,
            unread: true,
        },
    );
    r.connect();
    assert_eq!(r.cursors(&x), 0);
    r.full_list();
    assert_eq!(r.cursors(&x), 1);
    assert!(!r.host.reads[&x].unread);
}

#[tokio::test]
async fn a_failed_retry_for_a_chat_deleted_offline_is_dropped_and_a_healthy_retry_goes_once() {
    let (x, h) = (id(1), id(5));
    let mut r = Rig::new();
    r.connect();
    r.host.convs.extend([x.clone(), h.clone()]);
    r.full_list();
    r.send(&x, "x");
    r.send(&h, "h");
    for m in r.host.messages.clone() {
        r.deliver(json!({"kind":"error","data":{"code":"bad_request","message":"no","convId":m.conv_id,"messageId":m.message_id}}));
    }
    let failed: Vec<_> = r.host.messages.clone();
    r.drop_conn();
    r.delete_elsewhere(&x);
    r.connect();
    for m in &failed {
        r.cmd(Command::RetryMessage {
            conv_id: m.conv_id.clone(),
            message_id: m.message_id.clone(),
        });
    }
    assert_eq!((r.messages(&x).len(), r.messages(&h).len()), (1, 1));
    r.full_list();
    r.tick(60_000);
    assert_eq!((r.messages(&x).len(), r.messages(&h).len()), (1, 2));
    assert!(!r.host.convs.contains(&x));
}

#[tokio::test]
async fn a_late_reply_for_a_never_listed_archived_chat_releases_nothing() {
    let x = id(6);
    let mut r = Rig::new();
    r.connect();
    r.full_list();
    r.update(&x, json!({}));
    r.host.convs.insert(x.clone());
    r.open(&x);
    r.host.deaf = true;
    r.page(&x, &id(900), 10);
    r.host.deaf = false;
    r.update(&x, json!({"archived":true}));
    assert_eq!(r.opened(), None);
    r.drop_conn();
    r.send(&x, "queued");
    r.delete_elsewhere(&x);
    r.connect();
    r.capped();
    r.reply(&x, &id(908), 20);
    assert_eq!((r.cursors(&x), r.messages(&x).len()), (0, 0));
    r.drop_conn();
    r.connect();
    r.full_list();
    r.reply(&x, &id(909), 30);
    assert_eq!((r.cursors(&x), r.messages(&x).len()), (0, 0));
    assert!(!r.host.reads.contains_key(&x));
    assert!(!r.listed(&x));
}

#[tokio::test]
async fn an_unscoped_error_after_a_list_timeout_keeps_the_unrelated_history_flight() {
    let b = id(2);
    let mut r = Rig::new();
    r.connect();
    r.open(&b);
    r.tick(30_000);
    assert_eq!(r.host.histories, vec![b.clone()]);
    r.deliver(json!({"kind":"error","data":{"code":"internal","message":"list"}}));
    r.page(&b, &id(912), 7);
    assert!(r
        .snapshot()
        .open
        .is_some_and(|o| o.items.iter().any(|i| i.id == id(912))));
}

#[tokio::test]
async fn opening_or_writing_to_a_deleted_chat_leaves_the_open_one_alone() {
    let (a, b) = (id(7), id(8));
    let mut r = Rig::new();
    r.connect();
    r.host.convs.extend([a.clone(), b.clone()]);
    r.full_list();
    r.open(&b);
    r.update(&a, json!({"deleted":true}));
    r.open(&a);
    r.cmd(Command::NewConversation(Some(a.clone())));
    r.send(&a, "nope");
    assert_eq!(r.opened(), Some(b));
    assert!(!r.listed(&a));
    assert!(r.messages(&a).is_empty());
}
