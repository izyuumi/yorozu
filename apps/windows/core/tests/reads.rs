use yorozu_core::{
    events::ReadCursor,
    gate::Verdict,
    reads::{Event, Machine},
};
fn cursor(ts: i64) -> ReadCursor {
    ReadCursor {
        conv_id: "c".into(),
        message_id: "a".into(),
        ts,
        unread: false,
    }
}
fn send(_: &str) -> Verdict {
    Verdict::Send
}
#[test]
fn open_focused_reply_and_unanswered_resend() {
    let mut m = Machine::default();
    assert!(m.step(Event::Reply(cursor(1)), send).is_empty());
    assert!(m.step(Event::Opened(cursor(2)), send).is_empty());
    assert_eq!(m.step(Event::SessionOpened, send), vec![cursor(2)]);
    m.step(Event::Answer(cursor(1)), send);
    m.step(Event::SessionLost, send);
    assert_eq!(m.step(Event::SessionOpened, send), vec![cursor(2)]);
    m.step(Event::Answer(cursor(2)), send);
    m.step(Event::SessionLost, send);
    assert!(m.step(Event::SessionOpened, send).is_empty());
    assert_eq!(m.step(Event::Opened(cursor(3)), send), vec![cursor(3)]);
    assert!(m.step(Event::Opened(cursor(3)), send).is_empty());
    m.step(Event::Answer(cursor(3)), send);
    m.step(Event::Focus(true), send);
    assert_eq!(m.step(Event::Reply(cursor(4)), send), vec![cursor(4)]);
    m.step(Event::Focus(false), send);
    assert!(m.step(Event::Reply(cursor(5)), send).is_empty());
    m.step(Event::SessionLost, send);
    assert_eq!(m.step(Event::SessionOpened, send), vec![cursor(4)]);
}
#[test]
fn reset_forgets_cursors_and_session_but_keeps_focus() {
    let mut m = Machine::default();
    m.step(Event::Focus(true), send);
    m.step(Event::SessionOpened, send);
    let before = ReadCursor {
        conv_id: "x".into(),
        ..cursor(1)
    };
    assert_eq!(m.step(Event::Reply(before.clone()), send), vec![before]);
    m.reset();
    assert!(m.step(Event::Opened(cursor(2)), send).is_empty());
    assert_eq!(m.step(Event::SessionOpened, send), vec![cursor(2)]);
    assert_eq!(m.step(Event::Reply(cursor(3)), send), vec![cursor(3)]);
}
#[test]
fn held_cursors_wait_release_once_and_dropped_ones_vanish() {
    let mut m = Machine::default();
    m.step(Event::SessionOpened, send);
    let held = |_: &str| Verdict::Hold;
    assert!(m.step(Event::Opened(cursor(1)), held).is_empty());
    assert!(m.step(Event::Release, held).is_empty());
    assert_eq!(m.step(Event::Release, send), vec![cursor(1)]);
    assert!(m.step(Event::Release, send).is_empty());
    m.step(Event::SessionLost, send);
    m.step(Event::SessionOpened, held);
    assert!(m.step(Event::Release, |_| Verdict::Pending).is_empty());
    assert!(m.step(Event::Release, send).is_empty());
}
#[test]
fn a_replayed_cursor_retires_only_a_cursor_it_satisfies() {
    let mut m = Machine::default();
    let unread = ReadCursor {
        unread: true,
        ..cursor(5)
    };
    m.step(Event::Opened(unread.clone()), send);
    m.step(Event::Answer(cursor(5)), send);
    m.step(Event::Answer(cursor(9)), send);
    assert_eq!(m.step(Event::SessionOpened, send), vec![unread.clone()]);
    m.step(
        Event::Answer(ReadCursor {
            unread: true,
            ..cursor(4)
        }),
        send,
    );
    m.step(Event::SessionLost, send);
    assert_eq!(m.step(Event::SessionOpened, send), vec![unread]);
    m.step(
        Event::Answer(ReadCursor {
            unread: true,
            ..cursor(5)
        }),
        send,
    );
    m.step(Event::SessionLost, send);
    assert!(m.step(Event::SessionOpened, send).is_empty());
}
