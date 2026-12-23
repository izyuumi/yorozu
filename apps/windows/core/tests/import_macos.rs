#![cfg(target_os = "macos")]

use base64::{engine::general_purpose::STANDARD, Engine};
use ed25519_dalek::{Signature, Verifier, VerifyingKey};
use futures_util::{SinkExt, StreamExt};
use security_framework::{
    item::{CloudSync, ItemClass, ItemSearchOptions, SearchResult},
    os::macos::keychain::SecKeychain,
    passwords::{delete_generic_password_options, set_generic_password_options, PasswordOptions},
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs,
    path::PathBuf,
    sync::{
        atomic::{AtomicUsize, Ordering},
        mpsc, Arc, Mutex,
    },
    time::{Duration, Instant},
};
use tokio::net::TcpListener;
use tokio_tungstenite::{
    accept_async,
    tungstenite::{
        protocol::{frame::coding::CloseCode, CloseFrame},
        Message,
    },
};
use yorozu_core::{
    driver::{Command, Driver, Handle, Notification, Options},
    events::{Envelope, PeerInfo},
    frame::{b64, unb64, Frame},
    import_macos::{
        format_log_line, load_marker, parse_swift_pairing, ImportMarker, Importer,
        InteractiveOutcome, KeychainBytes, KeychainReader, LogSink, MacKeychainReader, MarkerState,
        Outcome, ProbeResult, QuietOutcome, ReadResult, ERR_SEC_AUTH_FAILED,
        ERR_SEC_ITEM_NOT_FOUND, ERR_SEC_USER_CANCELED, MARKER_FILE, MAX_ITEM_BYTES, NOTICE_BUSY,
        PAIRING_ACCOUNT, TEST_SERVICE_PREFIX, UNPAIRED_ACCOUNT,
    },
    platform::SystemPlatform,
    store::{FileStore, KeychainProtector, Loaded, Protector, Standing},
    wire::{self, Session},
    PairingView,
};

struct ThrowawaySwiftKeychain {
    service: String,
    dir: PathBuf,
}

impl ThrowawaySwiftKeychain {
    fn new() -> Self {
        let id = uuid::Uuid::new_v4();
        let service = format!("{TEST_SERVICE_PREFIX}{id}");
        let dir = std::env::temp_dir().join(format!("yorozu-import-test-{id}"));
        Self { service, dir }
    }

    fn options(&self, account: &str) -> PasswordOptions {
        let mut opts = PasswordOptions::new_generic_password(&self.service, account);
        opts.set_access_synchronized(Some(false));
        opts
    }

    fn set_item(&self, account: &str, data: &[u8]) {
        set_generic_password_options(data, self.options(account)).unwrap();
    }

    fn delete_item(&self, account: &str) {
        let _ = delete_generic_password_options(self.options(account));
    }

    fn item_missing(&self, account: &str) -> bool {
        let result = ItemSearchOptions::new()
            .class(ItemClass::generic_password())
            .service(&self.service)
            .account(account)
            .cloud_sync(CloudSync::MatchSyncNo)
            .load_attributes(true)
            .search();
        matches!(result, Err(err) if err.code() == ERR_SEC_ITEM_NOT_FOUND)
    }

    fn snapshot_digest(&self, account: &str) -> [u8; 32] {
        let attrs = ItemSearchOptions::new()
            .class(ItemClass::generic_password())
            .service(&self.service)
            .account(account)
            .cloud_sync(CloudSync::MatchSyncNo)
            .load_attributes(true)
            .search()
            .unwrap();
        assert_eq!(attrs.len(), 1);
        let map = attrs[0].simplify_dict().unwrap();
        assert_eq!(
            map.get("svce").map(String::as_str),
            Some(self.service.as_str())
        );
        assert_eq!(map.get("acct").map(String::as_str), Some(account));
        assert!(map.contains_key("cdat"), "creation date attribute missing");
        assert!(
            map.contains_key("mdat"),
            "modification date attribute missing"
        );

        let data_items = ItemSearchOptions::new()
            .class(ItemClass::generic_password())
            .service(&self.service)
            .account(account)
            .cloud_sync(CloudSync::MatchSyncNo)
            .load_data(true)
            .search()
            .unwrap();
        assert_eq!(data_items.len(), 1);
        let SearchResult::Data(bytes) = &data_items[0] else {
            panic!("expected keychain data");
        };

        let mut hasher = Sha256::new();
        hasher.update((bytes.len() as u64).to_le_bytes());
        hasher.update(bytes);
        for key in ["svce", "acct", "labl", "cdat", "mdat"] {
            hasher.update(key.as_bytes());
            hasher.update([0u8]);
            if let Some(val) = map.get(key) {
                hasher.update([1u8]);
                hasher.update((val.len() as u64).to_le_bytes());
                hasher.update(val.as_bytes());
            } else {
                hasher.update([0u8]);
            }
        }
        hasher.finalize().into()
    }

    fn reader(&self) -> Arc<MacKeychainReader> {
        Arc::new(MacKeychainReader::new(&self.service))
    }
}

impl Drop for ThrowawaySwiftKeychain {
    fn drop(&mut self) {
        self.delete_item(PAIRING_ACCOUNT);
        self.delete_item(UNPAIRED_ACCOUNT);
        let dir_result = fs::remove_dir_all(&self.dir);
        if !std::thread::panicking() {
            assert!(
                self.item_missing(PAIRING_ACCOUNT),
                "throwaway pairing keychain item cleanup failed"
            );
            assert!(
                self.item_missing(UNPAIRED_ACCOUNT),
                "throwaway unpaired keychain item cleanup failed"
            );
            assert!(
                dir_result.is_ok()
                    || dir_result.unwrap_err().kind() == std::io::ErrorKind::NotFound
            );
        }
    }
}

struct ThrowawayDesktopStore {
    service: String,
}

impl ThrowawayDesktopStore {
    fn new() -> Self {
        Self {
            service: format!("{TEST_SERVICE_PREFIX}own.{}", uuid::Uuid::new_v4()),
        }
    }

    fn protector(&self) -> KeychainProtector {
        KeychainProtector::new(&self.service)
    }
}

impl Drop for ThrowawayDesktopStore {
    fn drop(&mut self) {
        if let Ok(kc) = SecKeychain::default() {
            if let Ok((_, item)) = kc.find_generic_password(&self.service, "pairing-key-v1") {
                item.delete();
            }
        }
    }
}

struct MemoryProtector;
impl Protector for MemoryProtector {
    fn protect(&self, data: &[u8]) -> std::io::Result<Vec<u8>> {
        Ok(data.to_vec())
    }
    fn unprotect(&self, data: &[u8]) -> std::io::Result<Vec<u8>> {
        Ok(data.to_vec())
    }
}

struct Keys {
    ed_priv: [u8; 32],
    x_priv: [u8; 32],
    host_priv: [u8; 32],
    room: String,
}

fn sample_keys(seed: u8) -> Keys {
    Keys {
        ed_priv: [seed; 32],
        x_priv: [seed.wrapping_add(1); 32],
        host_priv: [seed.wrapping_add(2); 32],
        room: b64([seed.wrapping_add(3); 32]),
    }
}

fn swift_pairing_json(
    keys: &Keys,
    relay_url: &str,
    paired: bool,
    relay_knows: bool,
    token: &str,
    secret: Option<&str>,
    pq: Option<bool>,
) -> Vec<u8> {
    let mut qr = json!({
        "v": 3,
        "relayUrl": relay_url,
        "macPubkey": b64(wire::static_public(&keys.host_priv)),
        "token": token,
        "roomId": keys.room,
    });
    if let Some(s) = secret {
        qr["secret"] = json!(s);
    }
    if let Some(p) = pq {
        qr["pq"] = json!(p);
    }
    let body = json!({
        "pairing": qr,
        "identity": {
            "signingPrivateKey": STANDARD.encode(keys.ed_priv),
            "signingPublicKey": STANDARD.encode(wire::signing_public(&keys.ed_priv)),
            "sessionPrivateKey": STANDARD.encode(keys.x_priv),
            "sessionPublicKey": STANDARD.encode(wire::static_public(&keys.x_priv)),
        },
        "relayKnows": relay_knows,
        "paired": paired,
        "pairedAt": 786_000_000.0,
        "unversionedWire": true,
    });
    serde_json::to_vec(&body).unwrap()
}

fn log_collector() -> (Arc<Mutex<Vec<String>>>, LogSink) {
    let logs = Arc::new(Mutex::new(Vec::<String>::new()));
    let sink_logs = logs.clone();
    let sink: LogSink = Arc::new(move |line: &str| {
        sink_logs.lock().unwrap().push(line.to_owned());
    });
    (logs, sink)
}

async fn wait_for(timeout: Duration, mut pred: impl FnMut() -> bool) {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if pred() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(pred(), "condition not reached within {timeout:?}");
}

struct FakeRelayHost {
    relay_url: String,
    pair_registrations: Arc<AtomicUsize>,
    connections: Arc<AtomicUsize>,
    close_4102_tx: tokio::sync::mpsc::UnboundedSender<()>,
    task: tokio::task::JoinHandle<()>,
}

