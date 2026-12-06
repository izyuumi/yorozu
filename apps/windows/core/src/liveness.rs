use crate::{
    events::{ChatError, Message, ReadCursor},
    i18n::{self, Arg, Locale},
    model::{self, Attachment},
    outbox,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    fs,
    io::{self, Write},
    path::Path,
};

pub const FAILURE_REASONS_CAPABILITY: &str = "failure-reasons";
pub const SESSION_REPORT_CAPABILITY: &str = "session-report";
pub const RUN_FAILED_CODE: &str = "run_failed";
pub const INTERRUPTED_REASON: &str = "interrupted";
pub const INTERRUPTED_RAW_MESSAGE: &str = "interrupted by a host restart";
pub const AWAITING_WINDOW_MS: u64 = 10 * 60 * 1000;
pub const TYPING_TIMEOUT_MS: u64 = 30 * 1000;
pub const STALL_TIMEOUT_MS: u64 = 5 * 60 * 1000;
pub const SAVE_FAILED: &str = "Couldn't save the agent's failed-turn state on this PC.";
pub const LOAD_FAILED: &str = "Couldn't read the agent's failed-turn state saved on this PC.";
pub const FORGET_FAILED: &str = "Couldn't remove the agent's failed-turn state from this PC.";
pub const STALLED_BANNER: &str = "The agent hasn’t responded in 5 minutes.";

