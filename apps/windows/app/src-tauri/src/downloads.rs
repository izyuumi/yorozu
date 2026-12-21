use crate::attachments::AttachmentBridge;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fs,
    io::{self, Write},
    path::{Path, PathBuf},
    sync::{Mutex, MutexGuard},
    time::{SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Manager, State};
use yorozu_core::i18n;
use yorozu_core::transfer::extension_mime;

pub const INDEX_FILE: &str = "downloads.json";
pub const WIPE_MARKER: &str = "downloads.wipe";
pub const NONCE_FILE: &str = "downloads.pairing";
const MAX_ENTRIES: usize = 5000;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SenderKind {
    #[default]
    Agent,
    User,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadRecord {
    pub attachment_id: String,
    pub filename: String,
    pub mime_type: String,
    pub size_bytes: u64,
    pub downloaded_at_ms: i64,
    pub conversation_id: String,
    pub conversation_title: String,
    pub message_id: String,
    pub sender_kind: SenderKind,
    pub local_path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub saved_as_path: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadView {
    #[serde(flatten)]
    pub record: DownloadRecord,
    pub exists_on_disk: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Origin {
    pub conversation_id: String,
    pub conversation_title: String,
    pub message_id: String,
    pub sender_kind: SenderKind,
    pub filename: Option<String>,
    pub mime_type: Option<String>,
    pub size_bytes: Option<u64>,
}

fn text(value: &Value, key: &str) -> Option<String> {
    value.get(key).and_then(Value::as_str).map(str::to_owned)
}

fn describe(origin: &mut Origin, attachment: &Value) {
    origin.filename = text(attachment, "name");
    origin.mime_type = text(attachment, "mime");
    origin.size_bytes = attachment.get("size").and_then(Value::as_u64);
}

pub fn origin(snapshot: &Value, attachment_id: &str) -> Origin {
    let mut found = Origin::default();
    let matches = |a: &&Value| a.get("id").and_then(Value::as_str) == Some(attachment_id);
    if let Some(open) = snapshot.get("open").filter(|o| o.is_object()) {
        let items = open.get("items").and_then(Value::as_array);
        for item in items.into_iter().flatten() {
            let attachments = item.get("attachments").and_then(Value::as_array);
            if let Some(attachment) = attachments.into_iter().flatten().find(matches) {
                found.conversation_id = text(open, "convId").unwrap_or_default();
                found.conversation_title = text(open, "title").unwrap_or_default();
                found.message_id = text(item, "id").unwrap_or_default();
                if item.get("kind").and_then(Value::as_str) == Some("user") {
                    found.sender_kind = SenderKind::User;
                }
                describe(&mut found, attachment);
                return found;
            }
        }
    }
    let transfers = snapshot.get("transfers").and_then(Value::as_array);
    if let Some(transfer) = transfers
        .into_iter()
        .flatten()
        .find(|t| t.get("attachmentId").and_then(Value::as_str) == Some(attachment_id))
    {
        found.conversation_id = text(transfer, "convId").unwrap_or_default();
        describe(&mut found, transfer);
    }
    if !found.conversation_id.is_empty() {
        let list = snapshot.get("list").and_then(Value::as_array);
        found.conversation_title = list
            .into_iter()
            .flatten()
            .find(|c| text(c, "convId").as_deref() == Some(found.conversation_id.as_str()))
            .and_then(|c| text(c, "title"))
            .unwrap_or_default();
    }
    found
}

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX))
        .unwrap_or(0)
}

fn modified_ms(path: &Path) -> Option<i64> {
    let modified = fs::metadata(path).ok()?.modified().ok()?;
    let elapsed = modified.duration_since(UNIX_EPOCH).ok()?;
    i64::try_from(elapsed.as_millis()).ok()
}

pub fn build_record(
    attachment_id: &str,
    local: &Path,
    origin: Origin,
    downloaded_at_ms: i64,
) -> DownloadRecord {
    let filename = origin.filename.unwrap_or_else(|| {
        local
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default()
    });
    let mime_type = origin.mime_type.unwrap_or_else(|| {
        extension_mime(&filename)
            .unwrap_or("application/octet-stream")
            .to_owned()
    });
    let size_bytes = origin
        .size_bytes
        .or_else(|| fs::metadata(local).ok().map(|m| m.len()))
        .unwrap_or(0);
    DownloadRecord {
        attachment_id: attachment_id.to_owned(),
        filename,
        mime_type,
        size_bytes,
        downloaded_at_ms,
        conversation_id: origin.conversation_id,
        conversation_title: origin.conversation_title,
        message_id: origin.message_id,
        sender_kind: origin.sender_kind,
        local_path: local.to_string_lossy().into_owned(),
        saved_as_path: None,
    }
}

pub fn wipes_history(previous: Option<&str>, next: &str) -> bool {
    match next {
        "Unpaired" => matches!(previous, Some("Paired" | "Pairing" | "Removed")),
        "Removed" => matches!(previous, Some("Paired" | "Pairing")),
        _ => false,
    }
}

