use serde::{Deserialize, Serialize};
pub const HISTORY_REQUEST_ID: &str = "history-request-id";
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerInfo {
    pub protocol_min: i64,
    pub protocol_max: i64,
    pub app: String,
    pub name: Option<String>,
    pub capabilities: Vec<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "media_limit"
    )]
    pub media_max_bytes: Option<u64>,
}
fn media_limit<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<u64>, D::Error> {
    Ok(serde_json::Value::deserialize(d)?
        .as_u64()
        .filter(|n| *n <= crate::frame::MAX_COUNTER))
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ErrorInfo {
    pub code: String,
    pub message: String,
    #[serde(rename = "convId", default, skip_serializing_if = "Option::is_none")]
    pub conv_id: Option<String>,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", content = "data", rename_all = "snake_case")]
pub enum Envelope {
    PeerInfo(PeerInfo),
    Error(ErrorInfo),
    #[serde(rename = "error")]
    HistoryError {
        #[serde(rename = "requestId")]
        request_id: String,
        #[serde(flatten)]
        error: ErrorInfo,
    },
    #[serde(rename = "error")]
    MessageError(ChatError),
    #[serde(rename = "error")]
    TransferError(crate::transfer::AttachmentError),
    Message(Message),
    Reply(Reply),
    Delivered(MessageRef),
    RunStarted(MessageRef),
    Typing(Typing),
    Tool(Tool),
    ConvList(ConvList),
    History(History),
    ConvUpdate(crate::model::Conversation),
    ReadCursor(ReadCursor),
    DirectHints(crate::direct::DirectHints),
    Upload(crate::transfer::Upload),
    UploadAck(crate::transfer::UploadAck),
    UploadStatus(crate::transfer::UploadStatus),
    UploadState(crate::transfer::UploadState),
    Download(crate::transfer::Download),
    Chunk(crate::transfer::Chunk),
    DeviceList(crate::devices::DeviceList),
    DevicePatch(crate::devices::DevicePatch),
    PairInvite(crate::devices::PairInvite),
    Reaction(crate::reactions::Reaction),
    CronList(crate::crons::CronList),
    ConvPatch(crate::patch::ConvPatch),
    #[serde(other)]
    Unknown,
}
impl PeerInfo {
    pub fn client(name: &str) -> Self {
        Self {
            protocol_min: 3,
            protocol_max: 3,
            app: crate::VERSION.into(),
            name: Some(if name.is_empty() {
                crate::platform::DEFAULT_NAME.into()
            } else {
                name.chars().take(64).collect()
            }),
            capabilities: vec![
                "devices".into(),
                "unversioned-wire".into(),
                "presentation".into(),
                HISTORY_REQUEST_ID.into(),
                crate::reactions::CAPABILITY.into(),
                crate::host::AUTH_HEALTH.into(),
                crate::transfer::CAPABILITY.into(),
                crate::transfer::RESUME_CAPABILITY.into(),
                crate::liveness::FAILURE_REASONS_CAPABILITY.into(),
                crate::liveness::SESSION_REPORT_CAPABILITY.into(),
            ],
            media_max_bytes: None,
        }
    }
    pub fn compatible(&self) -> bool {
        self.protocol_min >= -(crate::frame::MAX_COUNTER as i64)
            && self.protocol_max <= crate::frame::MAX_COUNTER as i64
            && self.protocol_min <= 3
            && self.protocol_max >= 3
    }
}

impl Envelope {
    pub fn decode(bytes: &[u8]) -> Option<Self> {
        Self::from_value(&serde_json::from_slice(bytes).ok()?)
    }
    pub fn from_value(value: &serde_json::Value) -> Option<Self> {
        let object = value.as_object()?;
        let kind = object.get("kind")?.as_str()?;
        if !matches!(
            kind,
            "peer_info"
                | "error"
                | "message"
                | "reply"
                | "delivered"
                | "run_started"
                | "typing"
                | "tool"
                | "conv_list"
                | "history"
                | "conv_update"
                | "read_cursor"
                | "direct_hints"
                | "device_list"
                | "device_patch"
                | "pair_invite"
                | "reaction"
                | "cron_list"
                | "conv_patch"
        ) && !crate::transfer::is_transfer_kind(kind)
        {
            return Some(Self::Unknown);
        }
        let data = object.get("data")?.as_object()?;
        if matches!(kind, "history" | "error")
            && data.get("requestId").is_some_and(|v| {
                !v.as_str().is_some_and(|id| {
                    id.len() == 22
                        && id
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
                })
            })
        {
            return None;
        }
        if kind == "reaction" {
            return crate::reactions::Reaction::decode(object.get("data")?).map(Self::Reaction);
        }
        if kind.starts_with("device_") || kind == "pair_invite" {
            crate::devices::decode(kind, object.get("data")?.clone())
        } else if kind == "peer_info" {
            for key in ["protocolMin", "protocolMax"] {
                let n = data.get(key)?.as_i64()?;
                if n.unsigned_abs() > crate::frame::MAX_COUNTER {
                    return None;
                }
            }
            if data.get("name").is_some_and(|v| !v.is_string())
                || ["agent", "hostVersion"].iter().any(|key| {
                    data.get(*key)
                        .is_some_and(|v| !v.is_string() && !v.is_null())
                })
            {
                return None;
            }
            Some(Self::PeerInfo(
                serde_json::from_value(object.get("data")?.clone()).ok()?,
            ))
        } else if kind == "error" {
            for key in ["convId", "messageId", "attachmentId"] {
                if data.get(key).is_some_and(|v| !v.is_string()) {
                    return None;
                }
            }
            if let Some(id) = data.get("requestId") {
                Some(Self::HistoryError {
                    request_id: id.as_str()?.to_owned(),
                    error: serde_json::from_value(object.get("data")?.clone()).ok()?,
                })
            } else if data.contains_key("messageId") {
                Some(Self::MessageError(
                    serde_json::from_value(object.get("data")?.clone()).ok()?,
                ))
            } else if data.contains_key("attachmentId") {
                Some(Self::TransferError(
                    serde_json::from_value(object.get("data")?.clone()).ok()?,
                ))
            } else {
                Some(Self::Error(
                    serde_json::from_value(object.get("data")?.clone()).ok()?,
                ))
            }
        } else if kind == "direct_hints" {
            crate::direct::DirectHints::decode_value(object.get("data")?).map(Self::DirectHints)
        } else if crate::transfer::is_transfer_kind(kind) {
            crate::transfer::decode_envelope(kind, object.get("data")?.clone())
        } else {
            for key in ["convId", "messageId"] {
                if let Some(v) = data.get(key) {
                    if !v.as_str().is_some_and(crate::model::valid_id) {
                        return None;
                    }
                }
            }
            if ["ts", "before", "after"]
                .iter()
                .filter_map(|key| data.get(*key))
                .any(|v| {
                    v.as_i64()
                        .is_none_or(|n| n.unsigned_abs() > crate::frame::MAX_COUNTER)
                })
            {
                return None;
            }
            let mut d = object.get("data")?.clone();
            match kind {
                "message" => {
                    let attachments = take_attachments(&mut d);
                    Some(Self::Message(Message {
                        attachments,
                        ..serde_json::from_value(d).ok()?
                    }))
                }
                "reply" => {
                    let attachments = take_attachments(&mut d);
                    Some(Self::Reply(Reply {
                        attachments,
                        ..serde_json::from_value(d).ok()?
                    }))
                }
                "delivered" => serde_json::from_value(d).ok().map(Self::Delivered),
                "run_started" => serde_json::from_value(d).ok().map(Self::RunStarted),
                "typing" => serde_json::from_value(d).ok().map(Self::Typing),
                "tool" => serde_json::from_value(d).ok().map(Self::Tool),
                "conv_list" => {
                    let raw = d
                        .get("conversations")
                        .and_then(|v| v.as_array())
                        .map_or(0, Vec::len);
                    let list: ConvList = serde_json::from_value(d).ok()?;
                    Some(Self::ConvList(ConvList { raw, ..list }))
                }
                "history" => serde_json::from_value(d).ok().map(Self::History),
                "conv_update" => serde_json::from_value(d).ok().map(Self::ConvUpdate),
                "read_cursor" => serde_json::from_value(d).ok().map(Self::ReadCursor),
                "cron_list" => serde_json::from_value(d).ok().map(Self::CronList),
                "conv_patch" => serde_json::from_value(d).ok().map(Self::ConvPatch),
                _ => None,
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn client_hello_advertises_attachments_and_resume() {
        let capabilities = PeerInfo::client("x").capabilities;
        for advertised in [
            "presentation",
            "reactions",
            crate::transfer::CAPABILITY,
            "attachments",
            crate::transfer::RESUME_CAPABILITY,
            "resume",
        ] {
            assert!(
                capabilities.iter().any(|cap| cap == advertised),
                "{advertised}"
            );
        }
    }

    #[test]
    fn envelope_matches_plugin_shape_and_validation() {
        let peer = Envelope::PeerInfo(PeerInfo::client(&"語".repeat(65)));
        let value = serde_json::to_value(&peer).unwrap();
        assert_eq!(
            value,
            json!({"kind":"peer_info","data":{"protocolMin":3,"protocolMax":3,"app":crate::VERSION,"name":"語".repeat(64),"capabilities":["devices","unversioned-wire","presentation","history-request-id","reactions","auth-health","attachments","resume","failure-reasons","session-report"]}})
        );
        assert_eq!(
            Envelope::decode(&serde_json::to_vec(&value).unwrap()),
            Some(peer)
        );
        for (key, bad) in [
            ("protocolMin", json!(9007199254740992u64)),
            ("protocolMax", json!(3.5)),
            ("name", json!(null)),
            ("capabilities", json!([1])),
        ] {
            let mut bad_peer = value.clone();
            bad_peer["data"][key] = bad;
            assert_eq!(
                Envelope::decode(&serde_json::to_vec(&bad_peer).unwrap()),
                None
            );
        }
        assert_eq!(
            Envelope::decode(br#"{"kind":"peer_info","data":[3,3,"host",null,[]]}"#),
            None
        );
        assert_eq!(
            Envelope::decode(br#"{"kind":"future","data":{"anything":true}}"#),
            Some(Envelope::Unknown)
        );
        assert_eq!(Envelope::decode(br#"{"kind":"error","data":{"code":"update_required","message":"update","extra":1}}"#),Some(Envelope::Error(ErrorInfo {code:"update_required".into(),message:"update".into(),conv_id:None})));
        assert_eq!(
            PeerInfo::client("").name.as_deref(),
            Some(crate::platform::DEFAULT_NAME)
        );
    }

    #[test]
    fn peer_info_ignores_only_an_unusable_media_limit() {
        let peer = PeerInfo::client("test");
        let mut value = serde_json::to_value(Envelope::PeerInfo(peer.clone())).unwrap();
        for limit in [
            json!(1.5),
            json!(-1),
            json!(null),
            json!("100"),
            json!(crate::frame::MAX_COUNTER + 1),
        ] {
            value["data"]["mediaMaxBytes"] = limit;
            assert_eq!(
                Envelope::from_value(&value),
                Some(Envelope::PeerInfo(peer.clone()))
            );
        }
        for limit in [0, crate::frame::MAX_COUNTER] {
            value["data"]["mediaMaxBytes"] = json!(limit);
            let mut expected = peer.clone();
            expected.media_max_bytes = Some(limit);
            assert_eq!(
                Envelope::from_value(&value),
                Some(Envelope::PeerInfo(expected))
            );
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageRef {
    pub conv_id: String,
    pub message_id: String,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Message {
    pub conv_id: String,
    pub message_id: String,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attachments: Option<Vec<crate::model::Attachment>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply_to: Option<crate::liveness::ReplyTo>,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Reply {
    pub conv_id: String,
    pub message_id: String,
    pub text: String,
    pub ts: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attachments: Option<Vec<crate::model::Attachment>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "crate::presentation::lossy"
    )]
    pub presentation: Option<crate::presentation::Presentation>,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Typing {
    pub conv_id: String,
    pub active: bool,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Tool {
    pub conv_id: String,
    pub message_id: String,
    #[serde(flatten)]
    pub call: crate::model::ToolCall,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ConvList {
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "conversations"
    )]
    pub conversations: Option<Vec<crate::model::Conversation>>,
    #[serde(skip)]
    pub raw: usize,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct History {
    pub conv_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub before: Option<i64>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "history_items"
    )]
    pub items: Option<Vec<crate::model::Item>>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub more: bool,
}
fn conversations<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> Result<Option<Vec<crate::model::Conversation>>, D::Error> {
    let values = Vec::<serde_json::Value>::deserialize(d)?;
    Ok(Some(
        values
            .into_iter()
            .filter_map(|v| {
                let at = v.get("updatedAt")?.as_i64()?;
                let c: crate::model::Conversation = serde_json::from_value(v).ok()?;
                (crate::model::valid_id(&c.conv_id)
                    && at.unsigned_abs() <= crate::frame::MAX_COUNTER)
                    .then_some(c)
            })
            .collect(),
    ))
}
fn take_attachments(data: &mut serde_json::Value) -> Option<Vec<crate::model::Attachment>> {
    crate::model::decode_attachments(data.as_object_mut()?.remove("attachments")?)
}
fn history_items<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> Result<Option<Vec<crate::model::Item>>, D::Error> {
    let values = Vec::<serde_json::Value>::deserialize(d)?;
    Ok(Some(
        values
            .into_iter()
            .filter_map(|v| {
                let mut item: crate::model::Item = serde_json::from_value(v).ok()?;
                if !matches!(item.kind.as_str(), "user" | "agent" | "tools" | "reset")
                    || !crate::model::valid_id(&item.id)
                    || item
                        .seq
                        .is_none_or(|n| n.unsigned_abs() > crate::frame::MAX_COUNTER)
                    || item.ts.unsigned_abs() > crate::frame::MAX_COUNTER
                {
                    return None;
                }
                item.tools.retain(crate::model::ToolCall::known);
                Some(item)
            })
            .collect(),
    ))
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadCursor {
    pub conv_id: String,
    pub message_id: String,
    pub ts: i64,
    pub unread: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatError {
    #[serde(rename = "convId", skip_serializing_if = "Option::is_none")]
    pub conv_id: Option<String>,
    #[serde(rename = "messageId", skip_serializing_if = "Option::is_none")]
    pub message_id: Option<String>,
    pub code: String,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
}
