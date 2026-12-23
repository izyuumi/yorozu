use super::*;
use crate::{
    direct::{transport::next_outgoing, DirectOutgoing},
    events::{Envelope, ErrorInfo, PeerInfo, Reply},
    frame::{b64, Frame},
    link::Link,
    model::{Attachment, Conversation},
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
    sync::atomic::{AtomicBool, AtomicUsize, Ordering},
};

mod erase;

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
    let (rx, host, _) = open_session_seen(driver, host_peer);
    (rx, host)
}

fn open_session_seen(
    driver: &mut Driver,
    host_peer: PeerInfo,
) -> (crate::outgoing::Writer, Session, Vec<Envelope>) {
    let (mut rx, response, mut host) = pending_session(driver);
    receive_frame(driver, &response);
    let client_peer = pop_envelope(&mut rx, &mut host).unwrap();
    let Envelope::PeerInfo(peer) = client_peer else {
        panic!("expected client peer_info");
    };
    assert!(peer.capabilities.iter().any(|cap| cap == "attachments"));
    assert!(peer.capabilities.iter().any(|cap| cap == "resume"));
    send_from_host(driver, &mut host, &Envelope::PeerInfo(host_peer));
    assert_eq!(driver.conn.state, State::Open);
    let mut seen = Vec::new();
    while let Some(env) = pop_envelope(&mut rx, &mut host) {
        if matches!(env, Envelope::ConvList(_)) {
            break;
        }
        seen.push(env);
    }
    (rx, host, seen)
}

fn pending_session(driver: &mut Driver) -> (crate::outgoing::Writer, Frame, Session) {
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
    let (recv, send) = responder.dangerously_get_raw_split();
    (rx, response, Session::new(sid, send, recv))
}

fn receive_frame(driver: &mut Driver, frame: &Frame) {
    driver.relay(
        json!({"type":"frame","payload":frame.encode()}),
        driver.conn.socket_generation,
    );
}

fn send_from_host(driver: &mut Driver, host: &mut Session, envelope: &impl serde::Serialize) {
    let bytes = serde_json::to_vec(envelope).unwrap();
    let frame = host.seal(&bytes).unwrap();
    receive_frame(driver, &frame);
}

#[tokio::test]
async fn relay_noise_response_allows_peer_info_and_open_boxes_only_after_keys() {
    let dir = TempDir::new("noise-state");
    let (_, mut driver) = paired_driver(&dir.0);
    let (mut rx, response, mut host) = pending_session(&mut driver);
    let peer = serde_json::to_vec(&Envelope::PeerInfo(plain_host_peer())).unwrap();
    let peer_frame = host.seal(&peer).unwrap();

    assert_eq!(driver.conn.state, State::Handshaking { keys: false });
    receive_frame(&mut driver, &peer_frame);
    assert_eq!(driver.conn.state, State::Handshaking { keys: false });
    assert!(driver.host_capabilities.is_none());
    assert!(pop_envelope(&mut rx, &mut host).is_none());

    receive_frame(&mut driver, &response);
    assert_eq!(driver.conn.state, State::Handshaking { keys: true });
    assert!(matches!(
        pop_envelope(&mut rx, &mut host),
        Some(Envelope::PeerInfo(_))
    ));

    receive_frame(&mut driver, &peer_frame);
    assert_eq!(driver.conn.state, State::Open);
    assert_eq!(
        driver.host_capabilities,
        Some(plain_host_peer().capabilities)
    );

    receive_frame(&mut driver, &response);
    assert_eq!(driver.conn.state, State::Open);
    let updated_peer = attachment_host();
    let updated_capabilities = updated_peer.capabilities.clone();
    send_from_host(&mut driver, &mut host, &Envelope::PeerInfo(updated_peer));
    assert_eq!(driver.host_capabilities, Some(updated_capabilities));

    driver.conn_event(EventKind::Stop, None);
    let stopped = driver.conn.state.clone();
    assert_ne!(stopped, State::Open);
    let stopped_capabilities = driver.host_capabilities.clone();
    send_from_host(
        &mut driver,
        &mut host,
        &Envelope::PeerInfo(plain_host_peer()),
    );
    assert_eq!(driver.conn.state, stopped);
    assert_eq!(driver.host_capabilities, stopped_capabilities);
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
    let (handle, driver) = Driver::new(
        Arc::new(SystemPlatform {
            dir: dir.to_path_buf(),
        }),
        Box::new(TestProtector),
        Options::default(),
        "test",
        |_| {},
    );
    (handle, driver.with_locale(crate::i18n::Locale::En))
}

