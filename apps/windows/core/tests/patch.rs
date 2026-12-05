use serde_json::{json, Value};
use yorozu_core::{
    events::{ConvList, Envelope, History},
    model::{Conversation, Item},
    outbox,
    patch::ConvPatch,
    search,
    sync::{Effect, Event, Machine},
};

const A: &str = "00000000-0000-4000-8000-00000000000a";
const B: &str = "00000000-0000-4000-8000-00000000000b";

fn conv(id: &str, archived: bool) -> Conversation {
    Conversation {
        conv_id: id.into(),
        updated_at: 1,
        title: None,
        archived,
        deleted: false,
    }
}
fn online(list: Vec<Conversation>) -> (Machine, outbox::Machine) {
    let mut m = Machine::default();
    let o = outbox::Machine::default();
    m.step(Event::SessionOpened, &o, 0);
    let raw = list.len();
    let rows = Some(list);
    let answer = Envelope::ConvList(ConvList {
        conversations: rows,
        raw,
    });
    m.step(Event::Live(answer), &o, 0);
    (m, o)
}
fn sent(effects: Vec<Effect>) -> Vec<Value> {
    let mut out = vec![];
    for effect in effects {
        if let Effect::Send(e @ Envelope::ConvPatch(_)) = effect {
            out.push(serde_json::to_value(e).unwrap());
        }
    }
    out
}
fn decode(value: &Value) -> Option<Envelope> {
    Envelope::decode(&serde_json::to_vec(value).unwrap())
}
fn wire(data: Value) -> Value {
    json!({"kind": "conv_patch", "data": data})
}

#[test]
fn conv_patch_encodes_as_the_swift_client_and_plugin_expect() {
    let cases = [
        (
            ConvPatch::rename(A, " Trip \n"),
            json!({"convId": A, "title": "Trip"}),
        ),
        (ConvPatch::rename(A, " "), json!({"convId": A, "title": ""})),
        (
            ConvPatch::archive(A, true),
            json!({"convId": A, "archived": true}),
        ),
        (
            ConvPatch::archive(A, false),
            json!({"convId": A, "archived": false}),
        ),
        (ConvPatch::delete(A), json!({"convId": A, "deleted": true})),
    ];
    for (patch, data) in cases {
        let value = wire(data);
        let event = Envelope::ConvPatch(patch);
        assert_eq!(serde_json::to_value(&event).unwrap(), value);
        assert_eq!(decode(&value), Some(event));
    }
    let future = wire(json!({"convId": A, "pinned": true, "deleted": false, "future": 1}));
    let Some(Envelope::ConvPatch(p)) = decode(&future) else {
        panic!("conv_patch expected")
    };
    assert_eq!(p.pinned, Some(true));
    assert_eq!(p.deleted, Some(false));
    for bad in [
        json!({"convId": "not-an-id", "title": "x"}),
        json!({"convId": A, "title": 1}),
        json!({"convId": A, "archived": "yes"}),
        json!({"title": "x"}),
    ] {
        assert_eq!(decode(&wire(bad)), None);
    }
}

#[test]
fn conv_list_keeps_archived_rows() {
    let (m, _) = online(vec![conv(A, false), conv(B, true)]);
    assert_eq!(m.list.len(), 2);
    assert!(m.list.iter().any(|c| c.conv_id == B && c.archived));
}

