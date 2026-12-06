use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const CAPABILITY: &str = "reactions";
pub const MAX_EMOJI: usize = 32;
pub const NOT_SENT: &str = "Your reaction was not sent. Try again.";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum By {
    User,
    Agent,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Reaction {
    pub conv_id: String,
    pub message_id: String,
    pub emoji: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remove: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub by: Option<By>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(try_from = "serde_json::Map<String, Value>")]
pub struct Reactions {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
}

impl TryFrom<serde_json::Map<String, Value>> for Reactions {
    type Error = serde_json::Error;

    fn try_from(object: serde_json::Map<String, Value>) -> Result<Self, Self::Error> {
        #[derive(Deserialize)]
        struct Keyed {
            #[serde(default)]
            user: Option<String>,
            #[serde(default)]
            agent: Option<String>,
        }
        let Keyed { user, agent } = serde_json::from_value(Value::Object(object))?;
        Ok(Self { user, agent })
    }
}

pub fn emoji_fits(emoji: &str) -> bool {
    !emoji.is_empty() && emoji.encode_utf16().count() <= MAX_EMOJI
}

impl Reaction {
    pub fn decode(data: &Value) -> Option<Self> {
        let id = |key: &str| {
            data.get(key)
                .and_then(Value::as_str)
                .filter(|s| crate::model::valid_id(s))
                .map(str::to_owned)
        };
        let emoji = data.get("emoji")?.as_str().filter(|e| emoji_fits(e))?;
        let remove = match data.get("remove") {
            None | Some(Value::Null) => None,
            Some(v) => Some(v.as_bool()?),
        };
        let by = match data.get("by").and_then(Value::as_str) {
            Some("user") => Some(By::User),
            Some("agent") => Some(By::Agent),
            _ => None,
        };
        Some(Self {
            conv_id: id("convId")?,
            message_id: id("messageId")?,
            emoji: emoji.into(),
            remove,
            by,
        })
    }
}

pub fn apply(slot: &mut Option<Reactions>, reaction: &Reaction) -> bool {
    let Some(by) = reaction.by else {
        return false;
    };
    let mut reactions = slot.clone().unwrap_or_default();
    let field = match by {
        By::User => &mut reactions.user,
        By::Agent => &mut reactions.agent,
    };
    if reaction.remove != Some(true) {
        *field = Some(reaction.emoji.clone());
    } else if field.as_deref() == Some(reaction.emoji.as_str()) {
        *field = None;
    } else {
        return false;
    }
    *slot = (reactions != Reactions::default()).then_some(reactions);
    true
}
