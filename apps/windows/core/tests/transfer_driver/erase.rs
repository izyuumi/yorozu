use super::*;
use crate::events::{History, HISTORY_REQUEST_ID};

fn update_a(driver: &mut Driver, host: &mut Session, deleted: bool) {
    send_from_host(
        driver,
        host,
        &json!({"kind":"conv_update","data":{"convId":CONV_A,"deleted":deleted}}),
    );
}

#[tokio::test]
async fn decoded_erase_filters_buffered_and_replayed_messages_and_cursors() {
    for deleted in [false, true] {
        let dir = TempDir::new("erase-writes");
        let (_, mut driver) = paired_driver(&dir.0);
        let (mut rx, mut host) = open_session(&mut driver, plain_host_peer());
        for id in [CONV_A, CONV_B] {
            queue_message(&mut driver, id, SHARED_ID);
            driver.read_event(reads::Event::Opened(ReadCursor {
                conv_id: id.into(),
                message_id: RETRY_ID.into(),
                ts: 10,
                unread: false,
            }));
        }
        update_a(&mut driver, &mut host, deleted);
        let buffered = drain(&mut rx, &mut host);
        driver.drop_session();
        fire_backoff(&mut driver);
        let (mut rx, mut host, mut replayed) = open_session_seen(&mut driver, plain_host_peer());
        replayed.extend(drain(&mut rx, &mut host));

        let expected = if deleted {
            vec![CONV_B]
        } else {
            vec![CONV_A, CONV_B]
        };
        for frames in [buffered, replayed] {
            let mut messages = vec![];
            let mut cursors = vec![];
            for frame in &frames {
                match frame {
                    Envelope::Message(m) => {
                        assert_eq!(m.message_id, SHARED_ID);
                        messages.push(m.conv_id.as_str());
                    }
                    Envelope::ReadCursor(c) => {
                        assert_eq!(c.message_id, RETRY_ID);
                        cursors.push(c.conv_id.as_str());
                    }
                    _ => {}
                }
            }
            messages.sort_unstable();
            cursors.sort_unstable();
            assert_eq!(messages, expected);
            assert_eq!(cursors, expected);
        }
    }
}

#[tokio::test]
async fn late_plain_reply_survives_two_offline_opens_with_or_without_relisting() {
    for relisted in [false, true] {
        let dir = TempDir::new("erase-reply");
        let (handle, mut driver) = paired_driver(&dir.0);
        let (_rx, mut host) = open_session(&mut driver, plain_host_peer());
        let reply = |id: &str, text: &str, ts: i64| {
            Envelope::Reply(Reply {
                conv_id: CONV_A.into(),
                message_id: id.into(),
                text: text.into(),
                ts,
                attachments: None,
                presentation: None,
            })
        };
        driver.sync_event(sync::Event::Open(Some(CONV_A.into())));
        send_from_host(&mut driver, &mut host, &reply(SHARED_ID, "before", 10));
        driver.publish();
        assert_eq!(handle.snapshot().open.unwrap().items[0].id, SHARED_ID);
        update_a(&mut driver, &mut host, true);
        driver.publish();
        assert!(handle.snapshot().open.is_none());
        if relisted {
            update_a(&mut driver, &mut host, false);
            driver.publish();
            assert!(handle.snapshot().list.iter().any(|c| c.conv_id == CONV_A));
        }
        send_from_host(&mut driver, &mut host, &reply(RETRY_ID, "after", 20));
        driver.drop_session();
        assert_ne!(driver.conn.state, State::Open);
        for id in [CONV_A, CONV_B, CONV_A] {
            driver.sync_event(sync::Event::Open(Some(id.into())));
            driver.publish();
            let open = handle.snapshot().open.unwrap();
            assert_eq!(open.conv_id, id);
            if id == CONV_B {
                assert!(open.items.is_empty());
            } else {
                assert_eq!(open.items.len(), 1);
                assert_eq!(open.items[0].id, RETRY_ID);
                assert_eq!(open.items[0].text, "after");
            }
        }
    }
}

#[tokio::test]
async fn only_the_reopened_tagged_request_populates_the_chat_and_marks_it_read() {
    let dir = TempDir::new("erase-history");
    let (handle, mut driver) = paired_driver(&dir.0);
    let (mut rx, mut host) = open_session(&mut driver, peer_with(&[HISTORY_REQUEST_ID], None));
    driver.focus(true);
    send_from_host(
        &mut driver,
        &mut host,
        &json!({"kind":"conv_list","data":{"conversations":[]}}),
    );
    let mut request = |driver: &mut Driver, host: &mut Session| {
        driver.sync_event(sync::Event::Open(Some(CONV_A.into())));
        let pages = drain(&mut rx, host);
        let [Envelope::History(page)] = pages.as_slice() else {
            panic!("expected one history request, got {pages:?}");
        };
        assert_eq!(page.conv_id, CONV_A);
        assert!(page.before.is_none() && page.request_id.is_some());
        page.clone()
    };
    let old = request(&mut driver, &mut host);
    update_a(&mut driver, &mut host, true);
    update_a(&mut driver, &mut host, false);
    let current = request(&mut driver, &mut host);
    assert_ne!(old.request_id, current.request_id);
    let answer = |mut page: History, id: &str| {
        let mut item = crate::model::Item::live("agent", id, "answer", 10);
        item.seq = Some(1);
        page.items = Some(vec![item]);
        Envelope::History(page)
    };
    send_from_host(&mut driver, &mut host, &answer(old, SHARED_ID));
    driver.publish();
    let open = handle.snapshot().open.unwrap();
    assert!(open.fresh && open.items.is_empty());
    assert!(drain(&mut rx, &mut host).is_empty());
    send_from_host(&mut driver, &mut host, &answer(current, RETRY_ID));
    driver.publish();
    let open = handle.snapshot().open.unwrap();
    assert!(!open.fresh);
    assert_eq!(open.items.len(), 1);
    assert_eq!(open.items[0].id, RETRY_ID);
    assert!(matches!(
        drain(&mut rx, &mut host).as_slice(),
        [Envelope::ReadCursor(c)] if c.conv_id == CONV_A && c.message_id == RETRY_ID && !c.unread
    ));
}
