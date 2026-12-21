use serde_json::json;
use yorozu_core::{
    events::{ConvList, Envelope, History, Message, ReadCursor, Reply},
    model::{Conversation, Item},
    outbox, outgoing,
    presentation::Presentation,
    reads,
    sync::{Effect, Event, Machine, REMOVED},
};
fn conv(id: &str) -> Conversation {
    Conversation {
        conv_id: id.into(),
        rev: None,
        updated_at: 1,
        title: Some(id.into()),
        archived: false,
        deleted: false,
        ..Default::default()
    }
}
fn cursor(c: &str) -> ReadCursor {
    ReadCursor {
        conv_id: c.into(),
        message_id: "a".into(),
        ts: 1,
        unread: false,
    }
}
fn message(c: &str, id: &str) -> Message {
    Message {
        conv_id: c.into(),
        message_id: id.into(),
        text: "hi".into(),
        attachments: None,
        reply_to: None,
    }
}
struct Client {
    chat: Machine,
    outbox: outbox::Machine,
    reads: reads::Machine,
}
impl Client {
    fn new() -> Self {
        let mut c = Self {
            chat: Machine::default(),
            outbox: outbox::Machine::default(),
            reads: reads::Machine::default(),
        };
        for id in ["c", "other"] {
            c.live(Envelope::ConvUpdate(conv(id)));
            c.outbox
                .step(outbox::Event::Send(message(id, &format!("{id}-m"))));
            c.reads.step(reads::Event::Opened(cursor(id)));
        }
        c.chat.step(Event::Open(Some("c".into())), &c.outbox, 0);
        c
    }
    fn live(&mut self, e: Envelope) -> Vec<Effect> {
        let effects = self.chat.step(Event::Live(e), &self.outbox, 5);
        for effect in &effects {
            if let Effect::Erased(id) = effect {
                self.outbox.forget(id);
                self.reads.forget(id);
            }
        }
        effects
    }
    fn update(&mut self, archived: bool, deleted: bool) -> Vec<Effect> {
        let mut c = conv("c");
        c.archived = archived;
        c.deleted = deleted;
        self.live(Envelope::ConvUpdate(c))
    }
    fn ids(&self) -> Vec<&str> {
        self.chat.list.iter().map(|c| c.conv_id.as_str()).collect()
    }
    fn cursors(&mut self) -> Vec<String> {
        self.reads
            .step(reads::Event::SessionOpened)
            .into_iter()
            .map(|c| c.conv_id)
            .collect()
    }
    fn queued(&self) -> Vec<&str> {
        self.outbox
            .rows
            .iter()
            .map(|r| r.message.conv_id.as_str())
            .collect()
    }
}
#[test]
fn deleted_update_erases_row_history_outbox_cursor_and_draft_and_closes_view() {
    let mut c = Client::new();
    assert_eq!(c.chat.open.as_ref().unwrap().items.len(), 1);
    let effects = c.update(false, true);
    assert!(effects
        .iter()
        .any(|e| matches!(e, Effect::Notice(n) if *n == REMOVED)));
    assert!(effects
        .iter()
        .any(|e| matches!(e, Effect::Erased(id) if id == "c")));
    assert!(c.chat.open.is_none());
    assert_eq!(c.ids(), vec!["other"]);
    assert_eq!(c.queued(), vec!["other"]);
    assert_eq!(c.cursors(), vec!["other"]);
    assert_eq!(c.chat.erased, vec![(1, "c".to_string())]);
    assert_eq!(c.outbox.step(outbox::Event::SessionOpened).len(), 1);
}
#[test]
fn deleting_a_closed_conversation_erases_without_notice() {
    let mut c = Client::new();
    c.chat.step(Event::Open(None), &c.outbox, 1);
    let effects = c.update(false, true);
    assert!(!effects.iter().any(|e| matches!(e, Effect::Notice(_))));
    assert_eq!(c.queued(), vec!["other"]);
    assert_eq!(c.cursors(), vec!["other"]);
}
#[test]
fn late_history_page_is_dropped_and_late_reply_recreates_with_only_itself() {
    let mut c = Client::new();
    c.chat.step(Event::SessionOpened(false), &c.outbox, 1);
    c.update(false, true);
    let page = Envelope::History(History {
        request_id: None,
        conv_id: "c".into(),
        before: None,
        items: Some(vec![Item::live("agent", "old", "old", 1)]),
        more: false,
    });
    assert!(!c
        .live(page)
        .iter()
        .any(|e| matches!(e, Effect::Page { .. })));
    assert_eq!(c.ids(), vec!["other"]);
    c.live(Envelope::Reply(Reply {
        conv_id: "c".into(),
        message_id: "late".into(),
        text: "late".into(),
        ts: 9,
        presentation: None,
        attachments: None,
    }));
    assert_eq!(c.ids(), vec!["c", "other"]);
    assert!(c.chat.list[0].title.is_none());
    c.chat.step(Event::SessionLost, &c.outbox, 10);
    c.chat.step(Event::Open(Some("c".into())), &c.outbox, 10);
    let items = &c.chat.open.as_ref().unwrap().items;
    assert_eq!(items.len(), 1);
    assert_eq!(items[0].id, "late");
    assert_eq!(items[0].text, "late");
    assert_eq!(c.queued(), vec!["other"]);
}
fn card_reply(conv_id: &str, text: &str) -> Envelope {
    Envelope::Reply(Reply {
        conv_id: conv_id.into(),
        message_id: format!("{conv_id}-card"),
        text: text.into(),
        ts: 2,
        presentation: Presentation::from_value(&json!({"blocks":[{"type":"text","text":text}]})),
        attachments: None,
    })
}
#[test]
fn erase_purges_live_cards_so_a_late_reply_does_not_restore_them() {
    let mut c = Client::new();
    c.chat.step(Event::SessionOpened(false), &c.outbox, 1);
    let erased =
        Presentation::from_value(&json!({"blocks":[{"type":"text","text":"secret-card"}]}));
    c.live(card_reply("c", "secret-card"));
    c.live(card_reply("other", "kept-card"));
    c.update(false, true);
    c.live(history("c", "old"));
    c.live(Envelope::Reply(Reply {
        conv_id: "c".into(),
        message_id: "late".into(),
        text: "late".into(),
        ts: 9,
        presentation: None,
        attachments: None,
    }));
    c.chat.step(Event::SessionLost, &c.outbox, 10);
    c.chat.step(Event::Open(Some("c".into())), &c.outbox, 10);
    let items = &c.chat.open.as_ref().unwrap().items;
    assert!(!items.iter().any(|i| i.text.contains("secret-card")));
    assert!(!items.iter().any(|i| i.presentation == erased));
    assert!(!items.iter().any(|i| i.presentation.is_some()));
    assert!(!items.iter().any(|i| i.id == "old"));
    assert_eq!(items.len(), 1);
    assert_eq!(items[0].id, "late");
    c.chat
        .step(Event::Open(Some("other".into())), &c.outbox, 11);
    let items = &c.chat.open.as_ref().unwrap().items;
    assert!(items
        .iter()
        .any(|i| i.text == "kept-card" && i.presentation.is_some()));
}
fn history(conv_id: &str, id: &str) -> Envelope {
    Envelope::History(History {
        request_id: None,
        conv_id: conv_id.into(),
        before: None,
        items: Some(vec![Item::live("agent", id, id, 1)]),
        more: false,
    })
}
fn list(rows: Vec<Conversation>) -> Envelope {
    Envelope::ConvList(ConvList {
        raw: rows.len(),
        conversations: Some(rows),
    })
}
#[test]
fn in_flight_history_is_drained_without_applying_after_reopen() {
    let mut c = Client::new();
    c.chat.step(Event::SessionOpened(false), &c.outbox, 1);
    let sent = c.live(list(vec![conv("c"), conv("other")]));
    assert!(sent.iter().any(
        |e| matches!(e, Effect::Send(Envelope::History(h)) if h.conv_id == "c" && h.before.is_none())
    ));
    c.update(false, true);
    let reopened = c.chat.step(Event::Open(Some("c".into())), &c.outbox, 2);
    assert!(!reopened.iter().any(|e| matches!(e, Effect::Send(_))));
    let late = c.live(history("c", "old"));
    assert!(!late.iter().any(|e| matches!(e, Effect::Page { .. })));
    assert!(c.chat.open.as_ref().unwrap().items.is_empty());
    assert!(late.iter().any(
        |e| matches!(e, Effect::Send(Envelope::History(h)) if h.conv_id == "c" && h.before.is_none())
    ));
    let fresh = c.live(history("c", "new"));
    assert!(fresh.iter().any(|e| matches!(e, Effect::Page { .. })));
    let items = &c.chat.open.as_ref().unwrap().items;
    assert_eq!(items.len(), 1);
    assert_eq!(items[0].id, "new");
}
#[test]
fn deleted_row_in_a_conv_list_erases_like_conv_update() {
    let mut c = Client::new();
    c.chat.step(Event::SessionOpened(false), &c.outbox, 1);
    let mut gone = conv("c");
    gone.deleted = true;
    let effects = c.live(list(vec![gone, conv("other")]));
    assert!(effects
        .iter()
        .any(|e| matches!(e, Effect::Notice(n) if *n == REMOVED)));
    assert!(effects
        .iter()
        .any(|e| matches!(e, Effect::Erased(id) if id == "c")));
    assert!(c.chat.open.is_none());
    assert_eq!(c.ids(), vec!["other"]);
    assert_eq!(c.queued(), vec!["other"]);
    assert_eq!(c.cursors(), vec!["other"]);
    assert_eq!(c.chat.erased, vec![(1, "c".to_string())]);
}
#[test]
fn list_omission_keeps_the_open_conversation_and_its_work() {
    let mut c = Client::new();
    c.chat.step(Event::SessionOpened(false), &c.outbox, 1);
    let effects = c.live(list(vec![conv("other")]));
    assert!(!effects.iter().any(|e| matches!(e, Effect::Erased(_))));
    assert_eq!(c.chat.open.as_ref().unwrap().conv_id, "c");
    assert_eq!(c.queued(), vec!["c", "other"]);
    assert!(c.chat.erased.is_empty());
}
#[tokio::test]
async fn queued_writes_for_a_deleted_conversation_are_cancelled_before_writing() {
    let mut queue = outgoing::Queue::default();
    let mut writer = queue.open();
    queue.send_for("c", json!("message c"));
    queue.send_for("c", json!("cursor c"));
    queue.send_for("other", json!("message other"));
    queue.send(json!("ping"));
    queue.cancel("c");
    queue.send_for("c", json!("after"));
    drop(queue);
    let mut written = vec![];
    while let Some(value) = writer.recv().await {
        written.push(value);
    }
    assert_eq!(
        written,
        vec![json!("message other"), json!("ping"), json!("after")]
    );
}
#[test]
fn archived_update_keeps_todays_behaviour() {
    let mut c = Client::new();
    let effects = c.update(true, false);
    assert!(effects
        .iter()
        .any(|e| matches!(e, Effect::Notice(n) if *n == REMOVED)));
    assert!(!effects.iter().any(|e| matches!(e, Effect::Erased(_))));
    assert!(c.chat.open.is_none());
    assert_eq!(c.ids(), vec!["other"]);
    assert_eq!(c.queued(), vec!["c", "other"]);
    assert_eq!(c.cursors(), vec!["c", "other"]);
    assert!(c.chat.erased.is_empty());
}
#[test]
fn plain_update_keeps_the_conversation() {
    let mut c = Client::new();
    let effects = c.update(false, false);
    assert!(!effects
        .iter()
        .any(|e| matches!(e, Effect::Notice(_) | Effect::Erased(_))));
    assert_eq!(c.chat.open.as_ref().unwrap().conv_id, "c");
    assert_eq!(c.ids().len(), 2);
    assert_eq!(c.queued(), vec!["c", "other"]);
    assert!(c.chat.erased.is_empty());
}
#[test]
fn erase_log_is_kept_until_acknowledged_and_survives_reset() {
    let mut c = Client::new();
    for n in 0..40 {
        let mut d = conv(&format!("d{n}"));
        d.deleted = true;
        c.live(Envelope::ConvUpdate(d));
    }
    assert_eq!(c.chat.erased.len(), 40);
    assert_eq!(c.chat.erased[0], (1, "d0".to_string()));
    c.chat.acknowledge(33);
    assert_eq!(c.chat.erased.len(), 7);
    assert_eq!(c.chat.erased[0], (34, "d33".to_string()));
    c.chat.reset();
    c.chat.acknowledge(40);
    assert_eq!(c.chat.erased, vec![]);
    c.update(false, true);
    assert_eq!(c.chat.erased, vec![(41, "c".to_string())]);
}
