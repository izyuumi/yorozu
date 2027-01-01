use crate::{
    frame::{b64, unb64},
    store::{atomic_replace, lock_keychain, write_synced, Pairing, Standing},
    wire,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use security_framework::{
    item::{CloudSync, ItemClass, ItemSearchOptions, SearchResult},
    os::macos::keychain::SecKeychain,
};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{fmt, fs, io, path::Path, sync::Arc, time::Duration};
use zeroize::{Zeroize, Zeroizing};

mod marker;
pub use marker::{load_marker, load_marker_record, ImportMarker, MarkerState, MARKER_FILE};

pub const SWIFT_KEYCHAIN_SERVICE: &str = "to.yumi.yorozu.ios";
pub const TEST_SERVICE_PREFIX: &str = "to.yumi.yorozu.desktop.test.";
pub const PAIRING_ACCOUNT: &str = "pairing";
pub const UNPAIRED_ACCOUNT: &str = "pairing-unpaired";
const MARKER_TMP: &str = "import.json.tmp";
pub const MAX_ITEM_BYTES: usize = 64 * 1024;
pub const INTERACTIVE_TIMEOUT: Duration = Duration::from_secs(60);

pub const ERR_SEC_USER_CANCELED: i32 = -128;
pub const ERR_SEC_AUTH_FAILED: i32 = -25293;
pub const ERR_SEC_ITEM_NOT_FOUND: i32 = -25300;
pub const ERR_SEC_INTERACTION_NOT_ALLOWED: i32 = -25308;

const APPLE_EPOCH_SECS: f64 = 978_307_200.0;

pub const NOTICE_UNAVAILABLE: &str =
    "Couldn't import a pairing from the Yorozu Mac app. You can pair as a new device instead.";
pub const NOTICE_DENIED: &str =
    "Keychain access was denied. You can pair as a new device or try again later.";
pub const NOTICE_TIMEOUT: &str =
    "Timed out waiting for Keychain access. If a macOS Keychain dialog is still open, dismiss it before retrying the import or pairing as a new device.";
pub const NOTICE_REVOKED: &str =
    "Your host no longer accepts the pairing this app copied from the Yorozu Mac app, so the copy was removed. The Mac app may have to pair again too. Pair this app as a new device.";
pub const NOTICE_FORGOTTEN: &str =
    "This app forgot its copy of the Yorozu Mac app's pairing. The Mac app is still paired and still listed on your host; removing that device there signs out the Mac app too.";
pub const NOTICE_BUSY: &str =
    "This Mac hasn't finished the earlier Keychain request, so this link isn't paired yet. Confirm again in a moment; if a macOS Keychain dialog is open, dismiss it first.";
pub const NOTICE_DIALOG_OPEN: &str =
    "Dismiss the outstanding macOS Keychain dialog before trying again.";

pub fn fingerprint(pairing: &Pairing) -> Option<String> {
    let (ed, _, _) = pairing.keys()?;
    let digest = Sha256::digest(wire::signing_public(&ed));
    Some(digest[..8].iter().map(|b| format!("{b:02x}")).collect())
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

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Outcome {
    Missing,
    UnpairedMarker,
    NeedsInteraction,
    Imported,
    Declined,
    Timeout,
    Malformed,
    Oversized,
    Empty,
    NotPaired,
    UnsupportedVersion,
    InvalidRoom,
    InvalidKeys,
    InvalidRelay,
    InvalidRecord,
    KeychainError,
    SaveFailed,
    Tombstoned,
}

impl Outcome {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Missing => "missing",
            Self::UnpairedMarker => "unpaired_marker",
            Self::NeedsInteraction => "needs_interaction",
            Self::Imported => "imported",
            Self::Declined => "declined",
            Self::Timeout => "timeout",
            Self::Malformed => "malformed",
            Self::Oversized => "oversized",
            Self::Empty => "empty",
            Self::NotPaired => "not_paired",
            Self::UnsupportedVersion => "unsupported_version",
            Self::InvalidRoom => "invalid_room",
            Self::InvalidKeys => "invalid_keys",
            Self::InvalidRelay => "invalid_relay",
            Self::InvalidRecord => "invalid_record",
            Self::KeychainError => "keychain_error",
            Self::SaveFailed => "save_failed",
            Self::Tombstoned => "tombstoned",
        }
    }
}