fn paired_driver(dir: &Path) -> (Handle, Driver) {
    let (handle, driver) = Driver::new(
        Arc::new(SystemPlatform {
            dir: dir.to_path_buf(),
        }),
        Box::new(TestProtector),
        Options::default(),
        "test",
        |_| {},
    );
    let mut driver = driver.with_locale(crate::i18n::Locale::En);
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
async fn remote_erase_cancels_attachment_uploads_and_prevents_journal_replay() {
    let dir = TempDir::new("erase-attachment-journal");
    let (_, mut driver) = paired_driver(&dir.0);
    let (mut rx, mut host) = open_session(&mut driver, attachment_host());
    fail_captioned(&mut driver, &mut rx, &mut host, CONV_A);
    let survivor = fail_captioned(&mut driver, &mut rx, &mut host, CONV_B);
    for (conv_id, id) in [(CONV_A, RETRY_ID), (CONV_B, RETRY_ID)] {
        driver.transfer_event(transfer::Event::SendFiles {
            conv_id: conv_id.into(),
            message_id: id.into(),
            text: "caption".into(),
            files: vec![notes_file()],
        });
    }
    let erased_upload = upload_id(&drain(&mut rx, &mut host));
    send_from_host(
        &mut driver,
        &mut host,
        &Envelope::ConvUpdate(Conversation {
            conv_id: CONV_A.into(),
            rev: None,
            updated_at: 0,
            title: None,
            archived: false,
            deleted: true,
            ..Default::default()
        }),
    );
    send_from_host(
        &mut driver,
        &mut host,
        &Envelope::UploadAck(UploadAck {
            attachment_id: erased_upload,
            index: 0,
            done: true,
        }),
    );
    assert!(
        outbox_row(&driver, CONV_A, RETRY_ID).is_none(),
        "late upload ACK queued an erased chat message"
    );
    let sent = finish_captioned_upload_in(&mut driver, &mut rx, &mut host, CONV_B);
    assert_eq!(sent.message_id, RETRY_ID);
    assert!(!driver
        .outbox
        .rows
        .iter()
        .any(|r| r.message.conv_id == CONV_A));
    drop(driver);

    let (_, mut restarted) = new_driver(&dir.0);
    restarted.launch();
    assert_failed_caption(&restarted, CONV_B, &survivor);
    assert!(!restarted
        .outbox
        .rows
        .iter()
        .any(|r| r.message.conv_id == CONV_A));
    let (mut rx, mut host, mut envelopes) = open_session_seen(&mut restarted, attachment_host());
    envelopes.extend(drain(&mut rx, &mut host));
    assert_eq!(sent_message(&envelopes, RETRY_ID).conv_id, CONV_B);
    assert!(!envelopes.iter().any(|e| matches!(e, Envelope::Upload(_))));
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

    let (_, reloaded) = Driver::new(
        Arc::new(SystemPlatform { dir: dir.0.clone() }),
        Box::new(TestProtector),
        Options::default(),
        "test",
        |_| {},
    );
    let mut reloaded = reloaded.with_locale(crate::i18n::Locale::En);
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

fn plain_host_peer() -> PeerInfo {
    files_host(false)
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
    finish_captioned_upload_in(driver, rx, host, CONVERSATION)
}

fn finish_captioned_upload_in(
    driver: &mut Driver,
    rx: &mut crate::outgoing::Writer,
    host: &mut Session,
    conv_id: &str,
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
    assert_eq!(message.conv_id, conv_id);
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
            reason: None,
            provider: None,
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
    assert_eq!(
        item.attachments,
        attachment
            .iter()
            .map(|a| Attachment {
                uploaded: Some(true),
                ..a.clone()
            })
            .collect::<Vec<_>>()
    );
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

fn fail_captioned(
    driver: &mut Driver,
    rx: &mut crate::outgoing::Writer,
    host: &mut Session,
    conv_id: &str,
) -> Vec<Attachment> {
    driver.transfer_event(transfer::Event::SendFiles {
        conv_id: conv_id.into(),
        message_id: SHARED_ID.into(),
        text: "caption".into(),
        files: vec![notes_file()],
    });
    let sent = finish_captioned_upload_in(driver, rx, host, conv_id);
    assert_eq!(sent.message_id, SHARED_ID);
    reject(driver, conv_id, SHARED_ID);
    let row = outbox_row(driver, conv_id, SHARED_ID).expect("rejected attachment row");
    assert_eq!(row.mark, outbox::Mark::Failed("nope".into()));
    row.message.attachments.clone().unwrap()
}

fn outbox_row<'a>(driver: &'a Driver, conv_id: &str, message_id: &str) -> Option<&'a outbox::Row> {
    driver
        .outbox
        .rows
        .iter()
        .find(|r| r.message.conv_id == conv_id && r.message.message_id == message_id)
}

fn assert_failed_caption(driver: &Driver, conv_id: &str, attachment: &[Attachment]) {
    let row = outbox_row(driver, conv_id, SHARED_ID).expect("failed attachment row lost");
    assert_eq!(row.mark, outbox::Mark::Failed("nope".into()));
    assert_eq!(row.message.text, "caption");
    assert_eq!(row.message.attachments.as_deref(), Some(attachment));
}

fn deliver_retry_a(driver: &mut Driver, host: &mut Session) {
    send_from_host(
        driver,
        host,
        &Envelope::Delivered(crate::events::MessageRef {
            conv_id: CONV_A.into(),
            message_id: RETRY_ID.into(),
        }),
    );
    assert_eq!(
        outbox_row(driver, CONV_A, RETRY_ID).map(|r| r.mark.clone()),
        Some(outbox::Mark::Delivered)
    );
}

#[tokio::test]
async fn retrying_one_conversation_keeps_another_conversations_failed_attachment_with_the_same_id()
{
    let dir = TempDir::new("retry-shared-journal");
    let (_, mut driver) = paired_driver(&dir.0);
    let (mut rx, mut host) = open_session(&mut driver, attachment_host());
    let attachment = fail_captioned(&mut driver, &mut rx, &mut host, CONV_B);
    queue_message(&mut driver, CONV_A, SHARED_ID);
    reject(&mut driver, CONV_A, SHARED_ID);
    retry_a(&mut driver);
    deliver_retry_a(&mut driver, &mut host);
    assert_failed_caption(&driver, CONV_B, &attachment);
    drop(driver);

    let (handle, mut relaunched) = new_driver(&dir.0);
    relaunched.launch();
    assert_failed_caption(&relaunched, CONV_B, &attachment);
    assert!(outbox_row(&relaunched, CONV_B, RETRY_ID).is_none());
    assert!(outbox_row(&relaunched, CONV_A, SHARED_ID).is_none());
    relaunched.sync_event(sync::Event::Open(Some(CONV_B.into())));
    relaunched.publish();
    let open = handle.snapshot().open.unwrap();
    let item = open
        .items
        .iter()
        .find(|i| i.id == SHARED_ID)
        .expect("failed row in the conversation");
    assert_eq!(item.mark, Some(outbox::Mark::Failed("nope".into())));
    assert_eq!(item.text, "caption");
    assert_eq!(
        item.attachments.iter().map(|a| &a.id).collect::<Vec<_>>(),
        attachment.iter().map(|a| &a.id).collect::<Vec<_>>()
    );
}

#[tokio::test]
async fn retrying_a_failed_attachment_rekeys_only_its_own_conversations_journal_entry() {
    let dir = TempDir::new("retry-own-journal");
    let (_, mut driver) = paired_driver(&dir.0);
    let (mut rx, mut host) = open_session(&mut driver, attachment_host());
    let a = fail_captioned(&mut driver, &mut rx, &mut host, CONV_A);
    let b = fail_captioned(&mut driver, &mut rx, &mut host, CONV_B);
    assert_ne!(a[0].id, b[0].id);
    retry_a(&mut driver);
    drop(driver);

    let (_, mut retrying) = new_driver(&dir.0);
    retrying.launch();
    assert!(outbox_row(&retrying, CONV_A, SHARED_ID).is_none());
    let row = outbox_row(&retrying, CONV_A, RETRY_ID).expect("retried attachment row lost");
    assert_eq!(row.mark, outbox::Mark::Queued);
    assert_eq!(row.message.text, "caption");
    assert_eq!(row.message.attachments.as_ref(), Some(&a));
    assert_failed_caption(&retrying, CONV_B, &b);
    assert_eq!(retrying.outbox.rows.len(), 2);
    let (_, mut host) = open_session(&mut retrying, attachment_host());
    deliver_retry_a(&mut retrying, &mut host);
    drop(retrying);

    let (_, mut finished) = new_driver(&dir.0);
    finished.launch();
    assert_eq!(finished.outbox.rows.len(), 1);
    assert_failed_caption(&finished, CONV_B, &b);
}

#[tokio::test]
async fn attachment_retry_waits_for_the_journal_and_survives_relaunch_after_write_failure() {
    let dir = TempDir::new("retry-journal-write-failure");
    let (_, mut driver) = paired_driver(&dir.0);
    let (mut rx, mut host) = open_session(&mut driver, attachment_host());
    let attachment = fail_captioned(&mut driver, &mut rx, &mut host, CONV_A);
    let journal_tmp = dir.0.join("attachments/.pending-sends.json.tmp");
    std::fs::create_dir(&journal_tmp).unwrap();

    retry_a(&mut driver);

    assert!(!drain(&mut rx, &mut host).iter().any(
        |envelope| matches!(envelope, Envelope::Message(message) if message.message_id == RETRY_ID)
    ));
    assert_failed_caption(&driver, CONV_A, &attachment);
    assert!(outbox_row(&driver, CONV_A, RETRY_ID).is_none());
    drop(driver);
    std::fs::remove_dir(journal_tmp).unwrap();

    let (_, mut relaunched) = new_driver(&dir.0);
    relaunched.launch();
    assert_failed_caption(&relaunched, CONV_A, &attachment);
    let (mut rx, mut host) = open_session(&mut relaunched, attachment_host());
    assert!(!drain(&mut rx, &mut host)
        .iter()
        .any(|envelope| matches!(envelope, Envelope::Message(_))));
    retry_a(&mut relaunched);
    assert!(drain(&mut rx, &mut host).iter().any(
        |envelope| matches!(envelope, Envelope::Message(message) if message.message_id == RETRY_ID)
    ));
}

fn answer_history(
    driver: &mut Driver,
    rx: &mut crate::outgoing::Writer,
    host: &mut Session,
    items: Vec<crate::model::Item>,
) {
    loop {
        match pop_envelope(rx, host) {
            Some(Envelope::History(h)) => {
                assert_eq!(h.conv_id, CONVERSATION);
                assert_eq!(h.before, None);
                break;
            }
            Some(Envelope::Message(m)) => panic!("failed send resent: {m:?}"),
            Some(_) => {}
            None => panic!("missing history request"),
        }
    }
    send_from_host(
        driver,
        host,
        &Envelope::History(crate::events::History {
            request_id: None,
            conv_id: CONVERSATION.into(),
            before: None,
            items: Some(items),
            more: false,
        }),
    );
}

#[tokio::test]
async fn failed_attachment_send_stays_visible_through_history_until_the_host_has_it() {
    let dir = TempDir::new("failed-history");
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
            reason: None,
            provider: None,
        }),
    );
    drop(driver);

    let (handle, mut relaunched) = new_driver(&dir.0);
    relaunched.launch();
    relaunched.sync_event(sync::Event::Open(Some(CONVERSATION.into())));
    let (mut rx, mut host) = open_session(&mut relaunched, attachment_host());
    send_from_host(
        &mut relaunched,
        &mut host,
        &Envelope::ConvList(crate::events::ConvList {
            conversations: Some(vec![Conversation {
                conv_id: CONVERSATION.into(),
                rev: None,
                updated_at: 1,
                title: None,
                archived: false,
                deleted: false,
                ..Default::default()
            }]),
            raw: 1,
        }),
    );
    let earlier_id = uuid::Uuid::new_v4().to_string();
    let mut earlier = crate::model::Item::live("agent", &earlier_id, "hello", 1);
    earlier.seq = Some(1);
    answer_history(&mut relaunched, &mut rx, &mut host, vec![earlier]);
    relaunched.publish();
    let open = handle.snapshot().open.unwrap();
    assert!(open.items.iter().any(|i| i.id == earlier_id));
    let rows: Vec<_> = open
        .items
        .iter()
        .filter(|i| i.id == sent.message_id)
        .collect();
    assert_eq!(rows.len(), 1, "failed row dropped by the history page");
    assert_eq!(rows[0].mark, Some(outbox::Mark::Failed("refused".into())));
    assert_eq!(rows[0].text, "caption");
    assert_eq!(
        rows[0].attachments,
        attachment
            .iter()
            .map(|a| Attachment {
                uploaded: Some(true),
                ..a.clone()
            })
            .collect::<Vec<_>>()
    );
    assert_eq!(
        relaunched.outbox.rows[0].mark,
        outbox::Mark::Failed("refused".into())
    );

    relaunched.sync_event(sync::Event::Open(None));
    relaunched.sync_event(sync::Event::Open(Some(CONVERSATION.into())));
    let mut hosted = crate::model::Item::live("user", &sent.message_id, "caption", 2);
    hosted.seq = Some(2);
    hosted.attachments = attachment.clone();
    answer_history(&mut relaunched, &mut rx, &mut host, vec![hosted]);
    relaunched.publish();
    let open = handle.snapshot().open.unwrap();
    let rows: Vec<_> = open
        .items
        .iter()
        .filter(|i| i.id == sent.message_id)
        .collect();
    assert_eq!(rows.len(), 1, "hosted copy duplicated the failed row");
    assert!(!matches!(rows[0].mark, Some(outbox::Mark::Failed(_))));
    relaunched.outbox_event(outbox::Event::Retry {
        conv_id: sent.conv_id.clone(),
        message_id: sent.message_id.clone(),
        new_id: RETRY_ID.into(),
    });
    assert!(!drain(&mut rx, &mut host)
        .iter()
        .any(|envelope| matches!(envelope, Envelope::Message(_))));
    drop(relaunched);
    let (_, mut reopened) = new_driver(&dir.0);
    reopened.launch();
    assert!(outbox_row(&reopened, &sent.conv_id, &sent.message_id).is_none());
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
            request_id: None,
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
        driver.liveness.notice(FILES_CONV, &derived),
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

