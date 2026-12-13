use crate::{
    direct::{on_lan, DirectHints, LocalInterface},
    store::{atomic_replace, write_synced},
};
use serde::{Deserialize, Serialize};
use std::{
    fs, io,
    net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, UdpSocket},
    path::PathBuf,
};

const FILE: &str = "local-network.json";
const TMP: &str = "local-network.json.tmp";

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct LocalNetwork {
    pub allowed: bool,
    pub explained: bool,
    pub denied: bool,
}

impl LocalNetwork {
    pub fn usable(&self) -> bool {
        self.allowed && !self.denied
    }
}

#[derive(Clone, Debug)]
pub struct LocalNetworkStore {
    dir: PathBuf,
}

impl LocalNetworkStore {
    pub fn new(dir: impl Into<PathBuf>) -> Self {
        Self { dir: dir.into() }
    }

    pub fn load(&self) -> LocalNetwork {
        fs::read(self.dir.join(FILE))
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default()
    }

    pub fn save(&self, flags: &LocalNetwork) -> io::Result<()> {
        fs::create_dir_all(&self.dir)?;
        let tmp = self.dir.join(TMP);
        let result = write_synced(&tmp, &serde_json::to_vec(flags)?)
            .and_then(|()| atomic_replace(&tmp, &self.dir.join(FILE)));
        if result.is_err() {
            let _ = fs::remove_file(&tmp);
        }
        result
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalNetworkView {
    pub allowed: bool,
    pub denied: bool,
    pub explainer: bool,
}

pub fn explainer_due(paired: bool, is_demo: bool, explained: bool, ready: bool) -> bool {
    paired && !is_demo && !explained && ready
}

pub fn pairing_explainer_due(
    pairing: bool,
    relay_unreachable: bool,
    lan_hints: bool,
    explained: bool,
    denied: bool,
) -> bool {
    pairing && relay_unreachable && lan_hints && !explained && !denied
}

pub fn explainer_shown(asks: bool, due: bool) -> bool {
    asks && due
}

pub const ASKS: bool = cfg!(target_os = "macos");

pub fn blocked(address: &str, port: u16) -> bool {
    let Ok(ip) = address.parse::<IpAddr>() else {
        return false;
    };
    let local: SocketAddr = match ip {
        IpAddr::V4(_) => (Ipv4Addr::UNSPECIFIED, 0).into(),
        IpAddr::V6(_) => (Ipv6Addr::UNSPECIFIED, 0).into(),
    };
    UdpSocket::bind(local)
        .and_then(|socket| {
            socket.connect((ip, port))?;
            socket.send(&[0])
        })
        .is_err_and(|e| e.kind() == io::ErrorKind::HostUnreachable)
}

pub fn probe_denied(hints: Option<&DirectHints>) -> Option<bool> {
    if !ASKS {
        return None;
    }
    let hints = hints?;
    let interfaces = LocalInterface::current();
    let mut reachable = hints
        .lan
        .iter()
        .filter(|hint| on_lan(&hint.address, &interfaces))
        .map(|hint| blocked(&hint.address, hints.port))
        .peekable();
    reachable.peek()?;
    Some(reachable.all(|blocked| blocked))
}
