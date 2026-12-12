use crate::{
    store::{atomic_replace, write_synced, Pairing},
    wire,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{fs, io, path::Path};

const MARKER_FILE: &str = "import.json";
const MARKER_TMP: &str = "import.json.tmp";

pub const NOTICE_REVOKED: &str =
    "Your host no longer accepts the pairing this app copied from the Yorozu Mac app, so the copy was removed. The Mac app may have to pair again too. Pair this app as a new device.";
pub const NOTICE_FORGOTTEN: &str =
    "This app forgot its copy of the Yorozu Mac app's pairing. The Mac app is still paired and still listed on your host; removing that device there signs out the Mac app too.";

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

pub fn fingerprint(pairing: &Pairing) -> Option<String> {
    let (ed, _, _) = pairing.keys()?;
    let digest = Sha256::digest(wire::signing_public(&ed));
    Some(digest[..8].iter().map(|b| format!("{b:02x}")).collect())
}

pub fn load_marker_record(dir: &Path) -> Option<ImportMarker> {
    let bytes = fs::read(dir.join(MARKER_FILE)).ok()?;
    serde_json::from_slice(&bytes).ok()
}

pub fn save_marker_record(dir: &Path, marker: &ImportMarker) -> io::Result<()> {
    let bytes = serde_json::to_vec(marker)?;
    fs::create_dir_all(dir)?;
    let tmp = dir.join(MARKER_TMP);
    let result =
        write_synced(&tmp, &bytes).and_then(|()| atomic_replace(&tmp, &dir.join(MARKER_FILE)));
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result
}
