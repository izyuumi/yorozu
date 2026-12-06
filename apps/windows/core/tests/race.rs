use std::{path::PathBuf, time::Duration};
use yorozu_core::{
    connection::State,
    local_network::{
        explainer_due, explainer_shown, pairing_explainer_due, LocalNetwork, LocalNetworkStore,
    },
    race::{
        current_network_kind, link_kind, network_kind, pause, plan, quick_losses, Plan, RaceMemory,
        Start, DIRECT_FAILURE_LIFETIME, DIRECT_HANDSHAKE_TIMEOUT, HEAD_START, MAX_PAUSE,
        QUICK_SESSION, RELAY_KEY, STAGGER,
    },
};

const ROOM: &str = "room-a";
const LIFETIME_MS: u64 = 10 * 60 * 1000;

fn direct() -> Vec<String> {
    vec!["ws://127.0.0.1:8738".into(), "ws://[::1]:8738".into()]
}

fn start(index: usize, ms: u64) -> Start {
    Start {
        index,
        delay: Duration::from_millis(ms),
    }
}

struct TempDir(PathBuf);
impl TempDir {
    fn new() -> Self {
        Self(std::env::temp_dir().join(format!("yorozu-race-{}", uuid::Uuid::new_v4())))
    }
}
impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[test]
fn constants_match_the_swift_policy() {
    assert_eq!(RELAY_KEY, "relay");
    assert_eq!(STAGGER, Duration::from_millis(50));
    assert_eq!(HEAD_START, Duration::from_millis(300));
    assert_eq!(DIRECT_HANDSHAKE_TIMEOUT, Duration::from_secs(3));
    assert_eq!(DIRECT_FAILURE_LIFETIME, Duration::from_secs(600));
    assert_eq!(QUICK_SESSION, Duration::from_secs(10));
    assert_eq!(MAX_PAUSE, Duration::from_secs(30));
}

#[test]
fn without_history_everything_starts_at_once_but_the_stagger() {
    assert_eq!(
        plan(&direct(), None),
        Plan {
            direct: vec![start(0, 0), start(1, 50)],
            relay: Duration::ZERO,
        }
    );
}

#[test]
fn a_direct_winner_goes_first_and_the_relay_waits() {
    let direct = direct();
    assert_eq!(
        plan(&direct, Some(&direct[1])),
        Plan {
            direct: vec![start(1, 0), start(0, 50)],
            relay: Duration::from_millis(300),
        }
    );
    assert_eq!(
        plan(&direct, Some(&direct[0])),
        Plan {
            direct: vec![start(0, 0), start(1, 50)],
            relay: Duration::from_millis(300),
        }
    );
}

#[test]
fn the_candidates_after_the_winner_follow_50ms_apart() {
    let mut three = direct();
    three.push("ws://192.168.1.2:8738".into());
    assert_eq!(
        plan(&three, Some(&three[2])).direct,
        [start(2, 0), start(0, 50), start(1, 100)]
    );
}

#[test]
fn a_relay_winner_starts_first() {
    assert_eq!(
        plan(&direct(), Some(RELAY_KEY)),
        Plan {
            direct: vec![start(0, 0), start(1, 50)],
            relay: Duration::ZERO,
        }
    );
}

#[test]
fn a_stale_or_unknown_winner_is_no_history() {
    let direct = direct();
    let none = plan(&direct, None);
    assert_eq!(plan(&direct, Some("ws://10.0.0.9:8738")), none);
    assert_eq!(plan(&direct, Some("")), none);
    assert_eq!(
        plan(&[], Some(&direct[0])),
        Plan {
            direct: vec![],
            relay: Duration::ZERO,
        }
    );
}

#[test]
fn preferring_direct_holds_the_relay_back_only_when_there_is_a_candidate() {
    let direct = direct();
    assert_eq!(plan(&direct, None).prefer_direct().relay, HEAD_START);
    assert_eq!(
        plan(&direct, Some(&direct[0])).prefer_direct().relay,
        HEAD_START
    );
    assert_eq!(plan(&[], None).prefer_direct().relay, Duration::ZERO);
}

#[test]
fn quick_losses_back_off_up_to_30s() {
    let pauses: Vec<u64> = (0..=9).map(|n| pause(n).as_secs()).collect();
    assert_eq!(pauses, [0, 0, 1, 2, 4, 8, 16, 30, 30, 30]);
    assert_eq!(pause(1000), Duration::from_secs(30));
    assert_eq!(pause(u32::MAX), Duration::from_secs(30));
}

#[test]
fn a_long_session_resets_the_count() {
    assert_eq!(quick_losses(0, Duration::from_secs(3)), 1);
    assert_eq!(quick_losses(1, Duration::from_millis(9_999)), 2);
    assert_eq!(quick_losses(5, Duration::from_secs(10)), 0);
    assert_eq!(quick_losses(5, Duration::from_secs(600)), 0);
}