const LIVENESS_FILE: &str = "liveness.json";
const LIVENESS_TMP: &str = "liveness.json.tmp";

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplyTo {
    pub message_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FailureNote {
    pub sentence: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TurnState {
    #[default]
    Idle,
    Sent,
    Awaiting,
    Running,
    Replied,
    Interrupted,
    Failed,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FailedRow {
    pub id: String,
    #[serde(default)]
    pub conv_id: String,
    #[serde(default)]
    pub message_id: String,
    pub text: String,
    pub ts: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub raw_message: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub resent: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FailedRowView {
    pub original_message_id: String,
    pub error_code: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub raw_message: Option<String>,
    pub resent: bool,
    pub offers_resend: bool,
    pub can_resend: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct UserPayload {
    pub text: String,
    pub attachments: Vec<Attachment>,
    pub reply_to: Option<ReplyTo>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ResendOutcome {
    Ignored,
    CollapsedOnly,
    Send(Message),
}

pub fn resend_id(original_id: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"resend:");
    hasher.update(original_id.as_bytes());
    let digest = hasher.finalize();
    let mut bytes = [0u8; 16];
    bytes.copy_from_slice(&digest[..16]);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    format!(
        "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        bytes[0],
        bytes[1],
        bytes[2],
        bytes[3],
        bytes[4],
        bytes[5],
        bytes[6],
        bytes[7],
        bytes[8],
        bytes[9],
        bytes[10],
        bytes[11],
        bytes[12],
        bytes[13],
        bytes[14],
        bytes[15]
    )
}

pub fn is_provider(id: &str) -> bool {
    let bytes = id.as_bytes();
    if bytes.is_empty() || bytes.len() > 64 {
        return false;
    }
    let first = bytes[0];
    if !(first.is_ascii_lowercase() || first.is_ascii_digit()) {
        return false;
    }
    bytes[1..]
        .iter()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(*b, b'.' | b'_' | b'-'))
}

pub fn failure_note_for(
    locale: Locale,
    reason: Option<&str>,
    provider: Option<&str>,
) -> Option<FailureNote> {
    match reason? {
        "signin_expired" => {
            if let Some(id) = provider.map(str::to_ascii_lowercase).filter(|s| is_provider(s)) {
                Some(FailureNote {
                    sentence: i18n::format(
                        locale,
                        "Couldn’t sign in to %@. On your host, run the command below, then tap Resend.",
                        &[Arg::from(id.as_str())],
                    ),
                    command: Some(format!("openclaw models auth login --provider {id}")),
                })
            } else {
                Some(FailureNote {
                    sentence: i18n::lookup(
                        locale,
                        "Couldn’t sign in to the model provider. On your host, run the command below to sign in again, then tap Resend.",
                    )
                    .to_owned(),
                    command: Some("openclaw configure".into()),
                })
            }
        }
        "host_db_damaged" => Some(FailureNote {
            sentence: i18n::lookup(
                locale,
                "The agent’s database on your host needs repair. On your host, run the command below, then tap Resend.",
            )
            .to_owned(),
            command: Some("openclaw doctor --fix".into()),
        }),
        "model_unavailable" => Some(FailureNote {
            sentence: i18n::lookup(
                locale,
                "The model is busy or unavailable right now. Wait a minute, then tap Resend.",
            )
            .to_owned(),
            command: None,
        }),
        "timed_out" => Some(FailureNote {
            sentence: i18n::lookup(
                locale,
                "The request timed out. Tap Resend to try again. If it keeps happening, check your host.",
            )
            .to_owned(),
            command: None,
        }),
        INTERRUPTED_REASON => Some(FailureNote {
            sentence: i18n::lookup(locale, "The host restarted during this reply.").to_owned(),
            command: None,
        }),
        _ => None,
    }
}

pub fn failure_note(reason: Option<&str>, provider: Option<&str>) -> Option<FailureNote> {
    failure_note_for(Locale::system(), reason, provider)
}

impl FailedRow {
    pub fn from_error(conv_id: &str, message_id: &str, error: &ChatError, ts: i64) -> Self {
        Self::from_error_for(Locale::system(), conv_id, message_id, error, ts)
    }

    pub fn from_error_for(
        locale: Locale,
        conv_id: &str,
        message_id: &str,
        error: &ChatError,
        ts: i64,
    ) -> Self {
        let id = format!("error:{message_id}");
        if error.code == RUN_FAILED_CODE {
            let note = failure_note_for(locale, error.reason.as_deref(), error.provider.as_deref());
            let text = note.map(|n| n.sentence).unwrap_or_else(|| {
                i18n::format(
                    locale,
                    "The agent run failed: %@",
                    &[Arg::from(error.message.as_str())],
                )
            });
            Self {
                id,
                conv_id: conv_id.to_owned(),
                message_id: message_id.to_owned(),
                text,
                ts,
                error_code: Some(error.code.clone()),
                reason: error.reason.clone(),
                provider: error.provider.clone(),
                raw_message: Some(error.message.clone()),
                resent: false,
            }
        } else {
            Self {
                id,
                conv_id: conv_id.to_owned(),
                message_id: message_id.to_owned(),
                text: i18n::format(
                    locale,
                    "The host couldn’t handle this: %@",
                    &[Arg::from(error.message.as_str())],
                ),
                ts,
                error_code: Some(error.code.clone()),
                reason: None,
                provider: None,
                raw_message: Some(error.message.clone()),
                resent: false,
            }
        }
    }

    pub fn localized_text(&self, locale: Locale) -> String {
        if self.error_code.as_deref() == Some(RUN_FAILED_CODE) {
            if let Some(note) = self.failure_note_for(locale) {
                return note.sentence;
            }
            if let Some(raw) = self.raw_message.as_deref() {
                return i18n::format(locale, "The agent run failed: %@", &[Arg::from(raw)]);
            }
        } else if self.error_code.is_some() {
            if let Some(raw) = self.raw_message.as_deref() {
                return i18n::format(
                    locale,
                    "The host couldn’t handle this: %@",
                    &[Arg::from(raw)],
                );
            }
        }
        self.text.clone()
    }

    pub fn failed_message_id(&self) -> Option<&str> {
        if !self.message_id.is_empty() {
            return Some(&self.message_id);
        }
        self.id.strip_prefix("error:")
    }

    pub fn offers_resend(&self) -> bool {
        self.error_code.as_deref() == Some(RUN_FAILED_CODE) && !self.resent
    }

    pub fn failure_note_for(&self, locale: Locale) -> Option<FailureNote> {
        if self.error_code.as_deref() != Some(RUN_FAILED_CODE) {
            return None;
        }
        failure_note_for(locale, self.reason.as_deref(), self.provider.as_deref())
    }

    pub fn failure_note(&self) -> Option<FailureNote> {
        self.failure_note_for(Locale::system())
    }

    pub fn view(&self, can_resend: bool) -> FailedRowView {
        let note = self.failure_note();
        let offers_resend = self.offers_resend();
        FailedRowView {
            original_message_id: self.failed_message_id().unwrap_or_default().to_owned(),
            error_code: self.error_code.clone().unwrap_or_default(),
            reason: self.reason.clone(),
            command: if self.resent {
                None
            } else {
                note.as_ref().and_then(|n| n.command.clone())
            },
            raw_message: if self.resent || note.is_none() {
                None
            } else {
                self.raw_message.clone()
            },
            resent: self.resent,
            offers_resend,
            can_resend: offers_resend && can_resend,
        }
    }
}

#[derive(Clone, Debug, Default)]
struct ConvTurn {
    state: TurnState,
    last_user_id: Option<String>,
    last_user_sent_at: Option<u64>,
    last_user_rejected: bool,
    last_non_tools_is_user: bool,
    replied_since_send: bool,
    typing_active: bool,
    typing_until: Option<u64>,
    held_since: Option<u64>,
    stall_until: Option<u64>,
    stalled: bool,
}

#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedLiveness {
    #[serde(default)]
    pairing: String,
    #[serde(default)]
    errors: HashMap<String, Vec<FailedRow>>,
    #[serde(default)]
    notices: HashMap<String, String>,
}

pub struct Machine {
    pub awaiting_window_ms: u64,
    pub typing_timeout_ms: u64,
    pub stall_timeout_ms: u64,
    locale: Locale,
    online: bool,
    host_capabilities: Option<Vec<String>>,
    turns: HashMap<String, ConvTurn>,
    errors: HashMap<String, Vec<FailedRow>>,
    notices: HashMap<String, String>,
    read_up_to: HashMap<String, i64>,
    seen_user_ids: HashMap<String, HashSet<String>>,
    user_order: HashMap<(String, String), u64>,
    user_seq: u64,
    payloads: HashMap<(String, String), UserPayload>,
}

impl Default for Machine {
    fn default() -> Self {
        Self::with_locale(Locale::system())
    }
}

impl Machine {
    pub fn with_locale(locale: Locale) -> Self {
        Self {
            awaiting_window_ms: AWAITING_WINDOW_MS,
            typing_timeout_ms: TYPING_TIMEOUT_MS,
            stall_timeout_ms: STALL_TIMEOUT_MS,
            locale,
            online: false,
            host_capabilities: None,
            turns: HashMap::new(),
            errors: HashMap::new(),
            notices: HashMap::new(),
            read_up_to: HashMap::new(),
            seen_user_ids: HashMap::new(),
            user_order: HashMap::new(),
            user_seq: 0,
            payloads: HashMap::new(),
        }
    }

    pub fn set_locale(&mut self, locale: Locale) {
        self.locale = locale;
    }

    pub fn clear(&mut self) {
        self.online = false;
        self.host_capabilities = None;
        self.turns.clear();
        self.errors.clear();
        self.notices.clear();
        self.read_up_to.clear();
        self.seen_user_ids.clear();
        self.user_order.clear();
        self.user_seq = 0;
        self.payloads.clear();
    }

    pub fn host_supports(&self, capability: &str) -> bool {
        self.host_capabilities
            .as_ref()
            .is_some_and(|caps| caps.iter().any(|c| c == capability))
    }

    pub fn host_ready(&self) -> bool {
        self.online
    }

    pub fn state(&self, conv_id: &str) -> TurnState {
        self.turns.get(conv_id).map_or(TurnState::Idle, |t| t.state)
    }

    pub fn is_typing(&self, conv_id: &str) -> bool {
        self.turns.get(conv_id).is_some_and(|t| t.typing_active)
    }

    pub fn is_stalled(&self, conv_id: &str) -> bool {
        self.turns.get(conv_id).is_some_and(|t| t.stalled)
    }

    pub fn is_awaiting(&self, conv_id: &str, now: u64) -> bool {
        let Some(turn) = self.turns.get(conv_id) else {
            return false;
        };
        if turn.typing_active {
            return true;
        }
        if !turn.last_non_tools_is_user || turn.last_user_rejected {
            return false;
        }
        turn.last_user_sent_at
            .is_some_and(|at| now.saturating_sub(at) <= self.awaiting_window_ms)
    }

    pub fn errors(&self, conv_id: &str) -> &[FailedRow] {
        self.errors.get(conv_id).map_or(&[], Vec::as_slice)
    }

    pub fn error_row(&self, conv_id: &str, message_id: &str) -> Option<&FailedRow> {
        let target = format!("error:{message_id}");
        self.errors(conv_id).iter().find(|r| r.id == target)
    }

    pub fn notice(&self, message_id: &str) -> Option<&str> {
        self.notices.get(message_id).map(String::as_str)
    }

    pub fn needs_attention(&self, conv_id: &str) -> bool {
        let after = self.read_up_to.get(conv_id).copied().unwrap_or(i64::MIN);
        self.errors(conv_id)
            .iter()
            .any(|row| !row.resent && row.ts > after)
    }

    pub fn on_session_opened(&mut self, host_capabilities: Option<Vec<String>>, now: u64) {
        self.online = true;
        self.host_capabilities = host_capabilities;
        let typing_timeout = self.typing_timeout_ms;
        let stall_timeout = self.stall_timeout_ms;
        for turn in self.turns.values_mut() {
            if turn.typing_active {
                turn.held_since = None;
                turn.typing_until = Some(now.saturating_add(typing_timeout));
                if turn.stall_until.is_none() && !turn.stalled {
                    turn.stall_until = Some(now.saturating_add(stall_timeout));
                }
            }
        }
    }

    pub fn on_session_lost(&mut self, now: u64) {
        self.online = false;
        self.host_capabilities = None;
        for turn in self.turns.values_mut() {
            if turn.typing_active {
                turn.held_since.get_or_insert(now);
            }
        }
    }

    pub fn on_outgoing(&mut self, message: &Message, attachments: Option<&[Attachment]>) -> bool {
        let stored_attachments = attachments.map_or_else(
            || {
                message
                    .attachments
                    .iter()
                    .flatten()
                    .map(|a| Attachment {
                        uploaded: Some(true),
                        ..a.clone()
                    })
                    .collect()
            },
            |slice| slice.to_vec(),
        );
        self.payloads.insert(
            (message.conv_id.clone(), message.message_id.clone()),
            UserPayload {
                text: message.text.clone(),
                attachments: stored_attachments,
                reply_to: message.reply_to.clone(),
            },
        );
        self.note_user_order(&message.conv_id, &message.message_id);
        self.seen_user_ids
            .entry(message.conv_id.clone())
            .or_default()
            .insert(message.message_id.clone());
        let turn = self.turns.entry(message.conv_id.clone()).or_default();
        if !turn.typing_active {
            turn.state = TurnState::Sent;
        }
        self.mark_resent_from_seen(&message.conv_id)
    }

    pub fn on_sent(&mut self, conv_id: &str, message_id: &str, now: u64) {
        self.note_user_order(conv_id, message_id);
        self.seen_user_ids
            .entry(conv_id.to_owned())
            .or_default()
            .insert(message_id.to_owned());
        if self.has_error_for(conv_id, message_id) || self.is_older_than_last(conv_id, message_id) {
            return;
        }
        let turn = self.turns.entry(conv_id.to_owned()).or_default();
        if turn.last_user_id.as_deref() == Some(message_id) && turn.replied_since_send {
            return;
        }
        turn.last_user_id = Some(message_id.to_owned());
        turn.last_user_sent_at = Some(now);
        turn.last_user_rejected = false;
        turn.last_non_tools_is_user = true;
        turn.replied_since_send = false;
        if !turn.typing_active {
            turn.state = TurnState::Awaiting;
        }
    }

    pub fn on_delivered(&mut self, conv_id: &str, message_id: &str, now: u64) {
        self.note_user_order(conv_id, message_id);
        self.seen_user_ids
            .entry(conv_id.to_owned())
            .or_default()
            .insert(message_id.to_owned());
        if self.has_error_for(conv_id, message_id) || self.is_older_than_last(conv_id, message_id) {
            return;
        }
        let turn = self.turns.entry(conv_id.to_owned()).or_default();
        if turn.last_user_id.as_deref() != Some(message_id) || turn.last_user_sent_at.is_none() {
            turn.last_user_id = Some(message_id.to_owned());
            turn.last_user_sent_at = Some(now);
            turn.last_user_rejected = false;
            turn.last_non_tools_is_user = true;
            turn.replied_since_send = false;
        }
        if !turn.typing_active && !turn.last_user_rejected && turn.last_non_tools_is_user {
            turn.state = TurnState::Awaiting;
        }
    }

    pub fn on_rejected(&mut self, conv_id: &str, message_id: &str) {
        if let Some(turn) = self.turns.get_mut(conv_id) {
            if turn.last_user_id.as_deref() == Some(message_id) {
                turn.last_user_rejected = true;
                if !turn.typing_active {
                    turn.state = TurnState::Failed;
                }
            }
        }
    }

    pub fn on_run_started(&mut self, conv_id: &str, message_id: &str, now: u64) -> bool {
        self.note_user_order(conv_id, message_id);
        self.seen_user_ids
            .entry(conv_id.to_owned())
            .or_default()
            .insert(message_id.to_owned());
        let changed = self.mark_resent_from_seen(conv_id);
        self.set_typing(conv_id, true, now);
        self.progressed(conv_id, now);
        let turn = self.turns.entry(conv_id.to_owned()).or_default();
        turn.last_user_id = Some(message_id.to_owned());
        turn.last_user_rejected = false;
        turn.replied_since_send = false;
        turn.state = TurnState::Running;
        changed
    }

    pub fn on_typing(&mut self, conv_id: &str, active: bool, now: u64) {
        self.set_typing(conv_id, active, now);
        if active {
            if let Some(turn) = self.turns.get_mut(conv_id) {
                turn.state = TurnState::Running;
            }
        } else {
            self.reconcile_non_typing_state(conv_id, now);
        }
    }

    pub fn on_tool(&mut self, conv_id: &str, now: u64) {
        self.progressed(conv_id, now);
    }

    pub fn on_reply(&mut self, conv_id: &str, now: u64) {
        let typing_active = {
            let turn = self.turns.entry(conv_id.to_owned()).or_default();
            turn.last_non_tools_is_user = false;
            turn.replied_since_send = true;
            if !turn.typing_active {
                turn.state = TurnState::Replied;
            }
            turn.typing_active
        };
        if typing_active {
            self.progressed(conv_id, now);
        }
    }

    pub fn on_error(&mut self, conv_id: &str, error: &ChatError, now: u64) -> bool {
        let Some(message_id) = error.message_id.as_deref().filter(|id| !id.is_empty()) else {
            return false;
        };
        let target_id = format!("error:{message_id}");
        let existing_resent = self
            .errors(conv_id)
            .iter()
            .any(|row| row.id == target_id && row.resent);
        if existing_resent && error.code == RUN_FAILED_CODE {
            return false;
        }
        let stale_for_active = existing_resent
            || self.has_derived_resend(conv_id, message_id)
            || self.is_older_than_last(conv_id, message_id);
        if !stale_for_active {
            self.set_typing(conv_id, false, now);
            let turn = self.turns.entry(conv_id.to_owned()).or_default();
            turn.last_non_tools_is_user = false;
            turn.state = if error.code == RUN_FAILED_CODE
                && error.reason.as_deref() == Some(INTERRUPTED_REASON)
            {
                TurnState::Interrupted
            } else {
                TurnState::Failed
            };
        }

        let mut incoming =
            FailedRow::from_error_for(self.locale, conv_id, message_id, error, now as i64);
        if self.has_derived_resend(conv_id, message_id) {
            incoming.resent = true;
        }

        let rows = self.errors.entry(conv_id.to_owned()).or_default();
        if let Some(existing) = rows.iter_mut().find(|row| row.id == incoming.id) {
            if error.code == RUN_FAILED_CODE {
                if existing.resent {
                    return false;
                }
                existing.text = incoming.text;
                existing.error_code = incoming.error_code;
                existing.reason = incoming.reason;
                existing.provider = incoming.provider;
                existing.raw_message = incoming.raw_message;
                existing.ts = incoming.ts;
                existing.resent = incoming.resent;
                return true;
            }
            return false;
        }
        rows.push(incoming);
        true
    }

    pub fn on_history(
        &mut self,
        conv_id: &str,
        items: &[model::Item],
        newest: bool,
        now: u64,
    ) -> bool {
        for item in items.iter().filter(|i| i.kind == "user") {
            self.note_user_order(conv_id, &item.id);
            self.seen_user_ids
                .entry(conv_id.to_owned())
                .or_default()
                .insert(item.id.clone());
            let key = (conv_id.to_owned(), item.id.clone());
            let merged_attachments = if item.attachments.is_empty() {
                self.payloads
                    .get(&key)
                    .map(|p| p.attachments.clone())
                    .unwrap_or_default()
            } else {
                let shown: Vec<Attachment> = item
                    .attachments
                    .iter()
                    .map(|a| {
                        let mut cloned = a.clone();
                        if cloned.uploaded.is_none() && cloned.failure.is_none() {
                            cloned.uploaded = Some(true);
                        }
                        cloned
                    })
                    .collect();
                with_refused(&shown, self.payloads.get(&key))
            };
            let merged_reply_to = item
                .reply_to
                .clone()
                .or_else(|| self.payloads.get(&key).and_then(|p| p.reply_to.clone()));
            self.payloads.insert(
                key,
                UserPayload {
                    text: item.text.clone(),
                    attachments: merged_attachments,
                    reply_to: merged_reply_to,
                },
            );
        }

        let changed = self.mark_resent_from_seen(conv_id);

        if newest {
            if let Some(last) = items.iter().rev().find(|i| i.kind != "tools") {
                let has_error_for_last =
                    last.kind == "user" && self.has_error_for(conv_id, &last.id);
                let active_unseen = self.turns.get(conv_id).is_some_and(|turn| {
                    turn.last_non_tools_is_user
                        && turn.last_user_id.as_deref().is_some_and(|active_id| {
                            active_id != last.id
                                && !items.iter().any(|i| i.kind == "user" && i.id == active_id)
                                && turn.last_user_sent_at.is_some_and(|sent_at| {
                                    last.ts < 0 || (last.ts as u64) < sent_at
                                })
                        })
                });
                if !active_unseen {
                    let turn = self.turns.entry(conv_id.to_owned()).or_default();
                    if last.kind == "user" && !has_error_for_last {
                        if last.ts >= 0 {
                            let ts = last.ts as u64;
                            let same_replied = turn.last_user_id.as_deref() == Some(&last.id)
                                && turn.replied_since_send;
                            if !same_replied {
                                let is_new_user = turn.last_user_id.as_deref() != Some(&last.id);
                                if is_new_user || turn.last_user_sent_at.is_none() {
                                    turn.last_user_id = Some(last.id.clone());
                                    turn.last_user_sent_at = Some(ts);
                                    turn.last_user_rejected = false;
                                    turn.replied_since_send = false;
                                }
                                turn.last_non_tools_is_user = true;
                                if !turn.typing_active
                                    && now.saturating_sub(ts) <= self.awaiting_window_ms
                                    && (is_new_user
                                        || matches!(turn.state, TurnState::Idle | TurnState::Sent))
                                {
                                    turn.state = TurnState::Awaiting;
                                }
                            }
                        }
                    } else {
                        turn.last_non_tools_is_user = false;
                        if last.kind == "agent" {
                            turn.replied_since_send = true;
                            if !turn.typing_active && turn.state == TurnState::Awaiting {
                                turn.state = TurnState::Replied;
                            }
                        }
                    }
                }
            }
        }

        changed
    }

    pub fn on_read_cursor(&mut self, cursor: &ReadCursor) {
        let entry = self
            .read_up_to
            .entry(cursor.conv_id.clone())
            .or_insert(i64::MIN);
        *entry = (*entry).max(cursor.ts);
    }

    pub fn forget_conversation(&mut self, conv_id: &str) -> bool {
        self.turns.remove(conv_id);
        self.read_up_to.remove(conv_id);
        self.seen_user_ids.remove(conv_id);
        self.user_order.retain(|(c, _), _| c != conv_id);
        self.payloads.retain(|(c, _), _| c != conv_id);
        self.errors.remove(conv_id).is_some()
    }

    pub fn forget_message(&mut self, conv_id: &str, message_id: &str) -> bool {
        let Some(rows) = self.errors.get_mut(conv_id) else {
            return false;
        };
        let before = rows.len();
        rows.retain(|row| row.resent || row.failed_message_id() != Some(message_id));
        let changed = rows.len() != before;
        if rows.is_empty() {
            self.errors.remove(conv_id);
        }
        changed
    }

    pub fn without_stray_errors(&mut self, conv_id: &str, existing_ids: &HashSet<String>) -> bool {
        let Some(rows) = self.errors.get_mut(conv_id) else {
            return false;
        };
        let before = rows.len();
        rows.retain(|row| {
            row.failed_message_id()
                .is_some_and(|mid| existing_ids.contains(mid))
        });
        let changed = rows.len() != before;
        if rows.is_empty() {
            self.errors.remove(conv_id);
        }
        changed
    }

    pub fn due(&self, now: u64) -> bool {
        self.turns.values().any(|turn| {
            (turn.typing_active && turn.typing_until.is_some_and(|until| now >= until))
                || (turn.typing_active
                    && !turn.stalled
                    && turn.stall_until.is_some_and(|until| now >= until))
                || (!turn.typing_active
                    && turn.state == TurnState::Awaiting
                    && turn
                        .last_user_sent_at
                        .is_none_or(|at| now.saturating_sub(at) > self.awaiting_window_ms))
        })
    }

    pub fn tick(&mut self, now: u64) -> bool {
        let mut changed = false;
        let online = self.online;
        let awaiting_window = self.awaiting_window_ms;
        let typing_timeout = self.typing_timeout_ms;
        let ids: Vec<String> = self.turns.keys().cloned().collect();
        for conv_id in ids {
            let mut lapsed = false;
            if let Some(turn) = self.turns.get_mut(&conv_id) {
                if turn.typing_active && turn.typing_until.is_some_and(|until| now >= until) {
                    if !online {
                        let since = *turn.held_since.get_or_insert(now);
                        if now.saturating_sub(since) < awaiting_window {
                            turn.typing_until = Some(now.saturating_add(typing_timeout));
                        } else {
                            lapsed = true;
                        }
                    } else {
                        lapsed = true;
                    }
                }
                if lapsed {
                    turn.typing_active = false;
                    turn.typing_until = None;
                    turn.held_since = None;
                    turn.stall_until = None;
                    turn.stalled = false;
                    changed = true;
                }
                if turn.typing_active
                    && !turn.stalled
                    && turn.stall_until.is_some_and(|until| now >= until)
                {
                    turn.stalled = true;
                    turn.stall_until = None;
                    changed = true;
                }
            }
            if lapsed {
                self.reconcile_non_typing_state(&conv_id, now);
            } else if let Some(turn) = self.turns.get(&conv_id) {
                if !turn.typing_active
                    && turn.state == TurnState::Awaiting
                    && !self.is_awaiting(&conv_id, now)
                {
                    if let Some(turn) = self.turns.get_mut(&conv_id) {
                        turn.state = TurnState::Idle;
                        changed = true;
                    }
                }
            }
        }
        changed
    }

    pub fn can_resend(
        &self,
        conv_id: &str,
        original_message_id: &str,
        host_ready: bool,
        open_items: &[model::Item],
        outbox_rows: &[outbox::Row],
    ) -> bool {
        if !host_ready {
            return false;
        }
        self.find_original_payload(conv_id, original_message_id, open_items, outbox_rows)
            .is_some()
    }

    pub fn prepare_resend(
        &mut self,
        conv_id: &str,
        original_message_id: &str,
        item_id: &str,
        host_ready: bool,
        open_items: &[model::Item],
        outbox_rows: &[outbox::Row],
    ) -> ResendOutcome {
        if !host_ready {
            return ResendOutcome::Ignored;
        }
        let Some(original) =
            self.find_original_payload(conv_id, original_message_id, open_items, outbox_rows)
        else {
            return ResendOutcome::Ignored;
        };

        let kept: Vec<Attachment> = original
            .attachments
            .iter()
            .filter(|a| a.failure.is_none())
            .cloned()
            .collect();
        if original.text.trim().is_empty() && kept.is_empty() {
            return ResendOutcome::Ignored;
        }

        let derived = resend_id(original_message_id);
        let mut collapsed = false;
        if let Some(rows) = self.errors.get_mut(conv_id) {
            for row in rows.iter_mut() {
                let matches_row = row.id == item_id
                    || (row.error_code.as_deref() == Some(RUN_FAILED_CODE)
                        && row.failed_message_id() == Some(original_message_id));
                if matches_row && !row.resent {
                    row.resent = true;
                    collapsed = true;
                }
            }
        }

        let already_exists = open_items
            .iter()
            .any(|item| item.kind == "user" && item.id == derived)
            || outbox_rows
                .iter()
                .any(|row| row.message.conv_id == conv_id && row.message.message_id == derived)
            || self.has_derived_resend(conv_id, original_message_id);
        if already_exists {
            return if collapsed {
                ResendOutcome::CollapsedOnly
            } else {
                ResendOutcome::Ignored
            };
        }

        let dropped = original.attachments.len().saturating_sub(kept.len());
        if dropped == 1 {
            self.notices.insert(
                derived.clone(),
                i18n::lookup(self.locale, "1 attachment wasn’t resent").to_owned(),
            );
        } else if dropped > 1 {
            self.notices.insert(
                derived.clone(),
                i18n::format(
                    self.locale,
                    "%lld attachments weren’t resent",
                    &[Arg::from(dropped)],
                ),
            );
        }

        let wire_files: Vec<Attachment> = kept.iter().filter_map(Attachment::to_wire).collect();
        self.payloads.insert(
            (conv_id.to_owned(), derived.clone()),
            UserPayload {
                text: original.text.clone(),
                attachments: kept,
                reply_to: original.reply_to.clone(),
            },
        );
        self.note_user_order(conv_id, &derived);
        self.seen_user_ids
            .entry(conv_id.to_owned())
            .or_default()
            .insert(derived.clone());

        ResendOutcome::Send(Message {
            conv_id: conv_id.to_owned(),
            message_id: derived,
            text: original.text,
            attachments: (!wire_files.is_empty()).then_some(wire_files),
            reply_to: original.reply_to,
        })
    }

    pub fn merge_open_items(
        &self,
        conv_id: &str,
        base_items: Vec<crate::Item>,
        raw_items: &[model::Item],
        outbox_rows: &[outbox::Row],
        host_ready: bool,
    ) -> Vec<crate::Item> {
        let mut items: Vec<crate::Item> = base_items
            .into_iter()
            .map(|mut item| {
                if item.kind == "user" && item.notice.is_none() {
                    item.notice = self.notice(&item.id).map(str::to_owned);
                }
                item
            })
            .collect();

        let ts_by_key: HashMap<(String, String), i64> = raw_items
            .iter()
            .map(|i| ((i.kind.clone(), i.id.clone()), i.ts))
            .collect();

        for row in self.errors(conv_id) {
            let original_id = row.failed_message_id().unwrap_or_default();
            let can = self.can_resend(conv_id, original_id, host_ready, raw_items, outbox_rows);
            let error_item = crate::Item {
                id: row.id.clone(),
                kind: "error".into(),
                text: row.localized_text(self.locale),
                tools: Vec::new(),
                mark: None,
                run_failed: row.error_code.as_deref() == Some(RUN_FAILED_CODE),
                reactions: None,
                reaction_pending: false,
                presentation: None,
                notice: None,
                failure: Some(row.view(can)),
                attachments: Vec::new(),
            };
            if let Some(pos) = items
                .iter()
                .position(|i| i.kind == "user" && i.id == original_id)
            {
                let mut insert_at = pos + 1;
                while insert_at < items.len() {
                    let next = &items[insert_at];
                    if next.kind == "user" || next.kind == "reset" {
                        break;
                    }
                    if next.kind == "tools" && next.id == original_id {
                        insert_at += 1;
                        continue;
                    }
                    if next.kind == "agent" {
                        if let Some(&agent_ts) =
                            ts_by_key.get(&(next.kind.clone(), next.id.clone()))
                        {
                            if agent_ts <= row.ts {
                                insert_at += 1;
                                continue;
                            }
                        }
                    }
                    break;
                }
                items.insert(insert_at, error_item);
            } else {
                items.push(error_item);
            }
        }

        items
    }

    pub fn load_file(&mut self, dir: &Path, pairing: &str) -> io::Result<()> {
        let bytes = match fs::read(dir.join(LIVENESS_FILE)) {
            Ok(bytes) => bytes,
            Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(()),
            Err(err) => return Err(err),
        };
        let persisted = serde_json::from_slice::<PersistedLiveness>(&bytes)
            .map_err(|err| io::Error::new(io::ErrorKind::InvalidData, err))?;
        if persisted.pairing != pairing {
            let _ = Self::wipe_file(dir);
            return Ok(());
        }
        self.errors = persisted.errors;
        self.notices = persisted.notices;
        Ok(())
    }

    pub fn save_file(&self, dir: &Path, pairing: &str) -> io::Result<()> {
        if self.errors.is_empty() && self.notices.is_empty() {
            return Self::wipe_file(dir);
        }
        let persisted = PersistedLiveness {
            pairing: pairing.to_owned(),
            errors: self.errors.clone(),
            notices: self.notices.clone(),
        };
        let data = serde_json::to_vec(&persisted)?;
        fs::create_dir_all(dir)?;
        let tmp = dir.join(LIVENESS_TMP);
        let target = dir.join(LIVENESS_FILE);
        let result = write_synced(&tmp, &data).and_then(|()| replace_file(&tmp, &target));
        if result.is_err() {
            let _ = fs::remove_file(&tmp);
        }
        result
    }

    pub fn wipe_file(dir: &Path) -> io::Result<()> {
        for name in [LIVENESS_FILE, LIVENESS_TMP] {
            if let Err(err) = fs::remove_file(dir.join(name)) {
                if err.kind() != io::ErrorKind::NotFound {
                    return Err(err);
                }
            }
        }
        Ok(())
    }

    fn set_typing(&mut self, conv_id: &str, active: bool, now: u64) {
        let typing_timeout = self.typing_timeout_ms;
        let stall_timeout = self.stall_timeout_ms;
        let turn = self.turns.entry(conv_id.to_owned()).or_default();
        if !active {
            turn.typing_active = false;
            turn.typing_until = None;
            turn.held_since = None;
            turn.stall_until = None;
            turn.stalled = false;
            return;
        }
        turn.typing_active = true;
        turn.held_since = None;
        turn.typing_until = Some(now.saturating_add(typing_timeout));
        if turn.stall_until.is_none() && !turn.stalled {
            turn.stall_until = Some(now.saturating_add(stall_timeout));
        }
    }

    fn progressed(&mut self, conv_id: &str, now: u64) {
        let stall_timeout = self.stall_timeout_ms;
        if let Some(turn) = self.turns.get_mut(conv_id) {
            if !turn.typing_active {
                return;
            }
            turn.stalled = false;
            turn.stall_until = Some(now.saturating_add(stall_timeout));
        }
    }

    fn reconcile_non_typing_state(&mut self, conv_id: &str, now: u64) {
        let awaiting = self.is_awaiting(conv_id, now);
        if let Some(turn) = self.turns.get_mut(conv_id) {
            if matches!(turn.state, TurnState::Interrupted | TurnState::Failed) {
                return;
            }
            if turn.replied_since_send {
                turn.state = TurnState::Replied;
            } else if awaiting {
                turn.state = TurnState::Awaiting;
            } else {
                turn.state = TurnState::Idle;
            }
        }
    }

    fn has_derived_resend(&self, conv_id: &str, original_message_id: &str) -> bool {
        let derived = resend_id(original_message_id);
        self.seen_user_ids
            .get(conv_id)
            .is_some_and(|ids| ids.contains(&derived))
    }

    fn has_error_for(&self, conv_id: &str, message_id: &str) -> bool {
        self.errors(conv_id)
            .iter()
            .any(|row| row.failed_message_id() == Some(message_id))
    }

    fn note_user_order(&mut self, conv_id: &str, message_id: &str) -> u64 {
        let key = (conv_id.to_owned(), message_id.to_owned());
        if let Some(&seq) = self.user_order.get(&key) {
            return seq;
        }
        self.user_seq += 1;
        self.user_order.insert(key, self.user_seq);
        self.user_seq
    }

    fn is_older_than_last(&self, conv_id: &str, message_id: &str) -> bool {
        let Some(last_id) = self
            .turns
            .get(conv_id)
            .and_then(|t| t.last_user_id.as_deref())
        else {
            return false;
        };
        if last_id == message_id {
            return false;
        }
        match (
            self.user_order
                .get(&(conv_id.to_owned(), message_id.to_owned())),
            self.user_order
                .get(&(conv_id.to_owned(), last_id.to_owned())),
        ) {
            (Some(&a), Some(&b)) => a < b,
            _ => false,
        }
    }

    fn mark_resent_from_seen(&mut self, conv_id: &str) -> bool {
        let Some(seen) = self.seen_user_ids.get(conv_id) else {
            return false;
        };
        let Some(rows) = self.errors.get_mut(conv_id) else {
            return false;
        };
        let mut changed = false;
        for row in rows.iter_mut() {
            if row.error_code.as_deref() == Some(RUN_FAILED_CODE) && !row.resent {
                if let Some(orig) = row.failed_message_id() {
                    if seen.contains(&resend_id(orig)) {
                        row.resent = true;
                        changed = true;
                    }
                }
            }
        }
        changed
    }

    fn find_original_payload(
        &self,
        conv_id: &str,
        original_message_id: &str,
        open_items: &[model::Item],
        outbox_rows: &[outbox::Row],
    ) -> Option<UserPayload> {
        let cached = self
            .payloads
            .get(&(conv_id.to_owned(), original_message_id.to_owned()));
        if let Some(item) = open_items
            .iter()
            .find(|i| i.kind == "user" && i.id == original_message_id)
        {
            let attachments = if !item.attachments.is_empty() {
                with_refused(&item.attachments, cached)
            } else {
                cached.map(|p| p.attachments.clone()).unwrap_or_default()
            };
            let reply_to = item
                .reply_to
                .clone()
                .or_else(|| cached.and_then(|p| p.reply_to.clone()));
            return Some(UserPayload {
                text: item.text.clone(),
                attachments,
                reply_to,
            });
        }
        if let Some(row) = outbox_rows
            .iter()
            .find(|r| r.message.conv_id == conv_id && r.message.message_id == original_message_id)
        {
            if let Some(cached) = cached {
                return Some(cached.clone());
            }
            return Some(UserPayload {
                text: row.message.text.clone(),
                attachments: row
                    .message
                    .attachments
                    .iter()
                    .flatten()
                    .map(|a| Attachment {
                        uploaded: Some(true),
                        ..a.clone()
                    })
                    .collect(),
                reply_to: row.message.reply_to.clone(),
            });
        }
        None
    }
}

fn with_refused(attachments: &[Attachment], cached: Option<&UserPayload>) -> Vec<Attachment> {
    let refused = cached
        .into_iter()
        .flat_map(|p| &p.attachments)
        .filter(|a| a.failure.is_some() && attachments.iter().all(|b| b.id != a.id));
    attachments.iter().chain(refused).cloned().collect()
}

fn write_synced(path: &Path, data: &[u8]) -> io::Result<()> {
    let mut options = fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(path)?;
    file.write_all(data)?;
    file.sync_all()
}

fn replace_file(from: &Path, to: &Path) -> io::Result<()> {
    #[cfg(windows)]
    if to.exists() {
        let _ = fs::remove_file(to);
    }
    fs::rename(from, to)
}
