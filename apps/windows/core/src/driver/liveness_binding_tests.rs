use super::pairing_key;
use crate::{
    events::ChatError,
    frame::b64,
    i18n::Locale,
    link::Link,
    liveness::{Machine, INTERRUPTED_RAW_MESSAGE, INTERRUPTED_REASON, RUN_FAILED_CODE},
    store::{Pairing, Standing},
};
use sha2::{Digest, Sha256};
use std::{fs, path::PathBuf};

const CONV: &str = "10000000-0000-4000-8000-000000000001";
const MSG: &str = "10000000-0000-4000-8000-000000000002";

struct TempDir(PathBuf);
impl TempDir {
    fn new() -> Self {
        let dir =
            std::env::temp_dir().join(format!("yorozu-binding-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&dir).unwrap();
        Self(dir)
    }
}
impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn pairing(ed: u8, x: u8) -> Pairing {
    let link = Link::parse(&format!(
        "yorozu://pair?v=3&relay=wss://relay.example.invalid&key={}&room={}&token=AA&secret=AA",
        b64([15; 32]),
        b64([17; 32])
    ))
    .unwrap();
    let mut record = Pairing::new(&link, [ed; 32], [x; 32]);
    record.standing = Standing::Known;
    record.token = None;
    record.secret = None;
    record.paired_at = Some(1_000);
    assert!(record.valid());
    record
}

fn interrupted() -> Machine {
    let mut m = Machine::with_locale(Locale::En);
    assert!(m.on_error(
        CONV,
        &ChatError {
            conv_id: Some(CONV.into()),
            message_id: Some(MSG.into()),
            code: RUN_FAILED_CODE.into(),
            message: INTERRUPTED_RAW_MESSAGE.into(),
            reason: Some(INTERRUPTED_REASON.into()),
            provider: None,
        },
        2_000,
    ));
    m
}

#[test]
fn distinct_device_signing_keys_do_not_share_a_liveness_binding() {
    let original = pairing(2, 3);
    let replacement = pairing(4, 5);
    assert_eq!(original.room, replacement.room);
    assert_eq!(original.host_key, replacement.host_key);
    assert_ne!(original.ed_priv, replacement.ed_priv);
    assert_ne!(
        pairing_key(&original).unwrap(),
        pairing_key(&replacement).unwrap()
    );
}

#[test]
fn residual_interrupted_row_must_not_load_for_new_pairing_on_same_host() {
    let dir = TempDir::new();
    let original = pairing(2, 3);
    let replacement = pairing(4, 5);
    interrupted()
        .save_file(&dir.0, &pairing_key(&original).unwrap())
        .unwrap();

    let mut next = Machine::with_locale(Locale::En);
    next.load_file(&dir.0, &pairing_key(&replacement).unwrap())
        .unwrap();
    assert!(
        next.error_row(CONV, MSG).is_none(),
        "new local identity restored a previous device's Interrupted row"
    );
    assert!(!next.needs_attention(CONV));
    assert!(!dir.0.join("liveness.json").exists());
}

#[test]
fn same_device_same_host_still_recovers_interrupted_row() {
    let dir = TempDir::new();
    let original = pairing(2, 3);
    interrupted()
        .save_file(&dir.0, &pairing_key(&original).unwrap())
        .unwrap();
    let mut next = Machine::with_locale(Locale::En);
    next.load_file(&dir.0, &pairing_key(&original).unwrap())
        .unwrap();
    assert!(next.error_row(CONV, MSG).is_some());
    assert!(next.needs_attention(CONV));
}

#[test]
fn legacy_host_only_binding_cannot_be_migrated_to_a_device() {
    let dir = TempDir::new();
    let record = pairing(2, 3);
    let legacy = format!(
        "{:x}",
        Sha256::digest(format!("{}\n{}", record.room, record.host_key).as_bytes())
    );
    interrupted().save_file(&dir.0, &legacy).unwrap();
    let mut next = Machine::with_locale(Locale::En);
    next.load_file(&dir.0, &pairing_key(&record).unwrap())
        .unwrap();
    assert!(
        next.error_row(CONV, MSG).is_none(),
        "legacy host-only file cannot prove which device wrote it"
    );
    assert!(!next.needs_attention(CONV));
    assert!(!dir.0.join("liveness.json").exists());
}

fn quarantined(dir: &TempDir) -> Vec<Vec<u8>> {
    let mut result = Vec::new();
    for entry in fs::read_dir(&dir.0).unwrap() {
        let entry = entry.unwrap();
        if entry
            .file_name()
            .to_string_lossy()
            .starts_with("liveness.quarantine-")
        {
            result.push(fs::read(entry.path().join("liveness.json")).unwrap());
        }
    }
    result
}

#[test]
fn same_device_ignores_transient_pairing_metadata_and_other_host_differs() {
    let original = pairing(2, 3);
    let mut changed = original.clone();
    changed.paired_at = Some(10_000);
    changed.pq = true;
    changed.relay = "wss://other.example.invalid".into();
    assert_eq!(pairing_key(&original), pairing_key(&changed));
    changed.host_key = b64([21; 32]);
    assert_ne!(pairing_key(&original), pairing_key(&changed));
    changed.ed_priv = "invalid".into();
    assert!(pairing_key(&changed).is_none());
}

#[test]
fn legacy_bytes_quarantined_and_survive_new_save_and_forget() {
    let dir = TempDir::new();
    let record = pairing(2, 3);
    let legacy = format!(
        "{:x}",
        Sha256::digest(format!("{}\n{}", record.room, record.host_key))
    );
    interrupted().save_file(&dir.0, &legacy).unwrap();
    let path = dir.0.join("liveness.json");
    let bytes = fs::read(&path).unwrap();
    let key = pairing_key(&record).unwrap();
    Machine::with_locale(Locale::En)
        .load_file(&dir.0, &key)
        .unwrap();
    assert_eq!(quarantined(&dir), vec![bytes.clone()]);
    interrupted().save_file(&dir.0, &key).unwrap();
    Machine::wipe_file(&dir.0).unwrap();
    assert!(!path.exists());
    assert_eq!(quarantined(&dir), vec![bytes]);
}

#[test]
fn save_without_load_never_overwrites_unbound_bytes_even_when_empty() {
    let dir = TempDir::new();
    let key = pairing_key(&pairing(2, 3)).unwrap();
    let path = dir.0.join("liveness.json");
    for malformed in [false, true] {
        if malformed {
            fs::write(&path, b"malformed").unwrap();
        } else {
            interrupted().save_file(&dir.0, "legacy").unwrap();
        }
        let bytes = fs::read(&path).unwrap();
        Machine::with_locale(Locale::En)
            .save_file(&dir.0, &key)
            .unwrap();
        assert!(!path.exists());
        assert!(quarantined(&dir).contains(&bytes));
    }
}

#[cfg(unix)]
#[test]
fn inaccessible_quarantine_directory_keeps_active_bytes_but_does_not_load() {
    use std::os::unix::fs::PermissionsExt;
    let dir = TempDir::new();
    interrupted().save_file(&dir.0, "legacy").unwrap();
    let path = dir.0.join("liveness.json");
    let bytes = fs::read(&path).unwrap();
    fs::set_permissions(&dir.0, fs::Permissions::from_mode(0o500)).unwrap();
    let key = pairing_key(&pairing(2, 3)).unwrap();
    let mut next = Machine::with_locale(Locale::En);
    let load = next.load_file(&dir.0, &key);
    let save = interrupted().save_file(&dir.0, &key);
    fs::set_permissions(&dir.0, fs::Permissions::from_mode(0o700)).unwrap();
    assert!(load.is_err());
    assert!(save.is_err());
    assert!(next.error_row(CONV, MSG).is_none());
    assert_eq!(fs::read(&path).unwrap(), bytes);
    assert!(quarantined(&dir).is_empty());
}

#[cfg(unix)]
#[test]
fn synthetic_symlink_never_loaded_or_overwritten() {
    use std::os::unix::fs::symlink;
    let dir = TempDir::new();
    let target = TempDir::new();
    let key = pairing_key(&pairing(2, 3)).unwrap();
    interrupted().save_file(&target.0, &key).unwrap();
    let file = target.0.join("liveness.json");
    let bytes = fs::read(&file).unwrap();
    symlink(&file, dir.0.join("liveness.json")).unwrap();
    let mut next = Machine::with_locale(Locale::En);
    assert!(next.load_file(&dir.0, &key).is_err());
    assert!(next.error_row(CONV, MSG).is_none());
    assert!(interrupted().save_file(&dir.0, &key).is_err());
    assert_eq!(fs::read(file).unwrap(), bytes);
    assert!(dir.0.join("liveness.json").is_symlink());
}

struct FixtureProtector;

impl crate::store::Protector for FixtureProtector {
    fn protect(&self, bytes: &[u8]) -> std::io::Result<Vec<u8>> {
        Ok(bytes.to_vec())
    }
    fn unprotect(&self, bytes: &[u8]) -> std::io::Result<Vec<u8>> {
        Ok(bytes.to_vec())
    }
}

struct FixturePlatform(PathBuf);

impl crate::platform::Platform for FixturePlatform {
    fn now_ms(&self) -> u64 {
        5_000
    }
    fn random_bytes(&self, bytes: &mut [u8]) {
        bytes.fill(99);
    }
    fn computer_name(&self) -> String {
        "Synthetic".into()
    }
    fn data_dir(&self) -> PathBuf {
        self.0.clone()
    }
    fn sleep(
        &self,
        _: std::time::Duration,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>> {
        Box::pin(std::future::pending())
    }
    fn interfaces(&self) -> Vec<crate::direct::LocalInterface> {
        Vec::new()
    }
    fn network_kind(&self) -> &'static str {
        "synthetic"
    }
}

fn driver(dir: &TempDir) -> super::Driver {
    super::Driver::new(
        std::sync::Arc::new(FixturePlatform(dir.0.clone())),
        Box::new(FixtureProtector),
        super::Options {
            fast: false,
            direct_enabled: false,
        },
        "synthetic",
        |_| {},
    )
    .1
}

#[tokio::test]
async fn driver_persistence_and_launch_bind_both_errors_and_notices() {
    let dir = TempDir::new();
    let original = pairing(2, 3);
    let replacement = pairing(4, 5);
    let mut initial = driver(&dir);
    initial.store.save(&original).unwrap();
    initial.record = Some(original.clone());
    initial.pairing = crate::pairing::State::Paired;
    initial.liveness = interrupted();
    initial.persist_liveness();
    let path = dir.0.join("liveness.json");
    let mut fixture: serde_json::Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    fixture["conversationNotices"][CONV][MSG] = "synthetic notice".into();
    let bytes = serde_json::to_vec(&fixture).unwrap();
    fs::write(&path, &bytes).unwrap();
    drop(initial);
    let mut same = driver(&dir);
    same.launch();
    assert!(same.liveness.error_row(CONV, MSG).is_some());
    assert_eq!(same.liveness.notice(CONV, MSG), Some("synthetic notice"));
    drop(same);
    let mut next = driver(&dir);
    next.store.save(&replacement).unwrap();
    next.launch();
    assert!(next.liveness.error_row(CONV, MSG).is_none());
    assert!(next.liveness.notice(CONV, MSG).is_none());
    assert!(next.outbox.rows.is_empty());
    assert_eq!(quarantined(&dir), vec![bytes]);
    assert!(!path.exists());
}

#[cfg(unix)]
#[tokio::test]
async fn driver_reports_quarantine_failure_on_launch_and_does_not_overwrite() {
    use std::os::unix::fs::PermissionsExt;
    let dir = TempDir::new();
    interrupted().save_file(&dir.0, "legacy").unwrap();
    let file = dir.0.join("liveness.json");
    let bytes = fs::read(&file).unwrap();
    let mut next = driver(&dir);
    next.locale = Locale::En;
    next.store.save(&pairing(2, 3)).unwrap();
    fs::set_permissions(&dir.0, fs::Permissions::from_mode(0o500)).unwrap();
    next.launch();
    let load_notice = next.handle.snapshot().notice;
    let load_empty = next.liveness.error_row(CONV, MSG).is_none();
    next.liveness = interrupted();
    next.persist_liveness();
    let save_notice = next.handle.snapshot().notice;
    fs::set_permissions(&dir.0, fs::Permissions::from_mode(0o700)).unwrap();
    assert!(load_empty);
    assert_eq!(load_notice.unwrap().text, crate::liveness::LOAD_FAILED);
    assert_eq!(save_notice.unwrap().text, crate::liveness::SAVE_FAILED);
    assert_eq!(fs::read(file).unwrap(), bytes);
}

#[tokio::test]
async fn driver_reports_blocked_active_save_after_successful_quarantine() {
    let dir = TempDir::new();
    interrupted().save_file(&dir.0, "legacy").unwrap();
    let active = dir.0.join("liveness.json");
    let bytes = fs::read(&active).unwrap();
    let blocked = dir.0.join("liveness.json.tmp");
    fs::create_dir(&blocked).unwrap();

    let mut next = driver(&dir);
    next.locale = Locale::En;
    next.store.save(&pairing(2, 3)).unwrap();
    next.launch();
    assert!(next.handle.snapshot().notice.is_none());
    assert!(next.liveness.error_row(CONV, MSG).is_none());
    assert!(!active.exists());
    assert_eq!(quarantined(&dir), vec![bytes.clone()]);

    next.liveness = interrupted();
    next.persist_liveness();
    assert_eq!(
        next.handle.snapshot().notice.unwrap().text,
        crate::liveness::SAVE_FAILED
    );
    assert!(next.liveness.error_row(CONV, MSG).is_some());
    assert!(blocked.is_dir());
    assert!(!active.exists());
    assert_eq!(quarantined(&dir), vec![bytes]);
}