fn pending_direct(driver: &mut Driver) -> u64 {
    let generation = driver.direct.next_generation();
    let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
    let task = tokio::spawn(std::future::pending::<()>());
    driver.direct.attach("ws://127.0.0.1:1".into(), tx, task);
    generation
}

#[tokio::test]
async fn driver_stopped_direct_attempt_ignores_late_opened() {
    let dir = TempDir::new("direct-stale-opened");
    let (_handle, mut driver) = paired_driver(&dir.0);
    let _ = open_session(&mut driver, plain_host_peer());
    let generation = pending_direct(&mut driver);
    driver.connect_relay();
    driver.handle_direct_event(DirectEvent::Opened {
        generation,
        url: "ws://127.0.0.1:1".into(),
        peer: plain_host_peer(),
        pq: false,
    });
    assert!(!driver.direct.is_open());
    assert_ne!(driver.conn.state, State::Idle(None));
}

#[tokio::test]
async fn driver_direct_lost_before_open_gets_a_fresh_relay_session() {
    let dir = TempDir::new("direct-lost-before-open");
    let (_handle, mut driver) = paired_driver(&dir.0);
    let _ = open_session(&mut driver, plain_host_peer());
    let generation = pending_direct(&mut driver);
    driver.handle_direct_event(DirectEvent::Failed { generation });
    assert_ne!(driver.conn.state, State::Open);
    assert_eq!(driver.conn.state, State::Backoff);
    let timer = driver.conn.timer_generations[Timer::Backoff.index()];
    driver.conn_event(EventKind::Timer(Timer::Backoff), Some(timer));
    let _ = open_session(&mut driver, plain_host_peer());
    assert_eq!(driver.conn.state, State::Open);
}

const DIRECT_URL: &str = "ws://127.0.0.1:1";
const CONV: &str = "6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b";
const OTHER: &str = "7a2d3b4c-5e6f-4a70-9b8c-0d1e2f3a4b5c";

#[derive(Clone, Default)]
struct Flaky {
    fail: Arc<AtomicBool>,
    saves: Arc<AtomicUsize>,
}
impl Protector for Flaky {
    fn protect(&self, data: &[u8]) -> std::io::Result<Vec<u8>> {
        self.saves.fetch_add(1, Ordering::Relaxed);
        if self.fail.load(Ordering::Relaxed) {
            return Err(std::io::Error::other("refused"));
        }
        Ok(data.to_vec())
    }
    fn unprotect(&self, data: &[u8]) -> std::io::Result<Vec<u8>> {
        Ok(data.to_vec())
    }
}

fn code_record() -> Pairing {
    let link = Link::parse(&format!(
        "yorozu://pair?v=3&relay=ws://localhost&key={}&room={}&token=AQ&secret=Ag",
        b64(wire::static_public(&[1u8; 32])),
        b64([9u8; 32]),
    ))
    .unwrap();
    Pairing::new(&link, [2u8; 32], [3u8; 32])
}

fn direct_first_record() -> Pairing {
    let mut record = code_record();
    record.secret = None;
    record.paired_at = Some(100);
    record
}

fn known_record() -> Pairing {
    let mut record = direct_first_record();
    record.standing = Standing::Known;
    record.token = None;
    record
}

fn start(dir: &Path, protector: Flaky, record: Option<Pairing>) -> (Handle, Driver) {
    let (handle, driver) = Driver::new(
        Arc::new(SystemPlatform {
            dir: dir.to_path_buf(),
        }),
        Box::new(protector),
        Options {
            direct_enabled: true,
            ..Options::default()
        },
        "test",
        |_| {},
    );
    let mut driver = driver.with_locale(crate::i18n::Locale::En);
    if let Some(record) = record {
        FileStore::new(dir, Box::new(TestProtector))
            .save(&record)
            .unwrap();
    }
    driver.launch();
    (handle, driver)
}

fn relay_until_join(driver: &mut Driver) -> crate::outgoing::Writer {
    relay_join(driver).0
}

fn relay_join(driver: &mut Driver) -> (crate::outgoing::Writer, bool) {
    assert_eq!(driver.conn.state, State::Dialing);
    driver.close();
    let mut rx = driver.outgoing.open();
    let generation = driver.conn.socket_generation;
    driver.conn_event(EventKind::SocketOpen, Some(generation));
    driver.relay(json!({"type":"nonce","nonce":"abc"}), generation);
    let join = rx.try_recv_settled().unwrap().0;
    assert_eq!(join["type"], "join");
    (rx, join.get("token").is_some())
}

fn relay_close(driver: &mut Driver, reason: &str) {
    let generation = driver.conn.socket_generation;
    driver.conn_event(
        EventKind::Close {
            code: 4001,
            reason: reason.into(),
        },
        Some(generation),
    );
}

fn fire_backoff(driver: &mut Driver) {
    let timer = driver.conn.timer_generations[Timer::Backoff.index()];
    driver.conn_event(EventKind::Timer(Timer::Backoff), Some(timer));
}

fn opened(generation: u64, peer: PeerInfo) -> DirectEvent {
    DirectEvent::Opened {
        generation,
        url: DIRECT_URL.into(),
        peer,
        pq: false,
    }
}

fn open_direct(
    driver: &mut Driver,
    peer: PeerInfo,
) -> tokio::sync::mpsc::UnboundedReceiver<DirectOutgoing> {
    let generation = driver.direct.next_generation();
    let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
    let task = tokio::spawn(std::future::pending::<()>());
    driver.direct.attach(DIRECT_URL.into(), tx, task);
    driver.handle_direct_event(opened(generation, peer));
    assert!(driver.direct.is_open());
    rx
}

