use super::desktop_driver;
use std::{
    fs,
    future::{pending, Future},
    io,
    path::{Path, PathBuf},
    pin::{pin, Pin},
    sync::Arc,
    task::{Context, Waker},
    time::Duration,
};
use yorozu_core::{
    driver::{Command, Handle},
    frame::b64,
    i18n::Locale,
    link::Link,
    platform::Platform,
    store::{FileStore, Pairing, Protector, Standing},
};

struct TestPlatform(PathBuf);

impl Platform for TestPlatform {
    fn now_ms(&self) -> u64 {
        0
    }
    fn random_bytes(&self, _: &mut [u8]) {
        panic!("these cases must not create a device identity");
    }
    fn computer_name(&self) -> String {
        "Fixture".into()
    }
    fn data_dir(&self) -> PathBuf {
        self.0.clone()
    }
    fn sleep(&self, _: Duration) -> Pin<Box<dyn Future<Output = ()> + Send>> {
        Box::pin(pending())
    }
    fn interfaces(&self) -> Vec<yorozu_core::direct::LocalInterface> {
        Vec::new()
    }
    fn network_kind(&self) -> &'static str {
        "none"
    }
}

struct TestProtector;

impl Protector for TestProtector {
    fn protect(&self, data: &[u8]) -> io::Result<Vec<u8>> {
        Ok([b"fixture:", data].concat())
    }

    fn unprotect(&self, data: &[u8]) -> io::Result<Vec<u8>> {
        data.strip_prefix(b"fixture:")
            .map(<[u8]>::to_vec)
            .ok_or_else(|| io::Error::other("unreadable fixture"))
    }
}

fn invite() -> String {
    format!(
        "yorozu://pair?relay=wss://relay.invalid&room={}&key={}&token=AQ&secret=Ag",
        b64([1; 32]),
        b64([2; 32])
    )
}

fn with_desktop(dir: &Path, check: impl FnOnce(&Handle, &mut dyn FnMut(Command))) {
    let (handle, driver) = desktop_driver(
        Arc::new(TestPlatform(dir.into())),
        Box::new(TestProtector),
        Locale::En,
        |_| {},
    );
    let mut run = pin!(driver.run());
    let mut cx = Context::from_waker(Waker::noop());
    assert!(run.as_mut().poll(&mut cx).is_pending());
    check(&handle, &mut |command| {
        handle.command(command).unwrap();
        assert!(run.as_mut().poll(&mut cx).is_pending());
    });
    handle.command(Command::Quit).unwrap();
    assert!(run.as_mut().poll(&mut cx).is_ready());
}

fn snapshot(handle: &Handle, state: &str) -> serde_json::Value {
    let value = serde_json::to_value(handle.snapshot()).unwrap();
    assert_eq!(value["pairing"]["state"], state);
    assert!(value.get("canImportMacPairing").is_none());
    value
}

#[tokio::test(flavor = "current_thread")]
async fn desktop_pairing_missing_and_cancelled_confirmation() {
    let dir = tempfile::tempdir().unwrap();
    for _ in 0..2 {
        with_desktop(dir.path(), |handle, command| {
            snapshot(handle, "unpaired");
            command(Command::SubmitLink(invite()));
            let view = snapshot(handle, "confirming");
            assert_eq!(view["pairing"]["relayHost"], "relay.invalid");
            assert_eq!(view["pairing"]["fingerprint"], "0202 0202 0202 0202");
            command(Command::Cancel);
            snapshot(handle, "unpaired");
        });
        assert!(!dir.path().join("pairing.bin").exists());
        assert!(!dir.path().join("import.json").exists());
    }
}

#[tokio::test(flavor = "current_thread")]
async fn desktop_pairing_unreadable_and_pair_again() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("pairing.bin");
    fs::write(&file, b"unreadable").unwrap();
    with_desktop(dir.path(), |handle, command| {
        assert_eq!(
            snapshot(handle, "removed")["pairing"]["reason"],
            "unreadable"
        );
        assert_eq!(fs::read(&file).unwrap(), b"unreadable");
        command(Command::PairAgain);
        snapshot(handle, "unpaired");
    });
    assert!(!file.exists());
    with_desktop(dir.path(), |handle, _| {
        snapshot(handle, "unpaired");
    });
}

#[tokio::test(flavor = "current_thread")]
async fn desktop_pairing_declined_marker_is_unchanged() {
    let dir = tempfile::tempdir().unwrap();
    let marker = dir.path().join("import.json");
    let declined = br#"{"state":"declined"}"#;
    fs::write(&marker, declined).unwrap();
    with_desktop(dir.path(), |handle, _| {
        snapshot(handle, "unpaired");
    });
    assert_eq!(fs::read(marker).unwrap(), declined);
    assert!(!dir.path().join("pairing.bin").exists());
}

#[tokio::test(flavor = "current_thread")]
async fn desktop_pairing_existing_enrollment_then_forget() {
    let dir = tempfile::tempdir().unwrap();
    let mut pairing = Pairing::new(&Link::parse(&invite()).unwrap(), [3; 32], [4; 32]);
    pairing.standing = Standing::Known;
    pairing.token = None;
    pairing.secret = None;
    pairing.paired_at = Some(1);
    FileStore::new(dir.path(), Box::new(TestProtector))
        .save(&pairing)
        .unwrap();
    let file = dir.path().join("pairing.bin");
    let enrolled = fs::read(&file).unwrap();
    let marker = dir.path().join("import.json");
    with_desktop(dir.path(), |handle, _| {
        assert!(snapshot(handle, "paired").get("importedPairing").is_none());
    });
    assert_eq!(fs::read(&file).unwrap(), enrolled);
    assert!(!marker.exists());

    #[cfg(target_os = "macos")]
    {
        let mismatched = br#"{"state":"imported","fp":"6a3803d5f059902a"}"#;
        fs::write(&marker, mismatched).unwrap();
        with_desktop(dir.path(), |handle, _| {
            assert!(snapshot(handle, "paired").get("importedPairing").is_none());
        });
        assert_eq!(fs::read(&file).unwrap(), enrolled);
        assert_eq!(fs::read(&marker).unwrap(), mismatched);

        let imported = br#"{"state":"imported","fp":"b62e867fa2f33afe"}"#;
        fs::write(&marker, imported).unwrap();
        with_desktop(dir.path(), |handle, _| {
            assert_eq!(snapshot(handle, "paired")["importedPairing"], true);
        });
        assert_eq!(fs::read(&file).unwrap(), enrolled);
        assert_eq!(fs::read(&marker).unwrap(), imported);
    }
    with_desktop(dir.path(), |handle, command| {
        command(Command::Forget);
        assert!(snapshot(handle, "unpaired")
            .get("importedPairing")
            .is_none());
    });
    assert!(!file.exists());
    #[cfg(target_os = "macos")]
    assert_eq!(
        fs::read_to_string(marker).unwrap(),
        r#"{"state":"forgotten","fp":"b62e867fa2f33afe"}"#
    );
    with_desktop(dir.path(), |handle, _| {
        snapshot(handle, "unpaired");
    });
}
