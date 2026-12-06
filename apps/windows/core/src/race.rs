use crate::{
    direct::LocalInterface,
    store::{atomic_replace, write_synced},
};
use serde::{Deserialize, Serialize};
use std::{collections::BTreeMap, fs, io, path::PathBuf, time::Duration};

pub const RELAY_KEY: &str = "relay";
pub const STAGGER: Duration = Duration::from_millis(50);
pub const HEAD_START: Duration = Duration::from_millis(300);
pub const DIRECT_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(3);
pub const DIRECT_FAILURE_LIFETIME: Duration = Duration::from_secs(10 * 60);
pub const QUICK_SESSION: Duration = Duration::from_secs(10);
pub const MAX_PAUSE: Duration = Duration::from_secs(30);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Start {
    pub index: usize,
    pub delay: Duration,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Plan {
    pub direct: Vec<Start>,
    pub relay: Duration,
}

impl Plan {
    pub fn prefer_direct(mut self) -> Self {
        if !self.direct.is_empty() {
            self.relay = self.relay.max(HEAD_START);
        }
        self
    }
}

pub fn plan(direct: &[String], last_winner: Option<&str>) -> Plan {
    let mut order: Vec<usize> = (0..direct.len()).collect();
    let won = last_winner.and_then(|winner| direct.iter().position(|url| url == winner));
    if let Some(won) = won {
        order.remove(won);
        order.insert(0, won);
    }
    Plan {
        direct: order
            .into_iter()
            .enumerate()
            .map(|(place, index)| Start {
                index,
                delay: STAGGER * place as u32,
            })
            .collect(),
        relay: if won.is_some() {
            HEAD_START
        } else {
            Duration::ZERO
        },
    }
}

pub fn quick_losses(previous: u32, lived: Duration) -> u32 {
    if lived < QUICK_SESSION {
        previous.saturating_add(1)
    } else {
        0
    }
}

pub fn pause(quick_losses: u32) -> Duration {
    if quick_losses < 2 {
        return Duration::ZERO;
    }
    MAX_PAUSE.min(Duration::from_secs(1 << (quick_losses - 2).min(5)))
}

pub fn link_kind(name: &str, hardware: Option<&str>) -> &'static str {
    match hardware {
        Some("IEEE80211") => return "wifi",
        Some("Ethernet") => return "wired",
        Some("WWAN") => return "cellular",
        Some(_) => return "other",
        None => {}
    }
    let name = name.to_lowercase();
    let has = |words: &[&str]| words.iter().any(|word| name.contains(word));
    let starts = |words: &[&str]| words.iter().any(|word| name.starts_with(word));
    if has(&["wi-fi", "wifi", "wlan", "wireless"]) || starts(&["wl"]) {
        "wifi"
    } else if has(&["cellular", "wwan", "mobile"]) || starts(&["ww", "rmnet", "pdp"]) {
        "cellular"
    } else if has(&["ethernet"]) || starts(&["eth", "en"]) {
        "wired"
    } else {
        "other"
    }
}

pub fn network_kind<'a>(links: impl IntoIterator<Item = &'a str>) -> &'static str {
    let links: Vec<&str> = links.into_iter().collect();
    ["wifi", "wired", "cellular"]
        .into_iter()
        .find(|kind| links.contains(kind))
        .unwrap_or(if links.is_empty() { "none" } else { "other" })
}

fn routable(interface: &LocalInterface) -> bool {
    let address = interface.address.to_ascii_lowercase();
    interface.up
        && !["127.", "169.254.", "fe80:"]
            .iter()
            .any(|prefix| address.starts_with(prefix))
        && address != "::1"
}

pub fn current_network_kind() -> &'static str {
    let hardware = hardware_kinds();
    let links: Vec<&str> = LocalInterface::current()
        .iter()
        .filter(|interface| routable(interface))
        .map(|interface| {
            if interface.is_vpn() {
                "other"
            } else {
                link_kind(
                    &interface.name,
                    hardware.get(&interface.name).map(String::as_str),
                )
            }
        })
        .collect();
    network_kind(links)
}

