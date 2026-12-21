use yorozu_core::{
    events::{ChatError, ConvList, Envelope, History, Message, Reply},
    model::{Attachment, Conversation, Item},
    outbox,
    presentation::Presentation,
    sync::{Effect, Event, Machine},
};
fn conv(id: &str) -> Conversation {
    Conversation {
        conv_id: id.into(),
        rev: None,
        updated_at: 1,
        title: None,
        archived: false,
        deleted: false,
        ..Default::default()
    }
}
fn item(id: &str, seq: Option<i64>) -> Item {
    let mut i = Item::live("agent", id, "text", 1);
    i.seq = seq;
    i
}
fn page(c: &str, before: Option<i64>, items: Vec<Item>, more: bool) -> Envelope {
    Envelope::History(History {
        request_id: None,
        conv_id: c.into(),
        before,
        items: Some(items),
        more,
    })
}
fn list(ids: &[&str]) -> Envelope {
    Envelope::ConvList(ConvList {
        conversations: Some(ids.iter().map(|c| conv(c)).collect()),
        raw: ids.len(),
    })
}
fn live(m: &mut Machine, e: Envelope, o: &outbox::Machine, now: u64) -> Vec<Effect> {
    m.step(Event::Live(e), o, now)
}
#[test]
fn list_drop_rule_and_three_exceptions() {
    let mut m = Machine::default();
    let mut o = outbox::Machine::default();
    m.list = vec![conv("drop"), conv("open"), conv("pending")];
    o.step(outbox::Event::Send(Message {
        conv_id: "pending".into(),
        message_id: "p".into(),
        text: "p".into(),
        attachments: None,
        reply_to: None,
    }));
    m.step(Event::Open(Some("open".into())), &o, 0);
    m.step(Event::SessionOpened(false), &o, 0);
    live(&mut m, list(&[]), &o, 1);
    assert_eq!(
        m.list
            .iter()
            .map(|c| c.conv_id.as_str())
            .collect::<Vec<_>>(),
        vec!["open", "pending"]
    );
    m.step(Event::SessionLost, &o, 2);
    m.list.push(conv("capped"));
    m.step(Event::SessionOpened(false), &o, 3);
    let rows = (0..2000).map(|n| conv(&n.to_string())).collect();
    live(
        &mut m,
        Envelope::ConvList(ConvList {
            conversations: Some(rows),
            raw: 2000,
        }),
        &o,
        4,
    );
    assert!(m.list.iter().any(|c| c.conv_id == "capped"));
    m.step(Event::SessionLost, &o, 5);
    m.list = vec![conv("raw")];
    m.step(Event::SessionOpened(false), &o, 6);
    let mut rows = vec![serde_json::json!({"convId":"malformed"})];
    for n in 0..1999 {
        let id = format!("00000000-0000-0000-0000-{n:012}");
        rows.push(serde_json::json!({"convId":id,"updatedAt":1}));
    }
    let answer = serde_json::json!({"kind":"conv_list","data":{"conversations":rows}});
    let bytes = serde_json::to_vec(&answer).unwrap();
    live(&mut m, Envelope::decode(&bytes).unwrap(), &o, 7);
    assert_eq!(m.list.len(), 2000);
    assert!(m.list.iter().any(|c| c.conv_id == "raw"));
}
#[test]
fn newest_replaces_except_pending_and_late_seqless_then_older_pages_merge() {
    let mut m = Machine::default();
    let mut o = outbox::Machine::default();
    m.step(Event::Open(Some("c".into())), &o, 0);
    m.step(Event::SessionOpened(false), &o, 0);
    live(&mut m, list(&["c"]), &o, 1);
    o.step(outbox::Event::Send(Message {
        conv_id: "c".into(),
        message_id: "p".into(),
        text: "pending".into(),
        attachments: None,
        reply_to: None,
    }));
    m.step(
        Event::Outgoing(Message {
            conv_id: "c".into(),
            message_id: "p".into(),
            text: "pending".into(),
            attachments: None,
            reply_to: None,
        }),
        &o,
        2,
    );
    live(
        &mut m,
        Envelope::Reply(Reply {
            conv_id: "c".into(),
            message_id: "late".into(),
            text: "late".into(),
            ts: 2,
            attachments: None,
            presentation: None,
        }),
        &o,
        2,
    );
    live(
        &mut m,
        page("c", None, vec![item("old", Some(10))], true),
        &o,
        3,
    );
    assert_eq!(m.open.as_ref().unwrap().items.len(), 3);
    assert_eq!(
        m.open
            .as_ref()
            .unwrap()
            .items
            .iter()
            .map(|i| i.id.as_str())
            .collect::<Vec<_>>(),
        vec!["old", "p", "late"]
    );
    let effects = m.step(Event::Older("c".into()), &o, 4);
    assert!(matches!(
        effects.first(),
        Some(Effect::Send(Envelope::History(History {
            before: Some(10),
            ..
        })))
    ));
    live(
        &mut m,
        page("c", Some(10), vec![item("older", Some(1))], false),
        &o,
        5,
    );
    assert!(!m.open.as_ref().unwrap().older_more);
    assert_eq!(m.open.as_ref().unwrap().items[0].id, "older");
    m.step(Event::SessionLost, &o, 6);
    m.step(Event::SessionOpened(false), &o, 7);
    live(&mut m, list(&["c"]), &o, 8);
    live(&mut m, page("c", None, vec![], false), &o, 9);
    assert_eq!(
        m.open
            .as_ref()
            .unwrap()
            .items
            .iter()
            .map(|i| i.id.as_str())
            .collect::<Vec<_>>(),
        vec!["older", "old", "p"]
    );
}
fn text_card(t: &str) -> Option<Presentation> {
    Presentation::from_value(&serde_json::json!({"blocks":[{"type":"text","text":t}]}))
}
fn agent(id: &str, seq: i64, text: &str, card: Option<&str>) -> Item {
    let mut i = Item::live("agent", id, text, 9);
    i.seq = Some(seq);
    i.presentation = card.and_then(text_card);
    i
}
fn user(id: &str, seq: i64, text: &str) -> Item {
    let mut i = Item::live("user", id, text, 8);
    i.seq = Some(seq);
    i
}
fn opened_machine() -> (Machine, outbox::Machine) {
    let mut m = Machine::default();
    let o = outbox::Machine::default();
    m.step(Event::Open(Some("c".into())), &o, 0);
    m.step(Event::SessionOpened(false), &o, 0);
    live(&mut m, list(&["c"]), &o, 0);
    (m, o)
}
fn reply(m: &mut Machine, o: &outbox::Machine, id: &str, text: &str, card: &str) {
    reply_to(m, o, "c", id, text, card);
}
fn reply_to(m: &mut Machine, o: &outbox::Machine, c: &str, id: &str, text: &str, card: &str) {
    live(
        m,
        Envelope::Reply(Reply {
            conv_id: c.into(),
            message_id: id.into(),
            text: text.into(),
            ts: 77,
            presentation: text_card(card),
            attachments: None,
        }),
        o,
        1,
    );
}
fn request(m: &mut Machine, o: &outbox::Machine) {
    m.step(Event::SessionOpened(false), o, 2);
    live(m, list(&["c"]), o, 2);
}
fn refresh(m: &mut Machine, o: &outbox::Machine, rows: Vec<Item>) {
    request(m, o);
    live(m, page("c", None, rows, false), o, 3);
}
fn row<'a>(m: &'a Machine, id: &str) -> Vec<&'a Item> {
    m.open
        .as_ref()
        .unwrap()
        .items
        .iter()
        .filter(|i| i.id == id)
        .collect()
}
fn copies(m: &Machine, card: &str) -> usize {
    let card = text_card(card);
    m.open
        .as_ref()
        .unwrap()
        .items
        .iter()
        .filter(|i| i.presentation == card)
        .count()
}
fn live_card_kept(m: &Machine) {
    let live = row(m, "live-id");
    assert_eq!(live.len(), 1);
    assert_eq!(live[0].presentation, text_card("card"));
    assert_eq!(copies(m, "card"), 1);
}
#[test]
fn an_older_same_text_reply_and_a_new_user_turn_in_history_leave_the_live_card() {
    for newer in [false, true] {
        let (mut m, o) = opened_machine();
        live(
            &mut m,
            page("c", None, vec![agent("early", 1, "Done", None)], false),
            &o,
            1,
        );
        reply(&mut m, &o, "live-id", "Done", "card");
        let mut rows = vec![agent("early", 1, "Done", None), user("u2", 2, "Again?")];
        if newer {
            rows.push(agent("transcript-id", 3, "Done", None));
        }
        refresh(&mut m, &o, rows);
        assert!(row(&m, "early")[0].presentation.is_none());
        if newer {
            assert!(row(&m, "transcript-id")[0].presentation.is_none());
        }
        live_card_kept(&m);
    }
}
#[test]
fn a_card_arriving_mid_request_beside_a_plain_reply_survives_two_refreshes() {
    let (mut m, o) = opened_machine();
    let cached = vec![user("u1", 1, "Status?"), agent("plain", 2, "Done", None)];
    live(&mut m, page("c", None, cached.clone(), false), &o, 1);
    request(&mut m, &o);
    reply(&mut m, &o, "live-id", "Done", "card");
    let mut rows = cached;
    rows.push(agent("transcript-id", 3, "Done", None));
    live(&mut m, page("c", None, rows.clone(), false), &o, 3);
    live_card_kept(&m);
    for _ in 0..2 {
        refresh(&mut m, &o, rows.clone());
        assert!(row(&m, "plain")[0].presentation.is_none());
        assert!(row(&m, "transcript-id")[0].presentation.is_none());
        live_card_kept(&m);
    }
}
#[test]
fn a_card_only_reply_survives_an_empty_page_and_is_retired_by_its_carded_row() {
    let (mut m, o) = opened_machine();
    reply(&mut m, &o, "live-id", "", "card");
    refresh(&mut m, &o, vec![]);
    live_card_kept(&m);
    assert_eq!(row(&m, "live-id")[0].seq, None);
    refresh(&mut m, &o, vec![agent("live-id", 4, "", Some("card"))]);
    live_card_kept(&m);
    assert_eq!(row(&m, "live-id")[0].seq, Some(4));
}
#[test]
fn a_same_id_history_row_without_a_card_keeps_the_live_card() {
    let (mut m, o) = opened_machine();
    reply(&mut m, &o, "live-id", "Done", "card");
    let mut plain = agent("live-id", 5, "Done", None);
    plain.attachments.push(Attachment {
        id: "att-report".into(),
        name: "report.pdf".into(),
        mime: "application/pdf".into(),
        size: 1,
        uploaded: None,
        failure: None,
    });
    for _ in 0..2 {
        refresh(&mut m, &o, vec![plain.clone()]);
        live_card_kept(&m);
        let row = row(&m, "live-id")[0];
        assert_eq!(row.seq, Some(5));
        assert!(row.view().0.contains("report.pdf"));
    }
    refresh(&mut m, &o, vec![agent("live-id", 5, "Done", Some("card"))]);
    live_card_kept(&m);
    assert_eq!(row(&m, "live-id")[0].seq, Some(5));
    refresh(&mut m, &o, vec![]);
    assert!(row(&m, "live-id")[0].view().0.contains("report.pdf"));
}
#[test]
fn a_confirmed_card_survives_a_later_plain_same_id_row() {
    let (mut m, o) = opened_machine();
    reply(&mut m, &o, "live-id", "Done", "card");
    refresh(&mut m, &o, vec![agent("live-id", 5, "Done", Some("card"))]);
    live_card_kept(&m);
    refresh(&mut m, &o, vec![agent("live-id", 5, "Done", None)]);
    live_card_kept(&m);
    refresh(&mut m, &o, vec![]);
    live_card_kept(&m);
}
#[test]
fn same_id_history_prefers_the_renderable_history_card_without_a_duplicate_row() {
    let (mut m, o) = opened_machine();
    reply(&mut m, &o, "live-id", "Done", "card");
    for _ in 0..2 {
        refresh(&mut m, &o, vec![agent("live-id", 5, "Done", Some("other"))]);
        assert_eq!(row(&m, "live-id").len(), 1);
        assert_eq!(copies(&m, "other"), 1);
    }
    let mut empty = agent("live-id", 5, "Done", None);
    empty.presentation = Presentation::from_value(&serde_json::json!({"blocks":[]}));
    assert!(empty.presentation.is_some());
    refresh(&mut m, &o, vec![empty]);
    assert_eq!(row(&m, "live-id").len(), 1);
    assert_eq!(copies(&m, "other"), 1);
}
#[test]
fn a_card_keeps_its_legacy_attachment_notice_after_matching_history() {
    let (mut m, o) = opened_machine();
    reply(
        &mut m,
        &o,
        "live-id",
        "Done\n\n(Attachment: report.pdf; update Yorozu to open it.)",
        "card",
    );
    for rows in [vec![agent("live-id", 5, "Done", Some("card"))], vec![]] {
        refresh(&mut m, &o, rows);
        let rows = row(&m, "live-id");
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].view().0.matches("report.pdf").count(), 1);
    }
}

