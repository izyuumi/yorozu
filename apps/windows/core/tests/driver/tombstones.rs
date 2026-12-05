use super::*;
use crate::{link::Link, platform::SystemPlatform, tombstone};
use std::{
    collections::BTreeMap,
    future::Future,
    path::PathBuf,
    pin::Pin,
    sync::atomic::{AtomicU64, Ordering},
};

const GONE: &str = "00000000-0000-0000-0000-000000000001";
const KEPT: &str = "00000000-0000-0000-0000-000000000002";
const LIVE: &str = "00000000-0000-0000-0000-000000000003";
const CAPPED: &str = "00000000-0000-0000-0000-000000000004";
const FRESH: &str = "00000000-0000-0000-0000-000000000005";
const AGENT: &str = "00000000-0000-0000-0000-0000000000aa";

fn id(n: usize) -> String {
    format!("00000000-0000-0000-0001-{n:012x}")
}

struct Clear;
impl Protector for Clear {
    fn protect(&self, b: &[u8]) -> std::io::Result<Vec<u8>> {
        Ok(b.to_vec())
    }
    fn unprotect(&self, b: &[u8]) -> std::io::Result<Vec<u8>> {
        Ok(b.to_vec())
    }
}
struct Clock {
    now: Arc<AtomicU64>,
    inner: SystemPlatform,
}
impl Platform for Clock {
    fn now_ms(&self) -> u64 {
        self.now.load(Ordering::SeqCst)
    }
    fn random_bytes(&self, bytes: &mut [u8]) {
        self.inner.random_bytes(bytes)
    }
    fn computer_name(&self) -> String {
        self.inner.computer_name()
    }
    fn data_dir(&self) -> PathBuf {
        self.inner.data_dir()
    }
    fn sleep(&self, duration: Duration) -> Pin<Box<dyn Future<Output = ()> + Send>> {
        self.inner.sleep(duration)
    }
}
struct Host {
    driver: Driver,
    handle: Handle,
    session: Session,
    rx: mpsc::UnboundedReceiver<Value>,
    now: Arc<AtomicU64>,
    chats: Vec<String>,
    reads: BTreeMap<String, bool>,
    messages: Vec<(String, String)>,
}
fn conv(id: &str) -> Value {
    json!({"convId":id,"updatedAt":1})
}
fn list(ids: &[&str], filler: usize) -> Value {
    let mut rows: Vec<Value> = ids.iter().map(|c| conv(c)).collect();
    rows.extend((0..filler).map(|n| conv(&id(n))));
    json!({"kind":"conv_list","data":{"conversations":rows}})
}
fn update(id: &str) -> Value {
    json!({"kind":"conv_update","data":conv(id)})
}
fn deleted(id: &str) -> Value {
    json!({"kind":"conv_update","data":{"convId":id,"updatedAt":1,"deleted":true}})
}
fn page(id: &str) -> Value {
    json!({"kind":"history","data":{"convId":id,"items":[{"kind":"agent","id":AGENT,"seq":1,"ts":1,"text":"hi"}]}})
}
fn reply(id: &str, ts: i64) -> Value {
    json!({"kind":"reply","data":{"convId":id,"messageId":"00000000-0000-0000-0000-0000000000bb","text":"hi","ts":ts}})
}
fn scoped_error(id: &str) -> Value {
    json!({"kind":"error","data":{"code":"internal","message":"failed","convId":id}})
}
fn unscoped_error() -> Value {
    json!({"kind":"error","data":{"code":"internal","message":"failed"}})
}
fn empty(id: &str) -> Value {
    json!({"kind":"history","data":{"convId":id,"items":[],"more":false}})
}
fn delivered(id: &str, message_id: &str) -> Value {
    json!({"kind":"delivered","data":{"convId":id,"messageId":message_id}})
}
fn refused(id: &str, message_id: &str) -> Value {
    json!({"kind":"error","data":{"code":"bad_request","message":"refused","convId":id,"messageId":message_id}})
}
fn message(id: &str) -> outbox::Event {
    outbox::Event::Send(ChatMessage {
        conv_id: id.into(),
        message_id: uuid::Uuid::new_v4().to_string(),
        text: "hello".into(),
    })
}
fn cursors(ids: &[&str]) -> Vec<String> {
    ids.iter().map(|id| format!("read_cursor {id}")).collect()
}
impl Host {
    fn new(chats: &[&str]) -> Self {
        let dir = std::env::temp_dir().join(format!("yorozu-tomb-{}", uuid::Uuid::new_v4()));
        let now = Arc::new(AtomicU64::new(1_000_000));
        let (handle, driver) = Driver::new(
            Arc::new(Clock {
                now: now.clone(),
                inner: SystemPlatform { dir },
            }),
            Box::new(Clear),
            Options::default(),
            "test",
            |_| {},
        );
        let mut host = Self {
            driver,
            handle,
            session: Session::new([7; 8], [2; 32], [1; 32]),
            rx: mpsc::unbounded_channel().1,
            now,
            chats: chats.iter().map(|c| c.to_string()).collect(),
            reads: BTreeMap::new(),
            messages: vec![],
        };
        host.pair();
        host
    }
    fn pair(&mut self) {
        let link = Link::parse(&format!(
            "yorozu://pair?v=3&relay=wss%3A%2F%2Frelay.example.invalid&key={}&token=AAAA&room={}&secret=AAAA",
            b64([0x44; 32]),
            b64([0x55; 32]),
        ))
        .unwrap();
        self.driver.record = Some(Pairing::new(&link, [1; 32], [2; 32]));
        self.driver.pairing = pairing::State::Paired;
    }
    fn connect(&mut self) -> Vec<String> {
        let (tx, rx) = mpsc::unbounded_channel();
        self.driver.outgoing = Some(tx);
        self.rx = rx;
        self.driver.session = Some(Session::new([7; 8], [1; 32], [2; 32]));
        self.session = Session::new([7; 8], [2; 32], [1; 32]);
        self.driver.conn.state = State::Open;
        self.driver.execute(Effect::SessionOpened);
        self.sent()
    }
    fn lose(&mut self) {
        self.driver.conn_event(EventKind::Error, None);
        assert!(self.sent().is_empty());
    }
    fn delete_elsewhere(&mut self, id: &str) {
        self.chats.retain(|c| c != id);
        self.reads.remove(id);
    }
    fn unread(&self) -> usize {
        self.reads.values().filter(|u| **u).count()
    }
    fn sent(&mut self) -> Vec<String> {
        let mut out = vec![];
        while let Ok(value) = self.rx.try_recv() {
            let frame = Frame::decode(value["payload"].as_str().unwrap()).unwrap();
            let bytes = self.session.open(&frame).unwrap();
            let e: Value = serde_json::from_slice(&bytes).unwrap();
            let kind = e["kind"].as_str().unwrap().to_owned();
            let conv = e["data"]["convId"].as_str().map(str::to_owned);
            let unread = e["data"]["unread"] == json!(true);
            match (kind.as_str(), &conv) {
                ("read_cursor", Some(c)) => {
                    self.reads.insert(c.clone(), unread);
                }
                ("message", Some(c)) => {
                    if !self.chats.contains(c) {
                        self.chats.push(c.clone());
                    }
                    let id = e["data"]["messageId"].as_str().unwrap().to_owned();
                    self.messages.push((c.clone(), id));
                }
                _ => {}
            }
            let mut line = kind;
            if let Some(c) = conv {
                line = format!("{line} {c}");
            }
            if unread {
                line.push_str(" unread");
            }
            out.push(line);
        }
        out
    }
    fn hear(&mut self, envelope: Value) -> Vec<String> {
        let frame = self
            .session
            .seal(&serde_json::to_vec(&envelope).unwrap())
            .unwrap();
        let generation = self.driver.conn.socket_generation;
        self.driver
            .relay(json!({"type":"frame","payload":frame.encode()}), generation);
        self.sent()
    }
    fn catalog(&mut self) -> Vec<String> {
        let chats = self.chats.clone();
        let ids: Vec<&str> = chats.iter().map(String::as_str).collect();
        self.hear(list(&ids, 0))
    }
    fn tick(&mut self, ms: u64) -> Vec<String> {
        let now = self.now.fetch_add(ms, Ordering::SeqCst) + ms;
        if self.driver.chat.due(now) {
            self.driver.sync_event(sync::Event::Tick);
        }
        self.sent()
    }
    fn open(&mut self, id: Option<&str>) -> Vec<String> {
        self.driver
            .sync_event(sync::Event::Open(id.map(str::to_owned)));
        self.sent()
    }
    fn read(&mut self, id: &str) {
        assert_eq!(self.open(Some(id)), [format!("history {id}")]);
        assert_eq!(self.hear(page(id)), cursors(&[id]));
        self.open(None);
    }
    fn unread_cursor(&mut self, id: &str) -> Vec<String> {
        self.driver.read_event(reads::Event::Opened(ReadCursor {
            conv_id: id.into(),
            message_id: "00000000-0000-0000-0000-0000000000cc".into(),
            ts: 10,
            unread: true,
        }));
        self.sent()
    }
    fn snapshot(&self) -> Snapshot {
        self.driver.publish();
        self.handle.snapshot()
    }
    fn shows(&self, id: &str) -> bool {
        self.snapshot().list.iter().any(|c| c.conv_id == id)
    }
    fn notice(&self) -> Option<String> {
        self.snapshot().notice.map(|n| n.text)
    }
    fn last(&self, conv: &str) -> String {
        self.messages
            .iter()
            .rev()
            .find(|(c, _)| c == conv)
            .map(|(_, id)| id.clone())
            .unwrap()
    }
    fn received(&self, conv: &str) -> Vec<String> {
        self.messages
            .iter()
            .filter(|(c, _)| c == conv)
            .map(|(_, id)| id.clone())
            .collect()
    }
    fn retry(&mut self, conv: &str, message_id: &str) -> Vec<String> {
        self.driver.outbox_event(outbox::Event::Retry {
            conv_id: conv.into(),
            message_id: message_id.into(),
            new_id: uuid::Uuid::new_v4().to_string(),
        });
        self.sent()
    }
    fn delete(&mut self, id: &str) -> Vec<String> {
        self.driver.sync_event(sync::Event::Delete(id.into()));
        self.sent()
    }
}

