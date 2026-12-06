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
        self.at(e, 5)
    }
    fn at(&mut self, e: Envelope, now: u64) -> Vec<Effect> {
        let effects = self.chat.step(Event::Live(e), &self.outbox, now);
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
    c.chat.step(Event::SessionOpened, &c.outbox, 1);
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
    c.chat.step(Event::SessionOpened, &c.outbox, 1);
    let sent = c.live(list(vec![conv("c"), conv("other")]));
    assert!(sent.iter().any(
        |e| matches!(e, Effect::Send(Envelope::History(h)) if h.conv_id == "c" && h.before.is_none())
    ));
    c.update(false, true);
    c.update(false, false);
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
    let again = c.live(history("c", "old"));
    assert!(!again.iter().any(|e| matches!(e, Effect::Page { .. })));
    assert_eq!(c.chat.open.as_ref().unwrap().items.len(), 1);
}
#[test]
fn deleted_row_in_a_conv_list_erases_like_conv_update() {
    let mut c = Client::new();
    c.chat.step(Event::SessionOpened, &c.outbox, 1);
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
    c.chat.step(Event::SessionOpened, &c.outbox, 1);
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
fn held(conv_id: &str, rows: &[(&str, i64)]) -> Envelope {
    let items = rows.iter().map(|(id, seq)| {
        let mut item = Item::live("agent", id, id, 1);
        item.seq = Some(*seq);
        item
    });
    Envelope::History(History {
        conv_id: conv_id.into(),
        before: None,
        items: Some(items.collect()),
        more: false,
    })
}
fn late_reply(id: &str) -> Envelope {
    Envelope::Reply(Reply {
        conv_id: "c".into(),
        message_id: id.into(),
        text: id.into(),
        ts: 9,
        presentation: None,
        attachments: None,
    })
}
fn paged(effects: &[Effect]) -> bool {
    effects.iter().any(|e| matches!(e, Effect::Page { .. }))
}
fn asks(effects: &[Effect], conv_id: &str) -> bool {
    effects.iter().any(
        |e| matches!(e, Effect::Send(Envelope::History(h)) if h.conv_id == conv_id && h.before.is_none()),
    )
}
fn shown(c: &Client) -> Vec<&str> {
    let open = c.chat.open.as_ref().unwrap();
    open.items.iter().map(|i| i.id.as_str()).collect()
}
fn showing_old() -> Client {
    let mut c = Client::new();
    c.chat.step(Event::SessionOpened, &c.outbox, 1);
    assert!(asks(&c.live(list(vec![conv("c"), conv("other")])), "c"));
    assert!(paged(&c.live(held("c", &[("old", 1)]))));
    assert!(shown(&c).contains(&"old"));
    c
}
#[test]
fn an_erased_chat_is_not_reopened_and_a_late_page_shows_none_of_its_rows() {
    let mut c = showing_old();
    c.update(false, true);
    assert!(!paged(&c.live(held("c", &[("old", 1)]))));
    let reopened = c.chat.step(Event::Open(Some("c".into())), &c.outbox, 3);
    assert!(reopened.is_empty());
    assert!(c.chat.open.is_none());
    let late = c.live(held("c", &[("old", 1), ("unseen", 2)]));
    assert!(!paged(&late) && !asks(&late, "c"));
    assert!(c.chat.open.is_none());
    assert!(c.chat.items("c").is_empty());
    assert_eq!(c.ids(), vec!["other"]);
}
#[test]
fn a_select_issued_before_the_erase_and_handled_after_it_keeps_the_current_view() {
    let mut c = showing_old();
    c.update(false, true);
    c.chat.step(Event::Open(Some("other".into())), &c.outbox, 2);
    for stale in [Event::Open(Some("c".into())), Event::New("c".into())] {
        assert!(c.chat.step(stale, &c.outbox, 3).is_empty());
        assert_eq!(c.chat.open.as_ref().unwrap().conv_id, "other");
        assert_eq!(c.ids(), vec!["other"]);
    }
    assert!(!paged(&c.live(held("c", &[("old", 1)]))));
    c.live(late_reply("old"));
    assert!(c.chat.items("c").is_empty());
    assert_eq!(c.ids(), vec!["other"]);
    let stale = c.chat.step(Event::Open(Some("c".into())), &c.outbox, 4);
    assert!(stale.is_empty());
    assert_eq!(c.chat.open.as_ref().unwrap().conv_id, "other");
}
#[test]
fn a_chat_the_host_brings_back_shows_its_new_rows_and_never_the_erased_ones() {
    let mut c = showing_old();
    c.update(false, true);
    c.update(false, false);
    assert_eq!(c.ids().len(), 2);
    let reopened = c.chat.step(Event::Open(Some("c".into())), &c.outbox, 3);
    assert!(asks(&reopened, "c"));
    assert!(shown(&c).is_empty());
    let stale = c.live(held("c", &[("old", 1)]));
    assert!(!paged(&stale) && !asks(&stale, "c"));
    assert!(shown(&c).is_empty());
    assert!(paged(&c.live(held("c", &[("new", 1)]))));
    assert_eq!(shown(&c), ["new"]);
    let late: [&[(&str, i64)]; 3] = [&[("old", 1)], &[("unseen", 1)], &[("new", 1), ("old", 2)]];
    for rows in late {
        assert!(!paged(&c.live(held("c", rows))));
        assert_eq!(shown(&c), ["new"]);
    }
    c.live(late_reply("next"));
    assert_eq!(shown(&c), ["new", "next"]);
}
#[test]
fn chats_that_were_never_erased_keep_reopening_and_merging_pages() {
    let mut c = showing_old();
    c.update(false, true);
    let opened = c.chat.step(Event::Open(Some("other".into())), &c.outbox, 2);
    assert!(asks(&opened, "other"));
    assert!(paged(&c.live(held("other", &[("one", 1)]))));
    assert!(paged(&c.live(held("other", &[("one", 1), ("two", 2)]))));
    assert!(shown(&c).starts_with(&["one", "two"]));
    c.chat.step(Event::Open(None), &c.outbox, 3);
    let again = c.chat.step(Event::Open(Some("other".into())), &c.outbox, 4);
    assert!(asks(&again, "other"));
    assert!(shown(&c).starts_with(&["one", "two"]));
    let more = held("other", &[("one", 1), ("two", 2), ("three", 3)]);
    assert!(paged(&c.live(more)));
    assert!(shown(&c).starts_with(&["one", "two", "three"]));
}
const NOTHING: [&str; 0] = [];
fn said(conv_id: &str, rows: &[(&str, &str, i64)]) -> Envelope {
    let items = rows.iter().map(|(kind, id, seq)| {
        let mut item = Item::live(kind, id, id, 1);
        item.seq = Some(*seq);
        item
    });
    Envelope::History(History {
        conv_id: conv_id.into(),
        before: None,
        items: Some(items.collect()),
        more: false,
    })
}
fn deleted(id: &str) -> Envelope {
    let mut c = conv(id);
    c.deleted = true;
    Envelope::ConvUpdate(c)
}
fn back(id: &str) -> Envelope {
    Envelope::ConvUpdate(conv(id))
}
fn tick(c: &mut Client, now: u64) -> Vec<Effect> {
    c.chat.step(Event::Tick, &c.outbox, now)
}
fn open(c: &mut Client, now: u64) -> Vec<Effect> {
    c.chat.step(Event::Open(Some("c".into())), &c.outbox, now)
}
fn older(c: &mut Client, now: u64) -> Vec<Effect> {
    c.chat.step(Event::Older("c".into()), &c.outbox, now)
}
fn erased_with_a_request_in_flight() -> Client {
    let mut c = Client::new();
    c.chat.step(Event::SessionOpened, &c.outbox, 0);
    assert!(asks(&c.at(list(vec![conv("c"), conv("other")]), 0), "c"));
    c.at(deleted("c"), 1);
    c.at(back("c"), 2);
    assert!(!asks(&open(&mut c, 3), "c"));
    c
}
fn brought_back_and_reopened() -> Client {
    let mut c = showing_old();
    c.at(deleted("c"), 2);
    c.at(back("c"), 3);
    assert!(asks(&open(&mut c, 4), "c"));
    c
}
#[test]
fn a_list_asked_for_before_the_deletion_does_not_bring_the_chat_back() {
    let mut c = Client::new();
    c.chat.step(Event::SessionLost, &c.outbox, 1);
    let sent = c.chat.step(Event::SessionOpened, &c.outbox, 2);
    assert!(sent
        .iter()
        .any(|e| matches!(e, Effect::Send(Envelope::ConvList(_)))));
    c.at(deleted("c"), 3);
    let answer = c.at(list(vec![conv("c"), conv("other")]), 4);
    assert!(!asks(&answer, "c"));
    assert_eq!(c.ids(), ["other"]);
    assert!(open(&mut c, 5).is_empty());
    assert_eq!(c.chat.open.as_ref().map(|o| o.conv_id.as_str()), None);
    assert!(c.chat.items("c").is_empty());
    c.chat.step(Event::SessionLost, &c.outbox, 70_000);
    c.chat.step(Event::SessionOpened, &c.outbox, 70_001);
    c.at(list(vec![conv("c"), conv("other")]), 70_002);
    assert_eq!(c.ids().len(), 2);
    assert!(asks(&open(&mut c, 70_003), "c"));
}
#[test]
fn a_stale_list_does_not_restore_the_title_of_a_chat_the_host_brought_back() {
    let mut c = Client::new();
    c.chat.step(Event::SessionLost, &c.outbox, 1);
    c.chat.step(Event::SessionOpened, &c.outbox, 2);
    c.at(deleted("c"), 3);
    let mut again = conv("c");
    again.title = Some("again".into());
    c.at(Envelope::ConvUpdate(again), 4);
    c.at(list(vec![conv("c"), conv("other")]), 5);
    let listed = c.chat.list.iter().find(|l| l.conv_id == "c").unwrap();
    assert_eq!(listed.title.as_deref(), Some("again"));
}
#[test]
fn a_reply_shown_before_an_archive_and_a_delete_does_not_come_back_as_a_duplicate() {
    let mut c = Client::new();
    c.chat.step(Event::SessionOpened, &c.outbox, 0);
    c.at(late_reply("R"), 1);
    assert!(shown(&c).contains(&"R"));
    let mut archived = conv("c");
    archived.archived = true;
    c.at(Envelope::ConvUpdate(archived), 2);
    c.at(deleted("c"), 3);
    c.at(late_reply("R"), 4);
    assert!(open(&mut c, 5).is_empty());
    assert_eq!(c.chat.open.as_ref().map(|o| o.conv_id.as_str()), None);
    assert_eq!(c.chat.items("c").len(), 0);
    assert_eq!(c.ids(), ["other"]);
}
#[test]
fn a_second_copy_of_an_obsolete_page_shows_none_of_its_rows_during_the_new_request() {
    let mut c = erased_with_a_request_in_flight();
    let first = c.at(said("c", &[("user", "old", 1)]), 4);
    assert!(!paged(&first) && asks(&first, "c"));
    let copy = c.at(said("c", &[("user", "old", 1)]), 5);
    assert!(!paged(&copy));
    assert_eq!(shown(&c), NOTHING);
    assert!(paged(&c.at(said("c", &[("user", "new", 1)]), 6)));
    assert_eq!(shown(&c), ["new"]);
}
#[test]
fn an_answer_to_a_timed_out_request_from_before_the_erase_is_not_taken_for_the_new_one() {
    let mut c = erased_with_a_request_in_flight();
    assert!(asks(&tick(&mut c, 30_000), "c"));
    let late = c.at(said("c", &[("user", "old", 1)]), 30_001);
    assert!(!paged(&late));
    assert_eq!(shown(&c), NOTHING);
    let copy = c.at(said("c", &[("user", "old", 1)]), 30_002);
    assert!(!paged(&copy));
    assert_eq!(shown(&c), NOTHING);
    assert!(paged(&c.at(said("c", &[("user", "new", 1)]), 30_003)));
    assert_eq!(shown(&c), ["new"]);
}
#[test]
fn a_duplicate_empty_answer_in_a_chat_brought_back_keeps_the_delivered_message_reachable() {
    let mut c = erased_with_a_request_in_flight();
    assert!(asks(&c.at(said("c", &[]), 4), "c"));
    c.at(said("c", &[]), 5);
    c.at(said("c", &[("user", "Y", 1)]), 6);
    assert_eq!(shown(&c), ["Y"]);
    assert!(!shown(&c).contains(&"old"));
}
#[test]
fn an_empty_chat_brought_back_is_confirmed_empty_after_one_more_request() {
    let mut c = erased_with_a_request_in_flight();
    assert!(asks(&c.at(said("c", &[]), 4), "c"));
    assert!(asks(&c.at(said("c", &[]), 5), "c"));
    assert!(!asks(&c.at(said("c", &[]), 6), "c"));
    assert!(!c.chat.open.as_ref().unwrap().fresh);
    for now in (7_000..400_000).step_by(1_000) {
        assert!(!asks(&tick(&mut c, now), "c"));
    }
}
#[test]
fn a_page_mixing_an_erased_row_with_a_new_message_shows_the_message_on_load_earlier() {
    let mut c = brought_back_and_reopened();
    let mixed = [("agent", "old", 1), ("user", "Y", 2)];
    assert!(!paged(&c.at(said("c", &mixed), 5)));
    assert!(!asks(&tick(&mut c, 30_004), "c"));
    for (retry, timeout) in [(31_004, 61_004), (66_004, 96_004), (111_004, 141_004)] {
        assert!(asks(&tick(&mut c, retry), "c"));
        assert!(!paged(&c.at(said("c", &mixed), retry + 1)));
        assert_eq!(shown(&c), NOTHING);
        assert!(!asks(&tick(&mut c, timeout), "c"));
    }
    assert!(c.chat.retry(141_005));
    assert!(asks(&older(&mut c, 141_005), "c"));
    assert!(paged(&c.at(said("c", &mixed), 141_006)));
    assert_eq!(shown(&c), ["Y"]);
}
#[test]
fn a_page_nothing_waits_for_in_a_chat_brought_back_stays_hidden_until_load_earlier() {
    let mut c = brought_back_and_reopened();
    assert!(paged(&c.at(said("c", &[("user", "new", 1)]), 5)));
    assert!(!c.chat.retry(6));
    let unasked = [("user", "new", 1), ("user", "more", 2)];
    assert!(!paged(&c.at(said("c", &unasked), 6)));
    assert_eq!(shown(&c), ["new"]);
    assert!(c.chat.retry(7));
    assert!(asks(&older(&mut c, 7), "c"));
    assert!(paged(&c.at(said("c", &unasked), 8)));
    assert_eq!(shown(&c), ["new", "more"]);
}
#[test]
fn a_chat_erased_with_more_rows_than_are_remembered_shows_no_history_again() {
    let mut c = Client::new();
    c.chat.step(Event::SessionOpened, &c.outbox, 0);
    assert!(asks(&c.at(list(vec![conv("c"), conv("other")]), 0), "c"));
    let ids: Vec<String> = (0..16_385).map(|n| format!("r{n}")).collect();
    let rows: Vec<_> = (1..)
        .zip(&ids)
        .map(|(n, id)| ("agent", id.as_str(), n))
        .collect();
    assert!(paged(&c.at(said("c", &rows), 1)));
    c.at(deleted("c"), 2);
    c.at(back("c"), 3);
    assert!(asks(&open(&mut c, 4), "c"));
    assert!(!paged(&c.at(said("c", &[("user", "new", 1)]), 5)));
    c.at(late_reply("r7"), 6);
    assert!(asks(&older(&mut c, 7), "c"));
    assert!(!paged(&c.at(said("c", &[("user", "new", 1)]), 8)));
    assert_eq!(shown(&c), NOTHING);
    c.chat
        .step(Event::Outgoing(message("c", "mine")), &c.outbox, 9);
    assert_eq!(shown(&c), ["mine"]);
}