impl fmt::Display for Outcome {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

pub fn format_log_line(outcome: Outcome, osstatus: Option<i32>) -> String {
    match osstatus {
        Some(code) => format!("macos_pairing_import outcome={outcome} osstatus={code}"),
        None => format!("macos_pairing_import outcome={outcome}"),
    }
}

pub struct KeychainBytes(Zeroizing<Vec<u8>>);

impl KeychainBytes {
    pub fn new(bytes: Vec<u8>) -> Self {
        Self(Zeroizing::new(bytes))
    }

    pub fn as_slice(&self) -> &[u8] {
        self.0.as_slice()
    }
}

impl fmt::Debug for KeychainBytes {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("KeychainBytes([REDACTED])")
    }
}

#[derive(Clone, PartialEq, Eq)]
pub struct ImportedPairing(Option<Pairing>);

impl ImportedPairing {
    pub fn new(pairing: Pairing) -> Self {
        Self(Some(pairing))
    }

    pub fn into_inner(mut self) -> Pairing {
        self.0.take().expect("imported pairing already taken")
    }

    pub fn as_pairing(&self) -> &Pairing {
        self.0.as_ref().expect("imported pairing already taken")
    }
}

impl Drop for ImportedPairing {
    fn drop(&mut self) {
        if let Some(mut pairing) = self.0.take() {
            pairing.ed_priv.zeroize();
            pairing.x_priv.zeroize();
            if let Some(token) = &mut pairing.token {
                token.zeroize();
            }
            if let Some(secret) = &mut pairing.secret {
                secret.zeroize();
            }
        }
    }
}

impl fmt::Debug for ImportedPairing {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("ImportedPairing([REDACTED])")
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ProbeResult {
    Present,
    Missing,
    CoordinationFailed,
    Error(i32),
}

pub enum ReadResult {
    Found(KeychainBytes),
    Missing,
    CoordinationFailed,
    InteractionNotAllowed,
    Denied(i32),
    Error(i32),
}

impl fmt::Debug for ReadResult {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Found(_) => f.write_str("ReadResult::Found([REDACTED])"),
            Self::Missing => f.write_str("ReadResult::Missing"),
            Self::CoordinationFailed => f.write_str("ReadResult::CoordinationFailed"),
            Self::InteractionNotAllowed => f.write_str("ReadResult::InteractionNotAllowed"),
            Self::Denied(code) => f.debug_tuple("ReadResult::Denied").field(code).finish(),
            Self::Error(code) => f.debug_tuple("ReadResult::Error").field(code).finish(),
        }
    }
}

pub trait KeychainReader: Send + Sync {
    fn probe_exists(&self, account: &str) -> ProbeResult;
    fn read_data_silent(&self, account: &str) -> ReadResult;
    fn read_data_interactive(&self, account: &str) -> ReadResult;
}

pub struct MacKeychainReader {
    service: String,
}

impl fmt::Debug for MacKeychainReader {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("MacKeychainReader")
            .field("service", &"[REDACTED]")
            .finish()
    }
}

impl MacKeychainReader {
    pub fn new(service: impl Into<String>) -> Self {
        let service = service.into();
        assert!(
            service.starts_with(TEST_SERVICE_PREFIX),
            "explicit readers must use a throwaway keychain service"
        );
        Self { service }
    }

    #[cfg(not(test))]
    pub fn production() -> Self {
        Self {
            service: SWIFT_KEYCHAIN_SERVICE.to_owned(),
        }
    }
}

