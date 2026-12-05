use crate::events::Envelope;
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const AUTH_HEALTH: &str = "auth-health";
pub const MAX_PROVIDERS: usize = 8;
pub const EXPIRED: &str = "expired";
pub const OLD_PROFILE_FIRST: &str = "old-profile-first";

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostInfo {
    pub app: String,
    pub name: Option<String>,
    pub capabilities: Vec<String>,
    pub agent: Option<String>,
    pub host_version: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct Login {
    pub kind: String,
    pub command: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Provider {
    pub id: String,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub login: Option<Login>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub host_hint: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub host_step: Option<String>,
}

impl Provider {
    pub fn plain(id: &str) -> Self {
        Self {
            id: id.into(),
            status: EXPIRED.into(),
            label: None,
            login: None,
            host_hint: None,
            host_step: None,
        }
    }
    pub fn valid_id(id: &str) -> bool {
        let b = id.as_bytes();
        (1..=64).contains(&b.len())
            && matches!(b[0], b'a'..=b'z' | b'0'..=b'9')
            && b[1..]
                .iter()
                .all(|c| matches!(*c, b'a'..=b'z' | b'0'..=b'9' | b'.' | b'_' | b'-'))
    }
    pub fn command(&self) -> String {
        format!("openclaw models auth login --provider {}", self.id)
    }
    fn decode(value: &Value) -> Option<Self> {
        let id = value.get("id")?.as_str()?;
        let status = value.get("status")?.as_str()?;
        if status != EXPIRED || !Self::valid_id(id) {
            return None;
        }
        Some(Self {
            label: line(value.get("label"), 64),
            login: value
                .get("login")
                .filter(|l| l.get("kind").and_then(Value::as_str) == Some("chat"))
                .and_then(|l| line(l.get("command"), 200))
                .map(|command| Login {
                    kind: "chat".into(),
                    command,
                }),
            host_hint: line(value.get("hostHint"), 200),
            host_step: value
                .get("hostStep")
                .and_then(Value::as_str)
                .filter(|s| *s == OLD_PROFILE_FIRST)
                .map(str::to_owned),
            ..Self::plain(id)
        })
    }
}

fn line(value: Option<&Value>, max: usize) -> Option<String> {
    let text = value?.as_str()?;
    let bad = |c: char| c.is_control() || matches!(c, '\u{2028}' | '\u{2029}');
    let fits = !text.is_empty() && text.chars().count() <= max && text.trim() == text;
    (fits && !text.chars().any(bad)).then(|| text.to_owned())
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Event {
    Peer(HostInfo),
    AuthHealth(Vec<Provider>),
}

pub fn decode(bytes: &[u8]) -> Option<Event> {
    let value: Value = serde_json::from_slice(bytes).ok()?;
    let data = value.get("data")?;
    match value.get("kind")?.as_str()? {
        "peer_info" => match Envelope::decode(bytes)? {
            Envelope::PeerInfo(peer) => Some(Event::Peer(HostInfo {
                app: peer.app,
                name: peer.name,
                capabilities: peer.capabilities,
                agent: data.get("agent").and_then(Value::as_str).map(str::to_owned),
                host_version: data
                    .get("hostVersion")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
            })),
            _ => None,
        },
        "auth_health" => {
            let mut by_id = std::collections::BTreeMap::new();
            for provider in data.get("providers")?.as_array()? {
                if let Some(provider) = Provider::decode(provider) {
                    by_id.entry(provider.id.clone()).or_insert(provider);
                }
            }
            Some(Event::AuthHealth(
                by_id.into_values().take(MAX_PROVIDERS).collect(),
            ))
        }
        _ => None,
    }
}

#[derive(Clone, Debug, Default)]
pub struct Machine {
    pub info: Option<HostInfo>,
    providers: Option<Vec<Provider>>,
}

impl Machine {
    pub fn capable(&self) -> bool {
        self.info
            .as_ref()
            .is_some_and(|i| i.capabilities.iter().any(|c| c == AUTH_HEALTH))
    }
    pub fn step(&mut self, event: Event) {
        match event {
            Event::Peer(info) => {
                self.info = Some(info);
                self.providers = None;
            }
            Event::AuthHealth(providers) => {
                if self.capable() {
                    self.providers = Some(providers);
                }
            }
        }
    }
    pub fn session_lost(&mut self) {
        self.providers = None;
    }
    pub fn sign_in(&self, open: bool) -> Option<Vec<Provider>> {
        (open && self.capable()).then(|| self.providers.clone().unwrap_or_default())
    }
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HostView {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub host_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub app: Option<String>,
    pub relay: String,
    pub fingerprint: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub paired_at: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sign_in: Option<Vec<Provider>>,
}

impl HostView {
    pub fn new(machine: &Machine, record: &crate::store::Pairing, open: bool) -> Self {
        let info = machine.info.as_ref();
        Self {
            name: info.and_then(|i| i.name.clone()),
            agent: info.and_then(|i| i.agent.clone()),
            host_version: info.and_then(|i| i.host_version.clone()),
            app: info.map(|i| i.app.clone()),
            relay: url::Url::parse(&record.relay)
                .ok()
                .and_then(|u| u.host_str().map(str::to_owned))
                .unwrap_or_default(),
            fingerprint: crate::frame::unb64(&record.host_key)
                .unwrap_or_default()
                .iter()
                .take(8)
                .map(|b| format!("{b:02X}"))
                .collect::<Vec<_>>()
                .chunks(2)
                .map(|c| c.concat())
                .collect::<Vec<_>>()
                .join(" "),
            paired_at: record.paired_at,
            sign_in: machine.sign_in(open),
        }
    }
}
