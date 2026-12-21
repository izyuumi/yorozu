use serde_json::{json, Value};
use yorozu_core::{
    events::{ConvList, Envelope, History},
    model::{Conversation, Item},
    outbox,
    patch::{clip_title, ConvPatch},
    sync::{Effect, Event, Machine, RENAME_FAILED},
};

const A: &str = "00000000-0000-4000-8000-00000000000a";
const B: &str = "00000000-0000-4000-8000-00000000000b";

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
fn online(rows: Vec<Conversation>) -> (Machine, outbox::Machine) {
    let mut m = Machine::default();
    let o = outbox::Machine::default();
    m.step(Event::SessionOpened(false), &o, 0);
    m.step(
        Event::Live(Envelope::ConvList(ConvList {
            raw: rows.len(),
            conversations: Some(rows),
        })),
        &o,
        0,
    );
    (m, o)
}
fn rename(id: &str, title: &str) -> Event {
    Event::Rename {
        conv_id: id.into(),
        title: title.into(),
    }
}
fn sent(effects: &[Effect]) -> Vec<Value> {
    effects
        .iter()
        .filter_map(|e| match e {
            Effect::Send(e) => Some(serde_json::to_value(e).unwrap()),
            _ => None,
        })
        .collect()
}
fn patch(data: Value) -> Value {
    json!({"kind":"conv_patch","data":data})
}
fn update(id: &str, title: Option<&str>) -> Event {
    let mut c = conv(id);
    c.title = title.map(Into::into);
    Event::Live(Envelope::ConvUpdate(c))
}

