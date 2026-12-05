use super::*;
use crate::{
    events::{ConvList, History, Reply},
    link::Link,
    model::{Conversation, Item},
    platform::SystemPlatform,
    tombstone,
};

const GONE: &str = "00000000-0000-0000-0000-000000000001";
const KEPT: &str = "00000000-0000-0000-0000-000000000002";
const LIVE: &str = "00000000-0000-0000-0000-000000000003";
const CAPPED: &str = "00000000-0000-0000-0000-000000000004";

struct Clear;
impl Protector for Clear {
    fn protect(&self, b: &[u8]) -> std::io::Result<Vec<u8>> {
        Ok(b.to_vec())
    }
    fn unprotect(&self, b: &[u8]) -> std::io::Result<Vec<u8>> {
        Ok(b.to_vec())
    }
}
struct Host {
    driver: Driver,
    handle: Handle,
    session: Session,
    rx: mpsc::UnboundedReceiver<Value>,
}
fn conv(id: &str) -> Conversation {
    Conversation {
        conv_id: id.into(),
        updated_at: 1,
        title: None,
        archived: false,
        deleted: false,
    }
}
fn deleted(id: &str) -> Envelope {
    Envelope::ConvUpdate(Conversation {
        deleted: true,
        ..conv(id)
    })
}
fn list(ids: &[&str], filler: usize) -> Envelope {
    let mut rows: Vec<_> = ids.iter().map(|c| conv(c)).collect();
    rows.extend((0..filler).map(|n| conv(&format!("filler{n}"))));
    Envelope::ConvList(ConvList {
        raw: rows.len(),
        conversations: Some(rows),
    })
}
fn page(id: &str) -> Envelope {
    let mut item = Item::live("agent", "00000000-0000-0000-0000-0000000000aa", "hi", 1);
    item.seq = Some(1);
    Envelope::History(History {
        conv_id: id.into(),
        before: None,
        items: Some(vec![item]),
        more: false,
    })
}
fn reply(id: &str, ts: i64) -> Envelope {
    Envelope::Reply(Reply {
        conv_id: id.into(),
        message_id: "00000000-0000-0000-0000-0000000000bb".into(),
        text: "hi".into(),
        ts,
    })
}
fn message(id: &str) -> outbox::Event {
    outbox::Event::Send(ChatMessage {
        conv_id: id.into(),
        message_id: uuid::Uuid::new_v4().to_string(),
        text: "hello".into(),
    })
}
impl Host {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(format!("yorozu-tomb-{}", uuid::Uuid::new_v4()));
        let (handle, driver) = Driver::new(
            Arc::new(SystemPlatform { dir }),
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
    fn sent(&mut self) -> Vec<String> {
        let mut out = vec![];
        while let Ok(value) = self.rx.try_recv() {
            let frame = Frame::decode(value["payload"].as_str().unwrap()).unwrap();
            let bytes = self.session.open(&frame).unwrap();
            let e: Value = serde_json::from_slice(&bytes).unwrap();
            let mut line = e["kind"].as_str().unwrap().to_owned();
            if let Some(id) = e["data"]["convId"].as_str() {
                line = format!("{line} {id}");
            }
            if e["data"]["unread"] == json!(true) {
                line.push_str(" unread");
            }
            out.push(line);
        }
        out
    }
    fn hear(&mut self, envelope: Envelope) -> Vec<String> {
        self.driver.execute(Effect::Chat(envelope));
        self.sent()
    }
    fn open(&mut self, id: Option<&str>) -> Vec<String> {
        self.driver
            .sync_event(sync::Event::Open(id.map(str::to_owned)));
        self.sent()
    }
    fn read(&mut self, id: &str) {
        assert_eq!(self.open(Some(id)), [format!("history {id}")]);
        assert_eq!(self.hear(page(id)), [format!("read_cursor {id}")]);
        self.open(None);
    }
    fn snapshot(&self) -> Snapshot {
        self.driver.publish();
        self.handle.snapshot()
    }
    fn shows(&self, id: &str) -> bool {
        self.snapshot().list.iter().any(|c| c.conv_id == id)
    }
}
fn cursors(ids: &[&str]) -> Vec<String> {
    ids.iter().map(|id| format!("read_cursor {id}")).collect()
}

#[tokio::test]
async fn reconnects_wait_for_the_catalog_and_never_resend_an_offline_deleted_chat() {
    let mut h = Host::new();
    assert_eq!(h.connect(), ["conv_list", "cron_list"]);
    assert!(h.hear(list(&[GONE, KEPT, CAPPED], 0)).is_empty());
    h.hear(reply(LIVE, 2));
    for id in [GONE, KEPT, LIVE, CAPPED] {
        h.read(id);
    }
    h.lose();
    h.driver.read_event(reads::Event::Opened(ReadCursor {
        conv_id: GONE.into(),
        message_id: "00000000-0000-0000-0000-0000000000cc".into(),
        ts: 10,
        unread: true,
    }));
    assert_eq!(h.connect(), ["conv_list", "cron_list"]);
    assert_eq!(h.hear(list(&[KEPT, CAPPED], 0)), cursors(&[KEPT, CAPPED]));
    assert!(!h.shows(GONE));
    assert!(h.shows(LIVE));
    h.lose();
    assert_eq!(h.connect(), ["conv_list", "cron_list"]);
    assert_eq!(h.hear(list(&[KEPT], 1999)), cursors(&[KEPT]));
    assert!(h.shows(CAPPED) && h.shows(LIVE));
    h.lose();
    assert_eq!(h.connect(), ["conv_list", "cron_list"]);
    assert_eq!(
        h.hear(list(&[GONE, KEPT, CAPPED, LIVE], 0)),
        cursors(&[KEPT, LIVE, CAPPED])
    );
    assert!(!h.shows(GONE));
}

#[tokio::test]
async fn a_focused_reply_waits_for_the_catalog_before_its_cursor_goes_out() {
    let mut h = Host::new();
    h.connect();
    h.hear(list(&[GONE, KEPT], 0));
    h.read(GONE);
    h.lose();
    h.driver.read_event(reads::Event::Focus(true));
    assert_eq!(h.connect(), ["conv_list", "cron_list"]);
    h.open(Some(GONE));
    assert!(h.hear(reply(GONE, 9)).is_empty());
    assert!(h.hear(deleted(GONE)).is_empty());
    assert!(h.snapshot().open.is_none());
    assert!(h.hear(list(&[KEPT], 0)).is_empty());
    h.lose();
    assert_eq!(h.connect(), ["conv_list", "cron_list"]);
    assert!(h.hear(list(&[KEPT], 0)).is_empty());
}

#[tokio::test]
async fn deleted_open_chat_closes_with_notice_and_stays_gone_until_unpair() {
    let mut h = Host::new();
    h.connect();
    h.hear(list(&[GONE, KEPT], 0));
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
    assert!(h.hear(list(&[GONE, KEPT], 0)).is_empty());
    assert!(!h.shows(GONE));

    h.driver.pair_event(PairEvent::Forget);
    h.pair();
    h.connect();
    h.hear(list(&[GONE, KEPT], 0));
    assert!(h.shows(GONE));
    assert_eq!(h.open(Some(GONE)), [format!("history {GONE}")]);
}

#[tokio::test]
async fn a_pending_delete_purges_the_cursor_even_when_a_live_update_lifts_it() {
    let mut h = Host::new();
    h.connect();
    h.hear(list(&[GONE, KEPT], 0));
    h.read(GONE);
    h.read(KEPT);
    h.driver.sync_event(sync::Event::Delete(GONE.into()));
    assert!(!h.shows(GONE));
    assert!(h.hear(Envelope::ConvUpdate(conv(GONE))).is_empty());
    assert!(h.shows(GONE));
    h.lose();
    h.connect();
    assert_eq!(h.hear(list(&[GONE, KEPT], 0)), cursors(&[KEPT]));
}

#[tokio::test]
async fn queued_messages_for_a_deleted_chat_are_retired_and_never_sent() {
    let mut h = Host::new();
    h.connect();
    h.hear(list(&[GONE, KEPT], 0));
    h.driver.outbox_event(message(GONE));
    h.driver.outbox_event(message(KEPT));
    assert_eq!(
        h.sent(),
        [format!("message {GONE}"), format!("message {KEPT}")]
    );
    h.hear(deleted(GONE));
    h.lose();
    assert_eq!(
        h.connect(),
        [
            format!("message {KEPT}"),
            "conv_list".into(),
            "cron_list".into()
        ]
    );
    h.driver.outbox_event(message(GONE));
    assert!(h.sent().is_empty());
    assert!(h
        .driver
        .outbox
        .rows
        .iter()
        .all(|r| r.message.conv_id == KEPT));
    assert!(h.open(Some(GONE)).is_empty());
    assert!(h.snapshot().open.is_none());
}

#[tokio::test]
async fn the_oldest_tombstone_is_evicted_at_the_bound() {
    let mut h = Host::new();
    h.connect();
    h.hear(list(&[], 0));
    let id = |n: usize| format!("00000000-0000-0000-0001-{n:012}");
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