#[test]
fn two_live_card_parts_with_one_identity_survive_empty_history_without_duplicate_rows() {
    let (mut m, o) = opened_machine();
    reply(&mut m, &o, "live-id", "", "first measurement");
    reply(&mut m, &o, "live-id", "", "second measurement");
    reply(&mut m, &o, "live-id", "", "second measurement");
    refresh(&mut m, &o, vec![]);
    let rows = row(&m, "live-id");
    assert_eq!(rows.len(), 1);
    assert_eq!(
        rows[0].presentation.as_ref().unwrap().fallback_text(),
        "first measurement\n\nsecond measurement"
    );
}

#[test]
fn an_older_confirmed_card_never_moves_after_the_latest_history_reply() {
    let (mut m, o) = opened_machine();
    reply(&mut m, &o, "live-id", "Done", "card");
    refresh(
        &mut m,
        &o,
        vec![agent("live-id", 5, "Done", Some("different history card"))],
    );
    m.step(Event::Open(Some("b".into())), &o, 4);
    m.step(Event::Open(Some("c".into())), &o, 5);
    refresh(&mut m, &o, vec![agent("latest", 27, "New", None)]);
    let items = &m.open.as_ref().unwrap().items;
    assert_eq!(items.last().unwrap().id, "latest");
    assert!(row(&m, "live-id").iter().all(|i| i.seq == Some(5)));
}
#[test]
fn refreshing_keeps_only_recent_unconfirmed_cards_but_never_drops_confirmed_history() {
    let (mut m, o, first_page) = matched_open();
    reply(&mut m, &o, "confirmed", "", "Saved plan");
    live(
        &mut m,
        answer(
            &first_page,
            vec![agent("confirmed", 1, "", Some("Saved plan"))],
            false,
        ),
        &o,
        2,
    );
    for n in 0..66 {
        let conversation = if n < 33 { "c" } else { "b" };
        reply_to(
            &mut m,
            &o,
            conversation,
            &format!("daily-{n}"),
            "",
            &format!("Daily plan {n}"),
        );
    }
    let first = row(&m, "daily-0");
    assert_eq!(first[0].view().0, "Daily plan 0");
    assert!(first[0].presentation.is_none());
    m.step(Event::SessionOpened(true), &o, 10);
    let newest = matched_list(&mut m, &o, 11);
    live(&mut m, answer(&newest, vec![], false), &o, 12);
    assert!(row(&m, "daily-0").is_empty());
    assert!(row(&m, "daily-1").is_empty());
    assert_eq!(
        row(&m, "daily-2")[0].presentation,
        text_card("Daily plan 2")
    );
    let recent_background = m.items("b").iter().find(|i| i.id == "daily-65").unwrap();
    assert_eq!(recent_background.presentation, text_card("Daily plan 65"));
    assert_eq!(row(&m, "confirmed")[0].seq, Some(1));
    assert_eq!(
        row(&m, "confirmed")[0].presentation,
        text_card("Saved plan")
    );
}