#[cfg(target_os = "macos")]
fn hardware_kinds() -> BTreeMap<String, String> {
    use core_foundation::{
        array::{CFArray, CFArrayRef},
        base::{CFType, TCFType},
        string::{CFString, CFStringRef},
    };
    use std::ffi::c_void;

    #[link(name = "SystemConfiguration", kind = "framework")]
    extern "C" {
        fn SCNetworkInterfaceCopyAll() -> CFArrayRef;
        fn SCNetworkInterfaceGetBSDName(interface: *const c_void) -> CFStringRef;
        fn SCNetworkInterfaceGetInterfaceType(interface: *const c_void) -> CFStringRef;
    }

    // SAFETY: the copied array follows the create rule and is released once by the wrapper; each item is a live SCNetworkInterface owned by that array, and the two getters return strings owned by the interface, retained here before use and checked for null.
    unsafe {
        let all = SCNetworkInterfaceCopyAll();
        if all.is_null() {
            return BTreeMap::new();
        }
        CFArray::<CFType>::wrap_under_create_rule(all)
            .iter()
            .filter_map(|interface| {
                let raw = interface.as_CFTypeRef();
                let name = SCNetworkInterfaceGetBSDName(raw);
                let kind = SCNetworkInterfaceGetInterfaceType(raw);
                (!name.is_null() && !kind.is_null()).then(|| {
                    (
                        CFString::wrap_under_get_rule(name).to_string(),
                        CFString::wrap_under_get_rule(kind).to_string(),
                    )
                })
            })
            .collect()
    }
}

#[cfg(not(target_os = "macos"))]
fn hardware_kinds() -> BTreeMap<String, String> {
    let Ok(entries) = fs::read_dir("/sys/class/net") else {
        return BTreeMap::new();
    };
    entries
        .flatten()
        .filter(|entry| entry.path().join("wireless").exists())
        .map(|entry| {
            (
                entry.file_name().to_string_lossy().into_owned(),
                "IEEE80211".to_owned(),
            )
        })
        .collect()
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
struct Remembered {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    winner: Option<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    failures: BTreeMap<String, u64>,
}

type Rooms = BTreeMap<String, BTreeMap<String, Remembered>>;

const FILE: &str = "race.json";
const TMP: &str = "race.json.tmp";

fn recent(failed_at: u64, now_ms: u64) -> bool {
    now_ms.saturating_sub(failed_at) < DIRECT_FAILURE_LIFETIME.as_millis() as u64
}

#[derive(Clone, Debug)]
pub struct RaceMemory {
    dir: PathBuf,
}

impl RaceMemory {
    pub fn new(dir: impl Into<PathBuf>) -> Self {
        Self { dir: dir.into() }
    }

    fn read(&self) -> Rooms {
        fs::read(self.dir.join(FILE))
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default()
    }

    fn write(&self, rooms: &Rooms) -> io::Result<()> {
        let path = self.dir.join(FILE);
        if rooms.is_empty() {
            return match fs::remove_file(path) {
                Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e),
                _ => Ok(()),
            };
        }
        fs::create_dir_all(&self.dir)?;
        let tmp = self.dir.join(TMP);
        let result = write_synced(&tmp, &serde_json::to_vec(rooms)?)
            .and_then(|()| atomic_replace(&tmp, &path));
        if result.is_err() {
            let _ = fs::remove_file(&tmp);
        }
        result
    }

    fn remembered(&self, room: &str, network: &str) -> Remembered {
        self.read()
            .get(room)
            .and_then(|networks| networks.get(network))
            .cloned()
            .unwrap_or_default()
    }

    fn update(&self, room: &str, network: &str, change: impl FnOnce(&mut Remembered)) {
        let mut rooms = self.read();
        let before = rooms.clone();
        change(
            rooms
                .entry(room.to_owned())
                .or_default()
                .entry(network.to_owned())
                .or_default(),
        );
        for networks in rooms.values_mut() {
            networks.retain(|_, remembered| *remembered != Remembered::default());
        }
        rooms.retain(|_, networks| !networks.is_empty());
        if rooms != before {
            let _ = self.write(&rooms);
        }
    }

    pub fn winner(&self, room: &str, network: &str) -> Option<String> {
        self.remembered(room, network).winner
    }

    pub fn record_winner(&self, key: &str, room: &str, network: &str) {
        self.update(room, network, |remembered| {
            remembered.winner = Some(key.to_owned());
            remembered.failures.remove(key);
        });
    }

    pub fn failed_at(&self, key: &str, room: &str, network: &str) -> Option<u64> {
        self.remembered(room, network).failures.get(key).copied()
    }

    pub fn recently_failed(&self, key: &str, room: &str, network: &str, now_ms: u64) -> bool {
        self.failed_at(key, room, network)
            .is_some_and(|at| recent(at, now_ms))
    }

    pub fn record_failure(&self, key: &str, room: &str, network: &str, at_ms: u64) {
        self.update(room, network, |remembered| {
            remembered.failures.retain(|_, at| recent(*at, at_ms));
            remembered.failures.insert(key.to_owned(), at_ms);
        });
    }

    pub fn forget(&self, room: &str) {
        let mut rooms = self.read();
        if rooms.remove(room).is_some() {
            let _ = self.write(&rooms);
        }
        let _ = fs::remove_file(self.dir.join(TMP));
    }
}