pub fn classify_osstatus(code: i32) -> ReadResult {
    match code {
        ERR_SEC_ITEM_NOT_FOUND => ReadResult::Missing,
        ERR_SEC_INTERACTION_NOT_ALLOWED => ReadResult::InteractionNotAllowed,
        ERR_SEC_USER_CANCELED | ERR_SEC_AUTH_FAILED => ReadResult::Denied(code),
        other => ReadResult::Error(other),
    }
}

fn read_data_once(service: &str, account: &str) -> ReadResult {
    let result = ItemSearchOptions::new()
        .class(ItemClass::generic_password())
        .service(service)
        .account(account)
        .cloud_sync(CloudSync::MatchSyncNo)
        .load_data(true)
        .search();
    match result {
        Ok(items) => {
            for item in items {
                if let SearchResult::Data(bytes) = item {
                    return ReadResult::Found(KeychainBytes::new(bytes));
                }
            }
            ReadResult::Missing
        }
        Err(err) => classify_osstatus(err.code()),
    }
}

impl KeychainReader for MacKeychainReader {
    fn probe_exists(&self, account: &str) -> ProbeResult {
        #[cfg(test)]
        assert_ne!(self.service, SWIFT_KEYCHAIN_SERVICE);
        let Ok(_guard) = lock_keychain() else {
            return ProbeResult::CoordinationFailed;
        };
        let _no_ui = match SecKeychain::disable_user_interaction() {
            Ok(lock) => lock,
            Err(err) => return ProbeResult::Error(err.code()),
        };
        let result = ItemSearchOptions::new()
            .class(ItemClass::generic_password())
            .service(&self.service)
            .account(account)
            .cloud_sync(CloudSync::MatchSyncNo)
            .load_attributes(true)
            .search();
        match result {
            Ok(items) if !items.is_empty() => ProbeResult::Present,
            Ok(_) => ProbeResult::Missing,
            Err(err) if err.code() == ERR_SEC_ITEM_NOT_FOUND => ProbeResult::Missing,
            Err(err) => ProbeResult::Error(err.code()),
        }
    }

    fn read_data_silent(&self, account: &str) -> ReadResult {
        #[cfg(test)]
        assert_ne!(self.service, SWIFT_KEYCHAIN_SERVICE);
        let Ok(_guard) = lock_keychain() else {
            return ReadResult::CoordinationFailed;
        };
        let _no_ui = match SecKeychain::disable_user_interaction() {
            Ok(lock) => lock,
            Err(err) => return ReadResult::Error(err.code()),
        };
        read_data_once(&self.service, account)
    }

