use super::hints::{direct_url, ip_bytes, subnet_contains, DirectHints};
use if_addrs::IfAddr;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use url::Url;

const TAILSCALE_V4: ([u8; 4], u8) = ([100, 64, 0, 0], 10);
const TAILSCALE_V6: ([u8; 16], u8) = (
    [
        0xfd, 0x7a, 0x11, 0x5c, 0xa1, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    ],
    48,
);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DirectRoute {
    Wifi,
    LocalNetwork,
    Tailscale,
    ThisMac,
    Relay,
}

impl DirectRoute {
    pub fn of(url: Option<&str>, network: &str) -> Self {
        let Some(parsed) = url.and_then(|s| Url::parse(s).ok()) else {
            return Self::Relay;
        };
        let host = parsed
            .host_str()
            .unwrap_or("")
            .trim_start_matches('[')
            .trim_end_matches(']')
            .to_ascii_lowercase();
        if matches!(host.as_str(), "127.0.0.1" | "::1" | "localhost") {
            return Self::ThisMac;
        }
        if is_tailscale(&host) || host.ends_with(".ts.net") {
            return Self::Tailscale;
        }
        if network == "wifi" {
            Self::Wifi
        } else {
            Self::LocalNetwork
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LocalInterface {
    pub name: String,
    pub address: String,
    pub prefix: u8,
    pub up: bool,
}

impl LocalInterface {
    pub fn new(name: impl Into<String>, address: impl Into<String>, prefix: u8, up: bool) -> Self {
        Self {
            name: name.into(),
            address: address.into(),
            prefix,
            up,
        }
    }

    pub fn is_vpn(&self) -> bool {
        let lower = self.name.to_ascii_lowercase();
        ["utun", "ipsec", "ppp", "tailscale", "wg", "tun"]
            .iter()
            .any(|prefix| lower.starts_with(prefix))
    }

    pub fn current() -> Vec<Self> {
        let Ok(list) = if_addrs::get_if_addrs() else {
            return Vec::new();
        };
        list.into_iter()
            .map(|iface| {
                let up = iface.is_oper_up();
                let (address, prefix) = match iface.addr {
                    IfAddr::V4(v4) => (v4.ip.to_string(), v4.prefixlen),
                    IfAddr::V6(v6) => (v6.ip.to_string(), v6.prefixlen),
                };
                Self {
                    name: iface.name,
                    address,
                    prefix,
                    up,
                }
            })
            .collect()
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct CandidatePlan {
    pub candidates: Vec<String>,
    pub lan_only: HashSet<String>,
    pub skipped: Vec<(String, String)>,
}

pub fn plan(
    hints: Option<&DirectHints>,
    interfaces: &[LocalInterface],
    allow_loopback: bool,
    lan_allowed: bool,
    lan_denied: bool,
    loopback_port: u16,
) -> CandidatePlan {
    let mut result = CandidatePlan::default();
    let mut add = |host: &str, port: u16| {
        let url = direct_url(host, port).filter(|url| !result.candidates.contains(url));
        result.candidates.extend(url.clone());
        url
    };
    if allow_loopback {
        add("127.0.0.1", loopback_port);
        add("::1", loopback_port);
    }
    let Some(hints) = hints else {
        return result;
    };
    for hint in &hints.lan {
        if lan_denied {
            result
                .skipped
                .push((hint.address.clone(), "Local Network denied".into()));
        } else if !lan_allowed {
            result
                .skipped
                .push((hint.address.clone(), "Local Network not allowed yet".into()));
        } else if let Some(network) = ip_bytes(&hint.address) {
            let matches = interfaces.iter().any(|iface| {
                iface.up
                    && !iface.is_vpn()
                    && ip_bytes(&iface.address).is_some_and(|addr| {
                        subnet_contains(network.as_slice(), hint.prefix, addr.as_slice())
                    })
            });
            if matches {
                result.lan_only.extend(add(&hint.address, hints.port));
            } else {
                result
                    .skipped
                    .push((hint.address.clone(), "not on this subnet".into()));
            }
        } else {
            result
                .skipped
                .push((hint.address.clone(), "not on this subnet".into()));
        }
    }
    let tailnet = interfaces
        .iter()
        .any(|iface| iface.up && iface.is_vpn() && is_tailscale(&iface.address));
    for hint in &hints.tailscale {
        if tailnet {
            add(&hint.address, hints.port);
        } else {
            result
                .skipped
                .push((hint.address.clone(), "no Tailscale interface up".into()));
        }
    }
    if let Some(name) = &hints.magic_dns {
        if tailnet {
            add(name, hints.port);
        } else {
            result.skipped.push((
                "the MagicDNS name".into(),
                "no Tailscale interface up".into(),
            ));
        }
    }
    result
}

pub fn host_may_be_local(hints: Option<&DirectHints>, interfaces: &[LocalInterface]) -> bool {
    let Some(hints) = hints else {
        return true;
    };
    let addresses: Vec<&str> = hints
        .lan
        .iter()
        .map(|h| h.address.as_str())
        .chain(hints.tailscale.iter().map(|h| h.address.as_str()))
        .collect();
    if addresses.is_empty() {
        return true;
    }
    addresses.into_iter().any(|address| {
        let Some(bytes) = ip_bytes(address) else {
            return false;
        };
        interfaces
            .iter()
            .any(|iface| ip_bytes(&iface.address).as_ref() == Some(&bytes))
    })
}

pub fn is_tailscale(address: &str) -> bool {
    let Some(bytes) = ip_bytes(address) else {
        return false;
    };
    subnet_contains(&TAILSCALE_V4.0, TAILSCALE_V4.1, bytes.as_slice())
        || subnet_contains(&TAILSCALE_V6.0, TAILSCALE_V6.1, bytes.as_slice())
}

pub fn on_lan(address: &str, interfaces: &[LocalInterface]) -> bool {
    let Some(bytes) = ip_bytes(address) else {
        return false;
    };
    interfaces.iter().any(|local| {
        if !local.up || local.is_vpn() || local.prefix == 0 {
            return false;
        }
        let Some(network) = ip_bytes(&local.address) else {
            return false;
        };
        subnet_contains(network.as_slice(), local.prefix, bytes.as_slice())
    })
}
