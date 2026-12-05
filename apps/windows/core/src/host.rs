use crate::events::Envelope;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    fs, io,
    path::{Path, PathBuf},
};

pub const AUTH_HEALTH: &str = "auth-health";
pub const MAX_PROVIDERS: usize = 8;
pub const EXPIRED: &str = "expired";
pub const DISMISS_FOR_MS: u64 = 24 * 60 * 60 * 1000;
pub const DISMISS_FILE: &str = "sign-in-dismiss.json";
pub const SAVE_FAILED: &str = "Couldn't save the sign-in warning's dismissal on this PC.";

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
#[serde(deny_unknown_fields)]
pub struct Provider {
    pub id: String,
    pub status: String,
}

impl Provider {
    pub fn plain(id: &str) -> Self {
        Self {
            id: id.into(),
            status: EXPIRED.into(),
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
        (status == EXPIRED && Self::valid_id(id)).then(|| Self::plain(id))
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Event {
    Peer(HostInfo),
    AuthHealth(Vec<Provider>),
}

pub fn event(envelope: &Envelope, bytes: &[u8]) -> Option<Event> {
    match envelope {
        Envelope::PeerInfo(peer) => {
            let value: Value = serde_json::from_slice(bytes).ok()?;
            let text = |key| {
                value
                    .get("data")?
                    .get(key)
                    .and_then(Value::as_str)
                    .map(str::to_owned)
            };
            Some(Event::Peer(HostInfo {
                app: peer.app.clone(),
                name: peer.name.clone(),
                capabilities: peer.capabilities.clone(),
                agent: text("agent"),
                host_version: text("hostVersion"),
            }))
        }
        Envelope::Unknown => {
            let value: Value = serde_json::from_slice(bytes).ok()?;
            if value.get("kind")?.as_str()? != "auth_health" {
                return None;
            }
            let mut by_id = std::collections::BTreeMap::new();
            for provider in value.get("data")?.get("providers")?.as_array()? {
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

pub fn decode(bytes: &[u8]) -> Option<Event> {
    event(&Envelope::decode(bytes)?, bytes)
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Dismiss {
    pub set: Vec<Provider>,
    pub until: u64,
}

#[derive(Clone, Debug, Default)]
pub struct Machine {
    pub info: Option<HostInfo>,
    providers: Option<Vec<Provider>>,
    dismissed: Option<Dismiss>,
    dir: Option<PathBuf>,
}

impl Machine {
    pub fn load(dir: &Path) -> Self {
        Self {
            dismissed: fs::read(dir.join(DISMISS_FILE))
                .ok()
                .and_then(|b| serde_json::from_slice(&b).ok()),
            dir: Some(dir.to_owned()),
            ..Self::default()
        }
    }
    pub fn capable(&self) -> bool {
        self.info
            .as_ref()
            .is_some_and(|i| i.capabilities.iter().any(|c| c == AUTH_HEALTH))
    }
    pub fn step(&mut self, event: Event) {
        match event {
            Event::Peer(info) => {
                self.info = Some(info);
                if !self.capable() {
                    self.providers = None;
                }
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
    pub fn hidden_until(&self, now: u64) -> Option<u64> {
        let providers = self.providers.as_ref().filter(|p| !p.is_empty())?;
        self.dismissed
            .as_ref()
            .filter(|d| &d.set == providers && d.until > now)
            .map(|d| d.until)
    }
    pub fn dismiss(&mut self, now: u64) -> io::Result<()> {
        let Some(set) = self.providers.clone().filter(|p| !p.is_empty()) else {
            return Ok(());
        };
        let dismiss = Dismiss {
            set,
            until: now + DISMISS_FOR_MS,
        };
        let bytes = serde_json::to_vec(&dismiss)?;
        self.dismissed = Some(dismiss);
        match &self.dir {
            Some(dir) => {
                fs::create_dir_all(dir).and_then(|_| fs::write(dir.join(DISMISS_FILE), bytes))
            }
            None => Ok(()),
        }
    }
    pub fn forget(&mut self) -> io::Result<()> {
        let dir = self.dir.take();
        *self = Self {
            dir: dir.clone(),
            ..Self::default()
        };
        match dir.map(|d| fs::remove_file(d.join(DISMISS_FILE))) {
            Some(Err(e)) if e.kind() != io::ErrorKind::NotFound => Err(e),
            _ => Ok(()),
        }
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
    #[serde(skip_serializing_if = "Option::is_none")]
    pub capabilities: Option<Vec<String>>,
    pub connected: bool,
    pub relay: String,
    pub fingerprint: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub paired_at: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sign_in: Option<Vec<Provider>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sign_in_hidden_until: Option<u64>,
}

impl HostView {
    pub fn new(machine: &Machine, record: &crate::store::Pairing, open: bool, now: u64) -> Self {
        let info = machine.info.as_ref();
        let sign_in = machine.sign_in(open);
        Self {
            name: info.and_then(|i| i.name.clone()),
            agent: info.and_then(|i| i.agent.clone()),
            host_version: info.and_then(|i| i.host_version.clone()),
            app: info.map(|i| i.app.clone()),
            capabilities: info.map(|i| i.capabilities.clone()),
            connected: open,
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
            sign_in_hidden_until: sign_in.as_ref().and(machine.hidden_until(now)),
            sign_in,
        }
    }
}