#[tokio::test]
async fn reconnects_wait_for_the_catalog_and_never_resend_an_offline_deleted_chat() {
    let mut h = Host::new(&[GONE, KEPT, CAPPED]);
    assert_eq!(h.connect(), ["conv_list", "cron_list"]);
    assert!(h.catalog().is_empty());
    h.hear(reply(LIVE, 2));
    for id in [GONE, KEPT, LIVE, CAPPED] {
        h.read(id);
    }
    h.lose();
    assert!(h.unread_cursor(GONE).is_empty());
    h.delete_elsewhere(GONE);
    assert_eq!(h.connect(), ["conv_list", "cron_list"]);
    assert_eq!(h.catalog(), cursors(&[KEPT, CAPPED]));
    assert!(!h.shows(GONE));
    assert!(h.shows(LIVE));
    h.lose();
    assert_eq!(h.connect(), ["conv_list", "cron_list"]);
    assert_eq!(h.hear(list(&[KEPT], 1999)), cursors(&[KEPT]));
    assert!(h.shows(CAPPED) && h.shows(LIVE));
    h.lose();
    h.chats.extend([GONE.into(), LIVE.into()]);
    assert_eq!(h.connect(), ["conv_list", "cron_list"]);
    assert_eq!(h.catalog(), cursors(&[KEPT, LIVE, CAPPED]));
    assert!(!h.shows(GONE));
    assert!(!h.reads.contains_key(GONE));
    assert_eq!(h.unread(), 0);
}

