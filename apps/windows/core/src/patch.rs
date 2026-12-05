use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConvPatch {
    pub conv_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub archived: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pinned: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deleted: Option<bool>,
}

impl ConvPatch {
    pub fn rename(conv_id: &str, title: &str) -> Self {
        Self {
            conv_id: conv_id.into(),
            title: Some(title.trim().into()),
            ..Self::default()
        }
    }
    pub fn archive(conv_id: &str, archived: bool) -> Self {
        Self {
            conv_id: conv_id.into(),
            archived: Some(archived),
            ..Self::default()
        }
    }
    pub fn delete(conv_id: &str) -> Self {
        Self {
            conv_id: conv_id.into(),
            deleted: Some(true),
            ..Self::default()
        }
    }
}
