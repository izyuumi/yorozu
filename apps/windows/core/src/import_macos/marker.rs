use serde::{Deserialize, Serialize};
use std::{fs, io, path::Path};

pub const MARKER_FILE: &str = "import.json";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MarkerState {
    Imported,
    Declined,
    Revoked,
    Forgotten,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ImportMarker {
    pub state: MarkerState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fp: Option<String>,
}

impl ImportMarker {
    pub fn is_tombstone(&self) -> bool {
        matches!(self.state, MarkerState::Revoked | MarkerState::Forgotten)
    }

    pub fn tombstones(&self, fp: &str) -> bool {
        self.is_tombstone() && self.fp.as_deref() == Some(fp)
    }
}

pub fn load_marker_record(dir: &Path) -> Option<ImportMarker> {
    let declined = ImportMarker {
        state: MarkerState::Declined,
        fp: None,
    };
    match fs::read(dir.join(MARKER_FILE)) {
        Ok(bytes) => Some(serde_json::from_slice(&bytes).unwrap_or(declined)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => None,
        Err(_) => Some(declined),
    }
}

pub fn load_marker(dir: &Path) -> Option<MarkerState> {
    load_marker_record(dir).map(|marker| marker.state)
}
