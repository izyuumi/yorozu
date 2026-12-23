use crate::{
    events::{Envelope, Message},
    frame::MAX_COUNTER,
    i18n::{self, Arg, Locale},
    model::{valid_id, Attachment},
    store::{atomic_replace, write_synced},
};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeSet, VecDeque},
    fmt,
    fs::{self, File, OpenOptions},
    io::{self, Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
};

mod mime;
pub use mime::{ensure_extension, extension_mime};

pub const CAPABILITY: &str = "attachments";
pub(crate) const FORGET_FAILED: &str = "Couldn't remove cached attachments from this PC.";
pub const RESUME_CAPABILITY: &str = "resume";
pub const CHUNK_BYTES: usize = 160 * 1024;
pub const DEFAULT_MAX_BYTES: u64 = 128 * 1024 * 1024;
pub const MAX_PER_MESSAGE: usize = 32;
pub const MAX_LABEL: usize = 255;
pub const MAX_TEXT_UTF16: usize = 60_000;
pub const UPLOAD_WINDOW: usize = 4;
pub const DOWNLOAD_WINDOW: usize = 2;
pub const ACK_TIMEOUT_MS: u64 = 30_000;
pub const LEDGER_EVERY: usize = 16;
pub const LEDGER_INTERVAL_MS: u64 = 1_000;
pub const MAX_CHUNK_BASE64_LEN: usize = CHUNK_BYTES.div_ceil(3) * 4;
pub const HASH_MISMATCH_CODE: &str = "hash_mismatch";
pub const UPLOAD_LEDGER_FILE: &str = ".upload.json";
pub const DOWNLOAD_LEDGER_FILE: &str = ".download.json";
pub const DOWNLOAD_PART_FILE: &str = ".download.part";

const MAX_SAFE_NAME_BYTES: usize = 200;
const HASH_READ_BUF: usize = 1 << 20;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum TransferError {
    Unsupported,
    InvalidId,
    EmptyMessage,
    MessageTooLong,
    TooManyAttachments {
        count: usize,
        limit: usize,
    },
    TooLarge {
        name: String,
        size: u64,
        limit: u64,
    },
    InvalidChunkCount {
        expected: u64,
        actual: u64,
    },
    ChunkIndexOutOfRange {
        index: u64,
        count: u64,
    },
    ChunkTooLarge {
        size: usize,
        limit: usize,
    },
    ChunkSizeMismatch {
        index: u64,
        expected: usize,
        actual: usize,
    },
    InvalidBase64,
    SizeMismatch {
        expected: u64,
        actual: u64,
    },
    HashMismatch,
    Remote {
        code: String,
        message: String,
    },
    MissingLocalFile,
    Io(String),
}

impl TransferError {
    pub fn localized(&self, locale: Locale) -> String {
        match self {
            Self::Unsupported => {
                i18n::lookup(locale, "Attachments are not supported by this host.").to_owned()
            }
            Self::InvalidId => i18n::lookup(locale, "Invalid identifier.").to_owned(),
            Self::EmptyMessage => {
                i18n::lookup(locale, "Message has neither text nor attachments.").to_owned()
            }
            Self::MessageTooLong => i18n::lookup(locale, crate::outbox::TOO_LONG).to_owned(),
            Self::TooManyAttachments { count, limit } => i18n::format(
                locale,
                "Too many attachments (%lld); limit is %lld.",
                &[Arg::from(*count), Arg::from(*limit)],
            ),
            Self::TooLarge { name, size, limit } => i18n::format(
                locale,
                "%@ is %lld bytes; the limit is %lld bytes.",
                &[
                    Arg::from(name.as_str()),
                    Arg::from(*size),
                    Arg::from(*limit),
                ],
            ),
            Self::InvalidChunkCount { expected, actual } => i18n::format(
                locale,
                "Chunk count %lld does not match expected %lld.",
                &[Arg::from(*actual), Arg::from(*expected)],
            ),
            Self::ChunkIndexOutOfRange { index, count } => i18n::format(
                locale,
                "Chunk index %lld is out of range for count %lld.",
                &[Arg::from(*index), Arg::from(*count)],
            ),
            Self::ChunkTooLarge { size, limit } => i18n::format(
                locale,
                "Chunk size %lld exceeds limit %lld.",
                &[Arg::from(*size), Arg::from(*limit)],
            ),
            Self::ChunkSizeMismatch {
                index,
                expected,
                actual,
            } => i18n::format(
                locale,
                "Chunk %lld has %lld bytes, expected %lld.",
                &[Arg::from(*index), Arg::from(*actual), Arg::from(*expected)],
            ),
            Self::InvalidBase64 => {
                i18n::lookup(locale, "Chunk data is not valid base64.").to_owned()
            }
            Self::SizeMismatch { expected, actual } => i18n::format(
                locale,
                "Downloaded file has %lld bytes, expected %lld.",
                &[Arg::from(*actual), Arg::from(*expected)],
            ),
            Self::HashMismatch => {
                i18n::lookup(locale, "Uploaded file SHA-256 did not match.").to_owned()
            }
            Self::Remote { message, .. } => message.clone(),
            Self::MissingLocalFile => {
                i18n::lookup(locale, "The file is no longer on this device.").to_owned()
            }
            Self::Io(message) => message.clone(),
        }
    }
}

impl fmt::Display for TransferError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.localized(Locale::system()))
    }
}

impl std::error::Error for TransferError {}

pub fn chunk_count(size: u64) -> u64 {
    if size == 0 {
        1
    } else {
        size.div_ceil(CHUNK_BYTES as u64)
    }
}

pub fn expected_chunk_size(size: u64, index: u64, count: u64) -> Result<usize, TransferError> {
    if count == 0 || count != chunk_count(size) {
        return Err(TransferError::InvalidChunkCount {
            expected: chunk_count(size),
            actual: count,
        });
    }
    if index >= count {
        return Err(TransferError::ChunkIndexOutOfRange { index, count });
    }
    let bytes = if index + 1 < count {
        CHUNK_BYTES as u64
    } else {
        size.saturating_sub(index.saturating_mul(CHUNK_BYTES as u64))
    };
    usize::try_from(bytes).map_err(|_| TransferError::ChunkTooLarge {
        size: usize::MAX,
        limit: CHUNK_BYTES,
    })
}

pub fn is_sha256(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

pub fn sha256_bytes(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

pub fn sha256_file(path: &Path) -> io::Result<String> {
    let mut file = File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; HASH_READ_BUF];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(format!("{:x}", hasher.finalize()))
}

fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}

fn take_utf16(s: &str, max: usize) -> String {
    let mut out = String::new();
    let mut used = 0;
    for ch in s.chars() {
        let width = ch.len_utf16();
        if used + width > max {
            break;
        }
        out.push(ch);
        used += width;
    }
    out
}

pub fn wire_name(name: &str) -> String {
    let trimmed = name.trim();
    let named = if trimmed.is_empty() { "file" } else { trimmed };
    if utf16_len(named) <= MAX_LABEL {
        return named.to_owned();
    }
    let last_slash = named.rfind('/');
    let file_part_start = last_slash.map_or(0, |i| i + 1);
    let file_part = &named[file_part_start..];
    if let Some(rel_dot) = file_part.rfind('.') {
        if rel_dot > 0 {
            let ext = &file_part[rel_dot + 1..];
            let ext_len = utf16_len(ext);
            if ext_len > 0 && ext_len < MAX_LABEL / 2 {
                let stem = &named[..file_part_start + rel_dot];
                let mut out = take_utf16(stem, MAX_LABEL - ext_len - 1);
                out.push('.');
                out.push_str(ext);
                return out;
            }
        }
    }
    take_utf16(named, MAX_LABEL)
}

pub fn wire_mime(mime: &str) -> String {
    let trimmed = mime.trim();
    if trimmed.is_empty() || utf16_len(trimmed) > MAX_LABEL {
        "application/octet-stream".to_owned()
    } else {
        trimmed.to_owned()
    }
}

pub fn safe_name(name: &str) -> String {
    let mut name: String = name
        .trim_end_matches(['.', ' '])
        .chars()
        .map(|c| match c {
            '/' | '\\' | ':' | '\0' | '<' | '>' | '"' | '|' | '?' | '*' => '_',
            c if c.is_control() => '_',
            c => c,
        })
        .collect();
    if name.is_empty() || name.starts_with('.') {
        name.insert_str(0, "file");
    }
    if name.len() > MAX_SAFE_NAME_BYTES {
        let ext = name
            .rfind('.')
            .filter(|dot| name.len() - dot <= 33)
            .map_or("", |dot| &name[dot..]);
        let end = name.floor_char_boundary(MAX_SAFE_NAME_BYTES - ext.len());
        name = format!("{}{ext}", &name[..end]);
    }
    let stem = name
        .split('.')
        .next()
        .unwrap_or_default()
        .trim_end()
        .to_ascii_uppercase();
    let numbered = stem
        .strip_prefix("COM")
        .or_else(|| stem.strip_prefix("LPT"));
    if matches!(
        stem.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) || numbered
        .is_some_and(|n| matches!(n.as_bytes(), [b'1'..=b'9']) || matches!(n, "¹" | "²" | "³"))
    {
        name.insert(0, '_');
        name.truncate(name.floor_char_boundary(MAX_SAFE_NAME_BYTES));
    }
    name.truncate(name.trim_end_matches(['.', ' ']).len());
    if name.is_empty() {
        name.push_str("file");
    }
    name
}

pub fn cache_name(attachment: &Attachment) -> String {
    safe_name(&ensure_extension(&attachment.name, &attachment.mime))
}

pub fn cached_path(folder: &Path, attachment: &Attachment) -> PathBuf {
    let path = folder.join(cache_name(attachment));
    if Path::new(&attachment.name).extension().is_none() && !path.exists() {
        return folder.join(safe_name(&attachment.name));
    }
    path
}

