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
        updated_at: 1,
        title: None,
        archived: false,
        deleted: false,
    }
}
fn online(rows: Vec<Conversation>) -> (Machine, outbox::Machine) {
    let mut m = Machine::default();
    let o = outbox::Machine::default();
    m.step(Event::SessionOpened, &o, 0);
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

#[test]
fn rename_sends_one_patch_and_shows_the_title_until_the_host_answers() {
    let (mut m, o) = online(vec![conv(A)]);
    let effects = m.step(rename(A, "\u{feff} Trip plan "), &o, 1);
    assert_eq!(
        sent(&effects),
        vec![patch(json!({"convId":A,"title":"Trip plan"}))]
    );
    assert!(effects.iter().any(|e| matches!(e, Effect::Listed)));
    assert_eq!(m.list[0].title.as_deref(), Some("Trip plan"));
    assert!(sent(&m.step(rename(A, "Trip plan"), &o, 2)).is_empty());

    m.step(update(A, Some("Trip plan")), &o, 3);
    let effects = m.step(rename(A, "  "), &o, 4);
    assert_eq!(sent(&effects), vec![patch(json!({"convId":A,"title":""}))]);
    assert_eq!(m.list[0].title.as_deref(), Some("Trip plan"));
    m.step(update(A, None), &o, 5);
    assert_eq!(m.list[0].title, None);
    assert!(sent(&m.step(rename(A, ""), &o, 6)).is_empty());
}

#[test]
fn rename_needs_a_session_and_a_conversation_the_host_knows() {
    let (mut m, o) = online(vec![conv(A)]);
    m.step(Event::New(B.into()), &o, 1);
    assert!(!m.hosted(B));
    assert!(sent(&m.step(rename(B, "Local"), &o, 2)).is_empty());
    assert_eq!(m.list.iter().find(|c| c.conv_id == B).unwrap().title, None);
    m.step(Event::SessionLost, &o, 3);
    assert!(sent(&m.step(rename(A, "Offline"), &o, 4)).is_empty());
    assert_eq!(m.list.iter().find(|c| c.conv_id == A).unwrap().title, None);
}

#[test]
fn a_failed_rename_is_reported_and_the_list_is_fetched_again() {
    let (mut m, o) = online(vec![conv(A), conv(B)]);
    m.step(rename(A, "Trip"), &o, 1);
    m.step(Event::Open(Some(B.into())), &o, 2);
    let failure = Envelope::decode(
        format!(
            r#"{{"kind":"error","data":{{"code":"internal","message":"disk","convId":"{A}"}}}}"#
        )
        .as_bytes(),
    )
    .unwrap();
    let effects = m.step(Event::Live(failure), &o, 3);
    assert!(effects
        .iter()
        .any(|e| matches!(e, Effect::Notice(t) if *t == RENAME_FAILED)));
    assert!(sent(&effects).is_empty());
    let mut item = Item::live("agent", A, "kept", 1);
    item.seq = Some(1);
    let page = Envelope::History(History {
        conv_id: B.into(),
        before: None,
        items: Some(vec![item]),
        more: false,
    });
    let effects = m.step(Event::Live(page), &o, 4);
    assert_eq!(m.open.as_ref().unwrap().items.len(), 1);
    assert_eq!(sent(&effects), vec![json!({"kind":"conv_list","data":{}})]);
    let effects = m.step(
        Event::Live(Envelope::ConvList(ConvList {
            conversations: Some(vec![conv(A), conv(B)]),
            raw: 2,
        })),
        &o,
        5,
    );
    assert!(effects.iter().any(|e| matches!(e, Effect::Listed)));
    assert_eq!(m.list.iter().find(|c| c.conv_id == A).unwrap().title, None);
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
    assert!(!m.due(30_000));
}
