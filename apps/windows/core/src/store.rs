use crate::{
    frame::{b64, unb64},
    link::Link,
};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::{self, Write},
    path::{Path, PathBuf},
};
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Standing {
    CodeOnly,
    Known,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DirectRecovery {
    Attempted,
    HostAccepted,
    AwaitingRelayVerdict,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Pairing {
    pub v: u8,
    pub relay: String,
    pub room: String,
    pub host_key: String,
    pub ed_priv: String,
    pub x_priv: String,
    pub standing: Standing,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub pq: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub token: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub secret: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub paired_at: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub direct_recovery: Option<DirectRecovery>,
}
impl Pairing {
    pub fn new(link: &Link, ed: [u8; 32], x: [u8; 32]) -> Self {
        Self {
            v: 1,
            relay: link.relay.clone(),
            room: link.room.clone(),
            host_key: b64(link.host_key),
            ed_priv: b64(ed),
            x_priv: b64(x),
            standing: Standing::CodeOnly,
            pq: link.pq,
            token: Some(link.token.clone()),
            secret: Some(link.secret.clone()),
            paired_at: None,
            direct_recovery: None,
        }
    }
    pub(crate) fn recovery(&self) -> Option<DirectRecovery> {
        if self.standing == Standing::Known {
            return None;
        }
        self.direct_recovery.or_else(|| {
            self.paired_at.map(|_| {
                if self.secret.is_some() {
                    DirectRecovery::Attempted
                } else {
                    DirectRecovery::HostAccepted
                }
            })
        })
    }
    pub fn keys(&self) -> Option<([u8; 32], [u8; 32], [u8; 32])> {
        Some((
            unb64(&self.ed_priv)?.try_into().ok()?,
            unb64(&self.x_priv)?.try_into().ok()?,
            unb64(&self.host_key)?.try_into().ok()?,
        ))
    }
    pub fn valid(&self) -> bool {
        if self.v != 1
            || self.keys().is_none()
            || (self.standing == Standing::CodeOnly && self.token.is_none())
        {
            return false;
        }
        let query = url::form_urlencoded::Serializer::new(String::new())
            .append_pair("relay", &self.relay)
            .append_pair("room", &self.room)
            .append_pair("key", &self.host_key)
            .append_pair("token", self.token.as_deref().unwrap_or("AA"))
            .append_pair("secret", self.secret.as_deref().unwrap_or("AA"))
            .finish();
        Link::parse(&format!("yorozu://pair?{query}")).is_ok()
    }
}
pub trait Protector: Send + Sync {
    fn protect(&self, data: &[u8]) -> io::Result<Vec<u8>>;
    #[cfg(target_os = "macos")]
    fn protect_import(&self, data: &[u8]) -> io::Result<Vec<u8>> {
        self.protect(data)
    }
    fn unprotect(&self, data: &[u8]) -> io::Result<Vec<u8>>;
}
#[cfg(feature = "insecure-plaintext-store")]
pub struct PlainProtector;
#[cfg(feature = "insecure-plaintext-store")]
impl Protector for PlainProtector {
    fn protect(&self, data: &[u8]) -> io::Result<Vec<u8>> {
        Ok(data.to_vec())
    }
    fn unprotect(&self, data: &[u8]) -> io::Result<Vec<u8>> {
        Ok(data.to_vec())
    }
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Loaded {
    Missing,
    Unreadable,
    Pairing(Pairing),
}
#[derive(Clone)]
pub struct FileStore {
    pub dir: PathBuf,
    protector: std::sync::Arc<dyn Protector>,
}
impl FileStore {
    pub fn new(dir: impl Into<PathBuf>, protector: Box<dyn Protector>) -> Self {
        Self {
            dir: dir.into(),
            protector: protector.into(),
        }
    }
    pub fn load(&self) -> Loaded {
        let data = match fs::read(self.dir.join("pairing.bin")) {
            Ok(data) => data,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Loaded::Missing,
            Err(_) => return Loaded::Unreadable,
        };
        let pairing = self
            .protector
            .unprotect(&data)
            .ok()
            .and_then(|plain| serde_json::from_slice::<Pairing>(&plain).ok())
            .filter(Pairing::valid);
        pairing.map(Loaded::Pairing).unwrap_or(Loaded::Unreadable)
    }
    pub fn save(&self, pairing: &Pairing) -> io::Result<()> {
        if !pairing.valid() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "invalid pairing",
            ));
        }
        self.commit(&self.protector.protect(&serde_json::to_vec(pairing)?)?)
    }
    #[cfg(target_os = "macos")]
    pub(crate) fn prepare_import(
        &self,
        pairing: &crate::import_macos::ImportedPairing,
    ) -> io::Result<Vec<u8>> {
        let plain = zeroize::Zeroizing::new(serde_json::to_vec(pairing.as_pairing())?);
        self.protector.protect_import(&plain)
    }
    pub(crate) fn commit(&self, data: &[u8]) -> io::Result<()> {
        fs::create_dir_all(&self.dir)?;
        let tmp = self.dir.join("pairing.bin.tmp");
        let result = write_synced(&tmp, data)
            .and_then(|()| atomic_replace(&tmp, &self.dir.join("pairing.bin")));
        if result.is_err() {
            let _ = fs::remove_file(&tmp);
        }
        result
    }
    pub fn wipe(&self) -> io::Result<()> {
        let mut result = Ok(());
        for name in ["pairing.bin", "pairing.bin.tmp"] {
            if let Err(e) = fs::remove_file(self.dir.join(name)) {
                if e.kind() != io::ErrorKind::NotFound && result.is_ok() {
                    result = Err(e);
                }
            }
        }
        result
    }
}
pub(crate) fn write_synced(path: &Path, data: &[u8]) -> io::Result<()> {
    let mut options = fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(path)?;
    file.write_all(data)?;
    file.sync_all()
}
#[cfg(not(windows))]
pub(crate) fn atomic_replace(from: &Path, to: &Path) -> io::Result<()> {
    fs::rename(from, to)
}
#[cfg(windows)]
pub(crate) fn atomic_replace(from: &Path, to: &Path) -> io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows::{
        core::PCWSTR,
        Win32::Storage::FileSystem::{
            MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
        },
    };
    let a: Vec<u16> = from.as_os_str().encode_wide().chain(Some(0)).collect();
    let b: Vec<u16> = to.as_os_str().encode_wide().chain(Some(0)).collect();
    // SAFETY: `a` and `b` are NUL-terminated UTF-16 buffers that outlive the call.
    unsafe {
        MoveFileExW(
            PCWSTR(a.as_ptr()),
            PCWSTR(b.as_ptr()),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
        )
        .map_err(io::Error::other)
    }
}
#[cfg(windows)]
pub struct DpapiProtector;
#[cfg(windows)]
impl Protector for DpapiProtector {
    fn protect(&self, data: &[u8]) -> io::Result<Vec<u8>> {
        dpapi(data, true)
    }
    fn unprotect(&self, data: &[u8]) -> io::Result<Vec<u8>> {
        dpapi(data, false)
    }
}
#[cfg(windows)]
fn dpapi(data: &[u8], protect: bool) -> io::Result<Vec<u8>> {
    use windows::Win32::{
        Foundation::{LocalFree, HLOCAL},
        Security::Cryptography::{
            CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
        },
    };
    let input = CRYPT_INTEGER_BLOB {
        cbData: data.len().try_into().map_err(io::Error::other)?,
        pbData: data.as_ptr().cast_mut(),
    };
    let mut output = CRYPT_INTEGER_BLOB::default();
    // SAFETY: `input` points at `data`, which outlives the call. The OS allocates `output`; it
    // is read for `cbData` bytes and freed exactly once with LocalFree.
    unsafe {
        if protect {
            CryptProtectData(
                &input,
                windows::core::PCWSTR::null(),
                None,
                None,
                None,
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        } else {
            CryptUnprotectData(
                &input,
                None,
                None,
                None,
                None,
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        }
        .map_err(io::Error::other)?;
        let result = std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec();
        let _ = LocalFree(Some(HLOCAL(output.pbData.cast())));
        Ok(result)
    }
}

#[cfg(target_os = "macos")]
pub(crate) use keychain::lock_keychain;
#[cfg(target_os = "macos")]
pub use keychain::{KeychainProtector, DESKTOP_KEYCHAIN_SERVICE};
#[cfg(target_os = "macos")]
mod keychain {
    use super::{io, Protector};
    use chacha20poly1305::{
        aead::{Aead, Payload},
        ChaCha20Poly1305, KeyInit,
    };
    use rand_core::{OsRng, RngCore};
    use security_framework::os::macos::keychain::SecKeychain;
    use std::sync::{Mutex, MutexGuard};

    static KEYCHAIN_LOCK: Mutex<()> = Mutex::new(());

    pub(crate) fn lock_keychain() -> io::Result<MutexGuard<'static, ()>> {
        lock_keychain_mutex(&KEYCHAIN_LOCK)
    }

    fn lock_keychain_mutex(lock: &Mutex<()>) -> io::Result<MutexGuard<'_, ()>> {
        lock.lock()
            .map_err(|_| io::Error::other("Keychain coordination failed; restart to retry"))
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn poisoned_keychain_lock_is_not_recovered() {
            let lock = Mutex::new(());
            assert!(std::panic::catch_unwind(|| {
                let _guard = lock.lock().unwrap();
                panic!("synthetic poison");
            })
            .is_err());
            assert!(lock.is_poisoned());
            let result = lock_keychain_mutex(&lock);
            assert!(result.is_err(), "poisoned coordination must fail closed");
            assert!(lock.is_poisoned());
        }

        #[test]
        fn poisoned_protection_preserves_the_existing_pairing_file() {
            use crate::{
                frame::b64,
                import_macos::ImportedPairing,
                link::Link,
                store::{FileStore, Loaded, Pairing},
            };
            struct MockProtector(Mutex<()>);
            impl Protector for MockProtector {
                fn protect(&self, data: &[u8]) -> io::Result<Vec<u8>> {
                    let _guard = lock_keychain_mutex(&self.0)?;
                    Ok(data.to_vec())
                }
                fn unprotect(&self, data: &[u8]) -> io::Result<Vec<u8>> {
                    self.protect(data)
                }
            }

            let coordination = Mutex::new(());
            assert!(std::panic::catch_unwind(|| {
                let _guard = coordination.lock().unwrap();
                panic!("synthetic poison");
            })
            .is_err());
            let dir = std::env::temp_dir().join(format!("yorozu-poison-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir(&dir).unwrap();
            let store = FileStore::new(&dir, Box::new(MockProtector(coordination)));
            let existing = dir.join("pairing.bin");
            std::fs::write(&existing, b"synthetic protected data").unwrap();
            let pair = Pairing::new(
                &Link::parse(&format!(
                    "yorozu://pair?relay=wss://relay.example.invalid&room={}&key={}&token=AQ&secret=Ag",
                    b64([1;32]), b64([2;32])
                )).unwrap(), [3;32], [4;32]
            );
            assert_eq!(store.load(), Loaded::Unreadable);
            assert!(store.save(&pair).is_err());
            assert!(store.prepare_import(&ImportedPairing::new(pair)).is_err());
            assert_eq!(
                std::fs::read(existing).unwrap(),
                b"synthetic protected data"
            );
            assert!(!dir.join("pairing.bin.tmp").exists());
            std::fs::remove_dir_all(dir).unwrap();
        }

        #[test]
        fn healthy_keychain_lock_can_be_reused() {
            let lock = Mutex::new(());
            drop(lock_keychain_mutex(&lock).unwrap());
            assert!(lock_keychain_mutex(&lock).is_ok());
        }
    }

    pub const DESKTOP_KEYCHAIN_SERVICE: &str = "to.yumi.yorozu.desktop";
    const ACCOUNT: &str = "pairing-key-v1";
    const ITEM_NOT_FOUND: i32 = -25300;
    const DUPLICATE_ITEM: i32 = -25299;
    const AAD: &[u8] = b"yorozu-desktop-pairing-v1";
    const VERSION: u8 = 1;
    const NONCE_LEN: usize = 12;

    #[derive(Debug)]
    pub struct KeychainProtector {
        service: String,
    }
    impl KeychainProtector {
        #[must_use]
        pub fn new(service: &str) -> Self {
            Self {
                service: service.to_owned(),
            }
        }

        fn cipher(&self, create: bool, quiet: bool) -> io::Result<ChaCha20Poly1305> {
            let _guard = lock_keychain()?;
            let _quiet = quiet
                .then(SecKeychain::disable_user_interaction)
                .transpose()
                .map_err(io::Error::other)?;
            let keychain = SecKeychain::default().map_err(io::Error::other)?;
            let find = || keychain.find_generic_password(&self.service, ACCOUNT);
            let (password, _) = match find() {
                Err(err) if create && err.code() == ITEM_NOT_FOUND => {
                    let mut key = zeroize::Zeroizing::new([0; 32]);
                    OsRng.try_fill_bytes(&mut *key).map_err(io::Error::other)?;
                    match keychain.add_generic_password(&self.service, ACCOUNT, &*key) {
                        Ok(()) => return Ok(ChaCha20Poly1305::new((&*key).into())),
                        Err(err) if err.code() == DUPLICATE_ITEM => find(),
                        Err(err) => Err(err),
                    }
                }
                result => result,
            }
            .map_err(io::Error::other)?;
            ChaCha20Poly1305::new_from_slice(password.as_ref()).map_err(|_| {
                io::Error::new(io::ErrorKind::InvalidData, "invalid wrapping key length")
            })
        }
        fn wrap(&self, data: &[u8], quiet: bool) -> io::Result<Vec<u8>> {
            let cipher = self.cipher(true, quiet)?;
            let mut nonce = [0; NONCE_LEN];
            OsRng.try_fill_bytes(&mut nonce).map_err(io::Error::other)?;
            let encrypted = cipher
                .encrypt(
                    (&nonce).into(),
                    Payload {
                        msg: data,
                        aad: AAD,
                    },
                )
                .map_err(|_| io::Error::other("pairing encryption failed"))?;
            Ok([&[VERSION], nonce.as_slice(), &encrypted].concat())
        }
    }
    impl Protector for KeychainProtector {
        fn protect(&self, data: &[u8]) -> io::Result<Vec<u8>> {
            self.wrap(data, false)
        }
        fn protect_import(&self, data: &[u8]) -> io::Result<Vec<u8>> {
            self.wrap(data, true)
        }
        fn unprotect(&self, data: &[u8]) -> io::Result<Vec<u8>> {
            let Some((nonce, encrypted)) = data
                .strip_prefix(&[VERSION])
                .and_then(<[u8]>::split_first_chunk::<NONCE_LEN>)
            else {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "invalid pairing header",
                ));
            };
            self.cipher(false, false)?
                .decrypt(
                    nonce.into(),
                    Payload {
                        msg: encrypted,
                        aad: AAD,
                    },
                )
                .map_err(|_| {
                    io::Error::new(io::ErrorKind::InvalidData, "pairing authentication failed")
                })
        }
    }
}
