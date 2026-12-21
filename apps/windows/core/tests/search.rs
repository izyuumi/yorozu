use yorozu_core::{
    events::{ConvList, Envelope, History, Message, Reply},
    model::{Attachment, Conversation, Item},
    outbox, search,
    sync::{Event, Machine},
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
fn page(conv_id: &str, items: Vec<Item>) -> Event {
    Event::Live(Envelope::History(History {
        request_id: None,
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
    assert!(marked("ı", "i").is_empty());
    assert_eq!(marked("ı i", "i"), vec!["i"]);
    assert!(marked("ß", "s").is_empty());
    assert_eq!(marked("ßs", "s"), vec!["s"]);
    assert_eq!(marked("ΟΔΟΣ", "οδος"), vec!["ΟΔΟΣ"]);
    assert_eq!(marked("🙂 CAFÉ résumé", "café"), vec!["CAFÉ"]);
    let (_, marks) = search::snippet("Cafe\u{301}", &["CAFÉ".into()]);
    assert_eq!(marks, vec![[0, 5]]);
    assert!(marked("한국어", "하").is_empty());
    for (text, term, want) in [
        ("Meet at the STRAẞE", "STRASSE", "STRAẞE"),
        ("Meet at the café", "cafe", "café"),
        ("Meet at the cafe", "café", "cafe"),
        ("Café", "CAFE", "Café"),
        ("ＡＢＣ", "abc", "ＡＢＣ"),
        ("abc", "ＡＢＣ", "abc"),
        ("カタカナで書く", "ｶﾀｶﾅ", "カタカナ"),
        ("ｶﾞｯｺｳ", "ガッコウ", "ｶﾞｯｺｳ"),
        ("がっこう", "かっこう", "がっこう"),
        ("a\u{315}\u{300}", "a", "a\u{315}\u{300}"),
        ("abc\u{3000}d", "c d", "c\u{3000}d"),
    ] {
        assert_eq!(marked(text, term), vec![want], "{term} in {text}");
    }
    let (_, marks) = search::snippet("🙂 STRAẞE ＡＢＣ", &["strasse".into(), "abc".into()]);
    assert_eq!(marks, vec![[3, 9], [10, 13]]);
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
fn named_entities_decode_like_commonmark() {
    assert_eq!(search::plain("Copyright &copy; 2026"), "Copyright © 2026");
    assert_eq!(
        search::plain("&ngE; &CounterClockwiseContourIntegral;"),
        "≧̸ ∳"
    );
    assert_eq!(
        search::plain("&#0; &#xD800; &#65; &#x1F642;"),
        "\u{FFFD} \u{FFFD} A 🙂"
    );
    assert_eq!(
        search::plain("&bogus; &copy &#12345678; &#x; &amp;"),
        "&bogus; &copy &#12345678; &#x; &"
    );
    let m = opened(vec![seq(A, 1, "Copyright &copy; the owner")]);
    let r = search::run(&m, "©").unwrap();
    assert_eq!(r.groups[0].hits[0].snippet, "Copyright © the owner");
    assert_eq!(r.groups[0].hits[0].highlights, vec![[10, 11]]);
    assert_eq!(hits(&m, "copy"), 1);
    assert_eq!(hits(&m, "&copy;"), 0);
}

#[test]
fn only_valid_inline_links_hide_their_destination() {
    for (text, want) in [
        ("See [docs](two words)", "See [docs](two words)"),
        ("[a](<b c>)", "a"),
        ("[press `]` now](hidden.example)", "press ] now"),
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
        id: "att-packing-list".into(),
        name: "packing_list.pdf".into(),
        mime: "application/pdf".into(),
        size: 1,
        uploaded: None,
        failure: None,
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
            presentation: None,
            attachments: None,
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
                    presentation: None,
                    attachments: None,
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

fn newest(conv_id: &str, items: Vec<Item>, more: bool) -> Event {
    Event::Live(Envelope::History(History {
        request_id: None,
        conv_id: conv_id.into(),
        before: None,
        items: Some(items),
        more,
    }))
}
fn n(k: i64, text: &str) -> Item {
    seq(&format!("00000000-0000-4000-8000-{k:012}"), k, text)
}
fn seqs(m: &Machine) -> Vec<i64> {
    m.items(A).iter().filter_map(|i| i.seq).collect()
}

#[test]
fn reopening_offline_shows_the_cached_transcript() {
    let (mut m, o) = online(vec![conv(A), conv(B)]);
    m.step(Event::Open(Some(A.into())), &o, 1);
    m.step(page(A, vec![n(1, "kept offline")]), &o, 2);
    m.step(Event::Open(Some(B.into())), &o, 3);
    m.step(Event::SessionLost, &o, 4);
    m.step(Event::Open(Some(A.into())), &o, 5);
    assert_eq!(m.open.as_ref().unwrap().items.len(), 1);
    assert_eq!(search::run(&m, "offline").unwrap().groups[0].conv_id, A);
}

#[test]
fn a_newest_page_refresh_keeps_older_cached_pages() {
    let (mut m, o) = online(vec![conv(A), conv(B)]);
    m.step(Event::Open(Some(A.into())), &o, 1);
    m.step(newest(A, vec![n(3, "c"), n(4, "d")], true), &o, 2);
    m.step(Event::Older(A.into()), &o, 3);
    let older = Event::Live(Envelope::History(History {
        request_id: None,
        conv_id: A.into(),
        before: Some(3),
        items: Some(vec![n(1, "oldest note"), n(2, "b")]),
        more: false,
    }));
    m.step(older, &o, 4);
    assert_eq!(seqs(&m), vec![1, 2, 3, 4]);
    m.step(Event::Open(Some(B.into())), &o, 5);
    m.step(newest(B, vec![], false), &o, 5);
    m.step(Event::Open(Some(A.into())), &o, 6);
    assert_eq!(seqs(&m), vec![1, 2, 3, 4]);
    m.step(newest(A, vec![n(4, "d"), n(5, "e")], true), &o, 7);
    assert_eq!(seqs(&m), vec![1, 2, 3, 4, 5]);
    m.step(Event::Open(Some(B.into())), &o, 8);
    m.step(newest(B, vec![], false), &o, 8);
    assert_eq!(hits(&m, "oldest"), 1);

    m.step(Event::Open(Some(A.into())), &o, 9);
    m.step(newest(A, vec![n(9, "far")], true), &o, 10);
    assert_eq!(seqs(&m), vec![1, 2, 3, 4, 5, 9]);
    assert_eq!(hits(&m, "oldest"), 1);
    m.step(Event::Open(Some(B.into())), &o, 11);
    m.step(newest(B, vec![], false), &o, 11);
    assert_eq!(hits(&m, "oldest"), 1);
    m.step(Event::Open(Some(A.into())), &o, 12);
    m.step(newest(A, vec![n(9, "far"), n(10, "near")], true), &o, 13);
    assert_eq!(older_request(&mut m, &o, 14), Some(9));
    m.step(older_page(vec![n(7, "g"), n(8, "h")], 9, true), &o, 15);
    assert_eq!(older_request(&mut m, &o, 16), Some(7));
    m.step(older_page(vec![n(5, "e"), n(6, "f")], 7, true), &o, 17);
    assert_eq!(seqs(&m), vec![1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    assert_eq!(older_request(&mut m, &o, 18), Some(5));
}

fn older_page(items: Vec<Item>, before: i64, more: bool) -> Event {
    Event::Live(Envelope::History(History {
        request_id: None,
        conv_id: A.into(),
        before: Some(before),
        items: Some(items),
        more,
    }))
}

fn older_request(m: &mut Machine, o: &outbox::Machine, now: u64) -> Option<i64> {
    m.step(Event::Older(A.into()), o, now)
        .iter()
        .find_map(|e| match e {
            yorozu_core::sync::Effect::Send(Envelope::History(h)) => h.before,
            _ => None,
        })
}

#[test]
fn reconnecting_with_the_chat_open_merges_an_overlapping_page() {
    let (mut m, o) = online(vec![conv(A)]);
    m.step(Event::Open(Some(A.into())), &o, 1);
    m.step(newest(A, vec![n(3, "c"), n(4, "d")], true), &o, 2);
    m.step(Event::Older(A.into()), &o, 3);
    m.step(
        older_page(vec![n(1, "oldest note"), n(2, "b")], 3, false),
        &o,
        4,
    );
    assert_eq!(seqs(&m), vec![1, 2, 3, 4]);
    m.step(Event::SessionLost, &o, 5);
    m.step(Event::SessionOpened(false), &o, 6);
    m.step(
        Event::Live(Envelope::ConvList(ConvList {
            raw: 1,
            conversations: Some(vec![conv(A)]),
        })),
        &o,
        7,
    );
    m.step(newest(A, vec![n(4, "d"), n(5, "e")], true), &o, 8);
    assert_eq!(seqs(&m), vec![1, 2, 3, 4, 5]);
    assert_eq!(hits(&m, "oldest"), 1);
}

#[test]
fn next_line_and_other_unicode_spaces_make_no_terms() {
    for space in [
        '\u{85}', '\u{a0}', '\u{1680}', '\u{2003}', '\u{2028}', '\u{202f}', '\u{3000}',
    ] {
        let q = format!("{space}");
        assert!(search::terms(&q).is_empty(), "{:?}", q);
        assert_eq!(search::terms(&format!("a{space}b")), vec!["a", "b"]);
        assert_eq!(search::terms(&format!("\"{space}\"")), Vec::<String>::new());
    }
    let m = opened(vec![seq(A, 1, "a\u{85}b")]);
    assert!(search::run(&m, "\u{85}").is_none());
    assert!(search::run(&m, " \u{85}\u{3000} ").is_none());
    assert_eq!(search::terms("\u{feff}"), vec!["\u{feff}"]);
}

#[test]
fn legacy_pagination_crosses_cached_rows_before_the_second_gap() {
    let (mut m, o) = online(vec![conv(A)]);
    m.step(Event::Open(Some(A.into())), &o, 1);
    let rows = |lo, hi| (lo..=hi).map(|i| n(i, "returning message")).collect();
    m.step(newest(A, rows(1, 60), false), &o, 2);
    for (tick, lo, hi) in [(3, 121, 180), (6, 241, 300)] {
        m.step(Event::SessionLost, &o, tick);
        m.step(Event::SessionOpened(false), &o, tick + 1);
        m.step(
            Event::Live(Envelope::ConvList(ConvList {
                raw: 1,
                conversations: Some(vec![conv(A)]),
            })),
            &o,
            tick + 1,
        );
        m.step(newest(A, rows(lo, hi), true), &o, tick + 2);
    }
    assert_eq!(older_request(&mut m, &o, 9), Some(241));
    m.step(older_page(rows(181, 240), 241, true), &o, 10);
    assert_eq!(older_request(&mut m, &o, 11), Some(181));
    m.step(older_page(rows(121, 180), 181, true), &o, 12);
    assert_eq!(older_request(&mut m, &o, 13), Some(121));
    m.step(older_page(rows(61, 120), 121, true), &o, 14);
    assert_eq!(seqs(&m), (1..=300).collect::<Vec<_>>());
    assert_eq!(older_request(&mut m, &o, 15), Some(61));
    m.step(older_page(rows(1, 60), 61, false), &o, 16);
    assert_eq!(older_request(&mut m, &o, 17), None);
}

#[test]
fn empty_reconnect_reconciles_unlisted_history_without_losing_pending_input() {
    for (listed, raw, old_hits) in [(false, 0, 0), (true, 1, 1), (false, 2000, 1), (false, 1, 1)] {
        let (mut m, mut o) = online(vec![conv(A)]);
        m.step(Event::Open(Some(A.into())), &o, 1);
        m.step(page(A, vec![n(1, "removed cached reply")]), &o, 2);
        m.step(Event::SessionLost, &o, 3);
        let pending = Message {
            conv_id: A.into(),
            message_id: B.into(),
            text: "pending offline draft".into(),
            attachments: None,
            reply_to: None,
        };
        o.step(outbox::Event::Send(pending.clone()));
        m.step(Event::Outgoing(pending), &o, 4);
        m.step(Event::SessionOpened(false), &o, 5);
        m.step(
            Event::Live(Envelope::ConvList(ConvList {
                raw,
                conversations: Some(if listed { vec![conv(A)] } else { vec![] }),
            })),
            &o,
            6,
        );
        assert_eq!(hits(&m, "removed"), 1, "a list alone is not enough");
        m.step(page(A, vec![]), &o, 7);
        assert_eq!(hits(&m, "removed"), old_hits, "listed={listed} raw={raw}");
        assert_eq!(hits(&m, "pending"), 1);
        assert!(o.pending(A, Some(B)));
    }
}
