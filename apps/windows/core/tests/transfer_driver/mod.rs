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
    assert!(peer.capabilities.iter().any(|cap| cap == "attachments"));
    assert!(!peer.capabilities.iter().any(|cap| cap == "resume"));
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

fn new_driver(dir: &Path) -> (Handle, Driver) {
    Driver::new(
        Arc::new(SystemPlatform {
            dir: dir.to_path_buf(),
        }),
        Box::new(TestProtector),
        Options::default(),
        "test",
        |_| {},
    )
}

fn paired_driver(dir: &Path) -> (Handle, Driver) {
    let (handle, mut driver) = new_driver(dir);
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
    let reply_row = open
        .items
        .iter()
        .find(|i| i.attachments.len() == 1 && i.attachments[0].id == reply_file_id)
        .expect("reply attachment item");
    assert_eq!(reply_row.text, "here");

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

const CONVERSATION: &str = "aaaaaaaa-0000-4000-8000-000000000001";

fn notes_file() -> OutgoingFile {
    OutgoingFile {
        name: "notes.txt".into(),
        mime: "text/plain".into(),
        bytes: b"notes".to_vec(),
    }
}

fn attachment_host() -> PeerInfo {
    PeerInfo {
        protocol_min: 3,
        protocol_max: 3,
        app: "host".into(),
        name: Some("host".into()),
        capabilities: vec!["unversioned-wire".into(), CAPABILITY.into()],
        media_max_bytes: None,
    }
}

fn finish_captioned_upload(
    driver: &mut Driver,
    rx: &mut crate::outgoing::Writer,
    host: &mut Session,
) -> crate::events::MessageRef {
    let Some(Envelope::Upload(upload)) = pop_envelope(rx, host) else {
        panic!("missing queued upload");
    };
    assert_eq!(upload.data, encode_chunk_data(b"notes").unwrap());
    send_from_host(
        driver,
        host,
        &Envelope::UploadAck(UploadAck {
            attachment_id: upload.attachment_id.clone(),
            index: 0,
            done: true,
        }),
    );
    let Some(Envelope::Message(message)) = pop_envelope(rx, host) else {
        panic!("missing captioned message");
    };
    assert_eq!(message.text, "caption");
    assert_eq!(message.conv_id, CONVERSATION);
    assert_eq!(message.attachments.unwrap()[0].id, upload.attachment_id);
    crate::events::MessageRef {
        conv_id: message.conv_id,
        message_id: message.message_id,
    }
}

#[tokio::test]
async fn offline_attachment_send_survives_restart_until_delivered() {
    let dir = TempDir::new("offline-restart");
    let (handle, driver) = paired_driver(&dir.0);
    let task = tokio::spawn(driver.run_loop());
    handle
        .send_attachments(CONVERSATION.into(), "caption".into(), vec![notes_file()])
        .await
        .unwrap();
    assert_eq!(handle.unsent().await, Some(1));
    handle.command(Command::Quit).unwrap();
    task.await.unwrap();

    let (_, mut restarted) = new_driver(&dir.0);
    restarted.launch();
    assert_eq!(restarted.unsent(), 1);
    let (mut rx, mut host) = open_session(&mut restarted, attachment_host());
    let sent = finish_captioned_upload(&mut restarted, &mut rx, &mut host);
    drop(restarted);

    let (_, mut awaiting_receipt) = new_driver(&dir.0);
    awaiting_receipt.launch();
    assert_eq!(awaiting_receipt.unsent(), 1);
    assert_eq!(
        awaiting_receipt.outbox.rows[0].message.message_id,
        sent.message_id
    );
    let (_, mut host) = open_session(&mut awaiting_receipt, attachment_host());
    send_from_host(&mut awaiting_receipt, &mut host, &Envelope::Delivered(sent));
    drop(awaiting_receipt);

    let (_, mut finished) = new_driver(&dir.0);
    finished.launch();
    assert_eq!(finished.unsent(), 0);
    let (mut rx, mut host) = open_session(&mut finished, attachment_host());
    assert!(pop_envelope(&mut rx, &mut host).is_none());
}

#[tokio::test]
async fn paused_upload_retries_on_the_open_session() {
    let dir = TempDir::new("retry");
    let (handle, mut driver) = paired_driver(&dir.0);
    let (mut rx, mut host) = open_session(&mut driver, attachment_host());
    driver.transfers = driver.transfers.with_ack_timeout_ms(0);
    driver.transfer_event(transfer::Event::SendFiles {
        conv_id: CONVERSATION.into(),
        message_id: uuid::Uuid::new_v4().to_string(),
        text: "caption".into(),
        files: vec![notes_file()],
    });
    let Some(Envelope::Upload(first)) = pop_envelope(&mut rx, &mut host) else {
        panic!("missing initial upload");
    };
    driver.transfer_event(transfer::Event::Tick);
    assert_eq!(driver.transfers.views()[0].status, TransferStatus::Paused);
    driver.transfers = driver
        .transfers
        .with_ack_timeout_ms(transfer::ACK_TIMEOUT_MS);
    handle.command(Command::RetryUpload).unwrap();
    let ack = Envelope::UploadAck(UploadAck {
        attachment_id: first.attachment_id.clone(),
        index: 0,
        done: true,
    });
    let frame = host.seal(&serde_json::to_vec(&ack).unwrap()).unwrap();
    handle
        .tx
        .send(Input::Socket(
            driver.conn.socket_generation,
            SocketEvent::Json(json!({"type":"frame","payload":frame.encode()})),
        ))
        .unwrap();
    handle.command(Command::Quit).unwrap();
    driver.run_loop().await;
    assert_eq!(
        pop_envelope(&mut rx, &mut host),
        Some(Envelope::Upload(first.clone()))
    );
    let Some(Envelope::Message(sent)) = pop_envelope(&mut rx, &mut host) else {
        panic!("missing message after retry");
    };
    assert_eq!(sent.text, "caption");
    assert_eq!(sent.attachments.unwrap()[0].id, first.attachment_id);
}

#[tokio::test]
async fn rejected_attachment_send_survives_restart_as_failed_and_retries() {
    let dir = TempDir::new("rejected-restart");
    let (_, mut driver) = paired_driver(&dir.0);
    let (mut rx, mut host) = open_session(&mut driver, attachment_host());
    driver.transfer_event(transfer::Event::SendFiles {
        conv_id: CONVERSATION.into(),
        message_id: uuid::Uuid::new_v4().to_string(),
        text: "caption".into(),
        files: vec![notes_file()],
    });
    let sent = finish_captioned_upload(&mut driver, &mut rx, &mut host);
    let attachment = driver.outbox.rows[0].message.attachments.clone().unwrap();
    send_from_host(
        &mut driver,
        &mut host,
        &Envelope::MessageError(crate::events::ChatError {
            conv_id: Some(sent.conv_id.clone()),
            message_id: Some(sent.message_id.clone()),
            code: "bad_request".into(),
            message: "refused".into(),
        }),
    );
    assert_eq!(
        driver.outbox.rows[0].mark,
        outbox::Mark::Failed("refused".into())
    );
    drop(driver);

    let (handle, mut relaunched) = new_driver(&dir.0);
    relaunched.launch();
    assert_eq!(relaunched.unsent(), 0);
    assert_eq!(
        relaunched.outbox.rows.len(),
        1,
        "rejected caption missing after relaunch"
    );
    let row = &relaunched.outbox.rows[0];
    assert_eq!(row.mark, outbox::Mark::Failed("refused".into()));
    assert_eq!(row.message.conv_id, CONVERSATION);
    assert_eq!(row.message.message_id, sent.message_id);
    assert_eq!(row.message.text, "caption");
    assert_eq!(row.message.attachments.as_ref(), Some(&attachment));
    relaunched.sync_event(sync::Event::Open(Some(CONVERSATION.into())));
    relaunched.publish();
    let open = handle.snapshot().open.unwrap();
    let item = open
        .items
        .iter()
        .find(|i| i.id == sent.message_id)
        .expect("failed row in the conversation");
    assert_eq!(item.mark, Some(outbox::Mark::Failed("refused".into())));
    assert_eq!(item.attachments, attachment);
    let (mut rx, mut host) = open_session(&mut relaunched, attachment_host());
    while let Some(env) = pop_envelope(&mut rx, &mut host) {
        assert!(
            !matches!(env, Envelope::Message(_)),
            "failed send resent on restore: {env:?}"
        );
    }
    assert!(relaunched.outbox.rows[0].sig.is_none());
    assert_eq!(
        relaunched.outbox.rows[0].mark,
        outbox::Mark::Failed("refused".into())
    );

    let new_id = uuid::Uuid::new_v4().to_string();
    relaunched.outbox_event(outbox::Event::Retry {
        conv_id: CONVERSATION.into(),
        message_id: sent.message_id.clone(),
        new_id: new_id.clone(),
    });
    let Some(Envelope::Message(retried)) = pop_envelope(&mut rx, &mut host) else {
        panic!("missing retried message");
    };
    assert_eq!(retried.message_id, new_id);
    assert_eq!(retried.attachments.as_ref(), Some(&attachment));
    drop(relaunched);

    let (_, mut retrying) = new_driver(&dir.0);
    retrying.launch();
    assert_eq!(retrying.unsent(), 1);
    assert_eq!(retrying.outbox.rows.len(), 1);
    assert_eq!(retrying.outbox.rows[0].message.message_id, new_id);
    assert_eq!(retrying.outbox.rows[0].mark, outbox::Mark::Queued);
    let (_, mut host) = open_session(&mut retrying, attachment_host());
    send_from_host(
        &mut retrying,
        &mut host,
        &Envelope::Delivered(crate::events::MessageRef {
            conv_id: CONVERSATION.into(),
            message_id: new_id,
        }),
    );
    assert_eq!(retrying.outbox.rows[0].mark, outbox::Mark::Delivered);
    drop(retrying);

    let (_, mut finished) = new_driver(&dir.0);
    finished.launch();
    assert!(finished.outbox.rows.is_empty());
}