impl FakeRelayHost {
    async fn start(keys: &Keys) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let relay_url = format!("ws://127.0.0.1:{}", addr.port());
        let expected_room = keys.room.clone();
        let expected_ed_pub = wire::signing_public(&keys.ed_priv);
        let expected_x_pub = wire::static_public(&keys.x_priv);
        let host_priv = keys.host_priv;
        let pair_registrations = Arc::new(AtomicUsize::new(0));
        let connections = Arc::new(AtomicUsize::new(0));
        let (close_4102_tx, mut close_4102_rx) = tokio::sync::mpsc::unbounded_channel();
        let pair_counter = pair_registrations.clone();
        let conn_counter = connections.clone();

        let task = tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                conn_counter.fetch_add(1, Ordering::SeqCst);
                let Ok(mut ws) = accept_async(stream).await else {
                    continue;
                };
                let nonce = "test-nonce-123";
                if ws
                    .send(Message::Text(
                        json!({"type": "nonce", "nonce": nonce}).to_string().into(),
                    ))
                    .await
                    .is_err()
                {
                    continue;
                }
                let Some(Ok(Message::Text(join_raw))) = ws.next().await else {
                    continue;
                };
                let Ok(join): Result<Value, _> = serde_json::from_str(&join_raw) else {
                    continue;
                };
                assert_eq!(join["type"], "join");
                assert_eq!(join["roomId"], expected_room);
                if join.get("token").is_some() {
                    pair_counter.fetch_add(1, Ordering::SeqCst);
                    let _ = ws.close(None).await;
                    continue;
                }
                let phone_pub = unb64(join["phonePubkey"].as_str().unwrap()).unwrap();
                assert_eq!(phone_pub.as_slice(), expected_ed_pub.as_slice());
                let sig_bytes = unb64(join["sig"].as_str().unwrap()).unwrap();
                let vk = VerifyingKey::from_bytes(&expected_ed_pub).unwrap();
                let sig = Signature::from_slice(&sig_bytes).unwrap();
                vk.verify(nonce.as_bytes(), &sig).unwrap();

                if ws
                    .send(Message::Text(
                        json!({"type": "joined", "roomId": expected_room, "ownerOnline": true, "flowControl": false})
                            .to_string()
                            .into(),
                    ))
                    .await
                    .is_err()
                {
                    continue;
                }
                let Some(Ok(Message::Text(init_raw))) = ws.next().await else {
                    continue;
                };
                let Ok(init_msg): Result<Value, _> = serde_json::from_str(&init_raw) else {
                    continue;
                };
                assert_eq!(init_msg["type"], "frame");
                let payload_str = init_msg["payload"].as_str().unwrap();
                let frame = Frame::decode(payload_str).unwrap();
                let Frame::Init { signing, message } = frame else {
                    panic!("expected classical init frame");
                };
                assert_eq!(signing, expected_ed_pub);
                let prologue = format!("yorozu|{expected_room}|{}", b64(signing));
                let mut responder =
                    snow::Builder::new("Noise_IK_25519_ChaChaPoly_SHA256".parse().unwrap())
                        .local_private_key(&host_priv)
                        .unwrap()
                        .prologue(prologue.as_bytes())
                        .unwrap()
                        .build_responder()
                        .unwrap();
                let mut buf = vec![0u8; 65535];
                let plain_len = responder.read_message(&message, &mut buf).unwrap();
                let hello: Value = serde_json::from_slice(&buf[..plain_len]).unwrap();
                if hello.get("proof").is_some() {
                    pair_counter.fetch_add(1, Ordering::SeqCst);
                    let _ = ws.close(None).await;
                    continue;
                }
                assert_eq!(responder.get_remote_static().unwrap(), expected_x_pub);
                let resp_len = responder.write_message(&[], &mut buf).unwrap();
                let sid: [u8; 8] = message[..8].try_into().unwrap();
                let (recv, send) = responder.dangerously_get_raw_split();
                let mut host_session = Session::new(sid, send, recv);

                let resp_frame = Frame::Response {
                    sid,
                    message: buf[..resp_len].to_vec(),
                };
                let _ = ws
                    .send(Message::Text(
                        json!({"type": "frame", "payload": resp_frame.encode()})
                            .to_string()
                            .into(),
                    ))
                    .await;
                let peer_bytes =
                    serde_json::to_vec(&Envelope::PeerInfo(PeerInfo::client("fake-host"))).unwrap();
                let peer_box = host_session.seal(&peer_bytes).unwrap();
                let _ = ws
                    .send(Message::Text(
                        json!({"type": "frame", "payload": peer_box.encode()})
                            .to_string()
                            .into(),
                    ))
                    .await;

                loop {
                    tokio::select! {
                        signal = close_4102_rx.recv() => {
                            if signal.is_some() {
                                let _ = ws.close(Some(CloseFrame {
                                    code: CloseCode::Library(4102),
                                    reason: "replaced".into(),
                                })).await;
                            }
                            break;
                        }
                        incoming = ws.next() => {
                            if incoming.is_none() || matches!(incoming, Some(Ok(Message::Close(_)) | Err(_))) {
                                break;
                            }
                        }
                    }
                }
            }
        });

        Self {
            relay_url,
            pair_registrations,
            connections,
            close_4102_tx,
            task,
        }
    }
}

impl Drop for FakeRelayHost {
    fn drop(&mut self) {
        self.task.abort();
    }
}

#[tokio::test]
async fn valid_throwaway_item_reaches_paired_through_fake_host_and_leaves_item_identical() {
    let swift_kc = ThrowawaySwiftKeychain::new();
    let desktop_kc = ThrowawayDesktopStore::new();
    let keys = sample_keys(0x21);
    let host = FakeRelayHost::start(&keys).await;

    let item_bytes = swift_pairing_json(&keys, &host.relay_url, true, true, "", None, None);
    swift_kc.set_item(PAIRING_ACCOUNT, &item_bytes);
    let before_digest = swift_kc.snapshot_digest(PAIRING_ACCOUNT);

    let (logs, sink) = log_collector();
    let events = Arc::new(Mutex::new(Vec::<String>::new()));
    let ev_sink = events.clone();

    let (handle, driver) = Driver::new(
        Arc::new(SystemPlatform {
            dir: swift_kc.dir.clone(),
        }),
        Box::new(desktop_kc.protector()),
        Options {
            fast: true,
            ..Options::default()
        },
        "test",
        move |n| {
            ev_sink.lock().unwrap().push(format!("{n:?}"));
        },
    );
    let driver = driver.with_macos_importer(Importer::new(swift_kc.reader()).with_log(sink));
    let task = tokio::spawn(driver.run());

    wait_for(Duration::from_secs(5), || {
        let snap = handle.snapshot();
        matches!(snap.pairing, PairingView::Paired) && snap.status.is_none()
    })
    .await;

    assert_eq!(host.pair_registrations.load(Ordering::SeqCst), 0);
    assert!(swift_kc.dir.join("pairing.bin").exists());
    assert_eq!(load_marker(&swift_kc.dir), Some(MarkerState::Imported));

    let own_store = FileStore::new(swift_kc.dir.clone(), Box::new(desktop_kc.protector()));
    let Loaded::Pairing(saved) = own_store.load() else {
        panic!("expected saved desktop pairing");
    };
    assert_eq!(saved.standing, Standing::Known);
    assert_eq!(saved.relay, host.relay_url);
    assert_eq!(saved.room, keys.room);
    assert_eq!(saved.ed_priv, b64(keys.ed_priv));
    assert_eq!(saved.x_priv, b64(keys.x_priv));
    assert_eq!(saved.paired_at, Some(1_764_307_200_000));

    let after_digest = swift_kc.snapshot_digest(PAIRING_ACCOUNT);
    assert_eq!(before_digest, after_digest);
    assert_eq!(
        logs.lock().unwrap().as_slice(),
        &["macos_pairing_import outcome=imported"]
    );

    handle.command(Command::Quit).unwrap();
    task.await.unwrap();
}