fn peer_with(capabilities: &[&str], media_max_bytes: Option<u64>) -> PeerInfo {
    PeerInfo {
        capabilities: capabilities.iter().map(|c| (*c).to_owned()).collect(),
        media_max_bytes,
        ..plain_host_peer()
    }
}

fn notice(handle: &Handle) -> (u64, String) {
    handle
        .snapshot()
        .notice
        .map_or((0, String::new()), |n| (n.seq, n.text))
}

#[tokio::test]
async fn input_mode_responses_leave_the_active_conversation_alone() {
    let dir = TempDir::new("input-modes");
    let (handle, mut driver) = paired_driver(&dir.0);
    let (_rx, mut host) = open_session(&mut driver, peer_with(&["input-modes-1"], None));
    driver.sync_event(sync::Event::Open(Some(CONV.into())));
    let typing = |active: bool| json!({"kind":"typing","data":{"convId":CONV,"active":active}});
    send_from_host(&mut driver, &mut host, &typing(true));
    for response in [
        json!({"kind":"input_state","data":{"convId":CONV,"messageId":OTHER,"mode":"queue","state":"queued"}}),
        json!({"kind":"input_stop","data":{"convId":CONV,"ok":true}}),
    ] {
        send_from_host(&mut driver, &mut host, &response);
        driver.publish();
        let open = handle.snapshot().open.unwrap();
        assert!(open.typing && open.items.is_empty(), "{response}");
    }
    send_from_host(&mut driver, &mut host, &typing(false));
    driver.publish();
    assert!(!handle.snapshot().open.unwrap().typing);
}

#[tokio::test]
async fn drop_during_a_pending_direct_attempt_survives_its_queued_opened() {
    let dir = TempDir::new("drop-pending-direct");
    let (_handle, mut driver) = paired_driver(&dir.0);
    let _ = open_session(&mut driver, plain_host_peer());
    let generation = pending_direct(&mut driver);
    driver.drop_session();
    assert_eq!(driver.conn.state, State::Backoff);
    driver.handle_direct_event(opened(generation, plain_host_peer()));
    assert!(!driver.direct.is_open());
    assert_eq!(driver.conn.state, State::Backoff);
    assert!(driver.timers.contains_key(&Timer::Backoff));
}

#[tokio::test]
async fn relay_update_required_during_a_pending_direct_attempt_survives_its_queued_opened() {
    let dir = TempDir::new("update-required-pending-direct");
    let (handle, mut driver) = paired_driver(&dir.0);
    let (_rx, mut host) = open_session(&mut driver, plain_host_peer());
    let generation = pending_direct(&mut driver);
    send_from_host(
        &mut driver,
        &mut host,
        &Envelope::Error(ErrorInfo {
            code: "update_required".into(),
            message: String::new(),
            conv_id: None,
        }),
    );
    let terminal = State::Idle(Some(connection::Terminal::UpdateRequired));
    assert_eq!(driver.conn.state, terminal);
    driver.handle_direct_event(opened(generation, plain_host_peer()));
    assert!(!driver.direct.is_open());
    assert_eq!(driver.conn.state, terminal);
    assert_eq!(driver.pairing, pairing::State::Paired);
    driver.publish();
    assert!(handle.snapshot().update_required);
}

#[tokio::test]
async fn pq_pin_save_failure_with_a_live_relay_backs_off_and_retries_the_pin() {
    let dir = TempDir::new("pq-pin-live-relay");
    let flaky = Flaky::default();
    let (_handle, mut driver) = start(&dir.0, flaky.clone(), Some(known_record()));
    let _ = open_session(&mut driver, plain_host_peer());
    let generation = pending_direct(&mut driver);
    flaky.fail.store(true, Ordering::Relaxed);
    driver.handle_direct_event(DirectEvent::PqUpgradeRequired { generation });
    assert_eq!(driver.conn.state, State::Backoff);
    assert!(driver.session.is_none());
    assert!(!driver.record.as_ref().unwrap().pq);

    let attempts = flaky.saves.load(Ordering::Relaxed);
    fire_backoff(&mut driver);
    assert!(flaky.saves.load(Ordering::Relaxed) > attempts);
    assert_eq!(driver.conn.state, State::Backoff);

    flaky.fail.store(false, Ordering::Relaxed);
    fire_backoff(&mut driver);
    assert_eq!(driver.conn.state, State::Dialing);
    assert!(matches!(driver.store.load(), Loaded::Pairing(saved) if saved.pq));
}

#[tokio::test]
async fn recovery_restart_retries_an_interrupted_attempt_or_failed_cleanup() {
    for cleanup in [false, true] {
        let dir = TempDir::new("attempt-restart");
        let flaky = Flaky::default();
        let (_, mut driver) = start(&dir.0, flaky.clone(), Some(code_record()));
        driver.close();
        assert!(driver.mark_direct_first());
        if cleanup {
            flaky.fail.store(true, Ordering::Relaxed);
            driver.unmark_direct_first();
        }
        drop(driver);
        let (_, mut driver) = start(&dir.0, Flaky::default(), None);
        assert!(relay_join(&mut driver).1);
        driver.relay(
            json!({"type":"joined","ownerOnline":false}),
            driver.conn.socket_generation,
        );
        assert!(matches!(driver.store.load(), Loaded::Pairing(saved)
            if saved.standing == Standing::Known && saved.direct_recovery.is_none()));
    }
}

#[tokio::test]
async fn recovery_legacy_unresolved_marker_stops_on_rejection_without_losing_keys() {
    let dir = TempDir::new("legacy-attempt");
    let mut record = code_record();
    record.paired_at = Some(100);
    let (handle, mut driver) = start(&dir.0, Flaky::default(), Some(record));
    assert!(relay_join(&mut driver).1);
    relay_close(&mut driver, "unknown token");
    assert!(!relay_join(&mut driver).1);
    relay_close(&mut driver, "unknown device");
    assert_eq!(
        driver.conn.state,
        State::Idle(Some(connection::Terminal::PairingFailed))
    );
    assert!(!driver.timers.contains_key(&Timer::Backoff));
    assert_eq!(driver.pairing, pairing::State::Pairing);
    assert!(matches!(driver.store.load(), Loaded::Pairing(_)));
    assert!(notice(&handle).1.contains("Restart"));
}

#[tokio::test]
async fn recovery_host_acceptance_survives_failed_pin_and_relaunch() {
    let dir = TempDir::new("accepted-upgrade");
    let flaky = Flaky::default();
    let (handle, mut driver) = start(&dir.0, flaky.clone(), Some(code_record()));
    assert!(relay_join(&mut driver).1);
    assert!(driver.mark_direct_first());
    let generation = pending_direct(&mut driver);
    relay_close(&mut driver, "expired token");
    flaky.fail.store(true, Ordering::Relaxed);
    driver.handle_direct_event(DirectEvent::PqUpgradeRequired { generation });
    assert!(driver.record.is_some() && driver.conn.direct_paired);
    assert!(matches!(driver.store.load(), Loaded::Pairing(_)));
    assert_eq!(notice(&handle).1, pairing::S13);
    flaky.fail.store(false, Ordering::Relaxed);
    fire_backoff(&mut driver);
    driver.close();
    drop(driver);
    let (_, mut driver) = start(&dir.0, Flaky::default(), None);
    assert!(driver.conn.pq && driver.conn.direct_paired);
    assert!(!relay_join(&mut driver).1);
    relay_close(&mut driver, "unknown device");
    assert_eq!(driver.conn.state, State::Backoff);
    assert!(matches!(driver.store.load(), Loaded::Pairing(_)));
}

