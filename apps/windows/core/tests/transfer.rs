use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::{Path, PathBuf},
};
use yorozu_core::{
    events::{Envelope, History, Message, PeerInfo, Reply},
    frame::Frame,
    model::Attachment,
    transfer::{
        chunk_count, decode_chunk_data, encode_chunk_data, expected_chunk_size, is_sha256,
        safe_name, sha256_bytes, sha256_file, validate_chunk, validate_upload,
        validate_upload_status, wire_mime, wire_name, AttachmentError, Chunk, ChunkRanges,
        Download, Effect, Event, Machine, OutgoingFile, TransferDirection, TransferError,
        TransferStatus, Upload, UploadAck, UploadSender, UploadState, UploadStatus, ACK_TIMEOUT_MS,
        CAPABILITY, CHUNK_BYTES, DEFAULT_MAX_BYTES, DOWNLOAD_LEDGER_FILE, DOWNLOAD_PART_FILE,
        DOWNLOAD_WINDOW, HASH_MISMATCH_CODE, MAX_LABEL, MAX_PER_MESSAGE, RESUME_CAPABILITY,
        UPLOAD_LEDGER_FILE, UPLOAD_WINDOW,
    },
    wire::{static_public, ClientHandshake, Session},
};

const CONV_ID: &str = "6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b";
const MSG_ID: &str = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const FILE_ID: &str = "0b5f2c1e-8d4a-4c3e-9f1a-2b3c4d5e6f70";

