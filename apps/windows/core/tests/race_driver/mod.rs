use super::*;
use crate::{
    direct::{plan, sign_probe, DirectHints, LanHint, LocalInterface},
    link::Link,
    local_network::{LocalNetwork, LocalNetworkStore, ASKS},
    platform::Platform,
    race::{RaceMemory, HEAD_START, RELAY_KEY, STAGGER},
};
use rand_core::{OsRng, RngCore};
use sha2::{Digest, Sha256};
use std::{
    future::Future,
    path::{Path, PathBuf},
    pin::Pin,
    sync::{
        atomic::{AtomicU64, Ordering},
        Mutex,
    },
};
use tokio::{net::TcpListener, sync::oneshot};

const HOST_ED: [u8; 32] = [0x51; 32];
const HOST_X: [u8; 32] = [0x52; 32];
const WIFI: &str = "wifi";
const SECOND: Duration = Duration::from_secs(1);
const GRACE: Duration = Duration::from_secs(3);
const TEN_MINUTES_MS: u64 = 10 * 60 * 1000;

struct Plain;
impl Protector for Plain {
    fn protect(&self, data: &[u8]) -> std::io::Result<Vec<u8>> {
        Ok(data.to_vec())
    }
    fn unprotect(&self, data: &[u8]) -> std::io::Result<Vec<u8>> {
        Ok(data.to_vec())
    }
}

struct Clock {
    dir: PathBuf,
    now: AtomicU64,
    sleeps: Mutex<Vec<(Duration, oneshot::Sender<()>)>>,
}
impl Clock {
    fn pending(&self) -> Vec<Duration> {
        let sleeps = self.sleeps.lock().unwrap();
        let mut race: Vec<Duration> = sleeps
            .iter()
            .filter(|(duration, wake)| !wake.is_closed() && *duration <= GRACE)
            .map(|(duration, _)| *duration)
            .collect();
        race.sort();
        race
    }
    fn fire(&self, duration: Duration) {
        let mut sleeps = self.sleeps.lock().unwrap();
        let at = sleeps
            .iter()
            .position(|(d, wake)| *d == duration && !wake.is_closed())
            .unwrap_or_else(|| panic!("no pending {duration:?} sleep"));
        let _ = sleeps.remove(at).1.send(());
    }
    fn advance(&self, ms: u64) {
        self.now.fetch_add(ms, Ordering::Relaxed);
    }
}
impl Platform for Clock {
    fn now_ms(&self) -> u64 {
        self.now.load(Ordering::Relaxed)
    }
    fn random_bytes(&self, bytes: &mut [u8]) {
        OsRng.fill_bytes(bytes);
    }
    fn computer_name(&self) -> String {
        "test".into()
    }
    fn data_dir(&self) -> PathBuf {
        self.dir.clone()
    }
    fn sleep(&self, duration: Duration) -> Pin<Box<dyn Future<Output = ()> + Send>> {
        let (wake, woken) = oneshot::channel();
        self.sleeps.lock().unwrap().push((duration, wake));
        Box::pin(async move {
            if woken.await.is_err() {
                std::future::pending::<()>().await;
            }
        })
    }
}

struct TempDir(PathBuf);
impl TempDir {
    fn new(name: &str) -> Self {
        Self(std::env::temp_dir().join(format!("yorozu-race-{name}-{}", uuid::Uuid::new_v4())))
    }
}
impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn room() -> String {
    b64(Sha256::digest(wire::signing_public(&HOST_ED)))
}

fn code_record() -> Pairing {
    let link = Link::parse(&format!(
        "yorozu://pair?v=3&relay=ws://localhost&key={}&room={}&token=AQ&secret=Ag",
        b64(wire::static_public(&HOST_X)),
        room(),
    ))
    .unwrap();
    Pairing::new(&link, [2u8; 32], [3u8; 32])
}

fn known_record() -> Pairing {
    let mut record = code_record();
    record.standing = Standing::Known;
    record.token = None;
    record.secret = None;
    record.paired_at = Some(100);
    record
}

