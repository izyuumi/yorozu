use yorozu_core::{
    events::{ChatError, Message, MessageRef},
    gate::Verdict,
    outbox::{relay_fits, Effect, Event, Machine, Mark, TOO_LONG},
};
fn message(id: &str, text: &str) -> Message {
    Message {
        conv_id: "c".into(),
        message_id: id.into(),
        text: text.into(),
    }
}
fn send(_: &str) -> Verdict {
    Verdict::Send
}
#[test]
fn marks_loss_retry_and_failed_rows_never_resend() {
    let mut m = Machine::default();
    assert!(m.step(Event::Send(message("a", "hi")), send).is_empty());
    assert_eq!(m.rows[0].mark, Mark::Queued);
    assert_eq!(
        m.step(Event::SessionOpened, send),
        vec![Effect::Send(message("a", "hi"))]
    );
    m.step(
        Event::Frame {
            message_id: "a".into(),
            sig: "sig".into(),
        },
        send,
    );
    m.step(Event::Accepted("other".into()), send);
    assert_eq!(m.rows[0].mark, Mark::Queued);
    m.step(Event::Accepted("sig".into()), send);
    assert_eq!(m.rows[0].mark, Mark::Sent);
    m.step(Event::SessionLost, send);
    assert_eq!(m.rows[0].mark, Mark::Queued);
    assert_eq!(m.step(Event::SessionOpened, send).len(), 1);
    m.step(
        Event::Delivered(MessageRef {
            conv_id: "c".into(),
            message_id: "a".into(),
        }),
        send,
    );
    assert_eq!(m.rows[0].mark, Mark::Delivered);
    m.step(
        Event::Read(MessageRef {
            conv_id: "c".into(),
            message_id: "a".into(),
        }),
        send,
    );
    assert_eq!(m.rows[0].mark, Mark::Read);
    m.step(Event::Send(message("b", "fail")), send);
    m.step(
        Event::Error(ChatError {
            code: "run_failed".into(),
            message: "oops".into(),
            conv_id: Some("c".into()),
            message_id: Some("b".into()),
        }),
        send,
    );
    assert!(m.rows[1].run_failed);
    m.step(
        Event::Error(ChatError {
            code: "bad_request".into(),
            message: "reason".into(),
            conv_id: Some("c".into()),
            message_id: Some("b".into()),
        }),
        send,
    );
    assert_eq!(m.rows[1].mark, Mark::Failed("reason".into()));
    m.step(Event::SessionLost, send);
    assert!(m.step(Event::SessionOpened, send).is_empty());
    assert_eq!(
        m.step(
            Event::Retry {
                conv_id: "c".into(),
                message_id: "b".into(),
                new_id: "d".into()
            },
            send
        ),
        vec![Effect::Send(message("d", "fail"))]
    );
    assert_eq!(m.rows.len(), 2);
    assert_eq!(m.rows[1].message, message("d", "fail"));
    assert_eq!(m.rows[1].mark, Mark::Queued);
    assert!(!m.rows[1].run_failed);
    let again = m.step(
        Event::Retry {
            conv_id: "c".into(),
            message_id: "b".into(),
            new_id: "e".into(),
        },
        send,
    );
    assert!(again.is_empty());
    assert_eq!(m.rows.len(), 2);
    m.step(Event::SessionLost, send);
    assert_eq!(
        m.step(Event::SessionOpened, send),
        vec![Effect::Send(message("d", "fail"))]
    );
}
#[test]
fn utf16_cap_empty_and_relay_byte_backstop() {
    let mut m = Machine::default();
    m.step(Event::Send(message("empty", " \n")), send);
    assert!(m.rows.is_empty());
    m.step(Event::Send(message("ok", &"語".repeat(60_000))), send);
    assert_eq!(m.rows.len(), 1);
    assert_eq!(
        m.step(Event::Send(message("bad", &"語".repeat(60_001))), send),
        vec![Effect::Refused(TOO_LONG.into())]
    );
    assert_eq!(
        m.step(Event::Send(message("emoji", &"😀".repeat(30_001))), send),
        vec![Effect::Refused(TOO_LONG.into())]
    );
    assert!(relay_fits(&"x".repeat(1_048_576)));
    assert!(!relay_fits(&"x".repeat(1_048_577)));
    m.step(Event::SessionOpened, send);
    m.step(Event::RefusedFrame("ok".into()), send);
    assert!(matches!(m.rows[0].mark, Mark::Failed(_)));
    m.step(Event::SessionLost, send);
    assert!(m.step(Event::SessionOpened, send).is_empty());
}
#[test]
fn held_rows_wait_release_in_order_once_pending_keeps_and_drop_retires() {
    let mut m = Machine::default();
    let held = |_: &str| Verdict::Hold;
    m.step(Event::SessionOpened, held);
    m.step(Event::Send(message("a", "one")), held);
    assert!(m.step(Event::Send(message("b", "two")), held).is_empty());
    assert!(m.step(Event::Release, |_| Verdict::Pending).is_empty());
    assert_eq!(m.rows.len(), 2);
    assert_eq!(
        m.step(Event::Release, send),
        vec![
            Effect::Send(message("a", "one")),
            Effect::Send(message("b", "two"))
        ]
    );
    assert!(m.step(Event::Release, send).is_empty());
    m.step(Event::SessionLost, send);
    m.step(Event::SessionOpened, held);
    assert!(m.step(Event::Release, |_| Verdict::Drop).is_empty());
    assert!(m.rows.is_empty());
}
