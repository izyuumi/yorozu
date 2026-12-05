use serde_json::{json, Value};
use yorozu_core::{
    events::{ConvList, Envelope, History, Reply},
    model::{Attachment, Conversation, Item},
    outbox,
    patch::{self, ConvPatch},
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
    assert_eq!(m.list.len(), 2);
    assert!(m.list.iter().any(|c| c.conv_id == A && !c.archived));
    let effects = m.step(Event::Patch(ConvPatch::archive(A, true)), &o, 10);
    assert!(sent(effects).is_empty());
    assert!(m.list.iter().all(|c| c.conv_id != A || !c.archived));
}

#[test]
fn search_terms_and_snippets() {
    let terms = search::terms(r#"  alpha "two words" 「日本 語」 “x” "#);
    assert_eq!(terms, vec!["alpha", "two words", "日本 語", "x"]);
    let lead = "lead ".repeat(20);
    let long = format!("{lead}needle {}", "tail ".repeat(60));
    let (s, marks) = search::snippet(&long, &["NEEDLE".into()]);
    assert!(s.starts_with('…') && s.ends_with('…'), "{s}");
    assert!(s.contains("needle"));
    assert!(s.chars().count() <= 162);
    let at = s.encode_utf16().collect::<Vec<_>>();
    assert_eq!(marks.len(), 1);
    assert_eq!(
        String::from_utf16(&at[marks[0][0]..marks[0][1]]).unwrap(),
        "needle"
    );
    let (s, marks) = search::snippet("first\n\n  second ", &["x".into()]);
    assert_eq!(s, "first second");
    assert!(marks.is_empty());
}

#[test]
fn search_folds_case_diacritics_and_width_like_swift() {
    let (s, marks) = search::snippet("🙂 Café ＡＢＣ résumé", &["cafe".into(), "abc".into()]);
    let units: Vec<u16> = s.encode_utf16().collect();
    let marked: Vec<String> = marks
        .iter()
        .map(|[a, b]| String::from_utf16(&units[*a..*b]).unwrap())
        .collect();
    assert_eq!(marked, vec!["Café", "ＡＢＣ"]);
    let (_, marks) = search::snippet("がっこう", &["かっこう".into()]);
    assert_eq!(marks, vec![[0, 4]]);
    let (_, marks) = search::snippet("한국어", &["하".into()]);
    assert!(marks.is_empty());
}

#[test]
fn search_reads_visible_text() {
    assert_eq!(
        search::plain(
            r"**Blue** _tent_ in `the garage`, see [the map](https://x.test/a_b) &amp; \*more\* snake_case 2 * 3"
        ),
        "Blue tent in the garage, see the map & *more* snake_case 2 * 3"
    );
    let (mut m, o) = online(vec![conv(A, false)]);
    m.step(Event::Open(Some(A.into())), &o, 1);
    let mut agent = Item::live("agent", A, "The **blue** tent", 6);
    agent.seq = Some(2);
    let mut file = Item::live("user", B, "", 5);
    file.seq = Some(1);
    file.attachments = vec![Attachment {
        name: "packing_list.pdf".into(),
    }];
    m.step(
        Event::Live(Envelope::History(History {
            conv_id: A.into(),
            before: None,
            items: Some(vec![file, agent]),
            more: false,
        })),
        &o,
        2,
    );
    let r = search::run(&m, "\"blue tent\"").unwrap();
    assert_eq!(r.groups[0].hits[0].snippet, "The blue tent");
    let r = search::run(&m, "packing_list").unwrap();
    assert_eq!(r.groups[0].hits[0].message_id.as_deref(), Some(B));
    assert_eq!(r.groups[0].hits[0].snippet, "📎 packing_list.pdf");
}

#[test]
fn swift_encoded_patch_vectors_decode() {
    let lines = include_str!("fixtures/conv_patch.jsonl");
    let want = [
        ConvPatch::rename(A, "Trip"),
        ConvPatch::rename(A, ""),
        ConvPatch::archive(A, true),
        ConvPatch::archive(A, false),
        ConvPatch::delete(A),
        ConvPatch::rename(A, "Café 旅行"),
    ];
    let got: Vec<_> = lines
        .lines()
        .map(|l| Envelope::decode(l.as_bytes()))
        .collect();
    assert_eq!(got, want.map(|p| Some(Envelope::ConvPatch(p))));
}

#[test]
fn rename_clips_to_the_host_limit_before_sending() {
    let (mut m, o) = online(vec![conv(A, false)]);
    let long = "a".repeat(59) + "é";
    m.list[0].title = Some(long.clone());
    let effects = m.step(
        Event::Patch(ConvPatch::rename(A, &format!("  {long} more  "))),
        &o,
        1,
    );
    assert_eq!(
        sent(effects),
        vec![wire(json!({"convId": A, "title": long}))]
    );
    assert_eq!(m.list[0].title.as_deref(), Some(long.as_str()));
    let effects = m.step(
        Event::Patch(ConvPatch {
            conv_id: A.into(),
            title: Some(format!("{long}🙂🙂")),
            ..ConvPatch::default()
        }),
        &o,
        2,
    );
    assert_eq!(
        sent(effects),
        vec![wire(json!({"convId": A, "title": long}))]
    );
    assert_eq!(patch::clip_title(&"字".repeat(70)).chars().count(), 60);
}

fn error(conv_id: &str) -> Envelope {
    Envelope::decode(
        &serde_json::to_vec(&json!({"kind":"error","data":{"code":"internal","message":"disk full","convId":conv_id}}))
            .unwrap(),
    )
    .unwrap()
}

#[test]
fn rejected_delete_restores_the_row_and_keeps_another_load_in_flight() {
    let (mut m, o) = online(vec![conv(A, true), conv(B, false)]);
    m.step(Event::Open(Some(A.into())), &o, 1);
    let mut kept = Item::live("agent", A, "keep me", 1);
    kept.seq = Some(1);
    m.step(
        Event::Live(Envelope::History(History {
            conv_id: A.into(),
            before: None,
            items: Some(vec![kept]),
            more: false,
        })),
        &o,
        2,
    );
    let effects = m.step(Event::Open(Some(B.into())), &o, 3);
    assert!(effects
        .iter()
        .any(|e| matches!(e, Effect::Send(Envelope::History(h)) if h.conv_id == B)));
    let effects = m.step(Event::Patch(ConvPatch::delete(A)), &o, 4);
    assert_eq!(sent(effects).len(), 1);
    assert!(m.list.iter().all(|c| c.conv_id != A));
    assert!(search::run(&m, "keep").unwrap().groups.is_empty());

    let effects = m.step(Event::Live(error(A)), &o, 5);
    assert!(effects
        .iter()
        .any(|e| matches!(e, Effect::Failed(t) if t.contains("disk full"))));
    assert!(m.list.iter().any(|c| c.conv_id == A && c.archived));
    assert_eq!(search::run(&m, "keep").unwrap().groups.len(), 1);

    let effects = m.step(
        Event::Live(Envelope::History(History {
            conv_id: B.into(),
            before: None,
            items: Some(vec![]),
            more: false,
        })),
        &o,
        6,
    );
    assert!(effects
        .iter()
        .any(|e| matches!(e, Effect::Page { conv_id, .. } if conv_id == B)));

    m.step(Event::Patch(ConvPatch::rename(A, "New")), &o, 7);
    m.step(Event::Patch(ConvPatch::archive(A, false)), &o, 8);
    assert_eq!(
        m.list
            .iter()
            .find(|c| c.conv_id == A)
            .unwrap()
            .title
            .as_deref(),
        Some("New")
    );
    m.step(Event::Live(error(A)), &o, 9);
    let a = m.list.iter().find(|c| c.conv_id == A).unwrap();
    assert_eq!((a.title.as_deref(), a.archived), (None, true));

    m.step(Event::Patch(ConvPatch::rename(A, "Done")), &o, 10);
    let mut update = conv(A, true);
    update.title = Some("Done".into());
    m.step(Event::Live(Envelope::ConvUpdate(update)), &o, 11);
    let effects = m.step(Event::Live(error(A)), &o, 12);
    assert!(!effects.iter().any(|e| matches!(e, Effect::Failed(_))));
    assert_eq!(
        m.list
            .iter()
            .find(|c| c.conv_id == A)
            .unwrap()
            .title
            .as_deref(),
        Some("Done")
    );

    m.step(Event::Patch(ConvPatch::delete(A)), &o, 13);
    let effects = m.step(Event::SessionLost, &o, 14);
    assert!(effects.iter().any(|e| matches!(e, Effect::Listed)));
    assert!(m.list.iter().any(|c| c.conv_id == A));
}

fn page(conv_id: &str, before: Option<i64>, items: Vec<Item>, more: bool) -> Event {
    Event::Live(Envelope::History(History {
        conv_id: conv_id.into(),
        before,
        items: Some(items),
        more,
    }))
}
fn seq(id: &str, n: i64, text: &str) -> Item {
    let mut i = Item::live("agent", id, text, n);
    i.seq = Some(n);
    i
}
fn ids(m: &Machine) -> Vec<String> {
    m.open
        .as_ref()
        .unwrap()
        .items
        .iter()
        .map(|i| i.id.clone())
        .collect()
}

#[test]
fn search_cache_survives_reopen_older_pages_and_background_replies() {
    let id = |n: u8| format!("00000000-0000-4000-8000-0000000000{n:02}");
    let (mut m, o) = online(vec![conv(A, false), conv(B, false)]);
    m.step(Event::Open(Some(A.into())), &o, 1);
    m.step(
        page(
            A,
            None,
            vec![seq(&id(10), 10, "ten"), seq(&id(11), 11, "eleven")],
            true,
        ),
        &o,
        2,
    );
    m.step(Event::Older(A.into()), &o, 3);
    m.step(
        page(A, Some(10), vec![seq(&id(1), 1, "first")], true),
        &o,
        4,
    );
    m.step(Event::Open(Some(B.into())), &o, 5);
    assert_eq!(search::run(&m, "first").unwrap().groups.len(), 1);

    m.step(Event::SessionLost, &o, 6);
    m.step(Event::Open(Some(A.into())), &o, 7);
    assert_eq!(ids(&m), vec![id(1), id(10), id(11)]);
    assert!(m.open.as_ref().unwrap().older_more);
    m.step(Event::Open(Some(B.into())), &o, 8);
    assert_eq!(search::run(&m, "first").unwrap().groups.len(), 1);
    assert_eq!(search::run(&m, "eleven").unwrap().groups.len(), 1);

    m.step(Event::SessionOpened, &o, 9);
    m.step(
        Event::Live(Envelope::ConvList(ConvList {
            conversations: Some(vec![conv(A, false), conv(B, false)]),
            raw: 2,
        })),
        &o,
        10,
    );
    m.step(page(B, None, vec![], false), &o, 11);
    m.step(Event::Open(Some(A.into())), &o, 12);
    m.step(
        page(
            A,
            None,
            vec![seq(&id(11), 11, "eleven"), seq(&id(12), 12, "twelve")],
            true,
        ),
        &o,
        13,
    );
    assert_eq!(ids(&m), vec![id(1), id(10), id(11), id(12)]);
    assert!(m.open.as_ref().unwrap().older_more);

    m.step(
        Event::Live(Envelope::Reply(Reply {
            conv_id: B.into(),
            message_id: id(50),
            text: "background answer".into(),
            ts: 50,
        })),
        &o,
        14,
    );
    let r = search::run(&m, "background").unwrap();
    assert_eq!(r.groups[0].conv_id, B);
    m.step(Event::Open(Some(B.into())), &o, 15);
    assert_eq!(search::run(&m, "twelve").unwrap().groups.len(), 1);
    assert_eq!(ids(&m), vec![id(50)]);

    m.step(Event::Open(Some(A.into())), &o, 16);
    m.step(page(B, None, vec![], false), &o, 17);
    m.step(page(A, None, vec![seq(&id(30), 30, "gap")], true), &o, 18);
    assert_eq!(ids(&m), vec![id(30)]);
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