#[tokio::test]
async fn malformed_throwaway_items_fall_back_and_leave_items_byte_identical() {
    let keys = sample_keys(0x31);
    let valid = swift_pairing_json(
        &keys,
        "wss://relay.example.invalid",
        true,
        true,
        "",
        None,
        None,
    );

    let mut wrong_key: Value = serde_json::from_slice(&valid).unwrap();
    wrong_key["identity"]["signingPrivateKey"] = json!(STANDARD.encode([9u8; 16]));

    let mut version_1: Value = serde_json::from_slice(&valid).unwrap();
    version_1["pairing"]["v"] = json!(1);

    let mut no_room: Value = serde_json::from_slice(&valid).unwrap();
    no_room["pairing"].as_object_mut().unwrap().remove("roomId");

    let mut bad_relay: Value = serde_json::from_slice(&valid).unwrap();
    bad_relay["pairing"]["relayUrl"] = json!("http://relay.example.invalid");

    let mut mismatched_pub: Value = serde_json::from_slice(&valid).unwrap();
    mismatched_pub["identity"]["signingPublicKey"] = json!(STANDARD.encode([0xAAu8; 32]));

    let not_paired = swift_pairing_json(
        &keys,
        "wss://relay.example.invalid",
        false,
        false,
        "AQ",
        Some("Ag"),
        None,
    );
    let oversized = vec![b' '; MAX_ITEM_BYTES + 1];

    let cases: Vec<(&str, Vec<u8>, bool, Outcome)> = vec![
        (
            "not_json",
            b"{not valid json".to_vec(),
            false,
            Outcome::Malformed,
        ),
        (
            "wrong_key_length",
            serde_json::to_vec(&wrong_key).unwrap(),
            false,
            Outcome::InvalidKeys,
        ),
        (
            "version_1",
            serde_json::to_vec(&version_1).unwrap(),
            false,
            Outcome::UnsupportedVersion,
        ),
        (
            "no_room_id",
            serde_json::to_vec(&no_room).unwrap(),
            false,
            Outcome::InvalidRoom,
        ),
        ("unpaired_flags", not_paired, false, Outcome::NotPaired),
        (
            "pairing_unpaired_present",
            valid.clone(),
            true,
            Outcome::UnpairedMarker,
        ),
        ("oversized", oversized, false, Outcome::Oversized),
        ("empty", Vec::new(), false, Outcome::Empty),
        (
            "bad_relay",
            serde_json::to_vec(&bad_relay).unwrap(),
            false,
            Outcome::InvalidRelay,
        ),
        (
            "mismatched_public_key",
            serde_json::to_vec(&mismatched_pub).unwrap(),
            false,
            Outcome::InvalidKeys,
        ),
    ];

    for (name, bytes, add_unpaired, expected_outcome) in cases {
        let swift_kc = ThrowawaySwiftKeychain::new();
        swift_kc.set_item(PAIRING_ACCOUNT, &bytes);
        let before_pairing = swift_kc.snapshot_digest(PAIRING_ACCOUNT);
        let before_unpaired = if add_unpaired {
            swift_kc.set_item(UNPAIRED_ACCOUNT, &[1]);
            Some(swift_kc.snapshot_digest(UNPAIRED_ACCOUNT))
        } else {
            None
        };

        let (logs, sink) = log_collector();
        let (handle, driver) = Driver::new(
            Arc::new(SystemPlatform {
                dir: swift_kc.dir.clone(),
            }),
            Box::new(MemoryProtector),
            Options {
                fast: true,
                ..Options::default()
            },
            "test",
            |_| {},
        );
        let driver = driver.with_macos_importer(Importer::new(swift_kc.reader()).with_log(sink));
        let task = tokio::spawn(driver.run());

        wait_for(Duration::from_secs(2), || !logs.lock().unwrap().is_empty()).await;
        let _ = handle.unsent().await;

        let snap = handle.snapshot();
        assert!(
            matches!(snap.pairing, PairingView::Unpaired),
            "case {name}: expected Unpaired, got {:?}",
            snap.pairing
        );
        assert!(snap.can_import_mac_pairing, "case {name}");
        assert!(!swift_kc.dir.join("pairing.bin").exists(), "case {name}");
        assert!(!swift_kc.dir.join(MARKER_FILE).exists(), "case {name}");
        assert_eq!(
            logs.lock().unwrap().as_slice(),
            &[format_log_line(expected_outcome, None)],
            "case {name}"
        );
        assert_eq!(
            before_pairing,
            swift_kc.snapshot_digest(PAIRING_ACCOUNT),
            "case {name}: pairing item changed"
        );
        if let Some(before) = before_unpaired {
            assert_eq!(
                before,
                swift_kc.snapshot_digest(UNPAIRED_ACCOUNT),
                "case {name}: unpaired item changed"
            );
        }

        handle.command(Command::Quit).unwrap();
        task.await.unwrap();
    }
}

struct FakeReader {
    probe_calls: AtomicUsize,
    silent_calls: AtomicUsize,
    interactive_calls: AtomicUsize,
    probe_fn: Box<dyn Fn(&str) -> ProbeResult + Send + Sync>,
    silent_fn: Box<dyn Fn(&str) -> ReadResult + Send + Sync>,
    interactive_fn: Box<dyn Fn(&str) -> ReadResult + Send + Sync>,
}

impl KeychainReader for FakeReader {
    fn probe_exists(&self, account: &str) -> ProbeResult {
        self.probe_calls.fetch_add(1, Ordering::SeqCst);
        (self.probe_fn)(account)
    }
    fn read_data_silent(&self, account: &str) -> ReadResult {
        self.silent_calls.fetch_add(1, Ordering::SeqCst);
        (self.silent_fn)(account)
    }
    fn read_data_interactive(&self, account: &str) -> ReadResult {
        self.interactive_calls.fetch_add(1, Ordering::SeqCst);
        (self.interactive_fn)(account)
    }
}

#[tokio::test]
async fn needs_interaction_shows_card_and_waits_for_continue() {
    let dir = std::env::temp_dir().join(format!("yorozu-offer-{}", uuid::Uuid::new_v4()));
    let keys = sample_keys(0x41);
    let valid = swift_pairing_json(
        &keys,
        "wss://relay.example.invalid",
        true,
        true,
        "",
        None,
        None,
    );

    let reader = Arc::new(FakeReader {
        probe_calls: AtomicUsize::new(0),
        silent_calls: AtomicUsize::new(0),
        interactive_calls: AtomicUsize::new(0),
        probe_fn: Box::new(|account| {
            if account == PAIRING_ACCOUNT {
                ProbeResult::Present
            } else {
                ProbeResult::Missing
            }
        }),
        silent_fn: Box::new(|_| ReadResult::InteractionNotAllowed),
        interactive_fn: Box::new(move |_| ReadResult::Found(KeychainBytes::new(valid.clone()))),
    });

    let (logs, sink) = log_collector();
    let (handle, driver) = Driver::new(
        Arc::new(SystemPlatform { dir: dir.clone() }),
        Box::new(MemoryProtector),
        Options {
            fast: true,
            ..Options::default()
        },
        "test",
        |_| {},
    );
    let driver = driver.with_macos_importer(Importer::new(reader.clone()).with_log(sink));
    let task = tokio::spawn(driver.run());

    wait_for(Duration::from_secs(2), || {
        matches!(handle.snapshot().pairing, PairingView::ImportOffer)
    })
    .await;

    assert_eq!(reader.interactive_calls.load(Ordering::SeqCst), 0);
    assert!(!dir.join("pairing.bin").exists());
    assert!(!dir.join(MARKER_FILE).exists());
    assert_eq!(
        logs.lock().unwrap().as_slice(),
        &["macos_pairing_import outcome=needs_interaction osstatus=-25308"]
    );

    handle.command(Command::ImportPairing).unwrap();
    wait_for(Duration::from_secs(2), || {
        matches!(handle.snapshot().pairing, PairingView::Paired)
    })
    .await;

    assert_eq!(reader.interactive_calls.load(Ordering::SeqCst), 1);
    assert!(dir.join("pairing.bin").exists());
    assert_eq!(load_marker(&dir), Some(MarkerState::Imported));

    handle.command(Command::Quit).unwrap();
    task.await.unwrap();
    let _ = fs::remove_dir_all(dir);
}

#[tokio::test]
async fn timeout_falls_back_within_deadline_discards_late_success_and_keeps_item_identical() {
    let swift_kc = ThrowawaySwiftKeychain::new();
    let keys = sample_keys(0x51);
    let valid = swift_pairing_json(
        &keys,
        "wss://relay.example.invalid",
        true,
        true,
        "",
        None,
        None,
    );
    swift_kc.set_item(PAIRING_ACCOUNT, &valid);
    let before_digest = swift_kc.snapshot_digest(PAIRING_ACCOUNT);

    let (release_tx, release_rx) = mpsc::channel::<()>();
    let release_rx = Arc::new(Mutex::new(release_rx));
    let (entered_tx, entered_rx) = tokio::sync::oneshot::channel::<()>();
    let entered_tx = Arc::new(Mutex::new(Some(entered_tx)));
    let (exited_tx, worker_exited) = tokio::sync::oneshot::channel();
    let exited = Mutex::new(Some(AckOnThreadExit(Some(exited_tx))));

    let real_reader = swift_kc.reader();
    let late_bytes = valid.clone();
    let reader = Arc::new(FakeReader {
        probe_calls: AtomicUsize::new(0),
        silent_calls: AtomicUsize::new(0),
        interactive_calls: AtomicUsize::new(0),
        probe_fn: Box::new(move |account| real_reader.probe_exists(account)),
        silent_fn: Box::new(|_| ReadResult::InteractionNotAllowed),
        interactive_fn: Box::new(move |_| {
            if let Some(tx) = entered_tx.lock().unwrap().take() {
                let ack = exited.lock().unwrap().take();
                STALLED_WORKER_EXIT.with(|slot| *slot.borrow_mut() = ack);
                let _ = tx.send(());
            }
            let _ = release_rx.lock().unwrap().recv();
            ReadResult::Found(KeychainBytes::new(late_bytes.clone()))
        }),
    });

    let (logs, sink) = log_collector();
    let (handle, driver) = Driver::new(
        Arc::new(SystemPlatform {
            dir: swift_kc.dir.clone(),
        }),
        Box::new(MemoryProtector),
        Options {
            fast: true,
            ..Options::default()
        },
        "test",
        |_| {},
    );
    let driver = driver.with_macos_importer(
        Importer::new(reader.clone())
            .with_timeout(Duration::from_millis(80))
            .with_log(sink),
    );
    let task = tokio::spawn(driver.run());

    wait_for(Duration::from_secs(2), || {
        matches!(handle.snapshot().pairing, PairingView::ImportOffer)
    })
    .await;

    let started = Instant::now();
    handle.command(Command::ImportPairing).unwrap();
    tokio::time::timeout(Duration::from_secs(2), entered_rx)
        .await
        .unwrap()
        .unwrap();

    wait_for(Duration::from_secs(2), || {
        matches!(handle.snapshot().pairing, PairingView::Unpaired)
    })
    .await;
    assert!(
        started.elapsed() < Duration::from_secs(1),
        "timeout fallback took too long: {:?}",
        started.elapsed()
    );
    assert!(logs
        .lock()
        .unwrap()
        .iter()
        .any(|line| line == "macos_pairing_import outcome=timeout"));

    let new_host_key = b64([0x77; 32]);
    let new_room = b64([0x88; 32]);
    let new_link = format!(
        "yorozu://pair?v=3&relay=wss%3A%2F%2Fnew-relay.example.invalid&key={new_host_key}&token=AAAA&room={new_room}&secret=BBBB"
    );
    handle.command(Command::SubmitLink(new_link)).unwrap();
    wait_for(Duration::from_secs(2), || {
        matches!(handle.snapshot().pairing, PairingView::Confirming { .. })
    })
    .await;
    handle.command(Command::Confirm).unwrap();
    let _ = handle.unsent().await;
    assert!(matches!(
        handle.snapshot().pairing,
        PairingView::Confirming { .. }
    ));

    release_tx.send(()).unwrap();
    tokio::time::timeout(Duration::from_secs(2), worker_exited)
        .await
        .unwrap()
        .unwrap();
    handle.unsent().await.unwrap();
    assert!(matches!(
        handle.snapshot().pairing,
        PairingView::Confirming { .. }
    ));
    handle.command(Command::Confirm).unwrap();
    let _ = handle.unsent().await;

    let store = FileStore::new(swift_kc.dir.clone(), Box::new(MemoryProtector));
    let Loaded::Pairing(saved) = store.load() else {
        panic!("expected user's new pairing to remain stored");
    };
    assert_eq!(saved.room, new_room);
    assert_eq!(saved.host_key, new_host_key);
    assert_ne!(saved.ed_priv, b64(keys.ed_priv));
    assert_eq!(before_digest, swift_kc.snapshot_digest(PAIRING_ACCOUNT));

    handle.command(Command::Quit).unwrap();
    task.await.unwrap();
}