#[tokio::test]
async fn a_late_reply_after_a_capped_catalog_never_releases_a_held_cursor() {
    let mut h = Host::new(&[GONE, KEPT]);
    h.connect();
    h.catalog();
    h.read(KEPT);
    assert_eq!(
        h.unread_cursor(GONE),
        ["read_cursor ".to_owned() + GONE + " unread"]
    );
    assert_eq!(h.unread(), 1);
    h.lose();
    h.delete_elsewhere(GONE);
    assert_eq!(h.connect(), ["conv_list", "cron_list"]);
    assert!(h.hear(list(&[], 2000)).is_empty());
    h.driver.read_event(reads::Event::Focus(true));
    assert!(h.hear(reply(GONE, 20)).is_empty());
    assert!(h.tick(1_000).is_empty());
    assert!(!h.reads.contains_key(GONE));
    assert_eq!(h.unread(), 0);
    assert_eq!(h.hear(update(KEPT)), cursors(&[KEPT]));
}

#[tokio::test]
async fn expired_history_errors_never_settle_a_delete_as_failed() {
    let mut h = Host::new(&[GONE, KEPT]);
    h.connect();
    h.catalog();
    assert_eq!(h.open(Some(GONE)), [format!("history {GONE}")]);
    assert!(h.tick(30_000).is_empty());
    h.open(None);
    assert_eq!(h.open(Some(GONE)), [format!("history {GONE}")]);
    assert!(h.tick(30_000).is_empty());
    h.driver.sync_event(sync::Event::Delete(GONE.into()));
    assert_eq!(h.notice().as_deref(), Some(sync::REMOVED));
    assert!(h.hear(scoped_error(GONE)).is_empty());
    assert!(h.hear(scoped_error(GONE)).is_empty());
    assert_eq!(h.tick(30_000), ["conv_list"]);
    assert_eq!(h.notice().as_deref(), Some(sync::UNCONFIRMED));
    assert!(h.catalog().is_empty());
    assert!(!h.shows(GONE));
    assert!(h.open(Some(GONE)).is_empty());
    assert!(h.snapshot().open.is_none());
    assert_eq!(h.open(Some(KEPT)), [format!("history {KEPT}")]);
}

