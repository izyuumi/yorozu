#[cfg(not(target_os = "macos"))]
#[path = "../src/import_macos/marker.rs"]
mod marker;
#[cfg(target_os = "macos")]
use yorozu_core::import_macos as marker;

use marker::{load_marker, load_marker_record, ImportMarker, MarkerState, MARKER_FILE};
use std::{fs, path::Path};

fn with_dir(test: impl FnOnce(&Path)) {
    let dir = std::env::temp_dir().join(format!("yorozu-marker-{}", uuid::Uuid::new_v4()));
    fs::create_dir(&dir).unwrap();
    test(&dir);
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn absent_marker_allows_the_launch_check() {
    with_dir(|dir| {
        assert_eq!(load_marker_record(dir), None);
        assert!(!dir.join(MARKER_FILE).exists());
    });
}

#[test]
fn unreadable_marker_suppresses_the_launch_check_without_overwriting_it() {
    with_dir(|dir| {
        let path = dir.join(MARKER_FILE);
        fs::create_dir(&path).unwrap();
        assert_eq!(load_marker(dir), Some(MarkerState::Declined));
        assert!(path.is_dir());
    });
}

#[test]
fn invalid_marker_suppresses_the_launch_check_without_overwriting_it() {
    with_dir(|dir| {
        let path = dir.join(MARKER_FILE);
        for bytes in [r#"{"state":"decl"#, r#"{"state":"unknown"}"#] {
            fs::write(&path, bytes).unwrap();
            assert_eq!(load_marker(dir), Some(MarkerState::Declined));
            assert_eq!(fs::read_to_string(&path).unwrap(), bytes);
        }
    });
}

#[test]
fn valid_markers_keep_their_state_and_fingerprint() {
    with_dir(|dir| {
        let path = dir.join(MARKER_FILE);
        fs::write(&path, r#"{"state":"declined"}"#).unwrap();
        assert_eq!(load_marker(dir), Some(MarkerState::Declined));
        fs::write(&path, r#"{"state":"imported"}"#).unwrap();
        assert_eq!(
            load_marker_record(dir),
            Some(ImportMarker {
                state: MarkerState::Imported,
                fp: None
            })
        );
        for state in [
            MarkerState::Imported,
            MarkerState::Revoked,
            MarkerState::Forgotten,
        ] {
            let marker = ImportMarker {
                state,
                fp: Some("fixture".into()),
            };
            fs::write(&path, serde_json::to_vec(&marker).unwrap()).unwrap();
            let loaded = load_marker_record(dir).unwrap();
            assert_eq!(loaded, marker);
            assert_eq!(loaded.tombstones("fixture"), state != MarkerState::Imported);
            assert!(!loaded.tombstones("other"));
        }
    });
}