#[tokio::test]
async fn recovery_host_acceptance_survives_failed_replacement() {
    let dir = TempDir::new("accepted-replacement");
    let (_, mut driver) = start(&dir.0, Flaky::default(), Some(code_record()));
    assert!(relay_join(&mut driver).1);
    assert!(driver.mark_direct_first());
    let generation = pending_direct(&mut driver);
    relay_close(&mut driver, "expired token");
    driver.handle_direct_event(DirectEvent::PqUpgradeRequired { generation });
    assert!(driver.direct.is_pending());
    let replacement = driver.direct.generation();
    assert_ne!(replacement, generation);
    driver.handle_direct_event(DirectEvent::PqFailed {
        generation: replacement,
        error: PqError::Timeout,
    });
    assert!(matches!(driver.store.load(), Loaded::Pairing(saved)
        if saved.pq && saved.direct_recovery == Some(DirectRecovery::HostAccepted)));
    assert!(!relay_join(&mut driver).1);
    relay_close(&mut driver, "unknown device");
    assert_eq!(driver.conn.state, State::Backoff);
    assert!(driver.record.is_some());
}

#[tokio::test]
async fn recovery_restart_preserves_pending_relay_verdict() {
    let dir = TempDir::new("verdict-restart");
    let (_, mut driver) = start(&dir.0, Flaky::default(), Some(direct_first_record()));
    let _direct = open_direct(&mut driver, plain_host_peer());
    driver.handle_direct_event(DirectEvent::Closed {
        generation: driver.direct.generation(),
        code: direct::CLOSE_UNAUTHORIZED,
        reason: "revoked".into(),
    });
    driver.close();
    assert!(matches!(driver.store.load(), Loaded::Pairing(saved)
        if saved.direct_recovery == Some(DirectRecovery::AwaitingRelayVerdict)));
    drop(driver);
    let (_, mut driver) = start(&dir.0, Flaky::default(), None);
    assert!(!driver.mark_direct_first());
    assert!(!relay_join(&mut driver).1);
    relay_close(&mut driver, "unknown device");
    assert_eq!(
        driver.pairing,
        pairing::State::Removed(pairing::Removed::Revoked)
    );
    assert_eq!(driver.store.load(), Loaded::Missing);
    assert!(!driver.timers.contains_key(&Timer::Backoff));
}

#[tokio::test]
async fn recovery_direct_first_device_commands_have_visible_results_without_poll_spam() {
    let dir = TempDir::new("direct-only-devices");
    let (handle, mut driver) = start(&dir.0, Flaky::default(), Some(direct_first_record()));
    let mut rx = open_direct(&mut driver, peer_with(&["devices", "invite"], None));
    while rx.try_recv().is_ok() {}
    let task = tokio::spawn(driver.run_loop());
    for (command, seq) in [
        (Command::RefreshDevices, 1),
        (Command::RequestInvite, 2),
        (Command::RemoveDevice("other".into()), 3),
        (Command::RefreshDevices, 3),
    ] {
        handle.command(command).unwrap();
        handle.unsent().await.unwrap();
        assert_eq!(notice(&handle), (seq, direct::RELAY_ONLY.into()));
        assert!(rx.try_recv().is_err());
    }
    handle.command(Command::Quit).unwrap();
    task.await.unwrap();
}

#[tokio::test]
async fn recovery_storage_error_and_direct_warning_share_the_notice() {
    let dir = TempDir::new("direct-open-warning");
    let flaky = Flaky::default();
    let (handle, mut driver) = start(&dir.0, flaky.clone(), Some(code_record()));
    assert!(driver.mark_direct_first());
    flaky.fail.store(true, Ordering::Relaxed);
    let _direct = open_direct(&mut driver, peer_with(&[host::AUTH_HEALTH], None));
    let text = notice(&handle).1;
    assert!(text.contains(pairing::S13) && text.contains(host::DIRECT_UNSEEN));
}

#[tokio::test]
async fn revoke_close_on_an_established_direct_session_ends_at_the_relay_verdict() {
    let dir = TempDir::new("direct-revoked");
    let (_handle, mut driver) = start(&dir.0, Flaky::default(), Some(direct_first_record()));
    assert!(driver.conn.direct_paired);
    let _direct = open_direct(&mut driver, plain_host_peer());
    let generation = driver.direct.generation();
    driver.handle_direct_event(DirectEvent::Closed {
        generation,
        code: direct::CLOSE_UNAUTHORIZED,
        reason: "revoked".into(),
    });
    assert!(!driver.direct.is_open());
    assert!(driver.record.is_some());
    let _relay = relay_until_join(&mut driver);
    relay_close(&mut driver, "unknown device");
    assert_eq!(
        driver.pairing,
        pairing::State::Removed(pairing::Removed::Revoked)
    );
    assert_eq!(driver.conn.state, State::Idle(None));
    assert!(!driver.timers.contains_key(&Timer::Backoff));
}

#[tokio::test]
async fn refused_direct_handshake_keeps_the_direct_first_grace() {
    let dir = TempDir::new("direct-refused");
    let (_handle, mut driver) = start(&dir.0, Flaky::default(), Some(direct_first_record()));
    let generation = pending_direct(&mut driver);
    driver.handle_direct_event(DirectEvent::Closed {
        generation,
        code: direct::CLOSE_UNAUTHORIZED,
        reason: "revoked".into(),
    });
    assert_eq!(driver.conn.state, State::Backoff);
    fire_backoff(&mut driver);
    let _relay = relay_until_join(&mut driver);
    relay_close(&mut driver, "unknown device");
    assert_eq!(driver.conn.state, State::Backoff);
    assert_eq!(driver.pairing, pairing::State::Paired);
    assert!(matches!(driver.store.load(), Loaded::Pairing(_)));
}

#[tokio::test]
async fn relay_rejection_waits_for_a_pending_first_direct_handshake_that_opens() {
    let dir = TempDir::new("code-direct-opens");
    let (_handle, mut driver) = start(&dir.0, Flaky::default(), Some(code_record()));
    assert_eq!(driver.pairing, pairing::State::Pairing);
    let _relay = relay_until_join(&mut driver);
    let generation = pending_direct(&mut driver);
    relay_close(&mut driver, "expired token");
    assert_eq!(driver.pairing, pairing::State::Pairing);
    assert!(driver.direct.is_pending());
    driver.handle_direct_event(opened(generation, plain_host_peer()));
    assert!(driver.direct.is_open());
    assert_eq!(driver.pairing, pairing::State::Paired);
    assert!(matches!(
        driver.store.load(),
        Loaded::Pairing(saved) if saved.paired_at.is_some() && saved.secret.is_none()
    ));
}

#[tokio::test]
async fn relay_rejection_applies_once_the_pending_first_direct_handshake_fails() {
    let dir = TempDir::new("code-direct-fails");
    let (handle, mut driver) = start(&dir.0, Flaky::default(), Some(code_record()));
    let _relay = relay_until_join(&mut driver);
    let generation = pending_direct(&mut driver);
    relay_close(&mut driver, "expired token");
    assert_eq!(driver.pairing, pairing::State::Pairing);
    assert!(driver.record.is_some());
    driver.handle_direct_event(DirectEvent::Failed { generation });
    assert_eq!(driver.pairing, pairing::State::Unpaired);
    assert!(driver.record.is_none());
    assert_eq!(driver.store.load(), Loaded::Missing);
    assert_eq!(notice(&handle).1, pairing::S4);
}

#[tokio::test]
async fn direct_first_pairing_survives_a_failed_record_write_and_restart() {
    let dir = TempDir::new("direct-first-write-fails");
    let flaky = Flaky::default();
    let (_handle, mut driver) = start(&dir.0, flaky.clone(), Some(code_record()));
    driver.start_direct(DIRECT_URL.into());
    assert!(driver.direct.is_pending());
    let generation = driver.direct.generation();
    flaky.fail.store(true, Ordering::Relaxed);
    driver.handle_direct_event(opened(generation, plain_host_peer()));
    assert_eq!(driver.pairing, pairing::State::Paired);
    drop(driver);

    let (handle, mut driver) = start(&dir.0, Flaky::default(), None);
    assert!(relay_join(&mut driver).1);
    relay_close(&mut driver, "expired token");
    assert_eq!(
        driver.conn.state,
        State::Idle(Some(connection::Terminal::PairingFailed))
    );
    assert_eq!(notice(&handle).1, direct::UNCONFIRMED);
    assert!(driver.record.is_some());
    assert!(matches!(driver.store.load(), Loaded::Pairing(_)));
}

