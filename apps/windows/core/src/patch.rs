use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConvPatch {
    pub conv_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "section"
    )]
    pub section: Option<Option<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deleted: Option<bool>,
}

fn section<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<Option<String>>, D::Error> {
    Option::deserialize(d).map(Some)
}

pub const TITLE_MAX: usize = 60;

fn space(c: char) -> bool {
    c == '\u{feff}' || (c != '\u{85}' && c.is_whitespace())
}

pub fn clip_title(title: &str) -> String {
    let clipped: String = title.trim_matches(space).chars().take(TITLE_MAX).collect();
    clipped.trim_matches(space).to_owned()
}

impl ConvPatch {
    pub fn rename(conv_id: &str, title: &str) -> Self {
        Self {
            conv_id: conv_id.into(),
            title: Some(clip_title(title)),
            section: None,
            deleted: None,
        }
    }
}