fn digest(parts: &[&[u8]]) -> String {
    let mut hash = Sha256::new();
    for part in parts {
        hash.update(part);
        hash.update([0]);
    }
    hash.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

pub fn pairing_key(
    relay: &str,
    fingerprint: &str,
    paired_at: Option<u64>,
    instance: Option<&str>,
) -> String {
    digest(&[
        relay.as_bytes(),
        fingerprint.as_bytes(),
        &paired_at.unwrap_or(0).to_le_bytes(),
        instance.unwrap_or_default().as_bytes(),
    ])
}

#[derive(Serialize, Deserialize)]
struct Index {
    pairing: String,
    entries: Vec<DownloadRecord>,
}

#[derive(Default)]
struct Guarded {
    generation: u64,
    pairing: Option<String>,
    leaving: bool,
    pending: HashMap<String, Origin>,
    requested: HashMap<String, u64>,
    isolated: bool,
}

type Identify = Box<dyn Fn() -> Option<String> + Send + Sync>;

pub struct Downloads {
    path: PathBuf,
    marker: PathBuf,
    nonce: PathBuf,
    lock: Mutex<Guarded>,
    identify: Identify,
}

fn remove_if_present(path: &Path) -> io::Result<()> {
    match fs::remove_file(path) {
        Err(err) if err.kind() != io::ErrorKind::NotFound => Err(err),
        _ => Ok(()),
    }
}

impl Downloads {
    pub fn new(data_dir: &Path) -> Self {
        let marker = data_dir.join(WIPE_MARKER);
        let isolated = marker.exists();
        Self {
            path: data_dir.join(INDEX_FILE),
            marker,
            nonce: data_dir.join(NONCE_FILE),
            lock: Mutex::new(Guarded {
                isolated,
                ..Guarded::default()
            }),
            identify: Box::new(|| None),
        }
    }

    pub fn identified_by(
        mut self,
        identify: impl Fn() -> Option<String> + Send + Sync + 'static,
    ) -> Self {
        self.identify = Box::new(identify);
        self
    }

    fn guard(&self) -> MutexGuard<'_, Guarded> {
        self.lock.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn settle(&self, guard: &mut Guarded) -> io::Result<()> {
        if !guard.isolated {
            return Ok(());
        }
        remove_if_present(&self.nonce)?;
        remove_if_present(&self.path)?;
        remove_if_present(&self.marker)?;
        guard.isolated = false;
        Ok(())
    }

    fn key(&self, _: &Guarded, create: bool) -> io::Result<Option<String>> {
        let Some(base) = (self.identify)() else {
            return Ok(None);
        };
        let nonce = match fs::read(&self.nonce) {
            Ok(nonce) => nonce,
            Err(err) if err.kind() == io::ErrorKind::NotFound && create => {
                let nonce = uuid::Uuid::new_v4().to_string().into_bytes();
                self.write_atomic(&self.nonce, &nonce)?;
                nonce
            }
            Err(err) if err.kind() == io::ErrorKind::NotFound => Vec::new(),
            Err(err) => return Err(err),
        };
        Ok(Some(digest(&[base.as_bytes(), &nonce])))
    }

    fn write_atomic(&self, path: &Path, bytes: &[u8]) -> io::Result<()> {
        let parent = path
            .parent()
            .ok_or_else(|| io::Error::other("Missing data directory"))?;
        fs::create_dir_all(parent)?;
        let mut tmp = tempfile::NamedTempFile::new_in(parent)?;
        tmp.write_all(bytes)?;
        tmp.as_file().sync_all()?;
        tmp.persist(path).map_err(|e| e.error)?;
        Ok(())
    }

    pub fn generation(&self) -> u64 {
        self.guard().generation
    }

    pub fn when_current<T>(&self, generation: u64, run: impl FnOnce() -> T) -> Option<T> {
        let guard = self.guard();
        let out = (guard.generation == generation).then(run);
        drop(guard);
        out
    }

    pub fn fetch(
        &self,
        generation: u64,
        snapshot: Option<&Value>,
        attachment_id: &str,
        dispatch: impl FnOnce() -> Result<(), String>,
    ) -> Result<bool, String> {
        let found = snapshot
            .map(|s| origin(s, attachment_id))
            .unwrap_or_default();
        let mut guard = self.guard();
        if guard.generation != generation
            || guard.leaving
            || guard.pairing.as_deref() != Some("Paired")
        {
            return Ok(false);
        }
        dispatch()?;
        if !found.message_id.is_empty() {
            guard.pending.insert(attachment_id.to_owned(), found);
        }
        guard.requested.insert(attachment_id.to_owned(), generation);
        Ok(true)
    }

    pub fn leave(&self, send: impl FnOnce() -> Result<(), String>) -> Result<(), String> {
        let mut guard = self.guard();
        guard.generation += 1;
        guard.pending.clear();
        guard.leaving = guard.pairing.as_deref() == Some("Paired");
        send()
    }

    pub fn accepts(&self, generation: u64, attachment_id: &str) -> bool {
        let guard = self.guard();
        guard.generation == generation
            && guard
                .requested
                .get(attachment_id)
                .is_none_or(|g| *g == generation)
    }

    pub fn forget_pending(&self, attachment_id: &str) {
        let mut guard = self.guard();
        guard.pending.remove(attachment_id);
        guard.requested.remove(attachment_id);
    }

    pub fn pairing_changed(&self, state: &str) -> io::Result<bool> {
        let mut guard = self.guard();
        let previous = guard.pairing.replace(state.to_owned());
        if state != "Paired" {
            guard.leaving = false;
        }
        if !wipes_history(previous.as_deref(), state) {
            return Ok(false);
        }
        self.wipe_locked(&mut guard)?;
        Ok(true)
    }

    fn load(&self, key: &str) -> io::Result<Option<Vec<DownloadRecord>>> {
        match fs::read(&self.path) {
            Ok(bytes) => serde_json::from_slice::<Index>(&bytes)
                .map(|index| (index.pairing == key).then_some(index.entries))
                .map_err(|err| io::Error::new(io::ErrorKind::InvalidData, err)),
            Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(Some(Vec::new())),
            Err(err) => Err(err),
        }
    }

    fn store(&self, key: &str, entries: Vec<DownloadRecord>) -> io::Result<()> {
        let index = Index {
            pairing: key.to_owned(),
            entries,
        };
        let bytes = serde_json::to_vec(&index).map_err(io::Error::other)?;
        self.write_atomic(&self.path, &bytes)
    }

    fn update<T>(
        &self,
        generation: Option<u64>,
        change: impl FnOnce(&mut Vec<DownloadRecord>) -> T,
    ) -> io::Result<Option<T>> {
        let mut guard = self.guard();
        if generation.is_some_and(|g| g != guard.generation) {
            return Ok(None);
        }
        self.settle(&mut guard)?;
        let Some(key) = self.key(&guard, true)? else {
            return Ok(None);
        };
        let mut entries = match self.load(&key)? {
            Some(entries) => entries,
            None if generation.is_some() => Vec::new(),
            None => return Ok(None),
        };
        let out = change(&mut entries);
        self.store(&key, entries)?;
        Ok(Some(out))
    }

    pub fn upsert(&self, generation: u64, mut record: DownloadRecord) -> io::Result<bool> {
        let written = self.update(Some(generation), |entries| {
            if let Some(index) = entries
                .iter()
                .position(|e| e.attachment_id == record.attachment_id)
            {
                let old = entries.remove(index);
                keep_origin(&mut record, old);
            }
            entries.push(record);
            if entries.len() > MAX_ENTRIES {
                sort_newest_first(entries);
                entries.truncate(MAX_ENTRIES);
            }
        })?;
        Ok(written.is_some())
    }

    pub fn record_completed(
        &self,
        generation: u64,
        snapshot: Option<&Value>,
        attachment_id: &str,
        local: &Path,
        saved_as: Option<&Path>,
        at_ms: i64,
    ) -> io::Result<bool> {
        let mut found = snapshot
            .map(|s| origin(s, attachment_id))
            .unwrap_or_default();
        let pending = {
            let mut guard = self.guard();
            if guard.generation != generation {
                return Ok(false);
            }
            if guard
                .requested
                .remove(attachment_id)
                .is_some_and(|g| g != generation)
            {
                return Ok(false);
            }
            guard.pending.remove(attachment_id)
        };
        if let Some(pending) = pending.filter(|_| found.message_id.is_empty()) {
            found = Origin {
                filename: found.filename.or(pending.filename),
                mime_type: found.mime_type.or(pending.mime_type),
                size_bytes: found.size_bytes.or(pending.size_bytes),
                ..pending
            };
        }
        let mut record = build_record(attachment_id, local, found, at_ms);
        record.saved_as_path = saved_as.map(|p| p.to_string_lossy().into_owned());
        self.upsert(generation, record)
    }

    pub fn record_saved_as(
        &self,
        generation: u64,
        snapshot: Option<&Value>,
        attachment_id: &str,
        local: &Path,
        dest: &Path,
    ) -> io::Result<bool> {
        let dest_text = dest.to_string_lossy().into_owned();
        let known = self.update(Some(generation), |entries| {
            match entries
                .iter_mut()
                .find(|e| e.attachment_id == attachment_id)
            {
                Some(entry) => {
                    entry.saved_as_path = Some(dest_text);
                    true
                }
                None => false,
            }
        })?;
        match known {
            None => Ok(false),
            Some(true) => Ok(true),
            Some(false) => {
                let at = modified_ms(local).unwrap_or_else(now_ms);
                self.record_completed(generation, snapshot, attachment_id, local, Some(dest), at)
            }
        }
    }

    pub fn list(&self) -> io::Result<Vec<DownloadView>> {
        let mut entries = {
            let mut guard = self.guard();
            if self.settle(&mut guard).is_err() {
                return Ok(Vec::new());
            }
            let Some(key) = self.key(&guard, false)? else {
                return Ok(Vec::new());
            };
            self.load(&key)?.unwrap_or_default()
        };
        sort_newest_first(&mut entries);
        Ok(entries
            .into_iter()
            .map(|record| {
                let exists_on_disk = Path::new(&record.local_path).is_file();
                DownloadView {
                    record,
                    exists_on_disk,
                }
            })
            .collect())
    }

    #[cfg(test)]
    pub fn find(&self, attachment_id: &str) -> Option<DownloadRecord> {
        self.list()
            .ok()?
            .into_iter()
            .map(|view| view.record)
            .find(|e| e.attachment_id == attachment_id)
    }

    pub fn remove(&self, attachment_ids: &[String]) -> io::Result<usize> {
        let removed = self.update(None, |entries| {
            let before = entries.len();
            entries.retain(|e| !attachment_ids.contains(&e.attachment_id));
            before - entries.len()
        })?;
        Ok(removed.unwrap_or(0))
    }

    #[cfg(test)]
    pub fn wipe(&self) -> io::Result<()> {
        self.wipe_locked(&mut self.guard())
    }

    fn wipe_locked(&self, guard: &mut Guarded) -> io::Result<()> {
        guard.generation += 1;
        guard.pending.clear();
        guard.isolated = true;
        self.settle(guard).inspect_err(|_| {
            let _ = fs::write(&self.marker, b"");
        })
    }
}

fn keep_origin(record: &mut DownloadRecord, old: DownloadRecord) {
    if record.saved_as_path.is_none() {
        record.saved_as_path = old.saved_as_path;
    }
    if !record.conversation_id.is_empty() && record.conversation_id != old.conversation_id {
        return;
    }
    record.conversation_id = old.conversation_id;
    if record.conversation_title.is_empty() {
        record.conversation_title = old.conversation_title;
    }
    if record.message_id.is_empty() {
        record.message_id = old.message_id;
        record.sender_kind = old.sender_kind;
    }
}

fn sort_newest_first(entries: &mut [DownloadRecord]) {
    entries.sort_by(|a, b| {
        b.downloaded_at_ms
            .cmp(&a.downloaded_at_ms)
            .then_with(|| a.attachment_id.cmp(&b.attachment_id))
    });
}

pub fn failure(_: io::Error) -> String {
    i18n::t("Couldn’t update the downloads list.").to_owned()
}

#[tauri::command]
pub async fn list_downloads(app: AppHandle) -> Result<Vec<DownloadView>, String> {
    let unreadable = || i18n::t("Couldn’t read the downloads list.").to_owned();
    tauri::async_runtime::spawn_blocking(move || match app.try_state::<AttachmentBridge>() {
        Some(bridge) => bridge.downloads().list().map_err(|_| unreadable()),
        None => Ok(Vec::new()),
    })
    .await
    .map_err(|_| unreadable())?
}

#[tauri::command]
pub fn remove_downloads(
    bridge: State<'_, AttachmentBridge>,
    attachment_ids: Vec<String>,
) -> Result<(), String> {
    bridge
        .downloads()
        .remove(&attachment_ids)
        .map(|_| ())
        .map_err(failure)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    struct TempDir(PathBuf);
    impl TempDir {
        fn new(name: &str) -> Self {
            let dir = std::env::temp_dir()
                .join(format!("yorozu-downloads-{name}-{}", uuid::Uuid::new_v4()));
            fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn open_as(dir: &Path, key: &'static str) -> Downloads {
        Downloads::new(dir).identified_by(move || Some(key.to_owned()))
    }

    fn open(dir: &Path) -> Downloads {
        open_as(dir, "pairing")
    }

    fn paired(dir: &Path) -> Downloads {
        let downloads = open(dir);
        downloads.pairing_changed("Paired").unwrap();
        downloads
    }

    fn record(id: &str, at: i64, local: &Path) -> DownloadRecord {
        DownloadRecord {
            attachment_id: id.into(),
            filename: format!("{id}.txt"),
            mime_type: "text/plain".into(),
            size_bytes: 3,
            downloaded_at_ms: at,
            conversation_id: "conv".into(),
            conversation_title: "Thread".into(),
            message_id: "message".into(),
            sender_kind: SenderKind::Agent,
            local_path: local.to_string_lossy().into_owned(),
            saved_as_path: None,
        }
    }

    fn file(dir: &Path, name: &str) -> PathBuf {
        let path = dir.join(name);
        fs::write(&path, b"abc").unwrap();
        path
    }

    #[test]
    fn persists_and_reloads_newest_first() {
        let dir = TempDir::new("persist");
        let a = file(&dir.0, "a");
        let b = file(&dir.0, "b");
        let downloads = open(&dir.0);
        downloads.upsert(0, record("old", 10, &a)).unwrap();
        downloads.upsert(0, record("new", 30, &b)).unwrap();
        downloads.upsert(0, record("mid", 20, &a)).unwrap();

        let reloaded = open(&dir.0);
        let ids: Vec<_> = reloaded
            .list()
            .unwrap()
            .into_iter()
            .map(|v| v.record.attachment_id)
            .collect();
        assert_eq!(ids, ["new", "mid", "old"]);
        let mut leftovers: Vec<_> = fs::read_dir(&dir.0)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|n| n != "a" && n != "b")
            .collect();
        leftovers.sort();
        assert_eq!(
            leftovers,
            [INDEX_FILE, NONCE_FILE],
            "atomic write leaves no temp file"
        );
    }

    #[test]
    fn a_malformed_index_fails_and_mutations_keep_its_bytes() {
        let dir = TempDir::new("corrupt");
        let index = dir.0.join(INDEX_FILE);
        let original = b"{not json".to_vec();
        fs::write(&index, &original).unwrap();
        let downloads = open(&dir.0);
        let a = file(&dir.0, "a");
        let kind = |r: io::Error| r.kind();
        assert_eq!(
            downloads.list().map_err(kind).err(),
            Some(io::ErrorKind::InvalidData)
        );
        assert_eq!(
            downloads
                .upsert(0, record("one", 1, &a))
                .map_err(kind)
                .err(),
            Some(io::ErrorKind::InvalidData)
        );
        assert!(downloads.remove(&["one".into()]).is_err());
        assert!(downloads
            .record_completed(0, None, "two", &a, None, 2)
            .is_err());
        assert!(downloads
            .record_saved_as(0, None, "three", &a, &dir.0.join("copy"))
            .is_err());
        assert_eq!(fs::read(&index).unwrap(), original);
    }

    #[test]
    fn a_read_error_aborts_the_change_instead_of_overwriting_history() {
        let dir = TempDir::new("read-error");
        let index = dir.0.join(INDEX_FILE);
        fs::create_dir(&index).unwrap();
        fs::write(index.join("keep"), b"history").unwrap();
        let downloads = open(&dir.0);
        let a = file(&dir.0, "a");
        assert!(downloads.list().is_err());
        assert!(downloads.upsert(0, record("one", 1, &a)).is_err());
        assert!(downloads.remove(&["one".into()]).is_err());
        assert!(downloads
            .record_completed(0, None, "two", &a, None, 2)
            .is_err());
        assert!(index.is_dir());
        assert_eq!(fs::read(index.join("keep")).unwrap(), b"history");
    }

    #[test]
    fn a_paired_restart_keeps_history() {
        let dir = TempDir::new("restart");
        let a = file(&dir.0, "a");
        open(&dir.0).upsert(0, record("a", 1, &a)).unwrap();
        let downloads = open(&dir.0);
        for state in ["Unpaired", "Paired"] {
            assert!(!downloads.pairing_changed(state).unwrap());
        }
        assert_eq!(downloads.list().unwrap().len(), 1);
        let unreadable = open(&dir.0);
        for state in ["Unpaired", "Removed"] {
            assert!(!unreadable.pairing_changed(state).unwrap());
        }
        assert_eq!(unreadable.list().unwrap().len(), 1);
    }

    #[test]
    fn forgetting_the_pairing_wipes_history() {
        let dir = TempDir::new("forget");
        let a = file(&dir.0, "a");
        let downloads = open(&dir.0);
        for state in ["Unpaired", "Paired"] {
            downloads.pairing_changed(state).unwrap();
        }
        downloads.upsert(0, record("a", 1, &a)).unwrap();
        assert!(downloads.pairing_changed("Unpaired").unwrap());
        assert!(!dir.0.join(INDEX_FILE).exists());
        assert!(a.is_file());
    }

    #[test]
    fn revocation_wipes_history() {
        let dir = TempDir::new("revoke");
        let a = file(&dir.0, "a");
        let downloads = open(&dir.0);
        for state in ["Unpaired", "Paired"] {
            downloads.pairing_changed(state).unwrap();
        }
        downloads.upsert(0, record("a", 1, &a)).unwrap();
        let before = downloads.generation();
        assert!(downloads.pairing_changed("Removed").unwrap());
        assert!(!dir.0.join(INDEX_FILE).exists());
        assert_ne!(downloads.generation(), before);
    }

    #[test]
    fn a_stale_write_after_a_wipe_is_dropped() {
        let dir = TempDir::new("stale");
        let a = file(&dir.0, "a");
        let downloads = open(&dir.0);
        let before = downloads.generation();
        downloads.upsert(before, record("a", 1, &a)).unwrap();
        downloads.wipe().unwrap();
        assert!(!downloads
            .record_completed(before, None, "b", &a, None, 2)
            .unwrap());
        assert!(!downloads
            .record_saved_as(before, None, "c", &a, &dir.0.join("copy"))
            .unwrap());
        assert!(!downloads.upsert(before, record("d", 3, &a)).unwrap());
        assert_eq!(downloads.fetch(before, None, "f", || Ok(())), Ok(false));
        assert_eq!(downloads.when_current(before, || 1), None);
        assert_eq!(
            downloads.when_current(downloads.generation(), || 1),
            Some(1)
        );
        assert!(!dir.0.join(INDEX_FILE).exists());
        assert!(downloads
            .upsert(downloads.generation(), record("e", 4, &a))
            .unwrap());
        assert_eq!(downloads.list().unwrap().len(), 1);
    }

    #[test]
    fn a_failed_wipe_isolates_history_until_the_old_index_is_gone() {
        let dir = TempDir::new("failed-wipe");
        let index = dir.0.join(INDEX_FILE);
        fs::create_dir(&index).unwrap();
        fs::write(index.join("keep"), b"history").unwrap();
        let a = file(&dir.0, "a");
        let downloads = open(&dir.0);
        assert!(downloads.wipe().is_err());
        assert!(dir.0.join(WIPE_MARKER).is_file());
        let now = downloads.generation();
        assert!(downloads.list().unwrap().is_empty());
        assert!(downloads.upsert(now, record("a", 1, &a)).is_err());
        assert!(downloads.remove(&["a".into()]).is_err());
        assert!(downloads
            .record_completed(now, None, "b", &a, None, 2)
            .is_err());
        assert_eq!(fs::read(index.join("keep")).unwrap(), b"history");

        let restarted = open(&dir.0);
        assert!(restarted.list().unwrap().is_empty());
        assert!(restarted.upsert(0, record("a", 1, &a)).is_err());

        fs::remove_dir_all(&index).unwrap();
        fs::write(&index, serde_json::to_vec(&[record("old", 1, &a)]).unwrap()).unwrap();
        assert!(downloads.list().unwrap().is_empty());
        assert!(!index.exists() && !dir.0.join(WIPE_MARKER).exists());
        assert!(downloads.upsert(now, record("a", 3, &a)).unwrap());
        assert_eq!(downloads.list().unwrap().len(), 1);
    }

    #[test]
    fn a_restart_with_a_wipe_marker_never_shows_the_old_index() {
        let dir = TempDir::new("wipe-marker");
        let a = file(&dir.0, "a");
        open(&dir.0).upsert(0, record("old", 1, &a)).unwrap();
        fs::write(dir.0.join(WIPE_MARKER), b"").unwrap();
        let downloads = open(&dir.0);
        assert!(downloads.find("old").is_none());
        assert!(downloads.list().unwrap().is_empty());
        assert!(!dir.0.join(INDEX_FILE).exists());
        assert!(!dir.0.join(WIPE_MARKER).exists());
    }

    #[cfg(unix)]
    #[test]
    fn an_unmarked_failed_wipe_never_shows_history_to_another_pairing() {
        use std::os::unix::fs::PermissionsExt;
        let dir = TempDir::new("unmarked");
        let a = file(&dir.0, "a");
        open_as(&dir.0, "old")
            .upsert(0, record("old", 1, &a))
            .unwrap();
        let downloads = open_as(&dir.0, "old");
        fs::set_permissions(&dir.0, fs::Permissions::from_mode(0o500)).unwrap();
        let failed = downloads.wipe();
        fs::set_permissions(&dir.0, fs::Permissions::from_mode(0o700)).unwrap();
        assert!(failed.is_err());
        assert!(dir.0.join(INDEX_FILE).is_file());
        assert!(!dir.0.join(WIPE_MARKER).exists());

        assert_eq!(open_as(&dir.0, "old").list().unwrap().len(), 1);
        assert!(Downloads::new(&dir.0).list().unwrap().is_empty());
        assert!(dir.0.join(INDEX_FILE).is_file());

        let replacement = open_as(&dir.0, "new");
        assert!(replacement.find("old").is_none());
        assert!(dir.0.join(INDEX_FILE).is_file());
        assert_eq!(open_as(&dir.0, "old").list().unwrap().len(), 1);
        assert!(replacement.upsert(0, record("new", 2, &a)).unwrap());
        assert!(open_as(&dir.0, "new").find("new").is_some());
    }

    #[test]
    fn a_mismatched_index_is_replaced_by_the_next_write() {
        let dir = TempDir::new("replace");
        let a = file(&dir.0, "a");
        open_as(&dir.0, "old")
            .upsert(0, record("old", 1, &a))
            .unwrap();
        let replacement = open_as(&dir.0, "new");
        assert!(replacement.upsert(0, record("new", 2, &a)).unwrap());
        let ids: Vec<_> = replacement
            .list()
            .unwrap()
            .into_iter()
            .map(|v| v.record.attachment_id)
            .collect();
        assert_eq!(ids, ["new"]);
        assert!(!Downloads::new(&dir.0)
            .upsert(0, record("x", 3, &a))
            .unwrap());
        assert_ne!(
            pairing_key("relay", "AA", Some(1), Some("me")),
            pairing_key("relay", "AA", Some(2), Some("me"))
        );
    }

    #[test]
    fn devices_sharing_a_host_without_a_pairing_time_keep_separate_history() {
        assert_ne!(
            pairing_key("relay", "AA", None, Some("device-a")),
            pairing_key("relay", "AA", None, Some("device-b"))
        );
        let dir = TempDir::new("devices");
        let a = file(&dir.0, "a");
        let key = |device: &str| pairing_key("relay", "AA", None, Some(device));
        let first = key("device-a");
        let second = key("device-b");
        Downloads::new(&dir.0)
            .identified_by(move || Some(first.clone()))
            .upsert(0, record("old", 1, &a))
            .unwrap();
        let other = Downloads::new(&dir.0).identified_by(move || Some(second.clone()));
        assert!(other.list().unwrap().is_empty());
    }

    #[test]
    fn re_pairing_with_identical_credentials_starts_a_fresh_history() {
        let dir = TempDir::new("repair");
        let a = file(&dir.0, "a");
        let downloads = paired(&dir.0);
        downloads
            .upsert(downloads.generation(), record("old", 1, &a))
            .unwrap();
        assert_eq!(open(&dir.0).list().unwrap().len(), 1, "restart keeps it");
        let before = fs::read(dir.0.join(NONCE_FILE)).unwrap();
        assert!(downloads.pairing_changed("Unpaired").unwrap());
        assert!(!dir.0.join(NONCE_FILE).exists());
        downloads.pairing_changed("Paired").unwrap();
        assert!(downloads.list().unwrap().is_empty());
        assert!(downloads
            .upsert(downloads.generation(), record("new", 2, &a))
            .unwrap());
        assert_ne!(fs::read(dir.0.join(NONCE_FILE)).unwrap(), before);
        let ids: Vec<_> = open(&dir.0)
            .list()
            .unwrap()
            .into_iter()
            .map(|v| v.record.attachment_id)
            .collect();
        assert_eq!(ids, ["new"]);
    }

    #[test]
    fn a_stale_remove_or_list_never_erases_the_replacement_history() {
        let dir = TempDir::new("stale-index");
        let a = file(&dir.0, "a");
        let current = std::sync::Arc::new(Mutex::new("old"));
        let reading = std::sync::Arc::clone(&current);
        let downloads =
            Downloads::new(&dir.0).identified_by(move || Some((*reading.lock().unwrap()).into()));
        downloads.upsert(0, record("old", 1, &a)).unwrap();
        *current.lock().unwrap() = "new";
        downloads.upsert(0, record("new", 2, &a)).unwrap();
        *current.lock().unwrap() = "old";
        let blocked = downloads.guard();
        std::thread::scope(|s| {
            let removing = s.spawn(|| downloads.remove(&["old".into()]));
            let listing = s.spawn(|| downloads.list());
            std::thread::sleep(std::time::Duration::from_millis(50));
            *current.lock().unwrap() = "new";
            drop(blocked);
            assert_eq!(removing.join().unwrap().unwrap(), 0);
            assert_eq!(listing.join().unwrap().unwrap().len(), 1);
        });
        *current.lock().unwrap() = "old";
        assert_eq!(downloads.remove(&["new".into()]).unwrap(), 0);
        assert!(dir.0.join(INDEX_FILE).is_file());
        *current.lock().unwrap() = "new";
        assert!(downloads.find("new").is_some());
    }

    #[test]
    fn a_fetch_is_never_dispatched_after_leaving_the_pairing() {
        let dir = TempDir::new("leave");
        let a = file(&dir.0, "a");
        let downloads = paired(&dir.0);
        let before = downloads.generation();
        let sent = Mutex::new(Vec::new());
        let log = |what: &'static str| {
            sent.lock().unwrap().push(what);
            Ok::<(), String>(())
        };
        std::thread::scope(|s| {
            let fetched = downloads.fetch(before, None, "a", || {
                s.spawn(|| downloads.leave(|| log("forget")));
                std::thread::sleep(std::time::Duration::from_millis(50));
                log("fetch a")
            });
            assert_eq!(fetched, Ok(true));
        });
        assert_eq!(
            downloads.fetch(before, None, "b", || log("fetch b")),
            Ok(false)
        );
        let now = downloads.generation();
        assert_eq!(
            downloads.fetch(now, None, "c", || log("fetch c")),
            Ok(false)
        );
        downloads.pairing_changed("Paired").unwrap();
        assert_eq!(
            downloads.fetch(now, None, "c", || log("fetch c")),
            Ok(false)
        );
        assert!(downloads.pairing_changed("Unpaired").unwrap());
        downloads.pairing_changed("Paired").unwrap();
        let now = downloads.generation();
        assert!(!downloads.accepts(now, "a"));
        assert!(!downloads
            .record_completed(now, None, "a", &a, None, 1)
            .unwrap());
        assert!(downloads.find("a").is_none());
        assert_eq!(downloads.fetch(now, None, "d", || log("fetch d")), Ok(true));
        assert!(downloads.accepts(now, "d"));
        assert_eq!(*sent.lock().unwrap(), ["fetch a", "forget", "fetch d"]);
    }

    #[test]
    fn a_stale_completion_keeps_the_current_pairings_pending_origin() {
        let dir = TempDir::new("stale-pending");
        let local = file(&dir.0, "mine.png");
        let opened = json!({
            "open": {
                "convId": "conv-new",
                "title": "Now",
                "items": [{"id": "m-new", "kind": "user", "attachments": [{"id": "u1", "name": "mine.png", "mime": "image/png", "size": 3}]}]
            }
        });
        let downloads = paired(&dir.0);
        let before = downloads.generation();
        downloads.wipe().unwrap();
        let now = downloads.generation();
        assert_eq!(
            downloads.fetch(now, Some(&opened), "u1", || Ok(())),
            Ok(true)
        );
        assert!(!downloads
            .record_completed(before, None, "u1", &local, None, 4)
            .unwrap());
        assert!(downloads
            .record_completed(now, None, "u1", &local, None, 5)
            .unwrap());
        let entry = downloads.find("u1").unwrap();
        assert_eq!(entry.message_id, "m-new");
        assert_eq!(entry.conversation_id, "conv-new");
    }

    #[test]
    fn download_again_keeps_the_origin_and_sender() {
        let dir = TempDir::new("again");
        let local = file(&dir.0, "a");
        let downloads = open(&dir.0);
        let mine = DownloadRecord {
            sender_kind: SenderKind::User,
            ..record("u1", 1, &local)
        };
        downloads.upsert(0, mine).unwrap();
        let snapshot = json!({
            "open": null,
            "transfers": [{"attachmentId": "u1", "convId": null, "name": "u1.txt", "mime": "text/plain", "size": 3}],
            "list": []
        });
        downloads
            .record_completed(0, Some(&snapshot), "u1", &local, None, 9)
            .unwrap();
        let again = downloads.find("u1").unwrap();
        assert_eq!(again.downloaded_at_ms, 9);
        assert_eq!(again.conversation_id, "conv");
        assert_eq!(again.conversation_title, "Thread");
        assert_eq!(again.message_id, "message");
        assert_eq!(again.sender_kind, SenderKind::User);
    }

    #[test]
    fn a_first_download_keeps_the_origin_seen_when_it_was_requested() {
        let dir = TempDir::new("pending");
        let local = file(&dir.0, "mine.png");
        let opened = json!({
            "open": {
                "convId": "conv-1",
                "title": "Quarterly",
                "items": [{"id": "m-user", "kind": "user", "attachments": [{"id": "u1", "name": "mine.png", "mime": "image/png", "size": 3}]}]
            }
        });
        let closed = json!({
            "open": null,
            "transfers": [{"attachmentId": "u1", "convId": null, "name": "mine.png", "mime": "image/png", "size": 3}],
            "list": [{"convId": "conv-1", "title": "Quarterly"}]
        });
        let downloads = paired(&dir.0);
        assert_eq!(downloads.fetch(0, Some(&opened), "u1", || Ok(())), Ok(true));
        downloads
            .record_completed(0, Some(&closed), "u1", &local, None, 5)
            .unwrap();
        let first = downloads.find("u1").unwrap();
        assert_eq!(first.conversation_id, "conv-1");
        assert_eq!(first.conversation_title, "Quarterly");
        assert_eq!(first.message_id, "m-user");
        assert_eq!(first.sender_kind, SenderKind::User);
        assert_eq!(first.mime_type, "image/png");
    }

    #[test]
    fn transfer_done_records_origin_from_the_open_conversation() {
        let dir = TempDir::new("origin");
        let local = file(&dir.0, "report.pdf");
        let snapshot = json!({
            "open": {
                "convId": "conv-1",
                "title": "Quarterly",
                "items": [
                    {"id": "m-user", "kind": "user", "attachments": [{"id": "u1", "name": "mine.png", "mime": "image/png", "size": 9}]},
                    {"id": "m-agent", "kind": "agent", "attachments": [{"id": "a1", "name": "report.pdf", "mime": "application/pdf", "size": 3}]}
                ]
            },
            "list": [{"convId": "conv-1", "title": "Quarterly"}]
        });
        let downloads = open(&dir.0);
        downloads
            .record_completed(0, Some(&snapshot), "a1", &local, None, 42)
            .unwrap();
        downloads
            .record_completed(0, Some(&snapshot), "u1", &local, None, 41)
            .unwrap();
        let list = downloads.list().unwrap();
        assert_eq!(list[0].record.attachment_id, "a1");
        assert_eq!(list[0].record.conversation_id, "conv-1");
        assert_eq!(list[0].record.conversation_title, "Quarterly");
        assert_eq!(list[0].record.message_id, "m-agent");
        assert_eq!(list[0].record.sender_kind, SenderKind::Agent);
        assert_eq!(list[0].record.filename, "report.pdf");
        assert_eq!(list[0].record.mime_type, "application/pdf");
        assert_eq!(list[0].record.downloaded_at_ms, 42);
        assert!(list[0].exists_on_disk);
        assert_eq!(list[1].record.sender_kind, SenderKind::User);
        assert_eq!(list[1].record.message_id, "m-user");
    }

    #[test]
    fn transfer_done_falls_back_to_the_transfer_and_list_when_not_open() {
        let snapshot = json!({
            "open": null,
            "transfers": [{"attachmentId": "a2", "convId": "conv-2", "name": "data.csv", "mime": "text/csv", "size": 5}],
            "list": [{"convId": "conv-2", "title": "Numbers"}]
        });
        let found = origin(&snapshot, "a2");
        assert_eq!(found.conversation_id, "conv-2");
        assert_eq!(found.conversation_title, "Numbers");
        assert_eq!(found.filename.as_deref(), Some("data.csv"));
        assert_eq!(found.sender_kind, SenderKind::Agent);
        assert_eq!(origin(&snapshot, "missing"), Origin::default());
    }

    #[test]
    fn redownload_refreshes_the_entry_and_keeps_the_saved_as_path() {
        let dir = TempDir::new("redownload");
        let local = file(&dir.0, "a");
        let downloads = open(&dir.0);
        downloads
            .record_completed(0, None, "a1", &local, Some(&dir.0.join("saved.txt")), 5)
            .unwrap();
        downloads
            .record_completed(0, None, "a1", &local, None, 50)
            .unwrap();
        let list = downloads.list().unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].record.downloaded_at_ms, 50);
        assert_eq!(
            list[0].record.saved_as_path,
            Some(dir.0.join("saved.txt").to_string_lossy().into_owned())
        );
    }

    #[test]
    fn save_as_updates_a_known_entry_or_creates_one() {
        let dir = TempDir::new("save-as");
        let local = file(&dir.0, "a");
        let dest = dir.0.join("copy.txt");
        let downloads = open(&dir.0);
        downloads.upsert(0, record("known", 7, &local)).unwrap();
        downloads
            .record_saved_as(0, None, "known", &local, &dest)
            .unwrap();
        let dest_text = Some(dest.to_string_lossy().into_owned());
        let known = downloads.find("known").unwrap();
        assert_eq!(known.downloaded_at_ms, 7);
        assert_eq!(known.saved_as_path, dest_text);

        downloads
            .record_saved_as(0, None, "fresh", &local, &dest)
            .unwrap();
        let fresh = downloads.find("fresh").unwrap();
        assert_eq!(fresh.filename, "a");
        assert_eq!(fresh.size_bytes, 3);
        assert!(fresh.downloaded_at_ms > 0);
        assert_eq!(fresh.saved_as_path, dest_text);
    }

    #[test]
    fn remove_and_clear_leave_files_on_disk() {
        let dir = TempDir::new("non-destructive");
        let a = file(&dir.0, "a");
        let b = file(&dir.0, "b");
        let c = file(&dir.0, "c");
        let downloads = open(&dir.0);
        downloads.upsert(0, record("a", 1, &a)).unwrap();
        downloads.upsert(0, record("b", 2, &b)).unwrap();
        downloads.upsert(0, record("c", 3, &c)).unwrap();
        assert_eq!(downloads.remove(&["a".into()]).unwrap(), 1);
        assert_eq!(downloads.remove(&["a".into()]).unwrap(), 0);
        assert!(a.is_file());
        assert_eq!(downloads.list().unwrap().len(), 2);
        assert_eq!(downloads.remove(&["b".into(), "c".into()]).unwrap(), 2);
        assert!(downloads.list().unwrap().is_empty());
        assert!(a.is_file() && b.is_file() && c.is_file());
    }

    #[test]
    fn list_reports_missing_files() {
        let dir = TempDir::new("missing");
        let a = file(&dir.0, "a");
        let downloads = open(&dir.0);
        downloads.upsert(0, record("a", 1, &a)).unwrap();
        downloads
            .upsert(0, record("gone", 2, &dir.0.join("gone")))
            .unwrap();
        let list = downloads.list().unwrap();
        assert_eq!(list[0].record.attachment_id, "gone");
        assert!(!list[0].exists_on_disk);
        assert!(list[1].exists_on_disk);
        fs::remove_file(&a).unwrap();
        assert!(!downloads.list().unwrap()[1].exists_on_disk);
    }

    #[test]
    fn view_serializes_for_the_web_view() {
        let dir = TempDir::new("serialize");
        let a = file(&dir.0, "a");
        let view = DownloadView {
            record: record("a", 1, &a),
            exists_on_disk: true,
        };
        let value = serde_json::to_value(view).unwrap();
        assert_eq!(value["attachmentId"], "a");
        assert_eq!(value["senderKind"], "agent");
        assert_eq!(value["existsOnDisk"], true);
        assert!(value.get("savedAsPath").is_none());
    }
}
