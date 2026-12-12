use super::*;
use crate::{
    direct::{
        plan, sign_probe, CandidatePlan, DirectHintStore, DirectHints, LanHint, LocalInterface,
        TailscaleHint, DEFAULT_PORT,
    },
    link::Link,
    local_network::{LocalNetwork, LocalNetworkStore, ASKS},
    platform::Platform,
    race::{RaceMemory, HEAD_START, RELAY_KEY, STAGGER},
};
use futures_util::stream;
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
const DIRECT_ON: Options = Options {
    fast: false,
    direct_enabled: true,
};
const DIRECT_OFF: Options = Options {
    fast: false,
    direct_enabled: false,
};

struct Plain;
impl Protector for Plain {
    fn protect(&self, data: &[u8]) -> std::io::Result<Vec<u8>> {
        Ok(data.to_vec())
    }
    fn unprotect(&self, data: &[u8]) -> std::io::Result<Vec<u8>> {
        Ok(data.to_vec())
    }
}

type Network = (Vec<LocalInterface>, &'static str);

struct Clock {
    dir: PathBuf,
    now: AtomicU64,
    sleeps: Mutex<Vec<(Duration, oneshot::Sender<()>)>>,
    network: Mutex<Option<Network>>,
}
impl Clock {
    fn new(dir: &Path, now: u64, network: Option<Network>) -> Arc<Self> {
        Arc::new(Self {
            dir: dir.to_path_buf(),
            now: AtomicU64::new(now),
            sleeps: Mutex::new(Vec::new()),
            network: Mutex::new(network),
        })
    }
    fn join(&self, network: Network) {
        *self.network.lock().unwrap() = Some(network);
    }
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
    fn interfaces(&self) -> Vec<LocalInterface> {
        let network = self.network.lock().unwrap();
        network
            .as_ref()
            .map_or_else(LocalInterface::current, |(interfaces, _)| {
                interfaces.clone()
            })
    }
    fn network_kind(&self) -> &'static str {
        let network = self.network.lock().unwrap();
        network
            .as_ref()
            .map_or_else(crate::race::current_network_kind, |(_, kind)| kind)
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
    launch_on(dir, record, None)
}

fn launch_on(
    dir: &Path,
    record: Pairing,
    network: Option<Network>,
) -> (Handle, Driver, Arc<Clock>) {
    let clock = Clock::new(dir, 1_000_000, network);
    let (handle, mut driver) =
        Driver::new(clock.clone(), Box::new(Plain), DIRECT_ON, "test", |_| {});
    driver.race.browse = Box::new(|_, _| None);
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

#[cfg(target_os = "macos")]
#[tokio::test(flavor = "current_thread")]
async fn revoked_import_wipes_desktop_enrollment_and_stays_unpaired_on_relaunch() {
    use crate::import_marker::{load_marker_record, ImportMarker, MarkerState, NOTICE_REVOKED};
    use std::fs;

    let dir = TempDir::new("revoked-import");
    fs::create_dir(&dir.0).unwrap();
    let marker = dir.0.join("import.json");
    fs::write(&marker, br#"{"state":"imported","fp":"6a3803d5f059902a"}"#).unwrap();
    let (handle, mut driver, clock) = launch_on(&dir.0, known_record(), Some((Vec::new(), WIFI)));
    driver.set_locale(Locale::En);
    assert!(matches!(handle.snapshot().pairing, PairingView::Paired));
    assert!(handle.snapshot().imported_pairing);

    driver.conn_event(
        EventKind::Close {
            code: 4001,
            reason: "revoked".into(),
        },
        None,
    );
    driver.publish();
    let snapshot = handle.snapshot();
    assert!(matches!(snapshot.pairing, PairingView::Unpaired));
    assert!(!snapshot.imported_pairing);
    assert_eq!(snapshot.notice.unwrap().text, NOTICE_REVOKED);
    assert!(!dir.0.join("pairing.bin").exists());
    let revoked = Some(ImportMarker {
        state: MarkerState::Revoked,
        fp: Some("6a3803d5f059902a".into()),
    });
    assert_eq!(load_marker_record(&dir.0), revoked);
    drop(driver);

    let (handle, mut driver) = Driver::new(clock, Box::new(Plain), DIRECT_ON, "test", |_| {});
    driver.launch();
    assert!(matches!(handle.snapshot().pairing, PairingView::Unpaired));
    assert!(!handle.snapshot().imported_pairing);
    assert!(!dir.0.join("pairing.bin").exists());
    assert_eq!(load_marker_record(&dir.0), revoked);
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

async fn closing() -> Listening {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("ws://127.0.0.1:{}", listener.local_addr().unwrap().port());
    let (tx, seen) = mpsc::unbounded_channel();
    tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            drop(stream);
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
        while let Ok((stream, _)) = listener.accept().await {
            let tx = tx.clone();
            tokio::spawn(async move {
                let Ok(mut socket) = tokio_tungstenite::accept_async(stream).await else {
                    return;
                };
                while let Some(Ok(Message::Text(text))) = socket.next().await {
                    let value: Value = serde_json::from_str(&text).unwrap();
                    if value["type"] == "probe" {
                        let reply = json!({
                            "type": "probe",
                            "pubkey": b64(wire::signing_public(&HOST_ED)),
                            "sig": sign_probe(&HOST_ED, &room(), value["nonce"].as_str().unwrap()),
                        });
                        if socket
                            .send(Message::Text(reply.to_string().into()))
                            .await
                            .is_err()
                        {
                            return;
                        }
                    }
                    let _ = tx.send(value);
                }
            });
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
    let refused = closing().await.url;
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
    let clock = Clock::new(&dir.0, 1, None);
    let (handle, mut driver) =
        Driver::new(clock, Box::new(Plain), Options::default(), "test", |_| {});
    driver.launch();
    driver.publish();
    assert!(handle.snapshot().local_network.is_none());
    assert!(handle.snapshot().route.is_none());
    assert_eq!(std::fs::read_dir(&dir.0).map_or(0, Iterator::count), 0);
}

fn pq_peer() -> PeerInfo {
    let mut peer = host_peer();
    peer.capabilities.push("pq-kex-1".into());
    peer
}

fn sent_frame(value: &Value) -> Frame {
    assert_eq!(value["type"], "frame");
    Frame::decode(value["payload"].as_str().unwrap()).unwrap()
}

async fn ready_behind_the_relay(driver: &mut Driver, host: &mut Listening) {
    driver.race_begin(vec![host.url.clone()], WIFI, false);
    driver.conn.state = State::Handshaking { keys: true };
    assert_eq!(host.next().await["type"], "probe");
    until(driver, "the direct leg is ready", |d| {
        d.race.waiting.len() == 1
    })
    .await;
    assert!(host.quiet());
}

fn advertise_pq_over_the_relay(driver: &mut Driver) {
    driver.conn_event(
        EventKind::RelayFrame {
            flow_bytes: None,
            payload: Payload::Box(Envelope::PeerInfo(pq_peer())),
        },
        None,
    );
    assert!(driver.conn.pq);
}

async fn granted_before_the_relay(driver: &mut Driver, host: &mut Listening) -> outgoing::Writer {
    driver.race_begin(vec![host.url.clone()], WIFI, false);
    assert_eq!(host.next().await["type"], "probe");
    until(driver, "the direct leg holds the grant", |d| {
        d.direct.is_pending()
    })
    .await;
    assert!(matches!(sent_frame(&host.next().await), Frame::Init { .. }));
    deferred_relay(driver)
}

fn deferred_relay(driver: &mut Driver) -> outgoing::Writer {
    let mut relay = driver.outgoing.open();
    let generation = driver.conn.socket_generation;
    driver.conn_event(EventKind::SocketOpen, Some(generation));
    driver.relay(json!({"type":"nonce","nonce":"abc"}), generation);
    driver.relay(json!({"type":"joined","ownerOnline":true}), generation);
    assert_eq!(driver.conn.state, State::Handshaking { keys: false });
    assert_eq!(relay.try_recv_settled().unwrap().0["type"], "join");
    assert!(relay.try_recv_settled().is_none());
    relay
}

fn pinned(driver: &Driver) -> bool {
    matches!(driver.store.load(), Loaded::Pairing(saved) if saved.pq)
}

#[tokio::test]
async fn a_pq_advertisement_on_the_relay_makes_the_waiting_direct_leg_send_a_pq_init() {
    let dir = TempDir::new("pq-relay-first");
    let (_handle, mut driver, _clock) = start(&dir.0);
    let mut host = probed().await;
    ready_behind_the_relay(&mut driver, &mut host).await;
    assert!(!pinned(&driver));

    advertise_pq_over_the_relay(&mut driver);
    assert_eq!(driver.conn.state, State::Dialing);
    assert!(driver.direct.is_pending());
    assert!(pinned(&driver));
    assert!(matches!(
        sent_frame(&host.next().await),
        Frame::PqInit { .. }
    ));
}

#[tokio::test]
async fn a_pq_advertisement_on_direct_makes_the_deferred_relay_and_the_gated_retry_send_pq_inits() {
    let dir = TempDir::new("pq-direct-first");
    let (_handle, mut driver, clock) = start(&dir.0);
    let mut host = probed().await;
    let mut relay = granted_before_the_relay(&mut driver, &mut host).await;
    assert!(!pinned(&driver));

    let generation = driver.direct.generation();
    driver.handle_direct_event(DirectEvent::PqUpgradeRequired { generation });
    assert!(pinned(&driver));
    assert!(matches!(
        sent_frame(&relay.try_recv_settled().unwrap().0),
        Frame::PqInit { .. }
    ));
    assert!(relay.try_recv_settled().is_none());
    assert!(!driver.direct.is_pending());

    assert_eq!(host.next().await["type"], "probe");
    until(&mut driver, "the retry waits for its grant", |d| {
        d.race.waiting.len() == 1
    })
    .await;
    assert!(host.quiet());

    driver.conn_event(EventKind::Error, None);
    assert!(driver.direct.is_pending());
    assert!(matches!(
        sent_frame(&host.next().await),
        Frame::PqInit { .. }
    ));
    let graces = clock.pending().into_iter().filter(|d| *d == GRACE).count();
    assert_eq!(graces, 2);
}

#[tokio::test]
async fn a_failed_pq_pin_save_after_a_relay_advertisement_sends_no_init() {
    let dir = TempDir::new("pq-pin-relay-first");
    let (handle, mut driver, _clock) = start(&dir.0);
    let mut host = probed().await;
    ready_behind_the_relay(&mut driver, &mut host).await;
    driver.store.dir.push("pairing.bin");

    advertise_pq_over_the_relay(&mut driver);
    settle(&mut driver).await;
    assert!(host.quiet());
    assert!(!driver.direct.is_pending());
    assert!(driver.race.waiting.is_empty());
    assert_eq!(driver.conn.state, State::Backoff);
    assert!(driver.socket.is_none());
    assert_eq!(handle.snapshot().notice.unwrap().text, pairing::S13);
}

#[tokio::test]
async fn a_failed_pq_pin_save_after_a_direct_advertisement_sends_no_init() {
    let dir = TempDir::new("pq-pin-direct-first");
    let (handle, mut driver, _clock) = start(&dir.0);
    let mut host = probed().await;
    let mut relay = granted_before_the_relay(&mut driver, &mut host).await;
    driver.store.dir.push("pairing.bin");

    let generation = driver.direct.generation();
    driver.handle_direct_event(DirectEvent::PqUpgradeRequired { generation });
    settle(&mut driver).await;
    assert!(relay.try_recv_settled().is_none());
    assert!(host.quiet());
    assert!(driver.race.legs.is_empty());
    assert!(!driver.direct.is_pending());
    assert_eq!(driver.conn.state, State::Backoff);
    assert_eq!(handle.snapshot().notice.unwrap().text, pairing::S13);
}

fn allow_lan(dir: &Path) {
    LocalNetworkStore::new(dir)
        .save(&LocalNetwork {
            allowed: true,
            explained: true,
            denied: false,
        })
        .unwrap();
}

fn home() -> Network {
    (vec![LocalInterface::new("en0", "127.0.0.5", 8, true)], WIFI)
}

fn away() -> Network {
    (
        vec![LocalInterface::new("pdp_ip0", "10.9.0.5", 24, true)],
        "cellular",
    )
}

fn port(url: &str) -> u16 {
    url.rsplit(':').next().unwrap().parse().unwrap()
}

fn loopback_lan(url: &str) -> DirectHints {
    DirectHints::new(
        port(url),
        vec![LanHint {
            address: "127.0.0.1".into(),
            prefix: 8,
        }],
        vec![],
        None,
    )
}

async fn refused() -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    format!("ws://127.0.0.1:{}", listener.local_addr().unwrap().port())
}

fn fire_staggers(clock: &Clock) {
    for delay in clock.pending() {
        if delay < HEAD_START {
            clock.fire(delay);
        }
    }
}

async fn reached(driver: &mut Driver, clock: &Clock, host: &mut Listening) -> Value {
    for _ in 0..600 {
        fire_staggers(clock);
        drain(driver);
        if let Ok(value) = host.seen.try_recv() {
            return value;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    panic!("nothing reached the listener");
}

async fn quiet_race(driver: &mut Driver, clock: &Clock) {
    for _ in 0..600 {
        fire_staggers(clock);
        drain(driver);
        if driver.race_idle() && clock.pending().iter().all(|delay| *delay >= HEAD_START) {
            return;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    panic!("the race never went quiet");
}

#[tokio::test]
async fn a_confirmed_link_races_its_own_lan_hints_while_the_relay_is_down() {
    let dir = TempDir::new("link-hints");
    allow_lan(&dir.0);
    let mut host = probed().await;
    let link = format!(
        "yorozu://pair?v=3&relay={}&key={}&room={}&token=AQ&secret=Ag&port={}&lan=127.0.0.1/8",
        refused().await,
        b64(wire::static_public(&HOST_X)),
        room(),
        port(&host.url),
    );
    let clock = Clock::new(&dir.0, 1_000_000, Some(home()));
    let (handle, driver) = Driver::new(clock.clone(), Box::new(Plain), DIRECT_ON, "test", |_| {});
    let running = tokio::spawn(driver.run());
    handle.command(Command::SubmitLink(link)).unwrap();
    handle.command(Command::Confirm).unwrap();

    let mut seen = Vec::new();
    for _ in 0..600 {
        fire_staggers(&clock);
        while let Ok(value) = host.seen.try_recv() {
            seen.push(value);
        }
        if seen.len() == 2 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert_eq!(seen.len(), 2, "the link's LAN hint was never dialed");
    assert_eq!(seen[0]["type"], "probe");
    assert!(matches!(sent_frame(&seen[1]), Frame::Init { .. }));
    let hints = loopback_lan(&host.url);
    assert_eq!(handle.direct_hints(), Some(hints.clone()));
    assert_eq!(DirectHintStore::new(&dir.0).load(&room()), Some(hints));

    handle.command(Command::Quit).unwrap();
    running.await.unwrap();
}

async fn away_with_the_relay_down(dir: &Path, host: &Listening) -> (Handle, Driver, Arc<Clock>) {
    allow_lan(dir);
    DirectHintStore::new(dir)
        .save(&room(), &loopback_lan(&host.url))
        .unwrap();
    let (handle, mut driver, clock) = launch_on(dir, known_record(), Some(away()));
    memory(dir).record_failure(&host.url, &room(), "cellular", clock.now_ms());
    assert_eq!(driver.conn.state, State::Dialing);
    driver.conn_event(EventKind::Error, None);
    assert_eq!(driver.conn.state, State::Backoff);
    quiet_race(&mut driver, &clock).await;
    assert_eq!(driver.race.network, "cellular");
    (handle, driver, clock)
}

#[tokio::test]
async fn rejoining_the_hosts_network_races_direct_on_a_path_change_and_on_foreground() {
    for foreground in [false, true] {
        let dir = TempDir::new("rejoin");
        let mut host = probed().await;
        let (_handle, mut driver, clock) = away_with_the_relay_down(&dir.0, &host).await;
        assert!(!driver.race_poll());
        assert!(!driver.race_poll());
        driver.focus(true);
        quiet_race(&mut driver, &clock).await;
        assert!(host.quiet());

        clock.join(home());
        if foreground {
            driver.focus(true);
        } else {
            assert!(driver.race_poll());
        }
        assert_eq!(
            reached(&mut driver, &clock, &mut host).await["type"],
            "probe"
        );
        assert_eq!(driver.race.network, WIFI);
        assert_eq!(driver.conn.state, State::Backoff);

        until(&mut driver, "the direct leg holds the grant", |d| {
            d.direct.is_pending()
        })
        .await;
        let round = driver.race.round;
        driver.focus(true);
        driver.race_poll();
        assert_eq!(driver.race.round, round);
    }
}

#[tokio::test]
async fn a_backoff_expiry_races_direct_again_instead_of_dialing_only_the_relay() {
    let dir = TempDir::new("backoff-race");
    let mut host = probed().await;
    let (_handle, mut driver, clock) = away_with_the_relay_down(&dir.0, &host).await;

    clock.join(home());
    let generation = driver.conn.timer_generations[Timer::Backoff.index()];
    driver.timer_fired(Timer::Backoff, generation);
    assert_eq!(driver.conn.state, State::Dialing);
    assert_eq!(
        reached(&mut driver, &clock, &mut host).await["type"],
        "probe"
    );
    assert_eq!(driver.race.network, WIFI);

    until(&mut driver, "the direct leg holds the grant", |d| {
        d.direct.is_pending()
    })
    .await;
    let round = driver.race.round;
    driver.conn_event(EventKind::Error, None);
    let generation = driver.conn.timer_generations[Timer::Backoff.index()];
    driver.timer_fired(Timer::Backoff, generation);
    assert_eq!(driver.conn.state, State::Dialing);
    assert_eq!(driver.race.round, round);
}

type Browsers = Arc<Mutex<Vec<mpsc::UnboundedSender<String>>>>;

fn browsers(driver: &mut Driver) -> Browsers {
    let started = Browsers::default();
    let starts = started.clone();
    driver.race.browse = Box::new(move |host_key, _| {
        assert_eq!(host_key, wire::static_public(&HOST_X));
        let (tx, rx) = mpsc::unbounded_channel();
        starts.lock().unwrap().push(tx);
        let found = stream::unfold(rx, |mut rx| async move {
            rx.recv().await.map(|url: String| (url, rx))
        });
        Some(found.boxed())
    });
    started
}

#[tokio::test]
async fn a_paired_race_dials_an_address_bonjour_finds_once_unless_it_stalled_recently() {
    let dir = TempDir::new("bonjour");
    allow_lan(&dir.0);
    let (_handle, mut driver, clock) = start(&dir.0);
    let started = browsers(&mut driver);
    let mut stale = closing().await;
    let mut moved = probed().await;
    let mut stalled = silent().await;
    memory(&dir.0).record_failure(&stalled.url, &room(), WIFI, clock.now_ms());

    driver.race_begin(vec![stale.url.clone()], WIFI, false);
    let browser = started.lock().unwrap().pop().unwrap();
    for url in [&stalled.url, &moved.url, &moved.url, &stale.url] {
        browser.send(url.clone()).unwrap();
    }
    until(&mut driver, "the found address holds the grant", |d| {
        d.direct.is_pending()
    })
    .await;
    assert_eq!(driver.direct.active_url(), Some(moved.url.as_str()));
    assert_eq!(moved.next().await["type"], "probe");
    assert!(matches!(
        sent_frame(&moved.next().await),
        Frame::Init { .. }
    ));
    assert_eq!(stale.next().await["type"], "connected");
    until(&mut driver, "the stale leg fails", |d| {
        d.race.legs.is_empty()
    })
    .await;
    settle(&mut driver).await;
    assert!(moved.quiet());
    assert!(stalled.quiet());
    assert!(stale.quiet());
    assert!(driver.race.legs.is_empty());

    let generation = driver.direct.generation();
    driver.handle_direct_event(DirectEvent::Opened {
        generation,
        url: moved.url.clone(),
        peer: host_peer(),
        pq: false,
    });
    assert!(driver.race.browsing.is_none());
    settle(&mut driver).await;
    assert!(browser.is_closed());

    let old = driver.race.round;
    lose_direct(&mut driver);
    assert_ne!(driver.race.round, old);
    assert!(driver.race.browsing.is_some());
    let mut late = silent().await;
    driver.race_event(old, race::RaceEvent::Found(late.url.clone()));
    settle(&mut driver).await;
    assert!(late.quiet());
    driver.race_event(driver.race.round, race::RaceEvent::Found(late.url.clone()));
    assert_eq!(late.next().await["type"], "connected");
}

#[tokio::test]
async fn bonjour_browsing_needs_a_paired_race_with_the_local_network_and_ends_with_the_race() {
    let dir = TempDir::new("bonjour-not-allowed");
    let (_handle, mut driver, _clock) = start(&dir.0);
    let started = browsers(&mut driver);
    driver.race_begin(vec![], WIFI, false);
    assert!(started.lock().unwrap().is_empty());

    let dir = TempDir::new("bonjour-pairing");
    allow_lan(&dir.0);
    let (_handle, mut driver, _clock) = launch(&dir.0, code_record());
    let started = browsers(&mut driver);
    driver.race_begin(vec![], WIFI, false);
    assert!(started.lock().unwrap().is_empty());
    assert!(driver.race.browsing.is_none());

    let dir = TempDir::new("bonjour-ends");
    allow_lan(&dir.0);
    let (_handle, mut driver, _clock) = start(&dir.0);
    let started = browsers(&mut driver);
    driver.race_begin(vec![], WIFI, false);
    let won = started.lock().unwrap().pop().unwrap();
    assert!(driver.race.browsing.is_some());
    open_relay(&mut driver);
    assert!(driver.race.browsing.is_none());

    driver.race_begin(vec![], WIFI, true);
    let forgotten = started.lock().unwrap().pop().unwrap();
    assert!(driver.race.browsing.is_some());
    driver.pair_event(PairEvent::Forget);
    assert!(driver.race.browsing.is_none());
    settle(&mut driver).await;
    assert!(won.is_closed());
    assert!(forgotten.is_closed());
}

#[tokio::test]
async fn losing_the_local_network_mid_grant_ends_bonjour_and_dials_nothing_it_finds() {
    let off: fn(&mut Driver) = |driver| driver.set_local_network(false);
    let denied: fn(&mut Driver) = |driver| {
        driver.local_network_save(LocalNetwork {
            denied: true,
            ..driver.race.local
        });
    };
    for lose in [off, denied] {
        let dir = TempDir::new("bonjour-lost");
        allow_lan(&dir.0);
        let (_handle, mut driver, _clock) = start(&dir.0);
        let started = browsers(&mut driver);
        let mut host = probed().await;
        driver.race_begin(vec![host.url.clone()], WIFI, false);
        let browser = started.lock().unwrap().pop().unwrap();
        assert_eq!(host.next().await["type"], "probe");
        until(&mut driver, "the direct leg holds the grant", |d| {
            d.direct.is_pending()
        })
        .await;
        assert!(driver.race.browsing.is_some());
        let round = driver.race.round;

        lose(&mut driver);
        assert!(!driver.race.local.usable());
        assert!(driver.direct.is_pending());
        assert_eq!(driver.race.round, round);
        assert!(driver.race.browsing.is_none());

        let mut found = silent().await;
        let _ = browser.send(found.url.clone());
        driver.race_event(round, race::RaceEvent::Found(found.url.clone()));
        settle(&mut driver).await;
        assert!(found.quiet());
        assert!(driver.race.legs.is_empty());
        assert!(browser.is_closed());
    }
}

#[tokio::test]
async fn a_late_bonjour_result_is_dropped_while_the_local_network_is_off_pending_or_denied() {
    let unusable = [
        (false, true, false),
        (false, false, false),
        (true, true, true),
    ];
    for (allowed, explained, denied) in unusable {
        let dir = TempDir::new("bonjour-late");
        allow_lan(&dir.0);
        let (_handle, mut driver, _clock) = start(&dir.0);
        let _started = browsers(&mut driver);
        driver.race_begin(vec![], WIFI, false);
        assert!(driver.race.browsing.is_some());

        driver.race.local = LocalNetwork {
            allowed,
            explained,
            denied,
        };
        let mut found = silent().await;
        driver.race_event(driver.race.round, race::RaceEvent::Found(found.url.clone()));
        settle(&mut driver).await;
        assert!(found.quiet());
        assert!(driver.race.legs.is_empty());

        driver.race.local.allowed = true;
        driver.race.local.denied = false;
        driver.race_event(driver.race.round, race::RaceEvent::Found(found.url.clone()));
        assert_eq!(found.next().await["type"], "connected");
    }
}

fn losses() -> [Option<fn(&mut Driver)>; 3] {
    let off: fn(&mut Driver) = |driver| driver.set_local_network(false);
    let denied: fn(&mut Driver) = |driver| {
        driver.local_network_save(LocalNetwork {
            denied: true,
            ..driver.race.local
        });
    };
    [None, Some(off), Some(denied)]
}

async fn bonjour_grant(driver: &mut Driver, host: &mut Listening) {
    let started = browsers(driver);
    driver.race_begin(vec![], WIFI, false);
    let browser = started.lock().unwrap().pop().unwrap();
    browser.send(host.url.clone()).unwrap();
    until(driver, "the found address holds the grant", |d| {
        d.direct.is_pending()
    })
    .await;
    assert_eq!(driver.direct.active_url(), Some(host.url.as_str()));
    assert_eq!(host.next().await["type"], "probe");
    assert!(matches!(sent_frame(&host.next().await), Frame::Init { .. }));
}

async fn race_timer(driver: &mut Driver) {
    loop {
        let input = tokio::time::timeout(Duration::from_secs(5), driver.rx.recv())
            .await
            .expect("no race timer fired")
            .expect("the driver stopped");
        match input {
            Input::Direct(event) => driver.handle_direct_event(event),
            Input::Race(round, event) => return driver.race_event(round, event),
            _ => {}
        }
    }
}

#[tokio::test]
async fn a_pq_relaunch_of_a_bonjour_leg_dials_only_while_the_local_network_is_usable() {
    for lose in losses() {
        let dir = TempDir::new("pq-lan-relaunch");
        allow_lan(&dir.0);
        let (_handle, mut driver, _clock) = start(&dir.0);
        let mut host = probed().await;
        bonjour_grant(&mut driver, &mut host).await;
        let mut relay = deferred_relay(&mut driver);
        if let Some(lose) = lose {
            lose(&mut driver);
            assert!(!driver.race.local.usable());
            assert!(driver.direct.is_pending());
        }

        let generation = driver.direct.generation();
        driver.handle_direct_event(DirectEvent::PqUpgradeRequired { generation });
        assert!(pinned(&driver));
        assert!(matches!(
            sent_frame(&relay.try_recv_settled().unwrap().0),
            Frame::PqInit { .. }
        ));
        assert!(relay.try_recv_settled().is_none());
        assert!(!driver.direct.is_pending());
        assert_eq!(driver.race.granted, None);
        assert!(!driver.race.relay_deferred);

        if lose.is_none() {
            assert_eq!(leg_urls(&driver), [host.url.as_str()]);
            assert_eq!(host.next().await["type"], "probe");
        } else {
            assert!(driver.race.legs.is_empty());
            settle(&mut driver).await;
            assert!(host.quiet());
            assert!(driver.race.legs.is_empty());
            assert!(driver.race.waiting.is_empty());
        }
    }
}

#[tokio::test]
async fn a_refused_pq_relaunch_frees_the_grant_for_a_leg_that_needs_no_local_network() {
    let dir = TempDir::new("pq-lan-handoff");
    allow_lan(&dir.0);
    let (_handle, mut driver, _clock) = start(&dir.0);
    let mut host = probed().await;
    bonjour_grant(&mut driver, &mut host).await;
    assert_eq!(driver.conn.state, State::Dialing);
    driver.set_local_network(false);

    let mut other = probed().await;
    driver.race_event(
        driver.race.round,
        race::RaceEvent::Launch(other.url.clone()),
    );
    assert_eq!(other.next().await["type"], "probe");
    until(&mut driver, "the other leg waits for the grant", |d| {
        d.race.waiting.len() == 1
    })
    .await;
    assert_eq!(driver.direct.active_url(), Some(host.url.as_str()));

    let generation = driver.direct.generation();
    driver.handle_direct_event(DirectEvent::PqUpgradeRequired { generation });
    assert_eq!(driver.direct.active_url(), Some(other.url.as_str()));
    assert!(driver.direct.is_pending());
    assert!(driver.race.legs.is_empty());
    assert!(matches!(
        sent_frame(&other.next().await),
        Frame::PqInit { .. }
    ));
    assert_eq!(driver.conn.state, State::Dialing);
    settle(&mut driver).await;
    assert!(host.quiet());
}

#[tokio::test]
async fn a_staggered_lan_hint_launches_only_while_the_local_network_is_usable() {
    for lose in losses() {
        let dir = TempDir::new("stagger-lan");
        allow_lan(&dir.0);
        let (_handle, mut driver, clock) = start(&dir.0);
        let mut first = probed().await;
        let mut lan = probed().await;
        clock.join(home());
        driver.direct.save_hints(&room(), loopback_lan(&lan.url));
        open_relay(&mut driver);
        driver.race_start(false);
        assert_eq!(driver.race.lan_only.iter().collect::<Vec<_>>(), [&lan.url]);
        assert!(driver.race.legs.is_empty());

        driver.race_begin(vec![first.url.clone(), lan.url.clone()], WIFI, true);
        assert_eq!(first.next().await["type"], "probe");
        until(&mut driver, "the first leg holds the grant", |d| {
            d.direct.is_pending()
        })
        .await;
        assert_eq!(driver.direct.active_url(), Some(first.url.as_str()));
        assert_eq!(clock.pending(), [STAGGER, GRACE]);
        let round = driver.race.round;
        if let Some(lose) = lose {
            lose(&mut driver);
            assert!(!driver.race.local.usable());
        }
        assert_eq!(driver.race.round, round);

        clock.fire(STAGGER);
        race_timer(&mut driver).await;
        if lose.is_none() {
            assert_eq!(leg_urls(&driver), [lan.url.as_str()]);
            assert_eq!(lan.next().await["type"], "probe");
        } else {
            assert!(driver.race.legs.is_empty());
            settle(&mut driver).await;
            assert!(lan.quiet());
            assert!(driver.race.legs.is_empty());
        }
    }
}

fn on_the_tailnet() -> Network {
    (
        vec![
            LocalInterface::new("en0", "127.0.0.5", 8, true),
            LocalInterface::new("utun4", "100.64.0.5", 10, true),
        ],
        WIFI,
    )
}

fn every_hint(url: &str) -> DirectHints {
    DirectHints::new(
        port(url),
        vec![LanHint {
            address: "127.0.0.1".into(),
            prefix: 8,
        }],
        vec![TailscaleHint {
            address: "100.64.0.9".into(),
        }],
        Some("gateway.tail0.ts.net".into()),
    )
}

struct Gated {
    handle: Handle,
    driver: Driver,
    clock: Arc<Clock>,
    started: Browsers,
    host: Listening,
}
impl Gated {
    fn dials_only_the_relay(&mut self) {
        assert_eq!(self.driver.conn.state, State::Dialing);
        self.spawned_no_direct_probe();
    }
    fn spawned_no_direct_probe(&mut self) {
        let driver = &self.driver;
        let planned = driver
            .direct
            .candidates(&self.clock.interfaces(), true, false);
        assert_eq!(planned, CandidatePlan::default());
        let explicit = Some(self.host.url.clone());
        assert_eq!(driver.direct.select_candidate(explicit, true), None);
        assert_eq!(driver.direct.select_candidate(None, true), None);
        assert!(driver.race.legs.is_empty());
        assert!(driver.race.waiting.is_empty());
        assert_eq!(driver.race.granted, None);
        assert!(driver.race.browsing.is_none());
        assert!(!driver.direct.is_pending());
        assert!(!driver.direct.is_open());
        assert_eq!(driver.direct.active_url(), None);
        assert!(self.started.lock().unwrap().is_empty());
        assert!(self.clock.pending().is_empty());
        assert_eq!(self.handle.direct_route(), DirectRoute::Relay);
        assert!(self.host.quiet());
    }
}

async fn paired_with_every_hint(dir: &Path) -> Gated {
    allow_lan(dir);
    let host = closing().await;
    let hints = every_hint(&host.url);
    let network = on_the_tailnet();
    let port = port(&host.url);
    let ungated = plan(Some(&hints), &network.0, true, true, false, DEFAULT_PORT);
    assert_eq!(
        ungated.candidates,
        [
            format!("ws://127.0.0.1:{DEFAULT_PORT}"),
            format!("ws://[::1]:{DEFAULT_PORT}"),
            host.url.clone(),
            format!("ws://100.64.0.9:{port}"),
            format!("ws://gateway.tail0.ts.net:{port}"),
        ]
    );
    DirectHintStore::new(dir).save(&room(), &hints).unwrap();
    let clock = Clock::new(dir, 1_000_000, Some(network));
    let (handle, mut driver) =
        Driver::new(clock.clone(), Box::new(Plain), DIRECT_OFF, "test", |_| {});
    let started = browsers(&mut driver);
    driver.store.save(&known_record()).unwrap();
    driver.launch();
    assert_eq!(driver.pairing, pairing::State::Paired);
    assert_eq!(driver.direct.hints(), Some(&hints));
    assert!(driver.race.local.usable());
    Gated {
        handle,
        driver,
        clock,
        started,
        host,
    }
}

#[tokio::test]
async fn the_snapshot_offers_the_local_network_toggle_only_while_direct_is_enabled() {
    for (options, offered) in [(DIRECT_OFF, false), (DIRECT_ON, true)] {
        let dir = TempDir::new("toggle-gate");
        let clock = Clock::new(&dir.0, 1_000_000, None);
        let (handle, mut driver) = Driver::new(clock, Box::new(Plain), options, "test", |_| {});
        driver.race.browse = Box::new(|_, _| None);
        driver.store.save(&known_record()).unwrap();
        driver.launch();
        assert_eq!(driver.pairing, pairing::State::Paired);
        open_relay(&mut driver);
        driver.publish();

        let snapshot = handle.snapshot();
        assert_eq!(snapshot.local_network.is_some(), offered);
        assert_eq!(
            snapshot.local_network.map(|view| view.explainer),
            offered.then_some(ASKS)
        );
        let json = serde_json::to_value(handle.snapshot()).unwrap();
        assert_eq!(json.get("localNetwork").is_some(), offered);
    }
}

#[test]
fn direct_is_off_unless_the_options_enable_it() {
    assert!(!Options::default().direct_enabled);
}

#[tokio::test]
async fn with_direct_off_a_paired_race_with_every_hint_type_dials_only_the_relay() {
    let dir = TempDir::new("direct-off");
    let mut gated = paired_with_every_hint(&dir.0).await;
    gated.dials_only_the_relay();

    for prefer_direct in [false, true] {
        idle(&mut gated.driver);
        gated.driver.race_start(prefer_direct);
        gated.dials_only_the_relay();
    }

    let url = gated.host.url.clone();
    let round = gated.driver.race.round;
    gated
        .driver
        .race_event(round, race::RaceEvent::Found(url.clone()));
    gated.dials_only_the_relay();
    gated
        .driver
        .race_event(round, race::RaceEvent::Launch(url.clone()));
    gated.dials_only_the_relay();
    assert!(!gated.driver.race_launch(url.clone()));
    gated.dials_only_the_relay();

    gated.driver.connect_direct(None);
    gated.dials_only_the_relay();
    gated.driver.connect_direct(Some(url.clone()));
    gated.dials_only_the_relay();
    gated.driver.start_direct(url.clone());
    gated.dials_only_the_relay();

    open_relay(&mut gated.driver);
    gated.driver.direct.save_hints(&room(), every_hint(&url));
    gated.driver.race_hints();
    assert_eq!(gated.driver.conn.state, State::Open);
    gated.spawned_no_direct_probe();
}

#[tokio::test]
async fn with_direct_off_a_pq_kex_1_advertisement_redials_only_the_relay() {
    let dir = TempDir::new("direct-off-pq");
    let mut gated = paired_with_every_hint(&dir.0).await;
    gated.dials_only_the_relay();
    assert!(!pinned(&gated.driver));

    gated.driver.conn.state = State::Handshaking { keys: true };
    advertise_pq_over_the_relay(&mut gated.driver);
    assert!(pinned(&gated.driver));
    gated.dials_only_the_relay();

    let generation = gated.driver.direct.generation();
    gated
        .driver
        .handle_direct_event(DirectEvent::PqUpgradeRequired { generation });
    gated.dials_only_the_relay();

    let url = gated.host.url.clone();
    assert!(!gated.driver.race_launch(url.clone()));
    gated.dials_only_the_relay();
    gated.driver.start_direct(url.clone());
    gated.dials_only_the_relay();
    let round = gated.driver.race.round;
    gated
        .driver
        .race_event(round, race::RaceEvent::Found(url.clone()));
    gated.dials_only_the_relay();
    gated.driver.race_event(round, race::RaceEvent::Launch(url));
    gated.dials_only_the_relay();

    for prefer_direct in [false, true] {
        idle(&mut gated.driver);
        gated.driver.race_start(prefer_direct);
        gated.dials_only_the_relay();
    }
    assert!(gated.driver.conn.pq);
}