#[tokio::test]
async fn failed_first_direct_attempt_leaves_an_ordinary_unused_code() {
    let dir = TempDir::new("direct-first-attempt-fails");
    let (_handle, mut driver) = start(&dir.0, Flaky::default(), Some(code_record()));
    driver.start_direct(DIRECT_URL.into());
    assert!(matches!(driver.store.load(), Loaded::Pairing(saved)
        if saved.paired_at.is_none() && saved.direct_recovery == Some(DirectRecovery::Attempted)));
    let generation = driver.direct.generation();
    driver.handle_direct_event(DirectEvent::Failed { generation });
    assert_eq!(driver.pairing, pairing::State::Pairing);
    assert!(matches!(driver.store.load(), Loaded::Pairing(saved)
        if saved.paired_at.is_none() && saved.direct_recovery.is_none()));
    drop(driver);

    let (handle, mut driver) = start(&dir.0, Flaky::default(), None);
    let _relay = relay_until_join(&mut driver);
    relay_close(&mut driver, "expired token");
    assert_eq!(driver.pairing, pairing::State::Unpaired);
    assert_eq!(driver.store.load(), Loaded::Missing);
    assert_eq!(notice(&handle).1, pairing::S4);
}

#[tokio::test]
async fn first_direct_attempt_does_not_start_when_its_recovery_state_cannot_be_saved() {
    let dir = TempDir::new("direct-first-marker-fails");
    let flaky = Flaky::default();
    let (handle, mut driver) = start(&dir.0, flaky.clone(), Some(code_record()));
    flaky.fail.store(true, Ordering::Relaxed);
    driver.start_direct(DIRECT_URL.into());
    assert!(!driver.direct.is_pending());
    assert_eq!(driver.record.as_ref().unwrap().paired_at, None);
    assert_eq!(driver.record.as_ref().unwrap().direct_recovery, None);
    assert_eq!(notice(&handle).1, pairing::S13);
}

#[tokio::test]
async fn erasing_a_conversation_cancels_its_queued_direct_message() {
    let dir = TempDir::new("direct-erase");
    let (_handle, mut driver) = paired_driver(&dir.0);
    let mut rx = open_direct(&mut driver, plain_host_peer());
    for conv_id in [CONV, OTHER] {
        driver.outbox_event(outbox::Event::Send(ChatMessage {
            conv_id: conv_id.into(),
            message_id: uuid::Uuid::new_v4().to_string(),
            text: "queued".into(),
            attachments: None,
            reply_to: None,
        }));
    }
    driver.execute(Effect::Chat(Envelope::ConvUpdate(Conversation {
        conv_id: OTHER.into(),
        rev: None,
        updated_at: 0,
        title: None,
        archived: false,
        deleted: true,
        ..Default::default()
    })));
    driver.direct.stop();
    let mut written = Vec::new();
    while let Some(outgoing) = next_outgoing(&mut rx).await {
        if let DirectOutgoing::Message {
            envelope: Envelope::Message(message),
            ..
        } = outgoing
        {
            written.push(message.conv_id);
        }
    }
    assert_eq!(written, [CONV]);
}

#[tokio::test]
async fn direct_opened_installs_its_own_peer_for_transfer_startup() {
    let dir = TempDir::new("direct-peer");
    let (handle, mut driver) = paired_driver(&dir.0);
    let _ = open_session(&mut driver, plain_host_peer());
    driver.publish();
    assert_eq!(handle.snapshot().attachments_available, Some(false));
    let _direct = open_direct(
        &mut driver,
        peer_with(
            &["unversioned-wire", CAPABILITY, RESUME_CAPABILITY],
            Some(2 * 1024 * 1024),
        ),
    );
    driver.publish();
    let snapshot = handle.snapshot();
    assert_eq!(snapshot.attachments_available, Some(true));
    assert_eq!(snapshot.media_max_bytes, Some(2 * 1024 * 1024));
}

#[tokio::test]
async fn relay_gated_commands_over_direct_refresh_crons_and_refuse_visibly() {
    let dir = TempDir::new("direct-gates");
    let (handle, mut driver) = paired_driver(&dir.0);
    let mut rx = open_direct(&mut driver, plain_host_peer());
    while rx.try_recv().is_ok() {}
    driver.refresh_crons();
    assert!(matches!(
        rx.try_recv(),
        Ok(DirectOutgoing::Envelope(Envelope::CronList(_)))
    ));

    let before = notice(&handle).0;
    driver.rename(CONV.into(), "Renamed".into());
    assert_eq!(notice(&handle), (before + 1, direct::RELAY_ONLY.into()));
    driver.set_device_push("device".into(), true);
    assert_eq!(notice(&handle), (before + 2, direct::RELAY_ONLY.into()));
    assert!(rx.try_recv().is_err());
}

#[tokio::test]
async fn a_read_cursor_made_over_direct_is_resent_on_the_next_relay_session() {
    let dir = TempDir::new("direct-read-cursor");
    let (handle, mut driver) = paired_driver(&dir.0);
    let _direct = open_direct(&mut driver, plain_host_peer());
    let generation = driver.direct.generation();
    driver.focus(true);
    driver.sync_event(sync::Event::Open(Some(CONV.into())));
    driver.handle_direct_event(DirectEvent::Envelope {
        generation,
        envelope: Envelope::Reply(Reply {
            conv_id: CONV.into(),
            message_id: OTHER.into(),
            text: "hi".into(),
            ts: 10,
            attachments: None,
            presentation: None,
        }),
    });
    driver.publish();
    assert_eq!(handle.unread(), 0);
    assert_eq!(driver.reads.pending().len(), 1);

    driver.handle_direct_event(DirectEvent::Failed { generation });
    let (_rx, _host, seen) = open_session_seen(&mut driver, plain_host_peer());
    assert!(seen.iter().any(|envelope| matches!(
        envelope,
        Envelope::ReadCursor(cursor) if cursor.conv_id == CONV && cursor.message_id == OTHER
    )));
}

#[tokio::test]
async fn direct_open_says_sign_in_warnings_are_unseen_and_hides_the_all_clear() {
    let dir = TempDir::new("direct-sign-in");
    let (handle, mut driver) = paired_driver(&dir.0);
    let capable = peer_with(&["unversioned-wire", host::AUTH_HEALTH], None);
    let _ = open_session(&mut driver, capable.clone());
    driver.publish();
    assert_eq!(handle.snapshot().host.unwrap().sign_in, Some(vec![]));

    let _direct = open_direct(&mut driver, capable);
    driver.publish();
    let snapshot = handle.snapshot();
    assert_eq!(snapshot.notice.unwrap().text, host::DIRECT_UNSEEN);
    let view = snapshot.host.unwrap();
    assert!(view.connected);
    assert_eq!(view.sign_in, None);
}