#[test]
fn patches_apply_locally_only_when_sent() {
    let mut m = Machine::default();
    let o = outbox::Machine::default();
    m.list = vec![conv(A, false)];
    let effects = m.step(Event::Patch(ConvPatch::rename(A, "T")), &o, 0);
    assert!(effects.is_empty());
    assert!(m.list[0].title.is_none());

    let (mut m, o) = online(vec![conv(A, false), conv(B, true)]);
    let effects = m.step(Event::Patch(ConvPatch::rename(A, "Trip")), &o, 1);
    assert!(effects.iter().any(|e| matches!(e, Effect::Listed)));
    let want = wire(json!({"convId": A, "title": "Trip"}));
    assert_eq!(sent(effects), vec![want]);
    assert_eq!(m.list[0].title.as_deref(), Some("Trip"));
    m.step(Event::Patch(ConvPatch::rename(A, "")), &o, 2);
    assert_eq!(m.list[0].title.as_deref(), Some("Trip"));

    let effects = m.step(Event::Patch(ConvPatch::delete(A)), &o, 3);
    assert!(sent(effects).is_empty());
    assert_eq!(m.list.len(), 2);

    m.step(Event::Open(Some(A.into())), &o, 4);
    let effects = m.step(Event::Patch(ConvPatch::archive(A, true)), &o, 5);
    assert_eq!(sent(effects).len(), 1);
    assert!(m.open.is_none());
    assert!(m.list.iter().all(|c| c.archived));

    m.step(Event::Open(Some(B.into())), &o, 6);
    let effects = m.step(Event::Patch(ConvPatch::delete(B)), &o, 7);
    let want = wire(json!({"convId": B, "deleted": true}));
    assert_eq!(sent(effects), vec![want]);
    assert!(m.open.is_none());
    assert!(m.list.iter().all(|c| c.conv_id == A));

    let effects = m.step(Event::Patch(ConvPatch::archive(B, false)), &o, 8);
    assert!(sent(effects).is_empty());
    m.step(Event::SessionLost, &o, 9);
    let effects = m.step(Event::Patch(ConvPatch::archive(A, false)), &o, 10);
    assert!(sent(effects).is_empty());
    assert!(m.list[0].archived);
}

#[test]
fn search_terms_and_snippets() {
    let terms = search::terms(r#"  alpha "two words" 「日本 語」 “x” "#);
    assert_eq!(terms, vec!["alpha", "two words", "日本 語", "x"]);
    let lead = "lead ".repeat(20);
    let long = format!("{lead}needle {}", "tail ".repeat(60));
    let s = search::snippet(&long, &["NEEDLE".into()]);
    assert!(s.starts_with('…') && s.ends_with('…'), "{s}");
    assert!(s.contains("needle"));
    assert!(s.chars().count() <= 162);
    let s = search::snippet("first\n\n  second ", &["x".into()]);
    assert_eq!(s, "first second");
}

#[test]
fn search_groups_cached_messages_and_titles() {
    let (mut m, o) = online(vec![conv(A, false), conv(B, true)]);
    m.list[1].title = Some("Packing List".into());
    m.step(Event::Open(Some(A.into())), &o, 1);
    let mut user = Item::live("user", B, "Where is the Blue tent?", 5);
    user.seq = Some(1);
    let mut agent = Item::live("agent", A, "The blue tent is in the garage.", 6);
    agent.seq = Some(2);
    let page = Envelope::History(History {
        conv_id: A.into(),
        before: None,
        items: Some(vec![user, agent]),
        more: false,
    });
    m.step(Event::Live(page), &o, 2);
    m.step(Event::Open(Some(B.into())), &o, 3);
    assert!(search::run(&m, "  ").is_none());

    let r = search::run(&m, "blue TENT").unwrap();
    assert_eq!(r.terms, vec!["blue", "TENT"]);
    assert_eq!(r.groups.len(), 1);
    assert_eq!(r.groups[0].title, "Where is the Blue tent?");
    let hits: Vec<_> = r.groups[0]
        .hits
        .iter()
        .map(|h| (h.message_id.as_deref(), h.ts))
        .collect();
    assert_eq!(hits, vec![(Some(A), 6), (Some(B), 5)]);

    let r = search::run(&m, "packing").unwrap();
    assert_eq!(r.groups.len(), 1);
    assert!(r.groups[0].archived);
    assert_eq!(r.groups[0].hits[0].message_id, None);
    assert_eq!(r.groups[0].hits[0].snippet, "Packing List");
    assert!(search::run(&m, "nothing").unwrap().groups.is_empty());
}
