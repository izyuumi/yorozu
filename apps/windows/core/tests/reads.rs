use yorozu_core::{
    events::ReadCursor,
    reads::{Event, Gate, Machine},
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
fn send(_: &str) -> Gate {
    Gate::Send
}
fn wait(_: &str) -> Gate {
    Gate::Wait
}
fn reconnect(m: &mut Machine) -> Vec<ReadCursor> {
    assert!(m.step(Event::SessionOpened, wait).is_empty());
    let sent = m.step(Event::Refresh, send);
    assert!(m.step(Event::Refresh, send).is_empty());
    sent
}
#[test]
fn open_focused_reply_and_unanswered_resend() {
    let mut m = Machine::default();
    assert!(m.step(Event::Reply(cursor(1)), send).is_empty());
    assert!(m.step(Event::Opened(cursor(2)), send).is_empty());
    assert_eq!(reconnect(&mut m), vec![cursor(2)]);
    m.step(Event::Answer(cursor(1)), send);
    m.step(Event::SessionLost, send);
    assert_eq!(reconnect(&mut m), vec![cursor(2)]);
    m.step(Event::Answer(cursor(2)), send);
    m.step(Event::SessionLost, send);
    assert!(reconnect(&mut m).is_empty());
    assert_eq!(m.step(Event::Opened(cursor(3)), send), vec![cursor(3)]);
    assert!(m.step(Event::Opened(cursor(3)), send).is_empty());
    m.step(Event::Answer(cursor(3)), send);
    m.step(Event::Focus(true), send);
    assert_eq!(m.step(Event::Reply(cursor(4)), send), vec![cursor(4)]);
    m.step(Event::Focus(false), send);
    assert!(m.step(Event::Reply(cursor(5)), send).is_empty());
    m.step(Event::SessionLost, send);
    assert_eq!(reconnect(&mut m), vec![cursor(4)]);
}
#[test]
fn reset_forgets_cursors_and_session_but_keeps_focus() {
    let mut m = Machine::default();
    m.step(Event::Focus(true), send);
    m.step(Event::SessionOpened, send);
    let before = in_conv("x", 1);
    assert_eq!(m.step(Event::Reply(before.clone()), send), vec![before]);
    m.reset();
    assert!(m.step(Event::Opened(cursor(2)), send).is_empty());
    assert_eq!(reconnect(&mut m), vec![cursor(2)]);
    assert_eq!(m.step(Event::Reply(cursor(3)), send), vec![cursor(3)]);
}
fn gate(dropped: &'static [&'static str], ready: &'static [&'static str]) -> impl Fn(&str) -> Gate {
    move |id| {
        if dropped.contains(&id) {
            Gate::Drop
        } else if ready.contains(&id) {
            Gate::Send
        } else {
            Gate::Wait
        }
    }
}
#[test]
fn dropped_conversations_lose_cursors_and_waiting_ones_keep_order_until_released() {
    let mut m = Machine::default();
    m.step(Event::Focus(true), wait);
    for conv in ["a", "gone", "b", "held"] {
        m.step(
            Event::Opened(ReadCursor {
                unread: true,
                ..in_conv(conv, 1)
            }),
            wait,
        );
    }
    assert!(m.step(Event::SessionOpened, wait).is_empty());
    assert!(m.step(Event::Refresh, gate(&["gone"], &[])).is_empty());
    let sent = m.step(Event::Refresh, gate(&[], &["a", "gone", "b"]));
    assert_eq!(
        sent.iter().map(|c| c.conv_id.as_str()).collect::<Vec<_>>(),
        ["a", "b"]
    );
    assert!(sent.iter().all(|c| c.unread));
    for conv in ["gone", "held"] {
        let g = gate(&["gone"], &["a", "b"]);
        assert!(m.step(Event::Opened(in_conv(conv, 2)), &g).is_empty());
        assert!(m.step(Event::Reply(in_conv(conv, 3)), g).is_empty());
    }
    assert_eq!(
        m.step(Event::Opened(in_conv("a", 2)), gate(&[], &["a"])),
        vec![in_conv("a", 2)]
    );
    assert_eq!(
        m.step(Event::Refresh, gate(&[], &["held"])),
        vec![in_conv("held", 3)]
    );
    m.step(Event::SessionLost, send);
    assert_eq!(
        reconnect(&mut m),
        vec![
            ReadCursor {
                unread: true,
                ..in_conv("b", 1)
            },
            in_conv("held", 3),
            in_conv("a", 2)
        ]
    );
}
