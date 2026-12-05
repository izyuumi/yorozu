use yorozu_core::{
    events::ReadCursor,
    reads::{Event, Machine},
    tombstone::Set,
};
fn cursor(ts: i64) -> ReadCursor {
    in_conv("c", ts)
}
fn in_conv(conv: &str, ts: i64) -> ReadCursor {
    ReadCursor {
        conv_id: conv.into(),
        message_id: "a".into(),
        ts,
        unread: false,
    }
}
fn reconnect(m: &mut Machine, t: &Set) -> Vec<ReadCursor> {
    assert!(m.step(Event::SessionOpened, t).is_empty());
    let sent = m.step(Event::Synced, t);
    assert!(m.step(Event::Synced, t).is_empty());
    sent
}
#[test]
fn open_focused_reply_and_unanswered_resend() {
    let t = Set::default();
    let mut m = Machine::default();
    assert!(m.step(Event::Reply(cursor(1)), &t).is_empty());
    assert!(m.step(Event::Opened(cursor(2)), &t).is_empty());
    assert_eq!(reconnect(&mut m, &t), vec![cursor(2)]);
    m.step(Event::Answer(cursor(1)), &t);
    m.step(Event::SessionLost, &t);
    assert_eq!(reconnect(&mut m, &t), vec![cursor(2)]);
    m.step(Event::Answer(cursor(2)), &t);
    m.step(Event::SessionLost, &t);
    assert!(reconnect(&mut m, &t).is_empty());
    assert_eq!(m.step(Event::Opened(cursor(3)), &t), vec![cursor(3)]);
    assert!(m.step(Event::Opened(cursor(3)), &t).is_empty());
    m.step(Event::Answer(cursor(3)), &t);
    m.step(Event::Focus(true), &t);
    assert_eq!(m.step(Event::Reply(cursor(4)), &t), vec![cursor(4)]);
    m.step(Event::Focus(false), &t);
    assert!(m.step(Event::Reply(cursor(5)), &t).is_empty());
    m.step(Event::SessionLost, &t);
    assert_eq!(reconnect(&mut m, &t), vec![cursor(4)]);
}
#[test]
fn reset_forgets_cursors_and_session_but_keeps_focus() {
    let t = Set::default();
    let mut m = Machine::default();
    m.step(Event::Focus(true), &t);
    m.step(Event::SessionOpened, &t);
    let before = ReadCursor {
        conv_id: "x".into(),
        ..cursor(1)
    };
    assert_eq!(m.step(Event::Reply(before.clone()), &t), vec![before]);
    m.reset();
    assert!(m.step(Event::Opened(cursor(2)), &t).is_empty());
    assert_eq!(reconnect(&mut m, &t), vec![cursor(2)]);
    assert_eq!(m.step(Event::Reply(cursor(3)), &t), vec![cursor(3)]);
}
#[test]
fn tombstoned_conversation_never_gets_a_cursor_and_others_resend_in_order() {
    let mut t = Set::default();
    let mut m = Machine::default();
    m.step(Event::Focus(true), &t);
    for conv in ["a", "gone", "b", "pending"] {
        m.step(Event::Opened(in_conv(conv, 1)), &t);
    }
    t.confirm("gone");
    t.begin("pending", 0);
    assert_eq!(
        reconnect(&mut m, &t),
        vec![in_conv("a", 1), in_conv("b", 1)]
    );
    for conv in ["gone", "pending"] {
        assert!(m.step(Event::Opened(in_conv(conv, 2)), &t).is_empty());
        assert!(m.step(Event::Reply(in_conv(conv, 3)), &t).is_empty());
        assert!(m.step(Event::Answer(in_conv(conv, 3)), &t).is_empty());
    }
    assert_eq!(
        m.step(Event::Opened(in_conv("a", 2)), &t),
        vec![in_conv("a", 2)]
    );
    m.step(Event::SessionLost, &t);
    let lifted = t.host_has("pending");
    assert!(lifted);
    assert_eq!(
        reconnect(&mut m, &t),
        vec![in_conv("b", 1), in_conv("a", 2)]
    );
}
#[test]
fn resend_waits_for_the_catalog() {
    let t = Set::default();
    let mut m = Machine::default();
    m.step(Event::Opened(cursor(1)), &t);
    assert!(m.step(Event::SessionOpened, &t).is_empty());
    assert_eq!(m.step(Event::Opened(cursor(2)), &t), vec![cursor(2)]);
    assert_eq!(m.step(Event::Synced, &t), vec![cursor(2)]);
    m.step(Event::SessionLost, &t);
    assert!(m.step(Event::Synced, &t).is_empty());
}