#[tokio::test]
async fn denial_falls_back_is_remembered_leaves_item_identical_and_retries_on_demand() {
    for code in [ERR_SEC_USER_CANCELED, ERR_SEC_AUTH_FAILED] {
        let swift_kc = ThrowawaySwiftKeychain::new();
        let keys = sample_keys(0x61);
        let valid = swift_pairing_json(
            &keys,
            "wss://relay.example.invalid",
            true,
            true,
            "",
            None,
            None,
        );
        swift_kc.set_item(PAIRING_ACCOUNT, &valid);
        let before_digest = swift_kc.snapshot_digest(PAIRING_ACCOUNT);

        let real_reader = swift_kc.reader();
        let reader1 = Arc::new(FakeReader {
            probe_calls: AtomicUsize::new(0),
            silent_calls: AtomicUsize::new(0),
            interactive_calls: AtomicUsize::new(0),
            probe_fn: Box::new(move |account| real_reader.probe_exists(account)),
            silent_fn: Box::new(|_| ReadResult::InteractionNotAllowed),
            interactive_fn: Box::new(move |_| ReadResult::Denied(code)),
        });
        let (logs1, sink1) = log_collector();
        let (handle1, driver1) = Driver::new(
            Arc::new(SystemPlatform {
                dir: swift_kc.dir.clone(),
            }),
            Box::new(MemoryProtector),
            Options {
                fast: true,
                ..Options::default()
            },
            "test",
            |_| {},
        );
        let driver1 = driver1.with_macos_importer(Importer::new(reader1.clone()).with_log(sink1));
        let task1 = tokio::spawn(driver1.run());

        wait_for(Duration::from_secs(2), || {
            matches!(handle1.snapshot().pairing, PairingView::ImportOffer)
        })
        .await;
        handle1.command(Command::ImportPairing).unwrap();
        wait_for(Duration::from_secs(2), || {
            matches!(handle1.snapshot().pairing, PairingView::Unpaired)
        })
        .await;

        assert_eq!(load_marker(&swift_kc.dir), Some(MarkerState::Declined));
        assert!(handle1.snapshot().can_import_mac_pairing);
        assert!(logs1
            .lock()
            .unwrap()
            .iter()
            .any(|line| line == &format!("macos_pairing_import outcome=declined osstatus={code}")));
        assert_eq!(before_digest, swift_kc.snapshot_digest(PAIRING_ACCOUNT));

        handle1.command(Command::Quit).unwrap();
        task1.await.unwrap();

        let retry_bytes = valid.clone();
        let reader2 = Arc::new(FakeReader {
            probe_calls: AtomicUsize::new(0),
            silent_calls: AtomicUsize::new(0),
            interactive_calls: AtomicUsize::new(0),
            probe_fn: Box::new(|account| {
                if account == PAIRING_ACCOUNT {
                    ProbeResult::Present
                } else {
                    ProbeResult::Missing
                }
            }),
            silent_fn: Box::new(|_| ReadResult::InteractionNotAllowed),
            interactive_fn: Box::new(move |_| {
                ReadResult::Found(KeychainBytes::new(retry_bytes.clone()))
            }),
        });
        let (_logs2, sink2) = log_collector();
        let (handle2, driver2) = Driver::new(
            Arc::new(SystemPlatform {
                dir: swift_kc.dir.clone(),
            }),
            Box::new(MemoryProtector),
            Options {
                fast: true,
                ..Options::default()
            },
            "test",
            |_| {},
        );
        let driver2 = driver2.with_macos_importer(Importer::new(reader2.clone()).with_log(sink2));
        let task2 = tokio::spawn(driver2.run());

        let _ = handle2.unsent().await;
        assert!(matches!(handle2.snapshot().pairing, PairingView::Unpaired));
        assert!(handle2.snapshot().can_import_mac_pairing);
        assert_eq!(reader2.probe_calls.load(Ordering::SeqCst), 0);
        assert_eq!(reader2.silent_calls.load(Ordering::SeqCst), 0);
        assert_eq!(reader2.interactive_calls.load(Ordering::SeqCst), 0);

        handle2.command(Command::ImportPairing).unwrap();
        wait_for(Duration::from_secs(2), || {
            matches!(handle2.snapshot().pairing, PairingView::ImportOffer)
        })
        .await;
        assert_eq!(reader2.interactive_calls.load(Ordering::SeqCst), 0);

        handle2.command(Command::ImportPairing).unwrap();
        wait_for(Duration::from_secs(2), || {
            matches!(handle2.snapshot().pairing, PairingView::Paired)
        })
        .await;
        assert_eq!(reader2.interactive_calls.load(Ordering::SeqCst), 1);
        assert_eq!(load_marker(&swift_kc.dir), Some(MarkerState::Imported));
        assert_eq!(before_digest, swift_kc.snapshot_digest(PAIRING_ACCOUNT));

        handle2.command(Command::Quit).unwrap();
        task2.await.unwrap();
    }
}

#[tokio::test]
async fn skip_import_remembers_decline_and_discards_late_worker_result() {
    let dir = std::env::temp_dir().join(format!("yorozu-skip-{}", uuid::Uuid::new_v4()));
    let keys = sample_keys(0x71);
    let valid = swift_pairing_json(
        &keys,
        "wss://relay.example.invalid",
        true,
        true,
        "",
        None,
        None,
    );

    let (release_tx, release_rx) = mpsc::channel::<()>();
    let release_rx = Arc::new(Mutex::new(release_rx));
    let (entered_tx, entered_rx) = tokio::sync::oneshot::channel::<()>();
    let entered_tx = Arc::new(Mutex::new(Some(entered_tx)));
    let (exited_tx, worker_exited) = tokio::sync::oneshot::channel();
    let exited = Mutex::new(Some(AckOnThreadExit(Some(exited_tx))));
    let late_bytes = valid.clone();

    let reader = Arc::new(FakeReader {
        probe_calls: AtomicUsize::new(0),
        silent_calls: AtomicUsize::new(0),
        interactive_calls: AtomicUsize::new(0),
        probe_fn: Box::new(|account| {
            if account == PAIRING_ACCOUNT {
                ProbeResult::Present
            } else {
                ProbeResult::Missing
            }
        }),
        silent_fn: Box::new(|_| ReadResult::InteractionNotAllowed),
        interactive_fn: Box::new(move |_| {
            if let Some(tx) = entered_tx.lock().unwrap().take() {
                let ack = exited.lock().unwrap().take();
                STALLED_WORKER_EXIT.with(|slot| *slot.borrow_mut() = ack);
                let _ = tx.send(());
            }
            let _ = release_rx.lock().unwrap().recv();
            ReadResult::Found(KeychainBytes::new(late_bytes.clone()))
        }),
    });

    let (_logs, sink) = log_collector();
    let (handle, driver) = Driver::new(
        Arc::new(SystemPlatform { dir: dir.clone() }),
        Box::new(MemoryProtector),
        Options {
            fast: true,
            ..Options::default()
        },
        "test",
        |_| {},
    );
    let driver = driver.with_macos_importer(
        Importer::new(reader.clone())
            .with_timeout(Duration::from_secs(30))
            .with_log(sink),
    );
    let task = tokio::spawn(driver.run());

    wait_for(Duration::from_secs(2), || {
        matches!(handle.snapshot().pairing, PairingView::ImportOffer)
    })
    .await;
    handle.command(Command::ImportPairing).unwrap();
    tokio::time::timeout(Duration::from_secs(2), entered_rx)
        .await
        .unwrap()
        .unwrap();
    wait_for(Duration::from_secs(2), || {
        matches!(handle.snapshot().pairing, PairingView::Importing)
    })
    .await;

    handle.command(Command::SkipImport).unwrap();
    wait_for(Duration::from_secs(2), || {
        matches!(handle.snapshot().pairing, PairingView::Unpaired)
    })
    .await;
    assert_eq!(load_marker(&dir), Some(MarkerState::Declined));

    let probes = reader.probe_calls.load(Ordering::SeqCst);
    handle.command(Command::ImportPairing).unwrap();
    tokio::time::timeout(Duration::from_millis(300), handle.unsent())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(reader.probe_calls.load(Ordering::SeqCst), probes);

    handle
        .command(Command::SubmitLink(format!(
            "yorozu://pair?v=3&relay=ws://127.0.0.1:9&key={}&token=AAAA&room={}&secret=BBBB",
            b64([12; 32]),
            b64([20; 32]),
        )))
        .unwrap();
    handle.command(Command::Confirm).unwrap();
    tokio::time::timeout(Duration::from_millis(300), handle.unsent())
        .await
        .unwrap()
        .unwrap();
    assert!(matches!(
        handle.snapshot().pairing,
        PairingView::Confirming { .. }
    ));
    assert!(!dir.join("pairing.bin").exists());
    handle.command(Command::Cancel).unwrap();
    handle.unsent().await.unwrap();

    release_tx.send(()).unwrap();
    tokio::time::timeout(Duration::from_secs(2), worker_exited)
        .await
        .unwrap()
        .unwrap();
    handle.unsent().await.unwrap();
    assert!(matches!(handle.snapshot().pairing, PairingView::Unpaired));
    assert!(!dir.join("pairing.bin").exists());

    handle.command(Command::Quit).unwrap();
    task.await.unwrap();
    let _ = fs::remove_dir_all(dir);
}