    fn read_data_interactive(&self, account: &str) -> ReadResult {
        #[cfg(test)]
        assert_ne!(self.service, SWIFT_KEYCHAIN_SERVICE);
        let Ok(guard) = lock_keychain() else {
            return ReadResult::CoordinationFailed;
        };
        drop(guard);
        read_data_once(&self.service, account)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SwiftPairing {
    pairing: SwiftQrPayload,
    identity: SwiftIdentity,
    #[serde(default)]
    relay_knows: bool,
    #[serde(default)]
    paired: bool,
    #[serde(default)]
    paired_at: Option<f64>,
}

impl fmt::Debug for SwiftPairing {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("SwiftPairing([REDACTED])")
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SwiftQrPayload {
    v: i64,
    relay_url: String,
    mac_pubkey: String,
    #[serde(default)]
    token: String,
    #[serde(default)]
    room_id: Option<String>,
    #[serde(default)]
    secret: Option<String>,
    #[serde(default)]
    pq: Option<bool>,
}

impl Drop for SwiftQrPayload {
    fn drop(&mut self) {
        self.relay_url.zeroize();
        self.mac_pubkey.zeroize();
        self.token.zeroize();
        if let Some(room) = &mut self.room_id {
            room.zeroize();
        }
        if let Some(secret) = &mut self.secret {
            secret.zeroize();
        }
    }
}

impl fmt::Debug for SwiftQrPayload {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("SwiftQrPayload([REDACTED])")
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SwiftIdentity {
    signing_private_key: String,
    signing_public_key: String,
    session_private_key: String,
    session_public_key: String,
}

impl Drop for SwiftIdentity {
    fn drop(&mut self) {
        self.signing_private_key.zeroize();
        self.signing_public_key.zeroize();
        self.session_private_key.zeroize();
        self.session_public_key.zeroize();
    }
}

impl fmt::Debug for SwiftIdentity {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("SwiftIdentity([REDACTED])")
    }
}

fn swift_date_to_unix_ms(seconds_since_2001: f64) -> Option<u64> {
    if !seconds_since_2001.is_finite() {
        return None;
    }
    let unix_secs = seconds_since_2001 + APPLE_EPOCH_SECS;
    if unix_secs < 0.0 {
        return None;
    }
    let ms = (unix_secs * 1000.0).round();
    if !ms.is_finite() || ms < 0.0 || ms >= (u64::MAX as f64) {
        return None;
    }
    Some(ms as u64)
}

fn decode_std_key(encoded: &str) -> Result<Zeroizing<[u8; 32]>, Outcome> {
    let raw = Zeroizing::new(STANDARD.decode(encoded).map_err(|_| Outcome::InvalidKeys)?);
    let array: [u8; 32] = raw
        .as_slice()
        .try_into()
        .map_err(|_| Outcome::InvalidKeys)?;
    Ok(Zeroizing::new(array))
}

fn relay_url_allowed(relay: &str) -> bool {
    let Ok(url) = url::Url::parse(relay) else {
        return false;
    };
    let scheme_ok = url.scheme() == "wss"
        || (url.scheme() == "ws"
            && matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]")));
    scheme_ok
        && url.host_str().is_some()
        && url.username().is_empty()
        && url.password().is_none()
        && url.fragment().is_none()
}

pub fn parse_swift_pairing(bytes: &KeychainBytes) -> Result<ImportedPairing, Outcome> {
    let slice = bytes.as_slice();
    if slice.is_empty() {
        return Err(Outcome::Empty);
    }
    if slice.len() > MAX_ITEM_BYTES {
        return Err(Outcome::Oversized);
    }
    let raw: SwiftPairing = serde_json::from_slice(slice).map_err(|_| Outcome::Malformed)?;
    if !(raw.paired || raw.relay_knows) {
        return Err(Outcome::NotPaired);
    }
    if raw.pairing.v != 3 {
        return Err(Outcome::UnsupportedVersion);
    }
    let Some(room) = raw.pairing.room_id.as_deref() else {
        return Err(Outcome::InvalidRoom);
    };
    if room.len() != 43
        || !room
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
    {
        return Err(Outcome::InvalidRoom);
    }
    if !relay_url_allowed(&raw.pairing.relay_url) {
        return Err(Outcome::InvalidRelay);
    }
    let host_key_bytes = unb64(&raw.pairing.mac_pubkey).ok_or(Outcome::InvalidKeys)?;
    if host_key_bytes.len() != 32 {
        return Err(Outcome::InvalidKeys);
    }
    let ed_priv = decode_std_key(&raw.identity.signing_private_key)?;
    let ed_pub = decode_std_key(&raw.identity.signing_public_key)?;
    let x_priv = decode_std_key(&raw.identity.session_private_key)?;
    let x_pub = decode_std_key(&raw.identity.session_public_key)?;
    if wire::signing_public(&ed_priv) != *ed_pub || wire::static_public(&x_priv) != *x_pub {
        return Err(Outcome::InvalidKeys);
    }
    let token = (!raw.pairing.token.is_empty()).then_some(raw.pairing.token.as_str());
    let secret = raw.pairing.secret.as_deref().filter(|s| !s.is_empty());
    for value in [token, secret].into_iter().flatten() {
        let _decoded = Zeroizing::new(unb64(value).ok_or(Outcome::InvalidRecord)?);
    }
    let imported = ImportedPairing::new(Pairing {
        v: 1,
        relay: raw.pairing.relay_url.clone(),
        room: room.to_owned(),
        host_key: raw.pairing.mac_pubkey.clone(),
        ed_priv: b64(ed_priv.as_slice()),
        x_priv: b64(x_priv.as_slice()),
        standing: Standing::Known,
        pq: raw.pairing.pq.unwrap_or(false),
        token: token.map(str::to_owned),
        secret: secret.map(str::to_owned),
        paired_at: raw.paired_at.and_then(swift_date_to_unix_ms),
        direct_recovery: None,
    });
    if !imported.as_pairing().valid() {
        return Err(Outcome::InvalidRecord);
    }
    Ok(imported)
}

pub enum QuietOutcome {
    Ready(ImportedPairing),
    NeedsInteraction,
    Unavailable,
}

impl fmt::Debug for QuietOutcome {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Ready(_) => f.write_str("QuietOutcome::Ready([REDACTED])"),
            Self::NeedsInteraction => f.write_str("QuietOutcome::NeedsInteraction"),
            Self::Unavailable => f.write_str("QuietOutcome::Unavailable"),
        }
    }
}

pub enum InteractiveOutcome {
    Ready(ImportedPairing),
    Denied,
    Failed,
}

impl fmt::Debug for InteractiveOutcome {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Ready(_) => f.write_str("InteractiveOutcome::Ready([REDACTED])"),
            Self::Denied => f.write_str("InteractiveOutcome::Denied"),
            Self::Failed => f.write_str("InteractiveOutcome::Failed"),
        }
    }
}

