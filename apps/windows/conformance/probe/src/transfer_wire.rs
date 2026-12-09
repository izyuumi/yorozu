use serde_json::{json, Value};
use std::{
    fs,
    io::{self, BufRead},
    path::Path,
};
use yorozu_core::{
    events::{Envelope, Message, Reply},
    frame::Frame,
    model::Attachment,
    transfer::{
        AttachmentError, Chunk, ChunkRanges, Download, Upload, UploadAck, UploadState,
        UploadStatus, HASH_MISMATCH_CODE,
    },
    wire::{static_public, ClientHandshake, Session},
};

const CONV_ID: &str = "6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b";
const MSG_ID: &str = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const FILE_ID: &str = "0b5f2c1e-8d4a-4c3e-9f1a-2b3c4d5e6f70";

fn hex_bytes(hex: &str) -> Vec<u8> {
    assert!(
        hex.bytes().all(|byte| byte.is_ascii_hexdigit()),
        "fixture contains invalid hex"
    );
    assert_eq!(hex.len() % 2, 0, "fixture hex must have an even length");
    (0..hex.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&hex[i..i + 2], 16).expect("fixture contains invalid hex"))
        .collect()
}

fn client_envelopes() -> Vec<Envelope> {
    let sha = "cd".repeat(32);
    let attachment = Attachment {
        id: FILE_ID.into(),
        name: "photo.png".into(),
        mime: "image/png".into(),
        size: 3,
        uploaded: None,
        failure: None,
    };
    vec![
        Envelope::UploadStatus(UploadStatus {
            attachment_id: FILE_ID.into(),
            size: 3,
            count: 1,
            sha256: sha.clone(),
        }),
        Envelope::Upload(Upload {
            attachment_id: FILE_ID.into(),
            name: "photo.png".into(),
            mime: "image/png".into(),
            size: 3,
            index: 0,
            count: 1,
            data: "YWJj".into(),
            sha256: Some(sha),
        }),
        Envelope::Upload(Upload {
            attachment_id: FILE_ID.into(),
            name: "photo.png".into(),
            mime: "image/png".into(),
            size: 3,
            index: 0,
            count: 1,
            data: "YWJj".into(),
            sha256: None,
        }),
        Envelope::Download(Download {
            attachment_id: FILE_ID.into(),
            index: 0,
        }),
        Envelope::Message(Message {
            conv_id: CONV_ID.into(),
            message_id: MSG_ID.into(),
            text: "with photo".into(),
            attachments: Some(vec![attachment]),
            reply_to: None,
        }),
    ]
}

fn expected_host_envelopes() -> Vec<Envelope> {
    let attachment = Attachment {
        id: FILE_ID.into(),
        name: "photo.png".into(),
        mime: "image/png".into(),
        size: 3,
        uploaded: None,
        failure: None,
    };
    vec![
        Envelope::UploadState(UploadState {
            attachment_id: FILE_ID.into(),
            done: false,
            have: ChunkRanges::from_ranges([(0, 2), (4, 5)]),
        }),
        Envelope::UploadState(UploadState {
            attachment_id: FILE_ID.into(),
            done: true,
            have: ChunkRanges::new(),
        }),
        Envelope::UploadAck(UploadAck {
            attachment_id: FILE_ID.into(),
            index: 0,
            done: false,
        }),
        Envelope::UploadAck(UploadAck {
            attachment_id: FILE_ID.into(),
            index: 0,
            done: true,
        }),
        Envelope::Chunk(Chunk {
            attachment_id: FILE_ID.into(),
            index: 0,
            count: 1,
            data: "YWJj".into(),
        }),
        Envelope::Reply(Reply {
            conv_id: CONV_ID.into(),
            message_id: MSG_ID.into(),
            text: "back".into(),
            ts: 42,
            attachments: Some(vec![attachment]),
            presentation: None,
        }),
        Envelope::TransferError(AttachmentError {
            code: "too_large".into(),
            message: "file too large".into(),
            attachment_id: FILE_ID.into(),
            conv_id: None,
            message_id: None,
        }),
        Envelope::TransferError(AttachmentError {
            code: HASH_MISMATCH_CODE.into(),
            message: "sha256 mismatch".into(),
            attachment_id: FILE_ID.into(),
            conv_id: None,
            message_id: None,
        }),
        Envelope::TransferError(AttachmentError {
            code: "not_found".into(),
            message: "attachment no longer available".into(),
            attachment_id: FILE_ID.into(),
            conv_id: None,
            message_id: None,
        }),
    ]
}

