use crate::events::Envelope;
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

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct DeviceList {
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "devices"
    )]
    pub devices: Option<Vec<DeviceInfo>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct DevicePatch {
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

fn devices<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<Vec<DeviceInfo>>, D::Error> {
    let values = Vec::<serde_json::Value>::deserialize(d)?;
    Ok(Some(
        values
            .into_iter()
            .filter_map(|v| serde_json::from_value::<DeviceInfo>(v).ok())
            .filter(|d| valid_id(&d.id) && counter(d.paired_at))
            .collect(),
    ))
}

fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.chars().count() <= MAX_ID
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
        "device_list" => serde_json::from_value(data).ok().map(Envelope::DeviceList),
        "device_patch" => serde_json::from_value::<DevicePatch>(data)
            .ok()
            .filter(|p| !p.id.is_empty())
            .map(Envelope::DevicePatch),
        "pair_invite" => serde_json::from_value::<PairInvite>(data)
            .ok()
            .filter(|i| i.expires_at.is_none_or(counter))
            .map(Envelope::PairInvite),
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
pub const LOST_REMOVAL: &str =
    "Lost the connection before the host confirmed the removal. The device may still have access.";

fn lost_invite() -> Invite {
    Invite {
        link: None,
        web_link: None,
        fingerprint: None,
        expires_at: None,
        error: Some(LOST_INVITE.into()),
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
    pub devices: Option<Vec<DeviceInfo>>,
    pub error: Option<String>,
    pub invite: Option<Invite>,
    pub invite_pending: bool,
    pub revoke: Option<RevokeView>,
    pub removal_error: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Event {
    Peer(Vec<String>),
    Answer(Envelope),
    Refresh,
    SetPush { id: String, push: bool },
    Remove(String),
    RequestInvite,
    RevokeSelf(u64),
    RevokeTimeout(u64),
    Lost,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Effect {
    Send(Envelope),
    Changed,
    AwaitRevoke(u64),
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Machine {
    pub capabilities: Vec<String>,
    pub roster: u64,
    pub answered: u64,
    pub devices: Option<Vec<DeviceInfo>>,
    pub error: Option<String>,
    pub invite: Option<Invite>,
    pub invite_pending: bool,
    pub revoke: Option<Revoke>,
    pub removing: Option<String>,
    pub removal_error: Option<String>,
}

impl Machine {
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
                let gone = |id: &String| match &list.devices {
                    Some(devices) => !devices.iter().any(|d| &d.id == id),
                    None => true,
                };
                if self.removing.as_ref().is_some_and(gone) {
                    self.removing = None;
                    self.removal_error = None;
                }
                if let Some(devices) = list.devices {
                    self.devices = Some(devices);
                    self.roster = self.roster.wrapping_add(1);
                }
                self.error = list.error;
                effects.push(Effect::Changed);
            }
            Event::Answer(Envelope::PairInvite(answer)) => {
                if !self.invite_pending
                    || answer.target.is_some()
                    || (answer.link.is_none() && answer.error.is_none())
                {
                    return effects;
                }
                self.invite_pending = false;
                self.invite = Some(Invite {
                    link: answer.link,
                    web_link: answer.web_link,
                    fingerprint: answer.fingerprint,
                    expires_at: answer.expires_at,
                    error: answer.error,
                });
                effects.push(Effect::Changed);
            }
            Event::Answer(_) => {}
            Event::Refresh => {
                if open && self.available() {
                    effects.push(Effect::Send(Envelope::DeviceList(DeviceList::default())));
                }
            }
            Event::SetPush { id, push } => {
                if open && self.available() && valid_id(&id) {
                    effects.push(Effect::Send(Envelope::DevicePatch(DevicePatch {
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
                if open {
                    self.removing = Some(id.clone());
                    if self.removal_error.take().is_some() {
                        effects.push(Effect::Changed);
                    }
                    effects.push(Effect::Send(Envelope::DevicePatch(DevicePatch {
                        id,
                        push: None,
                        removed: Some(true),
                    })));
                } else {
                    self.removing = Some(id);
                    self.removal_error = Some(LOST_REMOVAL.into());
                    effects.push(Effect::Changed);
                }
            }
            Event::RequestInvite => {
                if open && self.invite_pending {
                    return effects;
                }
                if open && self.invite_available() {
                    self.invite = None;
                    self.invite_pending = true;
                    effects.push(Effect::Changed);
                    effects.push(Effect::Send(Envelope::PairInvite(PairInvite::default())));
                } else if self.invite_available() {
                    self.invite_pending = false;
                    self.invite = Some(lost_invite());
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
                            id,
                            push: None,
                            removed: Some(true),
                        })));
                        effects.push(Effect::AwaitRevoke(generation));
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
                if self.removing.is_some() && self.removal_error.is_none() {
                    self.removal_error = Some(LOST_REMOVAL.into());
                    effects.push(Effect::Changed);
                }
                if matches!(self.revoke, Some(Revoke::Pending(_))) {
                    self.revoke = Some(Revoke::Failed);
                    effects.push(Effect::Changed);
                }
                if self.invite_pending {
                    self.invite_pending = false;
                    self.invite = Some(lost_invite());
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
            devices: self.devices.clone(),
            error: self.error.clone(),
            invite: self.invite.clone(),
            invite_pending: self.invite_pending,
            revoke: self.revoke.map(|r| match r {
                Revoke::Pending(_) => RevokeView::Pending,
                Revoke::Failed => RevokeView::Failed,
            }),
            removal_error: self.removal_error.clone(),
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
            "revoke": view.revoke,
            "removalError": view.removal_error,
        })
    }
}