pub fn valid_label(value: &str) -> bool {
    !value.is_empty() && utf16_len(value) <= MAX_LABEL
}

pub fn valid_attachment(attachment: &Attachment) -> bool {
    valid_id(&attachment.id)
        && valid_label(&attachment.name)
        && valid_label(&attachment.mime)
        && attachment.size <= MAX_COUNTER
}

pub fn valid_attachments(list: &[Attachment]) -> bool {
    list.len() <= MAX_PER_MESSAGE && list.iter().all(valid_attachment)
}

pub fn encode_chunk_data(bytes: &[u8]) -> Result<String, TransferError> {
    if bytes.len() > CHUNK_BYTES {
        return Err(TransferError::ChunkTooLarge {
            size: bytes.len(),
            limit: CHUNK_BYTES,
        });
    }
    Ok(STANDARD.encode(bytes))
}

pub fn decode_chunk_data(data: &str) -> Result<Vec<u8>, TransferError> {
    if data.len() > MAX_CHUNK_BASE64_LEN {
        return Err(TransferError::ChunkTooLarge {
            size: data.len(),
            limit: MAX_CHUNK_BASE64_LEN,
        });
    }
    let bytes = STANDARD
        .decode(data)
        .map_err(|_| TransferError::InvalidBase64)?;
    if bytes.len() > CHUNK_BYTES {
        return Err(TransferError::ChunkTooLarge {
            size: bytes.len(),
            limit: CHUNK_BYTES,
        });
    }
    Ok(bytes)
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ChunkRanges {
    ranges: Vec<(u64, u64)>,
}

impl ChunkRanges {
    pub fn new() -> Self {
        Self { ranges: Vec::new() }
    }

    pub fn from_ranges(iter: impl IntoIterator<Item = (u64, u64)>) -> Self {
        let mut ranges: Vec<_> = iter.into_iter().filter(|(s, e)| s < e).collect();
        ranges.sort_unstable_by_key(|&(s, _)| s);
        let mut merged: Vec<(u64, u64)> = Vec::with_capacity(ranges.len());
        for (start, end) in ranges {
            if let Some(last) = merged.last_mut() {
                if start <= last.1 {
                    last.1 = last.1.max(end);
                    continue;
                }
            }
            merged.push((start, end));
        }
        Self { ranges: merged }
    }

    pub fn ranges(&self) -> &[(u64, u64)] {
        &self.ranges
    }

    pub fn is_empty(&self) -> bool {
        self.ranges.is_empty()
    }

    pub fn insert(&mut self, index: u64) {
        if let Some(end) = index.checked_add(1) {
            self.insert_range(index, end);
        }
    }

    pub fn insert_range(&mut self, start: u64, end: u64) {
        if start >= end {
            return;
        }
        let mut merged = (start, end);
        let mut kept = Vec::with_capacity(self.ranges.len() + 1);
        for &(s, e) in &self.ranges {
            if e < merged.0 || s > merged.1 {
                kept.push((s, e));
            } else {
                merged = (s.min(merged.0), e.max(merged.1));
            }
        }
        kept.push(merged);
        kept.sort_unstable_by_key(|&(s, _)| s);
        self.ranges = kept;
    }

    pub fn contains(&self, index: u64) -> bool {
        self.ranges.iter().any(|&(s, e)| index >= s && index < e)
    }

    pub fn covered(&self) -> u64 {
        self.ranges
            .iter()
            .fold(0u64, |acc, &(s, e)| acc.saturating_add(e.saturating_sub(s)))
    }

    pub fn covered_within(&self, count: u64) -> u64 {
        self.ranges.iter().fold(0u64, |acc, &(s, e)| {
            let cs = s.min(count);
            let ce = e.min(count);
            acc.saturating_add(ce.saturating_sub(cs))
        })
    }

    pub fn clamp(&self, count: u64) -> Self {
        Self::from_ranges(self.ranges.iter().filter_map(|&(s, e)| {
            let cs = s.min(count);
            let ce = e.min(count);
            (cs < ce).then_some((cs, ce))
        }))
    }

    pub fn missing(&self, count: u64) -> Vec<u64> {
        let mut out = Vec::new();
        let mut cursor = 0u64;
        for &(s, e) in &self.ranges {
            if s >= count {
                break;
            }
            let stop = s.min(count);
            while cursor < stop {
                out.push(cursor);
                cursor += 1;
            }
            if e > cursor {
                cursor = e.min(count);
            }
        }
        while cursor < count {
            out.push(cursor);
            cursor += 1;
        }
        out
    }

    pub fn first_missing(&self, count: u64, skip: &BTreeSet<u64>) -> Option<u64> {
        let mut cursor = 0u64;
        let mut range_idx = 0usize;
        while cursor < count {
            while range_idx < self.ranges.len() && self.ranges[range_idx].1 <= cursor {
                range_idx += 1;
            }
            if range_idx < self.ranges.len() && self.ranges[range_idx].0 <= cursor {
                cursor = self.ranges[range_idx].1;
                continue;
            }
            if skip.contains(&cursor) {
                cursor += 1;
                continue;
            }
            return Some(cursor);
        }
        None
    }
}

impl Serialize for ChunkRanges {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let pairs: Vec<[u64; 2]> = self.ranges.iter().map(|&(s, e)| [s, e]).collect();
        pairs.serialize(serializer)
    }
}