#[test]
fn the_first_open_of_a_listed_background_chat_keeps_its_unconfirmed_card() {
    let (mut m, o) = opened_machine();
    m.step(Event::SessionOpened(false), &o, 1);
    live(&mut m, list(&["c", "b"]), &o, 1);
    live(&mut m, page("c", None, vec![], false), &o, 2);
    reply_to(&mut m, &o, "b", "background", "", "Background plan");
    m.step(Event::Open(Some("b".into())), &o, 3);
    assert_eq!(
        row(&m, "background")[0].presentation,
        text_card("Background plan")
    );
    live(&mut m, page("b", None, vec![], false), &o, 4);
    assert_eq!(
        row(&m, "background")[0].presentation,
        text_card("Background plan")
    );
}
#[test]
fn switching_conversations_keeps_live_cards_including_background_replies() {
    let (mut m, o) = opened_machine();
    reply(&mut m, &o, "live-id", "Done", "card");
    m.step(Event::Open(Some("b".into())), &o, 4);
    reply_to(&mut m, &o, "c", "bg-id", "Later", "bg");
    assert_eq!(copies(&m, "card"), 0);
    assert_eq!(copies(&m, "bg"), 0);
    m.step(Event::Open(Some("c".into())), &o, 5);
    assert_eq!(copies(&m, "card"), 1);
    assert_eq!(copies(&m, "bg"), 1);
    refresh(&mut m, &o, vec![]);
    live_card_kept(&m);
    assert_eq!(copies(&m, "bg"), 1);
    m.step(Event::Open(Some("b".into())), &o, 6);
    assert_eq!(copies(&m, "card"), 0);
}
#[test]
fn a_live_card_arriving_during_a_request_survives_later_refreshes() {
    let (mut m, o) = opened_machine();
    live(&mut m, page("c", None, vec![], false), &o, 1);
    request(&mut m, &o);
    reply(&mut m, &o, "live-id", "Done", "card");
    live(
        &mut m,
        page("c", None, vec![agent("old", 1, "Done", None)], false),
        &o,
        3,
    );
    live_card_kept(&m);
    refresh(&mut m, &o, vec![agent("old", 1, "Done", None)]);
    live_card_kept(&m);
    assert!(row(&m, "old")[0].presentation.is_none());
}
#[test]
fn history_rows_without_ids_keep_the_live_card() {
    let (mut m, o) = opened_machine();
    reply(&mut m, &o, "live-id", "Done", "card");
    for _ in 0..2 {
        refresh(
            &mut m,
            &o,
            vec![user("", 1, "Status?"), agent("", 2, "Done", None)],
        );
        live_card_kept(&m);
    }
}
#[test]
fn older_pages_never_remove_live_cards() {
    let (mut m, o) = opened_machine();
    live(
        &mut m,
        page("c", None, vec![agent("new", 10, "Hi", None)], true),
        &o,
        1,
    );
    reply(&mut m, &o, "live-id", "Done", "card");
    m.step(Event::Older("c".into()), &o, 2);
    live(
        &mut m,
        page(
            "c",
            Some(10),
            vec![
                agent("old-done", 1, "Done", None),
                agent("live-id", 2, "Done", None),
            ],
            false,
        ),
        &o,
        3,
    );
    assert!(row(&m, "old-done")[0].presentation.is_none());
    live_card_kept(&m);
}
#[test]
fn user_history_rows_drop_presentations_and_keep_their_text() {
    let (mut m, o) = opened_machine();
    let user: Item = serde_json::from_value(serde_json::json!({
        "kind": "user", "id": "u", "seq": 1, "ts": 1, "text": "Hi",
        "presentation": {"blocks": [{"type": "text", "text": "Hi"}]}
    }))
    .unwrap();
    assert!(user.presentation.as_ref().unwrap().is_fallback("Hi"));
    live(&mut m, page("c", None, vec![user], false), &o, 2);
    let items = &m.open.as_ref().unwrap().items;
    assert_eq!(items[0].presentation, None);
    assert_eq!(items[0].view(), ("Hi".to_string(), None));
}
#[test]
fn conv_update_full_state_unarchives_and_closes_with_notice() {
    let mut m = Machine::default();
    let o = outbox::Machine::default();
    let mut c = conv("c");
    c.title = Some("Title".into());
    live(&mut m, Envelope::ConvUpdate(c), &o, 0);
    live(&mut m, Envelope::ConvUpdate(conv("c")), &o, 1);
    assert!(m.list[0].title.is_none());
    m.step(Event::Open(Some("c".into())), &o, 2);
    let mut c = conv("c");
    c.archived = true;
    assert!(live(&mut m, Envelope::ConvUpdate(c), &o, 3)
        .iter()
        .any(|e| matches!(e, Effect::Notice(_))));
    assert!(m.open.is_none());
    assert!(m.list.is_empty());
    live(&mut m, Envelope::ConvUpdate(conv("c")), &o, 4);
    assert_eq!(m.list.len(), 1);
    let mut deleted = conv("c");
    deleted.deleted = true;
    live(&mut m, Envelope::ConvUpdate(deleted), &o, 5);
    assert!(m.list.is_empty());
}
#[test]
fn queue_releases_on_answer_unscoped_error_timeout_and_loss() {
    let mut m = Machine::default();
    let o = outbox::Machine::default();
    m.step(Event::SessionOpened(false), &o, 0);
    m.step(Event::Open(Some("c".into())), &o, 0);
    assert!(live(&mut m, page("c", None, vec![], false), &o, 1).is_empty());
    assert!(live(
        &mut m,
        Envelope::MessageError(ChatError {
            code: "bad_request".into(),
            message: "bad".into(),
            conv_id: None,
            message_id: Some("p".into()),
            reason: None,
            provider: None,
        }),
        &o,
        1
    )
    .is_empty());
    assert!(!m.due(29_999));
    assert!(m.due(30_000));
    assert!(m.step(Event::Tick, &o, 29_999).is_empty());
    assert!(matches!(
        m.step(Event::Tick, &o, 30_000).first(),
        Some(Effect::Send(Envelope::History(_)))
    ));
    m.step(Event::Open(Some("d".into())), &o, 30_001);
    let e = Envelope::decode(br#"{"kind":"error","data":{"code":"internal","message":"oops"}}"#)
        .unwrap();
    assert!(matches!(
        live(&mut m, e, &o, 30_002).first(),
        Some(Effect::Send(Envelope::History(_)))
    ));
    m.step(Event::SessionLost, &o, 30_003);
    assert!(live(
        &mut m,
        page("d", None, vec![item("late", Some(1))], false),
        &o,
        30_004
    )
    .is_empty());
    assert!(m.open.as_ref().unwrap().items.is_empty());
}
#[test]
fn open_keeps_pending_rows_and_live_run_fetches_after_current_page() {
    use yorozu_core::events::{MessageRef, Tool, Typing};
    use yorozu_core::model::ToolCall;
    let mut m = Machine::default();
    let mut o = outbox::Machine::default();
    o.step(outbox::Event::Send(Message {
        conv_id: "c".into(),
        message_id: "pending".into(),
        text: "First line\nsecond".into(),
        attachments: None,
        reply_to: None,
    }));
    m.step(Event::Open(Some("c".into())), &o, 0);
    assert_eq!(m.open.as_ref().unwrap().items.len(), 1);
    m.step(Event::SessionOpened(false), &o, 0);
    live(&mut m, list(&["c"]), &o, 1);
    assert_eq!(m.title(&m.list[0]), "First line");
    live(
        &mut m,
        Envelope::RunStarted(MessageRef {
            conv_id: "c".into(),
            message_id: "remote".into(),
        }),
        &o,
        2,
    );
    assert!(matches!(
        live(&mut m, page("c", None, vec![], false), &o, 3).last(),
        Some(Effect::Send(Envelope::History(_)))
    ));
    live(
        &mut m,
        Envelope::Typing(Typing {
            conv_id: "c".into(),
            active: true,
        }),
        &o,
        4,
    );
    assert!(!m.due(30_002));
    m.step(Event::Tick, &o, 30_003);
    assert!(!m.due(u64::MAX));
    for status in ["running", "done", "future"] {
        live(
            &mut m,
            Envelope::Tool(Tool {
                conv_id: "c".into(),
                message_id: "pending".into(),
                call: ToolCall {
                    call_id: "call".into(),
                    name: "read".into(),
                    status: status.into(),
                },
            }),
            &o,
            30_005,
        );
    }
    let open = m.open.as_ref().unwrap();
    assert_eq!(
        open.items.iter().find(|i| i.kind == "tools").unwrap().tools[0].status,
        "done"
    );
    assert_eq!(open.items.iter().filter(|i| i.id == "pending").count(), 2);
    m.step(Event::Open(None), &o, 30_006);
    m.step(Event::Open(Some("c".into())), &o, 30_007);
    let reopened = &m.open.as_ref().unwrap().items;
    assert_eq!(reopened.iter().filter(|i| i.kind == "user").count(), 1);
    assert_eq!(reopened.len(), 2);
}
fn span(from: i64, to: i64) -> Vec<Item> {
    (from..=to)
        .map(|n| item(&format!("i{n}"), Some(n)))
        .collect()
}
fn history_sends(effects: &[Effect]) -> Vec<Option<i64>> {
    effects
        .iter()
        .filter_map(|e| match e {
            Effect::Send(Envelope::History(h)) => Some(h.before),
            _ => None,
        })
        .collect()
}
fn opened(effects: &[Effect]) -> Option<bool> {
    effects.iter().find_map(|e| match e {
        Effect::Page { opened, .. } => Some(*opened),
        _ => None,
    })
}
fn run_started(m: &mut Machine, o: &outbox::Machine, now: u64) -> Vec<Effect> {
    live(
        m,
        Envelope::RunStarted(yorozu_core::events::MessageRef {
            conv_id: "c".into(),
            message_id: "remote".into(),
        }),
        o,
        now,
    )
}
#[test]
fn only_the_first_newest_page_after_open_is_marked_opened() {
    let mut m = Machine::default();
    let o = outbox::Machine::default();
    m.step(Event::Open(Some("c".into())), &o, 0);
    m.step(Event::SessionOpened(false), &o, 0);
    live(&mut m, list(&["c"]), &o, 1);
    let first = live(&mut m, page("c", None, span(1, 2), true), &o, 2);
    assert_eq!(opened(&first), Some(true));
    assert_eq!(
        history_sends(&m.step(Event::Older("c".into()), &o, 3)),
        [Some(1)]
    );
    let older = live(&mut m, page("c", Some(1), vec![], false), &o, 3);
    assert_eq!(opened(&older), Some(false));
    assert_eq!(history_sends(&run_started(&mut m, &o, 4)), [None]);
    let refetch = live(&mut m, page("c", None, span(1, 3), false), &o, 5);
    assert_eq!(opened(&refetch), Some(false));
    m.step(Event::SessionLost, &o, 6);
    m.step(Event::SessionOpened(false), &o, 7);
    live(&mut m, list(&["c"]), &o, 8);
    let restart = live(&mut m, page("c", None, span(1, 3), false), &o, 9);
    assert_eq!(opened(&restart), Some(false));
    m.step(Event::Open(None), &o, 10);
    m.step(Event::Open(Some("c".into())), &o, 11);
    let reopened = live(&mut m, page("c", None, span(1, 3), false), &o, 12);
    assert_eq!(opened(&reopened), Some(true));
}
#[test]
fn newest_page_drops_a_queued_older_request_and_answers_match_before() {
    let mut m = Machine::default();
    let o = outbox::Machine::default();
    m.step(Event::Open(Some("c".into())), &o, 0);
    m.step(Event::SessionOpened(false), &o, 0);
    live(&mut m, list(&["c"]), &o, 1);
    live(&mut m, page("c", None, span(121, 180), true), &o, 2);
    assert_eq!(
        history_sends(&m.step(Event::Older("c".into()), &o, 3)),
        [Some(121)]
    );
    let stray = live(&mut m, page("c", Some(999), span(5, 5), false), &o, 4);
    assert!(stray.is_empty());
    let stray = live(&mut m, page("c", None, span(5, 5), false), &o, 4);
    assert!(history_sends(&stray).is_empty());
    assert_eq!(m.open.as_ref().unwrap().items.len(), 61);
    assert!(m.open.as_ref().unwrap().older_more);
    live(&mut m, page("c", Some(121), span(61, 120), true), &o, 5);
    assert_eq!(m.open.as_ref().unwrap().items.len(), 121);
    assert_eq!(history_sends(&run_started(&mut m, &o, 6)), [None]);
    assert!(m.step(Event::Older("c".into()), &o, 7).is_empty());
    let effects = live(&mut m, page("c", None, span(121, 180), true), &o, 8);
    assert!(history_sends(&effects).is_empty());
    let open = m.open.as_ref().unwrap();
    assert_eq!(open.items.len(), 121);
    assert!(open.older_more);
    assert_eq!(
        history_sends(&m.step(Event::Older("c".into()), &o, 9)),
        [Some(61)]
    );
}
#[test]
fn history_request_wire_shape_and_retried_item_removal() {
    let mut m = Machine::default();
    let o = outbox::Machine::default();
    m.step(Event::SessionOpened(false), &o, 0);
    live(&mut m, list(&[]), &o, 1);
    let effects = m.step(Event::Open(Some("c".into())), &o, 2);
    let Some(Effect::Send(request)) = effects.first() else {
        panic!("no history request");
    };
    assert_eq!(
        serde_json::to_value(request).unwrap(),
        serde_json::json!({"kind":"history","data":{"convId":"c"}})
    );
    for id in ["old", "kept"] {
        m.step(
            Event::Outgoing(Message {
                conv_id: "c".into(),
                message_id: id.into(),
                text: "text".into(),
                attachments: None,
                reply_to: None,
            }),
            &o,
            3,
        );
    }
    m.step(
        Event::Retried {
            conv_id: "c".into(),
            message_id: "old".into(),
        },
        &o,
        4,
    );
    let open = m.open.as_ref().unwrap();
    let ids: Vec<_> = open.items.iter().map(|i| i.id.as_str()).collect();
    assert_eq!(ids, ["kept"]);
}
fn failure(c: &str) -> Envelope {
    Envelope::Error(yorozu_core::events::ErrorInfo {
        code: "internal".into(),
        message: "oops".into(),
        conv_id: Some(c.into()),
    })
}
fn cold_open(c: &str) -> (Machine, outbox::Machine, Vec<Option<i64>>) {
    let mut m = Machine::default();
    let o = outbox::Machine::default();
    m.step(Event::SessionOpened(false), &o, 0);
    live(&mut m, list(&[c]), &o, 0);
    let sent = history_sends(&m.step(Event::Open(Some(c.into())), &o, 0));
    (m, o, sent)
}
fn run(m: &mut Machine, o: &outbox::Machine, from: u64, to: u64) -> Vec<(u64, Option<i64>)> {
    let mut sent = vec![];
    for now in (from..=to).step_by(1_000) {
        if m.due(now) {
            let effects = m.step(Event::Tick, o, now);
            sent.extend(history_sends(&effects).into_iter().map(|b| (now, b)));
        }
    }
    sent
}
fn confirmed_empty(m: &Machine) -> bool {
    let o = m.open.as_ref().unwrap();
    o.items.is_empty() && !o.fresh && !o.older_more
}
fn ids(m: &Machine) -> Vec<&str> {
    let o = m.open.as_ref().unwrap();
    o.items.iter().map(|i| i.id.as_str()).collect()
}
#[test]
fn a_newest_page_error_is_retried_and_the_answer_shows_the_rows() {
    let (mut m, o, sent) = cold_open("c");
    assert_eq!(sent, [None]);
    assert!(history_sends(&live(&mut m, failure("c"), &o, 0)).is_empty());
    assert!(m.open.as_ref().unwrap().fresh);
    assert!(!m.due(999));
    assert_eq!(run(&mut m, &o, 0, 20_000), [(1_000, None)]);
    let answer = live(&mut m, page("c", None, span(1, 2), false), &o, 20_001);
    assert_eq!(opened(&answer), Some(true));
    assert!(!m.open.as_ref().unwrap().fresh);
    assert_eq!(ids(&m), ["i1", "i2"]);
    assert!(run(&mut m, &o, 21_000, 900_000).is_empty());
}
#[test]
fn a_newest_page_timeout_is_retried_and_the_answer_shows_the_rows() {
    let (mut m, o, sent) = cold_open("c");
    assert_eq!(sent, [None]);
    assert_eq!(run(&mut m, &o, 0, 40_000), [(31_000, None)]);
    assert!(m.open.as_ref().unwrap().fresh);
    live(&mut m, page("c", None, span(1, 2), false), &o, 40_001);
    assert!(!m.open.as_ref().unwrap().fresh);
    assert_eq!(ids(&m), ["i1", "i2"]);
    assert_eq!(run(&mut m, &o, 41_000, 900_000), [(91_000, None)]);
}
#[test]
fn newest_page_retries_are_bounded_and_load_older_always_asks_again() {
    let (mut m, o, sent) = cold_open("c");
    let mut requests = sent.len();
    let mut times = vec![];
    for now in (0..=900_000).step_by(1_000) {
        if m.due(now) {
            let asked = history_sends(&m.step(Event::Tick, &o, now));
            assert!(asked.iter().all(Option::is_none));
            times.extend(asked.iter().map(|_| now));
        }
        if m.open.as_ref().unwrap().fresh {
            live(&mut m, failure("c"), &o, now);
        }
    }
    requests += times.len();
    assert_eq!(times, [1_000, 6_000, 21_000]);
    assert_eq!(requests, 4);
    assert!(m.open.as_ref().unwrap().fresh);
    assert_eq!(
        history_sends(&m.step(Event::Older("c".into()), &o, 900_001)),
        [None]
    );
    assert!(history_sends(&m.step(Event::Older("c".into()), &o, 900_002)).is_empty());
    live(&mut m, failure("c"), &o, 900_003);
    assert!(run(&mut m, &o, 901_000, 1_800_000).is_empty());
    assert_eq!(
        history_sends(&m.step(Event::Older("c".into()), &o, 1_800_001)),
        [None]
    );
    live(&mut m, page("c", None, span(1, 2), true), &o, 1_800_002);
    let open = m.open.as_ref().unwrap();
    assert!(!open.fresh && open.older_more);
    assert_eq!(
        history_sends(&m.step(Event::Older("c".into()), &o, 1_800_003)),
        [Some(1)]
    );
}
#[test]
fn load_older_while_fresh_asks_for_the_newest_page_once() {
    let (mut m, o, _) = cold_open("c");
    assert!(history_sends(&m.step(Event::Older("c".into()), &o, 1)).is_empty());
    live(&mut m, failure("c"), &o, 2);
    assert_eq!(
        history_sends(&m.step(Event::Older("c".into()), &o, 3)),
        [None]
    );
    assert!(history_sends(&m.step(Event::Older("c".into()), &o, 4)).is_empty());
    assert!(run(&mut m, &o, 1_000, 30_000).is_empty());
    live(&mut m, page("c", None, span(1, 2), false), &o, 30_001);
    assert_eq!(ids(&m), ["i1", "i2"]);
    assert!(history_sends(&m.step(Event::Older("c".into()), &o, 30_002)).is_empty());
    assert!(run(&mut m, &o, 31_000, 900_000).is_empty());
}
#[test]
fn a_chat_switch_or_session_loss_cancels_the_pending_newest_page_retry() {
    let (mut m, o, _) = cold_open("c");
    live(&mut m, failure("c"), &o, 0);
    assert!(m.due(1_000));
    assert_eq!(
        history_sends(&m.step(Event::Open(Some("d".into())), &o, 500)),
        [None]
    );
    live(&mut m, page("d", None, span(1, 2), false), &o, 501);
    assert!(!m.due(1_000));
    assert!(run(&mut m, &o, 1_000, 900_000).is_empty());
    let (mut m, o, _) = cold_open("c");
    live(&mut m, failure("c"), &o, 0);
    assert!(m.due(1_000));
    m.step(Event::SessionLost, &o, 500);
    assert!(!m.due(1_000));
    assert!(run(&mut m, &o, 1_000, 100_000).is_empty());
    assert!(history_sends(&m.step(Event::SessionOpened(false), &o, 100_001)).is_empty());
    assert_eq!(
        history_sends(&live(&mut m, list(&["c"]), &o, 100_002)),
        [None]
    );
    assert!(run(&mut m, &o, 101_000, 129_000).is_empty());
    live(&mut m, page("c", None, span(1, 2), false), &o, 129_001);
    assert_eq!(ids(&m), ["i1", "i2"]);
    assert!(run(&mut m, &o, 130_000, 900_000).is_empty());
}
#[test]
fn session_loss_unconfirms_an_empty_chat_until_the_next_empty_answer() {
    let (mut m, o, _) = cold_open("c");
    live(&mut m, page("c", None, vec![], false), &o, 1);
    assert!(confirmed_empty(&m));
    m.step(Event::SessionLost, &o, 2);
    assert!(!confirmed_empty(&m));
    assert!(history_sends(&m.step(Event::SessionOpened(false), &o, 3)).is_empty());
    assert!(!confirmed_empty(&m));
    assert_eq!(history_sends(&live(&mut m, list(&["c"]), &o, 4)), [None]);
    assert!(!confirmed_empty(&m));
    live(&mut m, page("c", None, vec![], false), &o, 5);
    assert!(confirmed_empty(&m));
    assert!(run(&mut m, &o, 6_000, 900_000).is_empty());
}
#[test]
fn a_message_from_another_device_during_the_outage_replaces_the_empty_chat() {
    let (mut m, o, _) = cold_open("c");
    live(&mut m, page("c", None, vec![], false), &o, 1);
    assert!(confirmed_empty(&m));
    m.step(Event::SessionLost, &o, 2);
    assert!(!confirmed_empty(&m));
    m.step(Event::SessionOpened(false), &o, 3);
    live(&mut m, list(&["c"]), &o, 4);
    live(
        &mut m,
        page("c", None, vec![user("remote", 1, "hi")], false),
        &o,
        5,
    );
    assert_eq!(ids(&m), ["remote"]);
    let open = m.open.as_ref().unwrap();
    assert!(!open.fresh && !open.older_more);
}
#[test]
fn a_chat_with_rows_keeps_its_paging_state_across_session_loss() {
    let (mut m, o, _) = cold_open("c");
    live(&mut m, page("c", None, span(5, 6), true), &o, 1);
    m.step(Event::Older("c".into()), &o, 2);
    live(&mut m, page("c", Some(5), span(3, 4), true), &o, 3);
    let before = ids(&m).join(",");
    m.step(Event::SessionLost, &o, 4);
    let open = m.open.as_ref().unwrap();
    assert!(!open.fresh && open.older_more);
    assert_eq!(ids(&m).join(","), before);
    assert!(history_sends(&m.step(Event::Older("c".into()), &o, 5)).is_empty());
    assert!(history_sends(&m.step(Event::SessionOpened(false), &o, 6)).is_empty());
    let open = m.open.as_ref().unwrap();
    assert!(!open.fresh && open.older_more);
    assert_eq!(history_sends(&live(&mut m, list(&["c"]), &o, 7)), [None]);
    let answer = live(&mut m, page("c", None, span(5, 6), true), &o, 8);
    assert_eq!(opened(&answer), Some(false));
    let open = m.open.as_ref().unwrap();
    assert!(!open.fresh && open.older_more);
    assert_eq!(ids(&m).join(","), before);
    assert!(run(&mut m, &o, 9_000, 900_000).is_empty());
    assert_eq!(
        history_sends(&m.step(Event::Older("c".into()), &o, 900_001)),
        [Some(3)]
    );
}
#[test]
fn a_late_answer_to_a_timed_out_newest_page_keeps_the_retry_answer_visible() {
    let (mut m, o, sent) = cold_open("c");
    assert_eq!(sent, [None]);
    assert_eq!(run(&mut m, &o, 0, 31_000), [(31_000, None)]);
    live(&mut m, page("c", None, vec![], false), &o, 32_000);
    live(
        &mut m,
        page("c", None, vec![user("remote", 1, "hi")], false),
        &o,
        33_000,
    );
    assert_eq!(m.items("c").len(), 1);
    assert_eq!(ids(&m), ["remote"]);
    assert!(!m.open.as_ref().unwrap().fresh);
    assert!(run(&mut m, &o, 34_000, 1_000_000).is_empty());
    live(&mut m, page("c", None, vec![], false), &o, 1_000_001);
    assert_eq!(ids(&m), ["remote"]);
}
#[test]
fn a_late_answer_during_the_backoff_is_merged_and_ends_the_retries() {
    let (mut m, o, _) = cold_open("c");
    assert!(run(&mut m, &o, 0, 30_000).is_empty());
    assert!(m.due(31_000));
    let answer = live(&mut m, page("c", None, span(1, 2), false), &o, 30_500);
    assert_eq!(opened(&answer), Some(true));
    assert_eq!(ids(&m), ["i1", "i2"]);
    assert!(run(&mut m, &o, 31_000, 900_000).is_empty());
}
#[test]
fn an_empty_page_after_a_reselection_or_a_new_session_keeps_the_rows() {
    let (mut m, o, _) = cold_open("c");
    assert!(run(&mut m, &o, 0, 30_000).is_empty());
    m.step(Event::Open(Some("d".into())), &o, 30_100);
    live(&mut m, page("d", None, vec![], false), &o, 30_200);
    assert_eq!(
        history_sends(&m.step(Event::Open(Some("c".into())), &o, 30_300)),
        [None]
    );
    live(&mut m, page("c", None, span(1, 2), false), &o, 30_400);
    live(&mut m, page("c", None, vec![], false), &o, 30_500);
    assert_eq!(ids(&m), ["i1", "i2"]);

    let (mut m, o, _) = cold_open("c");
    assert!(run(&mut m, &o, 0, 30_000).is_empty());
    m.step(Event::SessionLost, &o, 30_100);
    m.step(Event::SessionOpened(false), &o, 30_200);
    assert_eq!(
        history_sends(&live(&mut m, list(&["c"]), &o, 30_300)),
        [None]
    );
    live(&mut m, page("c", None, span(1, 2), false), &o, 30_400);
    live(&mut m, page("c", None, vec![], false), &o, 30_500);
    assert_eq!(ids(&m), ["i1", "i2"]);
}
#[test]
fn a_reopened_chat_keeps_its_own_answer_after_two_obsolete_answers() {
    let (mut m, o, sent) = cold_open("c");
    assert_eq!(sent, [None]);
    assert_eq!(run(&mut m, &o, 0, 31_000), [(31_000, None)]);
    assert!(history_sends(&m.step(Event::Open(None), &o, 31_100)).is_empty());
    assert!(history_sends(&m.step(Event::Open(Some("c".into())), &o, 31_200)).is_empty());
    let first = live(&mut m, page("c", None, vec![], false), &o, 32_000);
    assert_eq!(history_sends(&first), [None]);
    let second = live(&mut m, page("c", None, vec![], false), &o, 33_000);
    assert!(history_sends(&second).is_empty());
    live(
        &mut m,
        page("c", None, vec![user("remote", 1, "hi")], false),
        &o,
        34_000,
    );
    assert_eq!(ids(&m), ["remote"]);
    assert!(!m.open.as_ref().unwrap().fresh);
    assert!(run(&mut m, &o, 35_000, 1_000_000).is_empty());
    assert!(history_sends(&m.step(Event::Older("c".into()), &o, 1_000_001)).is_empty());
    assert_eq!(ids(&m), ["remote"]);
}
#[test]
fn an_old_session_answer_on_the_new_session_does_not_use_up_the_new_request() {
    let (mut m, o, sent) = cold_open("c");
    assert_eq!(sent, [None]);
    m.step(Event::SessionLost, &o, 100);
    assert!(history_sends(&m.step(Event::SessionOpened(false), &o, 200)).is_empty());
    assert_eq!(history_sends(&live(&mut m, list(&["c"]), &o, 300)), [None]);
    live(&mut m, page("c", None, vec![], false), &o, 400);
    live(
        &mut m,
        page("c", None, vec![user("remote", 1, "hi")], false),
        &o,
        500,
    );
    assert_eq!(ids(&m), ["remote"]);
    assert!(!m.open.as_ref().unwrap().fresh);
    assert!(run(&mut m, &o, 1_000, 1_000_000).is_empty());
}
#[test]
fn requests_that_are_never_answered_do_not_hold_back_a_later_answer() {
    let (mut m, o, _) = cold_open("c");
    for round in 0..20 {
        m.step(Event::SessionLost, &o, round * 10);
        m.step(Event::SessionOpened(false), &o, round * 10 + 1);
        live(&mut m, list(&["c"]), &o, round * 10 + 2);
    }
    let answer = live(&mut m, page("c", None, span(5, 6), true), &o, 300);
    assert_eq!(opened(&answer), Some(true));
    assert_eq!(ids(&m), ["i5", "i6"]);
    assert_eq!(
        history_sends(&m.step(Event::Older("c".into()), &o, 301)),
        [Some(5)]
    );
    live(&mut m, page("c", Some(5), span(3, 4), false), &o, 302);
    assert_eq!(ids(&m), ["i3", "i4", "i5", "i6"]);
    assert_eq!(run(&mut m, &o, 1_000, 1_000_000), [(61_000, None)]);
}
#[test]
fn a_late_answer_cancels_the_retry_queued_behind_a_rename() {
    let (mut m, o, _) = cold_open("c");
    assert!(run(&mut m, &o, 0, 30_000).is_empty());
    let rename = Event::Rename {
        conv_id: "c".into(),
        title: "title".into(),
    };
    let patch = m.step(rename, &o, 30_001);
    assert!(matches!(
        patch.as_slice(),
        [Effect::Send(Envelope::ConvPatch(_))]
    ));
    assert!(m.due(31_000));
    assert!(history_sends(&m.step(Event::Tick, &o, 31_000)).is_empty());
    live(&mut m, page("c", None, span(1, 2), false), &o, 32_000);
    assert_eq!(ids(&m), ["i1", "i2"]);
    assert!(!m.due(35_000));
    assert!(m.due(35_001));
    assert!(history_sends(&m.step(Event::Tick, &o, 35_001)).is_empty());
    assert!(run(&mut m, &o, 36_000, 900_000).is_empty());
}
fn replace_session(m: &mut Machine, o: &outbox::Machine, c: &str, now: u64) -> Vec<Option<i64>> {
    m.step(Event::SessionLost, o, now);
    assert!(history_sends(&m.step(Event::SessionOpened(false), o, now + 1)).is_empty());
    history_sends(&live(m, list(&[c]), o, now + 2))
}
fn remote(c: &str, seq: i64, more: bool) -> Envelope {
    page(c, None, vec![user("remote", seq, "hi")], more)
}
fn empty(c: &str) -> Envelope {
    page(c, None, vec![], false)
}
fn owed_and_empty() -> (Machine, outbox::Machine) {
    let (mut m, o, sent) = cold_open("c");
    assert_eq!(sent, [None]);
    assert_eq!(replace_session(&mut m, &o, "c", 100), [None]);
    let answer = live(&mut m, empty("c"), &o, 200);
    assert!(history_sends(&answer).is_empty());
    assert_eq!(opened(&answer), Some(false));
    assert!(!confirmed_empty(&m));
    (m, o)
}
#[test]
fn the_last_of_many_owed_answers_is_shown_whatever_their_number() {
    for replacements in [9, 10, 40] {
        let (mut m, o, sent) = cold_open("c");
        let mut requests = sent.len();
        for round in 0..replacements {
            requests += replace_session(&mut m, &o, "c", 10 + round * 10).len();
        }
        assert_eq!(requests as u64, replacements + 1);
        for n in 0..replacements {
            live(&mut m, empty("c"), &o, 1_000 + n);
            assert!(!confirmed_empty(&m));
        }
        let answer = live(&mut m, remote("c", 1, false), &o, 2_000);
        assert_eq!(opened(&answer), Some(true));
        assert_eq!(ids(&m), ["remote"]);
        let open = m.open.as_ref().unwrap();
        assert!(!open.fresh && !open.older_more);
        assert!(run(&mut m, &o, 3_000, 1_000_000).is_empty());
        assert!(history_sends(&m.step(Event::Older("c".into()), &o, 1_000_001)).is_empty());
        assert_eq!(ids(&m), ["remote"]);
    }
}
#[test]
fn an_old_empty_answer_during_the_list_leaves_a_failed_replacement_request_retried() {
    let (mut m, o, sent) = cold_open("c");
    assert_eq!(sent, [None]);
    m.step(Event::SessionLost, &o, 2);
    assert!(history_sends(&m.step(Event::SessionOpened(false), &o, 3)).is_empty());
    assert!(history_sends(&live(&mut m, empty("c"), &o, 5)).is_empty());
    assert!(!confirmed_empty(&m));
    assert_eq!(history_sends(&live(&mut m, list(&["c"]), &o, 10)), [None]);
    assert!(history_sends(&live(&mut m, failure("c"), &o, 14)).is_empty());
    assert!(!confirmed_empty(&m));
    assert_eq!(run(&mut m, &o, 1_014, 1_014), [(1_014, None)]);
    assert!(!confirmed_empty(&m));
    live(&mut m, remote("c", 1, false), &o, 1_100);
    assert_eq!(ids(&m), ["remote"]);
    assert!(!m.open.as_ref().unwrap().fresh);
    assert!(run(&mut m, &o, 2_014, 1_000_014).is_empty());
}
#[test]
fn an_old_empty_answer_during_the_list_leaves_a_dropped_replacement_request_retried() {
    let (mut m, o, sent) = cold_open("c");
    assert_eq!(sent, [None]);
    m.step(Event::SessionLost, &o, 2);
    assert!(history_sends(&m.step(Event::SessionOpened(false), &o, 3)).is_empty());
    assert!(history_sends(&live(&mut m, empty("c"), &o, 5)).is_empty());
    assert!(!confirmed_empty(&m));
    assert_eq!(history_sends(&live(&mut m, list(&["c"]), &o, 10)), [None]);
    assert_eq!(run(&mut m, &o, 1_010, 50_010), [(31_010, None)]);
    assert!(!confirmed_empty(&m));
    live(&mut m, remote("c", 1, false), &o, 50_100);
    assert_eq!(ids(&m), ["remote"]);
    assert!(!m.open.as_ref().unwrap().fresh);
    assert_eq!(run(&mut m, &o, 51_010, 1_000_010), [(91_010, None)]);
}
#[test]
fn an_old_empty_page_after_the_new_populated_page_keeps_the_older_pages_reachable() {
    let (mut m, o, sent) = cold_open("c");
    assert_eq!(sent, [None]);
    assert_eq!(replace_session(&mut m, &o, "c", 100), [None]);
    live(&mut m, remote("c", 70, true), &o, 200);
    live(&mut m, empty("c"), &o, 300);
    assert_eq!(ids(&m), ["remote"]);
    let open = m.open.as_ref().unwrap();
    assert!(!open.fresh && open.older_more);
    assert!(run(&mut m, &o, 1_000, 1_000_000).is_empty());
    assert_eq!(
        history_sends(&m.step(Event::Older("c".into()), &o, 1_000_001)),
        [Some(70)]
    );
    live(
        &mut m,
        page("c", Some(70), span(68, 69), false),
        &o,
        1_000_002,
    );
    assert_eq!(ids(&m), ["i68", "i69", "remote"]);
    assert!(!m.open.as_ref().unwrap().older_more);
}
#[test]
fn one_request_and_one_empty_answer_confirm_an_empty_chat() {
    let (mut m, o, sent) = cold_open("c");
    assert_eq!(sent, [None]);
    assert!(!confirmed_empty(&m));
    let answer = live(&mut m, empty("c"), &o, 50);
    assert_eq!(opened(&answer), Some(true));
    assert!(history_sends(&answer).is_empty());
    assert!(confirmed_empty(&m));
    assert!(run(&mut m, &o, 1_000, 1_000_000).is_empty());
    assert!(history_sends(&m.step(Event::Older("c".into()), &o, 1_000_001)).is_empty());
}
#[test]
fn an_owed_answer_that_never_arrives_delays_the_empty_confirmation_by_one_bounded_request() {
    let (mut m, o) = owed_and_empty();
    assert!(run(&mut m, &o, 1_000, 60_000).is_empty());
    assert!(!confirmed_empty(&m));
    assert_eq!(run(&mut m, &o, 61_000, 90_000), [(61_000, None)]);
    assert!(!confirmed_empty(&m));
    let answer = live(&mut m, empty("c"), &o, 90_500);
    assert_eq!(opened(&answer), Some(true));
    assert!(confirmed_empty(&m));
    assert!(run(&mut m, &o, 91_000, 2_000_000).is_empty());
}
#[test]
fn two_owed_empty_answers_are_checked_once_more_and_then_confirm_an_empty_chat() {
    let (mut m, o) = owed_and_empty();
    assert_eq!(history_sends(&live(&mut m, empty("c"), &o, 300)), [None]);
    assert!(!confirmed_empty(&m));
    assert!(history_sends(&live(&mut m, empty("c"), &o, 400)).is_empty());
    assert!(confirmed_empty(&m));
    assert!(run(&mut m, &o, 1_000, 2_000_000).is_empty());
}
#[test]
fn a_host_that_stops_answering_gets_a_bounded_number_of_requests() {
    let (mut m, o) = owed_and_empty();
    assert_eq!(
        run(&mut m, &o, 1_000, 2_000_000),
        [
            (61_000, None),
            (92_000, None),
            (127_000, None),
            (172_000, None)
        ]
    );
    assert!(m.open.as_ref().unwrap().fresh);
    assert_eq!(
        history_sends(&m.step(Event::Older("c".into()), &o, 2_000_001)),
        [None]
    );
    assert!(history_sends(&live(&mut m, empty("c"), &o, 2_000_100)).is_empty());
    assert!(confirmed_empty(&m));
    assert!(run(&mut m, &o, 2_001_000, 4_000_000).is_empty());
}
#[test]
fn load_older_while_an_answer_may_be_owed_asks_for_the_newest_page_once() {
    let (mut m, o) = owed_and_empty();
    assert_eq!(
        history_sends(&m.step(Event::Older("c".into()), &o, 5_000)),
        [None]
    );
    assert!(history_sends(&m.step(Event::Older("c".into()), &o, 5_001)).is_empty());
    assert!(history_sends(&m.step(Event::Older("c".into()), &o, 5_002)).is_empty());
    assert!(history_sends(&live(&mut m, empty("c"), &o, 5_100)).is_empty());
    assert!(!confirmed_empty(&m));
    assert_eq!(
        history_sends(&m.step(Event::Older("c".into()), &o, 5_200)),
        [None]
    );
    assert!(history_sends(&m.step(Event::Older("c".into()), &o, 5_201)).is_empty());
    live(&mut m, remote("c", 1, false), &o, 5_300);
    assert_eq!(ids(&m), ["remote"]);
    assert!(!m.open.as_ref().unwrap().fresh);
    assert_eq!(run(&mut m, &o, 6_000, 1_000_000), [(66_000, None)]);
}
fn replied(effects: &[Effect]) -> Option<bool> {
    effects.iter().find_map(|e| match e {
        Effect::Page { replied, .. } => Some(*replied),
        _ => None,
    })
}
fn rows(c: &str, ids: &[&str], more: bool) -> Envelope {
    let items = ids.iter().zip(1..).map(|(id, n)| user(id, n, "hi"));
    page(c, None, items.collect(), more)
}
#[test]
fn an_empty_answer_from_before_a_reopen_leaves_the_reopened_request_retried() {
    let (mut m, o, sent) = cold_open("c");
    assert_eq!(sent, [None]);
    assert!(history_sends(&m.step(Event::Open(None), &o, 10)).is_empty());
    assert!(history_sends(&m.step(Event::Open(Some("c".into())), &o, 11)).is_empty());
    assert_eq!(history_sends(&live(&mut m, empty("c"), &o, 12)), [None]);
    let confirmed = confirmed_empty(&m);
    assert!(history_sends(&live(&mut m, failure("c"), &o, 13)).is_empty());
    assert_eq!(run(&mut m, &o, 1_013, 1_013), [(1_013, None)]);
    assert!(!confirmed && !confirmed_empty(&m));
    live(&mut m, remote("c", 1, false), &o, 1_100);
    assert_eq!(ids(&m), ["remote"]);
    assert!(!m.open.as_ref().unwrap().fresh);
    assert!(run(&mut m, &o, 2_013, 1_000_013).is_empty());
    assert!(history_sends(&m.step(Event::Older("c".into()), &o, 1_000_014)).is_empty());
}
#[test]
fn a_delayed_empty_answer_after_the_recheck_keeps_the_row_of_the_recheck() {
    let (mut m, o, sent) = cold_open("c");
    assert_eq!(sent, [None]);
    assert_eq!(replace_session(&mut m, &o, "c", 100), [None]);
    live(&mut m, empty("c"), &o, 200);
    let sent = run(&mut m, &o, 1_000, 61_000);
    live(&mut m, empty("c"), &o, 61_100);
    live(&mut m, remote("c", 1, false), &o, 61_200);
    assert_eq!(ids(&m), ["remote"]);
    assert!(!m.open.as_ref().unwrap().fresh);
    assert_eq!(sent, [(61_000, None)]);
    assert!(run(&mut m, &o, 62_000, 1_000_000).is_empty());
}
#[test]
fn a_duplicate_empty_answer_keeps_the_row_of_the_next_request() {
    let (mut m, o, sent) = cold_open("c");
    assert_eq!(sent, [None]);
    live(&mut m, empty("c"), &o, 1);
    assert!(confirmed_empty(&m));
    assert_eq!(replace_session(&mut m, &o, "c", 100), [None]);
    live(&mut m, empty("c"), &o, 200);
    live(&mut m, remote("c", 1, false), &o, 300);
    assert_eq!(ids(&m), ["remote"]);
    assert!(!m.open.as_ref().unwrap().fresh);
    assert!(run(&mut m, &o, 1_000, 1_000_000).is_empty());
}
#[test]
fn an_old_populated_page_leaves_a_failed_or_dropped_replacement_request_retried() {
    for failed in [true, false] {
        let (mut m, o, sent) = cold_open("c");
        assert_eq!(sent, [None]);
        assert_eq!(replace_session(&mut m, &o, "c", 100), [None]);
        let old = live(&mut m, rows("c", &["X"], false), &o, 200);
        assert_eq!(opened(&old), Some(true));
        assert_eq!(ids(&m), ["X"]);
        if failed {
            assert!(history_sends(&live(&mut m, failure("c"), &o, 300)).is_empty());
        }
        let sent = run(&mut m, &o, 1_000, 61_000);
        live(&mut m, rows("c", &["X", "Y"], false), &o, 61_100);
        assert_eq!(ids(&m), ["X", "Y"]);
        assert_eq!(sent, [(61_000, None)]);
        assert!(run(&mut m, &o, 62_000, 1_000_000).is_empty());
    }
}
#[test]
fn a_stale_page_below_the_shown_rows_keeps_the_gap_and_its_cursor() {
    let (mut m, o, sent) = cold_open("c");
    assert_eq!(sent, [None]);
    assert_eq!(replace_session(&mut m, &o, "c", 2_000), [None]);
    let new = live(&mut m, page("c", None, span(3, 62), true), &o, 3_000);
    assert_eq!(replied(&new), Some(true));
    let stale = live(&mut m, page("c", None, span(1, 1), false), &o, 4_000);
    assert_eq!(
        history_sends(&m.step(Event::Older("c".into()), &o, 4_001)),
        [Some(3)]
    );
    assert_eq!(replied(&stale), Some(false));
    assert!(m.open.as_ref().unwrap().older_more);
    let older = vec![item("i1", Some(1)), user("u2", 2, "hi")];
    live(&mut m, page("c", Some(3), older, false), &o, 4_002);
    assert_eq!(ids(&m)[..3], ["i1", "u2", "i3"]);
    assert_eq!(ids(&m).len(), 62);
    assert!(!m.open.as_ref().unwrap().older_more);
    assert!(run(&mut m, &o, 5_000, 1_000_000).is_empty());
}
#[test]
fn a_catch_up_answer_delivered_after_its_local_expiry_is_shown() {
    let (mut m, o, sent) = cold_open("c");
    assert_eq!(sent, [None]);
    live(&mut m, rows("c", &["old"], false), &o, 1);
    assert_eq!(replace_session(&mut m, &o, "c", 10), [None]);
    live(&mut m, rows("c", &["old", "new"], false), &o, 60_013);
    assert_eq!(ids(&m), ["old", "new"]);
    assert!(run(&mut m, &o, 61_000, 1_000_000).is_empty());
}
#[test]
fn an_empty_answer_delivered_after_its_local_expiry_is_checked_once_and_confirmed() {
    let (mut m, o, sent) = cold_open("c");
    assert_eq!(sent, [None]);
    assert_eq!(history_sends(&live(&mut m, empty("c"), &o, 60_013)), [None]);
    assert!(!confirmed_empty(&m));
    assert!(history_sends(&live(&mut m, empty("c"), &o, 60_100)).is_empty());
    assert!(confirmed_empty(&m));
    assert!(run(&mut m, &o, 61_000, 1_000_000).is_empty());
}
#[test]
fn load_older_on_shown_rows_while_an_answer_may_be_owed_asks_for_the_newest_page_once() {
    let (mut m, o, sent) = cold_open("c");
    assert_eq!(sent, [None]);
    assert_eq!(replace_session(&mut m, &o, "c", 100), [None]);
    assert!(!m.retry(150));
    live(&mut m, rows("c", &["X"], false), &o, 200);
    assert!(m.retry(250));
    assert_eq!(
        history_sends(&m.step(Event::Older("c".into()), &o, 250)),
        [None]
    );
    assert!(!m.retry(251));
    assert!(history_sends(&m.step(Event::Older("c".into()), &o, 251)).is_empty());
    live(&mut m, rows("c", &["X", "Y"], false), &o, 260);
    assert_eq!(ids(&m), ["X", "Y"]);
    assert_eq!(run(&mut m, &o, 1_000, 100_000), [(61_000, None)]);
    live(&mut m, rows("c", &["X", "Y"], false), &o, 100_100);
    assert!(run(&mut m, &o, 101_000, 1_000_000).is_empty());
    assert!(!m.retry(1_000_001));
    assert!(history_sends(&m.step(Event::Older("c".into()), &o, 1_000_001)).is_empty());
}

fn sent_history(effects: Vec<Effect>) -> History {
    let mut pages = effects.into_iter().filter_map(|e| match e {
        Effect::Send(Envelope::History(h)) => Some(h),
        _ => None,
    });
    let request = pages.next().expect("history request");
    assert!(pages.next().is_none());
    assert_eq!(
        yorozu_core::frame::unb64(request.request_id.as_ref().unwrap())
            .unwrap()
            .len(),
        16
    );
    request
}

fn matched_list(m: &mut Machine, o: &outbox::Machine, now: u64) -> History {
    sent_history(live(m, list(&["c"]), o, now))
}

fn matched_open() -> (Machine, outbox::Machine, History) {
    let mut m = Machine::default();
    let o = outbox::Machine::default();
    m.step(Event::Open(Some("c".into())), &o, 0);
    m.step(Event::SessionOpened(true), &o, 0);
    let request = matched_list(&mut m, &o, 0);
    (m, o, request)
}

fn answer(request: &History, items: Vec<Item>, more: bool) -> Envelope {
    Envelope::History(History {
        items: Some(items),
        more,
        ..request.clone()
    })
}

fn rejected(request: &History) -> Envelope {
    let Envelope::Error(error) = failure("c") else {
        unreachable!()
    };
    Envelope::HistoryError {
        request_id: request.request_id.clone().unwrap(),
        error,
    }
}

#[test]
fn matched_duplicate_empty_then_error_retries_the_replacement() {
    let (mut m, o, a) = matched_open();
    live(&mut m, answer(&a, vec![], false), &o, 101);
    assert!(confirmed_empty(&m));
    m.step(Event::SessionLost, &o, 102);
    m.step(Event::SessionOpened(true), &o, 103);
    let b = matched_list(&mut m, &o, 103);
    assert_ne!(a.request_id, b.request_id);
    assert!(live(&mut m, answer(&a, vec![], false), &o, 110).is_empty());
    assert!(live(&mut m, empty("c"), &o, 110).is_empty());
    let mut wrong_page = b.clone();
    wrong_page.before = Some(3);
    assert!(live(&mut m, answer(&wrong_page, span(1, 2), true), &o, 110).is_empty());
    let mut wrong_error = rejected(&b);
    if let Envelope::HistoryError { error, .. } = &mut wrong_error {
        error.conv_id = Some("other".into());
    }
    live(&mut m, wrong_error, &o, 110);
    assert!(live(&mut m, failure("c"), &o, 111).is_empty());
    assert!(live(&mut m, rejected(&a), &o, 112).is_empty());
    assert!(!m.retry(113));
    live(&mut m, rejected(&b), &o, 114);
    let retry = sent_history(m.step(Event::Tick, &o, 1114));
    assert_ne!(retry.request_id, b.request_id);
    live(&mut m, answer(&retry, span(1, 2), false), &o, 1115);
    assert_eq!(ids(&m), ["i1", "i2"]);
}

#[test]
fn matched_page_during_list_then_error_allows_manual_retry_on_shown_rows() {
    let (mut m, o, seed) = matched_open();
    live(&mut m, answer(&seed, span(1, 1), false), &o, 101);
    m.step(Event::SessionOpened(true), &o, 102);
    let a = matched_list(&mut m, &o, 102);
    m.step(Event::SessionOpened(true), &o, 103);
    assert!(live(&mut m, answer(&a, span(2, 2), true), &o, 104).is_empty());
    let mut b = matched_list(&mut m, &o, 105);
    let mut now = 110;
    for delay in [1000, 5000, 15000] {
        live(&mut m, rejected(&b), &o, now);
        now += delay;
        let next = sent_history(m.step(Event::Tick, &o, now));
        assert_ne!(next.request_id, b.request_id);
        b = next;
    }
    live(&mut m, rejected(&b), &o, now);
    assert_eq!(ids(&m), ["i1"]);
    assert!(!m.open.as_ref().unwrap().fresh && m.retry(now));
    let retry = sent_history(m.step(Event::Older("c".into()), &o, now));
    assert!(retry.before.is_none() && !m.retry(now));
    live(&mut m, answer(&retry, span(1, 2), false), &o, now);
    assert!(!m.retry(now) && !m.due(now + 100_000));
}

#[test]
fn matched_superseded_page_never_sends_before_three() {
    let (mut m, o, a) = matched_open();
    m.step(Event::SessionOpened(true), &o, 102);
    let b = matched_list(&mut m, &o, 102);
    assert!(live(&mut m, answer(&a, span(3, 62), true), &o, 200).is_empty());
    assert!(m.step(Event::Older("c".into()), &o, 201).is_empty());
    live(&mut m, answer(&b, span(64, 123), true), &o, 202);
    let older = sent_history(m.step(Event::Older("c".into()), &o, 204));
    assert_eq!(older.before, Some(64));
    live(&mut m, answer(&older, span(4, 63), true), &o, 205);
    assert!(ids(&m).contains(&"i63"));
}

#[test]
fn matched_older_floor_crosses_overlapping_cached_rows_to_fill_the_gap() {
    let (mut m, o, a) = matched_open();
    live(&mut m, answer(&a, span(1, 1), false), &o, 101);
    m.step(Event::SessionOpened(true), &o, 102);
    let b = matched_list(&mut m, &o, 102);
    live(&mut m, answer(&b, span(3, 62), true), &o, 103);
    m.step(Event::SessionOpened(true), &o, 202);
    let c = matched_list(&mut m, &o, 202);
    live(&mut m, answer(&c, span(63, 122), true), &o, 300);
    assert!(live(&mut m, answer(&b, span(3, 62), true), &o, 400).is_empty());
    assert!(live(&mut m, answer(&a, span(1, 1), false), &o, 500).is_empty());
    let older = sent_history(m.step(Event::Older("c".into()), &o, 501));
    assert_eq!(older.before, Some(63));
    live(&mut m, answer(&older, span(3, 62), true), &o, 502);
    let gap = sent_history(m.step(Event::Older("c".into()), &o, 503));
    assert_eq!(gap.before, Some(3));
    live(&mut m, answer(&gap, span(1, 2), false), &o, 504);
    assert_eq!(ids(&m).len(), 122);
}

#[test]
fn matched_nine_obsolete_empties_leave_the_tenth_request_and_older_more_intact() {
    let (mut m, o, mut current) = matched_open();
    let mut obsolete = vec![];
    for _ in 0..9 {
        obsolete.push(current);
        m.step(Event::SessionOpened(true), &o, 100);
        current = matched_list(&mut m, &o, 100);
        assert!(obsolete.iter().all(|h| h.request_id != current.request_id));
    }
    for old in &obsolete {
        assert!(live(&mut m, answer(old, vec![], false), &o, 110).is_empty());
        assert!(m.open.as_ref().unwrap().fresh);
    }
    live(&mut m, answer(&current, span(70, 71), true), &o, 111);
    assert!(live(&mut m, answer(&obsolete[0], vec![], false), &o, 112).is_empty());
    let older = sent_history(m.step(Event::Older("c".into()), &o, 1114));
    assert_eq!(older.before, Some(70));
}

#[test]
fn matched_obsolete_empty_cannot_confirm_a_failed_replacement() {
    let (mut m, o, old) = matched_open();
    m.step(Event::SessionOpened(true), &o, 110);
    assert!(live(&mut m, answer(&old, vec![], false), &o, 111).is_empty());
    let current = matched_list(&mut m, &o, 111);
    live(&mut m, rejected(&current), &o, 112);
    assert!(m.open.as_ref().unwrap().fresh && m.retry(112));
    let retry = sent_history(m.step(Event::Tick, &o, 1112));
    live(&mut m, answer(&retry, vec![], false), &o, 1113);
    assert!(confirmed_empty(&m));
}

#[test]
fn legacy_owed_answers_survive_an_intervening_matched_session() {
    let (mut m, o, _) = cold_open("c");
    m.step(Event::SessionOpened(true), &o, 100);
    let tagged = matched_list(&mut m, &o, 100);
    live(&mut m, answer(&tagged, vec![], false), &o, 101);
    assert!(confirmed_empty(&m) && !m.retry(101));
    assert!(run(&mut m, &o, 102, 500).is_empty());
    assert_eq!(replace_session(&mut m, &o, "c", 600), [None]);
    live(&mut m, empty("c"), &o, 700);
    assert!(!confirmed_empty(&m));
    live(&mut m, remote("c", 1, false), &o, 800);
    assert_eq!(ids(&m), ["remote"]);
}

#[test]
fn ambiguous_history_ids_do_not_swap_cards_on_identical_replies() {
    for reverse in [false, true] {
        let (mut m, o) = opened_machine();
        request(&mut m, &o);
        reply(&mut m, &o, "live-one", "Done", "first card");
        reply(&mut m, &o, "live-two", "Done", "second card");
        let mut rows = vec![
            agent("history-one", 4, "Done", None),
            agent("history-two", 5, "Done", None),
        ];
        for row in &mut rows {
            row.ts = 77;
        }
        if reverse {
            rows.reverse();
        }
        refresh(&mut m, &o, rows);
        assert_eq!(row(&m, "live-one")[0].presentation, text_card("first card"));
        assert_eq!(
            row(&m, "live-two")[0].presentation,
            text_card("second card")
        );
        assert!(row(&m, "history-one")[0].presentation.is_none());
        assert!(row(&m, "history-two")[0].presentation.is_none());
        assert_eq!(copies(&m, "first card"), 1);
        assert_eq!(copies(&m, "second card"), 1);
    }
}

#[test]
fn pending_senders_change_without_claiming_an_existing_thread() {
    let mut m = Machine::default();
    let o = outbox::Machine::default();
    m.step(Event::SessionOpened(false), &o, 0);
    live(&mut m, list(&["legacy"]), &o, 1);
    m.step(Event::SessionOpened(false), &o, 2);
    m.step(Event::New("new".into()), &o, 2);
    for id in ["one", "two"] {
        m.current_device = Some((id.into(), Some(id.into())));
        for conv_id in ["new", "legacy"] {
            m.step(
                Event::Outgoing(Message {
                    conv_id: conv_id.into(),
                    message_id: id.into(),
                    text: "Text".into(),
                    attachments: None,
                    reply_to: None,
                }),
                &o,
                3,
            );
            assert_eq!(
                m.items(conv_id).last().unwrap().sender_device_id.as_deref(),
                Some(id)
            );
        }
    }
    let origin = |id: &str| {
        m.list
            .iter()
            .find(|c| c.conv_id == id)
            .unwrap()
            .origin_device_id
            .as_deref()
    };
    assert_eq!(origin("new"), Some("one"));
    assert_eq!(origin("legacy"), None);
}
