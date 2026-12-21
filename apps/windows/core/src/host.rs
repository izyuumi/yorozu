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
pub const DISMISS_TMP: &str = "sign-in-dismiss.json.tmp";
pub const SAVE_FAILED: &str = "Couldn't save the sign-in warning's dismissal on this PC.";
pub const FORGET_FAILED: &str = "Couldn't remove the sign-in warning's dismissal from this PC.";
pub const DIRECT_UNSEEN: &str = "Sign-in warnings aren't shown over a direct connection.";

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

pub fn event(envelope: &Envelope, value: &Value) -> Option<Event> {
    match envelope {
        Envelope::PeerInfo(peer) => {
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

pub fn open(bytes: &[u8]) -> Option<(Envelope, Option<Event>)> {
    let value: Value = serde_json::from_slice(bytes).ok()?;
    let envelope = Envelope::from_value(&value)?;
    let event = event(&envelope, &value);
    Some((envelope, event))
}

pub fn decode(bytes: &[u8]) -> Option<Event> {
    open(bytes)?.1
}

pub fn instance(record: &crate::store::Pairing) -> Option<String> {
    let (ed, ..) = record.keys()?;
    Some(crate::frame::b64(
        ed25519_dalek::SigningKey::from_bytes(&ed)
            .verifying_key()
            .as_bytes(),
    ))
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Dismiss {
    pub pairing: String,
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
    pub fn step(&mut self, event: Event, open: bool) {
        match event {
            Event::Peer(info) => {
                self.info = Some(info);
                if !open || !self.capable() {
                    self.providers = None;
                }
            }
            Event::AuthHealth(providers) => {
                if open && self.capable() {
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
    pub fn hidden_until(&self, now: u64, pairing: Option<&str>) -> Option<u64> {
        self.hidden_for(now, || pairing.map(str::to_owned))
    }
    fn hidden_for(&self, now: u64, pairing: impl FnOnce() -> Option<String>) -> Option<u64> {
        let providers = self.providers.as_ref().filter(|p| !p.is_empty())?;
        let dismissed = self
            .dismissed
            .as_ref()
            .filter(|d| &d.set == providers && d.until > now)?;
        (pairing().as_deref() == Some(dismissed.pairing.as_str())).then_some(dismissed.until)
    }
    pub fn dismiss(&mut self, now: u64, shown: &[String], pairing: &str) -> io::Result<()> {
        let Some(set) = self
            .providers
            .clone()
            .filter(|p| !p.is_empty() && p.iter().map(|p| &p.id).eq(shown.iter()))
        else {
            return Ok(());
        };
        let dismiss = Dismiss {
            pairing: pairing.into(),
            set,
            until: now + DISMISS_FOR_MS,
        };
        if let Some(dir) = &self.dir {
            let bytes = serde_json::to_vec(&dismiss)?;
            fs::create_dir_all(dir)?;
            let tmp = dir.join(DISMISS_TMP);
            let result = crate::store::write_synced(&tmp, &bytes)
                .and_then(|()| crate::store::atomic_replace(&tmp, &dir.join(DISMISS_FILE)));
            if result.is_err() {
                let _ = fs::remove_file(&tmp);
            }
            result?;
        }
        self.dismissed = Some(dismiss);
        Ok(())
    }
    pub fn forget(&mut self) -> io::Result<()> {
        let dir = self.dir.take();
        *self = Self {
            dir: dir.clone(),
            ..Self::default()
        };
        let mut result = Ok(());
        for name in [DISMISS_FILE, DISMISS_TMP] {
            if let Some(Err(e)) = dir.as_ref().map(|d| fs::remove_file(d.join(name))) {
                if e.kind() != io::ErrorKind::NotFound && result.is_ok() {
                    result = Err(e);
                }
            }
        }
        result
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
    #[serde(skip)]
    pub instance: Option<String>,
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
            sign_in_hidden_until: sign_in
                .as_ref()
                .and_then(|_| machine.hidden_for(now, || instance(record))),
            sign_in,
            instance: instance(record),
        }
    }
}