#[tokio::test]
async fn history_request_ids_follow_the_peer_on_relay_and_direct() {
    use crate::events::{ConvList, HISTORY_REQUEST_ID};
    let list = Envelope::ConvList(ConvList {
        conversations: Some(vec![]),
        raw: 0,
    });
    for relay_ids in [true, false] {
        let dir = TempDir::new("history-ids");
        let (handle, mut driver) = paired_driver(&dir.0);
        driver.sync_event(sync::Event::Open(Some(CONV.into())));
        let capable = peer_with(&[HISTORY_REQUEST_ID], None);
        let (mut rx, mut host) = open_session(
            &mut driver,
            if relay_ids {
                capable.clone()
            } else {
                plain_host_peer()
            },
        );
        send_from_host(&mut driver, &mut host, &list);
        let relay_page = loop {
            match pop_envelope(&mut rx, &mut host).expect("relay request") {
                Envelope::History(h) => break h,
                _ => continue,
            }
        };
        assert_eq!(relay_page.request_id.is_some(), relay_ids);
        if let Some(id) = &relay_page.request_id {
            let error = ErrorInfo {
                conv_id: Some(CONV.into()),
                code: "internal".into(),
                message: "history failed".into(),
            };
            send_from_host(&mut driver, &mut host, &Envelope::Error(error.clone()));
            send_from_host(
                &mut driver,
                &mut host,
                &Envelope::HistoryError {
                    request_id: b64([0; 16]),
                    error: error.clone(),
                },
            );
            driver.publish();
            assert!(!handle.snapshot().open.unwrap().retry);
            send_from_host(
                &mut driver,
                &mut host,
                &Envelope::HistoryError {
                    request_id: id.clone(),
                    error,
                },
            );
            driver.publish();
            assert!(handle.snapshot().open.unwrap().retry);
        }
        let mut direct = open_direct(
            &mut driver,
            if relay_ids {
                plain_host_peer()
            } else {
                capable
            },
        );
        let generation = driver.direct.generation();
        let incoming = |d: &mut Driver, envelope| {
            d.handle_direct_event(DirectEvent::Envelope {
                generation,
                envelope,
            })
        };
        incoming(&mut driver, list.clone());
        let mut current = direct_history(&mut direct);
        assert_eq!(current.request_id.is_some(), !relay_ids);
        incoming(
            &mut driver,
            Envelope::from_value(&json!({"kind":"typing","data":{"convId":CONV,"active":true}}))
                .unwrap(),
        );
        let row = crate::model::Item::live("agent", OTHER, "answer", 5);
        let mut stale = relay_page;
        stale.items = Some(vec![row.clone()]);
        incoming(&mut driver, Envelope::History(stale));
        driver.publish();
        let open = handle.snapshot().open.unwrap();
        assert!(open.typing && open.items.is_empty() && open.fresh);
        current.items = Some(vec![row]);
        incoming(&mut driver, Envelope::History(current));
        driver.publish();
        let open = handle.snapshot().open.unwrap();
        assert!(!open.typing && !open.fresh);
        assert_eq!(open.items[0].id, OTHER);
    }
}

fn direct_history(
    rx: &mut tokio::sync::mpsc::UnboundedReceiver<DirectOutgoing>,
) -> crate::events::History {
    loop {
        if let DirectOutgoing::Envelope(Envelope::History(h)) =
            rx.try_recv().expect("history request")
        {
            return h;
        }
    }
}

#[tokio::test]
async fn load_older_retries_failed_catch_up_on_shown_rows_then_pages_from_the_reply() {
    use crate::events::{ConvList, MessageRef, HISTORY_REQUEST_ID};
    let dir = TempDir::new("manual-history-retry");
    let (handle, mut driver) = paired_driver(&dir.0);
    let mut direct = open_direct(&mut driver, peer_with(&[HISTORY_REQUEST_ID], None));
    let generation = driver.direct.generation();
    let task = tokio::spawn(driver.run_loop());
    let send = |envelope| {
        handle
            .tx
            .send(Input::Direct(DirectEvent::Envelope {
                generation,
                envelope,
            }))
            .unwrap()
    };
    send(Envelope::ConvList(ConvList {
        conversations: Some(vec![]),
        raw: 0,
    }));
    handle
        .command(Command::OpenConversation(Some(CONV.into())))
        .unwrap();
    assert_eq!(handle.unsent().await, Some(0));
    let mut seed = direct_history(&mut direct);
    let mut item = crate::model::Item::live("agent", OTHER, "page", 7);
    item.seq = Some(7);
    seed.items = Some(vec![item.clone()]);
    send(Envelope::History(seed));
    send(Envelope::RunStarted(MessageRef {
        conv_id: CONV.into(),
        message_id: CONV.into(),
    }));
    assert_eq!(handle.unsent().await, Some(0));
    let a = direct_history(&mut direct);
    send(Envelope::HistoryError {
        request_id: a.request_id.clone().unwrap(),
        error: ErrorInfo {
            code: "internal".into(),
            message: "history failed".into(),
            conv_id: Some(CONV.into()),
        },
    });
    assert_eq!(handle.unsent().await, Some(0));
    let open = handle.snapshot().open.unwrap();
    assert!(!open.fresh && open.retry && open.items.len() == 1);
    handle.command(Command::LoadOlder(CONV.into())).unwrap();
    assert_eq!(handle.unsent().await, Some(0));
    let mut retry = direct_history(&mut direct);
    assert_eq!(retry.conv_id, CONV);
    assert_ne!(retry.request_id, a.request_id);
    assert!(retry.before.is_none());
    retry.items = Some(vec![item]);
    retry.more = true;
    send(Envelope::History(retry));
    handle.command(Command::LoadOlder(CONV.into())).unwrap();
    assert_eq!(handle.unsent().await, Some(0));
    assert_eq!(direct_history(&mut direct).before, Some(7));
    handle.command(Command::Quit).unwrap();
    task.await.unwrap();
}