pub type LogSink = Arc<dyn Fn(&str) + Send + Sync>;

fn default_log_sink() -> LogSink {
    Arc::new(|line| eprintln!("{line}"))
}

#[derive(Clone)]
pub struct Importer {
    reader: Arc<dyn KeychainReader>,
    timeout: Duration,
    log: LogSink,
}

impl fmt::Debug for Importer {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Importer")
            .field("timeout", &self.timeout)
            .finish()
    }
}

impl Importer {
    pub fn new(reader: Arc<dyn KeychainReader>) -> Self {
        Self {
            reader,
            timeout: INTERACTIVE_TIMEOUT,
            log: default_log_sink(),
        }
    }

    #[cfg(not(test))]
    pub fn production() -> Self {
        Self::new(Arc::new(MacKeychainReader::production()))
    }

    #[must_use]
    pub fn with_timeout(mut self, timeout: Duration) -> Self {
        self.timeout = timeout;
        self
    }

    #[must_use]
    pub fn with_log(mut self, log: LogSink) -> Self {
        self.log = log;
        self
    }

    pub fn timeout(&self) -> Duration {
        self.timeout
    }

    pub fn log_outcome(&self, outcome: Outcome, osstatus: Option<i32>) {
        let line = format_log_line(outcome, osstatus);
        (self.log)(&line);
    }