fn launch(dir: &Path, record: Pairing) -> (Handle, Driver, Arc<Clock>) {
    let clock = Arc::new(Clock {
        dir: dir.to_path_buf(),
        now: AtomicU64::new(1_000_000),
        sleeps: Mutex::new(Vec::new()),
    });
    let (handle, mut driver) = Driver::new(
        clock.clone(),
        Box::new(Plain),
        Options::default(),
        "test",
        |_| {},
    );
    driver.store.save(&record).unwrap();
    driver.launch();
    (handle, driver, clock)
}

fn start(dir: &Path) -> (Handle, Driver, Arc<Clock>) {
    let (handle, mut driver, clock) = launch(dir, known_record());
    assert_eq!(driver.conn.state, State::Dialing);
    idle(&mut driver);
    (handle, driver, clock)
}

fn idle(driver: &mut Driver) {
    driver.conn_event(EventKind::Stop, None);
    assert_eq!(driver.conn.state, State::Idle(None));
}

fn drain(driver: &mut Driver) {
    while let Ok(input) = driver.rx.try_recv() {
        match input {
            Input::Direct(event) => driver.handle_direct_event(event),
            Input::Race(round, event) => driver.race_event(round, event),
            _ => {}
        }
    }
}

async fn until(driver: &mut Driver, what: &str, done: impl Fn(&Driver) -> bool) {
    for _ in 0..600 {
        drain(driver);
        if done(driver) {
            return;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    panic!("timed out waiting until {what}");
}

async fn settle(driver: &mut Driver) {
    for _ in 0..10 {
        tokio::time::sleep(Duration::from_millis(5)).await;
        drain(driver);
    }
}

struct Listening {
    url: String,
    seen: mpsc::UnboundedReceiver<Value>,
}
impl Listening {
    async fn next(&mut self) -> Value {
        tokio::time::timeout(Duration::from_secs(5), self.seen.recv())
            .await
            .expect("nothing reached the listener")
            .expect("listener stopped")
    }
    fn quiet(&mut self) -> bool {
        self.seen.try_recv().is_err()
    }
}

async fn silent() -> Listening {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("ws://127.0.0.1:{}", listener.local_addr().unwrap().port());
    let (tx, seen) = mpsc::unbounded_channel();
    tokio::spawn(async move {
        let mut held = Vec::new();
        while let Ok((stream, _)) = listener.accept().await {
            held.push(stream);
            let _ = tx.send(json!({"type":"connected"}));
        }
    });
    Listening { url, seen }
}

async fn probed() -> Listening {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("ws://127.0.0.1:{}", listener.local_addr().unwrap().port());
    let (tx, seen) = mpsc::unbounded_channel();
    tokio::spawn(async move {
        let (stream, _) = listener.accept().await.unwrap();
        let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
        while let Some(Ok(Message::Text(text))) = socket.next().await {
            let value: Value = serde_json::from_str(&text).unwrap();
            if value["type"] == "probe" {
                let reply = json!({
                    "type": "probe",
                    "pubkey": b64(wire::signing_public(&HOST_ED)),
                    "sig": sign_probe(&HOST_ED, &room(), value["nonce"].as_str().unwrap()),
                });
                socket
                    .send(Message::Text(reply.to_string().into()))
                    .await
                    .unwrap();
            }
            let _ = tx.send(value);
        }
    });
    Listening { url, seen }
}

fn host_peer() -> PeerInfo {
    PeerInfo {
        protocol_min: 3,
        protocol_max: 3,
        app: "host".into(),
        name: Some("host".into()),
        capabilities: vec!["unversioned-wire".into()],
        media_max_bytes: None,
    }
}

fn open_relay(driver: &mut Driver) {
    driver.conn.state = State::Handshaking { keys: true };
    driver.conn_event(
        EventKind::RelayFrame {
            flow_bytes: None,
            payload: Payload::Box(Envelope::PeerInfo(host_peer())),
        },
        None,
    );
    assert_eq!(driver.conn.state, State::Open);
}

fn open_direct(driver: &mut Driver, url: &str) {
    let generation = driver.direct.next_generation();
    let (tx, _rx) = mpsc::unbounded_channel();
    let task = tokio::spawn(std::future::pending::<()>());
    driver.direct.attach(url.into(), tx, task);
    driver.handle_direct_event(DirectEvent::Opened {
        generation,
        url: url.into(),
        peer: host_peer(),
        pq: false,
    });
    assert!(driver.direct.is_open());
    assert_eq!(driver.conn.state, State::Idle(None));
}

fn lose_direct(driver: &mut Driver) {
    let generation = driver.direct.generation();
    driver.handle_direct_event(DirectEvent::Failed { generation });
    assert!(!driver.direct.is_open());
}

fn leg_urls(driver: &Driver) -> Vec<String> {
    let mut urls: Vec<String> = driver.race.legs.values().map(|l| l.url.clone()).collect();
    urls.sort();
    urls
}

fn memory(dir: &Path) -> RaceMemory {
    RaceMemory::new(dir)
}

#[tokio::test]
async fn a_remembered_direct_winner_goes_first_and_the_relay_waits_300_ms() {
    let dir = TempDir::new("winner-first");
    let (_handle, mut driver, clock) = start(&dir.0);
    let mut other = silent().await;
    let mut winner = silent().await;
    memory(&dir.0).record_winner(&winner.url, &room(), WIFI);

    driver.race_begin(vec![other.url.clone(), winner.url.clone()], WIFI, false);
    assert_eq!(leg_urls(&driver), [winner.url.as_str()]);
    assert_eq!(driver.conn.state, State::Idle(None));
    assert_eq!(clock.pending(), [STAGGER, HEAD_START]);

    assert_eq!(winner.next().await["type"], "connected");
    settle(&mut driver).await;
    assert_eq!(driver.conn.state, State::Idle(None));
    assert!(other.quiet());

    clock.fire(STAGGER);
    until(&mut driver, "the second candidate starts", |d| {
        d.race.legs.len() == 2
    })
    .await;
    assert_eq!(other.next().await["type"], "connected");
    assert_eq!(driver.conn.state, State::Idle(None));

    clock.fire(HEAD_START);
    until(&mut driver, "the relay starts", |d| {
        d.conn.state == State::Dialing
    })
    .await;
}

#[tokio::test]
async fn the_relay_starts_early_once_every_direct_candidate_has_failed() {
    let dir = TempDir::new("hurry");
    let (_handle, mut driver, clock) = start(&dir.0);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let refused = format!("ws://127.0.0.1:{}", listener.local_addr().unwrap().port());
    drop(listener);
    memory(&dir.0).record_winner(&refused, &room(), WIFI);

    driver.race_begin(vec![refused.clone()], WIFI, false);
    assert_eq!(driver.conn.state, State::Idle(None));
    assert_eq!(clock.pending(), [HEAD_START]);
    until(
        &mut driver,
        "the relay starts without its head start",
        |d| d.conn.state == State::Dialing,
    )
    .await;
    assert!(driver.race.legs.is_empty());
    assert_eq!(memory(&dir.0).failed_at(&refused, &room(), WIFI), None);
}

#[tokio::test]
async fn without_history_the_relay_starts_at_once_and_candidates_stagger() {
    let dir = TempDir::new("no-history");
    let (_handle, mut driver, clock) = start(&dir.0);
    let first = silent().await;
    let second = silent().await;

    driver.race_begin(vec![first.url.clone(), second.url.clone()], WIFI, false);
    assert_eq!(driver.conn.state, State::Dialing);
    assert_eq!(leg_urls(&driver), [first.url.as_str()]);
    assert_eq!(clock.pending(), [STAGGER]);

    idle(&mut driver);
    memory(&dir.0).record_winner(RELAY_KEY, &room(), WIFI);
    driver.race_begin(vec![first.url.clone()], WIFI, false);
    assert_eq!(driver.conn.state, State::Dialing);

    idle(&mut driver);
    memory(&dir.0).record_winner("ws://10.0.0.9:8738", &room(), WIFI);
    driver.race_begin(vec![first.url.clone()], WIFI, false);
    assert_eq!(driver.conn.state, State::Dialing);

    idle(&mut driver);
    memory(&dir.0).record_winner(&first.url, &room(), "wired");
    driver.race_begin(vec![first.url.clone()], WIFI, false);
    assert_eq!(driver.conn.state, State::Dialing);
}

#[tokio::test]
async fn preferring_direct_holds_the_relay_back_without_a_remembered_winner() {
    let dir = TempDir::new("prefer");
    let (_handle, mut driver, clock) = start(&dir.0);
    let first = silent().await;

    driver.race_begin(vec![first.url.clone()], WIFI, true);
    assert_eq!(driver.conn.state, State::Idle(None));
    assert_eq!(clock.pending(), [HEAD_START]);

    driver.race_begin(vec![], WIFI, true);
    assert_eq!(driver.conn.state, State::Dialing);
}

#[tokio::test]
async fn a_direct_url_that_stalled_recently_is_skipped_until_the_lifetime_passes() {
    let dir = TempDir::new("stalled");
    let (_handle, mut driver, clock) = start(&dir.0);
    let stalled = silent().await;
    let healthy = silent().await;
    memory(&dir.0).record_failure(&stalled.url, &room(), WIFI, clock.now_ms());

    driver.race_begin(vec![stalled.url.clone(), healthy.url.clone()], WIFI, false);
    assert_eq!(leg_urls(&driver), [healthy.url.as_str()]);
    assert!(clock.pending().is_empty());
    assert_eq!(driver.conn.state, State::Dialing);

    driver.race_begin(vec![stalled.url.clone()], "wired", false);
    assert_eq!(leg_urls(&driver), [stalled.url.as_str()]);

    driver.race_begin(vec![stalled.url.clone()], WIFI, true);
    assert_eq!(leg_urls(&driver), [stalled.url.as_str()]);

    clock.advance(TEN_MINUTES_MS - 1);
    driver.race_begin(vec![stalled.url.clone()], WIFI, false);
    assert!(driver.race.legs.is_empty());

    clock.advance(1);
    driver.race_begin(vec![stalled.url.clone()], WIFI, false);
    assert_eq!(leg_urls(&driver), [stalled.url.as_str()]);
}

#[tokio::test]
async fn a_pairing_attempt_ignores_the_stall_memory() {
    let dir = TempDir::new("pairing-ignores");
    let (_handle, mut driver, clock) = launch(&dir.0, code_record());
    assert_eq!(driver.pairing, pairing::State::Pairing);
    let stalled = silent().await;
    memory(&dir.0).record_failure(&stalled.url, &room(), WIFI, clock.now_ms());

    driver.race_begin(vec![stalled.url.clone()], WIFI, false);
    assert_eq!(leg_urls(&driver), [stalled.url.as_str()]);
}

#[tokio::test]
async fn two_quick_losses_pause_one_second_before_the_next_race() {
    let dir = TempDir::new("quick-losses");
    let (_handle, mut driver, clock) = start(&dir.0);
    let url = "ws://127.0.0.1:1";

    open_direct(&mut driver, url);
    clock.advance(3_000);
    lose_direct(&mut driver);
    assert_eq!(driver.race.quick_losses, 1);
    assert_eq!(driver.conn.state, State::Dialing);

    open_direct(&mut driver, url);
    clock.advance(9_999);
    lose_direct(&mut driver);
    assert_eq!(driver.race.quick_losses, 2);
    assert_eq!(driver.conn.state, State::Idle(None));
    assert_eq!(clock.pending(), [SECOND]);
    settle(&mut driver).await;
    assert_eq!(driver.conn.state, State::Idle(None));

    clock.fire(SECOND);
    until(&mut driver, "the next race starts", |d| {
        d.conn.state == State::Dialing
    })
    .await;

    open_direct(&mut driver, url);
    clock.advance(3_000);
    lose_direct(&mut driver);
    assert_eq!(driver.race.quick_losses, 3);
    assert_eq!(clock.pending(), [2 * SECOND]);
    clock.fire(2 * SECOND);
    until(&mut driver, "the race after the longer pause", |d| {
        d.conn.state == State::Dialing
    })
    .await;

    open_direct(&mut driver, url);
    clock.advance(10_000);
    lose_direct(&mut driver);
    assert_eq!(driver.race.quick_losses, 0);
    assert_eq!(driver.conn.state, State::Dialing);
}

#[tokio::test]
async fn a_lost_relay_session_counts_and_leaves_the_relay_to_its_own_backoff() {
    let dir = TempDir::new("relay-lost");
    let (_handle, mut driver, clock) = start(&dir.0);
    driver.race_begin(vec![], WIFI, false);
    open_relay(&mut driver);
    assert_eq!(
        memory(&dir.0).winner(&room(), WIFI).as_deref(),
        Some(RELAY_KEY)
    );

    clock.advance(2_000);
    driver.conn_event(EventKind::Error, None);
    assert_eq!(driver.race.quick_losses, 1);
    assert_eq!(driver.conn.state, State::Backoff);

    open_relay(&mut driver);
    driver.conn_event(EventKind::Owner(false), None);
    assert_eq!(driver.conn.state, State::Joined);
    assert_eq!(driver.race.quick_losses, 1);
}

#[tokio::test]
async fn a_stalled_direct_handshake_falls_back_after_3_s_and_is_remembered() {
    let dir = TempDir::new("grace");
    let (_handle, mut driver, clock) = start(&dir.0);
    let mut host = probed().await;

    driver.race_begin(vec![host.url.clone()], WIFI, false);
    assert_eq!(driver.conn.state, State::Dialing);
    assert_eq!(host.next().await["type"], "probe");
    until(&mut driver, "the direct leg holds the grant", |d| {
        d.direct.is_pending()
    })
    .await;
    assert_eq!(host.next().await["type"], "frame");
    assert!(clock.pending().contains(&GRACE));

    let mut relay = driver.outgoing.open();
    let generation = driver.conn.socket_generation;
    driver.conn_event(EventKind::SocketOpen, Some(generation));
    driver.relay(json!({"type":"nonce","nonce":"abc"}), generation);
    driver.relay(json!({"type":"joined","ownerOnline":true}), generation);
    assert_eq!(driver.conn.state, State::Handshaking { keys: false });
    assert_eq!(relay.try_recv_settled().unwrap().0["type"], "join");
    assert!(relay.try_recv_settled().is_none());

    clock.advance(3_000);
    clock.fire(GRACE);
    until(&mut driver, "the stalled leg is dropped", |d| {
        !d.direct.is_pending()
    })
    .await;
    assert_eq!(driver.conn.state, State::Handshaking { keys: false });
    assert_eq!(relay.try_recv_settled().unwrap().0["type"], "frame");
    assert_eq!(
        memory(&dir.0).failed_at(&host.url, &room(), WIFI),
        Some(clock.now_ms())
    );

    idle(&mut driver);
    driver.race_begin(vec![host.url.clone()], WIFI, false);
    assert!(driver.race.legs.is_empty());
    assert_eq!(driver.conn.state, State::Dialing);
}

#[tokio::test]
async fn a_direct_leg_waits_for_a_relay_handshake_and_takes_over_when_it_fails() {
    let dir = TempDir::new("relay-busy");
    let (_handle, mut driver, _clock) = start(&dir.0);
    let mut host = probed().await;

    driver.race_begin(vec![host.url.clone()], WIFI, false);
    driver.conn.state = State::Handshaking { keys: true };
    assert_eq!(host.next().await["type"], "probe");
    until(&mut driver, "the direct leg is ready", |d| {
        d.race.waiting.len() == 1
    })
    .await;
    assert!(!driver.direct.is_pending());
    assert!(host.quiet());

    driver.conn_event(EventKind::Error, None);
    assert_eq!(driver.conn.state, State::Backoff);
    assert!(driver.direct.is_pending());
    assert_eq!(host.next().await["type"], "frame");
}

#[tokio::test]
async fn a_relay_win_is_remembered_and_ends_the_direct_legs() {
    let dir = TempDir::new("relay-wins");
    let (_handle, mut driver, _clock) = start(&dir.0);
    let mut host = probed().await;

    driver.race_begin(vec![host.url.clone()], WIFI, false);
    driver.conn.state = State::Handshaking { keys: true };
    assert_eq!(host.next().await["type"], "probe");
    until(&mut driver, "the direct leg is ready", |d| {
        d.race.waiting.len() == 1
    })
    .await;

    open_relay(&mut driver);
    assert!(driver.race.legs.is_empty());
    assert!(!driver.direct.is_pending());
    assert_eq!(
        memory(&dir.0).winner(&room(), WIFI).as_deref(),
        Some(RELAY_KEY)
    );
    settle(&mut driver).await;
    assert!(host.quiet());
    assert_eq!(driver.conn.state, State::Open);
}

#[tokio::test]
async fn a_direct_win_is_remembered_clears_its_failure_and_stops_the_relay_timer() {
    let dir = TempDir::new("direct-wins");
    let (handle, mut driver, clock) = start(&dir.0);
    let mut host = probed().await;
    memory(&dir.0).record_failure(&host.url, &room(), WIFI, clock.now_ms());

    driver.race_begin(vec![host.url.clone()], WIFI, true);
    assert_eq!(driver.conn.state, State::Idle(None));
    assert_eq!(host.next().await["type"], "probe");
    until(&mut driver, "the direct leg holds the grant", |d| {
        d.direct.is_pending()
    })
    .await;
    assert!(clock.pending().contains(&HEAD_START));

    let generation = driver.direct.generation();
    driver.handle_direct_event(DirectEvent::Opened {
        generation,
        url: host.url.clone(),
        peer: host_peer(),
        pq: false,
    });
    assert!(driver.direct.is_open());
    assert_eq!(driver.conn.state, State::Idle(None));
    settle(&mut driver).await;
    assert!(clock.pending().is_empty());
    assert_eq!(driver.conn.state, State::Idle(None));
    let memory = memory(&dir.0);
    assert_eq!(
        memory.winner(&room(), WIFI).as_deref(),
        Some(host.url.as_str())
    );
    assert_eq!(memory.failed_at(&host.url, &room(), WIFI), None);
    driver.publish();
    assert_eq!(handle.snapshot().route, Some(DirectRoute::ThisMac));

    clock.advance(60_000);
    lose_direct(&mut driver);
    assert_eq!(driver.race.quick_losses, 0);
}

#[tokio::test]
async fn forgetting_the_pairing_forgets_the_winner_and_the_stalls_but_not_the_permission() {
    let dir = TempDir::new("forget");
    let (_handle, mut driver, clock) = start(&dir.0);
    let memory = memory(&dir.0);
    memory.record_winner("ws://192.168.1.2:8738", &room(), WIFI);
    memory.record_failure("ws://192.168.1.3:8738", &room(), WIFI, clock.now_ms());
    memory.record_winner(RELAY_KEY, "another-room", WIFI);
    driver.set_local_network(true);
    driver.race.quick_losses = 4;

    driver.pair_event(PairEvent::Forget);
    assert_eq!(driver.pairing, pairing::State::Unpaired);
    assert_eq!(memory.winner(&room(), WIFI), None);
    assert_eq!(
        memory.failed_at("ws://192.168.1.3:8738", &room(), WIFI),
        None
    );
    assert_eq!(
        memory.winner("another-room", WIFI).as_deref(),
        Some(RELAY_KEY)
    );
    assert_eq!(driver.race.quick_losses, 0);
    assert!(driver.race.legs.is_empty());
    assert!(LocalNetworkStore::new(&dir.0).load().allowed);
}

fn lan_hints() -> DirectHints {
    DirectHints::new(
        8738,
        vec![LanHint {
            address: "192.168.0.9".into(),
            prefix: 24,
        }],
        vec![],
        None,
    )
}

fn lan_candidates(driver: &Driver) -> (Vec<String>, Vec<(String, String)>) {
    let flags = driver.race.local;
    let planned = plan(
        Some(&lan_hints()),
        &[LocalInterface::new("en0", "192.168.0.5", 24, true)],
        false,
        flags.allowed,
        flags.denied,
        8738,
    );
    (planned.candidates, planned.skipped)
}

fn explainer(handle: &Handle, driver: &mut Driver) -> Option<bool> {
    driver.publish();
    handle.snapshot().local_network.map(|view| view.explainer)
}

#[tokio::test]
async fn the_explainer_waits_for_the_first_ready_session_and_not_now_only_marks_it_explained() {
    let dir = TempDir::new("not-now");
    let (handle, mut driver, _clock) = start(&dir.0);
    assert_eq!(explainer(&handle, &mut driver), Some(false));

    driver.race_begin(vec![], WIFI, false);
    assert_eq!(explainer(&handle, &mut driver), Some(false));
    open_relay(&mut driver);
    assert_eq!(explainer(&handle, &mut driver), Some(ASKS));

    driver.explain_local_network();
    assert_eq!(explainer(&handle, &mut driver), Some(false));
    let flags = LocalNetwork {
        allowed: false,
        explained: true,
        denied: false,
    };
    assert_eq!(driver.race.local, flags);
    assert_eq!(LocalNetworkStore::new(&dir.0).load(), flags);
    assert_eq!(
        lan_candidates(&driver),
        (
            vec![],
            vec![("192.168.0.9".into(), "Local Network not allowed yet".into())]
        )
    );
    let view = handle.snapshot().local_network.unwrap();
    assert!(!view.allowed && !view.denied);
}

#[tokio::test]
async fn continue_allows_the_local_network_so_the_next_race_includes_lan_candidates() {
    let dir = TempDir::new("continue");
    let (handle, mut driver, _clock) = start(&dir.0);
    driver.race_begin(vec![], WIFI, false);
    open_relay(&mut driver);
    assert_eq!(explainer(&handle, &mut driver), Some(ASKS));

    driver.set_local_network(true);
    assert_eq!(explainer(&handle, &mut driver), Some(false));
    let flags = LocalNetwork {
        allowed: true,
        explained: true,
        denied: false,
    };
    assert_eq!(driver.race.local, flags);
    assert_eq!(LocalNetworkStore::new(&dir.0).load(), flags);
    assert_eq!(
        lan_candidates(&driver),
        (vec!["ws://192.168.0.9:8738".into()], vec![])
    );
    assert!(handle.snapshot().local_network.unwrap().allowed);
    assert_eq!(driver.conn.state, State::Open);

    driver.set_local_network(false);
    let off = LocalNetwork {
        allowed: false,
        ..flags
    };
    assert_eq!(LocalNetworkStore::new(&dir.0).load(), off);
    assert_eq!(explainer(&handle, &mut driver), Some(false));
    assert!(lan_candidates(&driver).0.is_empty());

    drop(driver);
    let (handle, mut driver, _clock) = launch(&dir.0, known_record());
    assert_eq!(driver.race.local, off);
    driver.publish();
    assert!(!handle.snapshot().local_network.unwrap().allowed);
}

#[tokio::test]
async fn a_denied_local_network_skips_lan_candidates_and_shows_in_the_snapshot() {
    let dir = TempDir::new("denied");
    LocalNetworkStore::new(&dir.0)
        .save(&LocalNetwork {
            allowed: true,
            explained: true,
            denied: true,
        })
        .unwrap();
    let (handle, mut driver, _clock) = start(&dir.0);
    assert_eq!(
        lan_candidates(&driver),
        (
            vec![],
            vec![("192.168.0.9".into(), "Local Network denied".into())]
        )
    );
    driver.publish();
    let view = handle.snapshot().local_network.unwrap();
    assert!(view.allowed && view.denied && !view.explainer);
}

#[tokio::test]
async fn the_scan_time_explainer_needs_an_unreachable_relay_and_lan_hints() {
    let dir = TempDir::new("scan-time");
    let (handle, mut driver, _clock) = launch(&dir.0, code_record());
    assert_eq!(driver.pairing, pairing::State::Pairing);
    assert_eq!(driver.conn.state, State::Dialing);
    assert_eq!(explainer(&handle, &mut driver), Some(false));

    driver.conn_event(EventKind::Error, None);
    assert_eq!(driver.conn.state, State::Backoff);
    assert_eq!(explainer(&handle, &mut driver), Some(false));

    driver.direct.save_hints(&room(), lan_hints());
    assert_eq!(explainer(&handle, &mut driver), Some(ASKS));

    driver.explain_local_network();
    assert_eq!(explainer(&handle, &mut driver), Some(false));
}

#[tokio::test]
async fn an_unpaired_app_has_no_local_network_view_and_writes_nothing() {
    let dir = TempDir::new("unpaired");
    let clock = Arc::new(Clock {
        dir: dir.0.clone(),
        now: AtomicU64::new(1),
        sleeps: Mutex::new(Vec::new()),
    });
    let (handle, mut driver) =
        Driver::new(clock, Box::new(Plain), Options::default(), "test", |_| {});
    driver.launch();
    driver.publish();
    assert!(handle.snapshot().local_network.is_none());
    assert!(handle.snapshot().route.is_none());
    assert_eq!(std::fs::read_dir(&dir.0).map_or(0, Iterator::count), 0);
}