struct AckOnThreadExit(Option<tokio::sync::oneshot::Sender<()>>);

impl Drop for AckOnThreadExit {
    fn drop(&mut self) {
        if let Some(ack) = self.0.take() {
            let _ = ack.send(());
        }
    }
}

thread_local! {
    static STALLED_WORKER_EXIT: std::cell::RefCell<Option<AckOnThreadExit>> =
        const { std::cell::RefCell::new(None) };
}

struct StalledWrap {
    dir: PathBuf,
    handle: Handle,
    task: tokio::task::JoinHandle<()>,
    release: mpsc::Sender<()>,
    worker_exited: tokio::sync::oneshot::Receiver<()>,
    room: String,
    imported_ed_priv: String,
}

async fn confirm_link_behind_stalled_destination_wrap() -> StalledWrap {
    struct Stall {
        entered: Mutex<Option<tokio::sync::oneshot::Sender<()>>>,
        exited: Mutex<Option<AckOnThreadExit>>,
        release: Mutex<mpsc::Receiver<()>>,
    }
    impl Protector for Stall {
        fn protect(&self, data: &[u8]) -> std::io::Result<Vec<u8>> {
            if let Some(entered) = self.entered.lock().unwrap().take() {
                let ack = self.exited.lock().unwrap().take();
                STALLED_WORKER_EXIT.with(|slot| *slot.borrow_mut() = ack);
                let _ = entered.send(());
                let _ = self
                    .release
                    .lock()
                    .unwrap()
                    .recv_timeout(Duration::from_secs(10));
            }
            Ok(data.to_vec())
        }
        fn unprotect(&self, data: &[u8]) -> std::io::Result<Vec<u8>> {
            Ok(data.to_vec())
        }
    }

    let dir = std::env::temp_dir().join(format!("yorozu-wrap-{}", uuid::Uuid::new_v4()));
    let keys = sample_keys(11);
    let valid = swift_pairing_json(
        &keys,
        "wss://relay.example.invalid",
        true,
        true,
        "",
        None,
        None,
    );
    let reader = FakeReader {
        probe_calls: 0.into(),
        silent_calls: 0.into(),
        interactive_calls: 0.into(),
        probe_fn: Box::new(|account| {
            if account == PAIRING_ACCOUNT {
                ProbeResult::Present
            } else {
                ProbeResult::Missing
            }
        }),
        silent_fn: Box::new(|_| ReadResult::InteractionNotAllowed),
        interactive_fn: Box::new(move |_| ReadResult::Found(KeychainBytes::new(valid.clone()))),
    };
    let (entered, started) = tokio::sync::oneshot::channel();
    let (release, wait) = mpsc::channel();
    let (exited, worker_exited) = tokio::sync::oneshot::channel();
    let protector = Stall {
        entered: Mutex::new(Some(entered)),
        exited: Mutex::new(Some(AckOnThreadExit(Some(exited)))),
        release: Mutex::new(wait),
    };
    let (handle, driver) = Driver::new(
        Arc::new(SystemPlatform { dir: dir.clone() }),
        Box::new(protector),
        Options::default(),
        "test",
        |_| {},
    );
    let importer = Importer::new(Arc::new(reader)).with_timeout(Duration::from_millis(200));
    let task = tokio::spawn(
        driver
            .with_locale(yorozu_core::i18n::Locale::En)
            .with_macos_importer(importer)
            .run(),
    );
    handle.command(Command::ImportPairing).unwrap();
    tokio::time::timeout(Duration::from_secs(1), started)
        .await
        .unwrap()
        .unwrap();
    tokio::time::timeout(Duration::from_millis(300), handle.unsent())
        .await
        .unwrap()
        .unwrap();
    wait_for(Duration::from_secs(1), || {
        matches!(handle.snapshot().pairing, PairingView::Unpaired)
    })
    .await;
    handle.unsent().await.unwrap();
    assert_eq!(
        handle.snapshot().notice.as_ref().map(|n| n.text.as_str()),
        Some("Timed out waiting for Keychain access. If a macOS Keychain dialog is still open, dismiss it before retrying the import or pairing as a new device.")
    );
    let room = b64([20; 32]);
    handle
        .command(Command::SubmitLink(format!(
            "yorozu://pair?v=3&relay=ws://127.0.0.1:9&key={}&token=AAAA&room={room}&secret=BBBB",
            b64([12; 32])
        )))
        .unwrap();
    handle.command(Command::Confirm).unwrap();
    tokio::time::timeout(Duration::from_millis(300), handle.unsent())
        .await
        .unwrap()
        .unwrap();
    StalledWrap {
        dir,
        handle,
        task,
        release,
        worker_exited,
        room,
        imported_ed_priv: b64(keys.ed_priv),
    }
}

