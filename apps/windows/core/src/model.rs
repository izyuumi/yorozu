use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::io::Write;
#[derive(Default, Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Conversation {
    #[serde(skip)]
    pub local_draft: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub section: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub origin_device_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub origin_device_name: Option<String>,
    pub conv_id: String,
    #[serde(default)]
    pub updated_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rev: Option<u64>,
    pub title: Option<String>,
    #[serde(default)]
    pub archived: bool,
    #[serde(default)]
    pub deleted: bool,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolCall {
    pub call_id: String,
    pub name: String,
    pub status: String,
}
impl ToolCall {
    pub fn known(&self) -> bool {
        matches!(self.status.as_str(), "running" | "done" | "failed")
    }
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Attachment {
    pub id: String,
    pub name: String,
    pub mime: String,
    pub size: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub uploaded: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failure: Option<String>,
}
impl Attachment {
    pub fn to_wire(&self) -> Option<Attachment> {
        if self.id.is_empty() {
            return None;
        }
        let name = self.name.trim();
        let name = if name.is_empty() {
            "file".to_owned()
        } else {
            name.chars().take(255).collect()
        };
        let mime = self.mime.trim();
        let mime = if mime.is_empty() || mime.chars().count() > 255 {
            "application/octet-stream".to_owned()
        } else {
            mime.to_owned()
        };
        Some(Attachment {
            id: self.id.clone(),
            name,
            mime,
            size: self.size,
            uploaded: None,
            failure: None,
        })
    }
}
fn opt_attachments<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Vec<Attachment>, D::Error> {
    Ok(decode_attachments(Value::deserialize(deserializer)?).unwrap_or_default())
}
pub(crate) fn decode_attachments(value: Value) -> Option<Vec<Attachment>> {
    let Value::Array(values) = value else {
        return None;
    };
    let total = values.len();
    let list: Vec<Attachment> = values
        .into_iter()
        .filter(Value::is_object)
        .filter_map(|v| serde_json::from_value(v).ok())
        .filter(crate::transfer::valid_attachment)
        .take(crate::transfer::MAX_PER_MESSAGE)
        .collect();
    let count = total - list.len();
    if count > 0 {
        let _ = writeln!(
            std::io::stderr(),
            "yorozu: dropped {count} invalid or excess attachment(s)"
        );
    }
    Some(list)
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Item {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sender_device_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sender_device_name: Option<String>,
    pub kind: String,
    pub id: String,
    pub seq: Option<i64>,
    pub ts: i64,
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub tools: Vec<ToolCall>,
    #[serde(default, deserialize_with = "opt_attachments")]
    pub attachments: Vec<Attachment>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply_to: Option<crate::liveness::ReplyTo>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reactions: Option<crate::reactions::Reactions>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "crate::presentation::lossy"
    )]
    pub presentation: Option<crate::presentation::Presentation>,
    #[serde(skip)]
    pub arrival: u64,
    #[serde(skip)]
    pub run_failed: bool,
}
impl Item {
    pub fn live(kind: &str, id: &str, text: &str, ts: i64) -> Self {
        Self {
            kind: kind.into(),
            id: id.into(),
            sender_device_id: None,
            sender_device_name: None,
            seq: None,
            ts,
            text: text.into(),
            tools: vec![],
            attachments: vec![],
            reply_to: None,
            reactions: None,
            presentation: None,
            arrival: 0,
            run_failed: false,
        }
    }
    pub(crate) fn set_sender(&mut self, (id, name): &(String, Option<String>)) {
        self.sender_device_id = Some(id.clone());
        self.sender_device_name.clone_from(name);
    }
    pub fn card(&self) -> Option<(crate::presentation::Presentation, bool)> {
        self.presentation.as_ref()?.shown(&self.text)
    }
    pub fn same_key(&self, other: &Self) -> bool {
        self.kind == other.kind && self.id == other.id
    }
    pub fn view(&self) -> (String, Option<crate::presentation::Presentation>) {
        match self.card() {
            Some((card, true)) => (self.compose(""), Some(card)),
            card => (self.display_text(), card.map(|c| c.0)),
        }
    }
    pub(crate) fn body_view(&self) -> (String, Option<crate::presentation::Presentation>) {
        match self.card() {
            Some((card, true)) => (String::new(), Some(card)),
            card => (self.text.clone(), card.map(|c| c.0)),
        }
    }
    pub fn display_text(&self) -> String {
        self.compose(&self.text)
    }
    pub fn compose_for(&self, locale: crate::i18n::Locale, body: &str) -> String {
        let mut text = body.to_owned();
        for a in &self.attachments {
            if !text.is_empty() {
                text.push_str("\n\n");
            }
            text.push_str(&crate::i18n::format(
                locale,
                "(Attachment: %@; update Yorozu to open it.)",
                &[crate::i18n::Arg::from(a.name.as_str())],
            ));
        }
        text
    }
    fn compose(&self, body: &str) -> String {
        self.compose_for(crate::i18n::Locale::system(), body)
    }
}
pub fn valid_id(id: &str) -> bool {
    id.len() == 36
        && id.bytes().enumerate().all(|(i, b)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                b == b'-'
            } else {
                b.is_ascii_digit() || (b'a'..=b'f').contains(&b)
            }
        })
}
