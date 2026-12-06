use super::*;
use crate::{
    events::{Envelope, PeerInfo, Reply},
    frame::{b64, Frame},
    link::Link,
    model::Attachment,
    platform::SystemPlatform,
    store::{Pairing, Protector, Standing},
    transfer::{
        chunk_count, encode_chunk_data, sha256_bytes, Chunk, ChunkRanges, OutgoingFile,
        TransferDirection, TransferStatus, UploadAck, UploadState, CAPABILITY, CHUNK_BYTES,
        RESUME_CAPABILITY,
    },
    wire::{self, Session},
};
use std::{
    fs,
    path::{Path, PathBuf},
};

struct TestProtector;
impl Protector for TestProtector {
    fn protect(&self, data: &[u8]) -> std::io::Result<Vec<u8>> {
        Ok(data.to_vec())
    }
    fn unprotect(&self, data: &[u8]) -> std::io::Result<Vec<u8>> {
        Ok(data.to_vec())
    }
}

struct TempDir(PathBuf);
impl TempDir {
    fn new(name: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("yorozu-drv-{name}-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }
}
impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn open_session(driver: &mut Driver, host_peer: PeerInfo) -> (crate::outgoing::Writer, Session) {
    assert_eq!(driver.conn.state, State::Dialing);
    let mut rx = driver.outgoing.open();
    let generation = driver.conn.socket_generation;
    driver.conn_event(EventKind::SocketOpen, Some(generation));
    driver.relay(json!({"type":"nonce","nonce":"abc"}), generation);
    let join = rx.try_recv_settled().unwrap().0;
    assert_eq!(join["type"], "join");
    driver.relay(json!({"type":"joined","ownerOnline":true}), generation);
    let init_val = rx.try_recv_settled().unwrap().0;
    let Frame::Init { signing, message } =
        Frame::decode(init_val["payload"].as_str().unwrap()).unwrap()
    else {
        panic!("expected classical init");
    };
    let host_priv = [1u8; 32];
    let room = driver.record.as_ref().unwrap().room.clone();
    let prologue = format!("yorozu|{room}|{}", b64(signing));
    let mut responder = snow::Builder::new("Noise_IK_25519_ChaChaPoly_SHA256".parse().unwrap())
        .local_private_key(&host_priv)
        .unwrap()
        .prologue(prologue.as_bytes())
        .unwrap()
        .build_responder()
        .unwrap();
    let mut buf = vec![0; 65535];
    responder.read_message(&message, &mut buf).unwrap();
    let len = responder.write_message(&[], &mut buf).unwrap();
    let sid: [u8; 8] = message[..8].try_into().unwrap();
    let response = Frame::Response {
        sid,
        message: buf[..len].to_vec(),
    };
    driver.relay(
        json!({"type":"frame","payload":response.encode()}),
        generation,
    );
    let (recv, send) = responder.dangerously_get_raw_split();
    let mut host = Session::new(sid, send, recv);
    let client_peer = pop_envelope(&mut rx, &mut host).unwrap();
    let Envelope::PeerInfo(peer) = client_peer else {
        panic!("expected client peer_info");
    };
    for omitted in ["attachments", "resume"] {
        assert!(
            !peer.capabilities.iter().any(|cap| cap == omitted),
            "{omitted}"
        );
    }
    send_from_host(driver, &mut host, &Envelope::PeerInfo(host_peer));
    assert_eq!(driver.conn.state, State::Open);
    while let Some(env) = pop_envelope(&mut rx, &mut host) {
        if matches!(env, Envelope::ConvList(_)) {
            break;
        }
    }
    (rx, host)
}

fn send_from_host(driver: &mut Driver, host: &mut Session, envelope: &Envelope) {
    let bytes = serde_json::to_vec(envelope).unwrap();
    let frame = host.seal(&bytes).unwrap();
    driver.relay(
        json!({"type":"frame","payload":frame.encode()}),
        driver.conn.socket_generation,
    );
}

fn pop_envelope(rx: &mut crate::outgoing::Writer, host: &mut Session) -> Option<Envelope> {
    while let Some((val, _)) = rx.try_recv_settled() {
        if val.get("type").and_then(Value::as_str) != Some("frame") {
            continue;
        }
        let payload = val.get("payload")?.as_str()?;
        let frame = Frame::decode(payload)?;
        let bytes = host.open(&frame)?;
        match Envelope::decode(&bytes) {
            Some(Envelope::CronList(_)) => continue,
            other => return other,
        }
    }
    None
}

fn paired_driver(dir: &Path) -> (Handle, Driver) {
    let (handle, mut driver) = Driver::new(
        Arc::new(SystemPlatform {
            dir: dir.to_path_buf(),
        }),
        Box::new(TestProtector),
        Options::default(),
        "test",
        |_| {},
    );
    let link = Link::parse(&format!(
        "yorozu://pair?v=3&relay=ws://localhost&key={}&room={}&token=AQ&secret=Ag",
        b64(wire::static_public(&[1u8; 32])),
        b64([9u8; 32]),
    ))
    .unwrap();
    let mut record = Pairing::new(&link, [2u8; 32], [3u8; 32]);
    record.standing = Standing::Known;
    record.token = None;
    record.secret = None;
    record.paired_at = Some(100);
    driver.store.save(&record).unwrap();
    driver.launch();
    (handle, driver)
}

#[tokio::test]
async fn driver_resumable_upload_and_download_over_encrypted_session() {
    let dir = TempDir::new("e2e");
    let (handle, mut driver) = paired_driver(&dir.0);
    let host_peer = PeerInfo {
        protocol_min: 3,
        protocol_max: 3,
        app: "host".into(),
        name: Some("host".into()),
        capabilities: vec![
            "unversioned-wire".into(),
            CAPABILITY.into(),
            RESUME_CAPABILITY.into(),
        ],
        media_max_bytes: Some(2 * 1024 * 1024),
    };
    let (mut rx, mut host) = open_session(&mut driver, host_peer.clone());
    driver.publish();
    let snap = handle.snapshot();
    assert_eq!(snap.attachments_available, Some(true));
    assert_eq!(snap.media_max_bytes, Some(2 * 1024 * 1024));

    let conv_id = "6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b".to_owned();
    let payload: Vec<u8> = (0..(2 * CHUNK_BYTES + 19))
        .map(|i| ((i * 17) & 0xff) as u8)
        .collect();
    let expected_sha = sha256_bytes(&payload);
    driver.transfer_event(transfer::Event::SendFiles {
        conv_id: conv_id.clone(),
        message_id: "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d".into(),
        text: "with file".into(),
        files: vec![OutgoingFile {
            name: "sample.bin".into(),
            mime: "application/octet-stream".into(),
            bytes: payload.clone(),
        }],
    });
    let Some(Envelope::UploadStatus(status)) = pop_envelope(&mut rx, &mut host) else {
        panic!("expected upload_status");
    };
    let att_id = status.attachment_id.clone();
    assert_eq!(status.count, 3);
    assert_eq!(status.sha256, expected_sha);

    send_from_host(
        &mut driver,
        &mut host,
        &Envelope::UploadState(UploadState {
            attachment_id: att_id.clone(),
            done: false,
            have: ChunkRanges::new(),
        }),
    );
    let mut first_chunks = Vec::new();
    while let Some(env) = pop_envelope(&mut rx, &mut host) {
        if let Envelope::Upload(u) = env {
            first_chunks.push(u);
        }
    }
    assert_eq!(first_chunks.len(), 3);
    send_from_host(
        &mut driver,
        &mut host,
        &Envelope::UploadAck(UploadAck {
            attachment_id: att_id.clone(),
            index: 0,
            done: false,
        }),
    );
    driver.publish();
    let mid = handle.snapshot();
    assert_eq!(mid.transfers.len(), 1);
    assert_eq!(mid.transfers[0].direction, TransferDirection::Upload);
    assert_eq!(mid.transfers[0].status, TransferStatus::Transferring);
    assert_eq!(mid.transfers[0].done_chunks, 1);

    driver.conn_event(EventKind::Error, None);
    driver.publish();
    assert_eq!(
        handle.snapshot().transfers[0].status,
        TransferStatus::Paused
    );

    driver.conn_event(EventKind::Timer(Timer::Backoff), None);
    let (mut rx2, mut host2) = open_session(&mut driver, host_peer);
    let Some(Envelope::UploadStatus(status2)) = pop_envelope(&mut rx2, &mut host2) else {
        panic!("expected resumed upload_status");
    };
    assert_eq!(status2.attachment_id, att_id);
    send_from_host(
        &mut driver,
        &mut host2,
        &Envelope::UploadState(UploadState {
            attachment_id: att_id.clone(),
            done: false,
            have: ChunkRanges::from_ranges([(0, 1)]),
        }),
    );
    let mut resumed_indices = Vec::new();
    while let Some(env) = pop_envelope(&mut rx2, &mut host2) {
        if let Envelope::Upload(u) = env {
            resumed_indices.push(u.index);
        }
    }
    assert_eq!(resumed_indices, vec![1, 2]);

    send_from_host(
        &mut driver,
        &mut host2,
        &Envelope::UploadAck(UploadAck {
            attachment_id: att_id.clone(),
            index: 1,
            done: false,
        }),
    );
    send_from_host(
        &mut driver,
        &mut host2,
        &Envelope::UploadAck(UploadAck {
            attachment_id: att_id.clone(),
            index: 2,
            done: true,
        }),
    );
    let Some(Envelope::Message(sent_msg)) = pop_envelope(&mut rx2, &mut host2) else {
        panic!("expected chat message with uploaded attachment");
    };
    assert_eq!(sent_msg.text, "with file");
    assert_eq!(sent_msg.attachments.as_ref().map(Vec::len), Some(1));
    assert_eq!(sent_msg.attachments.as_ref().unwrap()[0].id, att_id);
    driver.publish();
    assert_eq!(
        handle.snapshot().transfers[0].status,
        TransferStatus::Completed
    );

    let reply_file_id = "33333333-3333-4333-8333-333333333333".to_owned();
    let reply_bytes: Vec<u8> = (0..(CHUNK_BYTES + 42)).map(|i| (i & 0xff) as u8).collect();
    let reply_att = Attachment {
        id: reply_file_id.clone(),
        name: "reply.dat".into(),
        mime: "application/octet-stream".into(),
        size: reply_bytes.len() as u64,
        failure: None,
        uploaded: None,
    };
    driver.sync_event(sync::Event::Open(Some(conv_id.clone())));
    send_from_host(
        &mut driver,
        &mut host2,
        &Envelope::Reply(Reply {
            conv_id: conv_id.clone(),
            message_id: "44444444-4444-4444-8444-444444444444".into(),
            text: "here".into(),
            ts: 500,
            attachments: Some(vec![reply_att.clone()]),
            presentation: None,
        }),
    );
    driver.publish();
    let open = handle.snapshot().open.unwrap();
    assert!(open
        .items
        .iter()
        .any(|i| i.attachments.len() == 1 && i.attachments[0].id == reply_file_id));

    driver.transfer_event(transfer::Event::Fetch(reply_att));
    let Some(Envelope::Download(dl0)) = pop_envelope(&mut rx2, &mut host2) else {
        panic!("expected download chunk 0");
    };
    assert_eq!(dl0.attachment_id, reply_file_id);
    assert_eq!(dl0.index, 0);
    let total = chunk_count(reply_bytes.len() as u64);
    send_from_host(
        &mut driver,
        &mut host2,
        &Envelope::Chunk(Chunk {
            attachment_id: reply_file_id.clone(),
            index: 0,
            count: total,
            data: encode_chunk_data(&reply_bytes[..CHUNK_BYTES]).unwrap(),
        }),
    );
    let Some(Envelope::Download(dl1)) = pop_envelope(&mut rx2, &mut host2) else {
        panic!("expected download chunk 1");
    };
    assert_eq!(dl1.index, 1);
    send_from_host(
        &mut driver,
        &mut host2,
        &Envelope::Chunk(Chunk {
            attachment_id: reply_file_id.clone(),
            index: 1,
            count: total,
            data: encode_chunk_data(&reply_bytes[CHUNK_BYTES..]).unwrap(),
        }),
    );
    driver.publish();
    let dl_view = handle
        .snapshot()
        .transfers
        .into_iter()
        .find(|v| v.attachment_id == reply_file_id)
        .unwrap();
    assert_eq!(dl_view.direction, TransferDirection::Download);
    assert_eq!(dl_view.status, TransferStatus::Completed);
    assert_eq!(dl_view.progress, 1.0);
    let local_path = dl_view.local_path.unwrap();
    assert_eq!(fs::read(local_path).unwrap(), reply_bytes);
}

#[tokio::test]
async fn driver_old_host_without_attachments_capability_sees_no_transfer_frames() {
    let dir = TempDir::new("old");
    let (handle, mut driver) = paired_driver(&dir.0);
    let old_host = PeerInfo {
        protocol_min: 3,
        protocol_max: 3,
        app: "old-host".into(),
        name: Some("old".into()),
        capabilities: vec!["devices".into(), "unversioned-wire".into()],
        media_max_bytes: None,
    };
    let (mut rx, mut host) = open_session(&mut driver, old_host);
    driver.publish();
    assert_eq!(handle.snapshot().attachments_available, Some(false));

    driver.transfer_event(transfer::Event::SendFiles {
        conv_id: "6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b".into(),
        message_id: "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d".into(),
        text: String::new(),
        files: vec![OutgoingFile {
            name: "a.txt".into(),
            mime: "text/plain".into(),
            bytes: b"hi".to_vec(),
        }],
    });
    driver.transfer_event(transfer::Event::Fetch(Attachment {
        id: "55555555-5555-4555-8555-555555555555".into(),
        name: "a.txt".into(),
        mime: "text/plain".into(),
        size: 2,
        failure: None,
        uploaded: None,
    }));
    while let Some(env) = pop_envelope(&mut rx, &mut host) {
        assert!(
            !matches!(
                env,
                Envelope::Upload(_) | Envelope::UploadStatus(_) | Envelope::Download(_)
            ),
            "transfer frame sent to a host without the attachments capability: {env:?}"
        );
    }
}

const CONV_A: &str = "aaaaaaaa-0000-4000-8000-00000000000a";
const CONV_B: &str = "bbbbbbbb-0000-4000-8000-00000000000b";
const CONV_C: &str = "cccccccc-0000-4000-8000-00000000000c";
const SHARED_ID: &str = "dddddddd-0000-4000-8000-00000000000d";
const RETRY_ID: &str = "eeeeeeee-0000-4000-8000-00000000000e";

fn queue_message(driver: &mut Driver, conv_id: &str, message_id: &str) {
    driver.outbox_event(outbox::Event::Send(ChatMessage {
        conv_id: conv_id.into(),
        message_id: message_id.into(),
        text: format!("hello {conv_id}"),
        attachments: None,
        reply_to: None,
    }));
}

fn reject(driver: &mut Driver, conv_id: &str, message_id: &str) {
    driver.execute(Effect::Chat(Envelope::MessageError(
        crate::events::ChatError {
            conv_id: Some(conv_id.into()),
            message_id: Some(message_id.into()),
            code: "bad_request".into(),
            message: "nope".into(),
            reason: None,
            provider: None,
        },
    )));
}

fn retry_a(driver: &mut Driver) {
    driver.outbox_event(outbox::Event::Retry {
        conv_id: CONV_A.into(),
        message_id: SHARED_ID.into(),
        new_id: RETRY_ID.into(),
    });
}

fn has_user_item(driver: &Driver, conv_id: &str, message_id: &str) -> bool {
    driver
        .chat
        .items(conv_id)
        .iter()
        .any(|i| i.kind == "user" && i.id == message_id)
}

#[tokio::test]
async fn retrying_one_conversation_clears_its_saved_error_but_not_another_with_the_same_id() {
    let dir = TempDir::new("retry-shared");
    let (_, mut driver) = paired_driver(&dir.0);
    assert_eq!(driver.pairing, pairing::State::Paired);
    for conv in [CONV_A, CONV_B] {
        queue_message(&mut driver, conv, SHARED_ID);
        reject(&mut driver, conv, SHARED_ID);
        assert!(driver.liveness.error_row(conv, SHARED_ID).is_some());
    }
    retry_a(&mut driver);
    assert!(driver.liveness.error_row(CONV_A, SHARED_ID).is_none());
    assert!(driver.liveness.error_row(CONV_B, SHARED_ID).is_some());
    assert!(!has_user_item(&driver, CONV_A, SHARED_ID));
    assert!(has_user_item(&driver, CONV_A, RETRY_ID));
    assert!(has_user_item(&driver, CONV_B, SHARED_ID));
    assert!(driver
        .outbox
        .rows
        .iter()
        .any(|r| r.message.conv_id == CONV_B
            && r.message.message_id == SHARED_ID
            && matches!(r.mark, outbox::Mark::Failed(_))));

    let (_, mut reloaded) = Driver::new(
        Arc::new(SystemPlatform { dir: dir.0.clone() }),
        Box::new(TestProtector),
        Options::default(),
        "test",
        |_| {},
    );
    reloaded.launch();
    assert!(reloaded.liveness.error_row(CONV_A, SHARED_ID).is_none());
    assert!(reloaded.liveness.error_row(CONV_B, SHARED_ID).is_some());
}

#[tokio::test]
async fn retrying_one_conversation_keeps_another_conversations_row_with_the_same_id() {
    let dir = TempDir::new("retry-transcript");
    let (_, mut driver) = paired_driver(&dir.0);
    driver.sync_event(sync::Event::Open(Some(CONV_B.into())));
    for conv in [CONV_B, CONV_C] {
        driver.sync_event(sync::Event::Outgoing(ChatMessage {
            conv_id: conv.into(),
            message_id: SHARED_ID.into(),
            text: "kept".into(),
            attachments: None,
            reply_to: None,
        }));
    }
    queue_message(&mut driver, CONV_A, SHARED_ID);
    reject(&mut driver, CONV_A, SHARED_ID);
    assert_eq!(driver.outbox.rows.len(), 1);
    retry_a(&mut driver);
    assert_eq!(driver.chat.open.as_ref().unwrap().conv_id, CONV_B);
    assert!(has_user_item(&driver, CONV_B, SHARED_ID));
    assert!(has_user_item(&driver, CONV_C, SHARED_ID));
    assert!(!has_user_item(&driver, CONV_A, SHARED_ID));
    assert!(has_user_item(&driver, CONV_A, RETRY_ID));
}

const FILES_CONV: &str = "6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b";
const FILES_MSG: &str = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";

fn files_host(attachments: bool) -> PeerInfo {
    let mut capabilities = vec!["unversioned-wire".to_owned()];
    if attachments {
        capabilities.push(CAPABILITY.into());
    }
    PeerInfo {
        protocol_min: 3,
        protocol_max: 3,
        app: "host".into(),
        name: Some("host".into()),
        capabilities,
        media_max_bytes: None,
    }
}

fn drain(rx: &mut crate::outgoing::Writer, host: &mut Session) -> Vec<Envelope> {
    std::iter::from_fn(|| pop_envelope(rx, host)).collect()
}

fn upload_id(envelopes: &[Envelope]) -> String {
    envelopes
        .iter()
        .find_map(|e| match e {
            Envelope::Upload(u) => Some(u.attachment_id.clone()),
            _ => None,
        })
        .expect("upload chunk")
}

fn sent_message(envelopes: &[Envelope], message_id: &str) -> ChatMessage {
    envelopes
        .iter()
        .find_map(|e| match e {
            Envelope::Message(m) if m.message_id == message_id => Some(m.clone()),
            _ => None,
        })
        .expect("chat message")
}

fn wire_ids(message: &ChatMessage) -> Vec<String> {
    message
        .attachments
        .iter()
        .flatten()
        .map(|a| a.id.clone())
        .collect()
}

fn send_two_files(
    driver: &mut Driver,
    rx: &mut crate::outgoing::Writer,
    host: &mut Session,
) -> (String, String) {
    driver.sync_event(sync::Event::Open(Some(FILES_CONV.into())));
    driver.transfer_event(transfer::Event::SendFiles {
        conv_id: FILES_CONV.into(),
        message_id: FILES_MSG.into(),
        text: "two files".into(),
        files: ["keep.txt", "drop.txt"]
            .into_iter()
            .map(|name| OutgoingFile {
                name: name.into(),
                mime: "text/plain".into(),
                bytes: name.as_bytes().to_vec(),
            })
            .collect(),
    });
    let keep = upload_id(&drain(rx, host));
    send_from_host(
        driver,
        host,
        &Envelope::UploadAck(UploadAck {
            attachment_id: keep.clone(),
            index: 0,
            done: true,
        }),
    );
    let drop = upload_id(&drain(rx, host));
    assert_ne!(keep, drop);
    (keep, drop)
}

fn interrupt_and_resend(
    driver: &mut Driver,
    handle: &Handle,
    rx: &mut crate::outgoing::Writer,
    host: &mut Session,
    keep: &str,
    drop: &str,
) {
    send_from_host(
        driver,
        host,
        &Envelope::MessageError(crate::events::ChatError {
            conv_id: Some(FILES_CONV.into()),
            message_id: Some(FILES_MSG.into()),
            code: liveness::RUN_FAILED_CODE.into(),
            message: liveness::INTERRUPTED_RAW_MESSAGE.into(),
            reason: Some(liveness::INTERRUPTED_REASON.into()),
            provider: None,
        }),
    );
    let mut item = crate::model::Item::live("user", FILES_MSG, "two files", 10);
    item.seq = Some(1);
    item.attachments = vec![Attachment {
        id: keep.into(),
        name: "keep.txt".into(),
        mime: "text/plain".into(),
        size: 8,
        uploaded: None,
        failure: None,
    }];
    send_from_host(
        driver,
        host,
        &Envelope::History(crate::events::History {
            conv_id: FILES_CONV.into(),
            before: None,
            items: Some(vec![item]),
            more: false,
        }),
    );
    drain(rx, host);
    let open_items = driver
        .chat
        .open
        .as_ref()
        .filter(|o| o.conv_id == FILES_CONV)
        .map_or_else(Vec::new, |o| o.items.clone());
    let ResendOutcome::Send(message) = driver.liveness.prepare_resend(
        FILES_CONV,
        FILES_MSG,
        &format!("error:{FILES_MSG}"),
        driver.conn.state == State::Open,
        &open_items,
        &driver.outbox.rows,
    ) else {
        panic!("expected a resend");
    };
    driver.persist_liveness();
    driver.outbox_event(outbox::Event::Send(message.clone()));
    let derived = liveness::resend_id(FILES_MSG);
    assert_eq!(message.message_id, derived);
    assert_eq!(wire_ids(&message), [keep]);
    assert_eq!(
        driver.liveness.notice(&derived),
        Some("1 attachment wasn’t resent")
    );
    let wire = sent_message(&drain(rx, host), &derived);
    assert_eq!(wire_ids(&wire), [keep]);
    let encoded = serde_json::to_string(&Envelope::Message(wire)).unwrap();
    assert!(
        !encoded.contains(drop) && !encoded.contains("failure"),
        "{encoded}"
    );
    driver.publish();
    let open = handle.snapshot().open.unwrap();
    let shown = open.items.iter().find(|i| i.id == derived).unwrap();
    assert_eq!(shown.notice.as_deref(), Some("1 attachment wasn’t resent"));
}

#[tokio::test]
async fn a_refused_file_in_a_partial_batch_is_noted_when_the_message_is_resent() {
    let dir = TempDir::new("partial-refused");
    let (handle, mut driver) = paired_driver(&dir.0);
    let (mut rx, mut host) = open_session(&mut driver, files_host(true));
    let (keep, drop) = send_two_files(&mut driver, &mut rx, &mut host);
    send_from_host(
        &mut driver,
        &mut host,
        &Envelope::TransferError(crate::transfer::AttachmentError {
            code: "too_large".into(),
            message: "refused".into(),
            attachment_id: drop.clone(),
            conv_id: None,
            message_id: None,
        }),
    );
    let sent = sent_message(&drain(&mut rx, &mut host), FILES_MSG);
    assert_eq!(wire_ids(&sent), [keep.as_str()]);
    interrupt_and_resend(&mut driver, &handle, &mut rx, &mut host, &keep, &drop);
}

#[tokio::test]
async fn a_file_dropped_by_an_unsupported_host_is_noted_when_the_message_is_resent() {
    let dir = TempDir::new("partial-unsupported");
    let (handle, mut driver) = paired_driver(&dir.0);
    let (mut rx, mut host) = open_session(&mut driver, files_host(true));
    let (keep, drop) = send_two_files(&mut driver, &mut rx, &mut host);
    driver.conn_event(EventKind::Error, None);
    driver.conn_event(EventKind::Timer(Timer::Backoff), None);
    let (mut rx, mut host) = open_session(&mut driver, files_host(false));
    let sent = sent_message(&drain(&mut rx, &mut host), FILES_MSG);
    assert_eq!(wire_ids(&sent), [keep.as_str()]);
    interrupt_and_resend(&mut driver, &handle, &mut rx, &mut host, &keep, &drop);
}