fn busy_confirming(handle: &Handle) -> bool {
    let snapshot = handle.snapshot();
    matches!(snapshot.pairing, PairingView::Confirming { .. })
        && snapshot.notice.is_some_and(|n| n.text == NOTICE_BUSY)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn stalled_destination_protection_keeps_confirmed_link_retryable_without_the_worker() {
    let StalledWrap {
        dir,
        handle,
        task,
        release,
        ..
    } = confirm_link_behind_stalled_destination_wrap().await;
    assert!(busy_confirming(&handle));
    assert!(!dir.join("pairing.bin").exists());

    let seq = handle.snapshot().notice.unwrap().seq;
    handle.command(Command::Confirm).unwrap();
    tokio::time::timeout(Duration::from_millis(300), handle.unsent())
        .await
        .unwrap()
        .unwrap();
    assert!(busy_confirming(&handle));
    assert!(handle.snapshot().notice.unwrap().seq > seq);
    assert!(!dir.join("pairing.bin").exists());

    handle.command(Command::Cancel).unwrap();
    tokio::time::timeout(Duration::from_millis(300), handle.unsent())
        .await
        .unwrap()
        .unwrap();
    assert!(matches!(handle.snapshot().pairing, PairingView::Unpaired));
    assert!(!dir.join("pairing.bin").exists());
    assert_eq!(load_marker(&dir), None);

    handle.command(Command::Quit).unwrap();
    tokio::time::timeout(Duration::from_secs(1), task)
        .await
        .unwrap()
        .unwrap();
    release.send(()).unwrap();
    let _ = fs::remove_dir_all(dir);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn late_stalled_worker_completion_cannot_commit_create_or_leave_confirming() {
    let StalledWrap {
        dir,
        handle,
        task,
        release,
        worker_exited,
        room,
        imported_ed_priv,
    } = confirm_link_behind_stalled_destination_wrap().await;
    assert!(busy_confirming(&handle));
    let seq = handle.snapshot().notice.unwrap().seq;

    release.send(()).unwrap();
    worker_exited.await.unwrap();
    handle.unsent().await.unwrap();
    assert!(matches!(
        handle.snapshot().pairing,
        PairingView::Confirming { .. }
    ));
    assert_eq!(handle.snapshot().notice.unwrap().seq, seq);
    assert!(!dir.join("pairing.bin").exists());
    assert_eq!(load_marker(&dir), None);

    handle.command(Command::Confirm).unwrap();
    handle.unsent().await.unwrap();
    assert!(!matches!(
        handle.snapshot().pairing,
        PairingView::Confirming { .. } | PairingView::Unpaired
    ));
    let saved = fs::read(dir.join("pairing.bin")).unwrap();
    let store = FileStore::new(dir.clone(), Box::new(MemoryProtector));
    let Loaded::Pairing(record) = store.load() else {
        panic!("expected the confirmed link to be stored");
    };
    assert_eq!(record.room, room);
    assert_ne!(record.ed_priv, imported_ed_priv);
    handle.unsent().await.unwrap();
    assert_eq!(fs::read(dir.join("pairing.bin")).unwrap(), saved);
    assert_eq!(load_marker(&dir), None);

    handle.command(Command::Quit).unwrap();
    task.await.unwrap();
    fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn sentinel_secrets_never_leak_into_logs_debug_display_notices_snapshots_events_or_marker() {
    let dir = std::env::temp_dir().join(format!("yorozu-sentinel-{}", uuid::Uuid::new_v4()));
    let keys = sample_keys(0x81);
    let sentinel_token = "SENTINEL_TOKEN_1234567890abc";
    let sentinel_secret = "SENTINEL_SECRET_zyxwvut98765";
    let sentinel_broken = "SENTINEL_BROKEN_RAW_PAYLOAD";
    let ed_std = STANDARD.encode(keys.ed_priv);
    let x_std = STANDARD.encode(keys.x_priv);
    let ed_url = b64(keys.ed_priv);
    let x_url = b64(keys.x_priv);
    let sentinels = [
        sentinel_token,
        sentinel_secret,
        sentinel_broken,
        ed_std.as_str(),
        x_std.as_str(),
        ed_url.as_str(),
        x_url.as_str(),
    ];

    let assert_clean = |label: &str, text: &str| {
        for sentinel in sentinels {
            assert!(
                !text.contains(sentinel),
                "sentinel leaked in {label}: {text}"
            );
        }
    };

    let valid = swift_pairing_json(
        &keys,
        "wss://relay.example.invalid",
        false,
        true,
        sentinel_token,
        Some(sentinel_secret),
        Some(true),
    );
    let kb_valid = KeychainBytes::new(valid.clone());
    let imported = parse_swift_pairing(&kb_valid).unwrap();
    assert_clean("KeychainBytes Debug", &format!("{kb_valid:?}"));
    assert_clean("ImportedPairing Debug", &format!("{imported:?}"));
    assert_clean(
        "ReadResult Debug",
        &format!("{:?}", ReadResult::Found(KeychainBytes::new(valid.clone()))),
    );
    assert_clean(
        "QuietOutcome Debug",
        &format!("{:?}", QuietOutcome::Ready(imported.clone())),
    );
    assert_clean(
        "InteractiveOutcome Debug",
        &format!("{:?}", InteractiveOutcome::Ready(imported)),
    );

    let broken = KeychainBytes::new(format!("{{\"secret\":\"{sentinel_broken}").into_bytes());
    let broken_err = parse_swift_pairing(&broken).unwrap_err();
    assert_clean("Outcome Display", &format!("{broken_err}"));
    assert_clean("Outcome Debug", &format!("{broken_err:?}"));
    assert_clean("log line", &format_log_line(broken_err, Some(-25293)));

    let (logs, sink) = log_collector();
    let notifications = Arc::new(Mutex::new(Vec::<String>::new()));
    let notify_sink = notifications.clone();

    let broken_for_reader = format!("{{\"secret\":\"{sentinel_broken}").into_bytes();
    let bad_reader = Arc::new(FakeReader {
        probe_calls: AtomicUsize::new(0),
        silent_calls: AtomicUsize::new(0),
        interactive_calls: AtomicUsize::new(0),
        probe_fn: Box::new(|account| {
            if account == PAIRING_ACCOUNT {
                ProbeResult::Present
            } else {
                ProbeResult::Missing
            }
        }),
        silent_fn: Box::new(move |_| {
            ReadResult::Found(KeychainBytes::new(broken_for_reader.clone()))
        }),
        interactive_fn: Box::new(|_| ReadResult::Missing),
    });

    let (handle_bad, driver_bad) = Driver::new(
        Arc::new(SystemPlatform { dir: dir.clone() }),
        Box::new(MemoryProtector),
        Options {
            fast: true,
            ..Options::default()
        },
        "test",
        move |event: Notification| {
            notify_sink.lock().unwrap().push(format!("{event:?}"));
        },
    );
    let driver_bad =
        driver_bad.with_macos_importer(Importer::new(bad_reader).with_log(sink.clone()));
    let task_bad = tokio::spawn(driver_bad.run());
    let _ = handle_bad.unsent().await;
    let snap_bad = handle_bad.snapshot();
    assert_clean(
        "bad snapshot json",
        &serde_json::to_string(&snap_bad).unwrap(),
    );
    assert_clean("bad snapshot debug", &format!("{snap_bad:?}"));
    handle_bad.command(Command::Quit).unwrap();
    task_bad.await.unwrap();

    let good_bytes = valid.clone();
    let notify_sink2 = notifications.clone();
    let good_reader = Arc::new(FakeReader {
        probe_calls: AtomicUsize::new(0),
        silent_calls: AtomicUsize::new(0),
        interactive_calls: AtomicUsize::new(0),
        probe_fn: Box::new(|account| {
            if account == PAIRING_ACCOUNT {
                ProbeResult::Present
            } else {
                ProbeResult::Missing
            }
        }),
        silent_fn: Box::new(|_| ReadResult::InteractionNotAllowed),
        interactive_fn: Box::new(move |_| {
            ReadResult::Found(KeychainBytes::new(good_bytes.clone()))
        }),
    });
    let (handle_good, driver_good) = Driver::new(
        Arc::new(SystemPlatform { dir: dir.clone() }),
        Box::new(MemoryProtector),
        Options {
            fast: true,
            ..Options::default()
        },
        "test",
        move |event: Notification| {
            notify_sink2.lock().unwrap().push(format!("{event:?}"));
        },
    );
    let driver_good = driver_good.with_macos_importer(Importer::new(good_reader).with_log(sink));
    let task_good = tokio::spawn(driver_good.run());

    wait_for(Duration::from_secs(2), || {
        matches!(handle_good.snapshot().pairing, PairingView::ImportOffer)
    })
    .await;
    let snap_offer = handle_good.snapshot();
    assert_clean(
        "offer snapshot",
        &serde_json::to_string(&snap_offer).unwrap(),
    );

    handle_good.command(Command::ImportPairing).unwrap();
    wait_for(Duration::from_secs(2), || {
        matches!(handle_good.snapshot().pairing, PairingView::Pairing)
    })
    .await;
    let snap_imported = handle_good.snapshot();
    assert_clean(
        "imported snapshot json",
        &serde_json::to_string(&snap_imported).unwrap(),
    );
    assert_clean("imported snapshot debug", &format!("{snap_imported:?}"));
    if let Some(notice) = &snap_imported.notice {
        assert_clean("notice text", &notice.text);
    }

    let marker_text = fs::read_to_string(dir.join(MARKER_FILE)).unwrap();
    assert_clean("import.json", &marker_text);
    let marker: ImportMarker = serde_json::from_str(&marker_text).unwrap();
    assert_eq!(marker.state, MarkerState::Imported);

    for line in logs.lock().unwrap().iter() {
        assert_clean("captured log line", line);
    }
    for ev in notifications.lock().unwrap().iter() {
        assert_clean("driver notification", ev);
    }

    handle_good.command(Command::Quit).unwrap();
    task_good.await.unwrap();
    let _ = fs::remove_dir_all(dir);
}

#[tokio::test]
async fn close_4102_on_live_session_stops_reconnect_and_retry_reconnects() {
    let swift_kc = ThrowawaySwiftKeychain::new();
    let keys = sample_keys(0x91);
    let host = FakeRelayHost::start(&keys).await;

    let item_bytes = swift_pairing_json(&keys, &host.relay_url, true, true, "", None, None);
    swift_kc.set_item(PAIRING_ACCOUNT, &item_bytes);

    let (handle, driver) = Driver::new(
        Arc::new(SystemPlatform {
            dir: swift_kc.dir.clone(),
        }),
        Box::new(MemoryProtector),
        Options {
            fast: true,
            ..Options::default()
        },
        "test",
        |_| {},
    );
    let driver = driver.with_macos_importer(Importer::new(swift_kc.reader()));
    let task = tokio::spawn(driver.run());

    wait_for(Duration::from_secs(5), || {
        let snap = handle.snapshot();
        matches!(snap.pairing, PairingView::Paired) && snap.status.is_none()
    })
    .await;
    assert_eq!(host.connections.load(Ordering::SeqCst), 1);

    host.close_4102_tx.send(()).unwrap();
    wait_for(Duration::from_secs(3), || handle.snapshot().replaced).await;
    let snap = handle.snapshot();
    assert!(matches!(snap.pairing, PairingView::Paired));
    assert_eq!(snap.status.as_deref(), Some(yorozu_core::pairing::S14));

    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(
        host.connections.load(Ordering::SeqCst),
        1,
        "4102 must stop automatic reconnection"
    );

    handle.command(Command::Retry).unwrap();
    wait_for(Duration::from_secs(5), || {
        let snap = handle.snapshot();
        !snap.replaced && snap.status.is_none()
    })
    .await;
    assert_eq!(host.connections.load(Ordering::SeqCst), 2);

    handle.command(Command::Quit).unwrap();
    task.await.unwrap();
}

#[test]
fn default_stderr_log_never_leaks_sentinels() {
    let sentinel_token = "SENTINEL_STDERR_TOKEN_123456";
    let sentinel_secret = "SENTINEL_STDERR_SECRET_65432";
    let sentinel_raw = "SENTINEL_STDERR_BROKEN_JSON";
    if std::env::var("YOROZU_STDERR_CHILD").as_deref() == Ok("1") {
        let keys = sample_keys(0xA1);
        let valid = swift_pairing_json(
            &keys,
            "wss://relay.example.invalid",
            true,
            true,
            sentinel_token,
            Some(sentinel_secret),
            Some(true),
        );
        let bad =
            format!("{{\"token\":\"{sentinel_token}\",\"secret\":\"{sentinel_raw}").into_bytes();
        let reader_bad = Arc::new(FakeReader {
            probe_calls: AtomicUsize::new(0),
            silent_calls: AtomicUsize::new(0),
            interactive_calls: AtomicUsize::new(0),
            probe_fn: Box::new(|account| {
                if account == PAIRING_ACCOUNT {
                    ProbeResult::Present
                } else {
                    ProbeResult::Missing
                }
            }),
            silent_fn: Box::new(move |_| ReadResult::Found(KeychainBytes::new(bad.clone()))),
            interactive_fn: Box::new(|_| ReadResult::Denied(ERR_SEC_USER_CANCELED)),
        });
        let importer_bad = Importer::new(reader_bad);
        assert!(matches!(
            importer_bad.quiet_check(),
            QuietOutcome::Unavailable
        ));
        assert!(matches!(
            importer_bad.read_interactive(),
            InteractiveOutcome::Denied
        ));

        let reader_ok = Arc::new(FakeReader {
            probe_calls: AtomicUsize::new(0),
            silent_calls: AtomicUsize::new(0),
            interactive_calls: AtomicUsize::new(0),
            probe_fn: Box::new(|account| {
                if account == PAIRING_ACCOUNT {
                    ProbeResult::Present
                } else {
                    ProbeResult::Missing
                }
            }),
            silent_fn: Box::new(|_| ReadResult::InteractionNotAllowed),
            interactive_fn: Box::new(move |_| ReadResult::Found(KeychainBytes::new(valid.clone()))),
        });
        let importer_ok = Importer::new(reader_ok);
        assert!(matches!(
            importer_ok.quiet_check(),
            QuietOutcome::NeedsInteraction
        ));
        assert!(matches!(
            importer_ok.read_interactive(),
            InteractiveOutcome::Ready(_)
        ));
        return;
    }

    let exe = std::env::current_exe().unwrap();
    let output = std::process::Command::new(exe)
        .arg("--exact")
        .arg("default_stderr_log_never_leaks_sentinels")
        .arg("--nocapture")
        .env("YOROZU_STDERR_CHILD", "1")
        .output()
        .unwrap();
    assert!(output.status.success(), "child test failed");
    let stderr = String::from_utf8_lossy(&output.stderr);
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        stderr.contains("macos_pairing_import outcome=malformed"),
        "expected malformed log on stderr, got: {stderr}"
    );
    assert!(
        stderr.contains("macos_pairing_import outcome=declined osstatus=-128"),
        "expected declined log on stderr, got: {stderr}"
    );
    assert!(
        stderr.contains("macos_pairing_import outcome=needs_interaction osstatus=-25308"),
        "expected needs_interaction log on stderr, got: {stderr}"
    );
    for needle in [sentinel_token, sentinel_secret, sentinel_raw] {
        assert!(
            !stderr.contains(needle),
            "sentinel leaked to stderr: {stderr}"
        );
        assert!(
            !stdout.contains(needle),
            "sentinel leaked to stdout: {stdout}"
        );
    }
}

use yorozu_core::import_macos::{
    fingerprint, load_marker_record, save_marker_record, NOTICE_FORGOTTEN, NOTICE_REVOKED,
};

fn expected_fp(keys: &Keys) -> String {
    Sha256::digest(wire::signing_public(&keys.ed_priv))[..8]
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

fn tombstone(state: MarkerState, keys: &Keys) -> ImportMarker {
    ImportMarker {
        state,
        fp: Some(expected_fp(keys)),
    }
}

fn present_only_pairing(account: &str) -> ProbeResult {
    if account == PAIRING_ACCOUNT {
        ProbeResult::Present
    } else {
        ProbeResult::Missing
    }
}

struct Launched {
    handle: Handle,
    task: tokio::task::JoinHandle<()>,
    states: tokio::sync::mpsc::UnboundedReceiver<&'static str>,
    logs: Arc<Mutex<Vec<String>>>,
}

impl Launched {
    fn start(
        dir: &std::path::Path,
        reader: Arc<dyn KeychainReader>,
        protector: Box<dyn Protector>,
    ) -> Self {
        let (logs, sink) = log_collector();
        let (tx, states) = tokio::sync::mpsc::unbounded_channel();
        let (handle, driver) = Driver::new(
            Arc::new(SystemPlatform {
                dir: dir.to_path_buf(),
            }),
            protector,
            Options {
                fast: true,
                ..Options::default()
            },
            "test",
            move |n| {
                if let Notification::Pairing(state) = n {
                    let _ = tx.send(state);
                }
            },
        );
        let driver = driver.with_macos_importer(Importer::new(reader).with_log(sink));
        let task = tokio::spawn(driver.run());
        Self {
            handle,
            task,
            states,
            logs,
        }
    }

    async fn reaches(&mut self, state: &str) {
        tokio::time::timeout(Duration::from_secs(10), async {
            while let Some(seen) = self.states.recv().await {
                if seen == state {
                    return;
                }
            }
            panic!("driver stopped before reaching {state}");
        })
        .await
        .unwrap_or_else(|_| panic!("pairing state {state} not reached"));
        self.handle.unsent().await.unwrap();
    }

    async fn settled(&self) -> yorozu_core::Snapshot {
        self.handle.unsent().await.unwrap();
        self.handle.snapshot()
    }

    async fn quit(self) {
        self.handle.command(Command::Quit).unwrap();
        self.task.await.unwrap();
    }
}

struct RevokingRelay {
    relay_url: String,
    joins: Arc<AtomicUsize>,
    task: tokio::task::JoinHandle<()>,
}

impl RevokingRelay {
    async fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let relay_url = format!("ws://127.0.0.1:{}", listener.local_addr().unwrap().port());
        let joins = Arc::new(AtomicUsize::new(0));
        let counter = joins.clone();
        let task = tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let Ok(mut ws) = accept_async(stream).await else {
                    continue;
                };
                let _ = ws
                    .send(Message::Text(
                        json!({"type": "nonce", "nonce": "revoking-nonce"})
                            .to_string()
                            .into(),
                    ))
                    .await;
                let Some(Ok(Message::Text(join))) = ws.next().await else {
                    continue;
                };
                let join: Value = serde_json::from_str(&join).unwrap();
                assert_eq!(join["type"], "join");
                assert!(join.get("token").is_none());
                counter.fetch_add(1, Ordering::SeqCst);
                let _ = ws
                    .close(Some(CloseFrame {
                        code: CloseCode::from(4001),
                        reason: "revoked".into(),
                    }))
                    .await;
            }
        });
        Self {
            relay_url,
            joins,
            task,
        }
    }
}