    pub fn quiet_check(&self) -> QuietOutcome {
        match self.reader.probe_exists(UNPAIRED_ACCOUNT) {
            ProbeResult::Present => {
                self.log_outcome(Outcome::UnpairedMarker, None);
                return QuietOutcome::Unavailable;
            }
            ProbeResult::Error(code) => {
                self.log_outcome(Outcome::KeychainError, Some(code));
                return QuietOutcome::Unavailable;
            }
            ProbeResult::CoordinationFailed => {
                self.log_outcome(Outcome::KeychainError, None);
                return QuietOutcome::Unavailable;
            }
            ProbeResult::Missing => {}
        }
        match self.reader.probe_exists(PAIRING_ACCOUNT) {
            ProbeResult::Missing => {
                self.log_outcome(Outcome::Missing, None);
                return QuietOutcome::Unavailable;
            }
            ProbeResult::Error(code) => {
                self.log_outcome(Outcome::KeychainError, Some(code));
                return QuietOutcome::Unavailable;
            }
            ProbeResult::CoordinationFailed => {
                self.log_outcome(Outcome::KeychainError, None);
                return QuietOutcome::Unavailable;
            }
            ProbeResult::Present => {}
        }
        match self.reader.read_data_silent(PAIRING_ACCOUNT) {
            ReadResult::Found(bytes) => match parse_swift_pairing(&bytes) {
                Ok(pairing) => QuietOutcome::Ready(pairing),
                Err(outcome) => {
                    self.log_outcome(outcome, None);
                    QuietOutcome::Unavailable
                }
            },
            ReadResult::InteractionNotAllowed => {
                self.log_outcome(
                    Outcome::NeedsInteraction,
                    Some(ERR_SEC_INTERACTION_NOT_ALLOWED),
                );
                QuietOutcome::NeedsInteraction
            }
            ReadResult::Missing => {
                self.log_outcome(Outcome::Missing, None);
                QuietOutcome::Unavailable
            }
            ReadResult::CoordinationFailed => {
                self.log_outcome(Outcome::KeychainError, None);
                QuietOutcome::Unavailable
            }
            ReadResult::Denied(code) | ReadResult::Error(code) => {
                self.log_outcome(Outcome::KeychainError, Some(code));
                QuietOutcome::Unavailable
            }
        }
    }

