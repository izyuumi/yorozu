#![cfg(target_os = "macos")]

use security_framework::os::macos::keychain::SecKeychain;
use std::{fs, path::PathBuf};
use yorozu_core::{
    frame::b64,
    link::Link,
    store::{FileStore, KeychainProtector, Loaded, Pairing, Protector},
};

const ACCOUNT: &str = "pairing-key-v1";
const ITEM_NOT_FOUND: i32 = -25300;

struct TestService {
    name: String,
    keychain: SecKeychain,
}
impl TestService {
    fn new() -> Self {
        Self {
            name: format!("to.yumi.yorozu.desktop.test.{}", uuid::Uuid::new_v4()),
            keychain: SecKeychain::default().unwrap(),
        }
    }
    fn protector(&self) -> KeychainProtector {
        KeychainProtector::new(&self.name)
    }
    fn dir(&self) -> PathBuf {
        std::env::temp_dir().join(&self.name)
    }
    fn key_missing(&self) -> bool {
        matches!(self.keychain.find_generic_password(&self.name, ACCOUNT), Err(err) if err.code() == ITEM_NOT_FOUND)
    }
}
impl Drop for TestService {
    fn drop(&mut self) {
        if let Ok((_, item)) = self.keychain.find_generic_password(&self.name, ACCOUNT) {
            item.delete();
        }
        let dir = self.dir();
        let cleanup = fs::remove_dir_all(dir);
        if !std::thread::panicking() {
            assert!(self.key_missing(), "test keychain cleanup failed");
            assert!(cleanup.is_ok() || cleanup.unwrap_err().kind() == std::io::ErrorKind::NotFound);
        }
    }
}

fn record() -> Pairing {
    Pairing::new(
        &Link::parse(&format!(
            "yorozu://pair?relay=wss://relay.test&room={}&key={}&token=AQ&secret=Ag",
            b64([1; 32]),
            b64([2; 32])
        ))
        .unwrap(),
        [3; 32],
        [4; 32],
    )
}

#[test]
fn keychain_round_trip() {
    let service = TestService::new();
    let data = serde_json::to_vec(&record()).unwrap();
    let blob = service.protector().protect(&data).unwrap();
    assert_eq!(service.protector().unprotect(&blob).unwrap(), data);
}

#[test]
fn rejects_tampered_version_and_truncation() {
    let service = TestService::new();
    let protector = service.protector();
    let mut blob = protector.protect(b"pairing").unwrap();
    blob[13] ^= 1;
    assert!(protector.unprotect(&blob).is_err());
    blob[13] ^= 1;
    blob[0] = 2;
    assert!(protector.unprotect(&blob).is_err());
    blob[0] = 1;
    for len in [0, 12, 13, blob.len() - 1] {
        assert!(protector.unprotect(&blob[..len]).is_err());
    }
}

#[test]
fn rejects_other_service() {
    let first = TestService::new();
    let second = TestService::new();
    let blob = first.protector().protect(b"pairing").unwrap();
    let other = second.protector();
    other.protect(b"pairing").unwrap();
    assert!(other.unprotect(&blob).is_err());
}

#[test]
fn deleted_key_makes_store_unreadable() {
    let service = TestService::new();
    let store = FileStore::new(service.dir(), Box::new(service.protector()));
    store.save(&record()).unwrap();
    let blob = fs::read(store.dir.join("pairing.bin")).unwrap();
    let (_, item) = service
        .keychain
        .find_generic_password(&service.name, ACCOUNT)
        .unwrap();
    item.delete();
    assert!(service.protector().unprotect(&blob).is_err());
    assert!(matches!(store.load(), Loaded::Unreadable));
    assert!(service.key_missing());
}

#[test]
fn ciphertext_hides_pairing_json() {
    let service = TestService::new();
    let data = serde_json::to_vec(&record()).unwrap();
    let field = b"\"hostKey\"";
    let contains_field = |bytes: &[u8]| bytes.windows(field.len()).any(|w| w == field);
    assert!(contains_field(&data));
    assert!(!contains_field(
        &service.protector().protect(&data).unwrap()
    ));
}

#[test]
fn repeated_protection_uses_fresh_nonce() {
    let service = TestService::new();
    let protector = service.protector();
    let first = protector.protect(b"pairing").unwrap();
    let second = protector.protect(b"pairing").unwrap();
    assert_ne!(first[1..13], second[1..13]);
    assert_eq!(protector.unprotect(&first).unwrap(), b"pairing");
}