#[test]
fn network_kind_prefers_wifi_then_wired_then_cellular() {
    assert_eq!(network_kind([]), "none");
    assert_eq!(network_kind(["other", "wired", "wifi"]), "wifi");
    assert_eq!(network_kind(["cellular", "wired"]), "wired");
    assert_eq!(network_kind(["other", "cellular"]), "cellular");
    assert_eq!(network_kind(["other"]), "other");
    assert!(["wifi", "wired", "cellular", "other", "none"].contains(&current_network_kind()));
}

#[test]
fn link_kind_trusts_the_hardware_type_over_the_name() {
    assert_eq!(link_kind("en0", Some("IEEE80211")), "wifi");
    assert_eq!(link_kind("en0", Some("Ethernet")), "wired");
    assert_eq!(link_kind("pdp_ip0", Some("WWAN")), "cellular");
    assert_eq!(link_kind("bridge0", Some("Bridge")), "other");
    assert_eq!(link_kind("wlp2s0", None), "wifi");
    assert_eq!(link_kind("Wi-Fi 2", None), "wifi");
    assert_eq!(link_kind("enp3s0", None), "wired");
    assert_eq!(link_kind("Ethernet", None), "wired");
    assert_eq!(link_kind("wwan0", None), "cellular");
    assert_eq!(link_kind("Cellular", None), "cellular");
    assert_eq!(link_kind("docker0", None), "other");
}

#[test]
fn stall_memory_records_recalls_and_expires_after_ten_minutes() {
    let dir = TempDir::new();
    let memory = RaceMemory::new(&dir.0);
    let url = "ws://192.168.1.2:8738";
    assert_eq!(memory.failed_at(url, ROOM, "wifi"), None);
    assert!(!memory.recently_failed(url, ROOM, "wifi", 1_000));
    assert!(!dir.0.exists());

    memory.record_failure(url, ROOM, "wifi", 1_000);
    assert_eq!(
        RaceMemory::new(&dir.0).failed_at(url, ROOM, "wifi"),
        Some(1_000)
    );
    assert!(memory.recently_failed(url, ROOM, "wifi", 1_000));
    assert!(memory.recently_failed(url, ROOM, "wifi", 1_000 + LIFETIME_MS - 1));
    assert!(!memory.recently_failed(url, ROOM, "wifi", 1_000 + LIFETIME_MS));
    assert!(!memory.recently_failed(url, ROOM, "wired", 1_000));
    assert!(!memory.recently_failed(url, "room-b", "wifi", 1_000));
    assert!(!memory.recently_failed("ws://192.168.1.3:8738", ROOM, "wifi", 1_000));
}

#[test]
fn recording_a_failure_drops_the_expired_ones_on_that_network() {
    let dir = TempDir::new();
    let memory = RaceMemory::new(&dir.0);
    memory.record_failure("ws://10.0.0.1:8738", ROOM, "wifi", 1_000);
    memory.record_failure("ws://10.0.0.2:8738", ROOM, "wifi", 2_000);
    memory.record_failure("ws://10.0.0.3:8738", ROOM, "wifi", 1_500 + LIFETIME_MS);
    assert_eq!(memory.failed_at("ws://10.0.0.1:8738", ROOM, "wifi"), None);
    assert_eq!(
        memory.failed_at("ws://10.0.0.2:8738", ROOM, "wifi"),
        Some(2_000)
    );
    assert_eq!(
        memory.failed_at("ws://10.0.0.3:8738", ROOM, "wifi"),
        Some(1_500 + LIFETIME_MS)
    );
}

#[test]
fn the_last_winner_is_kept_per_room_and_network() {
    let dir = TempDir::new();
    let memory = RaceMemory::new(&dir.0);
    assert_eq!(memory.winner(ROOM, "wifi"), None);
    memory.record_winner("ws://192.168.1.2:8738", ROOM, "wifi");
    memory.record_winner(RELAY_KEY, ROOM, "cellular");
    memory.record_winner(RELAY_KEY, "room-b", "wifi");
    let reopened = RaceMemory::new(&dir.0);
    assert_eq!(
        reopened.winner(ROOM, "wifi").as_deref(),
        Some("ws://192.168.1.2:8738")
    );
    assert_eq!(reopened.winner(ROOM, "cellular").as_deref(), Some("relay"));
    assert_eq!(reopened.winner(ROOM, "wired"), None);
    memory.record_winner(RELAY_KEY, ROOM, "wifi");
    assert_eq!(reopened.winner(ROOM, "wifi").as_deref(), Some("relay"));
}

#[test]
fn a_winner_is_no_longer_a_stalled_candidate() {
    let dir = TempDir::new();
    let memory = RaceMemory::new(&dir.0);
    let url = "ws://192.168.1.2:8738";
    memory.record_failure(url, ROOM, "wifi", 1_000);
    memory.record_failure("ws://192.168.1.3:8738", ROOM, "wifi", 1_000);
    memory.record_winner(url, ROOM, "wifi");
    assert_eq!(memory.failed_at(url, ROOM, "wifi"), None);
    assert_eq!(
        memory.failed_at("ws://192.168.1.3:8738", ROOM, "wifi"),
        Some(1_000)
    );
}