    pub fn read_interactive(&self) -> InteractiveOutcome {
        match self.reader.probe_exists(UNPAIRED_ACCOUNT) {
            ProbeResult::Present => {
                self.log_outcome(Outcome::UnpairedMarker, None);
                return InteractiveOutcome::Failed;
            }
            ProbeResult::Error(code) => {
                self.log_outcome(Outcome::KeychainError, Some(code));
                return InteractiveOutcome::Failed;
            }
            ProbeResult::CoordinationFailed => {
                self.log_outcome(Outcome::KeychainError, None);
                return InteractiveOutcome::Failed;
            }
            ProbeResult::Missing => {}
        }
        match self.reader.read_data_interactive(PAIRING_ACCOUNT) {
            ReadResult::Found(bytes) => match parse_swift_pairing(&bytes) {
                Ok(pairing) => InteractiveOutcome::Ready(pairing),
                Err(outcome) => {
                    self.log_outcome(outcome, None);
                    InteractiveOutcome::Failed
                }
            },
            ReadResult::Denied(code) => {
                self.log_outcome(Outcome::Declined, Some(code));
                InteractiveOutcome::Denied
            }
            ReadResult::InteractionNotAllowed => {
                self.log_outcome(
                    Outcome::KeychainError,
                    Some(ERR_SEC_INTERACTION_NOT_ALLOWED),
                );
                InteractiveOutcome::Failed
            }
            ReadResult::Missing => {
                self.log_outcome(Outcome::Missing, None);
                InteractiveOutcome::Failed
            }
            ReadResult::CoordinationFailed => {
                self.log_outcome(Outcome::KeychainError, None);
                InteractiveOutcome::Failed
            }
            ReadResult::Error(code) => {
                self.log_outcome(Outcome::KeychainError, Some(code));
                InteractiveOutcome::Failed
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[should_panic(expected = "throwaway keychain service")]
    fn refuses_real_swift_service_in_tests() {
        let _ = MacKeychainReader::new(SWIFT_KEYCHAIN_SERVICE);
    }

    #[test]
    #[should_panic(expected = "throwaway keychain service")]
    fn refuses_non_test_service_prefix_in_tests() {
        let _ = MacKeychainReader::new("to.yumi.yorozu.desktop");
    }

    #[test]
    fn apple_date_converts_to_unix_millis() {
        assert_eq!(swift_date_to_unix_ms(0.0), Some(978_307_200_000));
        assert_eq!(
            swift_date_to_unix_ms(786_000_000.5),
            Some(1_764_307_200_500)
        );
        assert_eq!(swift_date_to_unix_ms(f64::NAN), None);
        assert_eq!(swift_date_to_unix_ms(f64::INFINITY), None);
        assert_eq!(swift_date_to_unix_ms(-1_000_000_000.0), None);
        assert!(swift_date_to_unix_ms(18_446_743_095_402_348.0).is_some());
        assert_eq!(swift_date_to_unix_ms(18_446_743_095_402_352.0), None);
    }

    #[test]
    fn debug_impls_redact_all_secrets() {
        let ed = [0x11; 32];
        let x = [0x22; 32];
        let host = [0x33; 32];
        let room = b64([0x44; 32]);
        let token = "SENTINEL_TOKEN_VALUE_123456";
        let secret = "SENTINEL_SECRET_VALUE_654321";
        let ed_std = STANDARD.encode(ed);
        let x_std = STANDARD.encode(x);
        let ed_url = b64(ed);
        let x_url = b64(x);
        let swift = SwiftPairing {
            pairing: SwiftQrPayload {
                v: 3,
                relay_url: "wss://relay.example.invalid".into(),
                mac_pubkey: b64(host),
                token: token.into(),
                room_id: Some(room.clone()),
                secret: Some(secret.into()),
                pq: Some(true),
            },
            identity: SwiftIdentity {
                signing_private_key: ed_std.clone(),
                signing_public_key: STANDARD.encode(wire::signing_public(&ed)),
                session_private_key: x_std.clone(),
                session_public_key: STANDARD.encode(wire::static_public(&x)),
            },
            relay_knows: true,
            paired: true,
            paired_at: Some(786_000_000.0),
        };
        let raw = KeychainBytes::new(format!("{token}:{secret}:{ed_std}:{x_std}").into_bytes());
        let imported = ImportedPairing::new(Pairing {
            v: 1,
            relay: "wss://relay.example.invalid".into(),
            room,
            host_key: b64(host),
            ed_priv: ed_url.clone(),
            x_priv: x_url.clone(),
            standing: Standing::Known,
            pq: true,
            token: Some(token.into()),
            secret: Some(secret.into()),
            paired_at: Some(1_764_307_200_000),
            direct_recovery: None,
        });
        let reader = MacKeychainReader::new(format!("{TEST_SERVICE_PREFIX}sentinel-debug"));
        let importer = Importer::new(Arc::new(reader));
        let outputs = [
            format!("{swift:?}"),
            format!("{:?}", swift.pairing),
            format!("{:?}", swift.identity),
            format!("{raw:?}"),
            format!("{imported:?}"),
            format!("{:?}", ReadResult::Found(raw)),
            format!("{:?}", QuietOutcome::Ready(imported.clone())),
            format!("{:?}", InteractiveOutcome::Ready(imported)),
            format!("{importer:?}"),
            format!(
                "{:?}",
                MacKeychainReader::new(format!("{TEST_SERVICE_PREFIX}other"))
            ),
            format!("{}", Outcome::Malformed),
        ];
        for output in &outputs {
            for needle in [
                token,
                secret,
                &ed_std,
                &x_std,
                &ed_url,
                &x_url,
                "sentinel-debug",
            ] {
                assert!(
                    !output.contains(needle),
                    "secret leaked into debug/display output: {output}"
                );
            }
        }
    }

    #[test]
    fn coordination_failure_is_neither_missing_nor_denied() {
        struct FailedReader(Option<&'static str>);
        impl KeychainReader for FailedReader {
            fn probe_exists(&self, account: &str) -> ProbeResult {
                if self.0 == Some(account) {
                    ProbeResult::CoordinationFailed
                } else if account == UNPAIRED_ACCOUNT {
                    ProbeResult::Missing
                } else {
                    ProbeResult::Present
                }
            }

            fn read_data_silent(&self, _: &str) -> ReadResult {
                assert!(self.0.is_none(), "must not read after failed probe");
                ReadResult::CoordinationFailed
            }

            fn read_data_interactive(&self, _: &str) -> ReadResult {
                assert!(self.0.is_none(), "must not read after failed probe");
                ReadResult::CoordinationFailed
            }
        }
        for account in [Some(UNPAIRED_ACCOUNT), Some(PAIRING_ACCOUNT), None] {
            let logs = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
            let sink = logs.clone();
            let importer = Importer::new(Arc::new(FailedReader(account)))
                .with_log(Arc::new(move |line| sink.lock().unwrap().push(line.into())));
            assert!(matches!(importer.quiet_check(), QuietOutcome::Unavailable));
            if account != Some(PAIRING_ACCOUNT) {
                assert!(matches!(
                    importer.read_interactive(),
                    InteractiveOutcome::Failed
                ));
                assert_eq!(
                    *logs.lock().unwrap(),
                    vec![
                        "macos_pairing_import outcome=keychain_error".to_owned(),
                        "macos_pairing_import outcome=keychain_error".to_owned(),
                    ]
                );
            } else {
                assert_eq!(
                    *logs.lock().unwrap(),
                    vec!["macos_pairing_import outcome=keychain_error".to_owned()]
                );
            }
        }
    }

    #[test]
    fn import_validation_preserves_token_and_secret_acceptance() {
        let ed = [17; 32];
        let x = [34; 32];
        let mut raw = serde_json::json!({
            "pairing": {
                "v": 3, "relayUrl": "wss://relay.example.invalid",
                "macPubkey": b64([51; 32]), "roomId": b64([68; 32]),
                "token": "AQ", "secret": "Ag",
            },
            "identity": {
                "signingPrivateKey": STANDARD.encode(ed),
                "signingPublicKey": STANDARD.encode(wire::signing_public(&ed)),
                "sessionPrivateKey": STANDARD.encode(x),
                "sessionPublicKey": STANDARD.encode(wire::static_public(&x)),
            },
            "paired": true,
        });
        let parse = |value: &serde_json::Value| {
            parse_swift_pairing(&KeychainBytes::new(serde_json::to_vec(value).unwrap()))
        };
        let imported = parse(&raw).unwrap();
        assert_eq!(imported.as_pairing().token.as_deref(), Some("AQ"));
        assert_eq!(imported.as_pairing().secret.as_deref(), Some("Ag"));
        assert_eq!(imported.as_pairing().ed_priv, b64(ed));
        raw["pairing"]["secret"] = serde_json::json!("bad!");
        assert_eq!(parse(&raw).unwrap_err(), Outcome::InvalidRecord);
        raw["pairing"]["secret"] = serde_json::json!("Ag");
        raw["pairing"]["token"] = serde_json::json!("bad!");
        assert_eq!(parse(&raw).unwrap_err(), Outcome::InvalidRecord);
        raw["pairing"]["token"] = serde_json::json!("");
        raw["pairing"]["secret"] = serde_json::json!("");
        let imported = parse(&raw).unwrap();
        assert_eq!(imported.as_pairing().token, None);
        assert_eq!(imported.as_pairing().secret, None);
    }

    #[test]
    fn quiet_probe_and_read_restore_user_interaction_under_shared_mutex() {
        let reader =
            MacKeychainReader::new(format!("{TEST_SERVICE_PREFIX}{}", uuid::Uuid::new_v4()));
        assert_eq!(reader.probe_exists(PAIRING_ACCOUNT), ProbeResult::Missing);
        assert!(matches!(
            reader.read_data_silent(PAIRING_ACCOUNT),
            ReadResult::Missing
        ));
        let _guard = lock_keychain().unwrap();
        assert!(SecKeychain::user_interaction_allowed().unwrap());
    }
}
