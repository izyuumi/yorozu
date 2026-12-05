use yorozu_core::{
    events::{Envelope, History, Message, ReadCursor, Reply},
    model::{Conversation, Item},
    outbox, reads,
    sync::{Effect, Event, Machine, REMOVED},
};
fn conv(id: &str) -> Conversation {
    Conversation {
        conv_id: id.into(),
        updated_at: 1,
        title: Some(id.into()),
        archived: false,
        deleted: false,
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
    assert!(c.outbox.step(outbox::Event::SessionOpened).len() == 1);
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
fn late_history_page_is_dropped_and_late_reply_starts_from_nothing() {
    let mut c = Client::new();
    c.chat.step(Event::SessionOpened, &c.outbox, 1);
    c.update(false, true);
    let page = Envelope::History(History {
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
    }));
    assert_eq!(c.ids(), vec!["c", "other"]);
    assert!(c.chat.list[0].title.is_none());
    c.chat.step(Event::Open(Some("c".into())), &c.outbox, 10);
    assert!(c.chat.open.as_ref().unwrap().items.is_empty());
    assert_eq!(c.queued(), vec!["other"]);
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
fn erase_log_keeps_the_last_32() {
    let mut c = Client::new();
    for n in 0..40 {
        let mut d = conv(&format!("d{n}"));
        d.deleted = true;
        c.live(Envelope::ConvUpdate(d));
    }
    assert_eq!(c.chat.erased.len(), 32);
    assert_eq!(c.chat.erased[0].0, 9);
    assert_eq!(c.chat.erased[31], (40, "d39".to_string()));
}
