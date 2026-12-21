use crate::{
    events::Envelope,
    i18n::{self, Locale},
};
use serde::{Deserialize, Serialize};

pub const DEVICES: &str = "devices";
pub const INVITE: &str = "invite";
pub const MAX_ID: usize = 64;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceInfo {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub paired_at: i64,
    pub push: bool,
    pub current: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub struct DeviceList {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub devices: Option<Vec<DeviceInfo>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip)]
    pub unreadable: Vec<String>,
    #[serde(skip)]
    pub incomplete: bool,
}

impl<'de> Deserialize<'de> for DeviceList {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        struct Raw {
            #[serde(default, deserialize_with = "device_rows")]
            devices: Option<Vec<serde_json::Value>>,
            error: Option<String>,
        }

        let raw = Raw::deserialize(d)?;
        let mut list = Self {
            error: raw.error,
            ..Self::default()
        };
        if let Some(values) = raw.devices {
            let mut devices = Vec::with_capacity(values.len());
            for value in values {
                match row(value) {
                    Ok(device) => devices.push(device),
                    Err(Some(id)) => list.unreadable.push(id),
                    Err(None) => list.incomplete = true,
                }
            }
            list.devices = Some(devices);
        }
        Ok(list)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct DevicePatch {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub push: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub removed: Option<bool>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairInvite {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub link: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub web_link: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fingerprint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

fn device_rows<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> Result<Option<Vec<serde_json::Value>>, D::Error> {
    Vec::deserialize(d).map(Some)
}

fn row(value: serde_json::Value) -> Result<DeviceInfo, Option<String>> {
    let id = value
        .get("id")
        .and_then(serde_json::Value::as_str)
        .map(str::to_owned);
    serde_json::from_value::<DeviceInfo>(value)
        .ok()
        .filter(|d| valid_id(&d.id) && counter(d.paired_at))
        .ok_or(id.filter(|i| valid_id(i)))
}

fn nonempty(error: Option<String>, fallback: &str) -> Option<String> {
    error.map(|e| if e.is_empty() { fallback.into() } else { e })
}

fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.encode_utf16().take(MAX_ID + 1).count() <= MAX_ID
}

fn counter(n: i64) -> bool {
    n.unsigned_abs() <= crate::frame::MAX_COUNTER
}

pub fn answer(envelope: &Envelope) -> bool {
    matches!(
        envelope,
        Envelope::DeviceList(_) | Envelope::DevicePatch(_) | Envelope::PairInvite(_)
    )
}

pub(crate) fn decode(kind: &str, data: serde_json::Value) -> Option<Envelope> {
    match kind {
        "device_list" => {
            let mut list: DeviceList = serde_json::from_value(data).ok()?;
            list.error = nonempty(list.error, i18n::t(FAILED_LIST));
            Some(Envelope::DeviceList(list))
        }
        "device_patch" => serde_json::from_value::<DevicePatch>(data)
            .ok()
            .filter(|p| valid_id(&p.id))
            .map(Envelope::DevicePatch),
        "pair_invite" => serde_json::from_value::<PairInvite>(data)
            .ok()
            .filter(|i| i.expires_at.is_none_or(counter))
            .map(|mut i| {
                i.error = nonempty(i.error, i18n::t(FAILED_INVITE));
                Envelope::PairInvite(i)
            }),
        _ => None,
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Invite {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub link: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub web_link: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fingerprint: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

pub const LOST_INVITE: &str = "Lost the connection to the host before it made a code.";
pub const SILENT_INVITE: &str = "The host didn’t answer with a code.";
pub const INCOMPLETE_INVITE: &str = "The host sent an incomplete code.";
pub const FAILED_INVITE: &str = "The host couldn’t make a code.";
pub const FAILED_LIST: &str = "The host couldn’t list the paired devices.";
pub const INVITE_WAIT: u64 = 20;
pub const REVOKE_WAIT: u64 = 10;

fn failed_invite(error: &str) -> Invite {
    Invite {
        link: None,
        web_link: None,
        fingerprint: None,
        expires_at: None,
        error: Some(error.into()),
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum RevokeView {
    Pending,
    Failed,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Revoke {
    Pending(u64),
    Failed,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct View {
    pub available: bool,
    pub invite_available: bool,
    pub ready: bool,
    pub roster: u64,
    pub answered: u64,
    pub complete: bool,
    pub devices: Option<Vec<DeviceInfo>>,
    pub error: Option<String>,
    pub invite: Option<Invite>,
    pub invite_pending: bool,
    pub invite_asked: u64,
    pub revoke: Option<RevokeView>,
    pub unconfirmed: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Event {
    Peer(Vec<String>),
    Answer(Envelope),
    Refresh,
    SetPush { id: String, push: bool },
    Rename { id: String, name: String },
    Remove(String),
    RequestInvite(u64),
    InviteTimeout(u64),
    RevokeSelf(u64),
    RevokeTimeout(u64),
    Lost,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Effect {
    Send(Envelope),
    Changed,
    After(u64, Event),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Machine {
    pub capabilities: Vec<String>,
    pub roster: u64,
    pub answered: u64,
    pub complete: bool,
    pub devices: Option<Vec<DeviceInfo>>,
    pub error: Option<String>,
    pub invite: Option<Invite>,
    pub invite_wait: Option<u64>,
    pub invite_outstanding: u32,
    pub invite_held: Option<String>,
    pub invite_asked: u64,
    pub revoke: Option<Revoke>,
    pub removing: Vec<String>,
    pub unconfirmed: Vec<String>,
    locale: Locale,
}

impl Default for Machine {
    fn default() -> Self {
        Self::with_locale(Locale::system())
    }
}

impl Machine {
    pub fn with_locale(locale: Locale) -> Self {
        Self {
            capabilities: Vec::new(),
            roster: 0,
            answered: 0,
            complete: false,
            devices: None,
            error: None,
            invite: None,
            invite_wait: None,
            invite_outstanding: 0,
            invite_held: None,
            invite_asked: 0,
            revoke: None,
            removing: Vec::new(),
            unconfirmed: Vec::new(),
            locale,
        }
    }
    pub fn set_locale(&mut self, locale: Locale) {
        self.locale = locale;
    }
    pub fn available(&self) -> bool {
        self.capabilities.iter().any(|c| c == DEVICES)
    }
    pub fn invite_available(&self) -> bool {
        self.capabilities.iter().any(|c| c == INVITE)
    }
    pub fn current(&self) -> Option<&DeviceInfo> {
        self.devices.as_ref()?.iter().find(|d| d.current)
    }
    pub fn step(&mut self, event: Event, open: bool) -> Vec<Effect> {
        let mut effects = Vec::new();
        match event {
            Event::Peer(capabilities) => {
                if capabilities != self.capabilities {
                    self.capabilities = capabilities;
                    effects.push(Effect::Changed);
                }
            }
            Event::Answer(Envelope::DeviceList(list)) => {
                if list.devices.is_none() && list.error.is_none() {
                    return effects;
                }
                self.answered = self.answered.wrapping_add(1);
                if let Some(mut devices) = list.devices.filter(|_| list.error.is_none()) {
                    let tracked: Vec<String> = self
                        .removing
                        .iter()
                        .chain(&self.unconfirmed)
                        .cloned()
                        .collect();
                    let held = |id: &String| {
                        list.unreadable.contains(id) || (list.incomplete && tracked.contains(id))
                    };
                    let kept: Vec<DeviceInfo> = self
                        .devices
                        .iter()
                        .flatten()
                        .filter(|d| held(&d.id) && !devices.iter().any(|n| n.id == d.id))
                        .cloned()
                        .collect();
                    devices.extend(kept);
                    let listed = |id: &String| devices.iter().any(|d| &d.id == id) || held(id);
                    self.removing.retain(listed);
                    self.unconfirmed.retain(listed);
                    self.devices = Some(devices);
                    self.complete = !list.incomplete && list.unreadable.is_empty();
                    self.roster = self.roster.wrapping_add(1);
                }
                self.error = list.error;
                effects.push(Effect::Changed);
            }
            Event::Answer(Envelope::PairInvite(answer)) => {
                if answer.target.is_some()
                    || (answer.link.is_none()
                        && answer.web_link.is_none()
                        && answer.error.is_none())
                {
                    return effects;
                }
                self.invite_outstanding = self.invite_outstanding.saturating_sub(1);
                let waiting = self.invite_wait.is_some();
                let displayable = answer.web_link.as_ref().is_some_and(|w| !w.is_empty())
                    && answer.expires_at.is_some();
                if displayable {
                    if !(waiting || self.invite.as_ref().is_some_and(|i| i.error.is_some())) {
                        return effects;
                    }
                    self.invite = Some(Invite {
                        link: answer.link,
                        web_link: answer.web_link,
                        fingerprint: answer.fingerprint,
                        expires_at: answer.expires_at,
                        error: None,
                    });
                } else {
                    if !waiting {
                        return effects;
                    }
                    let error = answer
                        .error
                        .unwrap_or_else(|| i18n::lookup(self.locale, INCOMPLETE_INVITE).to_owned());
                    if self.invite_outstanding > 0 {
                        self.invite_held = Some(error);
                        return effects;
                    }
                    self.invite = Some(failed_invite(&error));
                }
                self.invite_wait = None;
                self.invite_held = None;
                effects.push(Effect::Changed);
            }
            Event::Answer(_) => {}
            Event::Refresh => {
                if open && self.available() {
                    effects.push(Effect::Send(Envelope::DeviceList(DeviceList::default())));
                }
            }
            Event::Rename { id, name } => {
                let name = name.trim();
                if open
                    && self.available()
                    && valid_id(&id)
                    && valid_id(name)
                    && self.devices.iter().flatten().any(|d| d.id == id)
                {
                    effects.push(Effect::Send(Envelope::DevicePatch(DevicePatch {
                        id,
                        name: Some(name.to_owned()),
                        push: None,
                        removed: None,
                    })));
                }
            }
            Event::SetPush { id, push } => {
                if open && self.available() && valid_id(&id) {
                    effects.push(Effect::Send(Envelope::DevicePatch(DevicePatch {
                        name: None,
                        id,
                        push: Some(push),
                        removed: None,
                    })));
                }
            }
            Event::Remove(id) => {
                let other = self
                    .devices
                    .as_ref()
                    .is_some_and(|list| list.iter().any(|d| d.id == id && !d.current));
                if !(self.available() && other && valid_id(&id)) {
                    return effects;
                }
                if !self.removing.contains(&id) {
                    self.removing.push(id.clone());
                }
                if open {
                    effects.push(Effect::Send(Envelope::DevicePatch(DevicePatch {
                        name: None,
                        id,
                        push: None,
                        removed: Some(true),
                    })));
                } else {
                    if !self.unconfirmed.contains(&id) {
                        self.unconfirmed.push(id);
                    }
                    effects.push(Effect::Changed);
                }
            }
            Event::RequestInvite(generation) => {
                if !self.invite_available() {
                    return effects;
                }
                self.invite_asked = self.invite_asked.wrapping_add(1);
                effects.push(Effect::Changed);
                if !open {
                    self.invite_wait = None;
                    self.invite = Some(failed_invite(i18n::lookup(self.locale, LOST_INVITE)));
                } else if self.invite_wait.is_none() {
                    self.invite = None;
                    self.invite_held = None;
                    self.invite_wait = Some(generation);
                    self.invite_outstanding = self.invite_outstanding.saturating_add(1);
                    effects.push(Effect::Send(Envelope::PairInvite(PairInvite::default())));
                    effects.push(Effect::After(INVITE_WAIT, Event::InviteTimeout(generation)));
                }
            }
            Event::InviteTimeout(generation) => {
                if self.invite_wait == Some(generation) {
                    self.invite_wait = None;
                    self.invite_outstanding = 0;
                    let error = self.invite_held.take();
                    self.invite = Some(failed_invite(
                        error
                            .as_deref()
                            .unwrap_or_else(|| i18n::lookup(self.locale, SILENT_INVITE)),
                    ));
                    effects.push(Effect::Changed);
                }
            }
            Event::RevokeSelf(generation) => {
                if matches!(self.revoke, Some(Revoke::Pending(_))) {
                    return effects;
                }
                match self.current().filter(|_| open && self.available()) {
                    Some(me) => {
                        let id = me.id.clone();
                        self.revoke = Some(Revoke::Pending(generation));
                        effects.push(Effect::Changed);
                        effects.push(Effect::Send(Envelope::DevicePatch(DevicePatch {
                            name: None,
                            id,
                            push: None,
                            removed: Some(true),
                        })));
                        effects.push(Effect::After(REVOKE_WAIT, Event::RevokeTimeout(generation)));
                    }
                    None => {
                        self.revoke = Some(Revoke::Failed);
                        effects.push(Effect::Changed);
                    }
                }
            }
            Event::RevokeTimeout(generation) => {
                if self.revoke == Some(Revoke::Pending(generation)) {
                    self.revoke = Some(Revoke::Failed);
                    effects.push(Effect::Changed);
                }
            }
            Event::Lost => {
                let before = self.unconfirmed.len();
                for id in &self.removing {
                    if !self.unconfirmed.contains(id) {
                        self.unconfirmed.push(id.clone());
                    }
                }
                if self.unconfirmed.len() != before {
                    effects.push(Effect::Changed);
                }
                if matches!(self.revoke, Some(Revoke::Pending(_))) {
                    self.revoke = Some(Revoke::Failed);
                    effects.push(Effect::Changed);
                }
                if self.invite_wait.take().is_some() {
                    let error = self.invite_held.take();
                    self.invite = Some(failed_invite(
                        error
                            .as_deref()
                            .unwrap_or_else(|| i18n::lookup(self.locale, LOST_INVITE)),
                    ));
                    effects.push(Effect::Changed);
                }
            }
        }
        effects
    }
    pub fn revoking(&self) -> bool {
        matches!(self.revoke, Some(Revoke::Pending(_)))
    }
    pub fn view(&self, open: bool) -> View {
        View {
            available: self.available(),
            invite_available: self.invite_available(),
            ready: open,
            roster: self.roster,
            answered: self.answered,
            complete: self.complete,
            devices: self.devices.clone(),
            error: self.error.clone(),
            invite: self.invite.clone(),
            invite_pending: self.invite_wait.is_some(),
            invite_asked: self.invite_asked,
            revoke: self.revoke.map(|r| match r {
                Revoke::Pending(_) => RevokeView::Pending,
                Revoke::Failed => RevokeView::Failed,
            }),
            unconfirmed: self.unconfirmed.clone(),
        }
    }
    pub fn redacted(&self) -> serde_json::Value {
        let view = self.view(false);
        serde_json::json!({
            "ev": "devices",
            "roster": view.roster,
            "devices": view.devices,
            "error": view.error,
            "invite": view.invite.map(|i| serde_json::json!({
                "hasLink": i.link.is_some() || i.web_link.is_some(),
                "fingerprint": i.fingerprint,
                "expiresAt": i.expires_at,
                "error": i.error,
            })),
            "invitePending": view.invite_pending,
            "inviteAsked": view.invite_asked,
            "revoke": view.revoke,
            "unconfirmed": view.unconfirmed,
        })
    }
}
