#![cfg(target_os = "macos")]

use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs,
    os::unix::fs::{symlink, MetadataExt, PermissionsExt},
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::{accept_async, tungstenite::Message, WebSocketStream};
use yorozu_core::{
    direct::sign_probe,
    driver::{Command, Driver, Handle, Notification, Options},
    events::{Envelope, PeerInfo},
    frame::{b64, Frame},
    i18n::{lookup, Locale},
    local_pair::{
        find, read_file, read_file_as, urls, Failure, FileFailure, MAX_FILE_BYTES, NOTICE_FILE,
        NOTICE_HOST_FAILED, NOTICE_NOT_FOUND, TIMEOUT,
    },
    platform::SystemPlatform,
    store::{FileStore, Loaded, Protector},
    wire::{sign, signing_public, static_public, Session},
    PairingView,
};

struct PlainProtector;

impl Protector for PlainProtector {
    fn protect(&self, data: &[u8]) -> std::io::Result<Vec<u8>> {
        Ok(data.to_vec())
    }
    fn unprotect(&self, data: &[u8]) -> std::io::Result<Vec<u8>> {
        Ok(data.to_vec())
    }
}

const HOST_ED: [u8; 32] = [0x61; 32];
const HOST_X: [u8; 32] = [0x62; 32];

fn room() -> String {
    b64(Sha256::digest(signing_public(&HOST_ED)))
}

fn link_for(room: &str) -> String {
    format!(
        "yorozu://pair?v=3&relay=ws://127.0.0.1:1&key={}&room={room}&token=AQ&secret=Ag\n",
        b64(static_public(&HOST_X))
    )
}

struct Scratch(PathBuf);

