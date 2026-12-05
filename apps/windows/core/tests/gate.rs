use yorozu_core::{
    events::{Envelope, History},
    gate::{Gate, Listing, Verdict, LIST_CAP, TOMBSTONES},
    model::Item,
    outbox,
    sync::{Event, Machine},
};
#[test]
fn listing_is_full_only_below_the_cap_with_every_row_decoded() {
    assert_eq!(Listing::of(0, 0), Listing::Full);
    assert_eq!(Listing::of(LIST_CAP - 1, LIST_CAP - 1), Listing::Full);
    assert_eq!(Listing::of(LIST_CAP, LIST_CAP), Listing::Partial);
    assert_eq!(Listing::of(3, 2), Listing::Partial);
}
#[test]
fn known_chats_hold_until_proof_and_local_ones_send() {
    let mut g = Gate::default();
    g.learn("x");
    assert!(g.create("y"));
    assert_eq!(
        (g.verdict("x"), g.verdict("y")),
        (Verdict::Hold, Verdict::Send)
    );
    g.transmitted("y");
    assert_eq!(g.verdict("y"), Verdict::Send);
    g.session_lost();
    assert_eq!(g.verdict("y"), Verdict::Hold);
    assert!(g.listed(["y"], Listing::Partial).is_empty());
    assert_eq!(
        (g.verdict("x"), g.verdict("y")),
        (Verdict::Hold, Verdict::Send)
    );
    assert_eq!(g.listed(["y"], Listing::Full), vec!["x".to_string()]);
    assert_eq!(g.verdict("x"), Verdict::Drop);
}
#[test]
fn pending_settles_only_on_deletion_or_a_failure_then_proof() {
    let mut g = Gate::default();
    g.learn("x");
    assert!(g.begin_delete("x"));
    assert_eq!(g.verdict("x"), Verdict::Pending);
    assert!(g.hidden("x"));
    g.listed(["x"], Listing::Full);
    g.prove("x");
    g.session_lost();
    g.listed(std::iter::empty(), Listing::Partial);
    assert_eq!(g.verdict("x"), Verdict::Pending);
    g.delete_failed("x");
    assert_eq!(g.verdict("x"), Verdict::Pending);
    g.prove("x");
    assert_eq!(g.verdict("x"), Verdict::Send);
    g.begin_delete("x");
    g.delete_failed("x");
    g.listed(std::iter::empty(), Listing::Full);
    assert_eq!(g.verdict("x"), Verdict::Drop);
}
#[test]
fn deleted_is_never_lifted_and_the_oldest_tombstone_is_evicted() {
    let mut g = Gate::default();
    g.begin_delete("x");
    g.delete("x");
    g.prove("x");
    g.learn("x");
    g.listed(["x"], Listing::Full);
    assert!(!g.create("x"));
    assert!(!g.begin_delete("x"));
    assert_eq!(g.verdict("x"), Verdict::Drop);
    for n in 0..TOMBSTONES {
        g.delete(&n.to_string());
    }
    assert_eq!(g.verdict("x"), Verdict::Send);
    assert_eq!(g.verdict("0"), Verdict::Drop);
}
fn error(conv: &str) -> Envelope {
    Envelope::decode(
        format!(
            r#"{{"kind":"error","data":{{"code":"internal","message":"x","convId":"{conv}"}}}}"#
        )
        .as_bytes(),
    )
    .unwrap()
}
fn page(conv: &str) -> Envelope {
    Envelope::History(History {
        conv_id: conv.into(),
        before: None,
        items: Some(vec![Item::live("agent", "a", "t", 1)]),
        more: false,
    })
}
fn setup() -> (Machine, outbox::Machine) {
    let mut m = Machine::default();
    let o = outbox::Machine::default();
    m.step(Event::SessionOpened, &o, 0);
    m.step(
        Event::Live(
            Envelope::decode(br#"{"kind":"conv_list","data":{"conversations":[]}}"#).unwrap(),
        ),
        &o,
        1,
    );
    m.step(Event::Open(Some("x".into())), &o, 2);
    (m, o)
}
#[test]
fn a_scoped_error_matching_a_history_flight_never_fails_the_delete() {
    let (mut m, o) = setup();
    m.gate.begin_delete("x");
    m.step(Event::Live(error("x")), &o, 3);
    m.gate.prove("x");
    assert_eq!(m.gate.verdict("x"), Verdict::Pending);
    m.step(Event::Live(error("x")), &o, 4);
    m.gate.prove("x");
    assert_eq!(m.gate.verdict("x"), Verdict::Send);
}
#[test]
fn an_expired_history_absorbs_one_scoped_error_or_page_in_either_order() {
    for page_first in [false, true] {
        let (mut m, o) = setup();
        m.step(Event::Tick, &o, 30_002);
        m.gate.begin_delete("x");
        let unscoped =
            Envelope::decode(br#"{"kind":"error","data":{"code":"internal","message":"x"}}"#)
                .unwrap();
        m.step(Event::Live(unscoped), &o, 30_003);
        let first = if page_first { page("x") } else { error("x") };
        m.step(Event::Live(first), &o, 30_004);
        m.gate.prove("x");
        assert_eq!(m.gate.verdict("x"), Verdict::Pending);
        m.step(Event::Live(error("x")), &o, 30_005);
        m.gate.prove("x");
        assert_eq!(m.gate.verdict("x"), Verdict::Send);
    }
}