#[tokio::test]
async fn offline_sends_to_known_chats_wait_for_the_catalog_and_new_chats_go_first() {
    let mut h = Host::new(&[GONE, KEPT]);
    h.connect();
    h.catalog();
    h.lose();
    h.driver.outbox_event(message(GONE));
    h.driver.outbox_event(message(KEPT));
    h.driver.sync_event(sync::Event::New(FRESH.into()));
    h.driver.outbox_event(message(FRESH));
    h.delete_elsewhere(GONE);
    assert_eq!(
        h.connect(),
        [
            format!("message {FRESH}"),
            "conv_list".into(),
            "cron_list".into()
        ]
    );
    assert_eq!(
        h.catalog(),
        [format!("message {KEPT}"), format!("history {FRESH}")]
    );
    assert!(!h.chats.iter().any(|c| c == GONE));
    assert!(!h.shows(GONE));
    assert!(h.shows(FRESH));
    h.driver.outbox_event(message(GONE));
    assert!(h.sent().is_empty());
    h.lose();
    assert_eq!(h.connect(), ["conv_list", "cron_list"]);
    assert_eq!(
        h.catalog(),
        [
            format!("message {KEPT}"),
            format!("message {FRESH}"),
            format!("history {FRESH}")
        ]
    );
    assert!(!h.chats.iter().any(|c| c == GONE));
}

#[tokio::test]
async fn a_send_to_a_chat_first_heard_from_a_live_reply_goes_out() {
    let mut h = Host::new(&[KEPT]);
    h.connect();
    h.catalog();
    h.chats.push(LIVE.into());
    assert!(h.hear(reply(LIVE, 2)).is_empty());
    h.driver.outbox_event(message(LIVE));
    assert_eq!(h.sent(), [format!("message {LIVE}")]);
}

#[tokio::test]
async fn a_chat_known_from_a_live_update_survives_a_short_catalog_with_its_cursor_held() {
    let mut h = Host::new(&[KEPT]);
    h.connect();
    h.catalog();
    h.chats.push(LIVE.into());
    assert!(h.hear(update(LIVE)).is_empty());
    h.read(LIVE);
    h.lose();
    h.chats.retain(|c| c != LIVE);
    assert_eq!(h.connect(), ["conv_list", "cron_list"]);
    assert!(h.catalog().is_empty());
    assert!(h.shows(LIVE));
    h.lose();
    assert_eq!(h.connect(), ["conv_list", "cron_list"]);
    assert!(h.catalog().is_empty());
    assert!(h.shows(LIVE));
    assert_eq!(h.hear(update(LIVE)), cursors(&[LIVE]));
}

#[tokio::test]
async fn a_focused_reply_waits_for_the_catalog_before_its_cursor_goes_out() {
    let mut h = Host::new(&[GONE, KEPT]);
    h.connect();
    h.catalog();
    h.read(GONE);
    h.lose();
    h.delete_elsewhere(GONE);
    h.driver.read_event(reads::Event::Focus(true));
    assert_eq!(h.connect(), ["conv_list", "cron_list"]);
    h.open(Some(GONE));
    assert!(h.hear(reply(GONE, 9)).is_empty());
    assert!(h.hear(deleted(GONE)).is_empty());
    assert!(h.snapshot().open.is_none());
    assert!(h.catalog().is_empty());
    h.lose();
    assert_eq!(h.connect(), ["conv_list", "cron_list"]);
    assert!(h.catalog().is_empty());
    assert!(!h.reads.contains_key(GONE));
}

