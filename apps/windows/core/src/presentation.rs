use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;

pub const MAX_BYTES: usize = 64 * 1024;
pub const MAX_FALLBACK_BYTES: usize = 32768;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Tone {
    Info,
    Success,
    Warning,
    Danger,
    Neutral,
}

#[derive(Clone, Copy, Debug, PartialEq, PartialOrd, Serialize, Deserialize)]
#[serde(try_from = "f64", into = "f64")]
pub struct Finite(f64);

impl Eq for Finite {}

impl Finite {
    pub fn get(self) -> f64 {
        self.0
    }
}

impl TryFrom<f64> for Finite {
    type Error = &'static str;
    fn try_from(value: f64) -> Result<Self, Self::Error> {
        value
            .is_finite()
            .then_some(Self(value))
            .ok_or("number is not finite")
    }
}

impl From<Finite> for f64 {
    fn from(value: Finite) -> Self {
        value.0
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Cell {
    Number(Finite),
    String(String),
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Table {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub caption: Option<String>,
    pub headers: Vec<String>,
    pub rows: Vec<Vec<Cell>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub row_header_column_index: Option<i64>,
}

impl Table {
    fn parse(value: &Value) -> Option<Self> {
        let mut table: Self = serde_json::from_value(value.clone()).ok()?;
        let width = table.headers.len() as i64;
        let index = table.row_header_column_index;
        table.row_header_column_index = index.filter(|i| (0..width).contains(i));
        table.valid().then_some(table)
    }

    fn valid(&self) -> bool {
        let width = self.headers.len();
        let fits = |row: &Vec<Cell>| row.len() == width;
        width > 0 && !self.rows.is_empty() && self.rows.iter().all(fits)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ChartKind {
    Pie,
    Bar,
    Line,
    Area,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Segment {
    pub label: String,
    pub value: Finite,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Series {
    pub name: String,
    pub values: Vec<Finite>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Chart {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    pub chart_type: ChartKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub segments: Option<Vec<Segment>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub categories: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub series: Option<Vec<Series>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub x_label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub y_label: Option<String>,
}

impl Chart {
    fn parse(value: &Value) -> Option<Self> {
        let chart: Self = serde_json::from_value(value.clone()).ok()?;
        chart.valid().then_some(chart)
    }

    fn valid(&self) -> bool {
        if self.chart_type == ChartKind::Pie {
            let segments = self.segments.as_deref().unwrap_or_default();
            return !segments.is_empty() && segments.iter().all(|s| s.value.get() > 0.0);
        }
        let categories = self.categories.as_deref().unwrap_or_default();
        let series = self.series.as_deref().unwrap_or_default();
        let n = categories.len();
        let fits = |s: &Series| s.values.len() == n;
        n > 0 && !series.is_empty() && series.iter().all(fits)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum Block {
    Text {
        text: String,
    },
    Context {
        text: String,
    },
    Divider,
    Table {
        #[serde(flatten)]
        table: Table,
        #[serde(skip_serializing_if = "Option::is_none")]
        alt: Option<String>,
    },
    Chart {
        #[serde(flatten)]
        chart: Chart,
        #[serde(skip_serializing_if = "Option::is_none")]
        alt: Option<String>,
    },
    Unknown {
        #[serde(skip_serializing_if = "Option::is_none")]
        alt: Option<String>,
    },
}

fn string(value: &Value, key: &str) -> Option<String> {
    value.get(key)?.as_str().map(str::to_owned)
}

impl Block {
    pub fn from_value(value: &Value) -> Self {
        let alt = string(value, "alt");
        let text = string(value, "text").filter(|t| !t.is_empty());
        match (string(value, "type").as_deref(), text) {
            (Some("text"), Some(text)) => Self::Text { text },
            (Some("context"), Some(text)) => Self::Context { text },
            (Some("divider"), _) => Self::Divider,
            (Some("table"), _) => match Table::parse(value) {
                Some(table) => Self::Table { table, alt },
                None => Self::Unknown { alt },
            },
            (Some("chart"), _) => match Chart::parse(value) {
                Some(chart) => Self::Chart { chart, alt },
                None => Self::Unknown { alt },
            },
            _ => Self::Unknown { alt },
        }
    }

    pub fn kind(&self) -> &'static str {
        match self {
            Self::Text { .. } => "text",
            Self::Context { .. } => "context",
            Self::Divider => "divider",
            Self::Table { .. } => "table",
            Self::Chart { .. } => "chart",
            Self::Unknown { .. } => "unknown",
        }
    }

    pub fn alt(&self) -> Option<&str> {
        match self {
            Self::Text { text } | Self::Context { text } => Some(text.as_str()),
            Self::Divider => None,
            Self::Table { alt, .. } | Self::Chart { alt, .. } => alt.as_deref(),
            Self::Unknown { alt } => alt.as_deref(),
        }
    }

    fn shows(&self) -> bool {
        !matches!(self, Self::Unknown { alt } if alt.as_deref().is_none_or(str::is_empty))
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Presentation {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tone: Option<Tone>,
    pub blocks: Vec<Block>,
}

impl Presentation {
    pub fn from_value(value: &Value) -> Option<Self> {
        if serde_json::to_vec(value).ok()?.len() > MAX_BYTES {
            return None;
        }
        let blocks = value.get("blocks")?.as_array()?;
        Some(Self {
            title: string(value, "title"),
            tone: value.get("tone").and_then(|t| Tone::deserialize(t).ok()),
            blocks: blocks.iter().map(Block::from_value).collect(),
        })
    }

    pub fn drawn(&self) -> Vec<Block> {
        self.blocks.iter().filter(|b| b.shows()).cloned().collect()
    }

    pub fn renders(&self) -> bool {
        self.blocks
            .iter()
            .any(|b| b.shows() && *b != Block::Divider)
    }

    pub fn fallback_text(&self) -> String {
        let marker = "…(truncated)";
        let limit = MAX_FALLBACK_BYTES - marker.len();
        let title = std::iter::once(self.title.as_deref());
        let alts = self.blocks.iter().map(Block::alt);
        let mut result = String::new();
        for part in title.chain(alts).flatten() {
            if part.is_empty() {
                continue;
            }
            let sep = if result.is_empty() { "" } else { "\n\n" };
            for c in sep.chars().chain(part.chars()) {
                if result.len() + c.len_utf8() > limit {
                    return result + marker;
                }
                result.push(c);
            }
        }
        result
    }

    pub fn is_fallback(&self, text: &str) -> bool {
        !text.is_empty() && text == self.fallback_text()
    }

    pub fn shown(&self, text: &str) -> Option<(Self, bool)> {
        if !self.renders() {
            return None;
        }
        let only = text.is_empty() || self.is_fallback(text);
        let card = Self {
            title: self.title.clone(),
            tone: self.tone,
            blocks: self.drawn(),
        };
        Some((card, only))
    }
}

pub fn lossy<'de, D: Deserializer<'de>>(d: D) -> Result<Option<Presentation>, D::Error> {
    Ok(Presentation::from_value(&Value::deserialize(d)?))
}
