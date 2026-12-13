use super::*;
use crate::{
    link::Link,
    platform::SystemPlatform,
    pq_test_fixture::{bytes, fixture, VectorPlatform},
    store::PlainProtector,
    wire::pq::PqError,
};
use futures_util::FutureExt;
use std::fs;

fn driver() -> Driver {
    let dir = std::env::temp_dir().join(format!("yorozu-pq-{}", uuid::Uuid::new_v4()));
    Driver::new(
        Arc::new(SystemPlatform { dir }),
        Box::new(PlainProtector),
        Options::default(),
        "test",
        |_| {},
    )
    .1
}

fn join(driver: &mut Driver) -> (Value, Frame) {
    assert_eq!(driver.conn.state, State::Dialing);
    let mut rx = driver.outgoing.open();
    let generation = driver.conn.socket_generation;
    driver.conn_event(EventKind::SocketOpen, Some(generation));
    driver.relay(json!({"type":"nonce","nonce":"abc"}), generation);
    let join = rx.recv().now_or_never().flatten().unwrap();
    assert_eq!(join["type"], "join");
    driver.relay(json!({"type":"joined","ownerOnline":true}), generation);
    let init = rx.recv().now_or_never().flatten().unwrap();
    (
        join,
        Frame::decode(init["payload"].as_str().unwrap()).unwrap(),
    )
}

fn receive(driver: &mut Driver, frame: Frame) {
    driver.relay(
        json!({"type":"frame","payload":frame.encode()}),
        driver.conn.socket_generation,
    );
}