struct TempDir(PathBuf);
impl TempDir {
    fn new(prefix: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("yorozu-{prefix}-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }
    fn path(&self) -> &Path {
        &self.0
    }
}
impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn fixture(name: &str) -> Value {
    let path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../../packages/YorozuWire/Tests/YorozuWireTests/Fixtures")
        .join(name);
    serde_json::from_slice(&fs::read(path).unwrap()).unwrap()
}

fn hex_bytes(hex: &str) -> Vec<u8> {
    (0..hex.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&hex[i..i + 2], 16).unwrap())
        .collect()
}

fn pattern_bytes(len: usize) -> Vec<u8> {
    (0..len)
        .map(|i| ((i.wrapping_mul(31)) & 0xff) as u8)
        .collect()
}

#[test]
fn chunk_count_and_expected_sizes() {
    let chunk = CHUNK_BYTES as u64;
    assert_eq!(chunk_count(0), 1);
    assert_eq!(chunk_count(1), 1);
    assert_eq!(chunk_count(chunk), 1);
    assert_eq!(chunk_count(chunk + 1), 2);
    assert_eq!(chunk_count(3 * chunk), 3);

    assert_eq!(expected_chunk_size(0, 0, 1), Ok(0));
    assert_eq!(expected_chunk_size(1, 0, 1), Ok(1));
    assert_eq!(expected_chunk_size(chunk, 0, 1), Ok(CHUNK_BYTES));
    assert_eq!(expected_chunk_size(chunk + 7, 0, 2), Ok(CHUNK_BYTES));
    assert_eq!(expected_chunk_size(chunk + 7, 1, 2), Ok(7));
    assert_eq!(
        expected_chunk_size(10, 0, 0),
        Err(TransferError::InvalidChunkCount {
            expected: 1,
            actual: 0
        })
    );
    assert_eq!(
        expected_chunk_size(10, 0, 2),
        Err(TransferError::InvalidChunkCount {
            expected: 1,
            actual: 2
        })
    );
    assert_eq!(
        expected_chunk_size(10, 1, 1),
        Err(TransferError::ChunkIndexOutOfRange { index: 1, count: 1 })
    );
}

#[test]
fn wire_name_mime_and_safe_name_match_swift_vectors() {
    assert_eq!(wire_name(""), "file");
    assert_eq!(wire_name(" \n\t "), "file");
    assert_eq!(wire_name("  notes.txt\n"), "notes.txt");

    let at_limit = format!("{}.txt", "a".repeat(MAX_LABEL - 4));
    assert_eq!(wire_name(&at_limit), at_limit);

    let long_txt = format!("{}.txt", "a".repeat(296));
    assert_eq!(long_txt.len(), 300);
    let wired = wire_name(&long_txt);
    assert_eq!(wired.len(), MAX_LABEL);
    assert_eq!(wired, format!("{}.txt", "a".repeat(MAX_LABEL - 4)));

    let archive = wire_name(&format!("{}.tar.gz", "b".repeat(300)));
    assert_eq!(archive, format!("{}.gz", "b".repeat(MAX_LABEL - 3)));

    let half = MAX_LABEL / 2;
    let kept = format!("{}.{}", "a".repeat(300), "x".repeat(half - 1));
    assert_eq!(
        wire_name(&kept),
        format!("{}.{}", "a".repeat(MAX_LABEL - half), "x".repeat(half - 1))
    );
    let cut = format!("{}.{}", "a".repeat(200), "x".repeat(half));
    assert_eq!(wire_name(&cut), cut[..MAX_LABEL]);
    let all_ext = format!("a.{}", "x".repeat(300));
    assert_eq!(wire_name(&all_ext), all_ext[..MAX_LABEL]);
    let no_ext = "a".repeat(300);
    assert_eq!(wire_name(&no_ext), no_ext[..MAX_LABEL]);

    assert_eq!(wire_mime(""), "application/octet-stream");
    assert_eq!(wire_mime("  \n"), "application/octet-stream");
    assert_eq!(wire_mime(" image/png\n"), "image/png");
    let longest = format!("x/{}", "a".repeat(MAX_LABEL - 2));
    assert_eq!(wire_mime(&longest), longest);
    assert_eq!(
        wire_mime(&format!("{longest}a")),
        "application/octet-stream"
    );

    assert_eq!(safe_name(""), "file");
    assert_eq!(safe_name(".hidden"), "file.hidden");
    assert_eq!(safe_name(".."), "file");
    assert_eq!(safe_name("a/b:c\\d"), "a_b_c_d");
    let cjk = format!("{}.pdf", "語".repeat(200));
    let safe_cjk = safe_name(&cjk);
    assert!(safe_cjk.len() <= 200);
    assert!(safe_cjk.ends_with(".pdf"));
}

#[test]
fn safe_names_avoid_windows_devices_and_trailing_dots_and_spaces() {
    for name in [
        "CON",
        "PRN",
        "AUX",
        "NUL",
        "con",
        "nul",
        "COM1.txt",
        "LPT9.log",
        "nul.tar.gz",
        "lPt2 .csv",
    ] {
        assert_eq!(safe_name(name), format!("_{name}"));
    }
    for prefix in ["COM", "LPT"] {
        for number in 1..=9 {
            let name = format!("{prefix}{number}");
            assert_eq!(safe_name(&name), format!("_{name}"));
        }
    }
    for name in ["COM10.txt", "LPT0", "console", "file.con"] {
        assert_eq!(safe_name(name), name);
    }
    assert_eq!(safe_name("report.txt. "), "report.txt");
    assert_eq!(safe_name("dots..."), "dots");
    assert_eq!(safe_name("   "), "file");
    assert_eq!(safe_name("CON. "), "_CON");
    assert_eq!(
        safe_name(&format!("{} tail", "a".repeat(199))),
        "a".repeat(199)
    );
}

#[test]
fn chunk_ranges_merge_sort_json_and_malformed_inputs() {
    let mut ranges = ChunkRanges::new();
    for index in [5, 0, 2, 1, 6, 9, 2] {
        ranges.insert(index);
    }
    assert_eq!(ranges.ranges(), &[(0, 3), (5, 7), (9, 10)]);
    assert_eq!(ranges.covered(), 6);
    assert!(ranges.contains(6));
    assert!(!ranges.contains(7));
    assert_eq!(ranges.missing(11), vec![3, 4, 7, 8, 10]);
    ranges.insert_range(3, 5);
    assert_eq!(ranges.ranges(), &[(0, 7), (9, 10)]);

    let pairs = ChunkRanges::from_ranges([(5, 7), (0, 3)]);
    assert_eq!(serde_json::to_string(&pairs).unwrap(), "[[0,3],[5,7]]");
    let decoded: ChunkRanges = serde_json::from_str("[[5,7],[0,2],[1,3]]").unwrap();
    assert_eq!(decoded.ranges(), &[(0, 3), (5, 7)]);
    let empty_pair: ChunkRanges = serde_json::from_str("[[2,2]]").unwrap();
    assert!(empty_pair.is_empty());

    for bad in [
        "[[3,1]]",
        "[[-1,2]]",
        "[[2]]",
        "[[1,2,3]]",
        "[[0,9007199254740992]]",
        "[[0.5,1]]",
        "\"bad\"",
    ] {
        assert!(serde_json::from_str::<ChunkRanges>(bad).is_err(), "{bad}");
    }

    let huge = ChunkRanges::from_ranges([(0, yorozu_core::frame::MAX_COUNTER)]);
    assert_eq!(huge.covered_within(5), 5);
    assert_eq!(huge.first_missing(5, &BTreeSet::new()), None);
}

#[test]
fn wire_round_trip_and_invalid_frames_match_swift_and_plugin() {
    let sha = "ab".repeat(32);

    let status = Envelope::UploadStatus(UploadStatus {
        attachment_id: FILE_ID.into(),
        size: 10,
        count: 1,
        sha256: sha.clone(),
    });
    let status_bytes = serde_json::to_vec(&status).unwrap();
    assert_eq!(Envelope::decode(&status_bytes), Some(status));
    let status_val: Value = serde_json::from_slice(&status_bytes).unwrap();
    assert_eq!(
        status_val,
        json!({"kind":"upload_status","data":{"attachmentId":FILE_ID,"size":10,"count":1,"sha256":sha}})
    );

    let state = Envelope::UploadState(UploadState {
        attachment_id: FILE_ID.into(),
        done: false,
        have: ChunkRanges::from_ranges([(0, 3), (7, 9)]),
    });
    let state_bytes = serde_json::to_vec(&state).unwrap();
    assert!(String::from_utf8_lossy(&state_bytes).contains(r#""have":[[0,3],[7,9]]"#));
    assert_eq!(Envelope::decode(&state_bytes), Some(state));
    let done_state = Envelope::decode(
        format!(r#"{{"kind":"upload_state","data":{{"attachmentId":"{FILE_ID}","done":true,"have":[]}}}}"#)
            .as_bytes(),
    );
    assert_eq!(
        done_state,
        Some(Envelope::UploadState(UploadState {
            attachment_id: FILE_ID.into(),
            done: true,
            have: ChunkRanges::new(),
        }))
    );

    let plain = Upload {
        attachment_id: FILE_ID.into(),
        name: "a".into(),
        mime: "b".into(),
        size: 1,
        index: 0,
        count: 1,
        data: "AA==".into(),
        sha256: None,
    };
    let plain_json = serde_json::to_string(&Envelope::Upload(plain.clone())).unwrap();
    assert!(!plain_json.contains("sha256"));
    assert_eq!(
        Envelope::decode(plain_json.as_bytes()),
        Some(Envelope::Upload(plain.clone()))
    );
    let hashed = Upload {
        sha256: Some(sha.clone()),
        ..plain
    };
    let hashed_bytes = serde_json::to_vec(&Envelope::Upload(hashed.clone())).unwrap();
    assert_eq!(
        Envelope::decode(&hashed_bytes),
        Some(Envelope::Upload(hashed))
    );

    let ack = Envelope::UploadAck(UploadAck {
        attachment_id: FILE_ID.into(),
        index: 0,
        done: true,
    });
    assert_eq!(
        Envelope::decode(&serde_json::to_vec(&ack).unwrap()),
        Some(ack)
    );

    let dl = Envelope::Download(Download {
        attachment_id: FILE_ID.into(),
        index: 3,
    });
    assert_eq!(
        Envelope::decode(&serde_json::to_vec(&dl).unwrap()),
        Some(dl)
    );

    let chunk = Envelope::Chunk(Chunk {
        attachment_id: FILE_ID.into(),
        index: 0,
        count: 1,
        data: "YWJj".into(),
    });
    assert_eq!(
        Envelope::decode(&serde_json::to_vec(&chunk).unwrap()),
        Some(chunk)
    );

    let err_env = Envelope::TransferError(AttachmentError {
        code: "too_large".into(),
        message: "too big".into(),
        attachment_id: FILE_ID.into(),
        conv_id: None,
        message_id: None,
    });
    assert_eq!(
        Envelope::decode(&serde_json::to_vec(&err_env).unwrap()),
        Some(err_env)
    );

    for (kind, data) in [
        (
            "upload",
            json!({"attachmentId":FILE_ID,"name":"a.txt","mime":"text/plain","size":3,"index":0,"count":1,"data":"YWJj","future":123}),
        ),
        (
            "upload_ack",
            json!({"attachmentId":FILE_ID,"index":0,"done":false,"future":true}),
        ),
        (
            "upload_status",
            json!({"attachmentId":FILE_ID,"size":3,"count":1,"sha256":sha,"future":"x"}),
        ),
        (
            "upload_state",
            json!({"attachmentId":FILE_ID,"done":false,"have":[[0,1]],"future":[]}),
        ),
        (
            "download",
            json!({"attachmentId":FILE_ID,"index":0,"future":null}),
        ),
        (
            "chunk",
            json!({"attachmentId":FILE_ID,"index":0,"count":1,"data":"YWJj","future":9007199254740992u64}),
        ),
    ] {
        let bytes = serde_json::to_vec(&json!({"kind":kind,"data":data})).unwrap();
        let decoded = Envelope::decode(&bytes).unwrap();
        assert_ne!(decoded, Envelope::Unknown, "{kind}");
    }

    let bad_frames = [
        json!({"kind":"upload_status","data":{"attachmentId":FILE_ID,"size":1,"count":1,"sha256":"ABC"}}),
        json!({"kind":"upload_state","data":{"attachmentId":"x","done":false,"have":[]}}),
        json!({"kind":"upload_state","data":{"attachmentId":FILE_ID,"done":false,"have":[[2]]}}),
        json!({"kind":"upload","data":{"attachmentId":FILE_ID,"name":"a","mime":"b","size":1,"index":0,"count":1,"data":"AA==","sha256":sha.to_uppercase()}}),
        json!({"kind":"upload","data":{"attachmentId":FILE_ID,"name":"a.txt","mime":"text/plain","size":3,"index":2,"count":2,"data":"YWJj"}}),
        json!({"kind":"upload","data":{"attachmentId":FILE_ID,"name":"a.txt","mime":"text/plain","size":3,"index":0,"count":0,"data":"YWJj"}}),
        json!({"kind":"upload","data":{"attachmentId":FILE_ID,"name":"a.txt","mime":"text/plain","size":3,"index":-1,"count":2,"data":"YWJj"}}),
        json!({"kind":"upload","data":{"attachmentId":"not-a-uuid","name":"a.txt","mime":"text/plain","size":3,"index":0,"count":1,"data":"YWJj"}}),
        json!({"kind":"chunk","data":{"attachmentId":FILE_ID.to_uppercase(),"index":0,"count":1,"data":"YWJj"}}),
        json!({"kind":"chunk","data":{"attachmentId":format!("../{}", &FILE_ID[3..]),"index":0,"count":1,"data":"YWJj"}}),
        json!({"kind":"chunk","data":{"attachmentId":FILE_ID,"index":1,"count":1,"data":"YWJj"}}),
        json!({"kind":"upload_ack","data":{"attachmentId":"bad","index":0,"done":true}}),
        json!({"kind":"download","data":{"attachmentId":"bad","index":0}}),
    ];
    for frame in bad_frames {
        let bytes = serde_json::to_vec(&frame).unwrap();
        assert_eq!(Envelope::decode(&bytes), None, "{frame}");
    }

    let too_many: Vec<Value> = (0..=MAX_PER_MESSAGE)
        .map(|_| json!({"id":FILE_ID,"name":"a.txt","mime":"text/plain","size":1}))
        .collect();
    let reply = json!({"kind":"reply","data":{"convId":CONV_ID,"messageId":MSG_ID,"text":"","ts":1,"attachments":too_many}});
    let Some(Envelope::Reply(reply)) = Envelope::decode(&serde_json::to_vec(&reply).unwrap())
    else {
        panic!("expected attachment-only reply");
    };
    assert_eq!(reply.attachments.unwrap().len(), MAX_PER_MESSAGE);

    let history_with_null_and_bad = json!({"kind":"history","data":{"convId":CONV_ID,"more":false,"items":[
        {"kind":"agent","id":MSG_ID,"seq":1,"ts":1,"text":"ok","attachments":null},
        {"kind":"agent","id":FILE_ID,"seq":2,"ts":2,"text":"bad","attachments":[{"id":"not-uuid","name":"a","mime":"b","size":1}]}
    ]}});
    let Some(Envelope::History(History {
        items: Some(items), ..
    })) = Envelope::decode(&serde_json::to_vec(&history_with_null_and_bad).unwrap())
    else {
        panic!("expected history")
    };
    assert_eq!(items.len(), 2);
    assert_eq!(items[0].text, "ok");
    assert_eq!(items[1].text, "bad");
    assert!(items[1].attachments.is_empty());

    let peer_with_limit = json!({"kind":"peer_info","data":{"protocolMin":3,"protocolMax":3,"app":"0.1.0","capabilities":["attachments","resume"],"mediaMaxBytes":1048576}});
    let Some(Envelope::PeerInfo(peer)) =
        Envelope::decode(&serde_json::to_vec(&peer_with_limit).unwrap())
    else {
        panic!("expected peer_info")
    };
    assert_eq!(peer.media_max_bytes, Some(1_048_576));
}

#[test]
fn transfer_envelopes_seal_and_open_through_yorozu_wire_fixtures() {
    let sha = "cd".repeat(32);
    let attachment = Attachment {
        id: FILE_ID.into(),
        name: "photo.png".into(),
        mime: "image/png".into(),
        size: 3,
        failure: None,
        uploaded: None,
    };
    let envelopes = vec![
        Envelope::UploadStatus(UploadStatus {
            attachment_id: FILE_ID.into(),
            size: 3,
            count: 1,
            sha256: sha.clone(),
        }),
        Envelope::UploadState(UploadState {
            attachment_id: FILE_ID.into(),
            done: false,
            have: ChunkRanges::from_ranges([(0, 1)]),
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
        Envelope::UploadAck(UploadAck {
            attachment_id: FILE_ID.into(),
            index: 0,
            done: true,
        }),
        Envelope::Download(Download {
            attachment_id: FILE_ID.into(),
            index: 0,
        }),
        Envelope::Chunk(Chunk {
            attachment_id: FILE_ID.into(),
            index: 0,
            count: 1,
            data: "YWJj".into(),
        }),
        Envelope::Message(Message {
            conv_id: CONV_ID.into(),
            message_id: MSG_ID.into(),
            text: String::new(),
            attachments: Some(vec![attachment.clone()]),
            reply_to: None,
        }),
        Envelope::Reply(Reply {
            conv_id: CONV_ID.into(),
            message_id: MSG_ID.into(),
            text: String::new(),
            ts: 42,
            attachments: Some(vec![attachment]),
            presentation: None,
        }),
        Envelope::TransferError(AttachmentError {
            code: HASH_MISMATCH_CODE.into(),
            message: "hash mismatch".into(),
            attachment_id: FILE_ID.into(),
            conv_id: None,
            message_id: None,
        }),
    ];

    let v = fixture("unversioned-wire.json");
    let mut client = ClientHandshake::with_ephemeral_for_testing(
        &[3; 32],
        &[2; 32],
        &static_public(&[1; 32]),
        "wire-test-room",
        1_700_000_000_000,
        &[4; 32],
    )
    .unwrap();
    let response = Frame::from_bytes(&hex_bytes(v["responseHex"].as_str().unwrap())).unwrap();
    let mut client_session = client.finish(&response).unwrap();
    let mut host_session = {
        let mut responder = snow::Builder::new("Noise_IK_25519_ChaChaPoly_SHA256".parse().unwrap())
            .local_private_key(&[1; 32])
            .unwrap()
            .prologue(
                format!(
                    "yorozu|wire-test-room|{}",
                    yorozu_core::frame::b64(yorozu_core::wire::signing_public(&[2; 32]))
                )
                .as_bytes(),
            )
            .unwrap()
            .fixed_ephemeral_key_for_testing_only(&[5; 32])
            .build_responder()
            .unwrap();
        let Frame::Init { message, .. } = &client.frame else {
            panic!()
        };
        let mut buf = vec![0; 65535];
        responder.read_message(message, &mut buf).unwrap();
        let _ = responder.write_message(&[], &mut buf).unwrap();
        let (recv, send) = responder.dangerously_get_raw_split();
        Session::new(client.sid, send, recv)
    };
    for env in &envelopes {
        let plain = serde_json::to_vec(env).unwrap();
        let sealed = client_session.seal(&plain).unwrap();
        let wire = Frame::decode(&sealed.encode()).unwrap();
        let opened = host_session.open(&wire).unwrap();
        assert_eq!(Envelope::decode(&opened).as_ref(), Some(env));
    }

    let pq = fixture("pq-hybrid-kex.json");
    let sid: [u8; 8] = hex_bytes(pq["sid"].as_str().unwrap()).try_into().unwrap();
    let init_send: [u8; 32] = hex_bytes(pq["initiatorSendKey"].as_str().unwrap())
        .try_into()
        .unwrap();
    let init_recv: [u8; 32] = hex_bytes(pq["initiatorReceiveKey"].as_str().unwrap())
        .try_into()
        .unwrap();
    let mut pq_client = Session::new(sid, init_send, init_recv);
    let mut pq_host = Session::new(sid, init_recv, init_send);
    for env in &envelopes {
        let plain = serde_json::to_vec(env).unwrap();
        let sealed = pq_client.seal(&plain).unwrap();
        let wire = Frame::decode(&sealed.encode()).unwrap();
        let opened = pq_host.open(&wire).unwrap();
        assert_eq!(Envelope::decode(&opened).as_ref(), Some(env));
    }
}

struct FakeReceiver {
    size: u64,
    have: ChunkRanges,
    chunks: BTreeMap<u64, Vec<u8>>,
    stored: Option<Vec<u8>>,
    corrupt_next: bool,
}

enum FakeAnswer {
    Ack(bool),
    Mismatch,
}

impl FakeReceiver {
    fn new(size: u64) -> Self {
        Self {
            size,
            have: ChunkRanges::new(),
            chunks: BTreeMap::new(),
            stored: None,
            corrupt_next: false,
        }
    }

    fn state(&self) -> UploadState {
        UploadState {
            attachment_id: FILE_ID.into(),
            done: self.stored.is_some(),
            have: if self.stored.is_some() {
                ChunkRanges::new()
            } else {
                self.have.clone()
            },
        }
    }

    fn receive(&mut self, index: u64, data: Vec<u8>, sha256: Option<&str>) -> FakeAnswer {
        if self.stored.is_some() {
            return FakeAnswer::Ack(true);
        }
        self.chunks.insert(index, data);
        self.have.insert(index);
        let count = chunk_count(self.size);
        if self.have.covered_within(count) < count {
            return FakeAnswer::Ack(false);
        }
        let mut assembled = Vec::with_capacity(self.size as usize);
        for i in 0..count {
            assembled.extend_from_slice(&self.chunks[&i]);
        }
        if self.corrupt_next && !assembled.is_empty() {
            self.corrupt_next = false;
            assembled[0] ^= 0xff;
        }
        if let Some(expected) = sha256 {
            if sha256_bytes(&assembled) != expected {
                self.have = ChunkRanges::new();
                self.chunks.clear();
                return FakeAnswer::Mismatch;
            }
        }
        self.stored = Some(assembled);
        FakeAnswer::Ack(true)
    }
}

#[derive(PartialEq, Eq, Debug)]
enum RunEnd {
    Stored,
    Killed,
    Mismatch,
}

fn run_sender(
    sender: &mut UploadSender,
    file: &[u8],
    sha256: Option<&str>,
    receiver: &mut FakeReceiver,
    kill_at: Option<f64>,
) -> (RunEnd, u64) {
    let mut wire = std::collections::VecDeque::new();
    let mut sent = 0u64;
    loop {
        while let Some(index) = sender.next_chunk() {
            wire.push_back(index);
            sent += 1;
        }
        let Some(index) = wire.pop_front() else {
            return (RunEnd::Killed, sent);
        };
        let (start, end) = sender.range(index).unwrap();
        let slice = file[start as usize..end as usize].to_vec();
        match receiver.receive(index, slice, sha256) {
            FakeAnswer::Ack(true) => return (RunEnd::Stored, sent),
            FakeAnswer::Mismatch => return (RunEnd::Mismatch, sent),
            FakeAnswer::Ack(false) => {
                sender.ack(index);
                if kill_at.is_some_and(|k| sender.progress() >= k) {
                    return (RunEnd::Killed, sent);
                }
            }
        }
    }
}

#[test]
fn upload_sender_resume_kill_at_50_and_99_and_edge_cases() {
    let size = 100 * CHUNK_BYTES - 123;
    let file = pattern_bytes(size);
    let sha = sha256_bytes(&file);
    let count = chunk_count(size as u64);

    for kill_at in [0.5, 0.99] {
        let mut receiver = FakeReceiver::new(size as u64);
        let mut sender = UploadSender::new(size as u64, UPLOAD_WINDOW, ChunkRanges::new());
        let (end1, sent1) =
            run_sender(&mut sender, &file, Some(&sha), &mut receiver, Some(kill_at));
        assert_eq!(end1, RunEnd::Killed);
        let held = receiver.state().have;
        assert_eq!(held.covered(), sender.acked().covered());
        sender.resume(held.clone());
        let (end2, sent2) = run_sender(&mut sender, &file, Some(&sha), &mut receiver, None);
        assert_eq!(end2, RunEnd::Stored);
        assert_eq!(sent2, count - held.covered());
        assert!(sent1 + sent2 - count <= sender.window() as u64);
        assert_eq!(receiver.stored.as_deref(), Some(file.as_slice()));
        assert!(sender.bytes_sent() - size as u64 <= (sender.window() * CHUNK_BYTES) as u64);
    }

    for kill_at in [0.5, 0.99] {
        let mut receiver = FakeReceiver::new(size as u64);
        let mut sender = UploadSender::new(size as u64, UPLOAD_WINDOW, ChunkRanges::new());
        let (_, sent1) = run_sender(&mut sender, &file, None, &mut receiver, Some(kill_at));
        sender.restart();
        let (end2, sent2) = run_sender(&mut sender, &file, None, &mut receiver, None);
        assert_eq!(end2, RunEnd::Stored);
        assert_eq!(sent2, count);
        assert!(sent1 >= (count as f64 * kill_at) as u64);
    }

    let mut receiver = FakeReceiver::new(size as u64);
    let ranges = UploadSender::new(size as u64, 1, ChunkRanges::new());
    for index in 0..count {
        let (s, e) = ranges.range(index).unwrap();
        receiver
            .chunks
            .insert(index, file[s as usize..e as usize].to_vec());
        receiver.have.insert(index);
    }
    let mut sender = UploadSender::new(size as u64, UPLOAD_WINDOW, receiver.have.clone());
    let (end, sent) = run_sender(&mut sender, &file, Some(&sha), &mut receiver, None);
    assert_eq!(end, RunEnd::Stored);
    assert_eq!(sent, 1);

    let mut receiver = FakeReceiver::new(size as u64);
    receiver.corrupt_next = true;
    let mut sender = UploadSender::new(size as u64, UPLOAD_WINDOW, ChunkRanges::new());
    let (end1, sent1) = run_sender(&mut sender, &file, Some(&sha), &mut receiver, None);
    assert_eq!(end1, RunEnd::Mismatch);
    assert_eq!(sent1, count);
    assert_eq!(receiver.state().have.covered(), 0);
    sender.restart();
    assert_eq!(sender.acked().covered(), 0);
    let (end2, sent2) = run_sender(&mut sender, &file, Some(&sha), &mut receiver, None);
    assert_eq!(end2, RunEnd::Stored);
    assert_eq!(sent2, count);
    assert_eq!(receiver.stored.as_deref(), Some(file.as_slice()));
    assert_eq!(sender.bytes_sent(), 2 * size as u64);

    let mut tiny = UploadSender::new(0, UPLOAD_WINDOW, ChunkRanges::new());
    assert_eq!(tiny.count(), 1);
    assert_eq!(tiny.next_chunk(), Some(0));
    assert_eq!(tiny.next_chunk(), None);
    assert_eq!(tiny.range(0), Some((0, 0)));
    tiny.ack(9999);
    assert_eq!(tiny.acked().covered(), 0);
    assert!(tiny.progress() <= 1.0);
}

#[test]
fn send_and_receive_limit_enforcement_returns_typed_errors() {
    let dir = TempDir::new("limits");
    let mut m = Machine::new(dir.path());
    m.step(
        Event::SessionOpened {
            attachments: true,
            resumable: true,
            media_max_bytes: 1024,
        },
        0,
    );

    let effects = m.step(
        Event::SendFiles {
            conv_id: CONV_ID.into(),
            message_id: MSG_ID.into(),
            text: String::new(),
            files: vec![OutgoingFile {
                name: "big.bin".into(),
                mime: "application/octet-stream".into(),
                bytes: vec![0u8; 1025],
            }],
        },
        1,
    );
    assert!(effects.iter().any(|e| matches!(
        e,
        Effect::Failed {
            error: TransferError::TooLarge {
                size: 1025,
                limit: 1024,
                ..
            },
            ..
        }
    )));
    assert!(!dir.path().join("attachments").exists());

    let too_many: Vec<OutgoingFile> = (0..=MAX_PER_MESSAGE)
        .map(|i| OutgoingFile {
            name: format!("f{i}.txt"),
            mime: "text/plain".into(),
            bytes: vec![b'x'],
        })
        .collect();
    let effects = m.step(
        Event::SendFiles {
            conv_id: CONV_ID.into(),
            message_id: MSG_ID.into(),
            text: String::new(),
            files: too_many,
        },
        2,
    );
    assert!(effects.iter().any(|e| matches!(
        e,
        Effect::Failed {
            error: TransferError::TooManyAttachments {
                count: 33,
                limit: 32
            },
            ..
        }
    )));

    let effects = m.step(
        Event::SendFiles {
            conv_id: CONV_ID.into(),
            message_id: MSG_ID.into(),
            text: "語".repeat(60_001),
            files: vec![OutgoingFile {
                name: "a.txt".into(),
                mime: "text/plain".into(),
                bytes: vec![1],
            }],
        },
        3,
    );
    assert!(effects.iter().any(|e| matches!(
        e,
        Effect::Failed {
            error: TransferError::MessageTooLong,
            ..
        }
    )));

    let effects = m.step(
        Event::SendFiles {
            conv_id: CONV_ID.into(),
            message_id: MSG_ID.into(),
            text: "  ".into(),
            files: vec![],
        },
        4,
    );
    assert!(effects.iter().any(|e| matches!(
        e,
        Effect::Failed {
            error: TransferError::EmptyMessage,
            ..
        }
    )));

    let effects = m.step(
        Event::SendFiles {
            conv_id: "bad-id".into(),
            message_id: MSG_ID.into(),
            text: "hi".into(),
            files: vec![],
        },
        5,
    );
    assert!(effects.iter().any(|e| matches!(
        e,
        Effect::Failed {
            error: TransferError::InvalidId,
            ..
        }
    )));

    assert!(matches!(
        encode_chunk_data(&vec![0u8; CHUNK_BYTES + 1]),
        Err(TransferError::ChunkTooLarge { .. })
    ));
    assert!(matches!(
        decode_chunk_data(&"A".repeat((CHUNK_BYTES + 3) * 2)),
        Err(TransferError::ChunkTooLarge { .. })
    ));
    assert_eq!(decode_chunk_data("%%%"), Err(TransferError::InvalidBase64));

    let oversize_upload = Upload {
        attachment_id: FILE_ID.into(),
        name: "big.bin".into(),
        mime: "application/octet-stream".into(),
        size: DEFAULT_MAX_BYTES + 1,
        index: 0,
        count: chunk_count(DEFAULT_MAX_BYTES + 1),
        data: String::new(),
        sha256: None,
    };
    assert!(matches!(
        validate_upload(&oversize_upload, DEFAULT_MAX_BYTES),
        Err(TransferError::TooLarge { .. })
    ));

    let wrong_count_upload = Upload {
        attachment_id: FILE_ID.into(),
        name: "a.txt".into(),
        mime: "text/plain".into(),
        size: 3,
        index: 0,
        count: 2,
        data: "YWJj".into(),
        sha256: None,
    };
    assert!(matches!(
        validate_upload(&wrong_count_upload, DEFAULT_MAX_BYTES),
        Err(TransferError::InvalidChunkCount {
            expected: 1,
            actual: 2
        })
    ));

    let wrong_len_upload = Upload {
        attachment_id: FILE_ID.into(),
        name: "a.txt".into(),
        mime: "text/plain".into(),
        size: 3,
        index: 0,
        count: 1,
        data: "YQ==".into(),
        sha256: None,
    };
    assert_eq!(
        validate_upload(&wrong_len_upload, DEFAULT_MAX_BYTES),
        Err(TransferError::ChunkSizeMismatch {
            index: 0,
            expected: 3,
            actual: 1
        })
    );

    let bad_status = UploadStatus {
        attachment_id: FILE_ID.into(),
        size: 2048,
        count: 1,
        sha256: "ab".repeat(32),
    };
    assert!(matches!(
        validate_upload_status(&bad_status, 1024),
        Err(TransferError::TooLarge { .. })
    ));
    assert!(matches!(
        validate_upload_status(
            &UploadStatus {
                count: 2,
                ..bad_status.clone()
            },
            4096
        ),
        Err(TransferError::InvalidChunkCount {
            expected: 1,
            actual: 2
        })
    ));

    let short_non_final = Chunk {
        attachment_id: FILE_ID.into(),
        index: 0,
        count: 2,
        data: "YWJj".into(),
    };
    assert_eq!(
        validate_chunk(
            &short_non_final,
            CHUNK_BYTES as u64 + 10,
            None,
            DEFAULT_MAX_BYTES
        ),
        Err(TransferError::ChunkSizeMismatch {
            index: 0,
            expected: CHUNK_BYTES,
            actual: 3
        })
    );
    let huge_count = Chunk {
        attachment_id: FILE_ID.into(),
        index: 0,
        count: chunk_count(1024) + 1,
        data: "YWJj".into(),
    };
    assert!(matches!(
        validate_chunk(&huge_count, 0, None, 1024),
        Err(TransferError::InvalidChunkCount { .. })
    ));
    let changed_count = Chunk {
        attachment_id: FILE_ID.into(),
        index: 1,
        count: 3,
        data: "YWJj".into(),
    };
    assert_eq!(
        validate_chunk(&changed_count, 0, Some(2), DEFAULT_MAX_BYTES),
        Err(TransferError::InvalidChunkCount {
            expected: 2,
            actual: 3
        })
    );
}

#[test]
fn machine_resumable_upload_reconnect_relaunch_and_done_short_circuit() {
    let dir = TempDir::new("resume-up");
    let data = pattern_bytes(5 * CHUNK_BYTES + 123);
    let expected_sha = sha256_bytes(&data);
    let mut m = Machine::new(dir.path());
    m.step(
        Event::SessionOpened {
            attachments: true,
            resumable: true,
            media_max_bytes: DEFAULT_MAX_BYTES,
        },
        0,
    );

    let effects = m.step(
        Event::SendFiles {
            conv_id: CONV_ID.into(),
            message_id: MSG_ID.into(),
            text: "check this".into(),
            files: vec![OutgoingFile {
                name: "report.bin".into(),
                mime: "application/octet-stream".into(),
                bytes: data.clone(),
            }],
        },
        10,
    );
    assert_eq!(effects.len(), 1);
    let Effect::Send(Envelope::UploadStatus(status)) = &effects[0] else {
        panic!("expected upload_status, got {effects:?}");
    };
    let id = status.attachment_id.clone();
    assert_eq!(status.size, data.len() as u64);
    assert_eq!(status.count, 6);
    assert_eq!(status.sha256, expected_sha);

    let effects = m.step(
        Event::UploadState(UploadState {
            attachment_id: id.clone(),
            done: false,
            have: ChunkRanges::new(),
        }),
        20,
    );
    let sent_indices: Vec<u64> = effects
        .iter()
        .filter_map(|e| match e {
            Effect::Send(Envelope::Upload(u)) => {
                assert_eq!(u.sha256.as_deref(), Some(expected_sha.as_str()));
                Some(u.index)
            }
            _ => None,
        })
        .collect();
    assert_eq!(sent_indices, vec![0, 1, 2, 3]);

    for idx in [0u64, 1, 2] {
        m.step(
            Event::UploadAck(UploadAck {
                attachment_id: id.clone(),
                index: idx,
                done: false,
            }),
            30 + idx,
        );
    }

    m.step(Event::SessionLost, 40);
    let ledger_path = dir
        .path()
        .join("attachments")
        .join(&id)
        .join(UPLOAD_LEDGER_FILE);
    assert!(ledger_path.is_file());
    let views = m.views();
    assert_eq!(views[0].status, TransferStatus::Paused);
    assert_eq!(serde_json::to_value(&views[0]).unwrap()["convId"], CONV_ID);
    assert_eq!(views[0].done_chunks, 3);
    assert_eq!(views[0].total_chunks, 6);

    let effects = m.step(
        Event::SessionOpened {
            attachments: true,
            resumable: true,
            media_max_bytes: DEFAULT_MAX_BYTES,
        },
        100,
    );
    assert!(matches!(
        &effects[..],
        [Effect::Send(Envelope::UploadStatus(s))] if s.attachment_id == id && s.sha256 == expected_sha
    ));

    let effects = m.step(
        Event::UploadState(UploadState {
            attachment_id: id.clone(),
            done: false,
            have: ChunkRanges::from_ranges([(0, 2)]),
        }),
        110,
    );
    let resumed_indices: Vec<u64> = effects
        .iter()
        .filter_map(|e| match e {
            Effect::Send(Envelope::Upload(u)) => Some(u.index),
            _ => None,
        })
        .collect();
    assert_eq!(resumed_indices, vec![2, 3, 4, 5]);

    for idx in [2u64, 3, 4] {
        let e = m.step(
            Event::UploadAck(UploadAck {
                attachment_id: id.clone(),
                index: idx,
                done: false,
            }),
            120 + idx,
        );
        assert!(e.is_empty());
    }
    let final_effects = m.step(
        Event::UploadAck(UploadAck {
            attachment_id: id.clone(),
            index: 5,
            done: true,
        }),
        130,
    );
    assert!(!ledger_path.exists());
    assert!(final_effects.iter().any(|e| matches!(
        e,
        Effect::Completed {
            attachment_id,
            direction: TransferDirection::Upload,
            ..
        } if *attachment_id == id
    )));
    assert!(final_effects.iter().any(|e| matches!(
        e,
        Effect::SendMessage(msg, _)
            if msg.conv_id == CONV_ID
                && msg.message_id == MSG_ID
                && msg.text == "check this"
                && msg.attachments.as_ref().is_some_and(|a| a.len() == 1 && a[0].id == id)
    )));
    let views = m.views();
    assert_eq!(views[0].status, TransferStatus::Completed);
    assert_eq!(views[0].progress, 1.0);

    let mut m2 = Machine::new(dir.path());
    m2.step(
        Event::SessionOpened {
            attachments: true,
            resumable: true,
            media_max_bytes: DEFAULT_MAX_BYTES,
        },
        200,
    );
    let existing = Attachment {
        id: id.clone(),
        name: "report.bin".into(),
        mime: "application/octet-stream".into(),
        size: data.len() as u64,
        failure: None,
        uploaded: None,
    };
    let effects = m2.enqueue_staged_upload(existing, 210).unwrap();
    assert!(matches!(
        &effects[..],
        [Effect::Send(Envelope::UploadStatus(s))] if s.attachment_id == id && s.sha256 == expected_sha
    ));
    let done = m2.step(
        Event::UploadState(UploadState {
            attachment_id: id.clone(),
            done: true,
            have: ChunkRanges::new(),
        }),
        220,
    );
    assert!(done.iter().any(|e| matches!(
        e,
        Effect::Completed {
            attachment_id,
            direction: TransferDirection::Upload,
            ..
        } if *attachment_id == id
    )));
    assert!(!done.iter().any(|e| matches!(e, Effect::Send(_))));
}

#[test]
fn machine_upload_hash_mismatch_retries_once_then_refuses() {
    let dir = TempDir::new("mismatch");
    let data = pattern_bytes(CHUNK_BYTES + 10);
    let mut m = Machine::new(dir.path());
    m.step(
        Event::SessionOpened {
            attachments: true,
            resumable: true,
            media_max_bytes: DEFAULT_MAX_BYTES,
        },
        0,
    );
    let effects = m.step(
        Event::SendFiles {
            conv_id: CONV_ID.into(),
            message_id: MSG_ID.into(),
            text: "still send text".into(),
            files: vec![OutgoingFile {
                name: "x.bin".into(),
                mime: "application/octet-stream".into(),
                bytes: data,
            }],
        },
        1,
    );
    let Effect::Send(Envelope::UploadStatus(status)) = &effects[0] else {
        panic!()
    };
    let id = status.attachment_id.clone();
    m.step(
        Event::UploadState(UploadState {
            attachment_id: id.clone(),
            done: false,
            have: ChunkRanges::new(),
        }),
        2,
    );
    let retry_effects = m.step(
        Event::Error(AttachmentError {
            code: HASH_MISMATCH_CODE.into(),
            message: "sha256 mismatch".into(),
            attachment_id: id.clone(),
            conv_id: None,
            message_id: None,
        }),
        3,
    );
    let resent: Vec<u64> = retry_effects
        .iter()
        .filter_map(|e| match e {
            Effect::Send(Envelope::Upload(u)) => Some(u.index),
            _ => None,
        })
        .collect();
    assert_eq!(resent, vec![0, 1]);

    let second = m.step(
        Event::Error(AttachmentError {
            code: HASH_MISMATCH_CODE.into(),
            message: "sha256 mismatch again".into(),
            attachment_id: id.clone(),
            conv_id: None,
            message_id: None,
        }),
        4,
    );
    assert!(second.iter().any(|e| matches!(
        e,
        Effect::Failed {
            attachment_id: Some(failed_id),
            error: TransferError::Remote { code, .. }
        } if *failed_id == id && code == HASH_MISMATCH_CODE
    )));
    assert!(second.iter().any(|e| matches!(
        e,
        Effect::SendMessage(msg, _) if msg.text == "still send text" && msg.attachments.is_none()
    )));
}

#[test]
fn machine_non_resumable_host_sends_without_sha_or_status() {
    let dir = TempDir::new("non-resumable");
    let data = pattern_bytes(2 * CHUNK_BYTES + 5);
    let mut m = Machine::new(dir.path());
    m.step(
        Event::SessionOpened {
            attachments: true,
            resumable: false,
            media_max_bytes: DEFAULT_MAX_BYTES,
        },
        0,
    );
    let effects = m.step(
        Event::SendFiles {
            conv_id: CONV_ID.into(),
            message_id: MSG_ID.into(),
            text: String::new(),
            files: vec![OutgoingFile {
                name: "old.bin".into(),
                mime: "application/octet-stream".into(),
                bytes: data,
            }],
        },
        1,
    );
    assert!(!effects
        .iter()
        .any(|e| matches!(e, Effect::Send(Envelope::UploadStatus(_)))));
    let uploads: Vec<&Upload> = effects
        .iter()
        .filter_map(|e| match e {
            Effect::Send(Envelope::Upload(u)) => Some(u),
            _ => None,
        })
        .collect();
    assert_eq!(uploads.len(), 3);
    assert!(uploads.iter().all(|u| u.sha256.is_none()));
    let id = uploads[0].attachment_id.clone();

    m.step(
        Event::UploadAck(UploadAck {
            attachment_id: id.clone(),
            index: 0,
            done: false,
        }),
        2,
    );
    m.step(Event::SessionLost, 3);
    let reopened = m.step(
        Event::SessionOpened {
            attachments: true,
            resumable: false,
            media_max_bytes: DEFAULT_MAX_BYTES,
        },
        4,
    );
    let restarted: Vec<u64> = reopened
        .iter()
        .filter_map(|e| match e {
            Effect::Send(Envelope::Upload(u)) => {
                assert!(u.sha256.is_none());
                Some(u.index)
            }
            _ => None,
        })
        .collect();
    assert_eq!(restarted, vec![0, 1, 2]);
}

#[test]
fn machine_capability_gating_old_host_sees_no_change() {
    let dir = TempDir::new("old-host");
    let mut m = Machine::new(dir.path());
    assert!(m.attachments_available());
    m.step(
        Event::SendFiles {
            conv_id: CONV_ID.into(),
            message_id: MSG_ID.into(),
            text: "hello offline".into(),
            files: vec![OutgoingFile {
                name: "doc.txt".into(),
                mime: "text/plain".into(),
                bytes: b"abc".to_vec(),
            }],
        },
        1,
    );
    let opened = m.step(
        Event::SessionOpened {
            attachments: false,
            resumable: false,
            media_max_bytes: DEFAULT_MAX_BYTES,
        },
        2,
    );
    assert!(!m.attachments_available());
    assert!(!opened.iter().any(|e| matches!(e, Effect::Send(_))));
    assert!(opened.iter().any(|e| matches!(
        e,
        Effect::Failed {
            error: TransferError::Unsupported,
            ..
        }
    )));
    assert!(opened.iter().any(|e| matches!(
        e,
        Effect::SendMessage(msg, _) if msg.text == "hello offline" && msg.attachments.is_none()
    )));

    let send_blocked = m.step(
        Event::SendFiles {
            conv_id: CONV_ID.into(),
            message_id: MSG_ID.into(),
            text: String::new(),
            files: vec![OutgoingFile {
                name: "a.txt".into(),
                mime: "text/plain".into(),
                bytes: vec![1],
            }],
        },
        3,
    );
    assert!(!send_blocked.iter().any(|e| matches!(e, Effect::Send(_))));
    assert!(send_blocked.iter().any(|e| matches!(
        e,
        Effect::Failed {
            error: TransferError::Unsupported,
            ..
        }
    )));

    let fetch_blocked = m.step(
        Event::Fetch(Attachment {
            id: FILE_ID.into(),
            name: "a.txt".into(),
            mime: "text/plain".into(),
            size: 10,
            failure: None,
            uploaded: None,
        }),
        4,
    );
    assert!(!fetch_blocked.iter().any(|e| matches!(e, Effect::Send(_))));
    assert!(fetch_blocked.iter().any(|e| matches!(
        e,
        Effect::Failed {
            error: TransferError::Unsupported,
            ..
        }
    )));
}

#[test]
fn fetching_a_paused_download_retries_its_missing_chunk_without_reconnecting() {
    let dir = TempDir::new("retry-paused-download");
    let attachment = Attachment {
        id: FILE_ID.into(),
        name: "report.txt".into(),
        mime: "text/plain".into(),
        size: CHUNK_BYTES as u64 + 1,
        failure: None,
        uploaded: None,
    };
    let request = |index| {
        Effect::Send(Envelope::Download(Download {
            attachment_id: FILE_ID.into(),
            index,
        }))
    };
    let mut m = Machine::new(dir.path()).with_ack_timeout_ms(100);
    m.step(
        Event::SessionOpened {
            attachments: true,
            resumable: true,
            media_max_bytes: DEFAULT_MAX_BYTES,
        },
        0,
    );
    assert_eq!(
        m.step(Event::Fetch(attachment.clone()), 10),
        vec![request(0)]
    );
    let first = Chunk {
        attachment_id: FILE_ID.into(),
        index: 0,
        count: 2,
        data: encode_chunk_data(&vec![b'x'; CHUNK_BYTES]).unwrap(),
    };
    assert_eq!(m.step(Event::Chunk(first), 20), vec![request(1)]);
    let mut other = attachment.clone();
    other.id = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee".into();
    assert!(m.step(Event::Fetch(attachment.clone()), 30).is_empty());
    assert!(m.step(Event::Fetch(other.clone()), 35).is_empty());
    assert!(m.step(Event::Tick, 120).is_empty());
    assert_eq!(m.views()[0].status, TransferStatus::Paused);
    assert!(m.step(Event::Fetch(other.clone()), 125).is_empty());
    assert_eq!(m.views()[1].status, TransferStatus::Queued);
    assert_eq!(m.step(Event::Fetch(attachment), 130), vec![request(1)]);
    let effects = m.step(
        Event::Chunk(Chunk {
            attachment_id: FILE_ID.into(),
            index: 1,
            count: 2,
            data: encode_chunk_data(b"y").unwrap(),
        }),
        140,
    );
    assert!(effects.contains(&Effect::Send(Envelope::Download(Download {
        attachment_id: other.id,
        index: 0,
    }))));
}

#[test]
fn machine_resumable_download_out_of_order_relaunch_and_errors() {
    let dir = TempDir::new("resume-dl");
    let data = pattern_bytes(4 * CHUNK_BYTES + 77);
    let count = chunk_count(data.len() as u64);
    assert_eq!(count, 5);
    let attachment = Attachment {
        id: FILE_ID.into(),
        name: "image.png".into(),
        mime: "image/png".into(),
        size: data.len() as u64,
        failure: None,
        uploaded: None,
    };
    let make_chunk = |index: u64| {
        let start = (index as usize) * CHUNK_BYTES;
        let end = (start + CHUNK_BYTES).min(data.len());
        Chunk {
            attachment_id: FILE_ID.into(),
            index,
            count,
            data: encode_chunk_data(&data[start..end]).unwrap(),
        }
    };

    let mut m = Machine::new(dir.path());
    m.step(
        Event::SessionOpened {
            attachments: true,
            resumable: true,
            media_max_bytes: DEFAULT_MAX_BYTES,
        },
        0,
    );
    let req0 = m.step(Event::Fetch(attachment.clone()), 10);
    assert_eq!(
        req0,
        vec![Effect::Send(Envelope::Download(Download {
            attachment_id: FILE_ID.into(),
            index: 0
        }))]
    );

    let after0 = m.step(Event::Chunk(make_chunk(0)), 20);
    let next_reqs: Vec<u64> = after0
        .iter()
        .filter_map(|e| match e {
            Effect::Send(Envelope::Download(d)) => Some(d.index),
            _ => None,
        })
        .collect();
    assert_eq!(next_reqs.len(), DOWNLOAD_WINDOW);
    assert_eq!(next_reqs, vec![1, 2]);

    let after2 = m.step(Event::Chunk(make_chunk(2)), 30);
    assert_eq!(
        after2,
        vec![Effect::Send(Envelope::Download(Download {
            attachment_id: FILE_ID.into(),
            index: 3
        }))]
    );

    m.step(Event::SessionLost, 40);
    let folder = dir.path().join("attachments").join(FILE_ID);
    assert!(folder.join(DOWNLOAD_PART_FILE).is_file());
    assert!(folder.join(DOWNLOAD_LEDGER_FILE).is_file());
    assert_eq!(m.views()[0].status, TransferStatus::Paused);

    let mut m2 = Machine::new(dir.path());
    m2.step(
        Event::SessionOpened {
            attachments: true,
            resumable: true,
            media_max_bytes: DEFAULT_MAX_BYTES,
        },
        100,
    );
    let resumed = m2.step(Event::Fetch(attachment.clone()), 110);
    let resumed_reqs: Vec<u64> = resumed
        .iter()
        .filter_map(|e| match e {
            Effect::Send(Envelope::Download(d)) => Some(d.index),
            _ => None,
        })
        .collect();
    assert_eq!(resumed_reqs, vec![1, 3]);

    let after1 = m2.step(Event::Chunk(make_chunk(1)), 120);
    assert_eq!(
        after1,
        vec![Effect::Send(Envelope::Download(Download {
            attachment_id: FILE_ID.into(),
            index: 4
        }))]
    );
    assert!(m2.step(Event::Chunk(make_chunk(3)), 130).is_empty());
    let done = m2.step(Event::Chunk(make_chunk(4)), 140);
    let final_path = folder.join("image.png");
    assert_eq!(
        done,
        vec![Effect::Completed {
            attachment_id: FILE_ID.into(),
            direction: TransferDirection::Download,
            local_path: final_path.clone(),
        }]
    );
    assert!(!folder.join(DOWNLOAD_LEDGER_FILE).exists());
    assert!(!folder.join(DOWNLOAD_PART_FILE).exists());
    assert_eq!(fs::read(&final_path).unwrap(), data);

    let cached = m2.step(Event::Fetch(attachment), 150);
    assert!(!cached.iter().any(|e| matches!(e, Effect::Send(_))));
    assert!(cached.iter().any(|e| matches!(
        e,
        Effect::Completed {
            direction: TransferDirection::Download,
            ..
        }
    )));

    let empty_id = "11111111-1111-4111-8111-111111111111";
    let empty_att = Attachment {
        id: empty_id.into(),
        name: "empty.txt".into(),
        mime: "text/plain".into(),
        size: 0,
        failure: None,
        uploaded: None,
    };
    let req = m2.step(Event::Fetch(empty_att.clone()), 160);
    assert_eq!(
        req,
        vec![Effect::Send(Envelope::Download(Download {
            attachment_id: empty_id.into(),
            index: 0
        }))]
    );
    let empty_done = m2.step(
        Event::Chunk(Chunk {
            attachment_id: empty_id.into(),
            index: 0,
            count: 1,
            data: String::new(),
        }),
        170,
    );
    assert!(empty_done.iter().any(|e| matches!(
        e,
        Effect::Completed {
            attachment_id,
            local_path,
            ..
        } if *attachment_id == empty_id && fs::read(local_path).unwrap().is_empty()
    )));

    let missing_id = "22222222-2222-4222-8222-222222222222";
    let missing_att = Attachment {
        id: missing_id.into(),
        name: "gone.bin".into(),
        mime: "application/octet-stream".into(),
        size: 50,
        failure: None,
        uploaded: None,
    };
    m2.step(Event::Fetch(missing_att.clone()), 180);
    let nf = m2.step(
        Event::Error(AttachmentError {
            code: "not_found".into(),
            message: "attachment no longer available".into(),
            attachment_id: missing_id.into(),
            conv_id: None,
            message_id: None,
        }),
        190,
    );
    assert!(nf.iter().any(|e| matches!(
        e,
        Effect::Failed {
            attachment_id: Some(id),
            error: TransferError::Remote { code, .. }
        } if id == missing_id && code == "not_found"
    )));
    assert!(!dir
        .path()
        .join("attachments")
        .join(missing_id)
        .join(DOWNLOAD_PART_FILE)
        .exists());
    let retry_req = m2.step(Event::Fetch(missing_att), 200);
    assert_eq!(
        retry_req,
        vec![Effect::Send(Envelope::Download(Download {
            attachment_id: missing_id.into(),
            index: 0
        }))]
    );
    let damaged = m2.step(
        Event::Chunk(Chunk {
            attachment_id: missing_id.into(),
            index: 0,
            count: 1,
            data: "!!!not-base64!!!".into(),
        }),
        210,
    );
    assert!(damaged.iter().any(|e| matches!(
        e,
        Effect::Failed {
            attachment_id: Some(id),
            error: TransferError::InvalidBase64
        } if id == missing_id
    )));
}

#[test]
fn failed_download_checkpoint_retries_from_the_last_commit() {
    use yorozu_core::transfer::LEDGER_INTERVAL_MS;

    let attachment = Attachment {
        id: FILE_ID.into(),
        name: "notes.bin".into(),
        mime: "application/octet-stream".into(),
        size: (2 * CHUNK_BYTES + 1) as u64,
        failure: None,
        uploaded: None,
    };
    let chunk = |index| {
        Event::Chunk(Chunk {
            attachment_id: FILE_ID.into(),
            index,
            count: 3,
            data: encode_chunk_data(&vec![7; CHUNK_BYTES]).unwrap(),
        })
    };
    for pause in [true, false] {
        let dir = TempDir::new("download-checkpoint");
        let mut m = Machine::new(dir.path());
        m.step(
            Event::SessionOpened {
                attachments: true,
                resumable: true,
                media_max_bytes: DEFAULT_MAX_BYTES,
            },
            0,
        );
        m.step(Event::Fetch(attachment.clone()), 0);
        m.step(chunk(0), LEDGER_INTERVAL_MS);
        let folder = m.attachment_dir(FILE_ID).unwrap();
        let ledger = folder.join(DOWNLOAD_LEDGER_FILE);
        let committed = fs::read_to_string(&ledger).unwrap();
        let now = LEDGER_INTERVAL_MS + 1 + ACK_TIMEOUT_MS;
        let effects = if pause {
            m.step(chunk(1), LEDGER_INTERVAL_MS + 1);
            let part = folder.join(DOWNLOAD_PART_FILE);
            let moved = folder.join("held");
            fs::rename(&part, &moved).unwrap();
            let effects = m.step(Event::Tick, now);
            fs::rename(moved, part).unwrap();
            effects
        } else {
            let tmp = folder.join(format!("{DOWNLOAD_LEDGER_FILE}.tmp"));
            fs::create_dir(&tmp).unwrap();
            let effects = m.step(chunk(1), 2 * LEDGER_INTERVAL_MS);
            fs::remove_dir(tmp).unwrap();
            effects
        };
        assert_eq!(fs::read_to_string(&ledger).unwrap(), committed);
        assert!(matches!(effects.as_slice(), [
            Effect::Failed { attachment_id: Some(id), error: TransferError::Io(_) }
        ] if id == FILE_ID));
        assert!(matches!(m.views()[0].status, TransferStatus::Failed { .. }));

        let retry = m.step(Event::Fetch(attachment.clone()), now + 1);
        let requested: Vec<_> = retry
            .iter()
            .filter_map(|effect| match effect {
                Effect::Send(Envelope::Download(d)) => Some(d.index),
                _ => None,
            })
            .collect();
        assert_eq!(requested, [1, 2]);
    }
}

#[test]
fn failed_download_commit_preserves_the_last_checkpoint() {
    use yorozu_core::transfer::LEDGER_INTERVAL_MS;

    let dir = TempDir::new("download-commit");
    let mut m = Machine::new(dir.path());
    m.step(
        Event::SessionOpened {
            attachments: true,
            resumable: true,
            media_max_bytes: DEFAULT_MAX_BYTES,
        },
        0,
    );
    let attachment = Attachment {
        id: FILE_ID.into(),
        name: "notes.bin".into(),
        mime: "application/octet-stream".into(),
        size: CHUNK_BYTES as u64 + 1,
        failure: None,
        uploaded: None,
    };
    let chunk = |index, bytes: &[u8]| {
        Event::Chunk(Chunk {
            attachment_id: FILE_ID.into(),
            index,
            count: 2,
            data: encode_chunk_data(bytes).unwrap(),
        })
    };
    m.step(Event::Fetch(attachment.clone()), 0);
    let now = LEDGER_INTERVAL_MS;
    m.step(chunk(0, &vec![7; CHUNK_BYTES]), now);
    let folder = m.attachment_dir(FILE_ID).unwrap();
    let ledger = folder.join(DOWNLOAD_LEDGER_FILE);
    let committed = fs::read(&ledger).unwrap();
    let destination = folder.join(&attachment.name);
    fs::create_dir(&destination).unwrap();
    let failed = m.step(chunk(1, &[8]), now + 1);
    assert!(matches!(failed.as_slice(), [
        Effect::Failed { attachment_id: Some(id), error: TransferError::Io(_) }
    ] if id == FILE_ID));
    assert!(matches!(m.views()[0].status, TransferStatus::Failed { .. }));
    assert!(folder.join(DOWNLOAD_PART_FILE).is_file());
    assert_eq!(fs::read(&ledger).unwrap(), committed);

    fs::remove_dir(&destination).unwrap();
    let retry = m.step(Event::Fetch(attachment), now + 2);
    assert!(matches!(
        retry.as_slice(),
        [Effect::Send(Envelope::Download(Download { index: 1, .. }))]
    ));
    let done = m.step(chunk(1, &[8]), now + 3);
    assert!(matches!(done.as_slice(), [Effect::Completed { .. }]));
    assert!(!ledger.exists());
    assert_eq!(
        fs::read(destination).unwrap(),
        [vec![7; CHUNK_BYTES], vec![8]].concat()
    );
}

#[test]
fn machine_ack_timeout_pauses_and_persists_ledgers() {
    let dir = TempDir::new("timeout");
    let mut m = Machine::new(dir.path()).with_ack_timeout_ms(ACK_TIMEOUT_MS);
    m.step(
        Event::SessionOpened {
            attachments: true,
            resumable: true,
            media_max_bytes: DEFAULT_MAX_BYTES,
        },
        0,
    );
    let effects = m.step(
        Event::SendFiles {
            conv_id: CONV_ID.into(),
            message_id: MSG_ID.into(),
            text: String::new(),
            files: vec![OutgoingFile {
                name: "t.bin".into(),
                mime: "application/octet-stream".into(),
                bytes: vec![7u8; 64],
            }],
        },
        1_000,
    );
    let Effect::Send(Envelope::UploadStatus(status)) = &effects[0] else {
        panic!()
    };
    let id = status.attachment_id.clone();
    m.step(
        Event::UploadState(UploadState {
            attachment_id: id.clone(),
            done: false,
            have: ChunkRanges::new(),
        }),
        1_000,
    );
    assert!(!m.due(1_000 + ACK_TIMEOUT_MS - 1));
    assert!(m.due(1_000 + ACK_TIMEOUT_MS));
    m.step(Event::Tick, 1_000 + ACK_TIMEOUT_MS);
    assert_eq!(m.views()[0].status, TransferStatus::Paused);
    assert!(dir
        .path()
        .join("attachments")
        .join(&id)
        .join(UPLOAD_LEDGER_FILE)
        .is_file());
    let resumed = m.step(Event::Resume, 1_000 + ACK_TIMEOUT_MS + 1);
    assert!(matches!(
        &resumed[..],
        [Effect::Send(Envelope::UploadStatus(s))] if s.attachment_id == id
    ));
}

#[test]
fn file_digest_known_vectors_and_capabilities() {
    assert_eq!(
        sha256_bytes(b"abc"),
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );
    assert_eq!(
        sha256_bytes(b""),
        "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
    );
    assert!(is_sha256(&sha256_bytes(b"abc")));
    assert!(!is_sha256(&sha256_bytes(b"abc").to_uppercase()));

    let dir = TempDir::new("digest");
    let big = pattern_bytes((2 << 20) + 17);
    let file_path = dir.path().join("big.bin");
    fs::write(&file_path, &big).unwrap();
    assert_eq!(sha256_file(&file_path).unwrap(), sha256_bytes(&big));

    let client = PeerInfo::client("Desktop");
    assert!(client.capabilities.iter().any(|c| c == CAPABILITY));
    assert!(client.capabilities.iter().any(|c| c == RESUME_CAPABILITY));
}