#[tokio::test]
async fn reconnect_requests_history_for_a_changed_closed_chat() {
    use crate::events::{ConvList, HISTORY_REQUEST_ID};
    let dir = TempDir::new("offline-unread");
    let (handle, mut driver) = paired_driver(&dir.0);
    let peer = peer_with(&[HISTORY_REQUEST_ID], None);
    let (mut rx, mut host) = open_session(&mut driver, peer.clone());
    let list = |rev| {
        Envelope::ConvList(ConvList {
            conversations: Some(vec![Conversation {
                conv_id: CONV.into(),
                rev: Some(rev),
                updated_at: 10,
                title: Some("Closed chat".into()),
                archived: false,
                deleted: false,
                ..Default::default()
            }]),
            raw: 1,
        })
    };
    let read = Envelope::ReadCursor(ReadCursor {
        conv_id: CONV.into(),
        message_id: CONV_A.into(),
        ts: 10,
        unread: false,
    });
    send_from_host(&mut driver, &mut host, &read);
    send_from_host(&mut driver, &mut host, &list(1));
    let mut old = crate::model::Item::live("agent", CONV_A, "Already read", 10);
    old.seq = Some(1);
    let mut seed = std::iter::from_fn(|| pop_envelope(&mut rx, &mut host))
        .find_map(|event| match event {
            Envelope::History(h) if h.conv_id == CONV => Some(h),
            _ => None,
        })
        .expect("first connection must reconstruct the closed chat");
    seed.items = Some(vec![old.clone()]);
    send_from_host(&mut driver, &mut host, &Envelope::History(seed));
    driver.publish();
    assert_eq!(handle.unread(), 0);
    assert!(handle.snapshot().open.is_none());

    driver.drop_session();
    let timer = driver.conn.timer_generations[Timer::Backoff.index()];
    driver.conn_event(EventKind::Timer(Timer::Backoff), Some(timer));
    let (mut rx, mut host) = open_session(&mut driver, peer.clone());
    send_from_host(&mut driver, &mut host, &read);
    send_from_host(&mut driver, &mut host, &list(3));
    let mut page = std::iter::from_fn(|| pop_envelope(&mut rx, &mut host))
        .find_map(|event| match event {
            Envelope::History(h) if h.conv_id == CONV => Some(h),
            _ => None,
        })
        .expect("reconnect must request the changed closed chat");
    assert!(page.request_id.is_some());
    assert!(page.before.is_none());
    let mut first = crate::model::Item::live("agent", CONV_B, "While offline", 20);
    first.seq = Some(2);
    let mut newest = crate::model::Item::live("agent", CONV_C, "Later offline", 30);
    newest.seq = Some(3);
    page.more = true;
    page.items = Some(vec![newest]);
    let mut wrong_id = page.clone();
    wrong_id.request_id = Some(b64([0; 16]));
    send_from_host(&mut driver, &mut host, &Envelope::History(wrong_id));
    driver.publish();
    assert_eq!(handle.unread(), 0);

    send_from_host(&mut driver, &mut host, &Envelope::History(page.clone()));
    let mut older = std::iter::from_fn(|| pop_envelope(&mut rx, &mut host))
        .find_map(|event| match event {
            Envelope::History(h) if h.conv_id == CONV => Some(h),
            _ => None,
        })
        .expect("reconnect must page through the closed chat");
    assert_eq!(older.before, Some(3));
    assert_ne!(older.request_id, page.request_id);
    send_from_host(&mut driver, &mut host, &Envelope::History(page));
    send_from_host(
        &mut driver,
        &mut host,
        &Envelope::HistoryError {
            request_id: older.request_id.clone().unwrap(),
            error: ErrorInfo {
                conv_id: Some(CONV.into()),
                code: "internal".into(),
                message: "Temporary history failure".into(),
            },
        },
    );
    let mut retry = std::iter::from_fn(|| pop_envelope(&mut rx, &mut host))
        .find_map(|event| match event {
            Envelope::History(h) if h.conv_id == CONV => Some(h),
            _ => None,
        })
        .expect("retry the failed page once");
    assert_eq!(retry.before, older.before);
    assert_ne!(retry.request_id, older.request_id);
    older.items = Some(vec![first.clone()]);
    send_from_host(&mut driver, &mut host, &Envelope::History(older));
    driver.publish();
    assert_eq!(handle.unread(), 1);
    retry.items = Some(vec![old, first]);
    send_from_host(&mut driver, &mut host, &Envelope::History(retry));
    driver.publish();
    assert!(handle.snapshot().open.is_none());
    assert_eq!(handle.unread(), 2);

    let cursor = Envelope::ReadCursor(ReadCursor {
        conv_id: CONV.into(),
        message_id: CONV_B.into(),
        ts: 20,
        unread: false,
    });
    send_from_host(&mut driver, &mut host, &cursor);
    driver.publish();
    assert_eq!(handle.unread(), 1);

    driver.drop_session();
    let timer = driver.conn.timer_generations[Timer::Backoff.index()];
    driver.conn_event(EventKind::Timer(Timer::Backoff), Some(timer));
    let (mut rx, mut host) = open_session(&mut driver, peer.clone());
    send_from_host(&mut driver, &mut host, &cursor);
    send_from_host(&mut driver, &mut host, &list(3));
    assert!(!std::iter::from_fn(|| pop_envelope(&mut rx, &mut host))
        .any(|e| matches!(e, Envelope::History(h) if h.conv_id == CONV)));
    driver.publish();
    assert_eq!(handle.unread(), 1);

    drop(driver);
    let (restarted_handle, mut restarted) = new_driver(&dir.0);
    restarted.launch();
    assert_eq!(restarted_handle.unread(), 0);
    let (mut rx, mut host) = open_session(&mut restarted, peer);
    send_from_host(&mut restarted, &mut host, &list(3));
    let mut closed = std::iter::from_fn(|| pop_envelope(&mut rx, &mut host))
        .find_map(|event| match event {
            Envelope::History(h) if h.conv_id == CONV => Some(h),
            _ => None,
        })
        .expect("application restart must reconstruct the count");

    // Opening a visible chat is an interactive action in the focused window.
    restarted.focus(true);
    restarted.sync_event(sync::Event::Open(Some(CONV_A.into())));
    let mut interactive = std::iter::from_fn(|| pop_envelope(&mut rx, &mut host))
        .find_map(|event| match event {
            Envelope::History(h) if h.conv_id == CONV_A => Some(h),
            _ => None,
        })
        .expect("opening a chat must not wait for the background request");
    assert_ne!(interactive.request_id, closed.request_id);
    let mut visible = crate::model::Item::live("agent", CONV_B, "Open chat", 40);
    visible.seq = Some(1);
    interactive.items = Some(vec![visible]);
    send_from_host(&mut restarted, &mut host, &Envelope::History(interactive));
    restarted.publish();
    let opened = restarted_handle.snapshot().open.unwrap();
    assert_eq!(opened.conv_id, CONV_A);
    assert_eq!(opened.items[0].text, "Open chat");

    let mut historical = crate::model::Item::live("agent", CONV_C, "Later offline", 30);
    historical.seq = Some(3);
    closed.items = Some(vec![historical]);
    send_from_host(&mut restarted, &mut host, &Envelope::History(closed));
    send_from_host(&mut restarted, &mut host, &cursor);
    restarted.publish();
    let opened = restarted_handle.snapshot().open.unwrap();
    assert_eq!(opened.conv_id, CONV_A);
    assert_eq!(opened.items.len(), 1);
    assert_eq!(opened.items[0].text, "Open chat");
    assert_eq!(restarted_handle.unread(), 1);
}

#[tokio::test]
async fn an_unfocused_open_chat_counts_recovered_history_until_refocused() {
    use crate::events::{ConvList, HISTORY_REQUEST_ID};
    let dir = TempDir::new("unfocused-open-unread");
    let (handle, mut driver) = paired_driver(&dir.0);
    let peer = peer_with(&[HISTORY_REQUEST_ID], None);
    let (mut rx, mut host) = open_session(&mut driver, peer.clone());
    let list = |rev| {
        Envelope::ConvList(ConvList {
            conversations: Some(vec![Conversation {
                conv_id: CONV.into(),
                rev: Some(rev),
                updated_at: 30,
                ..Default::default()
            }]),
            raw: 1,
        })
    };
    let read = Envelope::ReadCursor(ReadCursor {
        conv_id: CONV.into(),
        message_id: CONV_A.into(),
        ts: 10,
        unread: false,
    });
    driver.focus(true);
    driver.sync_event(sync::Event::Open(Some(CONV.into())));
    send_from_host(&mut driver, &mut host, &list(1));
    let mut seed = std::iter::from_fn(|| pop_envelope(&mut rx, &mut host))
        .find_map(|event| match event {
            Envelope::History(h) if h.conv_id == CONV => Some(h),
            _ => None,
        })
        .expect("selected chat history");
    let mut old = crate::model::Item::live("agent", CONV_A, "Already read", 10);
    old.seq = Some(1);
    seed.items = Some(vec![old.clone()]);
    send_from_host(&mut driver, &mut host, &Envelope::History(seed));
    send_from_host(&mut driver, &mut host, &read);
    driver.publish();
    assert_eq!(handle.unread(), 0);

    // Settings is in front when the connection drops. Keep the same chat
    // selected, and recover the missing replies on reconnect.
    driver.focus(false);
    driver.drop_session();
    let timer = driver.conn.timer_generations[Timer::Backoff.index()];
    driver.conn_event(EventKind::Timer(Timer::Backoff), Some(timer));
    let (mut rx, mut host) = open_session(&mut driver, peer);
    send_from_host(&mut driver, &mut host, &read);
    send_from_host(&mut driver, &mut host, &list(3));
    let mut page = std::iter::from_fn(|| pop_envelope(&mut rx, &mut host))
        .find_map(|event| match event {
            Envelope::History(h) if h.conv_id == CONV => Some(h),
            _ => None,
        })
        .expect("reconnect selected chat history");
    let mut first = crate::model::Item::live("agent", CONV_B, "While offline", 20);
    first.seq = Some(2);
    let mut newest = crate::model::Item::live("agent", CONV_C, "Later offline", 30);
    newest.seq = Some(3);
    page.items = Some(vec![old, first, newest]);
    let mut wrong_request = page.clone();
    wrong_request.request_id = Some(b64([0; 16]));
    send_from_host(&mut driver, &mut host, &Envelope::History(wrong_request));
    driver.publish();
    assert_eq!(handle.unread(), 0);
    send_from_host(&mut driver, &mut host, &Envelope::History(page.clone()));
    driver.publish();
    assert_eq!(handle.snapshot().open.unwrap().items.len(), 3);
    assert_eq!(handle.unread(), 2, "unfocused history must count as unread");
    assert!(driver.reads.pending().is_empty());

    // A later copy of the same message must not count twice.
    send_from_host(
        &mut driver,
        &mut host,
        &Envelope::Reply(Reply {
            conv_id: CONV.into(),
            message_id: CONV_C.into(),
            text: "Later offline".into(),
            ts: 30,
            attachments: None,
            presentation: None,
        }),
    );
    send_from_host(&mut driver, &mut host, &Envelope::History(page));
    driver.publish();
    assert_eq!(handle.unread(), 2);

    driver.focus(true);
    driver.publish();
    assert_eq!(handle.unread(), 0);
    assert!(std::iter::from_fn(|| pop_envelope(&mut rx, &mut host))
        .any(|event| matches!(event, Envelope::ReadCursor(c)
            if c.conv_id == CONV && c.message_id == CONV_C && c.ts == 30 && !c.unread)));
}