fn exchange(mode: &str, session: &mut Session, lines: &mut impl Iterator<Item = String>) {
    let outgoing: Vec<String> = client_envelopes()
        .iter()
        .map(|env| {
            let plain = serde_json::to_vec(env).expect("encode client fixture envelope");
            session
                .seal(&plain)
                .expect("seal client fixture envelope")
                .encode()
        })
        .collect();
    println!("{}", json!({"mode": mode, "frames": outgoing}));

    let line = lines.next().expect("host frames line");
    let value: Value = serde_json::from_str(&line).expect("parse host frames JSON");
    let frames = value["frames"]
        .as_array()
        .expect("host frames must be an array");
    let expected = expected_host_envelopes();
    assert_eq!(frames.len(), expected.len(), "{mode} frame count");
    for (i, (raw, want)) in frames.iter().zip(expected.iter()).enumerate() {
        let frame = Frame::decode(raw.as_str().expect("host frame must be a string"))
            .expect("decode host frame");
        let plain = session.open(&frame).expect("open host fixture frame");
        let got = Envelope::decode(&plain).expect("decode host fixture envelope");
        assert_eq!(&got, want, "{mode} frame {i}");
    }
}

pub fn run(fixtures_dir: &str) {
    let dir = Path::new(fixtures_dir);
    let classical_fixture: Value = serde_json::from_slice(
        &fs::read(dir.join("unversioned-wire.json")).expect("read unversioned-wire.json"),
    )
    .expect("parse unversioned-wire.json");
    let mut client = ClientHandshake::with_ephemeral_for_testing(
        &[3; 32],
        &[2; 32],
        &static_public(&[1; 32]),
        "wire-test-room",
        1_700_000_000_000,
        &[4; 32],
    )
    .expect("build classical fixture handshake");
    assert_eq!(
        client.frame.bytes(),
        hex_bytes(
            classical_fixture["initHex"]
                .as_str()
                .expect("classical initHex string")
        )
    );
    let response = Frame::from_bytes(&hex_bytes(
        classical_fixture["responseHex"]
            .as_str()
            .expect("classical responseHex string"),
    ))
    .expect("decode classical fixture response frame");
    let mut classical_session = client
        .finish(&response)
        .expect("finish classical fixture handshake");

    let pq_fixture: Value = serde_json::from_slice(
        &fs::read(dir.join("pq-hybrid-kex.json")).expect("read pq-hybrid-kex.json"),
    )
    .expect("parse pq-hybrid-kex.json");
    let sid: [u8; 8] = hex_bytes(pq_fixture["sid"].as_str().expect("PQ sid string"))
        .try_into()
        .expect("PQ session ID must be 8 bytes");
    let init_send: [u8; 32] = hex_bytes(
        pq_fixture["initiatorSendKey"]
            .as_str()
            .expect("PQ initiatorSendKey string"),
    )
    .try_into()
    .expect("PQ initiator send key must be 32 bytes");
    let init_recv: [u8; 32] = hex_bytes(
        pq_fixture["initiatorReceiveKey"]
            .as_str()
            .expect("PQ initiatorReceiveKey string"),
    )
    .try_into()
    .expect("PQ initiator receive key must be 32 bytes");
    let mut pq_session = Session::new(sid, init_send, init_recv);

    let mut lines = io::stdin()
        .lock()
        .lines()
        .map(|line| line.expect("read host fixture frames from stdin"));
    exchange("classical", &mut classical_session, &mut lines);
    exchange("pq", &mut pq_session, &mut lines);
    println!("{}", json!({"ok": true}));
}
