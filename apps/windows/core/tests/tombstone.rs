use yorozu_core::{
    events::{ConvList, Envelope, ErrorInfo, History, Reply},
    model::{Conversation, Item},
    outbox,
    reads::Gate,
    sync::{Effect, Event, Machine, REMOVED, UNCONFIRMED},
    tombstone::{Set, State, LIMIT},
};
fn conv(id: &str) -> Conversation {
    Conversation {
        conv_id: id.into(),
        updated_at: 1,
        title: None,
        archived: false,
        deleted: false,
    }
}
fn deleted(id: &str) -> Envelope {
    Envelope::ConvUpdate(Conversation {
        deleted: true,
        ..conv(id)
    })
}
fn archived(id: &str) -> Envelope {
    Envelope::ConvUpdate(Conversation {
        archived: true,
        ..conv(id)
    })
}
fn list(ids: &[&str]) -> Envelope {
    Envelope::ConvList(ConvList {
        conversations: Some(ids.iter().map(|c| conv(c)).collect()),
        raw: ids.len(),
    })
}
fn capped(with: &[&str]) -> Envelope {
    let mut rows: Vec<_> = (0..2000 - with.len())
        .map(|n| conv(&format!("other{n}")))
        .collect();
    rows.extend(with.iter().map(|c| conv(c)));
    Envelope::ConvList(ConvList {
        raw: rows.len(),
        conversations: Some(rows),
    })
}
fn page(c: &str) -> Envelope {
    let mut item = Item::live("agent", "m", "text", 1);
    item.seq = Some(1);
    Envelope::History(History {
        conv_id: c.into(),
        before: None,
        items: Some(vec![item]),
        more: false,
    })
}
fn reply(c: &str) -> Envelope {
    Envelope::Reply(Reply {
        conv_id: c.into(),
        message_id: "late".into(),
        text: "late".into(),
        ts: 5,
    })
}
fn error(conv: Option<&str>) -> Envelope {
    let data = match conv {
        Some(c) => serde_json::json!({"code":"internal","message":"m","convId":c}),
        None => serde_json::json!({"code":"internal","message":"m"}),
    };
    Envelope::decode(&serde_json::to_vec(&serde_json::json!({"kind":"error","data":data})).unwrap())
        .unwrap()
}
fn ids(m: &Machine) -> Vec<&str> {
    let mut ids: Vec<_> = m.list.iter().map(|c| c.conv_id.as_str()).collect();
    ids.sort();
    ids
}
fn shows(m: &Machine, id: &str) -> bool {
    m.list.iter().any(|c| c.conv_id == id)
}
fn sends(effects: &[Effect]) -> Vec<String> {
    effects
        .iter()
        .filter_map(|e| match e {
            Effect::Send(Envelope::ConvList(_)) => Some("list".into()),
            Effect::Send(Envelope::History(h)) => Some(format!("history {}", h.conv_id)),
            _ => None,
        })
        .collect()
}
fn notices(effects: &[Effect]) -> Vec<&'static str> {
    effects
        .iter()
        .filter_map(|e| match e {
            Effect::Notice(text) => Some(*text),
            _ => None,
        })
        .collect()
}
struct Host {
    m: Machine,
    o: outbox::Machine,
}
impl Host {
    fn online(rows: &[&str]) -> Self {
        let mut h = Self {
            m: Machine::default(),
            o: outbox::Machine::default(),
        };
        assert_eq!(sends(&h.step(Event::SessionOpened, 0)), ["list"]);
        h.live(list(rows), 1);
        h
    }
    fn step(&mut self, e: Event, now: u64) -> Vec<Effect> {
        self.m.step(e, &self.o, now)
    }
    fn live(&mut self, e: Envelope, now: u64) -> Vec<Effect> {
        self.step(Event::Live(e), now)
    }
    fn open(&self) -> Option<&str> {
        self.m.open.as_ref().map(|o| o.conv_id.as_str())
    }
}
#[test]
fn set_is_bounded_and_deleted_is_never_lifted() {
    let mut t = Set::default();
    for n in 0..=LIMIT {
        t.confirm(&n.to_string());
    }
    assert!(!t.blocks("0"));
    assert!(t.blocks("1"));
    assert!(t.blocks(&LIMIT.to_string()));
    assert!(!t.host_has("1"));
    t.begin("1", 0);
    assert_eq!(t.state("1"), Some(State::Deleted));
    assert!(!t.fail("1"));
    let mut rows = vec![conv("1"), conv("0")];
    t.hide(&mut rows);
    assert_eq!(rows, vec![conv("0")]);
}
#[test]
fn error_conv_id_is_read_from_old_and_new_hosts_and_never_sent() {
    for (e, conv_id) in [
        (error(None), None),
        (error(Some("x")), Some("x".to_owned())),
    ] {
        assert_eq!(
            e,
            Envelope::Error(ErrorInfo {
                code: "internal".into(),
                message: "m".into(),
                conv_id,
            })
        );
        let wire: serde_json::Value = serde_json::to_value(&e).unwrap();
        assert!(wire["data"].get("convId").is_none());
    }
}
#[test]
fn late_reply_history_list_and_update_never_recreate_a_deleted_chat() {
    let mut h = Host::online(&["c", "keep"]);
    h.step(Event::Open(Some("c".into())), 2);
    h.live(page("c"), 3);
    let effects = h.live(deleted("c"), 4);
    assert_eq!(notices(&effects), [REMOVED]);
    assert!(h.m.open.is_none());
    assert!(h
        .live(reply("c"), 5)
        .iter()
        .all(|e| matches!(e, Effect::Send(_))));
    assert!(sends(&h.step(Event::Open(Some("c".into())), 6)).is_empty());
    assert!(h.m.open.is_none());
    h.live(page("c"), 7);
    h.step(Event::SessionLost, 8);
    assert_eq!(sends(&h.step(Event::SessionOpened, 9)), ["list"]);
    h.live(list(&["c", "keep"]), 10);
    assert_eq!(ids(&h.m), ["keep"]);
    h.step(Event::SessionLost, 11);
    h.step(Event::SessionOpened, 12);
    h.live(capped(&["c", "keep"]), 13);
    assert!(!shows(&h.m, "c"));
    h.live(Envelope::ConvUpdate(conv("c")), 14);
    assert!(!shows(&h.m, "c"));
    assert!(h.m.open.is_none());
    assert_eq!(h.m.deletion("c"), Some(State::Deleted));
    assert_eq!(h.m.gate("c"), Gate::Drop);
}
#[test]
fn delayed_history_answer_for_a_chat_deleted_while_it_was_requested() {
    let mut h = Host::online(&["c", "b"]);
    assert_eq!(
        sends(&h.step(Event::Open(Some("c".into())), 2)),
        ["history c"]
    );
    assert_eq!(notices(&h.live(deleted("c"), 3)), [REMOVED]);
    assert!(sends(&h.step(Event::Open(Some("b".into())), 4)).is_empty());
    assert_eq!(sends(&h.live(page("c"), 5)), ["history b"]);
    assert_eq!(ids(&h.m), ["b"]);
    assert_eq!(h.open(), Some("b"));
    assert_eq!(h.m.gate("c"), Gate::Drop);
}
#[test]
fn deleting_the_open_chat_closes_it_once_and_a_stale_open_leaves_the_other_chat() {
    let mut h = Host::online(&["a", "b"]);
    h.step(Event::Open(Some("a".into())), 2);
    h.live(page("a"), 3);
    assert_eq!(notices(&h.step(Event::Delete("a".into()), 4)), [REMOVED]);
    assert!(h.m.open.is_none());
    h.step(Event::Open(Some("b".into())), 5);
    assert!(h.step(Event::Open(Some("a".into())), 6).is_empty());
    assert_eq!(h.open(), Some("b"));
}
#[test]
fn reply_for_a_chat_pending_delete_does_not_recreate_it() {
    let mut h = Host::online(&["c"]);
    h.step(Event::Delete("c".into()), 2);
    assert!(h.m.list.is_empty());
    h.live(reply("c"), 3);
    h.live(page("c"), 4);
    assert!(h.m.list.is_empty());
    assert!(h.m.open.is_none());
}
#[test]
fn pending_delete_survives_timeouts_disconnect_errors_and_capped_omission() {
    let mut h = Host::online(&["a", "x"]);
    assert!(h.step(Event::Delete("x".into()), 2).is_empty());
    assert_eq!(ids(&h.m), ["a"]);
    assert!(!h.m.due(30_001));
    assert!(h.m.due(30_002));
    let first = h.step(Event::Tick, 30_002);
    assert_eq!(notices(&first), [UNCONFIRMED]);
    assert_eq!(sends(&first), ["list"]);
    let second = h.step(Event::Tick, 60_002);
    assert!(notices(&second).is_empty());
    assert_eq!(sends(&second), ["list"]);
    assert_eq!(ids(&h.m), ["a"]);
    h.step(Event::SessionLost, 60_003);
    assert_eq!(h.m.deletion("x"), Some(State::Pending { failed: false }));
    assert_eq!(sends(&h.step(Event::SessionOpened, 60_004)), ["list"]);
    h.live(error(None), 60_005);
    assert_eq!(ids(&h.m), ["a"]);
    h.live(error(Some("a")), 60_006);
    assert_eq!(sends(&h.step(Event::Tick, 90_002)), ["list"]);
    h.live(capped(&["a"]), 90_003);
    assert!(shows(&h.m, "a") && !shows(&h.m, "x"));
    assert_eq!(sends(&h.step(Event::Tick, 120_002)), ["list"]);
    h.live(list(&["a", "x"]), 120_003);
    assert_eq!(ids(&h.m), ["a"]);
    assert_eq!(h.m.deletion("x"), Some(State::Pending { failed: false }));
    h.live(Envelope::ConvUpdate(conv("x")), 120_004);
    assert_eq!(ids(&h.m), ["a", "x"]);
    assert_eq!(h.m.deletion("x"), None);
    assert!(!h.m.due(u64::MAX - 1));
}
#[test]
fn short_or_partial_lists_never_settle_a_pending_delete() {
    let mut h = Host::online(&["a", "x", "y"]);
    h.step(Event::Delete("x".into()), 2);
    h.step(Event::Delete("y".into()), 2);
    assert_eq!(sends(&h.live(error(Some("x")), 3)), ["list"]);
    h.live(list(&["a"]), 4);
    let partial =
        serde_json::json!({"kind":"conv_list","data":{"conversations":[{"convId":"bad"}]}});
    h.step(Event::Tick, 30_002);
    h.live(
        Envelope::decode(&serde_json::to_vec(&partial).unwrap()).unwrap(),
        30_003,
    );
    assert_eq!(ids(&h.m), ["a"]);
    for id in ["x", "y"] {
        assert!(matches!(h.m.deletion(id), Some(State::Pending { .. })));
    }
    assert_eq!(h.m.deletion("a"), None);
    assert!(h.m.due(60_002));
    h.live(Envelope::ConvUpdate(conv("x")), 60_003);
    h.live(deleted("y"), 60_004);
    assert_eq!(ids(&h.m), ["a", "x"]);
    assert_eq!(h.m.deletion("y"), Some(State::Deleted));
    assert!(!h.m.due(u64::MAX - 1));
}
#[test]
fn failed_delete_comes_back_only_when_a_list_shows_it() {
    let mut h = Host::online(&["a", "x", "y"]);
    h.step(Event::Delete("x".into()), 2);
    h.step(Event::Delete("y".into()), 2);
    assert_eq!(sends(&h.step(Event::Tick, 30_002)), ["list"]);
    h.live(capped(&["a", "x", "y"]), 30_003);
    assert!(!shows(&h.m, "x") && !shows(&h.m, "y"));
    assert_eq!(sends(&h.live(error(Some("x")), 30_004)), ["list"]);
    h.live(capped(&["a", "y"]), 30_005);
    assert!(!shows(&h.m, "x") && !shows(&h.m, "y"));
    assert_eq!(h.m.deletion("x"), Some(State::Pending { failed: true }));
    assert_eq!(sends(&h.live(error(Some("y")), 30_006)), ["list"]);
    h.live(list(&["a", "x", "y"]), 30_007);
    assert_eq!(ids(&h.m), ["a", "x", "y"]);
    h.step(Event::Delete("x".into()), 30_008);
    assert_eq!(sends(&h.live(error(Some("x")), 30_009)), ["list"]);
    h.live(list(&["a", "y"]), 30_010);
    assert_eq!(ids(&h.m), ["a", "y"]);
    assert_eq!(h.m.deletion("x"), Some(State::Pending { failed: true }));
    h.live(deleted("x"), 30_011);
    assert_eq!(h.m.deletion("x"), Some(State::Deleted));
}
#[test]
fn archived_update_settles_a_pending_delete_and_keeps_the_chat_hidden() {
    let mut h = Host::online(&["a", "x"]);
    h.step(Event::Delete("x".into()), 2);
    h.live(archived("x"), 3);
    assert_eq!(h.m.deletion("x"), None);
    assert_eq!(ids(&h.m), ["a"]);
    assert!(!h.m.due(u64::MAX - 1));
    assert!(notices(&h.step(Event::Tick, 30_002)).is_empty());
}
#[test]
fn errors_are_matched_to_their_request() {
    let mut h = Host::online(&["x", "b"]);
    assert_eq!(
        sends(&h.step(Event::Open(Some("x".into())), 2)),
        ["history x"]
    );
    h.step(Event::Delete("x".into()), 3);
    h.step(Event::Open(Some("b".into())), 4);
    assert_eq!(sends(&h.live(error(Some("x")), 5)), ["history b"]);
    assert_eq!(h.m.deletion("x"), Some(State::Pending { failed: false }));
    assert!(sends(&h.live(error(Some("x")), 6)).is_empty());
    assert_eq!(h.m.deletion("x"), Some(State::Pending { failed: true }));
    assert_eq!(h.open(), Some("b"));
    h.live(page("b"), 7);
    assert_eq!(h.m.open.as_ref().unwrap().items.len(), 1);
}
#[test]
fn a_late_error_after_a_history_timeout_stays_ambiguous() {
    let mut h = Host::online(&["x", "a"]);
    assert_eq!(
        sends(&h.step(Event::Open(Some("x".into())), 2)),
        ["history x"]
    );
    h.step(Event::Tick, 30_002);
    h.step(Event::Delete("x".into()), 30_003);
    assert!(sends(&h.live(error(Some("x")), 30_004)).is_empty());
    assert_eq!(h.m.deletion("x"), Some(State::Pending { failed: false }));
    assert_eq!(sends(&h.step(Event::Tick, 60_003)), ["list"]);
    h.live(list(&["x", "a"]), 60_004);
    assert_eq!(ids(&h.m), ["a"]);
}
#[test]
fn a_lost_or_failed_first_catalog_is_retried_behind_other_work() {
    let mut h = Host {
        m: Machine::default(),
        o: outbox::Machine::default(),
    };
    h.step(Event::SessionOpened, 0);
    assert!(sends(&h.step(Event::Open(Some("b".into())), 1)).is_empty());
    assert_eq!(sends(&h.step(Event::Tick, 30_000)), ["history b"]);
    assert!(!h.m.due(59_999));
    assert!(h.step(Event::Tick, 59_999).is_empty());
    h.live(page("b"), 59_999);
    assert!(h.m.due(60_000));
    assert_eq!(sends(&h.step(Event::Tick, 60_000)), ["list"]);
    assert!(h.live(error(None), 60_001).is_empty());
    assert!(!h.m.due(90_000));
    assert_eq!(sends(&h.step(Event::Tick, 90_001)), ["list"]);
    assert_eq!(h.m.gate("b"), Gate::Send);
    assert_eq!(h.m.gate("c"), Gate::Wait);
    h.live(list(&["c"]), 90_002);
    assert_eq!(h.m.gate("c"), Gate::Send);
    assert!(!h.m.due(u64::MAX - 1));
}
#[test]
fn recovery_retries_let_an_unrelated_history_request_through() {
    let mut h = Host::online(&["a", "b"]);
    h.step(Event::Delete("a".into()), 2);
    assert_eq!(sends(&h.step(Event::Tick, 30_002)), ["list"]);
    assert!(sends(&h.step(Event::Open(Some("b".into())), 30_003)).is_empty());
    assert_eq!(sends(&h.step(Event::Tick, 60_002)), ["history b"]);
    assert_eq!(sends(&h.live(page("b"), 60_003)), ["list"]);
    assert_eq!(h.m.open.as_ref().unwrap().items.len(), 1);
}
#[test]
fn offline_deletion_of_a_listed_chat_keeps_live_open_pending_and_capped_rows() {
    let mut h = Host::online(&["gone", "kept", "capped"]);
    h.live(reply("live"), 2);
    h.step(Event::SessionLost, 3);
    h.step(Event::SessionOpened, 4);
    h.live(capped(&["gone", "kept"]), 5);
    for id in ["capped", "gone", "kept", "live"] {
        assert!(shows(&h.m, id));
        assert_eq!(h.m.deletion(id), None);
    }
    assert_eq!(h.m.gate("capped"), Gate::Wait);
    assert_eq!(h.m.gate("live"), Gate::Wait);
    h.step(Event::SessionLost, 6);
    h.step(Event::Open(Some("gone".into())), 7);
    h.step(Event::SessionOpened, 8);
    let effects = h.live(list(&["kept"]), 9);
    assert_eq!(notices(&effects), [REMOVED]);
    assert!(h.m.open.is_none());
    assert_eq!(ids(&h.m), ["kept", "live"]);
    for id in ["gone", "capped"] {
        assert_eq!(h.m.deletion(id), Some(State::Deleted));
    }
    assert_eq!(h.m.deletion("live"), None);
    assert_eq!(h.m.gate("live"), Gate::Wait);
    h.step(Event::SessionLost, 10);
    h.step(Event::SessionOpened, 11);
    h.live(list(&["kept"]), 12);
    assert_eq!(ids(&h.m), ["kept", "live"]);
    h.step(Event::SessionLost, 13);
    h.step(Event::SessionOpened, 14);
    h.live(list(&["kept", "live"]), 15);
    assert_eq!(h.m.gate("live"), Gate::Send);
}
#[test]
fn repeated_expired_history_requests_each_absorb_one_scoped_error() {
    let mut h = Host::online(&["x", "a"]);
    assert_eq!(
        sends(&h.step(Event::Open(Some("x".into())), 2)),
        ["history x"]
    );
    h.step(Event::Tick, 30_002);
    h.step(Event::Open(None), 30_003);
    assert_eq!(
        sends(&h.step(Event::Open(Some("x".into())), 30_004)),
        ["history x"]
    );
    h.step(Event::Tick, 60_004);
    h.step(Event::Delete("x".into()), 60_005);
    assert!(sends(&h.live(error(Some("x")), 60_006)).is_empty());
    assert!(sends(&h.live(error(Some("x")), 60_007)).is_empty());
    assert_eq!(h.m.deletion("x"), Some(State::Pending { failed: false }));
    assert_eq!(sends(&h.step(Event::Tick, 90_005)), ["list"]);
    h.live(list(&["x", "a"]), 90_006);
    assert_eq!(ids(&h.m), ["a"]);
    assert_eq!(sends(&h.live(error(Some("x")), 90_007)), ["list"]);
    assert_eq!(h.m.deletion("x"), Some(State::Pending { failed: true }));
}
#[test]
fn an_unscoped_error_during_history_keeps_the_later_scoped_error_ambiguous() {
    let mut h = Host::online(&["x", "a"]);
    h.step(Event::Open(Some("x".into())), 2);
    h.live(error(None), 3);
    h.step(Event::Delete("x".into()), 4);
    assert!(sends(&h.live(error(Some("x")), 5)).is_empty());
    assert_eq!(h.m.deletion("x"), Some(State::Pending { failed: false }));
}
#[test]
fn a_late_reply_never_admits_a_held_cursor_but_a_fresh_update_does() {
    let mut h = Host::online(&["x", "a"]);
    assert_eq!(h.m.gate("x"), Gate::Send);
    h.step(Event::SessionLost, 2);
    h.step(Event::SessionOpened, 3);
    h.live(capped(&["a"]), 4);
    assert_eq!(h.m.gate("x"), Gate::Wait);
    h.live(reply("x"), 5);
    assert_eq!(h.m.gate("x"), Gate::Wait);
    assert_eq!(h.m.send_gate("x"), Gate::Wait);
    h.live(Envelope::ConvUpdate(conv("x")), 6);
    assert_eq!(h.m.gate("x"), Gate::Send);
    assert_eq!(h.m.send_gate("x"), Gate::Send);
}
#[test]
fn a_chat_known_only_from_a_live_update_survives_a_short_catalog() {
    let mut h = Host::online(&["a"]);
    h.live(Envelope::ConvUpdate(conv("u")), 2);
    assert_eq!(h.m.gate("u"), Gate::Send);
    h.step(Event::SessionLost, 3);
    h.step(Event::SessionOpened, 4);
    h.live(list(&["a"]), 5);
    assert_eq!(ids(&h.m), ["a", "u"]);
    assert_eq!(h.m.deletion("u"), None);
    assert_eq!(h.m.gate("u"), Gate::Wait);
    h.live(Envelope::ConvUpdate(conv("u")), 6);
    assert_eq!(h.m.gate("u"), Gate::Send);
    h.step(Event::SessionLost, 7);
    h.step(Event::SessionOpened, 8);
    h.live(list(&["a", "u"]), 9);
    h.step(Event::SessionLost, 10);
    h.step(Event::SessionOpened, 11);
    h.live(list(&["a"]), 12);
    assert_eq!(ids(&h.m), ["a"]);
    assert_eq!(h.m.deletion("u"), Some(State::Deleted));
}
#[test]
fn sends_to_known_chats_wait_for_the_catalog_and_new_chats_go_at_once() {
    let mut h = Host::online(&["x"]);
    h.step(Event::SessionLost, 2);
    assert_eq!(h.m.send_gate("x"), Gate::Wait);
    assert_eq!(h.m.send_gate("new"), Gate::Send);
    h.step(Event::SessionOpened, 3);
    h.live(list(&["x"]), 4);
    assert_eq!(h.m.send_gate("x"), Gate::Send);
    h.live(deleted("x"), 5);
    assert_eq!(h.m.send_gate("x"), Gate::Drop);
}