#[tokio::test]
async fn deleted_open_chat_closes_with_notice_and_stays_gone_until_unpair() {
    let mut h = Host::new(&[GONE, KEPT]);
    h.connect();
    h.catalog();
    assert_eq!(h.open(Some(GONE)), [format!("history {GONE}")]);
    assert_eq!(h.hear(page(GONE)), cursors(&[GONE]));
    h.hear(deleted(GONE));
    let snapshot = h.snapshot();
    assert!(snapshot.open.is_none());
    assert_eq!(snapshot.notice.unwrap().text, sync::REMOVED);
    assert!(!h.shows(GONE));
    h.driver.read_event(reads::Event::Focus(true));
    assert!(h.hear(reply(GONE, 9)).is_empty());
    assert!(h.open(Some(GONE)).is_empty());
    assert!(h.hear(page(GONE)).is_empty());
    assert!(h.snapshot().open.is_none());
    assert!(!h.shows(GONE));
    h.lose();
    h.connect();
    assert!(h.catalog().is_empty());
    assert!(!h.shows(GONE));

    h.driver.pair_event(PairEvent::Forget);
    h.pair();
    h.connect();
    h.catalog();
    assert!(h.shows(GONE));
    assert_eq!(h.open(Some(GONE)), [format!("history {GONE}")]);
}

#[tokio::test]
async fn a_pending_delete_purges_the_cursor_even_when_a_live_update_lifts_it() {
    let mut h = Host::new(&[GONE, KEPT]);
    h.connect();
    h.catalog();
    h.read(GONE);
    h.read(KEPT);
    h.driver.sync_event(sync::Event::Delete(GONE.into()));
    assert!(!h.shows(GONE));
    assert!(h.hear(update(GONE)).is_empty());
    assert!(h.shows(GONE));
    h.lose();
    h.connect();
    assert_eq!(h.catalog(), cursors(&[KEPT]));
}

#[tokio::test]
async fn queued_messages_for_a_deleted_chat_are_retired_and_never_sent() {
    let mut h = Host::new(&[GONE, KEPT]);
    h.connect();
    h.catalog();
    h.driver.outbox_event(message(GONE));
    h.driver.outbox_event(message(KEPT));
    assert_eq!(
        h.sent(),
        [format!("message {GONE}"), format!("message {KEPT}")]
    );
    h.delete_elsewhere(GONE);
    h.hear(deleted(GONE));
    h.lose();
    assert_eq!(h.connect(), ["conv_list", "cron_list"]);
    assert_eq!(h.catalog(), [format!("message {KEPT}")]);
    h.driver.outbox_event(message(GONE));
    assert!(h.sent().is_empty());
    h.lose();
    assert_eq!(h.connect(), ["conv_list", "cron_list"]);
    assert_eq!(h.catalog(), [format!("message {KEPT}")]);
    assert!(!h.chats.iter().any(|c| c == GONE));
    assert!(h.open(Some(GONE)).is_empty());
    assert!(h.snapshot().open.is_none());
}

#[tokio::test]
async fn the_oldest_tombstone_is_evicted_at_the_bound() {
    let mut h = Host::new(&[]);
    h.connect();
    h.catalog();
    for n in 0..=tombstone::LIMIT {
        h.hear(deleted(&id(n)));
    }
    h.hear(reply(&id(1), 5));
    h.hear(reply(&id(tombstone::LIMIT), 5));
    assert!(!h.shows(&id(1)));
    assert!(!h.shows(&id(tombstone::LIMIT)));
    h.hear(reply(&id(0), 5));
    assert_eq!(
        h.snapshot()
            .list
            .iter()
            .map(|c| c.conv_id.clone())
            .collect::<Vec<_>>(),
        [id(0)]
    );
}

#[tokio::test]
async fn only_a_retry_of_a_failed_message_in_a_live_chat_reaches_the_host() {
    let mut h = Host::new(&[GONE, KEPT]);
    h.connect();
    h.catalog();
    h.driver.outbox_event(message(GONE));
    h.driver.outbox_event(message(KEPT));
    assert_eq!(
        h.sent(),
        [format!("message {GONE}"), format!("message {KEPT}")]
    );
    let gone = h.last(GONE);
    let kept = h.last(KEPT);
    assert!(h.hear(refused(GONE, &gone)).is_empty());
    assert!(h.hear(refused(KEPT, &kept)).is_empty());
    assert!(h.delete(GONE).is_empty());
    assert!(h.retry(GONE, &gone).is_empty());
    assert_eq!(h.retry(KEPT, &kept), [format!("message {KEPT}")]);
    assert_ne!(h.last(KEPT), kept);
    assert_eq!(h.hear(scoped_error(GONE)), ["conv_list"]);
    assert!(h.catalog().is_empty());
    assert!(h.shows(GONE));
    assert_eq!(h.received(GONE), std::slice::from_ref(&gone));
    assert_eq!(h.retry(GONE, &gone), [format!("message {GONE}")]);
    assert_eq!(h.received(GONE).len(), 2);
}

