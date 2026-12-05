use yorozu_core::{
    events::{ConvList, Envelope, History, Reply},
    model::{Attachment, Conversation, Item},
    outbox, search,
    sync::{Event, Machine},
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
fn page(conv_id: &str, items: Vec<Item>) -> Event {
    Event::Live(Envelope::History(History {
        conv_id: conv_id.into(),
        before: None,
        items: Some(items),
        more: false,
    }))
}
fn seq(id: &str, n: i64, text: &str) -> Item {
    let mut i = Item::live("agent", id, text, n);
    i.seq = Some(n);
    i
}
fn opened(items: Vec<Item>) -> Machine {
    let (mut m, o) = online(vec![conv(A)]);
    m.step(Event::Open(Some(A.into())), &o, 1);
    m.step(page(A, items), &o, 2);
    m
}
fn marked(text: &str, term: &str) -> Vec<String> {
    let (s, marks) = search::snippet(text, &[term.into()]);
    let units: Vec<u16> = s.encode_utf16().collect();
    marks
        .iter()
        .map(|[a, b]| String::from_utf16(&units[*a..*b]).unwrap())
        .collect()
}
fn hits(m: &Machine, q: &str) -> usize {
    search::run(m, q)
        .unwrap()
        .groups
        .iter()
        .map(|g| g.hits.len())
        .sum()
}

#[test]
fn terms_and_snippets() {
    let terms = search::terms(r#"  alpha "two words" 「日本 語」 “x” "#);
    assert_eq!(terms, vec!["alpha", "two words", "日本 語", "x"]);
    let long = format!("{}needle {}", "lead ".repeat(20), "tail ".repeat(60));
    let (s, marks) = search::snippet(&long, &["NEEDLE".into()]);
    assert!(s.starts_with('…') && s.ends_with('…'), "{s}");
    assert!(s.chars().count() <= 162);
    assert_eq!(marks.len(), 1);
    assert_eq!(marked(&long, "NEEDLE"), vec!["needle"]);
    let (s, marks) = search::snippet("first\n\n  second ", &["x".into()]);
    assert_eq!(s, "first second");
    assert!(marks.is_empty());
}

#[test]
fn case_folds_fully_and_matches_whole_characters() {
    assert_eq!(marked("ﬀ", "ff"), vec!["ﬀ"]);
    let (_, marks) = search::snippet("ﬀ", &["ff".into()]);
    assert_eq!(marks, vec![[0, 1]]);
    assert_eq!(marked("ﬀ", "FF"), vec!["ﬀ"]);
    assert_eq!(marked("ſ", "s"), vec!["ſ"]);
    assert_eq!(marked("Meet at the Straße", "STRASSE"), vec!["Straße"]);
    assert!(marked("ß", "s").is_empty());
    assert_eq!(marked("ßs", "s"), vec!["s"]);
    assert_eq!(marked("ΟΔΟΣ", "οδος"), vec!["ΟΔΟΣ"]);
    assert_eq!(marked("🙂 CAFÉ résumé", "café"), vec!["CAFÉ"]);
    let (_, marks) = search::snippet("Cafe\u{301}", &["CAFÉ".into()]);
    assert_eq!(marks, vec![[0, 5]]);
    for (text, term) in [
        ("がっこう", "かっこう"),
        ("Café", "cafe"),
        ("한국어", "하"),
        ("a\u{315}\u{300}", "a"),
    ] {
        assert!(marked(text, term).is_empty(), "{term} in {text}");
    }
    let (_, marks) = search::snippet("a\u{315}\u{300}", &["à\u{315}".into()]);
    assert_eq!(marks, vec![[0, 3]]);
    let (_, marks) = search::snippet("\u{1112}\u{1161}\u{11AB}", &["\u{D55C}".into()]);
    assert_eq!(marks, vec![[0, 3]]);
    let m = opened(vec![seq(A, 1, "Maß"), seq(B, 2, "eﬀort")]);
    assert_eq!(hits(&m, "mas"), 0);
    assert_eq!(hits(&m, "MASS"), 1);
    assert_eq!(hits(&m, "effort"), 1);
}

#[test]
fn markdown_is_read_as_visible_text() {
    assert_eq!(
        search::plain(
            r"**Blue** _tent_ in `the garage`, see [the map](https://x.test/a_b) &amp; \*more\* snake_case 2 * 3"
        ),
        "Blue tent in the garage, see the map & *more* snake_case 2 * 3"
    );
    assert_eq!(search::plain("Send me *.pdf files"), "Send me *.pdf files");
    assert_eq!(search::plain("~~gone~~ and ~x"), "gone and ~x");
    assert_eq!(search::plain("*a _b* c_"), "a _b c_");
    assert_eq!(search::plain("[[a](u)](v)"), "a");
}

#[test]
fn only_valid_inline_links_hide_their_destination() {
    for (text, want) in [
        ("See [docs](two words)", "See [docs](two words)"),
        ("[a](<b c>)", "a"),
        (r#"[a](https://x.test "Title")"#, "a"),
        ("[a](u (t))", "a"),
        ("[a]()", "a"),
        ("[a](<b)", "[a](<b)"),
        ("[a](u t)", "[a](u t)"),
        (r#"See [docs](url "a \" b")"#, "See docs"),
        (r#"See [docs](url "a" )"#, "See docs"),
        ("See [docs](url 'a' b)", "See [docs](url 'a' b)"),
        (r#"See [docs](url "a)"#, r#"See [docs](url "a)"#),
        (r#"See [docs](url "a)b")"#, "See docs"),
        ("See [docs](url 'a)b') now", "See docs now"),
        ("[a](https://x.test/(y))", "a"),
        (
            r#"See [docs](url "a" garbage "b")"#,
            r#"See [docs](url "a" garbage "b")"#,
        ),
    ] {
        assert_eq!(search::plain(text), want, "{text}");
    }
    let m = opened(vec![
        seq(A, 1, r#"See [docs](https://x.test/q "a)b")"#),
        seq(B, 2, "See [docs](two words)"),
    ]);
    let r = search::run(&m, "docs").unwrap();
    assert_eq!(r.groups[0].hits[1].snippet, "See docs");
    assert_eq!(hits(&m, "x.test"), 0);
    assert_eq!(hits(&m, "a)b"), 0);
    assert_eq!(hits(&m, "\"two words\""), 1);
}

#[test]
fn hostile_markdown_stays_bounded() {
    let deep = format!("{}x{}", "[".repeat(5_000), "](u)".repeat(5_000));
    assert_eq!(search::plain(&deep), deep);
    let open = "[`*".repeat(40_000);
    assert_eq!(search::plain(&open), open);
    let mixed = "*a_ ".repeat(100_000);
    let started = std::time::Instant::now();
    assert_eq!(search::plain(&mixed), mixed);
    let titles = "[a](u \"".repeat(20_000);
    assert_eq!(search::plain(&titles), titles);
    assert!(started.elapsed() < std::time::Duration::from_secs(5));
}

#[test]
fn results_group_cached_messages_titles_and_attachments() {
    let (mut m, o) = online(vec![conv(A), conv(B)]);
    m.list[1].title = Some("Packing List".into());
    m.step(Event::Open(Some(A.into())), &o, 1);
    let mut user = Item::live("user", B, "Where is the Blue tent?", 5);
    user.seq = Some(1);
    let mut agent = Item::live("agent", A, "The **blue** tent is in the garage.", 6);
    agent.seq = Some(2);
    let mut file = Item::live("user", "00000000-0000-4000-8000-00000000000f", "", 7);
    file.seq = Some(3);
    file.attachments = vec![Attachment {
        name: "packing_list.pdf".into(),
    }];
    m.step(page(A, vec![user, agent, file]), &o, 2);
    m.step(Event::Open(Some(B.into())), &o, 3);
    assert!(search::run(&m, "  ").is_none());

    let r = search::run(&m, "blue TENT").unwrap();
    assert_eq!(r.groups.len(), 1);
    assert_eq!(r.groups[0].title, "Where is the Blue tent?");
    let found: Vec<_> = r.groups[0]
        .hits
        .iter()
        .map(|h| (h.message_id.as_deref(), h.ts, h.snippet.as_str()))
        .collect();
    assert_eq!(
        found,
        vec![
            (Some(A), 6, "The blue tent is in the garage."),
            (Some(B), 5, "Where is the Blue tent?")
        ]
    );

    let r = search::run(&m, "packing").unwrap();
    assert_eq!(r.groups.len(), 2);
    assert_eq!(r.groups[0].hits[0].snippet, "📎 packing_list.pdf");
    let titled = r.groups.iter().find(|g| g.conv_id == B).unwrap();
    assert_eq!(titled.hits[0].message_id, None);
    assert_eq!(titled.hits[0].snippet, "Packing List");
    assert!(search::run(&m, "nothing").unwrap().groups.is_empty());
}

#[test]
fn background_replies_are_found_and_erased_conversations_are_not() {
    let (mut m, o) = online(vec![conv(A), conv(B)]);
    m.step(Event::Open(Some(A.into())), &o, 1);
    m.step(page(A, vec![seq(A, 1, "kept here")]), &o, 2);
    m.step(Event::Open(Some(B.into())), &o, 3);
    let before = m.revision();
    m.step(
        Event::Live(Envelope::Reply(Reply {
            conv_id: A.into(),
            message_id: B.into(),
            text: "background answer".into(),
            ts: 50,
        })),
        &o,
        4,
    );
    assert!(m.revision() > before);
    assert_eq!(search::run(&m, "background").unwrap().groups[0].conv_id, A);
    assert_eq!(hits(&m, "kept"), 1);
    let mut gone = conv(A);
    gone.deleted = true;
    m.step(Event::Live(Envelope::ConvUpdate(gone)), &o, 5);
    assert_eq!(hits(&m, "kept"), 0);
    assert!(m.items(A).is_empty());
}

#[test]
fn receipts_leave_the_search_revision_alone() {
    let (mut m, o) = online(vec![conv(A)]);
    let before = m.revision();
    let delivered = Envelope::decode(
        format!(r#"{{"kind":"delivered","data":{{"convId":"{A}","messageId":"{B}"}}}}"#).as_bytes(),
    )
    .unwrap();
    m.step(Event::Live(delivered), &o, 1);
    m.step(Event::Tick, &o, 2);
    assert_eq!(m.revision(), before);
}

#[test]
fn equal_timestamps_break_by_conversation_id_and_results_are_capped() {
    let id = |n: u32| format!("00000000-0000-4000-8000-{n:012}");
    let ids: Vec<String> = (1..=11).map(id).collect();
    let (mut m, o) = online(ids.iter().map(|i| conv(i)).collect());
    for (k, conv_id) in ids.iter().enumerate().rev() {
        for j in 0..21 {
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
    assert!(r.groups.iter().all(|g| g.hits.len() == 20));
}
