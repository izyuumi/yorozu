use serde_json::{json, Value};
use yorozu_core::{
    events::{ConvList, Envelope, History, Reply},
    model::{Attachment, Conversation, Item},
    outbox,
    patch::{self, ConvPatch},
    search,
    sync::{self, Effect, Event, Machine},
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
fn list(rows: Vec<Conversation>) -> Event {
    let raw = rows.len();
    Event::Live(Envelope::ConvList(ConvList {
        conversations: Some(rows),
        raw,
    }))
}
fn listed_sent(effects: &[Effect]) -> bool {
    effects
        .iter()
        .any(|e| matches!(e, Effect::Send(Envelope::ConvList(_))))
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
    let effects = m.step(Event::Patch(ConvPatch::rename(A, "")), &o, 2);
    assert!(sent(effects).is_empty());
    assert_eq!(m.list[0].title, None);
    let effects = m.step(update(A, Some("Trip"), false), &o, 3);
    assert!(listed_sent(&effects));
    assert_eq!(sent(effects), vec![wire(json!({"convId": A, "title": ""}))]);
    assert_eq!(m.list[0].title, None);
    m.step(update(A, None, false), &o, 3);
    m.step(list(vec![conv(A, false), conv(B, true)]), &o, 3);
    assert_eq!(m.list[0].title, None);

    let effects = m.step(Event::Patch(ConvPatch::delete(A)), &o, 3);
    assert!(sent(effects).is_empty());
    assert_eq!(m.list.len(), 2);

    m.step(Event::Open(Some(A.into())), &o, 4);
    m.step(page(A, None, vec![], false), &o, 4);
    let effects = m.step(Event::Patch(ConvPatch::archive(A, true)), &o, 5);
    assert!(effects.iter().any(|e| matches!(e, Effect::Fresh)));
    assert_eq!(sent(effects).len(), 1);
    assert!(m.open.is_none());
    assert!(m.list.iter().all(|c| c.archived));
    m.step(update(A, None, true), &o, 5);

    m.step(Event::Open(Some(B.into())), &o, 6);
    m.step(page(B, None, vec![], false), &o, 6);
    let effects = m.step(Event::Patch(ConvPatch::delete(B)), &o, 7);
    assert!(effects.iter().any(|e| matches!(e, Effect::Fresh)));
    let want = wire(json!({"convId": B, "deleted": true}));
    assert_eq!(sent(effects), vec![want]);
    assert!(m.open.is_none());
    assert!(m.list.iter().all(|c| c.conv_id == A));

    let effects = m.step(Event::Patch(ConvPatch::archive(B, false)), &o, 8);
    assert!(sent(effects).is_empty());
    m.step(Event::SessionLost, &o, 9);
    assert_eq!(m.list.len(), 2);
    assert!(m.list.iter().any(|c| c.conv_id == A && c.archived));
    let effects = m.step(Event::Patch(ConvPatch::archive(A, false)), &o, 10);
    assert!(sent(effects).is_empty());
    assert!(m.list.iter().all(|c| c.archived));
}

fn update(id: &str, title: Option<&str>, archived: bool) -> Event {
    let mut c = conv(id, archived);
    c.title = title.map(str::to_owned);
    Event::Live(Envelope::ConvUpdate(c))
}
fn title(m: &Machine, id: &str) -> Option<(Option<String>, bool)> {
    m.list
        .iter()
        .find(|c| c.conv_id == id)
        .map(|c| (c.title.clone(), c.archived))
}
fn failed(effects: &[Effect]) -> bool {
    effects.iter().any(|e| matches!(e, Effect::Failed(_)))
}
fn history_sent(effects: &[Effect], id: &str) -> bool {
    effects
        .iter()
        .any(|e| matches!(e, Effect::Send(Envelope::History(h)) if h.conv_id == id))
}

#[test]
fn a_history_failure_never_rolls_back_a_queued_rename() {
    let (mut m, o) = online(vec![conv(A, false), conv(B, false)]);
    let effects = m.step(Event::Open(Some(A.into())), &o, 1);
    assert!(history_sent(&effects, A));
    let effects = m.step(Event::Patch(ConvPatch::rename(A, "Trip")), &o, 2);
    assert!(sent(effects).is_empty());
    assert_eq!(title(&m, A), Some((Some("Trip".into()), false)));
    let effects = m.step(Event::Live(error(A)), &o, 3);
    assert!(!failed(&effects));
    assert_eq!(
        sent(effects),
        vec![wire(json!({"convId": A, "title": "Trip"}))]
    );
    assert_eq!(title(&m, A), Some((Some("Trip".into()), false)));
    m.step(update(A, Some("Trip"), false), &o, 4);
    let effects = m.step(Event::Live(error(A)), &o, 5);
    assert!(!failed(&effects));
    assert_eq!(title(&m, A), Some((Some("Trip".into()), false)));
}

#[test]
fn a_rejected_title_clear_is_reported_and_leaves_another_load_alone() {
    let (mut m, o) = online(vec![conv(A, false), conv(B, false)]);
    m.list[0].title = Some("Manual".into());
    let effects = m.step(Event::Patch(ConvPatch::rename(A, "")), &o, 1);
    assert_eq!(sent(effects), vec![wire(json!({"convId": A, "title": ""}))]);
    let effects = m.step(Event::Open(Some(B.into())), &o, 2);
    assert!(!history_sent(&effects, B));
    assert_eq!(title(&m, A), Some((None, false)));
    let effects = m.step(Event::Live(error(A)), &o, 3);
    assert!(failed(&effects));
    assert!(!history_sent(&effects, B));
    assert_eq!(title(&m, A), Some((Some("Manual".into()), false)));
    let mut manual = conv(A, false);
    manual.title = Some("Manual".into());
    let effects = m.step(list(vec![manual, conv(B, false)]), &o, 3);
    assert!(history_sent(&effects, B));
    let effects = m.step(page(B, None, vec![], false), &o, 4);
    assert!(effects
        .iter()
        .any(|e| matches!(e, Effect::Page { conv_id, .. } if conv_id == B)));
}

#[test]
fn each_patch_is_confirmed_or_rejected_on_its_own() {
    let (mut m, o) = online(vec![conv(A, false), conv(B, false)]);
    m.step(Event::Patch(ConvPatch::rename(A, "Trip")), &o, 1);
    let effects = m.step(Event::Patch(ConvPatch::archive(A, true)), &o, 2);
    assert!(sent(effects).is_empty());
    assert_eq!(title(&m, A), Some((Some("Trip".into()), true)));
    let effects = m.step(update(A, Some("Trip"), false), &o, 3);
    assert_eq!(
        sent(effects),
        vec![wire(json!({"convId": A, "archived": true}))]
    );
    assert_eq!(title(&m, A), Some((Some("Trip".into()), true)));
    let effects = m.step(Event::Live(error(A)), &o, 4);
    assert!(failed(&effects));
    assert_eq!(title(&m, A), Some((Some("Trip".into()), false)));
}

#[test]
fn a_missing_confirmation_resyncs_the_list() {
    let (mut m, o) = online(vec![conv(A, true), conv(B, false)]);
    m.step(Event::Patch(ConvPatch::delete(A)), &o, 1);
    assert_eq!(title(&m, A), None);
    let effects = m.step(Event::Tick, &o, 30_001);
    assert!(effects
        .iter()
        .any(|e| matches!(e, Effect::Send(Envelope::ConvList(_)))));
    assert_eq!(title(&m, A), None);
    let list = |rows: Vec<Conversation>| {
        let raw = rows.len();
        Event::Live(Envelope::ConvList(ConvList {
            conversations: Some(rows),
            raw,
        }))
    };
    m.step(list(vec![conv(B, false)]), &o, 30_002);
    assert_eq!(title(&m, A), None);
    assert_eq!(m.list.len(), 1);

    let (mut m, o) = online(vec![conv(A, true), conv(B, false)]);
    m.step(Event::Patch(ConvPatch::delete(A)), &o, 1);
    m.step(Event::Tick, &o, 30_001);
    m.step(list(vec![conv(A, true), conv(B, false)]), &o, 30_002);
    assert_eq!(title(&m, A), Some((None, true)));

    let (mut m, o) = online(vec![conv(A, true), conv(B, false)]);
    m.step(Event::Patch(ConvPatch::delete(A)), &o, 1);
    m.step(Event::Tick, &o, 30_001);
    let effects = m.step(Event::Tick, &o, 60_002);
    assert!(listed_sent(&effects));
    assert_eq!(
        effects
            .iter()
            .filter(|e| matches!(e, Effect::Failed(t) if t == sync::UNSURE))
            .count(),
        1
    );
    assert_eq!(title(&m, A), None);
    m.step(list(vec![conv(A, true), conv(B, false)]), &o, 60_003);
    assert_eq!(title(&m, A), Some((None, true)));
    let effects = m.step(Event::Patch(ConvPatch::delete(A)), &o, 60_004);
    assert_eq!(sent(effects).len(), 1);
}

#[test]
fn a_patch_and_its_recovery_list_both_timing_out_never_resurrect_a_deleted_chat() {
    let (mut m, o) = online(vec![conv(A, true), conv(B, false)]);
    m.step(Event::Patch(ConvPatch::delete(A)), &o, 1);
    assert!(listed_sent(&m.step(Event::Tick, &o, 30_001)));
    let effects = m.step(Event::Tick, &o, 60_002);
    assert!(effects
        .iter()
        .any(|e| matches!(e, Effect::Failed(t) if t == sync::UNSURE)));
    assert!(listed_sent(&effects));
    assert_eq!(title(&m, A), None);
    let effects = m.step(Event::Tick, &o, 90_003);
    assert!(!failed(&effects));
    assert!(listed_sent(&effects));
    assert_eq!(title(&m, A), None);
    m.step(Event::SessionLost, &o, 90_004);
    assert_eq!(title(&m, A), None);
    let effects = m.step(Event::SessionOpened, &o, 90_005);
    assert!(listed_sent(&effects));
    assert_eq!(title(&m, A), None);
    m.step(list(vec![conv(B, false)]), &o, 90_006);
    assert_eq!(title(&m, A), None);
    assert_eq!(m.list.len(), 1);
    m.step(Event::Tick, &o, 200_000);
    m.step(Event::SessionLost, &o, 200_001);
    m.step(Event::SessionOpened, &o, 200_002);
    assert_eq!(title(&m, A), None);

    let (mut m, o) = online(vec![conv(A, true), conv(B, false)]);
    m.step(Event::Patch(ConvPatch::delete(A)), &o, 1);
    m.step(Event::Tick, &o, 30_001);
    m.step(Event::Tick, &o, 60_002);
    m.step(list(vec![conv(B, false)]), &o, 60_500);
    assert_eq!(title(&m, A), None);
    assert_eq!(m.list.len(), 1);
    m.step(Event::Patch(ConvPatch::archive(B, true)), &o, 60_600);
    m.step(Event::Tick, &o, 90_601);
    let effects = m.step(Event::Tick, &o, 120_602);
    assert!(effects
        .iter()
        .any(|e| matches!(e, Effect::Failed(t) if t == sync::UNSURE)));
    assert_eq!(title(&m, B), Some((None, true)));
}

#[test]
fn a_clipped_rename_ending_in_a_space_is_confirmed_by_the_trimmed_host_title() {
    let raw = format!("{} two", "a".repeat(59));
    let host = "a".repeat(59);
    assert_eq!(patch::clip_title(&raw), host);
    let (mut m, o) = online(vec![conv(A, false), conv(B, false)]);
    let effects = m.step(
        Event::Patch(ConvPatch {
            conv_id: A.into(),
            title: Some(raw),
            ..ConvPatch::default()
        }),
        &o,
        1,
    );
    assert_eq!(
        sent(effects),
        vec![wire(json!({"convId": A, "title": host}))]
    );
    m.step(Event::Patch(ConvPatch::archive(B, true)), &o, 2);
    let effects = m.step(update(A, Some(&host), false), &o, 3);
    assert_eq!(
        sent(effects),
        vec![wire(json!({"convId": B, "archived": true}))]
    );
    assert_eq!(title(&m, A), Some((Some(host), false)));
}

#[test]
fn archiving_or_deleting_the_open_chat_asks_for_a_fresh_one() {
    let (mut m, o) = online(vec![conv(A, false), conv(B, true)]);
    m.step(Event::Open(Some(A.into())), &o, 1);
    m.step(page(A, None, vec![], false), &o, 2);
    let effects = m.step(Event::Patch(ConvPatch::delete(B)), &o, 3);
    assert!(!effects.iter().any(|e| matches!(e, Effect::Fresh)));
    let effects = m.step(Event::Patch(ConvPatch::archive(B, false)), &o, 3);
    assert!(!effects.iter().any(|e| matches!(e, Effect::Fresh)));
    assert_eq!(m.open.as_ref().map(|o| o.conv_id.as_str()), Some(A));
    let effects = m.step(
        Event::Live(Envelope::ConvUpdate(Conversation {
            deleted: true,
            ..conv(A, false)
        })),
        &o,
        4,
    );
    assert!(effects.iter().any(|e| matches!(e, Effect::Fresh)));
    assert!(m.open.is_none());
}

#[test]
fn reconnecting_keeps_older_pages_of_the_open_chat() {
    let id = |n: u8| format!("00000000-0000-4000-8000-0000000000{n:02}");
    let (mut m, o) = online(vec![conv(A, false)]);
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
    m.step(Event::SessionLost, &o, 5);
    m.step(Event::SessionOpened, &o, 6);
    m.step(
        Event::Live(Envelope::ConvList(ConvList {
            conversations: Some(vec![conv(A, false)]),
            raw: 1,
        })),
        &o,
        7,
    );
    m.step(
        page(
            A,
            None,
            vec![seq(&id(11), 11, "eleven"), seq(&id(12), 12, "twelve")],
            true,
        ),
        &o,
        8,
    );
    assert_eq!(ids(&m), vec![id(1), id(10), id(11), id(12)]);
    assert!(m.open.as_ref().unwrap().older_more);
    assert_eq!(search::run(&m, "first").unwrap().groups.len(), 1);

    let effects = m.step(
        Event::Live(Envelope::RunStarted(yorozu_core::events::MessageRef {
            conv_id: A.into(),
            message_id: id(40),
        })),
        &o,
        9,
    );
    assert!(history_sent(&effects, A));
    m.step(
        page(
            A,
            None,
            vec![seq(&id(12), 12, "twelve"), seq(&id(13), 13, "thirteen")],
            true,
        ),
        &o,
        10,
    );
    assert_eq!(ids(&m), vec![id(1), id(10), id(11), id(12), id(13)]);
}

#[test]
fn search_keeps_unmatched_markdown_and_folds_case_fully() {
    assert_eq!(search::plain("Send me *.pdf files"), "Send me *.pdf files");
    assert_eq!(search::plain("a * b and *c"), "a * b and *c");
    assert_eq!(search::plain("~~gone~~ and ~x"), "gone and ~x");
    let (mut m, o) = online(vec![conv(A, false)]);
    m.step(Event::Open(Some(A.into())), &o, 1);
    m.step(
        page(
            A,
            None,
            vec![
                seq(A, 1, "Attach every *.pdf here"),
                seq(B, 2, "Meet at the Straße"),
            ],
            false,
        ),
        &o,
        2,
    );
    let r = search::run(&m, "*.pdf").unwrap();
    assert_eq!(r.groups[0].hits[0].message_id.as_deref(), Some(A));
    let r = search::run(&m, "STRASSE").unwrap();
    let hit = &r.groups[0].hits[0];
    assert_eq!(hit.message_id.as_deref(), Some(B));
    let units: Vec<u16> = hit.snippet.encode_utf16().collect();
    let [a, b] = hit.highlights[0];
    assert_eq!(String::from_utf16(&units[a..b]).unwrap(), "Straße");
}

#[test]
fn search_parser_is_bounded_on_hostile_markdown() {
    let deep = format!("{}x{}", "[".repeat(5_000), "](u)".repeat(5_000));
    assert_eq!(search::plain(&deep), deep);
    let open = "[`*".repeat(40_000);
    assert_eq!(search::plain(&open), open);
    assert_eq!(search::plain("[[a](u)](v)"), "a");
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
fn search_matches_case_and_canonical_equivalence_only() {
    let (s, marks) = search::snippet("🙂 CAFÉ résumé", &["café".into(), "RÉSUMÉ".into()]);
    let units: Vec<u16> = s.encode_utf16().collect();
    let marked: Vec<String> = marks
        .iter()
        .map(|[a, b]| String::from_utf16(&units[*a..*b]).unwrap())
        .collect();
    assert_eq!(marked, vec!["CAFÉ", "résumé"]);
    let (_, marks) = search::snippet("Cafe\u{301}", &["CAFÉ".into()]);
    assert_eq!(marks, vec![[0, 5]]);
    for (text, term) in [
        ("がっこう", "かっこう"),
        ("かっこう", "がっこう"),
        ("ぱん", "はん"),
        ("Café", "cafe"),
        ("ＡＢＣ", "abc"),
        ("㍍", "メートル"),
        ("한국어", "하"),
    ] {
        let (_, marks) = search::snippet(text, &[term.into()]);
        assert!(marks.is_empty(), "{term} in {text}");
    }
    let (_, marks) = search::snippet("がっこう", &["が".into()]);
    assert_eq!(marks, vec![[0, 1]]);
    let (_, marks) = search::snippet("か\u{3099}っこう", &["がっこう".into()]);
    assert_eq!(marks, vec![[0, 5]]);
    let (_, marks) = search::snippet("x\u{1161}", &["x".into()]);
    assert_eq!(marks, vec![[0, 1]]);
    let (_, marks) = search::snippet("\u{1112}\u{1161}", &["\u{1112}".into()]);
    assert!(marks.is_empty());
    let (_, marks) = search::snippet("a\u{315}\u{300}", &["à\u{315}".into()]);
    assert_eq!(marks, vec![[0, 3]]);
    let (_, marks) = search::snippet("x a\u{315}\u{300} y", &["À\u{315}".into()]);
    assert_eq!(marks, vec![[2, 5]]);
    let (_, marks) = search::snippet("a\u{315}\u{300}", &["a".into()]);
    assert!(marks.is_empty());
    let (_, marks) = search::snippet("à\u{315}", &["a\u{315}\u{300}".into()]);
    assert_eq!(marks, vec![[0, 2]]);
    let (mut m, o) = online(vec![conv(A, false)]);
    m.step(Event::Open(Some(A.into())), &o, 1);
    m.step(
        page(
            A,
            None,
            vec![seq(A, 1, "がっこう"), seq(B, 2, "a\u{315}\u{300}")],
            false,
        ),
        &o,
        2,
    );
    assert!(search::run(&m, "かっこう").unwrap().groups.is_empty());
    assert_eq!(search::run(&m, "がっこう").unwrap().groups.len(), 1);
    let found = search::run(&m, "à\u{315}").unwrap();
    assert_eq!(found.groups.len(), 1);
    assert_eq!(found.groups[0].hits[0].highlights, vec![[0, 3]]);
}

#[test]
fn search_strips_only_valid_inline_link_destinations() {
    assert_eq!(
        search::plain("See [docs](two words)"),
        "See [docs](two words)"
    );
    assert_eq!(search::plain("[a](<b c>)"), "a");
    assert_eq!(search::plain(r#"[a](https://x.test "Title")"#), "a");
    assert_eq!(search::plain("[a](u (t))"), "a");
    assert_eq!(search::plain("[a]()"), "a");
    assert_eq!(search::plain("[a](<b)"), "[a](<b)");
    assert_eq!(search::plain("[a](u t)"), "[a](u t)");
    let malformed = r#"See [docs](url "a" garbage "b")"#;
    assert_eq!(search::plain(malformed), malformed);
    assert_eq!(search::plain(r#"See [docs](url "a \" b")"#), "See docs");
    assert_eq!(search::plain(r#"See [docs](url "a" )"#), "See docs");
    assert_eq!(
        search::plain("See [docs](url 'a' b)"),
        "See [docs](url 'a' b)"
    );
    assert_eq!(
        search::plain(r#"See [docs](url "a)"#),
        r#"See [docs](url "a)"#
    );
    let (mut m, o) = online(vec![conv(A, false)]);
    m.step(Event::Open(Some(A.into())), &o, 1);
    m.step(
        page(
            A,
            None,
            vec![
                seq(A, 1, malformed),
                seq(B, 2, r#"Read [guide](https://x.test "Quoted title")"#),
            ],
            false,
        ),
        &o,
        2,
    );
    let hits = |q: &str| {
        search::run(&m, q)
            .unwrap()
            .groups
            .iter()
            .map(|g| g.hits.len())
            .sum::<usize>()
    };
    assert_eq!(hits("garbage"), 1);
    assert_eq!(hits("guide"), 1);
    assert_eq!(hits("Quoted"), 0);
    let (mut m, o) = online(vec![conv(A, false)]);
    m.step(Event::Open(Some(A.into())), &o, 1);
    m.step(
        page(A, None, vec![seq(A, 1, "See [docs](two words)")], false),
        &o,
        2,
    );
    assert_eq!(search::run(&m, "\"two words\"").unwrap().groups.len(), 1);
}

#[test]
fn search_breaks_equal_timestamps_by_ascending_conversation_id() {
    let id = |n: u32| format!("00000000-0000-4000-8000-{n:012}");
    let mut rows: Vec<Conversation> = (1..=3).map(|n| conv(&id(n), false)).collect();
    rows.reverse();
    let (mut m, o) = online(rows);
    for n in [3, 1, 2] {
        m.step(
            Event::Live(Envelope::Reply(Reply {
                conv_id: id(n),
                message_id: id(100 + n),
                text: "tied".into(),
                ts: 7,
            })),
            &o,
            1,
        );
    }
    let order: Vec<String> = search::run(&m, "tied")
        .unwrap()
        .groups
        .into_iter()
        .map(|g| g.conv_id)
        .collect();
    assert_eq!(order, vec![id(1), id(2), id(3)]);

    let ids: Vec<String> = (1..=11).map(id).collect();
    let (mut m, o) = online(ids.iter().map(|i| conv(i, false)).collect());
    for (k, conv_id) in ids.iter().enumerate().rev() {
        for j in 0..20 {
            m.step(
                Event::Live(Envelope::Reply(Reply {
                    conv_id: conv_id.clone(),
                    message_id: id(1000 + 100 * k as u32 + j),
                    text: "tied".into(),
                    ts: 7,
                })),
                &o,
                1,
            );
        }
    }
    let r = search::run(&m, "tied").unwrap();
    assert!(r.truncated);
    let kept: Vec<&str> = r.groups.iter().map(|g| g.conv_id.as_str()).collect();
    assert_eq!(
        kept,
        ids[..10].iter().map(String::as_str).collect::<Vec<_>>()
    );
    assert_eq!(r.groups.iter().map(|g| g.hits.len()).sum::<usize>(), 200);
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
    m.step(update(A, Some(&long), false), &o, 1);
    let effects = m.step(
        Event::Patch(ConvPatch {
            conv_id: A.into(),
            title: Some(format!("{long}🙂🙂")),
            ..ConvPatch::default()
        }),
        &o,
        2,
    );
    assert!(sent(effects).is_empty());
    m.step(update(A, Some("Other"), false), &o, 3);
    let effects = m.step(
        Event::Patch(ConvPatch {
            conv_id: A.into(),
            title: Some(format!("{long}🙂🙂")),
            ..ConvPatch::default()
        }),
        &o,
        4,
    );
    assert_eq!(
        sent(effects),
        vec![wire(json!({"convId": A, "title": long}))]
    );
    assert_eq!(patch::clip_title(&"字".repeat(70)).chars().count(), 60);
}

struct DedupingHost {
    rows: Vec<Conversation>,
    last: Vec<Conversation>,
}
impl DedupingHost {
    fn new(rows: Vec<Conversation>) -> Self {
        Self { last: vec![], rows }
    }
    fn quiet(rows: Vec<Conversation>) -> Self {
        Self {
            last: rows.clone(),
            rows,
        }
    }
    fn answer(&mut self, effects: &[Effect]) -> Vec<Envelope> {
        let mut out = vec![];
        for effect in effects {
            let p = match effect {
                Effect::Send(Envelope::ConvPatch(p)) => p,
                Effect::Send(Envelope::ConvList(_)) => {
                    out.push(Envelope::ConvList(ConvList {
                        conversations: Some(self.rows.clone()),
                        raw: self.rows.len(),
                    }));
                    continue;
                }
                _ => continue,
            };
            let Some(row) = self.rows.iter_mut().find(|r| r.conv_id == p.conv_id) else {
                continue;
            };
            if let Some(t) = &p.title {
                row.title = Some(if t.is_empty() {
                    "Auto".into()
                } else {
                    t.clone()
                });
            }
            if let Some(a) = p.archived {
                row.archived = a;
            }
            row.deleted |= p.deleted == Some(true);
            let row = row.clone();
            if self.last.contains(&row) {
                continue;
            }
            self.last.retain(|r| r.conv_id != row.conv_id);
            self.last.push(row.clone());
            out.push(Envelope::ConvUpdate(row));
        }
        out
    }
}

#[test]
fn a_repeated_rename_never_holds_up_the_next_load() {
    let (mut m, o) = online(vec![conv(A, false), conv(B, false)]);
    let mut host = DedupingHost::new(vec![conv(A, false), conv(B, false)]);
    let effects = m.step(Event::Patch(ConvPatch::rename(A, "X")), &o, 1);
    let answers = host.answer(&effects);
    assert_eq!(sent(effects).len(), 1);
    for e in answers {
        m.step(Event::Live(e), &o, 2);
    }
    let effects = m.step(Event::Patch(ConvPatch::rename(A, " X ")), &o, 3);
    assert!(host.answer(&effects).is_empty());
    assert!(sent(effects).is_empty());
    let effects = m.step(Event::Patch(ConvPatch::archive(A, false)), &o, 3);
    assert!(sent(effects).is_empty());
    let effects = m.step(Event::Open(Some(B.into())), &o, 4);
    assert!(history_sent(&effects, B));
    assert_eq!(title(&m, A), Some((Some("X".into()), false)));

    let (mut m, o) = online(vec![conv(A, false), conv(B, false)]);
    let mut host = DedupingHost::new(vec![conv(A, false), conv(B, false)]);
    let first = m.step(Event::Patch(ConvPatch::rename(A, "X")), &o, 1);
    let second = m.step(Event::Patch(ConvPatch::rename(A, "X")), &o, 2);
    assert!(sent(second).is_empty());
    for e in host.answer(&first) {
        m.step(Event::Live(e), &o, 3);
    }
    let effects = m.step(Event::Open(Some(B.into())), &o, 4);
    assert!(history_sent(&effects, B));
}

fn titled(id: &str, t: &str) -> Conversation {
    let mut c = conv(id, false);
    c.title = Some(t.into());
    c
}
fn feed(m: &mut Machine, o: &outbox::Machine, answers: Vec<Envelope>, now: u64) -> Vec<Effect> {
    let mut out = vec![];
    for e in answers {
        out.extend(m.step(Event::Live(e), o, now));
    }
    out
}

#[test]
fn restoring_a_cleared_title_reaches_a_deduplicating_host() {
    let rows = vec![titled(A, "X"), conv(B, false)];
    let (mut m, o) = online(rows.clone());
    let mut host = DedupingHost::quiet(rows);
    let clear = m.step(Event::Patch(ConvPatch::rename(A, "")), &o, 1);
    assert!(listed_sent(&clear));
    assert_eq!(title(&m, A), Some((None, false)));
    let again = m.step(Event::Patch(ConvPatch::rename(A, "X")), &o, 2);
    assert!(sent(again).is_empty());
    assert_eq!(title(&m, A), Some((Some("X".into()), false)));
    let answers = host.answer(&clear);
    let effects = feed(&mut m, &o, answers, 3);
    let restore = sent(effects);
    assert_eq!(restore, vec![wire(json!({"convId": A, "title": "X"}))]);
    let answers = host.answer(&[Effect::Send(decode(&restore[0]).unwrap())]);
    feed(&mut m, &o, answers, 4);
    assert_eq!(title(&m, A), Some((Some("X".into()), false)));
    let effects = m.step(Event::Open(Some(B.into())), &o, 5);
    assert!(history_sent(&effects, B));
}

#[test]
fn a_queued_rename_back_to_the_confirmed_title_is_dropped_after_a_failure() {
    let rows = vec![titled(A, "X"), conv(B, false)];
    let (mut m, o) = online(rows);
    let effects = m.step(Event::Patch(ConvPatch::rename(A, "Y")), &o, 1);
    assert_eq!(sent(effects).len(), 1);
    let effects = m.step(Event::Patch(ConvPatch::rename(A, "X")), &o, 2);
    assert!(sent(effects).is_empty());
    assert_eq!(title(&m, A), Some((Some("X".into()), false)));
    let effects = m.step(Event::Live(error(A)), &o, 3);
    assert!(failed(&effects));
    assert!(sent(effects).is_empty());
    assert_eq!(title(&m, A), Some((Some("X".into()), false)));
    let effects = m.step(Event::Open(Some(B.into())), &o, 4);
    assert!(history_sent(&effects, B));
}

#[test]
fn clearing_an_automatic_title_resolves_through_the_list() {
    let rows = vec![titled(A, "Auto"), conv(B, false)];
    let (mut m, o) = online(rows.clone());
    let mut host = DedupingHost::quiet(rows);
    let clear = m.step(Event::Patch(ConvPatch::rename(A, "")), &o, 1);
    assert!(clear
        .iter()
        .any(|e| matches!(e, Effect::Send(Envelope::ConvPatch(_)))));
    let effects = m.step(Event::Open(Some(B.into())), &o, 2);
    assert!(!history_sent(&effects, B));
    let answers = host.answer(&clear);
    assert!(answers.iter().all(|e| matches!(e, Envelope::ConvList(_))));
    let effects = feed(&mut m, &o, answers, 3);
    assert!(history_sent(&effects, B));
    assert!(!failed(&effects));
    assert_eq!(title(&m, A), Some((Some("Auto".into()), false)));
}

#[test]
fn another_devices_rename_does_not_resolve_a_clear() {
    let (mut m, o) = online(vec![titled(A, "Manual"), conv(B, false)]);
    m.step(Event::Patch(ConvPatch::rename(A, "")), &o, 1);
    m.step(Event::Open(Some(B.into())), &o, 2);
    let effects = m.step(update(A, Some("Remote"), false), &o, 3);
    assert!(!history_sent(&effects, B));
    let effects = m.step(Event::Live(error(A)), &o, 4);
    assert!(failed(&effects));
    assert!(!history_sent(&effects, B));
    assert_eq!(title(&m, A), Some((Some("Remote".into()), false)));
    let effects = m.step(list(vec![titled(A, "Remote"), conv(B, false)]), &o, 5);
    assert!(history_sent(&effects, B));
    assert_eq!(title(&m, A), Some((Some("Remote".into()), false)));
}

#[test]
fn a_late_patch_error_leaves_the_recovery_list_in_flight() {
    let (mut m, o) = online(vec![conv(A, false), conv(B, false)]);
    m.step(Event::Patch(ConvPatch::archive(A, true)), &o, 1);
    let effects = m.step(Event::Tick, &o, 30_001);
    assert!(listed_sent(&effects));
    let effects = m.step(Event::Live(error(A)), &o, 30_002);
    assert!(effects
        .iter()
        .any(|e| matches!(e, Effect::Failed(t) if t.contains("change this conversation"))));
    assert!(!effects
        .iter()
        .any(|e| matches!(e, Effect::Failed(t) if t.contains("refresh"))));
    assert_eq!(title(&m, A), Some((None, false)));
    m.step(list(vec![conv(A, true), conv(B, false)]), &o, 30_003);
    assert_eq!(title(&m, A), Some((None, true)));
    assert!(!m.due(90_000));
}

#[test]
fn another_devices_title_does_not_confirm_an_archive() {
    let (mut m, o) = online(vec![conv(A, false), conv(B, false)]);
    let effects = m.step(Event::Patch(ConvPatch::archive(A, true)), &o, 1);
    assert_eq!(sent(effects).len(), 1);
    let effects = m.step(Event::Open(Some(B.into())), &o, 2);
    assert!(!history_sent(&effects, B));
    let effects = m.step(update(A, Some("Elsewhere"), false), &o, 3);
    assert!(!history_sent(&effects, B));
    assert_eq!(title(&m, A), Some((Some("Elsewhere".into()), true)));
    let effects = m.step(Event::Live(error(A)), &o, 4);
    assert!(failed(&effects));
    assert!(history_sent(&effects, B));
    assert_eq!(title(&m, A), Some((Some("Elsewhere".into()), false)));

    let (mut m, o) = online(vec![conv(A, false), conv(B, false)]);
    m.step(Event::Patch(ConvPatch::archive(A, true)), &o, 1);
    m.step(Event::Open(Some(B.into())), &o, 2);
    m.step(update(A, Some("Elsewhere"), false), &o, 3);
    let effects = m.step(update(A, Some("Elsewhere"), true), &o, 4);
    assert!(history_sent(&effects, B));
    let effects = m.step(Event::Live(error(B)), &o, 5);
    assert!(!failed(&effects));
    assert_eq!(title(&m, A), Some((Some("Elsewhere".into()), true)));
}

#[test]
fn a_delete_never_follows_a_failed_archive() {
    let (mut m, o) = online(vec![conv(A, false), conv(B, false)]);
    let effects = m.step(Event::Patch(ConvPatch::archive(A, true)), &o, 1);
    assert_eq!(sent(effects).len(), 1);
    let effects = m.step(Event::Patch(ConvPatch::delete(A)), &o, 2);
    assert!(sent(effects).is_empty());
    assert_eq!(title(&m, A), None);
    let effects = m.step(Event::Live(error(A)), &o, 3);
    assert_eq!(
        effects
            .iter()
            .filter(|e| matches!(e, Effect::Failed(_)))
            .count(),
        2
    );
    assert!(sent(effects).is_empty());
    assert_eq!(title(&m, A), Some((None, false)));
    let effects = m.step(Event::Tick, &o, 60_000);
    assert!(sent(effects).is_empty());

    let (mut m, o) = online(vec![conv(A, false), conv(B, false)]);
    m.step(Event::Patch(ConvPatch::archive(A, true)), &o, 1);
    m.step(Event::Patch(ConvPatch::delete(A)), &o, 2);
    let effects = m.step(update(A, None, true), &o, 3);
    assert_eq!(
        sent(effects),
        vec![wire(json!({"convId": A, "deleted": true}))]
    );
}

#[test]
fn a_failed_recovery_list_restores_a_timed_out_delete() {
    let (mut m, o) = online(vec![conv(A, true), conv(B, false)]);
    m.step(Event::Patch(ConvPatch::delete(A)), &o, 1);
    let effects = m.step(Event::Tick, &o, 30_001);
    assert!(effects
        .iter()
        .any(|e| matches!(e, Effect::Send(Envelope::ConvList(_)))));
    assert_eq!(title(&m, A), None);
    let refused = Envelope::decode(
        br#"{"kind":"error","data":{"code":"internal","message":"store offline"}}"#,
    )
    .unwrap();
    let effects = m.step(Event::Live(refused), &o, 30_002);
    assert!(effects
        .iter()
        .any(|e| matches!(e, Effect::Failed(t) if t.contains("store offline"))));
    assert!(effects.iter().any(|e| matches!(e, Effect::Listed)));
    assert_eq!(title(&m, A), Some((None, true)));
    assert!(!m.due(120_000));
}

#[test]
fn receipts_and_tools_leave_search_results_alone() {
    let (mut m, o) = online(vec![conv(A, false)]);
    let before = m.revision();
    let delivered = Envelope::decode(
        format!(r#"{{"kind":"delivered","data":{{"convId":"{A}","messageId":"{B}"}}}}"#).as_bytes(),
    )
    .unwrap();
    m.step(Event::Live(delivered), &o, 1);
    assert_eq!(m.revision(), before);
}

#[test]
fn search_matches_hangul_in_either_form_and_whole_characters_only() {
    let composed = "\u{D55C}";
    let decomposed = "\u{1112}\u{1161}\u{11AB}";
    let (_, marks) = search::snippet(decomposed, &[composed.into()]);
    assert_eq!(marks, vec![[0, 3]]);
    let (_, marks) = search::snippet(&format!("x{composed}y"), &[decomposed.into()]);
    assert_eq!(marks, vec![[1, 2]]);
    let (_, marks) = search::snippet(decomposed, &["\u{D558}".into()]);
    assert!(marks.is_empty());
    let (_, marks) = search::snippet(composed, &["\u{D558}".into()]);
    assert!(marks.is_empty());
    let (_, marks) = search::snippet("ß", &["s".into()]);
    assert!(marks.is_empty());
    let (_, marks) = search::snippet("ßs", &["s".into()]);
    assert_eq!(marks, vec![[1, 2]]);
    let (_, marks) = search::snippet("cafe\u{301} x", &["café".into()]);
    assert_eq!(marks, vec![[0, 5]]);
    let (mut m, o) = online(vec![conv(A, false)]);
    m.step(Event::Open(Some(A.into())), &o, 1);
    m.step(page(A, None, vec![seq(A, 1, "Maß")], false), &o, 2);
    assert!(search::run(&m, "mas").unwrap().groups.is_empty());
    assert_eq!(search::run(&m, "MASS").unwrap().groups.len(), 1);
}

#[test]
fn search_resolves_mixed_unmatched_delimiters_in_linear_time() {
    let mixed = "*a_ ".repeat(100_000);
    let started = std::time::Instant::now();
    assert_eq!(search::plain(&mixed), mixed);
    let other = "~a* _b* ".repeat(50_000);
    assert_eq!(search::plain(&other), other);
    assert!(started.elapsed() < std::time::Duration::from_secs(5));
    assert_eq!(search::plain("*a _b* c_"), "a _b c_");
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
    assert!(sent(effects).is_empty());
    assert!(m.list.iter().all(|c| c.conv_id != A));
    assert!(search::run(&m, "keep").unwrap().groups.is_empty());

    let effects = m.step(page(B, None, vec![], false), &o, 5);
    assert!(effects
        .iter()
        .any(|e| matches!(e, Effect::Page { conv_id, .. } if conv_id == B)));
    assert_eq!(sent(effects).len(), 1);

    let effects = m.step(Event::Live(error(A)), &o, 6);
    assert!(effects
        .iter()
        .any(|e| matches!(e, Effect::Failed(t) if t.contains("disk full"))));
    assert!(m.list.iter().any(|c| c.conv_id == A && c.archived));
    assert_eq!(search::run(&m, "keep").unwrap().groups.len(), 1);

    m.step(Event::Patch(ConvPatch::rename(A, "New")), &o, 7);
    m.step(Event::Patch(ConvPatch::archive(A, false)), &o, 8);
    assert_eq!(title(&m, A), Some((Some("New".into()), false)));
    let effects = m.step(Event::Live(error(A)), &o, 9);
    assert_eq!(sent(effects).len(), 1);
    assert_eq!(title(&m, A), Some((None, false)));
    m.step(Event::Live(error(A)), &o, 9);
    assert_eq!(title(&m, A), Some((None, true)));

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
fn a_cached_search_hit_stays_fresh_until_the_newest_page_replaces_it() {
    let id = |n: u8| format!("00000000-0000-4000-8000-0000000000{n:02}");
    let (mut m, o) = online(vec![conv(A, false), conv(B, false)]);
    m.step(Event::Open(Some(A.into())), &o, 1);
    m.step(page(A, None, vec![seq(&id(1), 1, "needle")], true), &o, 2);
    m.step(Event::Open(Some(B.into())), &o, 3);
    m.step(page(B, None, vec![], false), &o, 4);
    let hit = search::run(&m, "needle").unwrap().groups[0].hits[0].clone();
    assert_eq!(hit.message_id, Some(id(1)));
    m.step(Event::Open(Some(A.into())), &o, 5);
    assert!(m.open.as_ref().unwrap().fresh);
    assert_eq!(ids(&m), vec![id(1)]);
    m.step(page(A, None, vec![seq(&id(40), 40, "later")], true), &o, 6);
    let open = m.open.as_ref().unwrap();
    assert!(!open.fresh && open.older_more);
    assert_eq!(ids(&m), vec![id(40)]);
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