#[tokio::test]
async fn existing_pairing_upgrades_on_authenticated_peer_info_without_repair() {
    let v = fixture("pq-hybrid-kex.json");
    let mut driver = driver();
    let link = Link::parse(&format!(
        "yorozu://pair?v=3&relay=ws://localhost&key={}&room={}&token=AQ&secret=Ag",
        b64(bytes(&v, "hostStaticPublic")),
        v["room"].as_str().unwrap()
    ))
    .unwrap();
    let mut record = Pairing::new(
        &link,
        bytes(&v, "deviceSigningSeed").try_into().unwrap(),
        bytes(&v, "deviceStaticPrivate").try_into().unwrap(),
    );
    record.standing = Standing::Known;
    record.token = None;
    record.secret = None;
    record.paired_at = Some(100);
    driver.store.save(&record).unwrap();
    let old: Value =
        serde_json::from_slice(&fs::read(driver.store.dir.join("pairing.bin")).unwrap()).unwrap();
    assert!(old.get("pq").is_none());
    driver.launch();
    let (first_join, init) = join(&mut driver);
    assert!(first_join.get("token").is_none());
    let Frame::Init { signing, message } = init else {
        panic!()
    };
    let host = bytes(&v, "hostStaticPrivate");
    let prologue = format!("yorozu|{}|{}", link.room, b64(signing));
    let mut responder = snow::Builder::new("Noise_IK_25519_ChaChaPoly_SHA256".parse().unwrap())
        .local_private_key(&host)
        .unwrap()
        .prologue(prologue.as_bytes())
        .unwrap()
        .build_responder()
        .unwrap();
    let mut buf = vec![0; 65535];
    responder.read_message(&message, &mut buf).unwrap();
    let len = responder.write_message(&[], &mut buf).unwrap();
    let sid = message[..8].try_into().unwrap();
    receive(
        &mut driver,
        Frame::Response {
            sid,
            message: buf[..len].to_vec(),
        },
    );
    let (recv, send) = responder.dangerously_get_raw_split();
    let mut host_session = Session::new(sid, send, recv);
    let mut peer = PeerInfo::client("host");
    peer.capabilities.push("pq-kex-1".into());
    let peer = serde_json::to_vec(&Envelope::PeerInfo(peer)).unwrap();
    let mut damaged = host_session.seal(&peer).unwrap();
    if let Frame::Box { ciphertext, .. } = &mut damaged {
        ciphertext[0] ^= 1;
    }
    receive(&mut driver, damaged);
    assert!(!driver.conn.pq);
    receive(&mut driver, host_session.seal(&peer).unwrap());
    record.pq = true;
    assert_eq!(driver.store.load(), Loaded::Pairing(record.clone()));
    assert_eq!(driver.conn.state, State::Dialing);
    driver.platform = Arc::new(VectorPlatform::new(&v));
    let (pq_join, init) = join(&mut driver);
    assert_eq!(first_join, pq_join);
    assert_eq!(init.bytes(), bytes(&v, "initFrame"));
    receive(
        &mut driver,
        Frame::from_bytes(&bytes(&v, "responseFrame")).unwrap(),
    );
    receive(
        &mut driver,
        Frame::from_bytes(&bytes(&v, "responderFirstBox")).unwrap(),
    );
    assert_eq!(driver.conn.state, State::Open);
    assert_eq!(driver.pairing, pairing::State::Paired);
    assert_eq!(driver.store.load(), Loaded::Pairing(record));

    let dir = driver.store.dir.clone();
    let mut restarted = Driver::new(
        Arc::new(SystemPlatform { dir: dir.clone() }),
        Box::new(PlainProtector),
        Options::default(),
        "test",
        |_| {},
    )
    .1;
    restarted.launch();
    assert!(matches!(join(&mut restarted).1, Frame::PqInit { .. }));
    fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn qr_pin_retries_only_pq_after_classical_response_and_timeout() {
    let mut driver = driver();
    let link = format!(
        "yorozu://pair?v=3&relay=ws://localhost&room={}&key={}&token=AQ&secret=Ag",
        b64([2; 32]),
        b64(wire::static_public(&[3; 32]))
    );
    driver.pair_event(PairEvent::LinkSubmitted(format!("{link}&pq=1")));
    driver.pair_event(PairEvent::Confirm);
    let (_, init) = join(&mut driver);
    let Frame::PqInit { message, .. } = init else {
        panic!()
    };
    let sid = message[..8].try_into().unwrap();
    receive(
        &mut driver,
        Frame::Response {
            sid,
            message: vec![0; 48],
        },
    );
    for error in [PqError::Response, PqError::Timeout] {
        assert_eq!(driver.conn.pq_error, Some(error));
        assert_eq!(driver.conn.state, State::Backoff);
        assert!(driver.timers.contains_key(&Timer::Backoff));
        driver.publish();
        assert_eq!(
            driver.handle.snapshot().status.as_deref(),
            Some("Your Mac's Yorozu plugin is older than this app. Update it to reconnect.")
        );
        driver.conn_event(EventKind::Timer(Timer::Backoff), None);
        assert!(matches!(join(&mut driver).1, Frame::PqInit { .. }));
        driver.conn_event(EventKind::Timer(Timer::Handshake), None);
    }
    driver.pair_event(PairEvent::Cancel);
    assert_eq!(driver.store.load(), Loaded::Missing);
    assert!(!driver.conn.pq);
    driver.pair_event(PairEvent::LinkSubmitted(link));
    driver.pair_event(PairEvent::Confirm);
    assert!(matches!(join(&mut driver).1, Frame::Init { .. }));
    fs::remove_dir_all(&driver.store.dir).unwrap();
}

#[tokio::test]
async fn pin_write_failure_retries_before_sending_another_init() {
    let mut driver = driver();
    let link = Link::parse(&format!(
        "yorozu://pair?v=3&relay=ws://localhost&room={}&key={}&token=AQ&secret=Ag",
        b64([1; 32]),
        b64(wire::static_public(&[2; 32]))
    ))
    .unwrap();
    let record = Pairing::new(&link, [3; 32], [4; 32]);
    driver.store.save(&record).unwrap();
    driver.launch();
    let _ = join(&mut driver);
    let dir = driver.store.dir.clone();
    driver.store.dir.push("pairing.bin");
    driver.conn.state = State::Handshaking { keys: true };
    let mut peer = PeerInfo::client("host");
    peer.capabilities.push("pq-kex-1".into());
    driver.conn_event(
        EventKind::RelayFrame {
            flow_bytes: None,
            payload: Payload::Box(Envelope::PeerInfo(peer)),
        },
        None,
    );
    assert_eq!(driver.conn.state, State::Backoff);
    assert!(driver.conn.pq);
    assert!(driver.socket.is_none());
    assert_eq!(driver.handle.snapshot().notice.unwrap().text, pairing::S13);
    driver.store.dir = dir;
    driver.conn_event(EventKind::Timer(Timer::Backoff), None);
    assert!(matches!(join(&mut driver).1, Frame::PqInit { .. }));
    assert!(matches!(driver.store.load(), Loaded::Pairing(saved) if saved.pq));
    fs::remove_dir_all(&driver.store.dir).unwrap();
}

#[test]
fn pq_error_is_a_std_error_with_a_message() {
    let errors = [
        PqError::Response,
        PqError::Disconnected,
        PqError::Authentication,
        PqError::Confirmation,
        PqError::Timeout,
    ];
    for error in errors {
        let boxed: Box<dyn std::error::Error> = Box::new(error);
        assert!(boxed.to_string().starts_with("pq1 handshake: "));
    }
}