#[test]
fn forgetting_a_room_drops_its_winners_and_failures_and_nothing_else() {
    let dir = TempDir::new();
    let memory = RaceMemory::new(&dir.0);
    let url = "ws://192.168.1.2:8738";
    memory.record_winner(url, ROOM, "wifi");
    memory.record_failure(url, ROOM, "wired", 1_000);
    memory.record_winner(RELAY_KEY, "room-b", "wifi");

    memory.forget(ROOM);
    assert_eq!(memory.winner(ROOM, "wifi"), None);
    assert_eq!(memory.failed_at(url, ROOM, "wired"), None);
    assert_eq!(memory.winner("room-b", "wifi").as_deref(), Some("relay"));

    memory.forget("room-b");
    assert!(!dir.0.join("race.json").exists());
    memory.forget("room-b");
}

#[test]
fn the_memory_file_holds_only_rooms_networks_urls_and_times() {
    let dir = TempDir::new();
    let memory = RaceMemory::new(&dir.0);
    memory.record_winner("ws://192.168.1.2:8738", ROOM, "wifi");
    memory.record_failure("ws://192.168.1.3:8738", ROOM, "wifi", 7);
    let text = std::fs::read_to_string(dir.0.join("race.json")).unwrap();
    assert_eq!(
        text,
        r#"{"room-a":{"wifi":{"winner":"ws://192.168.1.2:8738","failures":{"ws://192.168.1.3:8738":7}}}}"#
    );
}

#[test]
fn a_damaged_memory_file_reads_as_no_history() {
    let dir = TempDir::new();
    std::fs::create_dir_all(&dir.0).unwrap();
    std::fs::write(dir.0.join("race.json"), b"not json").unwrap();
    let memory = RaceMemory::new(&dir.0);
    assert_eq!(memory.winner(ROOM, "wifi"), None);
    memory.record_winner(RELAY_KEY, ROOM, "wifi");
    assert_eq!(memory.winner(ROOM, "wifi").as_deref(), Some("relay"));
}

#[test]
fn explainer_shows_once_the_first_session_is_ready() {
    assert!(explainer_due(true, false, false, true));
}

#[test]
fn explainer_waits_for_a_ready_session() {
    let waiting = [
        State::Idle(None),
        State::Backoff,
        State::Dialing,
        State::AwaitNonce,
        State::Joining,
        State::Joined,
        State::Handshaking { keys: false },
        State::Handshaking { keys: true },
    ];
    for state in waiting {
        assert!(
            !explainer_due(true, false, false, state == State::Open),
            "{state:?}"
        );
    }
}

#[test]
fn explainer_skips_unpaired_demo_and_explained() {
    assert!(!explainer_due(false, false, false, true));
    assert!(!explainer_due(true, true, false, true));
    assert!(!explainer_due(true, false, true, true));
}

#[test]
fn scan_time_explainer_shows_while_pairing_without_the_relay() {
    assert!(pairing_explainer_due(true, true, true, false, false));
}

#[test]
fn scan_time_explainer_needs_every_condition() {
    assert!(!pairing_explainer_due(false, true, true, false, false));
    assert!(!pairing_explainer_due(true, false, true, false, false));
    assert!(!pairing_explainer_due(true, true, false, false, false));
    assert!(!pairing_explainer_due(true, true, true, true, false));
    assert!(!pairing_explainer_due(true, true, true, false, true));
}

#[test]
fn the_explainer_is_only_shown_where_the_system_asks_for_local_network_access() {
    assert!(explainer_shown(true, true));
    assert!(!explainer_shown(false, true));
    assert!(!explainer_shown(true, false));
}

#[test]
fn local_network_flags_default_off_and_survive_a_restart() {
    let dir = TempDir::new();
    let store = LocalNetworkStore::new(&dir.0);
    assert_eq!(store.load(), LocalNetwork::default());
    assert!(!store.load().usable());
    assert!(!dir.0.exists());

    let flags = LocalNetwork {
        allowed: true,
        explained: true,
        denied: false,
    };
    store.save(&flags).unwrap();
    assert_eq!(LocalNetworkStore::new(&dir.0).load(), flags);
    assert!(flags.usable());
    assert!(!LocalNetwork {
        denied: true,
        ..flags
    }
    .usable());
    assert_eq!(
        std::fs::read_to_string(dir.0.join("local-network.json")).unwrap(),
        r#"{"allowed":true,"explained":true,"denied":false}"#
    );

    std::fs::write(dir.0.join("local-network.json"), b"{").unwrap();
    assert_eq!(store.load(), LocalNetwork::default());
}