impl Scratch {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(format!("yorozu-local-pair-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }

    fn file(&self, name: &str, contents: &[u8], mode: u32) -> String {
        let path = self.0.join(name);
        fs::write(&path, contents).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(mode)).unwrap();
        path.to_str().unwrap().to_owned()
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn private_file_with_a_matching_link_is_accepted() {
    let scratch = Scratch::new();
    let room = room();
    let path = scratch.file("ok", link_for(&room).as_bytes(), 0o600);
    let link = read_file(&path, &room).unwrap();
    assert_eq!(link.room, room);
    assert_eq!(link.host_key, static_public(&HOST_X));
    assert_eq!(link.secret, "Ag");
}

#[test]
fn file_checks_enforce_absolute_path_regular_file_owner_mode_and_size() {
    let scratch = Scratch::new();
    let room = room();
    let good = link_for(&room);
    let private = scratch.file("private", good.as_bytes(), 0o600);
    let uid = fs::metadata(&private).unwrap().uid();

    assert_eq!(
        read_file("relative/local-pairing", &room),
        Err(FileFailure::NotAbsolute)
    );
    assert_eq!(
        read_file(scratch.0.join("missing").to_str().unwrap(), &room),
        Err(FileFailure::Unreadable)
    );

    let linked = scratch.0.join("linked");
    symlink(&private, &linked).unwrap();
    assert_eq!(
        read_file(linked.to_str().unwrap(), &room),
        Err(FileFailure::NotPrivate)
    );
    assert_eq!(
        read_file(scratch.0.to_str().unwrap(), &room),
        Err(FileFailure::NotPrivate)
    );

    for mode in [0o640, 0o604, 0o620, 0o602, 0o610, 0o601, 0o644, 0o666] {
        let path = scratch.file(&format!("mode-{mode:o}"), good.as_bytes(), mode);
        assert_eq!(
            read_file(&path, &room),
            Err(FileFailure::NotPrivate),
            "mode {mode:o}"
        );
    }

    assert!(read_file_as(&private, &room, uid).is_ok());
    assert_eq!(
        read_file_as(&private, &room, uid.wrapping_add(1)),
        Err(FileFailure::NotPrivate)
    );

    let padded = |len: usize| {
        let mut bytes = good.trim_end().as_bytes().to_vec();
        bytes.resize(len, b' ');
        bytes
    };
    let limit = MAX_FILE_BYTES as usize;
    assert_eq!(limit, 4096);
    let at_limit = scratch.file("at-limit", &padded(limit), 0o600);
    assert!(read_file(&at_limit, &room).is_ok());
    let over = scratch.file("over", &padded(limit + 1), 0o600);
    assert_eq!(read_file(&over, &room), Err(FileFailure::TooLarge));
}

#[test]
fn file_contents_must_be_a_v3_link_with_a_secret_for_the_probed_room() {
    let scratch = Scratch::new();
    let room = room();
    let key = b64(static_public(&HOST_X));
    let cases: [(&str, Vec<u8>); 6] = [
        ("empty", Vec::new()),
        ("binary", vec![0xff, 0xfe, 0xfd]),
        ("text", b"not a link".to_vec()),
        (
            "v2",
            format!("yorozu://pair?v=2&relay=wss://relay.example.invalid&key={key}&room={room}&token=AQ&secret=Ag").into_bytes(),
        ),
        (
            "unversioned",
            format!("yorozu://pair?relay=wss://relay.example.invalid&key={key}&room={room}&token=AQ&secret=Ag").into_bytes(),
        ),
        (
            "no-secret",
            format!("yorozu://pair?v=3&relay=wss://relay.example.invalid&key={key}&room={room}&token=AQ").into_bytes(),
        ),
    ];
    for (name, contents) in cases {
        let path = scratch.file(name, &contents, 0o600);
        assert_eq!(
            read_file(&path, &room),
            Err(FileFailure::Malformed),
            "case {name}"
        );
    }
    let other = b64([0x77; 32]);
    let path = scratch.file("other-room", link_for(&other).as_bytes(), 0o600);
    assert_eq!(read_file(&path, &room), Err(FileFailure::WrongHost));
}

type Socket = WebSocketStream<TcpStream>;

async fn next_json(ws: &mut Socket) -> Value {
    serde_json::from_str(&ws.next().await.unwrap().unwrap().into_text().unwrap()).unwrap()
}

async fn send_json(ws: &mut Socket, value: Value) {
    ws.send(Message::Text(value.to_string().into()))
        .await
        .unwrap();
}

async fn answer_probe(ws: &mut Socket, signer: &[u8; 32]) {
    let probe = next_json(ws).await;
    assert_eq!(probe["type"], "probe");
    let nonce = probe["nonce"].as_str().unwrap();
    send_json(
        ws,
        json!({
            "type": "probe",
            "pubkey": b64(signing_public(&HOST_ED)),
            "sig": sign_probe(signer, &room(), nonce),
        }),
    )
    .await;
}

async fn answer_local_pair(ws: &mut Socket, reply: Value) {
    answer_probe(ws, &HOST_ED).await;
    assert_eq!(next_json(ws).await, json!({"type": "local_pair"}));
    send_json(ws, reply).await;
    let _ = ws.close(None).await;
}

async fn listen() -> (TcpListener, u16) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    (listener, port)
}

async fn accept(listener: &TcpListener) -> Socket {
    accept_async(listener.accept().await.unwrap().0)
        .await
        .unwrap()
}

fn platform(dir: &Path) -> Arc<SystemPlatform> {
    Arc::new(SystemPlatform {
        dir: dir.to_path_buf(),
    })
}

#[test]
fn only_loopback_urls_are_asked() {
    assert_eq!(
        urls(8738),
        [
            "ws://127.0.0.1:8738".to_owned(),
            "ws://[::1]:8738".to_owned()
        ]
    );
    assert_eq!(TIMEOUT, Duration::from_secs(5));
}

#[tokio::test]
async fn find_verifies_the_probe_before_asking_and_takes_only_an_absolute_path() {
    let scratch = Scratch::new();

    let (listener, port) = listen().await;
    let server = tokio::spawn(async move {
        let mut ws = accept(&listener).await;
        answer_local_pair(
            &mut ws,
            json!({"type": "local_pair", "path": "/tmp/yorozu/local-pairing"}),
        )
        .await;
    });
    let found = find(port, TIMEOUT, platform(&scratch.0)).await.unwrap();
    assert_eq!(found.path, "/tmp/yorozu/local-pairing");
    assert_eq!(found.room, room());
    assert_eq!(found.url, format!("ws://127.0.0.1:{port}"));
    server.await.unwrap();

    for reply in [
        json!({"type": "local_pair", "error": "the host could not make a pairing code"}),
        json!({"type": "local_pair", "path": "relative/local-pairing"}),
    ] {
        let (listener, port) = listen().await;
        let server = tokio::spawn(async move {
            let mut ws = accept(&listener).await;
            answer_local_pair(&mut ws, reply).await;
        });
        assert_eq!(
            find(port, TIMEOUT, platform(&scratch.0)).await,
            Err(Failure::HostFailed)
        );
        server.await.unwrap();
    }

    let (listener, port) = listen().await;
    let server = tokio::spawn(async move {
        let mut ws = accept(&listener).await;
        answer_probe(&mut ws, &[0x63; 32]).await;
        assert!(
            !matches!(ws.next().await, Some(Ok(Message::Text(_)))),
            "local_pair must not be sent after a forged probe answer"
        );
    });
    assert_eq!(
        find(port, TIMEOUT, platform(&scratch.0)).await,
        Err(Failure::NotFound)
    );
    server.await.unwrap();

    let (listener, port) = listen().await;
    drop(listener);
    assert_eq!(
        find(port, TIMEOUT, platform(&scratch.0)).await,
        Err(Failure::NotFound)
    );
}

struct Client {
    handle: Handle,
    task: tokio::task::JoinHandle<()>,
    events: tokio::sync::mpsc::UnboundedReceiver<Notification>,
}

impl Client {
    fn start(dir: &Path, port: u16) -> Self {
        Self::start_with(dir, port, true)
    }

    fn start_with(dir: &Path, port: u16, direct_enabled: bool) -> Self {
        Self::start_in(dir, port, direct_enabled, Locale::En)
    }

    fn start_in(dir: &Path, port: u16, direct_enabled: bool, locale: Locale) -> Self {
        let (tx, events) = tokio::sync::mpsc::unbounded_channel();
        let (handle, driver) = Driver::new(
            platform(dir),
            Box::new(PlainProtector),
            Options {
                fast: true,
                direct_enabled,
            },
            "test",
            move |n| {
                let _ = tx.send(n);
            },
        );
        let task = tokio::spawn(driver.with_local_pair_port(port).with_locale(locale).run());
        Self {
            handle,
            task,
            events,
        }
    }

    async fn until(&mut self, what: &str, wanted: impl Fn(&Notification) -> bool) {
        tokio::time::timeout(Duration::from_secs(10), async {
            while let Some(event) = self.events.recv().await {
                if wanted(&event) {
                    return;
                }
            }
            panic!("driver stopped before {what}");
        })
        .await
        .unwrap_or_else(|_| panic!("{what} not reached"));
        self.handle.unsent().await.unwrap();
    }

    async fn notice(&mut self, text: &'static str) {
        self.until(
            text,
            |n| matches!(n, Notification::Notice { text: seen, .. } if seen == text),
        )
        .await;
    }

    async fn quit(self) {
        self.handle.command(Command::Quit).unwrap();
        self.task.await.unwrap();
    }
}

#[tokio::test]
async fn pair_with_this_mac_confirms_the_fingerprint_then_pairs_over_loopback_direct() {
    let scratch = Scratch::new();
    let data = scratch.0.join("data");
    let path = scratch.file("local-pairing", link_for(&room()).as_bytes(), 0o600);
    let (listener, port) = listen().await;
    let server = tokio::spawn(async move {
        let mut ws = accept(&listener).await;
        answer_local_pair(&mut ws, json!({"type": "local_pair", "path": path})).await;

        let mut ws = accept(&listener).await;
        answer_probe(&mut ws, &HOST_ED).await;
        let init = next_json(&mut ws).await;
        let Some(Frame::Init { signing, message }) =
            Frame::decode(init["payload"].as_str().unwrap())
        else {
            panic!("expected classical init frame");
        };
        let prologue = format!("yorozu|{}|{}", room(), b64(signing));
        let mut responder = snow::Builder::new("Noise_IK_25519_ChaChaPoly_SHA256".parse().unwrap())
            .local_private_key(&HOST_X)
            .unwrap()
            .prologue(prologue.as_bytes())
            .unwrap()
            .build_responder()
            .unwrap();
        let mut buf = vec![0; 65535];
        let n = responder.read_message(&message, &mut buf).unwrap();
        let hello: Value = serde_json::from_slice(&buf[..n]).unwrap();
        assert!(
            hello.get("proof").is_some(),
            "the pairing secret is spent over loopback"
        );
        let len = responder.write_message(&[], &mut buf).unwrap();
        let sid: [u8; 8] = message[..8].try_into().unwrap();
        let (recv, send) = responder.dangerously_get_raw_split();
        let mut session = Session::new(sid, send, recv);
        let signed = |frame: Frame| {
            let payload = frame.encode();
            json!({"type": "frame", "sig": sign(&HOST_ED, &payload), "payload": payload})
        };
        send_json(
            &mut ws,
            signed(Frame::Response {
                sid,
                message: buf[..len].to_vec(),
            }),
        )
        .await;
        let peer = serde_json::to_vec(&Envelope::PeerInfo(PeerInfo::client("gateway"))).unwrap();
        send_json(&mut ws, signed(session.seal(&peer).unwrap())).await;
        while let Some(Ok(message)) = ws.next().await {
            if message.is_close() {
                break;
            }
        }
    });

    let mut client = Client::start(&data, port);
    client.handle.unsent().await.unwrap();
    assert!(client.handle.snapshot().can_pair_with_this_mac);
    client.handle.command(Command::PairWithThisMac).unwrap();
    client
        .until("Confirming", |n| {
            matches!(n, Notification::Pairing("Confirming"))
        })
        .await;
    let PairingView::Confirming { fingerprint, .. } = client.handle.snapshot().pairing else {
        panic!("expected the fingerprint confirmation");
    };
    let key = static_public(&HOST_X);
    assert_eq!(
        fingerprint,
        key[..8]
            .chunks(2)
            .map(|c| format!("{:02X}{:02X}", c[0], c[1]))
            .collect::<Vec<_>>()
            .join(" ")
    );
    assert!(!data.join("pairing.bin").exists());

    client.handle.command(Command::Confirm).unwrap();
    client
        .until("Paired", |n| matches!(n, Notification::Pairing("Paired")))
        .await;
    let Loaded::Pairing(saved) = FileStore::new(&data, Box::new(PlainProtector)).load() else {
        panic!("expected a saved pairing");
    };
    assert_eq!(saved.room, room());
    assert_eq!(saved.secret, None);
    assert!(saved.paired_at.is_some());
    assert!(!client.handle.snapshot().imported_pairing);
    client.quit().await;
    server.await.unwrap();
}

#[tokio::test]
async fn pair_with_this_mac_refuses_a_file_that_is_not_private_and_reports_missing_hosts() {
    let scratch = Scratch::new();
    let data = scratch.0.join("data");
    let path = scratch.file("local-pairing", link_for(&room()).as_bytes(), 0o644);
    let (listener, port) = listen().await;
    let server = tokio::spawn(async move {
        let mut ws = accept(&listener).await;
        answer_local_pair(&mut ws, json!({"type": "local_pair", "path": path})).await;
        let mut ws = accept(&listener).await;
        answer_local_pair(&mut ws, json!({"type": "local_pair", "error": "no code"})).await;
    });

    let mut client = Client::start(&data, port);
    client.handle.command(Command::PairWithThisMac).unwrap();
    client.notice(NOTICE_FILE).await;
    let snap = client.handle.snapshot();
    assert!(matches!(snap.pairing, PairingView::Unpaired));
    assert!(!snap.finding_local_host);
    assert!(!data.join("pairing.bin").exists());

    client.handle.command(Command::PairWithThisMac).unwrap();
    client.notice(NOTICE_HOST_FAILED).await;
    server.await.unwrap();

    client.handle.command(Command::PairWithThisMac).unwrap();
    client.notice(NOTICE_NOT_FOUND).await;
    assert!(matches!(
        client.handle.snapshot().pairing,
        PairingView::Unpaired
    ));
    client.quit().await;
}

#[tokio::test]
async fn pair_with_this_mac_notices_follow_the_driver_locale() {
    let translated = lookup(Locale::Ja, NOTICE_NOT_FOUND);
    assert_ne!(translated, NOTICE_NOT_FOUND);
    for (locale, text) in [(Locale::En, NOTICE_NOT_FOUND), (Locale::Ja, translated)] {
        let scratch = Scratch::new();
        let (listener, port) = listen().await;
        drop(listener);
        let mut client = Client::start_in(&scratch.0.join("data"), port, true, locale);
        client.handle.command(Command::PairWithThisMac).unwrap();
        client.notice(text).await;
        assert_eq!(
            client.handle.snapshot().notice.map(|n| n.text).as_deref(),
            Some(text)
        );
        client.quit().await;
    }
}

#[tokio::test]
async fn the_snapshot_offers_pair_with_this_mac_only_while_direct_is_enabled() {
    for (direct_enabled, offered) in [(false, false), (true, true)] {
        let scratch = Scratch::new();
        let (listener, port) = listen().await;
        drop(listener);
        let client = Client::start_with(&scratch.0.join("data"), port, direct_enabled);
        client.handle.unsent().await.unwrap();
        let snapshot = client.handle.snapshot();
        assert!(matches!(snapshot.pairing, PairingView::Unpaired));
        assert_eq!(snapshot.can_pair_with_this_mac, offered);
        let json = serde_json::to_value(&snapshot).unwrap();
        assert_eq!(json.get("canPairWithThisMac").is_some(), offered);
        client.quit().await;
    }
}

#[tokio::test]
async fn with_direct_off_pair_with_this_mac_starts_no_search() {
    let scratch = Scratch::new();
    let data = scratch.0.join("data");
    let (listener, port) = listen().await;
    drop(listener);
    let client = Client::start_with(&data, port, false);
    client.handle.unsent().await.unwrap();
    client.handle.command(Command::PairWithThisMac).unwrap();
    client.handle.unsent().await.unwrap();
    let snapshot = client.handle.snapshot();
    assert!(!snapshot.finding_local_host);
    assert!(!snapshot.can_pair_with_this_mac);
    assert!(matches!(snapshot.pairing, PairingView::Unpaired));
    assert!(snapshot.notice.is_none());
    assert!(!data.join("pairing.bin").exists());
    client.quit().await;
}