#[tokio::test]
async fn a_held_message_survives_a_failed_delete_and_goes_out_once() {
    let mut h = Host::new(&[GONE, KEPT]);
    h.connect();
    h.catalog();
    h.lose();
    h.driver.outbox_event(message(GONE));
    assert_eq!(h.connect(), ["conv_list", "cron_list"]);
    assert_eq!(h.hear(list(&[KEPT], 1999)), [format!("history {GONE}")]);
    assert!(h.delete(GONE).is_empty());
    assert!(!h.shows(GONE));
    assert!(h.hear(page(GONE)).is_empty());
    assert_eq!(h.hear(scoped_error(GONE)), ["conv_list"]);
    assert!(!h.shows(GONE));
    assert_eq!(h.catalog(), [format!("message {GONE}")]);
    assert!(h.shows(GONE));
    let id = h.last(GONE);
    assert!(h.hear(delivered(GONE, &id)).is_empty());
    h.lose();
    assert_eq!(h.connect(), ["conv_list", "cron_list"]);
    assert!(h.catalog().is_empty());
    assert_eq!(h.received(GONE), [id]);
}

#[tokio::test]
async fn a_capped_recovery_list_and_an_unscoped_error_keep_a_pending_delete_hidden() {
    let mut h = Host::new(&[GONE, KEPT]);
    h.connect();
    h.catalog();
    h.read(GONE);
    h.reads.clear();
    assert!(h.delete(GONE).is_empty());
    assert_eq!(h.tick(30_000), ["conv_list"]);
    assert_eq!(h.notice().as_deref(), Some(sync::UNCONFIRMED));
    assert!(h.hear(unscoped_error()).is_empty());
    assert!(!h.shows(GONE));
    assert_eq!(h.tick(30_000), ["conv_list"]);
    assert!(h.hear(list(&[KEPT], 1999)).is_empty());
    assert!(!h.shows(GONE));
    h.lose();
    assert_eq!(h.connect(), ["conv_list", "cron_list"]);
    assert!(h.catalog().is_empty());
    assert!(!h.shows(GONE));
    assert_eq!(h.tick(30_000), ["conv_list"]);
    h.delete_elsewhere(GONE);
    assert!(h.hear(deleted(GONE)).is_empty());
    assert!(h.tick(30_000).is_empty());
    h.chats.push(GONE.into());
    assert!(h.hear(update(GONE)).is_empty());
    assert!(h.hear(reply(GONE, 30)).is_empty());
    h.lose();
    assert_eq!(h.connect(), ["conv_list", "cron_list"]);
    assert!(h.catalog().is_empty());
    assert!(!h.shows(GONE));
    assert!(h.reads.is_empty());
}

#[tokio::test]
async fn timeouts_and_a_disconnect_leave_a_pending_delete_unconfirmed_until_the_host_answers() {
    let mut h = Host::new(&[GONE, KEPT]);
    h.connect();
    h.catalog();
    assert!(h.delete(GONE).is_empty());
    assert_eq!(h.tick(30_000), ["conv_list"]);
    assert_eq!(h.notice().as_deref(), Some(sync::UNCONFIRMED));
    assert_eq!(h.tick(30_000), ["conv_list"]);
    assert!(!h.shows(GONE));
    h.lose();
    assert!(!h.shows(GONE));
    assert_eq!(h.connect(), ["conv_list", "cron_list"]);
    assert!(h.catalog().is_empty());
    assert!(!h.shows(GONE));
    assert_eq!(h.tick(30_000), ["conv_list"]);
    assert!(h.catalog().is_empty());
    assert!(!h.shows(GONE));
    assert!(h.hear(update(GONE)).is_empty());
    assert!(h.shows(GONE));
    assert!(h.tick(30_000).is_empty());
}