impl Drop for RevokingRelay {
    fn drop(&mut self) {
        self.task.abort();
    }
}

#[test]
fn marker_fingerprint_is_first_eight_sha256_bytes_of_signing_public_key_in_hex() {
    let keys = sample_keys(0xB1);
    let item = swift_pairing_json(
        &keys,
        "wss://relay.example.invalid",
        true,
        true,
        "",
        None,
        None,
    );
    let imported = parse_swift_pairing(&KeychainBytes::new(item)).unwrap();
    let fp = fingerprint(imported.as_pairing()).unwrap();
    assert_eq!(fp, expected_fp(&keys));
    assert_eq!(fp.len(), 16);
    let dir = std::env::temp_dir().join(format!("yorozu-marker-{}", uuid::Uuid::new_v4()));
    for (state, name) in [
        (MarkerState::Revoked, "revoked"),
        (MarkerState::Forgotten, "forgotten"),
    ] {
        let marker = tombstone(state, &keys);
        save_marker_record(&dir, &marker).unwrap();
        assert_eq!(
            fs::read_to_string(dir.join(MARKER_FILE)).unwrap(),
            format!(r#"{{"state":"{name}","fp":"{fp}"}}"#)
        );
        assert_eq!(load_marker_record(&dir), Some(marker.clone()));
        assert!(marker.tombstones(&fp));
        assert!(!marker.tombstones(&expected_fp(&sample_keys(0xB5))));
    }
    assert!(!ImportMarker {
        state: MarkerState::Imported,
        fp: Some(fp.clone()),
    }
    .tombstones(&fp));
    let _ = fs::remove_dir_all(dir);
}

#[tokio::test]
async fn forget_writes_marker_keeps_swift_item_and_relaunch_does_not_reimport_same_fingerprint() {
    let swift_kc = ThrowawaySwiftKeychain::new();
    let keys = sample_keys(0xC1);
    let host = FakeRelayHost::start(&keys).await;
    let item = swift_pairing_json(&keys, &host.relay_url, true, true, "", None, None);
    swift_kc.set_item(PAIRING_ACCOUNT, &item);
    let before = swift_kc.snapshot_digest(PAIRING_ACCOUNT);
    let dir = swift_kc.dir.clone();

    let mut first = Launched::start(&dir, swift_kc.reader(), Box::new(MemoryProtector));
    first.reaches("Paired").await;
    assert!(first.handle.snapshot().imported_pairing);
    assert_eq!(
        load_marker_record(&dir),
        Some(ImportMarker {
            state: MarkerState::Imported,
            fp: Some(expected_fp(&keys)),
        })
    );

    first.handle.command(Command::Forget).unwrap();
    first.reaches("Unpaired").await;
    let snap = first.handle.snapshot();
    assert!(matches!(snap.pairing, PairingView::Unpaired));
    assert!(!snap.imported_pairing);
    assert_eq!(snap.notice.unwrap().text, NOTICE_FORGOTTEN);
    assert!(!dir.join("pairing.bin").exists());
    assert_eq!(
        load_marker_record(&dir),
        Some(tombstone(MarkerState::Forgotten, &keys))
    );
    first.quit().await;
    assert_eq!(before, swift_kc.snapshot_digest(PAIRING_ACCOUNT));

    let mut second = Launched::start(&dir, swift_kc.reader(), Box::new(MemoryProtector));
    let snap = second.settled().await;
    assert!(matches!(snap.pairing, PairingView::Unpaired));
    assert!(snap.can_import_mac_pairing);
    assert!(!dir.join("pairing.bin").exists());
    assert_eq!(
        load_marker_record(&dir),
        Some(tombstone(MarkerState::Forgotten, &keys))
    );
    assert_eq!(
        second.logs.lock().unwrap().as_slice(),
        &["macos_pairing_import outcome=tombstoned"]
    );
    assert_eq!(before, swift_kc.snapshot_digest(PAIRING_ACCOUNT));

    second.handle.command(Command::ImportPairing).unwrap();
    second.reaches("Paired").await;
    assert_eq!(load_marker(&dir), Some(MarkerState::Imported));
    second.quit().await;
    assert_eq!(before, swift_kc.snapshot_digest(PAIRING_ACCOUNT));
}

#[tokio::test]
async fn pair_again_writes_marker_keeps_swift_item_and_relaunch_does_not_reimport_same_fingerprint()
{
    struct Locked;
    impl Protector for Locked {
        fn protect(&self, data: &[u8]) -> std::io::Result<Vec<u8>> {
            Ok(data.to_vec())
        }
        fn unprotect(&self, _: &[u8]) -> std::io::Result<Vec<u8>> {
            Err(std::io::Error::other("locked"))
        }
    }
    let swift_kc = ThrowawaySwiftKeychain::new();
    let keys = sample_keys(0xC5);
    let host = FakeRelayHost::start(&keys).await;
    let item = swift_pairing_json(&keys, &host.relay_url, true, true, "", None, None);
    swift_kc.set_item(PAIRING_ACCOUNT, &item);
    let before = swift_kc.snapshot_digest(PAIRING_ACCOUNT);
    let dir = swift_kc.dir.clone();

    let mut first = Launched::start(&dir, swift_kc.reader(), Box::new(MemoryProtector));
    first.reaches("Paired").await;
    first.quit().await;

    let mut second = Launched::start(&dir, swift_kc.reader(), Box::new(Locked));
    second.reaches("Removed").await;
    second.handle.command(Command::PairAgain).unwrap();
    second.reaches("Unpaired").await;
    assert!(!dir.join("pairing.bin").exists());
    assert_eq!(
        load_marker_record(&dir),
        Some(tombstone(MarkerState::Forgotten, &keys))
    );
    second.quit().await;

    let third = Launched::start(&dir, swift_kc.reader(), Box::new(MemoryProtector));
    let snap = third.settled().await;
    assert!(matches!(snap.pairing, PairingView::Unpaired));
    assert!(!dir.join("pairing.bin").exists());
    assert_eq!(
        third.logs.lock().unwrap().as_slice(),
        &["macos_pairing_import outcome=tombstoned"]
    );
    third.quit().await;
    assert_eq!(before, swift_kc.snapshot_digest(PAIRING_ACCOUNT));
}

#[tokio::test]
async fn revoked_on_first_connect_wipes_copy_writes_tombstone_shows_new_device_screen_and_stays_out(
) {
    let swift_kc = ThrowawaySwiftKeychain::new();
    let keys = sample_keys(0xD1);
    let relay = RevokingRelay::start().await;
    let item = swift_pairing_json(&keys, &relay.relay_url, true, true, "", None, None);
    swift_kc.set_item(PAIRING_ACCOUNT, &item);
    let before = swift_kc.snapshot_digest(PAIRING_ACCOUNT);
    let dir = swift_kc.dir.clone();

    let mut first = Launched::start(&dir, swift_kc.reader(), Box::new(MemoryProtector));
    first.reaches("Paired").await;
    first.reaches("Unpaired").await;
    let snap = first.handle.snapshot();
    assert!(matches!(snap.pairing, PairingView::Unpaired));
    assert!(snap.can_import_mac_pairing);
    assert!(!snap.imported_pairing);
    assert_eq!(snap.notice.unwrap().text, NOTICE_REVOKED);
    assert!(!dir.join("pairing.bin").exists());
    assert_eq!(
        load_marker_record(&dir),
        Some(tombstone(MarkerState::Revoked, &keys))
    );
    assert_eq!(relay.joins.load(Ordering::SeqCst), 1);
    first.quit().await;
    assert_eq!(before, swift_kc.snapshot_digest(PAIRING_ACCOUNT));

    let second = Launched::start(&dir, swift_kc.reader(), Box::new(MemoryProtector));
    let snap = second.settled().await;
    assert!(matches!(snap.pairing, PairingView::Unpaired));
    assert!(!dir.join("pairing.bin").exists());
    assert_eq!(
        load_marker_record(&dir),
        Some(tombstone(MarkerState::Revoked, &keys))
    );
    assert_eq!(
        second.logs.lock().unwrap().as_slice(),
        &["macos_pairing_import outcome=tombstoned"]
    );
    assert_eq!(relay.joins.load(Ordering::SeqCst), 1);
    second.quit().await;
    assert_eq!(before, swift_kc.snapshot_digest(PAIRING_ACCOUNT));
}

#[tokio::test]
async fn tombstone_blocks_only_its_own_fingerprint_so_a_repaired_swift_app_imports_again() {
    let dir = std::env::temp_dir().join(format!("yorozu-repaired-{}", uuid::Uuid::new_v4()));
    let old = sample_keys(0xE1);
    let new = sample_keys(0xE5);
    save_marker_record(&dir, &tombstone(MarkerState::Revoked, &old)).unwrap();
    let item = swift_pairing_json(
        &new,
        "wss://relay.example.invalid",
        true,
        true,
        "",
        None,
        None,
    );
    let reader = Arc::new(FakeReader {
        probe_calls: AtomicUsize::new(0),
        silent_calls: AtomicUsize::new(0),
        interactive_calls: AtomicUsize::new(0),
        probe_fn: Box::new(present_only_pairing),
        silent_fn: Box::new(move |_| ReadResult::Found(KeychainBytes::new(item.clone()))),
        interactive_fn: Box::new(|_| ReadResult::Missing),
    });
    let mut launched = Launched::start(&dir, reader, Box::new(MemoryProtector));
    launched.reaches("Paired").await;
    assert_eq!(
        load_marker_record(&dir),
        Some(ImportMarker {
            state: MarkerState::Imported,
            fp: Some(expected_fp(&new)),
        })
    );
    launched.quit().await;
    let _ = fs::remove_dir_all(dir);
}

#[tokio::test]
async fn tombstone_suppresses_the_launch_offer_and_survives_skip_and_denial() {
    let dir = std::env::temp_dir().join(format!("yorozu-quiet-{}", uuid::Uuid::new_v4()));
    let keys = sample_keys(0xF1);
    let marker = tombstone(MarkerState::Revoked, &keys);
    save_marker_record(&dir, &marker).unwrap();
    let reader = Arc::new(FakeReader {
        probe_calls: AtomicUsize::new(0),
        silent_calls: AtomicUsize::new(0),
        interactive_calls: AtomicUsize::new(0),
        probe_fn: Box::new(present_only_pairing),
        silent_fn: Box::new(|_| ReadResult::InteractionNotAllowed),
        interactive_fn: Box::new(|_| ReadResult::Denied(ERR_SEC_USER_CANCELED)),
    });
    let mut launched = Launched::start(&dir, reader.clone(), Box::new(MemoryProtector));
    let snap = launched.settled().await;
    assert!(matches!(snap.pairing, PairingView::Unpaired));
    assert_eq!(reader.interactive_calls.load(Ordering::SeqCst), 0);

    launched.handle.command(Command::ImportPairing).unwrap();
    launched.reaches("ImportOffer").await;
    launched.handle.command(Command::SkipImport).unwrap();
    launched.reaches("Unpaired").await;
    assert_eq!(load_marker_record(&dir), Some(marker.clone()));

    launched.handle.command(Command::ImportPairing).unwrap();
    launched.reaches("ImportOffer").await;
    launched.handle.command(Command::ImportPairing).unwrap();
    launched.reaches("Importing").await;
    launched.reaches("Unpaired").await;
    assert_eq!(reader.interactive_calls.load(Ordering::SeqCst), 1);
    assert_eq!(load_marker_record(&dir), Some(marker));
    launched.quit().await;
    let _ = fs::remove_dir_all(dir);
}

#[test]
fn integration_constructor_refuses_a_non_test_service() {
    assert!(
        std::panic::catch_unwind(|| MacKeychainReader::new("synthetic.non-test-service")).is_err()
    );
    let _ = MacKeychainReader::new(format!("{TEST_SERVICE_PREFIX}{}", uuid::Uuid::new_v4()));
}