impl<'de> Deserialize<'de> for ChunkRanges {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = Vec::<[u64; 2]>::deserialize(deserializer)?;
        if raw
            .iter()
            .any(|[start, end]| start > end || *end > MAX_COUNTER)
        {
            return Err(serde::de::Error::custom("bad chunk range"));
        }
        Ok(Self::from_ranges(
            raw.into_iter().map(|[start, end]| (start, end)),
        ))
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Upload {
    pub attachment_id: String,
    pub name: String,
    pub mime: String,
    pub size: u64,
    pub index: u64,
    pub count: u64,
    pub data: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadAck {
    pub attachment_id: String,
    pub index: u64,
    pub done: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadStatus {
    pub attachment_id: String,
    pub size: u64,
    pub count: u64,
    pub sha256: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadState {
    pub attachment_id: String,
    pub done: bool,
    pub have: ChunkRanges,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Download {
    pub attachment_id: String,
    pub index: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Chunk {
    pub attachment_id: String,
    pub index: u64,
    pub count: u64,
    pub data: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentError {
    pub code: String,
    pub message: String,
    pub attachment_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conv_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message_id: Option<String>,
}

pub fn is_transfer_kind(kind: &str) -> bool {
    matches!(
        kind,
        "upload" | "upload_ack" | "upload_status" | "upload_state" | "download" | "chunk"
    )
}

pub fn decode_envelope(kind: &str, data: serde_json::Value) -> Option<Envelope> {
    match kind {
        "upload" => {
            let v: Upload = serde_json::from_value(data).ok()?;
            let ok = valid_id(&v.attachment_id)
                && valid_label(&v.name)
                && valid_label(&v.mime)
                && v.size <= MAX_COUNTER
                && v.count >= 1
                && v.count <= MAX_COUNTER
                && v.index < v.count
                && v.sha256.as_deref().is_none_or(is_sha256);
            ok.then_some(Envelope::Upload(v))
        }
        "upload_ack" => {
            let v: UploadAck = serde_json::from_value(data).ok()?;
            (valid_id(&v.attachment_id) && v.index <= MAX_COUNTER).then_some(Envelope::UploadAck(v))
        }
        "upload_status" => {
            let v: UploadStatus = serde_json::from_value(data).ok()?;
            let ok = valid_id(&v.attachment_id)
                && v.size <= MAX_COUNTER
                && v.count >= 1
                && v.count <= MAX_COUNTER
                && is_sha256(&v.sha256);
            ok.then_some(Envelope::UploadStatus(v))
        }
        "upload_state" => {
            let v: UploadState = serde_json::from_value(data).ok()?;
            valid_id(&v.attachment_id).then_some(Envelope::UploadState(v))
        }
        "download" => {
            let v: Download = serde_json::from_value(data).ok()?;
            (valid_id(&v.attachment_id) && v.index <= MAX_COUNTER).then_some(Envelope::Download(v))
        }
        "chunk" => {
            let v: Chunk = serde_json::from_value(data).ok()?;
            let ok = valid_id(&v.attachment_id)
                && v.count >= 1
                && v.count <= MAX_COUNTER
                && v.index < v.count;
            ok.then_some(Envelope::Chunk(v))
        }
        _ => None,
    }
}

pub fn validate_upload(upload: &Upload, max_bytes: u64) -> Result<Vec<u8>, TransferError> {
    if !valid_id(&upload.attachment_id) {
        return Err(TransferError::InvalidId);
    }
    let limit = max_bytes.min(MAX_COUNTER);
    if upload.size > limit {
        return Err(TransferError::TooLarge {
            name: upload.name.clone(),
            size: upload.size,
            limit,
        });
    }
    let expected = expected_chunk_size(upload.size, upload.index, upload.count)?;
    let bytes = decode_chunk_data(&upload.data)?;
    if bytes.len() != expected {
        return Err(TransferError::ChunkSizeMismatch {
            index: upload.index,
            expected,
            actual: bytes.len(),
        });
    }
    Ok(bytes)
}

pub fn validate_upload_status(status: &UploadStatus, max_bytes: u64) -> Result<(), TransferError> {
    if !valid_id(&status.attachment_id) {
        return Err(TransferError::InvalidId);
    }
    let limit = max_bytes.min(MAX_COUNTER);
    if status.size > limit {
        return Err(TransferError::TooLarge {
            name: "file".into(),
            size: status.size,
            limit,
        });
    }
    let expected = chunk_count(status.size);
    if status.count != expected {
        return Err(TransferError::InvalidChunkCount {
            expected,
            actual: status.count,
        });
    }
    if !is_sha256(&status.sha256) {
        return Err(TransferError::HashMismatch);
    }
    Ok(())
}

pub fn validate_chunk(
    chunk: &Chunk,
    expected_size: u64,
    locked_count: Option<u64>,
    max_bytes: u64,
) -> Result<Vec<u8>, TransferError> {
    if !valid_id(&chunk.attachment_id) {
        return Err(TransferError::InvalidId);
    }
    let limit = max_bytes.min(MAX_COUNTER);
    let max_chunks = chunk_count(limit);
    if chunk.count == 0 || chunk.count > max_chunks {
        return Err(TransferError::InvalidChunkCount {
            expected: if expected_size > 0 {
                chunk_count(expected_size)
            } else {
                max_chunks
            },
            actual: chunk.count,
        });
    }
    if expected_size > 0 {
        let expected_chunks = chunk_count(expected_size);
        if chunk.count != expected_chunks {
            return Err(TransferError::InvalidChunkCount {
                expected: expected_chunks,
                actual: chunk.count,
            });
        }
    }
    if let Some(count) = locked_count {
        if chunk.count != count {
            return Err(TransferError::InvalidChunkCount {
                expected: count,
                actual: chunk.count,
            });
        }
    }
    if chunk.index >= chunk.count {
        return Err(TransferError::ChunkIndexOutOfRange {
            index: chunk.index,
            count: chunk.count,
        });
    }
    let bytes = decode_chunk_data(&chunk.data)?;
    if chunk.index + 1 < chunk.count && bytes.len() != CHUNK_BYTES {
        return Err(TransferError::ChunkSizeMismatch {
            index: chunk.index,
            expected: CHUNK_BYTES,
            actual: bytes.len(),
        });
    }
    if expected_size > 0 && chunk.index + 1 == chunk.count {
        let expected = expected_chunk_size(expected_size, chunk.index, chunk.count)?;
        if bytes.len() != expected {
            return Err(TransferError::ChunkSizeMismatch {
                index: chunk.index,
                expected,
                actual: bytes.len(),
            });
        }
    }
    let end = chunk
        .index
        .checked_mul(CHUNK_BYTES as u64)
        .and_then(|offset| offset.checked_add(bytes.len() as u64))
        .ok_or_else(|| TransferError::TooLarge {
            name: chunk.attachment_id.clone(),
            size: u64::MAX,
            limit,
        })?;
    if end > limit || (expected_size > 0 && end > expected_size) {
        return Err(TransferError::TooLarge {
            name: chunk.attachment_id.clone(),
            size: end,
            limit: if expected_size > 0 {
                expected_size.min(limit)
            } else {
                limit
            },
        });
    }
    Ok(bytes)
}

#[derive(Clone, Debug)]
pub struct UploadSender {
    size: u64,
    count: u64,
    window: usize,
    acked: ChunkRanges,
    bytes_sent: u64,
    in_flight: BTreeSet<u64>,
    force_last: bool,
}

impl UploadSender {
    pub fn new(size: u64, window: usize, have: ChunkRanges) -> Self {
        let count = chunk_count(size);
        let mut sender = Self {
            size,
            count,
            window: window.max(1),
            acked: ChunkRanges::new(),
            bytes_sent: 0,
            in_flight: BTreeSet::new(),
            force_last: false,
        };
        sender.resume(have);
        sender
    }

    pub fn size(&self) -> u64 {
        self.size
    }

    pub fn count(&self) -> u64 {
        self.count
    }

    pub fn window(&self) -> usize {
        self.window
    }

    pub fn acked(&self) -> &ChunkRanges {
        &self.acked
    }

    pub fn bytes_sent(&self) -> u64 {
        self.bytes_sent
    }

    pub fn resume(&mut self, have: ChunkRanges) {
        self.acked = have.clamp(self.count);
        self.in_flight.clear();
        self.force_last = self.acked.covered_within(self.count) >= self.count;
    }

    pub fn restart(&mut self) {
        self.resume(ChunkRanges::new());
    }

    pub fn next_chunk(&mut self) -> Option<u64> {
        if self.in_flight.len() >= self.window {
            return None;
        }
        let index = if self.force_last {
            self.force_last = false;
            self.count - 1
        } else {
            self.acked.first_missing(self.count, &self.in_flight)?
        };
        self.in_flight.insert(index);
        if let Some((start, end)) = self.range(index) {
            self.bytes_sent = self.bytes_sent.saturating_add(end - start);
        }
        Some(index)
    }

    pub fn ack(&mut self, index: u64) {
        self.in_flight.remove(&index);
        if index < self.count {
            self.acked.insert(index);
        }
    }

    pub fn range(&self, index: u64) -> Option<(u64, u64)> {
        if index >= self.count {
            return None;
        }
        let start = index.checked_mul(CHUNK_BYTES as u64)?;
        let end = start.saturating_add(CHUNK_BYTES as u64).min(self.size);
        Some((start, end))
    }

    pub fn progress(&self) -> f64 {
        (self.acked.covered_within(self.count) as f64 / self.count as f64).clamp(0.0, 1.0)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadLedger {
    pub attachment_id: String,
    pub size: u64,
    pub sha256: String,
    pub acked: ChunkRanges,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadLedger {
    pub size: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub count: Option<u64>,
    #[serde(default)]
    pub have: ChunkRanges,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OutgoingFile {
    pub name: String,
    pub mime: String,
    pub bytes: Vec<u8>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum TransferDirection {
    Upload,
    Download,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum TransferStatus {
    Queued,
    Transferring,
    Paused,
    Completed,
    Failed { reason: String },
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferView {
    pub attachment_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub conv_id: Option<String>,
    pub name: String,
    pub mime: String,
    pub size: u64,
    pub direction: TransferDirection,
    pub status: TransferStatus,
    pub done_chunks: u64,
    pub total_chunks: u64,
    pub progress: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub local_path: Option<String>,
}

#[derive(Clone, Debug)]
pub enum Event {
    SessionOpened {
        attachments: bool,
        resumable: bool,
        media_max_bytes: u64,
    },
    SessionLost,
    EraseConversation(String),
    SendFiles {
        conv_id: String,
        message_id: String,
        text: String,
        files: Vec<OutgoingFile>,
    },
    Fetch(Attachment),
    UploadAck(UploadAck),
    UploadState(UploadState),
    Chunk(Chunk),
    Error(AttachmentError),
    Tick,
    Resume,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Effect {
    Send(Envelope),
    SendMessage(Message, Vec<Attachment>),
    Notice(String),
    Completed {
        attachment_id: String,
        direction: TransferDirection,
        local_path: PathBuf,
    },
    Failed {
        attachment_id: Option<String>,
        error: TransferError,
    },
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum UploadItemState {
    Pending,
    Stored,
    Refused(String),
}

struct PendingUploadItem {
    attachment: Attachment,
    path: PathBuf,
    sha256: Option<String>,
    state: UploadItemState,
}

#[derive(Serialize, Deserialize)]
enum PendingSend {
    Uploading(Message),
    Uploaded(Message),
    Failed(Message, String),
}
impl PendingSend {
    fn message(&self) -> &Message {
        match self {
            Self::Uploading(message) | Self::Uploaded(message) | Self::Failed(message, _) => {
                message
            }
        }
    }
    fn is(&self, conv_id: &str, message_id: &str) -> bool {
        let message = self.message();
        message.conv_id == conv_id && message.message_id == message_id
    }
}

struct PendingBatch {
    message: Option<Message>,
    items: Vec<PendingUploadItem>,
}

enum UploadPhase {
    AwaitingState {
        sha256: String,
    },
    Sending {
        sha256: Option<String>,
        restarted: bool,
    },
}

struct ActiveUpload {
    attachment: Attachment,
    path: PathBuf,
    sender: UploadSender,
    phase: UploadPhase,
    unsaved_acks: usize,
    last_saved_ms: u64,
    deadline_ms: u64,
}

struct ActiveDownload {
    attachment: Attachment,
    part_path: PathBuf,
    final_path: PathBuf,
    ledger: DownloadLedger,
    asked: BTreeSet<u64>,
    unsaved_chunks: usize,
    last_saved_ms: u64,
    deadline_ms: u64,
}

impl ActiveDownload {
    fn checkpoint(&self) -> io::Result<()> {
        sync_file(&self.part_path)?;
        let path = self.part_path.with_file_name(DOWNLOAD_LEDGER_FILE);
        write_atomic(&path, &serde_json::to_vec(&self.ledger)?)
    }
}

pub struct Machine {
    dir: PathBuf,
    locale: Locale,
    online: bool,
    host_attachments: Option<bool>,
    resumable: bool,
    media_max_bytes: u64,
    ack_timeout_ms: u64,
    pending_batches: VecDeque<PendingBatch>,
    active_upload: Option<ActiveUpload>,
    wanted_downloads: VecDeque<Attachment>,
    active_download: Option<ActiveDownload>,
    views: Vec<TransferView>,
}

impl Machine {
    pub fn new(data_dir: impl AsRef<Path>) -> Self {
        Self {
            dir: data_dir.as_ref().join("attachments"),
            locale: Locale::system(),
            online: false,
            host_attachments: None,
            resumable: false,
            media_max_bytes: DEFAULT_MAX_BYTES,
            ack_timeout_ms: ACK_TIMEOUT_MS,
            pending_batches: VecDeque::new(),
            active_upload: None,
            wanted_downloads: VecDeque::new(),
            active_download: None,
            views: Vec::new(),
        }
    }

    pub fn with_locale(mut self, locale: Locale) -> Self {
        self.locale = locale;
        self
    }

    pub fn set_locale(&mut self, locale: Locale) {
        self.locale = locale;
    }

    pub fn with_ack_timeout_ms(mut self, ms: u64) -> Self {
        self.ack_timeout_ms = ms;
        self
    }

    pub fn attachments_available(&self) -> bool {
        self.host_attachments.unwrap_or(true)
    }

    pub fn resumable(&self) -> bool {
        self.resumable
    }

    pub fn media_max_bytes(&self) -> u64 {
        self.media_max_bytes
    }

    pub fn views(&self) -> Vec<TransferView> {
        self.views.clone()
    }

    pub fn attachment_dir(&self, attachment_id: &str) -> Option<PathBuf> {
        valid_id(attachment_id).then(|| self.dir.join(attachment_id))
    }

    pub fn local_path(&self, attachment: &Attachment) -> Option<PathBuf> {
        let path = cached_path(&self.attachment_dir(&attachment.id)?, attachment);
        let meta = fs::metadata(&path).ok()?;
        if !meta.is_file() {
            return None;
        }
        if attachment.size > 0 && meta.len() != attachment.size {
            return None;
        }
        Some(path)
    }

    pub fn due(&self, now: u64) -> bool {
        self.active_upload
            .as_ref()
            .is_some_and(|u| now >= u.deadline_ms)
            || self
                .active_download
                .as_ref()
                .is_some_and(|d| now >= d.deadline_ms)
    }

    pub(crate) fn wipe(&mut self) -> io::Result<()> {
        self.online = false;
        self.host_attachments = None;
        self.resumable = false;
        self.media_max_bytes = DEFAULT_MAX_BYTES;
        self.pending_batches.clear();
        self.active_upload = None;
        self.wanted_downloads.clear();
        self.active_download = None;
        self.views.clear();
        match fs::remove_dir_all(&self.dir) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
            result => result,
        }
    }

    pub fn stage_file(
        &self,
        file: &OutgoingFile,
    ) -> Result<(Attachment, PathBuf, String), TransferError> {
        let size = u64::try_from(file.bytes.len()).map_err(|_| TransferError::TooLarge {
            name: wire_name(&file.name),
            size: u64::MAX,
            limit: self.media_max_bytes,
        })?;
        let name = wire_name(&file.name);
        let limit = self.media_max_bytes.min(MAX_COUNTER);
        if size > limit {
            return Err(TransferError::TooLarge { name, size, limit });
        }
        let mime = wire_mime(&file.mime);
        let id = uuid::Uuid::new_v4().to_string();
        let attachment = Attachment {
            id: id.clone(),
            name,
            mime,
            size,
            failure: None,
            uploaded: None,
        };
        let folder = self.dir.join(&id);
        create_private_dir(&folder).map_err(|e| TransferError::Io(e.to_string()))?;
        let dest = folder.join(cache_name(&attachment));
        if let Err(err) = write_atomic(&dest, &file.bytes) {
            let _ = fs::remove_dir_all(&folder);
            return Err(TransferError::Io(err.to_string()));
        }
        let sha = sha256_bytes(&file.bytes);
        Ok((attachment, dest, sha))
    }

    pub fn enqueue_staged_upload(
        &mut self,
        attachment: Attachment,
        now: u64,
    ) -> Result<Vec<Effect>, TransferError> {
        if !self.attachments_available() {
            return Err(TransferError::Unsupported);
        }
        if !valid_attachment(&attachment) {
            return Err(TransferError::InvalidId);
        }
        let limit = self.media_max_bytes.min(MAX_COUNTER);
        if attachment.size > limit {
            return Err(TransferError::TooLarge {
                name: attachment.name,
                size: attachment.size,
                limit,
            });
        }
        let Some(path) = self.local_path(&attachment) else {
            return Err(TransferError::MissingLocalFile);
        };
        let total = chunk_count(attachment.size);
        let view = TransferView {
            attachment_id: attachment.id.clone(),
            conv_id: None,
            name: attachment.name.clone(),
            mime: attachment.mime.clone(),
            size: attachment.size,
            direction: TransferDirection::Upload,
            status: TransferStatus::Queued,
            done_chunks: 0,
            total_chunks: total,
            progress: 0.0,
            local_path: Some(path.to_string_lossy().into_owned()),
        };
        self.upsert_view(view);
        self.pending_batches.push_back(PendingBatch {
            message: None,
            items: vec![PendingUploadItem {
                attachment,
                path,
                sha256: None,
                state: UploadItemState::Pending,
            }],
        });
        let mut effects = Vec::new();
        self.pump_uploads(now, &mut effects);
        Ok(effects)
    }

    pub fn step(&mut self, event: Event, now: u64) -> Vec<Effect> {
        let mut effects = Vec::new();
        match event {
            Event::SessionOpened {
                attachments,
                resumable,
                media_max_bytes,
            } => {
                self.online = true;
                self.host_attachments = Some(attachments);
                self.resumable = attachments && resumable;
                self.media_max_bytes = media_max_bytes.min(MAX_COUNTER);
                if !attachments {
                    self.reject_all_unsupported(&mut effects);
                } else {
                    self.pump_uploads(now, &mut effects);
                    self.pump_downloads(now, &mut effects);
                }
            }
            Event::SessionLost => {
                self.online = false;
                self.pause_active_upload();
                self.pause_active_download(now, &mut effects);
            }
            Event::SendFiles {
                conv_id,
                message_id,
                text,
                files,
            } => {
                if let Err(err) =
                    self.handle_send_files(conv_id, message_id, text, files, now, &mut effects)
                {
                    effects.push(Effect::Notice(err.localized(self.locale)));
                    effects.push(Effect::Failed {
                        attachment_id: None,
                        error: err,
                    });
                }
            }
            Event::Fetch(attachment) => {
                let id = attachment.id.clone();
                if let Err(err) = self.handle_fetch(attachment, now, &mut effects) {
                    let message = err.localized(self.locale);
                    if valid_id(&id) {
                        self.set_view_failed(&id, message.clone());
                    }
                    effects.push(Effect::Notice(message));
                    effects.push(Effect::Failed {
                        attachment_id: valid_id(&id).then_some(id),
                        error: err,
                    });
                }
            }
            Event::UploadAck(ack) => self.on_upload_ack(ack, now, &mut effects),
            Event::UploadState(state) => self.on_upload_state(state, now, &mut effects),
            Event::Chunk(chunk) => self.on_chunk(chunk, now, &mut effects),
            Event::Error(err) => self.on_error(err, now, &mut effects),
            Event::Tick => {
                if self
                    .active_upload
                    .as_ref()
                    .is_some_and(|u| now >= u.deadline_ms)
                {
                    self.pause_active_upload();
                }
                if self
                    .active_download
                    .as_ref()
                    .is_some_and(|d| now >= d.deadline_ms)
                {
                    self.pause_active_download(now, &mut effects);
                }
            }
            Event::EraseConversation(conv_id) => {
                self.erase_conversation(&conv_id, now, &mut effects);
            }
            Event::Resume => {
                if self.online && self.attachments_available() {
                    self.pump_uploads(now, &mut effects);
                    self.pump_downloads(now, &mut effects);
                }
            }
        }
        effects
    }

    fn pending_messages(&self) -> io::Result<Vec<PendingSend>> {
        match fs::read(self.dir.join(".pending-sends.json")) {
            Ok(bytes) => Ok(serde_json::from_slice(&bytes)?),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(Vec::new()),
            Err(e) => Err(e),
        }
    }

    fn erase_conversation(&mut self, conv_id: &str, now: u64, effects: &mut Vec<Effect>) {
        let mut removed = BTreeSet::new();
        self.pending_batches.retain(|batch| {
            if batch.message.as_ref().is_some_and(|m| m.conv_id == conv_id) {
                removed.extend(batch.items.iter().map(|item| item.attachment.id.clone()));
                false
            } else {
                true
            }
        });
        if self.active_upload.as_ref().is_some_and(|upload| {
            removed.contains(&upload.attachment.id)
                && !self.pending_batches.iter().any(|batch| {
                    batch.items.iter().any(|item| {
                        item.attachment.id == upload.attachment.id
                            && item.state == UploadItemState::Pending
                    })
                })
        }) {
            self.active_upload = None;
        }
        self.views.retain(|view| {
            view.direction != TransferDirection::Upload || view.conv_id.as_deref() != Some(conv_id)
        });

        let result = self.pending_messages().and_then(|mut messages| {
            let count = messages.len();
            messages.retain(|pending| pending.message().conv_id != conv_id);
            if messages.len() != count {
                self.save_pending(&messages)?;
            }
            Ok(())
        });
        if let Err(err) = result {
            effects.push(Effect::Notice(err.to_string()));
        }
        if !removed.is_empty() {
            self.pump_uploads(now, effects);
        }
    }

    pub(crate) fn forget_pending(&self, conv_id: &str, id: &str) -> io::Result<()> {
        self.update_pending(conv_id, id, None)
    }

    pub(crate) fn fail_pending(&self, conv_id: &str, id: &str, reason: &str) -> io::Result<()> {
        let pending = self.pending_messages()?;
        match pending.into_iter().find(|p| p.is(conv_id, id)) {
            Some(PendingSend::Uploaded(message)) => self.update_pending(
                conv_id,
                id,
                Some(PendingSend::Failed(message, reason.to_owned())),
            ),
            _ => Ok(()),
        }
    }

    pub(crate) fn retry_pending(&self, conv_id: &str, id: &str, new_id: &str) -> io::Result<()> {
        let pending = self.pending_messages()?;
        match pending.into_iter().find(|p| p.is(conv_id, id)) {
            Some(PendingSend::Failed(mut message, _)) => {
                message.message_id = new_id.to_owned();
                self.update_pending(conv_id, id, Some(PendingSend::Uploaded(message)))
            }
            _ => Ok(()),
        }
    }

    fn update_pending(&self, conv_id: &str, id: &str, send: Option<PendingSend>) -> io::Result<()> {
        let mut messages = self.pending_messages()?;
        match (messages.iter().position(|p| p.is(conv_id, id)), send) {
            (Some(index), Some(send)) => messages[index] = send,
            (None, Some(send)) => messages.push(send),
            (Some(index), None) => {
                messages.remove(index);
            }
            (None, None) => return Ok(()),
        }
        self.save_pending(&messages)
    }

    fn save_pending(&self, messages: &[PendingSend]) -> io::Result<()> {
        write_atomic(
            &self.dir.join(".pending-sends.json"),
            &serde_json::to_vec(messages)?,
        )?;
        #[cfg(unix)]
        File::open(&self.dir)?.sync_all()?;
        Ok(())
    }

    pub(crate) fn restore_pending(&mut self) -> io::Result<Vec<(Message, Option<String>)>> {
        let mut ready = Vec::new();
        for pending in self.pending_messages()? {
            let message = pending.message();
            let attachments = message.attachments.as_deref().unwrap_or_default();
            if !valid_attachments(attachments)
                || utf16_len(&message.text) > MAX_TEXT_UTF16
                || !valid_id(&message.conv_id)
                || !valid_id(&message.message_id)
            {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "Invalid pending attachment send",
                ));
            }
            let message = match pending {
                PendingSend::Uploaded(message) => {
                    ready.push((message, None));
                    continue;
                }
                PendingSend::Failed(message, reason) => {
                    ready.push((message, Some(reason)));
                    continue;
                }
                PendingSend::Uploading(message) => message,
            };
            let staged = message
                .attachments
                .iter()
                .flatten()
                .map(|a| {
                    let path = cached_path(&self.dir.join(&a.id), a);
                    (a.clone(), path, None)
                })
                .collect();
            self.queue_batch(message, staged);
        }
        Ok(ready)
    }

    pub(crate) fn pending_count(&self) -> usize {
        self.pending_batches
            .iter()
            .filter(|b| b.message.is_some())
            .count()
    }

    pub(crate) fn handle_send_files(
        &mut self,
        conv_id: String,
        message_id: String,
        text: String,
        files: Vec<OutgoingFile>,
        now: u64,
        effects: &mut Vec<Effect>,
    ) -> Result<(), TransferError> {
        if !valid_id(&conv_id) || !valid_id(&message_id) {
            return Err(TransferError::InvalidId);
        }
        if utf16_len(&text) > MAX_TEXT_UTF16 {
            return Err(TransferError::MessageTooLong);
        }
        if files.is_empty() {
            if text.trim().is_empty() {
                return Err(TransferError::EmptyMessage);
            }
            effects.push(Effect::SendMessage(
                Message {
                    conv_id,
                    message_id,
                    text,
                    attachments: None,
                    reply_to: None,
                },
                Vec::new(),
            ));
            return Ok(());
        }
        if !self.attachments_available() {
            return Err(TransferError::Unsupported);
        }
        if files.len() > MAX_PER_MESSAGE {
            return Err(TransferError::TooManyAttachments {
                count: files.len(),
                limit: MAX_PER_MESSAGE,
            });
        }
        let limit = self.media_max_bytes.min(MAX_COUNTER);
        for file in &files {
            let size = u64::try_from(file.bytes.len()).unwrap_or(u64::MAX);
            if size > limit {
                return Err(TransferError::TooLarge {
                    name: wire_name(&file.name),
                    size,
                    limit,
                });
            }
        }
        let mut staged = Vec::with_capacity(files.len());
        for file in &files {
            match self.stage_file(file) {
                Ok(entry) => staged.push(entry),
                Err(err) => {
                    for (att, _, _) in &staged {
                        if let Some(folder) = self.attachment_dir(&att.id) {
                            let _ = fs::remove_dir_all(folder);
                        }
                    }
                    return Err(err);
                }
            }
        }
        let message = Message {
            conv_id,
            message_id,
            text,
            attachments: Some(staged.iter().map(|(a, _, _)| a.clone()).collect()),
            reply_to: None,
        };
        let persist = || -> io::Result<()> {
            #[cfg(unix)]
            {
                for (_, path, _) in &staged {
                    File::open(path.parent().ok_or(io::ErrorKind::InvalidInput)?)?.sync_all()?;
                }
                File::open(self.dir.parent().ok_or(io::ErrorKind::InvalidInput)?)?.sync_all()?;
            }
            self.update_pending(
                &message.conv_id,
                &message.message_id,
                Some(PendingSend::Uploading(message.clone())),
            )
        };
        if let Err(e) = persist() {
            if self
                .forget_pending(&message.conv_id, &message.message_id)
                .is_ok()
            {
                for (attachment, _, _) in staged {
                    let _ = fs::remove_dir_all(self.dir.join(attachment.id));
                }
            }
            return Err(TransferError::Io(e.to_string()));
        }
        self.queue_batch(
            message,
            staged
                .into_iter()
                .map(|(a, path, sha)| (a, path, Some(sha)))
                .collect(),
        );
        self.pump_uploads(now, effects);
        Ok(())
    }

    fn queue_batch(
        &mut self,
        message: Message,
        staged: Vec<(Attachment, PathBuf, Option<String>)>,
    ) {
        let mut items = Vec::with_capacity(staged.len());
        for (attachment, path, sha) in staged {
            let total = chunk_count(attachment.size);
            self.upsert_view(TransferView {
                attachment_id: attachment.id.clone(),
                conv_id: Some(message.conv_id.clone()),
                name: attachment.name.clone(),
                mime: attachment.mime.clone(),
                size: attachment.size,
                direction: TransferDirection::Upload,
                status: TransferStatus::Queued,
                done_chunks: 0,
                total_chunks: total,
                progress: 0.0,
                local_path: Some(path.to_string_lossy().into_owned()),
            });
            items.push(PendingUploadItem {
                attachment,
                path,
                sha256: sha,
                state: UploadItemState::Pending,
            });
        }
        self.pending_batches.push_back(PendingBatch {
            message: Some(message),
            items,
        });
    }

    fn handle_fetch(
        &mut self,
        attachment: Attachment,
        now: u64,
        effects: &mut Vec<Effect>,
    ) -> Result<(), TransferError> {
        if !valid_attachment(&attachment) {
            return Err(TransferError::InvalidId);
        }
        if !self.attachments_available() {
            return Err(TransferError::Unsupported);
        }
        let limit = self.media_max_bytes.min(MAX_COUNTER);
        if attachment.size > limit {
            return Err(TransferError::TooLarge {
                name: attachment.name,
                size: attachment.size,
                limit,
            });
        }
        if let Some(path) = self.local_path(&attachment) {
            let total = chunk_count(attachment.size);
            self.upsert_view(TransferView {
                attachment_id: attachment.id.clone(),
                conv_id: None,
                name: attachment.name,
                mime: attachment.mime,
                size: attachment.size,
                direction: TransferDirection::Download,
                status: TransferStatus::Completed,
                done_chunks: total,
                total_chunks: total,
                progress: 1.0,
                local_path: Some(path.to_string_lossy().into_owned()),
            });
            effects.push(Effect::Completed {
                attachment_id: attachment.id,
                direction: TransferDirection::Download,
                local_path: path,
            });
            return Ok(());
        }
        if self
            .active_download
            .as_ref()
            .is_some_and(|d| d.attachment.id == attachment.id)
        {
            return Ok(());
        }
        if self.wanted_downloads.iter().any(|a| a.id == attachment.id) {
            if self
                .wanted_downloads
                .front()
                .is_some_and(|a| a.id == attachment.id)
                && self.views.iter().any(|view| {
                    view.attachment_id == attachment.id
                        && view.direction == TransferDirection::Download
                        && view.status == TransferStatus::Paused
                })
            {
                self.pump_downloads(now, effects);
            }
            return Ok(());
        }
        let total = chunk_count(attachment.size);
        self.upsert_view(TransferView {
            attachment_id: attachment.id.clone(),
            conv_id: None,
            name: attachment.name.clone(),
            mime: attachment.mime.clone(),
            size: attachment.size,
            direction: TransferDirection::Download,
            status: TransferStatus::Queued,
            done_chunks: 0,
            total_chunks: total,
            progress: 0.0,
            local_path: None,
        });
        self.wanted_downloads.push_back(attachment);
        self.pump_downloads(now, effects);
        Ok(())
    }

    fn reject_all_unsupported(&mut self, effects: &mut Vec<Effect>) {
        self.active_upload = None;
        self.active_download = None;
        while let Some(batch) = self.pending_batches.pop_front() {
            let mut stored = Vec::new();
            let mut local = Vec::new();
            for item in batch.items {
                match item.state {
                    UploadItemState::Stored => {
                        local.push(Attachment {
                            uploaded: Some(true),
                            ..item.attachment.clone()
                        });
                        stored.push(item.attachment);
                    }
                    UploadItemState::Refused(reason) => local.push(Attachment {
                        failure: Some(reason),
                        ..item.attachment
                    }),
                    UploadItemState::Pending => {
                        self.discard_sidecar(&item.attachment.id, UPLOAD_LEDGER_FILE);
                        let reason = TransferError::Unsupported.localized(self.locale);
                        self.set_view_failed(&item.attachment.id, reason.clone());
                        local.push(Attachment {
                            failure: Some(reason),
                            ..item.attachment.clone()
                        });
                        effects.push(Effect::Failed {
                            attachment_id: Some(item.attachment.id),
                            error: TransferError::Unsupported,
                        });
                    }
                }
            }
            if let Some(meta) = batch.message {
                self.finish_message(meta, stored, local, effects);
            }
        }
        while let Some(attachment) = self.wanted_downloads.pop_front() {
            self.set_view_failed(
                &attachment.id,
                TransferError::Unsupported.localized(self.locale),
            );
            effects.push(Effect::Failed {
                attachment_id: Some(attachment.id),
                error: TransferError::Unsupported,
            });
        }
    }

    fn pump_uploads(&mut self, now: u64, effects: &mut Vec<Effect>) {
        if !self.online || !self.attachments_available() || self.active_upload.is_some() {
            return;
        }
        loop {
            let next = self.next_pending_upload();
            let Some((attachment, path, cached_sha)) = next else {
                self.settle_front_batches(effects);
                return;
            };
            let limit = self.media_max_bytes.min(MAX_COUNTER);
            if attachment.size > limit {
                let err = TransferError::TooLarge {
                    name: attachment.name.clone(),
                    size: attachment.size,
                    limit,
                };
                self.fail_current_upload_item(&attachment.id, err, effects);
                continue;
            }
            if !path.is_file() {
                self.fail_current_upload_item(
                    &attachment.id,
                    TransferError::MissingLocalFile,
                    effects,
                );
                continue;
            }
            let sender = UploadSender::new(attachment.size, UPLOAD_WINDOW, ChunkRanges::new());
            if self.resumable {
                let ledger = match self.load_or_init_upload_ledger(&attachment, &path, cached_sha) {
                    Ok(ledger) => ledger,
                    Err(err) => {
                        self.fail_current_upload_item(&attachment.id, err, effects);
                        continue;
                    }
                };
                let status = UploadStatus {
                    attachment_id: attachment.id.clone(),
                    size: attachment.size,
                    count: sender.count(),
                    sha256: ledger.sha256.clone(),
                };
                let done = ledger.acked.covered_within(sender.count());
                let progress = (done as f64 / sender.count() as f64).clamp(0.0, 1.0);
                self.update_view_progress(
                    &attachment.id,
                    TransferStatus::Transferring,
                    done,
                    sender.count(),
                    progress,
                    Some(path.to_string_lossy().into_owned()),
                );
                self.active_upload = Some(ActiveUpload {
                    attachment,
                    path,
                    sender,
                    phase: UploadPhase::AwaitingState {
                        sha256: ledger.sha256,
                    },
                    unsaved_acks: 0,
                    last_saved_ms: now,
                    deadline_ms: now.saturating_add(self.ack_timeout_ms),
                });
                effects.push(Effect::Send(Envelope::UploadStatus(status)));
                return;
            }
            self.update_view_progress(
                &attachment.id,
                TransferStatus::Transferring,
                0,
                sender.count(),
                0.0,
                Some(path.to_string_lossy().into_owned()),
            );
            self.active_upload = Some(ActiveUpload {
                attachment,
                path,
                sender,
                phase: UploadPhase::Sending {
                    sha256: None,
                    restarted: false,
                },
                unsaved_acks: 0,
                last_saved_ms: now,
                deadline_ms: now.saturating_add(self.ack_timeout_ms),
            });
            if !self.fill_upload_window(now, effects) {
                continue;
            }
            return;
        }
    }

    fn next_pending_upload(&self) -> Option<(Attachment, PathBuf, Option<String>)> {
        for batch in &self.pending_batches {
            for item in &batch.items {
                if item.state == UploadItemState::Pending {
                    return Some((
                        item.attachment.clone(),
                        item.path.clone(),
                        item.sha256.clone(),
                    ));
                }
            }
        }
        None
    }

    fn load_or_init_upload_ledger(
        &self,
        attachment: &Attachment,
        path: &Path,
        cached_sha: Option<String>,
    ) -> Result<UploadLedger, TransferError> {
        if let Some(saved) = self.load_sidecar::<UploadLedger>(&attachment.id, UPLOAD_LEDGER_FILE) {
            if saved.attachment_id == attachment.id
                && saved.size == attachment.size
                && is_sha256(&saved.sha256)
            {
                return Ok(saved);
            }
        }
        let sha256 = match cached_sha {
            Some(sha) if is_sha256(&sha) => sha,
            _ => sha256_file(path).map_err(|err| {
                if err.kind() == io::ErrorKind::NotFound {
                    TransferError::MissingLocalFile
                } else {
                    TransferError::Io(err.to_string())
                }
            })?,
        };
        Ok(UploadLedger {
            attachment_id: attachment.id.clone(),
            size: attachment.size,
            sha256,
            acked: ChunkRanges::new(),
        })
    }

    fn fill_upload_window(&mut self, now: u64, effects: &mut Vec<Effect>) -> bool {
        loop {
            let Some(active) = self.active_upload.as_mut() else {
                return false;
            };
            let sha256 = match &active.phase {
                UploadPhase::Sending { sha256, .. } => sha256.clone(),
                UploadPhase::AwaitingState { .. } => return true,
            };
            let Some(index) = active.sender.next_chunk() else {
                return true;
            };
            let Some((start, end)) = active.sender.range(index) else {
                return true;
            };
            let len = usize::try_from(end - start).unwrap_or(0);
            let bytes = match read_slice(&active.path, start, len) {
                Ok(bytes) => bytes,
                Err(err) => {
                    let id = active.attachment.id.clone();
                    self.active_upload = None;
                    let transfer_err = if err.kind() == io::ErrorKind::NotFound {
                        TransferError::MissingLocalFile
                    } else {
                        TransferError::Io(err.to_string())
                    };
                    self.fail_current_upload_item(&id, transfer_err, effects);
                    return false;
                }
            };
            let data = match encode_chunk_data(&bytes) {
                Ok(data) => data,
                Err(err) => {
                    let id = active.attachment.id.clone();
                    self.active_upload = None;
                    self.fail_current_upload_item(&id, err, effects);
                    return false;
                }
            };
            active.deadline_ms = now.saturating_add(self.ack_timeout_ms);
            effects.push(Effect::Send(Envelope::Upload(Upload {
                attachment_id: active.attachment.id.clone(),
                name: active.attachment.name.clone(),
                mime: active.attachment.mime.clone(),
                size: active.attachment.size,
                index,
                count: active.sender.count(),
                data,
                sha256,
            })));
        }
    }

    fn on_upload_state(&mut self, state: UploadState, now: u64, effects: &mut Vec<Effect>) {
        let Some(active) = self.active_upload.as_mut() else {
            return;
        };
        if active.attachment.id != state.attachment_id {
            return;
        }
        let sha256 = match &active.phase {
            UploadPhase::AwaitingState { sha256 } => sha256.clone(),
            UploadPhase::Sending { .. } => return,
        };
        if state.done {
            let id = active.attachment.id.clone();
            let path = active.path.clone();
            let count = active.sender.count();
            self.active_upload = None;
            self.complete_current_upload_item(&id, path, count, effects);
            self.pump_uploads(now, effects);
            return;
        }
        active.sender.resume(state.have);
        active.phase = UploadPhase::Sending {
            sha256: Some(sha256.clone()),
            restarted: false,
        };
        active.unsaved_acks = 0;
        active.last_saved_ms = now;
        active.deadline_ms = now.saturating_add(self.ack_timeout_ms);
        let id = active.attachment.id.clone();
        let size = active.attachment.size;
        let count = active.sender.count();
        let acked = active.sender.acked().clone();
        let done = acked.covered_within(count);
        let progress = active.sender.progress();
        let path_str = active.path.to_string_lossy().into_owned();
        self.save_sidecar(
            &id,
            UPLOAD_LEDGER_FILE,
            &UploadLedger {
                attachment_id: id.clone(),
                size,
                sha256,
                acked,
            },
        );
        self.update_view_progress(
            &id,
            TransferStatus::Transferring,
            done,
            count,
            progress,
            Some(path_str),
        );
        if !self.fill_upload_window(now, effects) {
            self.pump_uploads(now, effects);
        }
    }

    fn on_upload_ack(&mut self, ack: UploadAck, now: u64, effects: &mut Vec<Effect>) {
        let Some(active) = self.active_upload.as_mut() else {
            return;
        };
        if active.attachment.id != ack.attachment_id {
            return;
        }
        let sha256 = match &active.phase {
            UploadPhase::Sending { sha256, .. } => sha256.clone(),
            UploadPhase::AwaitingState { .. } => return,
        };
        if ack.done {
            let id = active.attachment.id.clone();
            let path = active.path.clone();
            let count = active.sender.count();
            self.active_upload = None;
            self.complete_current_upload_item(&id, path, count, effects);
            self.pump_uploads(now, effects);
            return;
        }
        active.sender.ack(ack.index);
        active.unsaved_acks += 1;
        active.deadline_ms = now.saturating_add(self.ack_timeout_ms);
        let should_persist = active.unsaved_acks >= LEDGER_EVERY
            || now.saturating_sub(active.last_saved_ms) >= LEDGER_INTERVAL_MS;
        let id = active.attachment.id.clone();
        let size = active.attachment.size;
        let count = active.sender.count();
        let acked = active.sender.acked().clone();
        let done = acked.covered_within(count);
        let progress = active.sender.progress();
        let path_str = active.path.to_string_lossy().into_owned();
        if should_persist {
            active.unsaved_acks = 0;
            active.last_saved_ms = now;
            if let Some(sha256) = sha256 {
                self.save_sidecar(
                    &id,
                    UPLOAD_LEDGER_FILE,
                    &UploadLedger {
                        attachment_id: id.clone(),
                        size,
                        sha256,
                        acked,
                    },
                );
            }
        }
        self.update_view_progress(
            &id,
            TransferStatus::Transferring,
            done,
            count,
            progress,
            Some(path_str),
        );
        if !self.fill_upload_window(now, effects) {
            self.pump_uploads(now, effects);
        }
    }

    fn complete_current_upload_item(
        &mut self,
        id: &str,
        path: PathBuf,
        count: u64,
        effects: &mut Vec<Effect>,
    ) {
        self.discard_sidecar(id, UPLOAD_LEDGER_FILE);
        self.set_upload_item_state(id, UploadItemState::Stored);
        self.update_view_progress(
            id,
            TransferStatus::Completed,
            count,
            count,
            1.0,
            Some(path.to_string_lossy().into_owned()),
        );
        effects.push(Effect::Completed {
            attachment_id: id.to_owned(),
            direction: TransferDirection::Upload,
            local_path: path,
        });
        self.settle_front_batches(effects);
    }

    fn fail_current_upload_item(
        &mut self,
        id: &str,
        error: TransferError,
        effects: &mut Vec<Effect>,
    ) {
        self.discard_sidecar(id, UPLOAD_LEDGER_FILE);
        let reason = error.localized(self.locale);
        self.set_upload_item_state(id, UploadItemState::Refused(reason.clone()));
        self.set_view_failed(id, reason);
        effects.push(Effect::Failed {
            attachment_id: Some(id.to_owned()),
            error,
        });
        self.settle_front_batches(effects);
    }

    fn set_upload_item_state(&mut self, id: &str, state: UploadItemState) {
        for batch in &mut self.pending_batches {
            for item in &mut batch.items {
                if item.attachment.id == id {
                    item.state = state;
                    return;
                }
            }
        }
    }

    fn finish_message(
        &self,
        mut message: Message,
        stored: Vec<Attachment>,
        local: Vec<Attachment>,
        effects: &mut Vec<Effect>,
    ) {
        message.attachments = (!stored.is_empty()).then_some(stored);
        let send = message.attachments.is_some() || !message.text.trim().is_empty();
        let ready = send.then(|| PendingSend::Uploaded(message.clone()));
        if let Err(e) = self.update_pending(&message.conv_id, &message.message_id, ready) {
            effects.push(Effect::Notice(e.to_string()));
        }
        if send {
            effects.push(Effect::SendMessage(message, local));
        }
    }

    fn settle_front_batches(&mut self, effects: &mut Vec<Effect>) {
        while self
            .pending_batches
            .front()
            .is_some_and(|b| b.items.iter().all(|i| i.state != UploadItemState::Pending))
        {
            let Some(batch) = self.pending_batches.pop_front() else {
                break;
            };
            if let Some(meta) = batch.message {
                let mut stored = Vec::new();
                let mut local = Vec::new();
                for item in batch.items {
                    match item.state {
                        UploadItemState::Refused(reason) => local.push(Attachment {
                            failure: Some(reason),
                            ..item.attachment
                        }),
                        _ => {
                            local.push(Attachment {
                                uploaded: Some(true),
                                ..item.attachment.clone()
                            });
                            stored.push(item.attachment);
                        }
                    }
                }
                self.finish_message(meta, stored, local, effects);
            }
        }
    }

    fn pause_active_upload(&mut self) {
        let Some(active) = self.active_upload.take() else {
            return;
        };
        let id = active.attachment.id.clone();
        let count = active.sender.count();
        let done = active.sender.acked().covered_within(count);
        let progress = active.sender.progress();
        let path_str = active.path.to_string_lossy().into_owned();
        if let UploadPhase::Sending {
            sha256: Some(sha256),
            ..
        } = active.phase
        {
            self.save_sidecar(
                &id,
                UPLOAD_LEDGER_FILE,
                &UploadLedger {
                    attachment_id: id.clone(),
                    size: active.attachment.size,
                    sha256,
                    acked: active.sender.acked().clone(),
                },
            );
        }
        self.update_view_progress(
            &id,
            TransferStatus::Paused,
            done,
            count,
            progress,
            Some(path_str),
        );
    }

    fn pump_downloads(&mut self, now: u64, effects: &mut Vec<Effect>) {
        if !self.online || !self.attachments_available() || self.active_download.is_some() {
            return;
        }
        loop {
            let Some(attachment) = self.wanted_downloads.front().cloned() else {
                return;
            };
            let limit = self.media_max_bytes.min(MAX_COUNTER);
            if attachment.size > limit {
                self.wanted_downloads.pop_front();
                let err = TransferError::TooLarge {
                    name: attachment.name.clone(),
                    size: attachment.size,
                    limit,
                };
                self.set_view_failed(&attachment.id, err.localized(self.locale));
                effects.push(Effect::Failed {
                    attachment_id: Some(attachment.id),
                    error: err,
                });
                continue;
            }
            if let Some(path) = self.local_path(&attachment) {
                self.wanted_downloads.pop_front();
                let total = chunk_count(attachment.size);
                self.update_view_progress(
                    &attachment.id,
                    TransferStatus::Completed,
                    total,
                    total,
                    1.0,
                    Some(path.to_string_lossy().into_owned()),
                );
                effects.push(Effect::Completed {
                    attachment_id: attachment.id,
                    direction: TransferDirection::Download,
                    local_path: path,
                });
                continue;
            }
            let Some(folder) = self.attachment_dir(&attachment.id) else {
                self.wanted_downloads.pop_front();
                continue;
            };
            let part_path = folder.join(DOWNLOAD_PART_FILE);
            let final_path = folder.join(cache_name(&attachment));
            let ledger = self
                .load_sidecar::<DownloadLedger>(&attachment.id, DOWNLOAD_LEDGER_FILE)
                .filter(|saved| {
                    saved.size == attachment.size
                        && part_path.is_file()
                        && saved.count.is_none_or(|c| {
                            c >= 1
                                && c <= chunk_count(limit)
                                && (attachment.size == 0 || c == chunk_count(attachment.size))
                        })
                })
                .unwrap_or_else(|| DownloadLedger {
                    size: attachment.size,
                    count: None,
                    have: ChunkRanges::new(),
                });
            if ledger.have.is_empty() {
                if let Err(err) =
                    create_private_dir(&folder).and_then(|()| create_empty_file(&part_path))
                {
                    self.wanted_downloads.pop_front();
                    let transfer_err = TransferError::Io(err.to_string());
                    self.set_view_failed(&attachment.id, transfer_err.to_string());
                    effects.push(Effect::Failed {
                        attachment_id: Some(attachment.id),
                        error: transfer_err,
                    });
                    continue;
                }
            }
            let total = ledger.count.unwrap_or_else(|| chunk_count(attachment.size));
            let done = ledger.have.covered_within(total);
            let progress = (done as f64 / total as f64).clamp(0.0, 1.0);
            self.update_view_progress(
                &attachment.id,
                TransferStatus::Transferring,
                done,
                total,
                progress,
                None,
            );
            self.active_download = Some(ActiveDownload {
                attachment,
                part_path,
                final_path,
                ledger,
                asked: BTreeSet::new(),
                unsaved_chunks: 0,
                last_saved_ms: now,
                deadline_ms: now.saturating_add(self.ack_timeout_ms),
            });
            self.fill_download_window(now, effects);
            return;
        }
    }

    fn fill_download_window(&mut self, now: u64, effects: &mut Vec<Effect>) {
        let Some(active) = self.active_download.as_mut() else {
            return;
        };
        let count = active.ledger.count.unwrap_or(1);
        while active.asked.len() < DOWNLOAD_WINDOW {
            let Some(index) = active.ledger.have.first_missing(count, &active.asked) else {
                break;
            };
            active.asked.insert(index);
            active.deadline_ms = now.saturating_add(self.ack_timeout_ms);
            effects.push(Effect::Send(Envelope::Download(Download {
                attachment_id: active.attachment.id.clone(),
                index,
            })));
        }
    }

    fn on_chunk(&mut self, chunk: Chunk, now: u64, effects: &mut Vec<Effect>) {
        let Some(active) = self.active_download.as_mut() else {
            return;
        };
        if active.attachment.id != chunk.attachment_id {
            return;
        }
        active.asked.remove(&chunk.index);
        let bytes = match validate_chunk(
            &chunk,
            active.attachment.size,
            active.ledger.count,
            self.media_max_bytes,
        ) {
            Ok(bytes) => bytes,
            Err(err) => {
                self.fail_active_download(err, now, effects);
                return;
            }
        };
        let Some(offset) = chunk.index.checked_mul(CHUNK_BYTES as u64) else {
            self.fail_active_download(
                TransferError::ChunkIndexOutOfRange {
                    index: chunk.index,
                    count: chunk.count,
                },
                now,
                effects,
            );
            return;
        };
        if let Err(err) = write_at_offset(&active.part_path, offset, &bytes) {
            self.fail_active_download(TransferError::Io(err.to_string()), now, effects);
            return;
        }
        active.ledger.count = Some(chunk.count);
        active.ledger.have.insert(chunk.index);
        let done = active.ledger.have.covered_within(chunk.count);
        let progress = (done as f64 / chunk.count as f64).clamp(0.0, 1.0);
        if done < chunk.count {
            active.unsaved_chunks += 1;
            active.deadline_ms = now.saturating_add(self.ack_timeout_ms);
            let should_persist = active.unsaved_chunks >= LEDGER_EVERY
                || now.saturating_sub(active.last_saved_ms) >= LEDGER_INTERVAL_MS;
            let id = active.attachment.id.clone();
            if should_persist {
                if let Err(err) = active.checkpoint() {
                    self.active_download = None;
                    self.finish_failed_download(
                        id,
                        TransferError::Io(err.to_string()),
                        now,
                        effects,
                    );
                    return;
                }
                active.unsaved_chunks = 0;
                active.last_saved_ms = now;
            }
            self.update_view_progress(
                &id,
                TransferStatus::Transferring,
                done,
                chunk.count,
                progress,
                None,
            );
            self.fill_download_window(now, effects);
            return;
        }
        let Some(active) = self.active_download.take() else {
            return;
        };
        let length = match sync_and_len(&active.part_path) {
            Ok(len) => len,
            Err(err) => {
                self.wanted_downloads.pop_front();
                let transfer_err = TransferError::Io(err.to_string());
                self.set_view_failed(&active.attachment.id, transfer_err.to_string());
                effects.push(Effect::Failed {
                    attachment_id: Some(active.attachment.id),
                    error: transfer_err,
                });
                self.pump_downloads(now, effects);
                return;
            }
        };
        let limit = self.media_max_bytes.min(MAX_COUNTER);
        if length > limit || (active.attachment.size > 0 && length != active.attachment.size) {
            self.discard_download_files(&active.attachment.id);
            self.wanted_downloads.pop_front();
            let err = if length > limit {
                TransferError::TooLarge {
                    name: active.attachment.name.clone(),
                    size: length,
                    limit,
                }
            } else {
                TransferError::SizeMismatch {
                    expected: active.attachment.size,
                    actual: length,
                }
            };
            self.set_view_failed(&active.attachment.id, err.localized(self.locale));
            effects.push(Effect::Failed {
                attachment_id: Some(active.attachment.id),
                error: err,
            });
            self.pump_downloads(now, effects);
            return;
        }
        if let Err(err) = atomic_replace(&active.part_path, &active.final_path) {
            self.wanted_downloads.pop_front();
            let transfer_err = TransferError::Io(err.to_string());
            self.set_view_failed(&active.attachment.id, transfer_err.to_string());
            effects.push(Effect::Failed {
                attachment_id: Some(active.attachment.id),
                error: transfer_err,
            });
            self.pump_downloads(now, effects);
            return;
        }
        self.discard_sidecar(&active.attachment.id, DOWNLOAD_LEDGER_FILE);
        self.wanted_downloads.pop_front();
        self.update_view_progress(
            &active.attachment.id,
            TransferStatus::Completed,
            chunk.count,
            chunk.count,
            1.0,
            Some(active.final_path.to_string_lossy().into_owned()),
        );
        effects.push(Effect::Completed {
            attachment_id: active.attachment.id,
            direction: TransferDirection::Download,
            local_path: active.final_path,
        });
        self.pump_downloads(now, effects);
    }

    fn fail_active_download(&mut self, error: TransferError, now: u64, effects: &mut Vec<Effect>) {
        let Some(active) = self.active_download.take() else {
            return;
        };
        self.discard_download_files(&active.attachment.id);
        self.finish_failed_download(active.attachment.id, error, now, effects);
    }

    fn finish_failed_download(
        &mut self,
        id: String,
        error: TransferError,
        now: u64,
        effects: &mut Vec<Effect>,
    ) {
        self.wanted_downloads.pop_front();
        self.set_view_failed(&id, error.localized(self.locale));
        effects.push(Effect::Failed {
            attachment_id: Some(id),
            error,
        });
        self.pump_downloads(now, effects);
    }

    fn pause_active_download(&mut self, now: u64, effects: &mut Vec<Effect>) {
        let Some(active) = self.active_download.take() else {
            return;
        };
        if let Err(err) = active.checkpoint() {
            self.finish_failed_download(
                active.attachment.id,
                TransferError::Io(err.to_string()),
                now,
                effects,
            );
            return;
        }
        let total = active
            .ledger
            .count
            .unwrap_or_else(|| chunk_count(active.attachment.size));
        let done = active.ledger.have.covered_within(total);
        let progress = (done as f64 / total as f64).clamp(0.0, 1.0);
        self.update_view_progress(
            &active.attachment.id,
            TransferStatus::Paused,
            done,
            total,
            progress,
            None,
        );
    }

    fn on_error(&mut self, err: AttachmentError, now: u64, effects: &mut Vec<Effect>) {
        if self
            .active_upload
            .as_ref()
            .is_some_and(|u| u.attachment.id == err.attachment_id)
        {
            if err.code == HASH_MISMATCH_CODE {
                let can_restart = self.active_upload.as_ref().is_some_and(|u| {
                    matches!(
                        u.phase,
                        UploadPhase::Sending {
                            sha256: Some(_),
                            restarted: false,
                        }
                    )
                });
                if can_restart {
                    let path = self.active_upload.as_ref().map(|u| u.path.clone());
                    if let Some(Ok(fresh_sha)) = path.as_deref().map(sha256_file) {
                        let Some(active) = self.active_upload.as_mut() else {
                            return;
                        };
                        active.sender.restart();
                        active.phase = UploadPhase::Sending {
                            sha256: Some(fresh_sha.clone()),
                            restarted: true,
                        };
                        active.unsaved_acks = 0;
                        active.last_saved_ms = now;
                        active.deadline_ms = now.saturating_add(self.ack_timeout_ms);
                        let id = active.attachment.id.clone();
                        let size = active.attachment.size;
                        let count = active.sender.count();
                        let path_str = active.path.to_string_lossy().into_owned();
                        self.save_sidecar(
                            &id,
                            UPLOAD_LEDGER_FILE,
                            &UploadLedger {
                                attachment_id: id.clone(),
                                size,
                                sha256: fresh_sha,
                                acked: ChunkRanges::new(),
                            },
                        );
                        self.update_view_progress(
                            &id,
                            TransferStatus::Transferring,
                            0,
                            count,
                            0.0,
                            Some(path_str),
                        );
                        if !self.fill_upload_window(now, effects) {
                            self.pump_uploads(now, effects);
                        }
                        return;
                    }
                }
            }
            let Some(active) = self.active_upload.take() else {
                return;
            };
            self.fail_current_upload_item(
                &active.attachment.id,
                TransferError::Remote {
                    code: err.code,
                    message: err.message,
                },
                effects,
            );
            self.pump_uploads(now, effects);
            return;
        }
        if self
            .active_download
            .as_ref()
            .is_some_and(|d| d.attachment.id == err.attachment_id)
        {
            self.fail_active_download(
                TransferError::Remote {
                    code: err.code,
                    message: err.message,
                },
                now,
                effects,
            );
        }
    }

    fn save_sidecar<T: Serialize>(&self, attachment_id: &str, name: &str, value: &T) {
        let Some(folder) = self.attachment_dir(attachment_id) else {
            return;
        };
        if create_private_dir(&folder).is_err() {
            return;
        }
        let Ok(bytes) = serde_json::to_vec(value) else {
            return;
        };
        let _ = write_atomic(&folder.join(name), &bytes);
    }

    fn load_sidecar<T: for<'de> Deserialize<'de>>(
        &self,
        attachment_id: &str,
        name: &str,
    ) -> Option<T> {
        let path = self.attachment_dir(attachment_id)?.join(name);
        let bytes = fs::read(path).ok()?;
        serde_json::from_slice(&bytes).ok()
    }

    fn discard_sidecar(&self, attachment_id: &str, name: &str) {
        if let Some(folder) = self.attachment_dir(attachment_id) {
            let _ = fs::remove_file(folder.join(name));
            let _ = fs::remove_file(folder.join(format!("{name}.tmp")));
        }
    }

    fn discard_download_files(&self, attachment_id: &str) {
        self.discard_sidecar(attachment_id, DOWNLOAD_PART_FILE);
        self.discard_sidecar(attachment_id, DOWNLOAD_LEDGER_FILE);
    }

    fn upsert_view(&mut self, view: TransferView) {
        if let Some(existing) = self
            .views
            .iter_mut()
            .find(|v| v.attachment_id == view.attachment_id)
        {
            *existing = view;
        } else {
            self.views.push(view);
        }
    }

    fn update_view_progress(
        &mut self,
        id: &str,
        status: TransferStatus,
        done_chunks: u64,
        total_chunks: u64,
        progress: f64,
        local_path: Option<String>,
    ) {
        if let Some(existing) = self.views.iter_mut().find(|v| v.attachment_id == id) {
            existing.status = status;
            existing.done_chunks = done_chunks;
            existing.total_chunks = total_chunks;
            existing.progress = progress;
            if local_path.is_some() {
                existing.local_path = local_path;
            }
        }
    }

    fn set_view_failed(&mut self, id: &str, reason: String) {
        if let Some(existing) = self.views.iter_mut().find(|v| v.attachment_id == id) {
            existing.status = TransferStatus::Failed { reason };
        }
    }
}

fn create_private_dir(path: &Path) -> io::Result<()> {
    fs::create_dir_all(path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

fn write_atomic(dest: &Path, data: &[u8]) -> io::Result<()> {
    let name = dest.file_name().and_then(|n| n.to_str()).unwrap_or("file");
    let tmp = dest.with_file_name(format!("{name}.tmp"));
    let result = write_synced(&tmp, data).and_then(|()| atomic_replace(&tmp, dest));
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result
}

fn create_empty_file(path: &Path) -> io::Result<()> {
    let mut options = OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let file = options.open(path)?;
    file.sync_all()
}

fn read_slice(path: &Path, offset: u64, len: usize) -> io::Result<Vec<u8>> {
    let mut file = File::open(path)?;
    file.seek(SeekFrom::Start(offset))?;
    let mut buf = vec![0u8; len];
    file.read_exact(&mut buf)?;
    Ok(buf)
}

fn write_at_offset(path: &Path, offset: u64, data: &[u8]) -> io::Result<()> {
    let mut options = OpenOptions::new();
    options.write(true).create(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(path)?;
    file.seek(SeekFrom::Start(offset))?;
    file.write_all(data)
}

fn sync_file(path: &Path) -> io::Result<()> {
    OpenOptions::new().write(true).open(path)?.sync_all()
}

fn sync_and_len(path: &Path) -> io::Result<u64> {
    let file = OpenOptions::new().read(true).write(true).open(path)?;
    file.sync_all()?;
    Ok(file.metadata()?.len())
}