#[test]
fn swift_encoded_rename_vectors_decode_and_round_trip() {
    let lines = include_str!("fixtures/conv_patch.jsonl");
    let want = [
        ConvPatch::rename(A, "Trip"),
        ConvPatch::rename(A, ""),
        ConvPatch::rename(A, "Café 旅行"),
    ];
    for (line, want) in lines.lines().zip(want) {
        let want = Envelope::ConvPatch(want);
        assert_eq!(Envelope::decode(line.as_bytes()), Some(want.clone()));
        let line: Value = serde_json::from_str(line).unwrap();
        assert_eq!(serde_json::to_value(&want).unwrap(), line);
    }
    assert_eq!(
        Envelope::decode(br#"{"kind":"conv_patch","data":{"convId":"nope","title":"x"}}"#),
        None
    );
}

#[test]
fn titles_are_trimmed_and_clipped_like_the_host() {
    assert_eq!(clip_title("\u{feff}  Trip \u{3000}"), "Trip");
    assert_eq!(clip_title("\u{85}Trip"), "\u{85}Trip");
    let long = "a".repeat(59) + "é";
    assert_eq!(clip_title(&format!("  {long} more  ")), long);
    let spaced = "a".repeat(59) + " b";
    assert_eq!(clip_title(&spaced), "a".repeat(59));
    assert_eq!(clip_title(&"😀".repeat(70)).chars().count(), 60);
    assert_eq!(clip_title(" \n\t "), "");
}

fn failed(id: &str) -> Event {
    Event::Live(
        Envelope::decode(
            format!(
                r#"{{"kind":"error","data":{{"code":"internal","message":"disk","convId":"{id}"}}}}"#
            )
            .as_bytes(),
        )
        .unwrap(),
    )
}
fn noticed(effects: &[Effect]) -> bool {
    effects
        .iter()
        .any(|e| matches!(e, Effect::Notice(t) if *t == RENAME_FAILED))
}

#[test]
fn rename_sends_one_patch_and_shows_the_host_title() {
    let (mut m, o) = online(vec![conv(A)]);
    let effects = m.step(rename(A, "\u{feff} Trip plan "), &o, 1);
    assert_eq!(
        sent(&effects),
        vec![patch(json!({"convId":A,"title":"Trip plan"}))]
    );
    assert_eq!(m.list[0].title, None);
    m.step(update(A, Some("Trip plan")), &o, 2);
    assert_eq!(m.list[0].title.as_deref(), Some("Trip plan"));
    assert!(sent(&m.step(rename(A, "Trip plan"), &o, 3)).is_empty());

    let effects = m.step(rename(A, "  "), &o, 4);
    assert_eq!(sent(&effects), vec![patch(json!({"convId":A,"title":""}))]);
    assert_eq!(m.list[0].title.as_deref(), Some("Trip plan"));
    m.step(update(A, None), &o, 5);
    assert_eq!(m.list[0].title, None);
    assert!(sent(&m.step(rename(A, ""), &o, 6)).is_empty());
}

#[test]
fn a_silent_host_leaves_the_confirmed_title_and_a_retry_is_sent() {
    let (mut m, o) = online(vec![conv(A)]);
    assert_eq!(sent(&m.step(rename(A, "Trip"), &o, 1)).len(), 1);
    assert_eq!(m.list[0].title, None);
    assert!(m.due(5_001));
    let effects = m.step(Event::Tick, &o, 5_001);
    assert!(!noticed(&effects));
    assert_eq!(m.list[0].title, None);
    assert_eq!(
        sent(&m.step(rename(A, "Trip"), &o, 5_002)),
        vec![patch(json!({"convId":A,"title":"Trip"}))]
    );
}

#[test]
fn clearing_then_restoring_a_title_sends_both_in_order() {
    let mut trip = conv(A);
    trip.title = Some("Trip".into());
    let (mut m, o) = online(vec![trip]);
    assert_eq!(
        sent(&m.step(rename(A, ""), &o, 1)),
        vec![patch(json!({"convId":A,"title":""}))]
    );
    assert!(sent(&m.step(rename(A, "Trip"), &o, 2)).is_empty());
    let effects = m.step(update(A, None), &o, 3);
    assert_eq!(
        sent(&effects),
        vec![patch(json!({"convId":A,"title":"Trip"}))]
    );
    m.step(update(A, Some("Trip")), &o, 4);
    assert_eq!(m.list[0].title.as_deref(), Some("Trip"));
}

#[test]
fn restoring_the_confirmed_title_after_a_timed_out_clear_sends_the_restore() {
    let mut trip = conv(A);
    trip.title = Some("Trip".into());
    let (mut m, o) = online(vec![trip]);
    assert_eq!(
        sent(&m.step(rename(A, ""), &o, 1)),
        vec![patch(json!({"convId":A,"title":""}))]
    );
    m.step(Event::Tick, &o, 5_001);
    assert_eq!(
        sent(&m.step(rename(A, "Trip"), &o, 5_002)),
        vec![patch(json!({"convId":A,"title":"Trip"}))]
    );
    m.step(update(A, None), &o, 5_003);
    m.step(update(A, Some("Trip")), &o, 5_004);
    assert_eq!(m.list[0].title.as_deref(), Some("Trip"));
}

const B1: &str = "00000000-0000-4000-8000-0000000000b1";

fn page(id: &str, items: Vec<Item>) -> Event {
    Event::Live(Envelope::History(History {
        request_id: None,
        conv_id: id.into(),
        before: None,
        items: Some(items),
        more: false,
    }))
}

fn stranded() -> (Machine, outbox::Machine) {
    let (mut m, mut o) = online(vec![conv(A)]);
    assert!(sent(&m.step(rename(B, "Fresh"), &o, 1)).is_empty());
    m.step(Event::New(B.into()), &o, 2);
    assert!(!m.hosted(B));
    assert!(sent(&m.step(rename(B, "Local"), &o, 3)).is_empty());
    assert!(sent(&m.step(page(B, vec![]), &o, 4)).is_empty());
    assert!(!m.hosted(B));
    assert!(m.list.iter().any(|c| c.conv_id == B));

    o.step(outbox::Event::SessionOpened);
    o.step(outbox::Event::Send(yorozu_core::events::Message {
        conv_id: B.into(),
        message_id: B1.into(),
        text: "/login".into(),
        attachments: None,
        reply_to: None,
    }));
    o.step(outbox::Event::Delivered(yorozu_core::events::MessageRef {
        conv_id: B.into(),
        message_id: B1.into(),
    }));
    assert!(o
        .rows
        .iter()
        .any(|r| r.message.message_id == B1 && r.mark == outbox::Mark::Delivered));
    let error = yorozu_core::events::ChatError {
        conv_id: Some(B.into()),
        message_id: Some(B1.into()),
        code: "run_failed".into(),
        message: "failed".into(),
        provider: None,
        reason: None,
    };
    o.step(outbox::Event::Error(error.clone()));
    m.step(Event::Live(Envelope::MessageError(error)), &o, 5);
    let reply = Envelope::Reply(yorozu_core::events::Reply {
        conv_id: B.into(),
        message_id: "00000000-0000-4000-8000-0000000000b2".into(),
        text: "no".into(),
        ts: 6,
        presentation: None,
        attachments: None,
    });
    m.step(Event::Live(reply), &o, 6);
    assert!(!m.hosted(B));
    assert!(sent(&m.step(rename(B, "Local"), &o, 7)).is_empty());
    assert!(m.erased.is_empty());
    assert!(m.list.iter().any(|c| c.conv_id == B));
    assert!(o.rows.iter().any(|r| r.message.message_id == B1));
    (m, o)
}

#[test]
fn only_a_chat_the_host_has_can_be_renamed_so_a_new_draft_survives() {
    let (mut m, o) = stranded();
    m.step(Event::SessionOpened(false), &o, 8);
    m.step(
        Event::Live(Envelope::ConvList(ConvList {
            raw: 2,
            conversations: Some(vec![conv(A), conv(B)]),
        })),
        &o,
        8,
    );
    assert!(m.hosted(B));
    assert!(sent(&m.step(rename(B, "Listed"), &o, 9)).is_empty());
    assert_eq!(
        sent(&m.step(page(B, vec![]), &o, 10)),
        vec![patch(json!({"convId":B,"title":"Listed"}))]
    );

    let (mut m, o) = stranded();
    m.step(update(B, None), &o, 8);
    assert!(m.hosted(B));
    assert_eq!(
        sent(&m.step(rename(B, "Live"), &o, 9)),
        vec![patch(json!({"convId":B,"title":"Live"}))]
    );

    let (mut m, o) = stranded();
    m.step(Event::Open(Some(A.into())), &o, 8);
    m.step(page(A, vec![]), &o, 9);
    m.step(Event::Open(Some(B.into())), &o, 10);
    let mut item = Item::live("agent", B1, "kept", 1);
    item.seq = Some(1);
    m.step(page(B, vec![item]), &o, 11);
    assert!(m.hosted(B));
    assert_eq!(
        sent(&m.step(rename(B, "Paged"), &o, 12)),
        vec![patch(json!({"convId":B,"title":"Paged"}))]
    );
    m.step(Event::SessionLost, &o, 13);
    assert!(sent(&m.step(rename(A, "Offline"), &o, 14)).is_empty());
}

#[test]
fn a_reconnect_forgets_chats_the_new_host_does_not_list() {
    let (mut m, mut o) = online(vec![conv(A), conv(B)]);
    m.step(Event::Open(Some(A.into())), &o, 1);
    m.step(page(A, vec![]), &o, 2);
    assert!(m.hosted(A));
    o.step(outbox::Event::SessionOpened);
    o.step(outbox::Event::Send(yorozu_core::events::Message {
        conv_id: A.into(),
        message_id: B1.into(),
        text: "follow-up".into(),
        attachments: None,
        reply_to: None,
    }));
    assert!(o.pending(A, None));

    m.step(Event::SessionLost, &o, 3);
    m.step(Event::SessionOpened(false), &o, 4);
    m.step(
        Event::Live(Envelope::ConvList(ConvList {
            raw: 1,
            conversations: Some(vec![conv(B)]),
        })),
        &o,
        5,
    );
    m.step(page(A, vec![]), &o, 6);
    assert!(!m.hosted(A));
    assert!(sent(&m.step(rename(A, "Gone"), &o, 7)).is_empty());
    assert!(m.erased.is_empty());
    assert!(m.list.iter().any(|c| c.conv_id == A));
    assert!(o.rows.iter().any(|r| r.message.message_id == B1));
}

#[test]
fn a_late_rename_error_spares_the_history_page_in_flight() {
    let (mut m, o) = online(vec![conv(A)]);
    m.step(rename(A, "Trip"), &o, 1);
    assert!(sent(&m.step(Event::Open(Some(A.into())), &o, 2)).is_empty());
    let effects = m.step(Event::Tick, &o, 5_001);
    assert_eq!(
        sent(&effects),
        vec![json!({"kind":"history","data":{"convId":A}})]
    );
    m.step(update(A, Some("Pinned elsewhere")), &o, 5_002);
    let effects = m.step(failed(A), &o, 5_003);
    assert!(noticed(&effects));
    assert!(m.due(35_001));
    let mut item = Item::live("agent", A, "kept", 1);
    item.seq = Some(1);
    let page = Envelope::History(History {
        request_id: None,
        conv_id: A.into(),
        before: None,
        items: Some(vec![item]),
        more: false,
    });
    m.step(Event::Live(page), &o, 5_004);
    assert_eq!(m.open.as_ref().unwrap().items.len(), 1);
    assert_eq!(m.list[0].title.as_deref(), Some("Pinned elsewhere"));
    assert!(!m.due(35_001));
}

#[test]
fn a_confirmed_rename_leaves_a_later_error_to_the_history_request() {
    let (mut m, o) = online(vec![conv(A)]);
    m.step(rename(A, "Trip"), &o, 1);
    m.step(Event::Open(Some(A.into())), &o, 2);
    m.step(Event::Tick, &o, 5_001);
    m.step(update(A, Some("Trip")), &o, 5_002);
    let effects = m.step(failed(A), &o, 5_003);
    assert!(!noticed(&effects));
    assert!(!m.due(6_002));
    assert_eq!(
        sent(&m.step(Event::Tick, &o, 6_003)),
        vec![json!({"kind":"history","data":{"convId":A}})]
    );
    assert_eq!(m.list[0].title.as_deref(), Some("Trip"));
}

#[test]
fn a_rename_lost_with_the_session_is_reported() {
    let (mut m, o) = online(vec![conv(A)]);
    m.step(rename(A, "Trip"), &o, 1);
    assert!(noticed(&m.step(Event::SessionLost, &o, 2)));
    assert!(!noticed(&m.step(Event::SessionOpened(false), &o, 3)));
}

#[test]
fn a_failed_rename_keeps_the_history_that_follows_it() {
    let (mut m, o) = online(vec![conv(A)]);
    m.step(rename(A, "Trip"), &o, 1);
    assert!(sent(&m.step(Event::Open(Some(A.into())), &o, 2)).is_empty());
    let effects = m.step(failed(A), &o, 3);
    assert!(noticed(&effects));
    assert_eq!(
        sent(&effects),
        vec![json!({"kind":"history","data":{"convId":A}})]
    );
    let mut item = Item::live("agent", A, "kept", 1);
    item.seq = Some(1);
    let page = Envelope::History(History {
        request_id: None,
        conv_id: A.into(),
        before: None,
        items: Some(vec![item]),
        more: false,
    });
    m.step(Event::Live(page), &o, 4);
    assert_eq!(m.open.as_ref().unwrap().items.len(), 1);
    assert_eq!(m.list[0].title, None);
}

#[test]
fn a_history_error_for_the_open_conversation_still_releases_the_queue() {
    let (mut m, o) = online(vec![conv(A)]);
    m.step(Event::Open(Some(A.into())), &o, 1);
    let failure = Envelope::decode(
        format!(r#"{{"kind":"error","data":{{"code":"internal","message":"x","convId":"{A}"}}}}"#)
            .as_bytes(),
    )
    .unwrap();
    let effects = m.step(Event::Live(failure), &o, 2);
    assert!(!effects.iter().any(|e| matches!(e, Effect::Notice(_))));
    assert!(!m.due(1_001));
    assert_eq!(
        sent(&m.step(Event::Tick, &o, 1_002)),
        vec![json!({"kind":"history","data":{"convId":A}})]
    );
}

#[test]
fn erase_waits_for_the_host_and_can_be_retried_after_refusal() {
    let (mut m, o) = online(vec![conv(A)]);
    let erase = || Event::Erase(A.into());
    assert!(sent(&m.step(Event::Erase(B.into()), &o, 1)).is_empty());
    let expected = vec![patch(json!({"convId":A,"deleted":true}))];
    assert_eq!(sent(&m.step(erase(), &o, 2)), expected);
    assert!(sent(&m.step(erase(), &o, 3)).is_empty());
    assert!(m
        .step(failed(A), &o, 4)
        .iter()
        .any(|effect| matches!(effect, Effect::Notice(_))));
    assert!(m.hosted(A));
    assert_eq!(sent(&m.step(erase(), &o, 5)), expected);
    let deleted = Conversation {
        deleted: true,
        ..conv(A)
    };
    let effects = m.step(Event::Live(Envelope::ConvUpdate(deleted)), &o, 6);
    assert!(effects
        .iter()
        .any(|effect| matches!(effect, Effect::Erased(id) if id == A)));
    assert!(!m.hosted(A));
}

#[test]
fn section_set_and_clear_are_distinct_from_rename_and_sync_as_full_state() {
    let (mut m, o) = online(vec![conv(A)]);
    for (input, expected) in [(" Work ", Some("Work")), ("  ", None)] {
        let effects = m.step(
            Event::Section {
                conv_id: A.into(),
                section: input.into(),
            },
            &o,
            1,
        );
        let want = patch(json!({"convId": A, "section": expected}));
        assert_eq!(sent(&effects), vec![want.clone()]);
        let decoded = Envelope::decode(&serde_json::to_vec(&want).unwrap()).unwrap();
        assert_eq!(serde_json::to_value(decoded).unwrap(), want);
        let update = json!({"kind":"conv_update", "data": {"convId": A, "section": expected, "originDeviceId":"one", "originDeviceName":"Phone"}});
        m.step(
            Event::Live(Envelope::decode(&serde_json::to_vec(&update).unwrap()).unwrap()),
            &o,
            2,
        );
        assert_eq!(m.list[0].section.as_deref(), expected);
        assert_eq!(m.list[0].origin_device_id.as_deref(), Some("one"));
    }
}