#[tokio::test]
async fn a_late_list_error_between_a_history_request_and_its_page_keeps_the_page() {
    let mut h = Host::new(&[GONE, KEPT]);
    h.connect();
    h.catalog();
    assert!(h.delete(GONE).is_empty());
    assert_eq!(h.tick(30_000), ["conv_list"]);
    assert!(h.open(Some(KEPT)).is_empty());
    assert_eq!(h.tick(30_000), [format!("history {KEPT}")]);
    assert!(h.hear(unscoped_error()).is_empty());
    assert_eq!(
        h.hear(page(KEPT)),
        [format!("read_cursor {KEPT}"), "conv_list".into()]
    );
    let open = h.snapshot().open.unwrap();
    assert_eq!(open.conv_id, KEPT);
    assert_eq!(
        open.items.iter().map(|i| i.id.as_str()).collect::<Vec<_>>(),
        [AGENT]
    );
    assert!(!h.shows(GONE));
}

#[tokio::test]
async fn a_late_reply_never_releases_held_work_for_a_chat_seen_in_an_earlier_session() {
    let mut h = Host::new(&[KEPT]);
    h.connect();
    h.catalog();
    h.chats.push(LIVE.into());
    assert!(h.hear(update(LIVE)).is_empty());
    assert_eq!(
        h.unread_cursor(LIVE),
        ["read_cursor ".to_owned() + LIVE + " unread"]
    );
    h.lose();
    h.driver.outbox_event(message(LIVE));
    h.delete_elsewhere(LIVE);
    assert_eq!(h.connect(), ["conv_list", "cron_list"]);
    assert_eq!(h.catalog(), [format!("history {LIVE}")]);
    assert!(h.hear(empty(LIVE)).is_empty());
    h.driver.read_event(reads::Event::Focus(true));
    assert!(h.hear(reply(LIVE, 20)).is_empty());
    assert!(h.tick(1_000).is_empty());
    assert!(h.shows(LIVE));
    assert!(!h.reads.contains_key(LIVE));
    assert_eq!(h.unread(), 0);
    assert!(h.received(LIVE).is_empty());
    assert!(!h.chats.iter().any(|c| c == LIVE));
}

#[tokio::test]
async fn a_send_to_a_chat_first_heard_before_the_catalog_goes_out_after_the_host_shows_it() {
    let mut h = Host::new(&[KEPT]);
    assert_eq!(h.connect(), ["conv_list", "cron_list"]);
    h.chats.push(LIVE.into());
    assert!(h.hear(reply(LIVE, 2)).is_empty());
    h.driver.outbox_event(message(LIVE));
    assert!(h.sent().is_empty());
    assert!(h.shows(LIVE));
    assert_eq!(h.hear(list(&[KEPT], 1999)), [format!("history {LIVE}")]);
    assert!(h.shows(LIVE));
    assert_eq!(h.hear(page(LIVE)), [format!("message {LIVE}")]);
    assert_eq!(h.received(LIVE).len(), 1);
    assert!(h.shows(LIVE));
}

#[tokio::test]
async fn a_chat_the_host_acknowledged_waits_for_the_catalog_after_a_reconnect() {
    for page_first in [false, true] {
        let mut h = Host::new(&[KEPT]);
        h.connect();
        h.catalog();
        h.driver.sync_event(sync::Event::New(FRESH.into()));
        assert_eq!(h.sent(), [format!("history {FRESH}")]);
        if page_first {
            assert_eq!(h.hear(page(FRESH)), cursors(&[FRESH]));
        } else {
            assert!(h.hear(empty(FRESH)).is_empty());
            h.driver.outbox_event(message(FRESH));
            assert_eq!(h.sent(), [format!("message {FRESH}")]);
            let id = h.last(FRESH);
            assert!(h.hear(delivered(FRESH, &id)).is_empty());
        }
        h.open(None);
        h.lose();
        h.delete_elsewhere(FRESH);
        let before = h.received(FRESH).len();
        h.driver.outbox_event(message(FRESH));
        assert_eq!(h.connect(), ["conv_list", "cron_list"]);
        assert_eq!(h.catalog(), [format!("history {FRESH}")]);
        assert!(h.hear(empty(FRESH)).is_empty());
        assert_eq!(h.received(FRESH).len(), before);
        assert!(!h.chats.iter().any(|c| c == FRESH));
        assert!(!h.reads.contains_key(FRESH));
    }
}
