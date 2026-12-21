use crate::{
    commands::Core,
    downloads::{self, now_ms, Downloads},
    notice,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use image::{metadata::Orientation, DynamicImage, ImageDecoder, ImageFormat, ImageReader, Limits};
use serde::Serialize;
use serde_json::Value;
use std::{
    collections::HashMap,
    fs::{self, File, OpenOptions},
    io::{self, Cursor, Read, Write},
    path::{Path, PathBuf},
    sync::Mutex,
};
use tauri::{
    AppHandle, DragDropEvent, Emitter, Manager, State, WebviewWindow, Window, WindowEvent,
};
use tauri_plugin_dialog::{DialogExt, FilePath};
use tauri_plugin_opener::OpenerExt;
use yorozu_core::{
    driver::Command,
    i18n::{self, Arg, Locale},
    model::{valid_id, Attachment},
    transfer::{
        cache_name, cached_path, ensure_extension, extension_mime, safe_name, valid_attachment,
        wire_mime, wire_name, OutgoingFile, DEFAULT_MAX_BYTES, MAX_PER_MESSAGE, MAX_TEXT_UTF16,
    },
};

const MAX_THUMBNAIL_INPUT_BYTES: u64 = 32 * 1024 * 1024;
const MAX_THUMBNAIL_DECODED_BYTES: u64 = 96 * 1024 * 1024;
const MAX_THUMBNAIL_INPUT_EDGE: u32 = 8192;
const THUMBNAIL_EDGE: u32 = 640;
static THUMBNAIL_DECODE: Mutex<()> = Mutex::new(());
const STAGED_DIR_NAME: &str = ".staged";
const COPY_BUF_BYTES: usize = 64 * 1024;
const UNSUPPORTED_MESSAGE: &str = "Attachments are not supported by this host.";

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StagedAttachmentView {
    pub id: String,
    pub name: String,
    pub mime: String,
    pub size: u64,
    pub is_image: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preview_url: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StageBatchResult {
    pub staged: Vec<StagedAttachmentView>,
    pub errors: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentPreview {
    pub local: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data_url: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SaveResult {
    Saved,
    Downloading,
    Cancelled,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct DragPayload {
    #[serde(rename = "type")]
    kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    drop_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    x: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    y: Option<f64>,
}

#[derive(Clone, Debug)]
struct StagedEntry {
    path: PathBuf,
    name: String,
    mime: String,
    size: u64,
}

type PendingSaves = HashMap<String, Vec<(uuid::Uuid, PathBuf)>>;

pub struct AttachmentBridge {
    data_dir: PathBuf,
    locale: Locale,
    staged: Mutex<HashMap<String, StagedEntry>>,
    pending_drop: Mutex<Option<(String, Vec<PathBuf>)>>,
    pending_saves: Mutex<PendingSaves>,
    downloads: Downloads,
}

impl AttachmentBridge {
    pub fn new(data_dir: PathBuf) -> Self {
        Self::with_locale(data_dir, Locale::system())
    }

    pub fn with_locale(data_dir: PathBuf, locale: Locale) -> Self {
        let staged_root = data_dir.join("attachments").join(STAGED_DIR_NAME);
        let _ = fs::remove_dir_all(&staged_root);
        let downloads = Downloads::new(&data_dir);
        Self {
            data_dir,
            locale,
            staged: Mutex::new(HashMap::new()),
            pending_drop: Mutex::new(None),
            pending_saves: Mutex::new(HashMap::new()),
            downloads,
        }
    }

    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    pub fn downloads(&self) -> &Downloads {
        &self.downloads
    }

    fn staged_root(&self) -> PathBuf {
        self.data_dir.join("attachments").join(STAGED_DIR_NAME)
    }

    pub fn record_drop(&self, paths: Vec<PathBuf>) -> String {
        let drop_id = uuid::Uuid::new_v4().to_string();
        let mut guard = self.pending_drop.lock().unwrap_or_else(|e| e.into_inner());
        *guard = Some((drop_id.clone(), paths));
        drop_id
    }

    pub fn take_drop(&self, drop_id: &str) -> Option<Vec<PathBuf>> {
        let mut guard = self.pending_drop.lock().unwrap_or_else(|e| e.into_inner());
        match guard.as_ref() {
            Some((id, _)) if id == drop_id => guard.take().map(|(_, paths)| paths),
            _ => None,
        }
    }

    fn queue_save(&self, attachment_id: String, dest: PathBuf) -> uuid::Uuid {
        let request = uuid::Uuid::new_v4();
        let mut guard = self.pending_saves.lock().unwrap_or_else(|e| e.into_inner());
        guard
            .entry(attachment_id)
            .or_default()
            .push((request, dest));
        request
    }

    fn queue_current_save(
        &self,
        generation: u64,
        attachment_id: String,
        dest: PathBuf,
    ) -> Option<uuid::Uuid> {
        self.downloads
            .when_current(generation, || self.queue_save(attachment_id, dest))
    }

    fn save_local_copy(
        &self,
        generation: u64,
        snapshot: Option<&Value>,
        attachment_id: &str,
        local: &Path,
        target: &Path,
    ) -> io::Result<Option<io::Result<bool>>> {
        if !copy_current(&self.downloads, generation, local, target)? {
            return Ok(None);
        }
        Ok(Some(self.downloads.record_saved_as(
            generation,
            snapshot,
            attachment_id,
            local,
            target,
        )))
    }

    fn take_pending_save(&self, attachment_id: &str) -> Vec<(uuid::Uuid, PathBuf)> {
        let mut guard = self.pending_saves.lock().unwrap_or_else(|e| e.into_inner());
        guard.remove(attachment_id).unwrap_or_default()
    }

    fn remove_save(&self, attachment_id: &str, request: uuid::Uuid) -> Option<PathBuf> {
        let mut guard = self.pending_saves.lock().unwrap_or_else(|e| e.into_inner());
        let saves = guard.get_mut(attachment_id)?;
        let index = saves.iter().position(|(id, _)| *id == request)?;
        let (_, dest) = saves.remove(index);
        if saves.is_empty() {
            guard.remove(attachment_id);
        }
        Some(dest)
    }

    pub fn identified_by(
        self,
        identify: impl Fn() -> Option<String> + Send + Sync + 'static,
    ) -> Self {
        Self {
            downloads: self.downloads.identified_by(identify),
            ..self
        }
    }

    pub fn leave(&self, send: impl FnOnce() -> Result<(), String>) -> Result<(), String> {
        let sent = self.downloads.leave(send);
        self.pending_saves
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        sent
    }

    fn pairing_changed(&self, state: &str) -> io::Result<bool> {
        let changed = self.downloads.pairing_changed(state);
        if state != "Paired" {
            self.clear_all();
        }
        changed
    }

    pub fn clear_all(&self) {
        self.staged
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        *self.pending_drop.lock().unwrap_or_else(|e| e.into_inner()) = None;
        self.pending_saves
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        let _ = fs::remove_dir_all(self.staged_root());
    }

    pub fn stage_paths(
        &self,
        paths: Vec<PathBuf>,
        limit: u64,
        remaining: usize,
    ) -> StageBatchResult {
        let cap = remaining.min(MAX_PER_MESSAGE);
        let mut result = StageBatchResult::default();
        let mut overflowed = false;
        for path in paths {
            if result.staged.len() >= cap {
                overflowed = true;
                break;
            }
            match self.stage_single_path(&path, limit) {
                Ok(view) => result.staged.push(view),
                Err(error) => result.errors.push(error),
            }
        }
        if overflowed {
            result
                .errors
                .push(format_too_many_for(self.locale, MAX_PER_MESSAGE));
        }
        result
    }

    fn stage_single_path(&self, path: &Path, limit: u64) -> Result<StagedAttachmentView, String> {
        let raw_name = path
            .file_name()
            .and_then(|n| n.to_str())
            .filter(|n| !n.trim().is_empty())
            .unwrap_or("file");
        let name = wire_name(raw_name);
        let meta = fs::metadata(path).map_err(|_| format_unreadable_for(self.locale, &name))?;
        if !meta.is_file() {
            return Err(format_unreadable_for(self.locale, &name));
        }
        let meta_size = meta.len();
        if meta_size > limit {
            return Err(format_too_large_for(self.locale, &name, meta_size, limit));
        }

        let id = uuid::Uuid::new_v4().to_string();
        let folder = self.staged_root().join(&id);
        create_private_dir(&folder).map_err(|_| format_unreadable_for(self.locale, &name))?;
        let tmp = folder.join(format!("{}.tmp", safe_name(&name)));

        let copy_result = copy_bounded(path, &tmp, limit);
        let (size, head) = match copy_result {
            Ok(info) => info,
            Err(CopyError::TooLarge(actual)) => {
                let _ = fs::remove_dir_all(&folder);
                return Err(format_too_large_for(self.locale, &name, actual, limit));
            }
            Err(CopyError::Io) => {
                let _ = fs::remove_dir_all(&folder);
                return Err(format_unreadable_for(self.locale, &name));
            }
        };
        let mime = detect_mime(&name, None, &head);
        let name = ensure_extension(&name, &mime);
        let dest = folder.join(safe_name(&name));
        if replace_file(&tmp, &dest).is_err() {
            let _ = fs::remove_dir_all(&folder);
            return Err(format_unreadable_for(self.locale, &name));
        }

        let is_image = is_image_mime(&mime);
        let preview_url = build_preview_url(&dest, &mime, size);
        let entry = StagedEntry {
            path: dest,
            name: name.clone(),
            mime: mime.clone(),
            size,
        };
        self.staged
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(id.clone(), entry);
        Ok(StagedAttachmentView {
            id,
            name,
            mime,
            size,
            is_image,
            preview_url,
        })
    }

    pub fn stage_bytes(
        &self,
        raw_name: &str,
        raw_mime: &str,
        data_base64: &str,
        limit: u64,
    ) -> Result<StagedAttachmentView, String> {
        let initial_name = wire_name(raw_name);
        let approx_bytes = (data_base64.len() as u64 / 4).saturating_mul(3);
        if approx_bytes > limit.saturating_add(3) {
            return Err(format_too_large_for(
                self.locale,
                &initial_name,
                approx_bytes,
                limit,
            ));
        }
        let bytes = STANDARD
            .decode(data_base64)
            .map_err(|_| format_unreadable_for(self.locale, &initial_name))?;
        let size = u64::try_from(bytes.len()).unwrap_or(u64::MAX);
        if size > limit {
            return Err(format_too_large_for(
                self.locale,
                &initial_name,
                size,
                limit,
            ));
        }

        let head_len = bytes.len().min(16);
        let mime = detect_mime(&initial_name, Some(raw_mime), &bytes[..head_len]);
        let name = ensure_extension(&initial_name, &mime);
        let id = uuid::Uuid::new_v4().to_string();
        let folder = self.staged_root().join(&id);
        create_private_dir(&folder).map_err(|_| format_unreadable_for(self.locale, &name))?;
        let dest = folder.join(safe_name(&name));
        let tmp = folder.join(format!("{}.tmp", safe_name(&name)));

        if write_private_file(&tmp, &bytes)
            .and_then(|()| replace_file(&tmp, &dest))
            .is_err()
        {
            let _ = fs::remove_dir_all(&folder);
            return Err(format_unreadable_for(self.locale, &name));
        }

        let is_image = is_image_mime(&mime);
        let preview_url = build_preview_url(&dest, &mime, size);
        let entry = StagedEntry {
            path: dest,
            name: name.clone(),
            mime: mime.clone(),
            size,
        };
        self.staged
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(id.clone(), entry);
        Ok(StagedAttachmentView {
            id,
            name,
            mime,
            size,
            is_image,
            preview_url,
        })
    }

    pub fn discard_staged(&self, id: &str) {
        if !valid_id(id) {
            return;
        }
        self.staged
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(id);
        let _ = fs::remove_dir_all(self.staged_root().join(id));
    }

    pub fn load_staged_files(
        &self,
        ids: &[String],
        limit: u64,
    ) -> Result<Vec<OutgoingFile>, String> {
        if ids.len() > MAX_PER_MESSAGE {
            return Err(format_too_many_for(self.locale, MAX_PER_MESSAGE));
        }
        let entries: Vec<StagedEntry> = {
            let guard = self.staged.lock().unwrap_or_else(|e| e.into_inner());
            let mut out = Vec::with_capacity(ids.len());
            for id in ids {
                if !valid_id(id) {
                    return Err(i18n::lookup(self.locale, "Invalid attachment identifier.").into());
                }
                let entry = guard.get(id).cloned().ok_or_else(|| {
                    i18n::lookup(self.locale, "The file is no longer on this device.").to_owned()
                })?;
                if entry.size > limit {
                    return Err(format_too_large_for(
                        self.locale,
                        &entry.name,
                        entry.size,
                        limit,
                    ));
                }
                out.push(entry);
            }
            out
        };

        let mut files = Vec::with_capacity(entries.len());
        for entry in entries {
            let bytes = read_bounded(&entry.path, limit).map_err(|err| match err {
                CopyError::TooLarge(actual) => {
                    format_too_large_for(self.locale, &entry.name, actual, limit)
                }
                CopyError::Io => format_unreadable_for(self.locale, &entry.name),
            })?;
            files.push(OutgoingFile {
                name: entry.name,
                mime: entry.mime,
                bytes,
            });
        }
        Ok(files)
    }

    pub fn remove_staged_batch(&self, ids: &[String]) {
        for id in ids {
            self.discard_staged(id);
        }
    }
}

pub fn local_attachment_path(data_dir: &Path, attachment: &Attachment) -> Option<PathBuf> {
    if !valid_attachment(attachment) {
        return None;
    }
    let path = cached_path(
        &data_dir.join("attachments").join(&attachment.id),
        attachment,
    );
    let meta = fs::metadata(&path).ok()?;
    if !meta.is_file() {
        return None;
    }
    if attachment.size > 0 && meta.len() != attachment.size {
        return None;
    }
    Some(path)
}

pub fn resolve_local(data_dir: &Path, attachment: &Attachment) -> Result<PathBuf, String> {
    if !valid_attachment(attachment) {
        return Err(i18n::t("Invalid attachment.").into());
    }
    let missing = || i18n::t("The file is no longer on this device.").to_owned();
    let path = local_attachment_path(data_dir, attachment).ok_or_else(missing)?;
    let folder = fs::canonicalize(data_dir.join("attachments"))
        .map(|root| root.join(&attachment.id))
        .map_err(|_| missing())?;
    let real = fs::canonicalize(&path).map_err(|_| missing())?;
    if real.parent() != Some(folder.as_path()) || !real.is_file() {
        return Err(missing());
    }
    Ok(real)
}

const WINDOWS_DRAG_MAX_PATH: usize = 255;

fn shell_safe_component(name: &str) -> bool {
    let stem = name.split('.').next().unwrap_or(name).trim_end_matches(' ');
    let upper = stem.to_ascii_uppercase();
    let numbered = upper.len() == 4
        && (upper.starts_with("COM") || upper.starts_with("LPT"))
        && upper.as_bytes()[3].is_ascii_digit();
    let device =
        numbered || ["CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$"].contains(&upper.as_str());
    !device
        && name.encode_utf16().count() <= WINDOWS_DRAG_MAX_PATH
        && !name.ends_with(['.', ' '])
        && !name
            .chars()
            .any(|c| (c as u32) < 32 || r#"<>:"/\|?*"#.contains(c))
}

pub fn validate_windows_drag_path(path: &Path) -> Result<PathBuf, String> {
    let canonical = fs::canonicalize(path)
        .map_err(|_| i18n::t("Couldn’t start dragging the file.").to_owned())?;
    windows_drag_shape(&canonical)
}

fn windows_drag_shape(path: &Path) -> Result<PathBuf, String> {
    let unusable = || i18n::t("Couldn’t start dragging the file.").to_owned();
    let text = path.to_str().ok_or_else(unusable)?;
    let plain = match text.strip_prefix(r"\\?\") {
        Some(rest) => {
            let drive = rest.as_bytes();
            let local = drive.len() > 3
                && drive[0].is_ascii_alphabetic()
                && drive[1] == b':'
                && drive[2] == b'\\';
            if !local {
                return Err(unusable());
            }
            rest
        }
        None => text,
    };
    if plain.starts_with(r"\\") || plain.starts_with("//") {
        return Err(unusable());
    }
    if plain.encode_utf16().count() > WINDOWS_DRAG_MAX_PATH {
        return Err(unusable());
    }
    let plain = PathBuf::from(plain);
    let safe = plain.components().all(|part| match part {
        std::path::Component::Normal(name) => name.to_str().is_some_and(shell_safe_component),
        std::path::Component::Prefix(_) | std::path::Component::RootDir => true,
        _ => false,
    });
    if !safe || !plain.is_file() {
        return Err(unusable());
    }
    Ok(plain)
}

fn native_shell_path(path: PathBuf) -> Result<PathBuf, String> {
    if cfg!(windows) {
        validate_windows_drag_path(&path)
    } else {
        Ok(path)
    }
}

const DRAG_ICON_EDGE: u32 = 96;

fn drag_icon(path: &Path, mime: &str, size: u64) -> Option<Vec<u8>> {
    let picture = if is_image_mime(mime) {
        drag_picture(path, size)
    } else {
        None
    };
    let icon = picture.unwrap_or_else(|| {
        let edge = DRAG_ICON_EDGE / 2;
        DynamicImage::ImageRgba8(image::RgbaImage::from_fn(edge, edge, |x, y| {
            let border = x < 2 || y < 2 || x >= edge - 2 || y >= edge - 2;
            if border {
                image::Rgba([96, 96, 104, 255])
            } else {
                image::Rgba([244, 244, 246, 235])
            }
        }))
    });
    let mut png = Cursor::new(Vec::new());
    icon.write_to(&mut png, ImageFormat::Png).ok()?;
    Some(png.into_inner()).filter(|bytes| !bytes.is_empty())
}

fn drag_picture(path: &Path, size: u64) -> Option<DynamicImage> {
    if size > MAX_THUMBNAIL_INPUT_BYTES {
        return None;
    }
    let _permit = THUMBNAIL_DECODE.lock().ok()?;
    let bytes = read_bounded(path, MAX_THUMBNAIL_INPUT_BYTES).ok()?;
    let format = image::guess_format(&bytes).ok()?;
    if !matches!(
        format,
        ImageFormat::Png
            | ImageFormat::Jpeg
            | ImageFormat::Gif
            | ImageFormat::WebP
            | ImageFormat::Bmp
    ) {
        return None;
    }
    let picture = raster_thumbnail(&bytes, format)?;
    Some(DynamicImage::ImageRgba8(
        picture
            .thumbnail(DRAG_ICON_EDGE, DRAG_ICON_EDGE)
            .into_rgba8(),
    ))
}

pub fn is_attachment_file_inside(data_dir: &Path, attachment_id: &str, path: &Path) -> bool {
    if !valid_id(attachment_id) {
        return false;
    }
    let expected_dir = data_dir.join("attachments").join(attachment_id);
    path.parent() == Some(expected_dir.as_path()) && path.is_file()
}

pub fn format_bytes(bytes: u64) -> String {
    const KB: f64 = 1024.0;
    const MB: f64 = 1024.0 * 1024.0;
    const GB: f64 = 1024.0 * 1024.0 * 1024.0;
    let value = bytes as f64;
    if bytes < 1024 {
        format!("{bytes} B")
    } else if value < MB {
        format!("{} KB", format_unit(value / KB))
    } else if value < GB {
        format!("{} MB", format_unit(value / MB))
    } else {
        format!("{} GB", format_unit(value / GB))
    }
}

fn format_unit(value: f64) -> String {
    let rounded = (value * 10.0).round() / 10.0;
    if (rounded.fract()).abs() < f64::EPSILON {
        format!("{}", rounded as u64)
    } else {
        format!("{rounded:.1}")
    }
}

pub fn format_too_large_for(locale: Locale, name: &str, size: u64, limit: u64) -> String {
    let size_text = format_bytes(size);
    let limit_text = format_bytes(limit);
    i18n::format(
        locale,
        "“%@” is %@. Yorozu sends files up to %@.",
        &[
            Arg::from(name),
            Arg::from(&size_text),
            Arg::from(&limit_text),
        ],
    )
}

pub fn format_too_large(name: &str, size: u64, limit: u64) -> String {
    format_too_large_for(Locale::system(), name, size, limit)
}

pub fn format_unreadable_for(locale: Locale, name: &str) -> String {
    i18n::format(locale, "Couldn’t read “%@”.", &[Arg::from(name)])
}

pub fn format_too_many_for(locale: Locale, limit: usize) -> String {
    i18n::format(
        locale,
        "A message can carry up to %lld attachments.",
        &[Arg::from(limit)],
    )
}

pub fn format_too_many(limit: usize) -> String {
    format_too_many_for(Locale::system(), limit)
}

pub fn is_image_mime(mime: &str) -> bool {
    mime.trim().to_ascii_lowercase().starts_with("image/")
}

fn sniff_image_mime(head: &[u8]) -> Option<&'static str> {
    if head.len() >= 8 && head[..8] == [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A] {
        return Some("image/png");
    }
    if head.len() >= 3 && head[..3] == [0xFF, 0xD8, 0xFF] {
        return Some("image/jpeg");
    }
    if head.len() >= 6 && (&head[..6] == b"GIF87a" || &head[..6] == b"GIF89a") {
        return Some("image/gif");
    }
    if head.len() >= 12 && &head[..4] == b"RIFF" && &head[8..12] == b"WEBP" {
        return Some("image/webp");
    }
    if head.len() >= 2 && &head[..2] == b"BM" {
        return Some("image/bmp");
    }
    if head.len() >= 4 && (&head[..4] == b"II*\0" || &head[..4] == b"MM\0*") {
        return Some("image/tiff");
    }
    None
}

fn detect_mime(name: &str, hint: Option<&str>, head: &[u8]) -> String {
    let known = extension_mime(name);
    let sniff = match known {
        Some(mime) => mime.starts_with("image/"),
        None => Path::new(name).extension().is_none(),
    };
    if sniff {
        if let Some(sniffed) = sniff_image_mime(head) {
            return sniffed.to_owned();
        }
    }
    wire_mime(known.or(hint).unwrap_or_default())
}

fn build_preview_url(path: &Path, mime: &str, size: u64) -> Option<String> {
    let mime = mime.trim().to_ascii_lowercase();
    let format = match mime.as_str() {
        "image/png" => ImageFormat::Png,
        "image/jpeg" | "image/jpg" => ImageFormat::Jpeg,
        "image/gif" => ImageFormat::Gif,
        "image/webp" => ImageFormat::WebP,
        "image/bmp" => ImageFormat::Bmp,
        "image/avif" => ImageFormat::Avif,
        _ => return None,
    };
    if size > MAX_THUMBNAIL_INPUT_BYTES {
        return None;
    }
    let _permit = THUMBNAIL_DECODE.lock().ok()?;
    let bytes = read_bounded(path, MAX_THUMBNAIL_INPUT_BYTES).ok()?;
    if image::guess_format(&bytes).ok()? != format {
        return None;
    }
    let preview = if format == ImageFormat::Avif {
        avif_thumbnail(&bytes, MAX_THUMBNAIL_DECODED_BYTES as usize)?
    } else {
        raster_thumbnail(&bytes, format)?
    };
    let mut png = Cursor::new(Vec::new());
    preview.write_to(&mut png, ImageFormat::Png).ok()?;
    Some(format!(
        "data:image/png;base64,{}",
        STANDARD.encode(png.into_inner())
    ))
}

fn thumbnail(source: DynamicImage) -> DynamicImage {
    let thumbnail = if source.width().max(source.height()) > THUMBNAIL_EDGE {
        source.thumbnail(THUMBNAIL_EDGE, THUMBNAIL_EDGE)
    } else {
        source
    };
    DynamicImage::ImageRgba8(thumbnail.into_rgba8())
}

fn raster_thumbnail(bytes: &[u8], format: ImageFormat) -> Option<DynamicImage> {
    let mut limits = Limits::default();
    limits.max_image_width = Some(MAX_THUMBNAIL_INPUT_EDGE);
    limits.max_image_height = Some(MAX_THUMBNAIL_INPUT_EDGE);
    limits.max_alloc = Some(MAX_THUMBNAIL_DECODED_BYTES);
    let mut reader = ImageReader::with_format(Cursor::new(bytes), format);
    reader.limits(limits.clone());
    let mut decoder = reader.into_decoder().ok()?;
    let (width, height) = decoder.dimensions();
    limits.check_dimensions(width, height).ok()?;
    limits.reserve(decoder.total_bytes()).ok()?;
    decoder.set_limits(limits).ok()?;
    let orientation = decoder.orientation().ok()?;
    let mut preview = thumbnail(DynamicImage::from_decoder(decoder).ok()?);
    preview.apply_orientation(orientation);
    Some(preview)
}

fn avif_thumbnail(bytes: &[u8], budget: usize) -> Option<DynamicImage> {
    use avif_rust::NativePropertyRecord;

    let pixels = budget / 24;
    let limits = avif_rust::NativeDecodeLimits::new(
        MAX_THUMBNAIL_INPUT_BYTES as usize,
        MAX_THUMBNAIL_INPUT_EDGE as usize,
        MAX_THUMBNAIL_INPUT_EDGE as usize,
        pixels,
        pixels * 2,
        1024 * 1024,
        256 * 1024,
        64,
        128,
        0,
        0,
        1,
    )
    .with_max_live_allocation_bytes(budget)
    .ok()?;
    let decoded = avif_rust::decode_frame_bytes_strict_with_limits(bytes, &limits).ok()?;
    if decoded.information().info().clean_aperture.is_some() {
        return None;
    }
    let rgba = decoded.frame().to_rgba8().ok()?;
    let image = image::RgbaImage::from_raw(
        rgba.width.try_into().ok()?,
        rgba.height.try_into().ok()?,
        rgba.rgba,
    )?;
    let mut preview = thumbnail(DynamicImage::ImageRgba8(image));
    for property in decoded.information().ordered_primary_properties() {
        let orientation = match property {
            NativePropertyRecord::Rotation(rotation) => match rotation.angle {
                0 => continue,
                1 => Orientation::Rotate270,
                2 => Orientation::Rotate180,
                3 => Orientation::Rotate90,
                _ => return None,
            },
            NativePropertyRecord::Mirror(mirror) => match mirror.axis {
                0 => Orientation::FlipVertical,
                1 => Orientation::FlipHorizontal,
                _ => return None,
            },
            _ => continue,
        };
        preview.apply_orientation(orientation);
    }
    Some(preview)
}

enum CopyError {
    TooLarge(u64),
    Io,
}

fn copy_bounded(src: &Path, dest: &Path, limit: u64) -> Result<(u64, Vec<u8>), CopyError> {
    let mut input = File::open(src).map_err(|_| CopyError::Io)?;
    let mut output = open_private_write(dest).map_err(|_| CopyError::Io)?;
    let mut buf = vec![0u8; COPY_BUF_BYTES];
    let mut head = Vec::with_capacity(16);
    let mut total = 0u64;
    loop {
        let n = input.read(&mut buf).map_err(|_| CopyError::Io)?;
        if n == 0 {
            break;
        }
        total = total.saturating_add(n as u64);
        if total > limit {
            return Err(CopyError::TooLarge(total));
        }
        if head.len() < 16 {
            let take = (16 - head.len()).min(n);
            head.extend_from_slice(&buf[..take]);
        }
        output.write_all(&buf[..n]).map_err(|_| CopyError::Io)?;
    }
    output.sync_all().map_err(|_| CopyError::Io)?;
    Ok((total, head))
}

fn read_bounded(path: &Path, limit: u64) -> Result<Vec<u8>, CopyError> {
    let mut file = File::open(path).map_err(|_| CopyError::Io)?;
    let mut out = Vec::new();
    let mut buf = vec![0u8; COPY_BUF_BYTES];
    loop {
        let n = file.read(&mut buf).map_err(|_| CopyError::Io)?;
        if n == 0 {
            break;
        }
        let next = (out.len() as u64).saturating_add(n as u64);
        if next > limit {
            return Err(CopyError::TooLarge(next));
        }
        out.extend_from_slice(&buf[..n]);
    }
    Ok(out)
}

fn same_file(src: &Path, dest: &Path) -> bool {
    matches!(
        (fs::canonicalize(src), fs::canonicalize(dest)),
        (Ok(c_src), Ok(c_dest)) if c_src == c_dest
    )
}

fn staged_copy(mut input: File, dest: &Path) -> io::Result<tempfile::NamedTempFile> {
    let parent = dest
        .parent()
        .ok_or_else(|| io::Error::other("Missing destination directory"))?;
    let mut output = tempfile::NamedTempFile::new_in(parent)?;
    io::copy(&mut input, &mut output)?;
    output.as_file().sync_all()?;
    Ok(output)
}

pub fn copy_to_destination(src: &Path, dest: &Path) -> io::Result<()> {
    if !same_file(src, dest) {
        staged_copy(File::open(src)?, dest)?.persist(dest)?;
    }
    Ok(())
}

fn copy_current(
    downloads: &Downloads,
    generation: u64,
    src: &Path,
    dest: &Path,
) -> io::Result<bool> {
    if same_file(src, dest) {
        return Ok(downloads.when_current(generation, || ()).is_some());
    }
    match downloads.when_current(generation, || File::open(src)) {
        Some(input) => publish_current(downloads, generation, input?, dest),
        None => Ok(false),
    }
}

fn publish_current(
    downloads: &Downloads,
    generation: u64,
    input: File,
    dest: &Path,
) -> io::Result<bool> {
    let output = staged_copy(input, dest)?;
    match downloads.when_current(generation, || output.persist(dest)) {
        Some(persisted) => persisted.map(|_| true).map_err(io::Error::from),
        None => Ok(false),
    }
}

fn copy_completed_saves(
    downloads: &Downloads,
    generation: u64,
    src: &Path,
    saves: Vec<(uuid::Uuid, PathBuf)>,
    mut report_error: impl FnMut(io::Error),
) -> Option<PathBuf> {
    let mut saved = None;
    for (_, dest) in saves {
        match copy_current(downloads, generation, src, &dest) {
            Ok(true) => saved = Some(dest),
            Ok(false) => {}
            Err(err) => report_error(err),
        }
    }
    saved
}

fn snapshot_value(app: &AppHandle) -> Option<Value> {
    let core = app.try_state::<Core>()?;
    let handle = core.0.as_ref()?;
    serde_json::to_value(handle.snapshot()).ok()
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

fn open_private_write(path: &Path) -> io::Result<File> {
    let mut options = OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path)
}

fn replace_file(from: &Path, to: &Path) -> io::Result<()> {
    #[cfg(windows)]
    if to.exists() {
        let _ = fs::remove_file(to);
    }
    fs::rename(from, to)
}

fn write_private_file(path: &Path, data: &[u8]) -> io::Result<()> {
    let mut file = open_private_write(path)?;
    file.write_all(data)?;
    file.sync_all()
}

fn host_limits(core: &Core) -> Result<(bool, u64), String> {
    let handle = core
        .0
        .as_ref()
        .ok_or_else(|| i18n::t("connection driver unavailable").to_owned())?;
    let snapshot = handle.snapshot();
    Ok((
        snapshot.attachments_available.unwrap_or(true),
        snapshot.media_max_bytes.unwrap_or(DEFAULT_MAX_BYTES),
    ))
}

pub fn handle_window_event(window: &Window, event: &WindowEvent) {
    if window.label() != "main" {
        return;
    }
    let WindowEvent::DragDrop(drop_event) = event else {
        return;
    };
    let payload = match drop_event {
        DragDropEvent::Enter { position, .. } => DragPayload {
            kind: "enter",
            drop_id: None,
            x: Some(position.x),
            y: Some(position.y),
        },
        DragDropEvent::Over { position } => DragPayload {
            kind: "over",
            drop_id: None,
            x: Some(position.x),
            y: Some(position.y),
        },
        DragDropEvent::Leave => DragPayload {
            kind: "leave",
            drop_id: None,
            x: None,
            y: None,
        },
        DragDropEvent::Drop { paths, position } => {
            let drop_id = window
                .try_state::<AttachmentBridge>()
                .map(|bridge| bridge.record_drop(paths.clone()));
            DragPayload {
                kind: "drop",
                drop_id,
                x: Some(position.x),
                y: Some(position.y),
            }
        }
        _ => return,
    };
    let _ = window.emit("attachments-drag", payload);
}

pub fn handle_chat_notification(app: &AppHandle, value: &Value) {
    let Some(ev) = value.get("ev").and_then(Value::as_str) else {
        return;
    };
    let Some(bridge) = app.try_state::<AttachmentBridge>() else {
        return;
    };
    match ev {
        "transfer_done" => {
            if value.get("direction").and_then(Value::as_str) != Some("download") {
                return;
            }
            let Some(attachment_id) = value.get("attachmentId").and_then(Value::as_str) else {
                return;
            };
            let Some(src_str) = value.get("path").and_then(Value::as_str) else {
                return;
            };
            let saves = bridge.take_pending_save(attachment_id);
            let generation = bridge.downloads().generation();
            if !bridge.downloads().accepts(generation, attachment_id) {
                bridge.downloads().forget_pending(attachment_id);
                return;
            }
            let src = PathBuf::from(src_str);
            if !is_attachment_file_inside(bridge.data_dir(), attachment_id, &src) {
                if !saves.is_empty() {
                    notice::show(app, i18n::t("Couldn’t save attachment."));
                }
                return;
            }
            let app = app.clone();
            let attachment_id = attachment_id.to_owned();
            let at = now_ms();
            tauri::async_runtime::spawn_blocking(move || {
                let Some(bridge) = app.try_state::<AttachmentBridge>() else {
                    return;
                };
                let report = |err: io::Error| {
                    let detail = err.to_string();
                    notice::show(
                        &app,
                        &i18n::t_fmt("Couldn’t save attachment: %@", &[Arg::from(&detail)]),
                    );
                };
                let downloads = bridge.downloads();
                let saved = copy_completed_saves(downloads, generation, &src, saves, report);
                let snapshot = snapshot_value(&app);
                let recorded = bridge.downloads().record_completed(
                    generation,
                    snapshot.as_ref(),
                    &attachment_id,
                    &src,
                    saved.as_deref(),
                    at,
                );
                report_recorded(&app, recorded);
            });
        }
        "transfer_failed" => {
            if let Some(attachment_id) = value.get("attachmentId").and_then(Value::as_str) {
                let _ = bridge.take_pending_save(attachment_id);
                bridge.downloads().forget_pending(attachment_id);
            }
        }
        _ => {}
    }
}

fn report_recorded(app: &AppHandle, recorded: io::Result<bool>) {
    match recorded {
        Ok(true) => {
            let _ = app.emit("downloads-changed", ());
        }
        Ok(false) => {}
        Err(err) => notice::show(app, &downloads::failure(err)),
    }
}

pub fn handle_pairing_notification(app: &AppHandle, state: &str) {
    let Some(bridge) = app.try_state::<AttachmentBridge>() else {
        return;
    };
    match bridge.pairing_changed(state) {
        Ok(true) => {
            let _ = app.emit("downloads-changed", ());
        }
        Ok(false) => {}
        Err(err) => notice::show(app, &downloads::failure(err)),
    }
}

#[tauri::command]
pub async fn pick_attachments(
    app: AppHandle,
    window: WebviewWindow,
    core: State<'_, Core>,
    bridge: State<'_, AttachmentBridge>,
    remaining: usize,
) -> Result<StageBatchResult, String> {
    let (available, limit) = host_limits(&core)?;
    if !available {
        return Err(i18n::t(UNSUPPORTED_MESSAGE).into());
    }
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_parent(&window)
        .pick_files(move |files| {
            let _ = tx.send(files);
        });
    let picked = rx.await;
    let app_handle = app.clone();
    let _ = bridge;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app_handle.state::<AttachmentBridge>();
        stage_dialog_selection(&state, picked, limit, remaining)
    })
    .await
    .map_err(|_| i18n::t("Couldn’t read selected files.").to_owned())?
}

fn stage_dialog_selection(
    bridge: &AttachmentBridge,
    picked: Result<Option<Vec<FilePath>>, tokio::sync::oneshot::error::RecvError>,
    limit: u64,
    remaining: usize,
) -> Result<StageBatchResult, String> {
    let Some(picked) = picked.map_err(|_| i18n::t("Couldn’t read selected files.").to_owned())?
    else {
        return Ok(StageBatchResult::default());
    };
    let mut paths = Vec::with_capacity(picked.len());
    let mut unreadable = false;
    for file in picked {
        match file.into_path() {
            Ok(path) => paths.push(path),
            Err(_) => unreadable = true,
        }
    }
    let mut result = bridge.stage_paths(paths, limit, remaining);
    if unreadable {
        result
            .errors
            .push(i18n::t("Couldn’t read selected files.").to_owned());
    }
    Ok(result)
}

#[tauri::command]
pub async fn stage_dropped_attachments(
    app: AppHandle,
    core: State<'_, Core>,
    bridge: State<'_, AttachmentBridge>,
    drop_id: String,
    remaining: usize,
) -> Result<StageBatchResult, String> {
    let (available, limit) = host_limits(&core)?;
    let paths = bridge.take_drop(&drop_id);
    if !available {
        return Err(i18n::t(UNSUPPORTED_MESSAGE).into());
    }
    let Some(paths) = paths else {
        return Ok(StageBatchResult::default());
    };
    let app_handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let state = app_handle.state::<AttachmentBridge>();
        state.stage_paths(paths, limit, remaining)
    })
    .await
    .map_err(|_| i18n::t("Couldn’t read dropped files.").to_owned())
}

#[cfg(windows)]
fn clipboard_paths() -> Vec<PathBuf> {
    use std::{ffi::OsString, os::windows::ffi::OsStringExt};
    use windows::Win32::{
        System::{
            DataExchange::{CloseClipboard, GetClipboardData, OpenClipboard},
            Ole::CF_HDROP,
        },
        UI::Shell::{DragQueryFileW, HDROP},
    };

    struct Clipboard;
    impl Drop for Clipboard {
        fn drop(&mut self) {
            let _ = unsafe { CloseClipboard() };
        }
    }

    if unsafe { OpenClipboard(None) }.is_err() {
        return Vec::new();
    }
    let _clipboard = Clipboard;
    let Ok(handle) = (unsafe { GetClipboardData(CF_HDROP.0.into()) }) else {
        return Vec::new();
    };
    let drop = HDROP(handle.0);
    let count = unsafe { DragQueryFileW(drop, u32::MAX, None) };
    let mut paths = Vec::new();
    for index in 0..count.min(MAX_PER_MESSAGE as u32 + 1) {
        let len = unsafe { DragQueryFileW(drop, index, None) };
        if !(1..32768).contains(&len) {
            continue;
        }
        let mut buffer = vec![0; len as usize + 1];
        let copied = unsafe { DragQueryFileW(drop, index, Some(&mut buffer)) };
        if copied == len && buffer[len as usize] == 0 {
            paths.push(PathBuf::from(OsString::from_wide(&buffer[..len as usize])));
        }
    }
    paths
}

#[cfg(not(windows))]
fn clipboard_paths() -> Vec<PathBuf> {
    Vec::new()
}

#[derive(serde::Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum PasteSource {
    Clipboard {
        remaining: usize,
    },
    File {
        name: String,
        mime: String,
        data_base64: String,
    },
}

#[tauri::command(rename = "stage_pasted_attachment")]
pub async fn stage_pasted_attachments(
    app: AppHandle,
    core: State<'_, Core>,
    source: PasteSource,
) -> Result<StageBatchResult, String> {
    let (available, limit) = host_limits(&core)?;
    if !available {
        return Err(i18n::t(UNSUPPORTED_MESSAGE).into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AttachmentBridge>();
        match source {
            PasteSource::Clipboard { remaining } => {
                Ok(state.stage_paths(clipboard_paths(), limit, remaining))
            }
            PasteSource::File {
                name,
                mime,
                data_base64,
            } => Ok(StageBatchResult {
                staged: vec![state.stage_bytes(&name, &mime, &data_base64, limit)?],
                errors: Vec::new(),
            }),
        }
    })
    .await
    .map_err(|_| i18n::t("Couldn’t stage pasted files.").to_owned())?
}

#[tauri::command]
pub fn discard_staged_attachment(bridge: State<'_, AttachmentBridge>, id: String) {
    bridge.discard_staged(&id);
}

#[tauri::command]
pub async fn send_attachments(
    app: AppHandle,
    core: State<'_, Core>,
    bridge: State<'_, AttachmentBridge>,
    conv_id: String,
    text: String,
    staged_ids: Vec<String>,
) -> Result<(), String> {
    if !valid_id(&conv_id) {
        return Err(i18n::t("Invalid conversation identifier.").into());
    }
    if text.encode_utf16().count() > MAX_TEXT_UTF16 {
        return Err(i18n::t(yorozu_core::outbox::TOO_LONG).into());
    }
    if staged_ids.is_empty() {
        return core
            .0
            .as_ref()
            .ok_or_else(|| i18n::t("connection driver unavailable").to_owned())?
            .command(Command::SendMessage {
                conv_id,
                text,
                drop_on_accepted: false,
            });
    }
    let (available, limit) = host_limits(&core)?;
    if !available {
        return Err(i18n::t(UNSUPPORTED_MESSAGE).into());
    }
    if staged_ids.len() > MAX_PER_MESSAGE {
        return Err(format_too_many(MAX_PER_MESSAGE));
    }
    let ids_for_load = staged_ids.clone();
    let app_handle = app.clone();
    let files = tauri::async_runtime::spawn_blocking(move || {
        let state = app_handle.state::<AttachmentBridge>();
        state.load_staged_files(&ids_for_load, limit)
    })
    .await
    .map_err(|_| i18n::t("Couldn’t read staged attachments.").to_owned())??;

    let handle = core
        .0
        .as_ref()
        .ok_or_else(|| i18n::t("connection driver unavailable").to_owned())?;
    admit_staged(handle, &bridge, &staged_ids, conv_id, text, files).await
}

async fn admit_staged(
    handle: &yorozu_core::driver::Handle,
    bridge: &AttachmentBridge,
    staged_ids: &[String],
    conv_id: String,
    text: String,
    files: Vec<OutgoingFile>,
) -> Result<(), String> {
    handle.send_attachments(conv_id, text, files).await?;
    bridge.remove_staged_batch(staged_ids);
    Ok(())
}

#[tauri::command]
pub fn fetch_attachment(
    app: AppHandle,
    core: State<'_, Core>,
    bridge: State<'_, AttachmentBridge>,
    attachment: Attachment,
) -> Result<(), String> {
    if !valid_attachment(&attachment) {
        return Err(i18n::t("Invalid attachment.").into());
    }
    let handle = core
        .0
        .as_ref()
        .ok_or_else(|| i18n::t("connection driver unavailable").to_owned())?;
    let downloads = bridge.downloads();
    fetch_remembering(
        downloads,
        downloads.generation(),
        snapshot_value(&app).as_ref(),
        attachment,
        |command| handle.command(command),
    )
    .map(|_| ())
}

fn fetch_remembering(
    downloads: &Downloads,
    generation: u64,
    snapshot: Option<&Value>,
    attachment: Attachment,
    dispatch: impl FnOnce(Command) -> Result<(), String>,
) -> Result<bool, String> {
    let id = attachment.id.clone();
    downloads.fetch(generation, snapshot, &id, || {
        dispatch(Command::FetchAttachment(attachment))
    })
}

#[tauri::command]
pub async fn read_attachment_preview(
    bridge: State<'_, AttachmentBridge>,
    attachment: Attachment,
    include_data: bool,
) -> Result<AttachmentPreview, String> {
    if !valid_attachment(&attachment) {
        return Ok(AttachmentPreview {
            local: false,
            data_url: None,
        });
    }
    let data_dir = bridge.data_dir().to_path_buf();
    tauri::async_runtime::spawn_blocking(move || {
        let Some(path) = local_attachment_path(&data_dir, &attachment) else {
            return AttachmentPreview {
                local: false,
                data_url: None,
            };
        };
        let data_url = if include_data {
            build_preview_url(&path, &attachment.mime, attachment.size)
        } else {
            None
        };
        AttachmentPreview {
            local: true,
            data_url,
        }
    })
    .await
    .map_err(|_| i18n::t("Couldn’t inspect attachment.").to_owned())
}

#[tauri::command]
pub async fn open_attachment(
    app: AppHandle,
    core: State<'_, Core>,
    bridge: State<'_, AttachmentBridge>,
    attachment: Attachment,
) -> Result<bool, String> {
    if !valid_attachment(&attachment) {
        return Err(i18n::t("Invalid attachment.").into());
    }
    if let Some(path) = local_attachment_path(bridge.data_dir(), &attachment) {
        app.opener()
            .open_path(path.to_string_lossy().into_owned(), None::<&str>)
            .map_err(|err| {
                let detail = err.to_string();
                i18n::t_fmt(
                    "Couldn’t open “%@”: %@",
                    &[Arg::from(attachment.name.as_str()), Arg::from(&detail)],
                )
            })?;
        return Ok(true);
    }
    let (available, _) = host_limits(&core)?;
    if !available {
        return Err(i18n::t(UNSUPPORTED_MESSAGE).into());
    }
    let handle = core
        .0
        .as_ref()
        .ok_or_else(|| i18n::t("connection driver unavailable").to_owned())?;
    let downloads = bridge.downloads();
    fetch_remembering(
        downloads,
        downloads.generation(),
        snapshot_value(&app).as_ref(),
        attachment,
        |command| handle.command(command),
    )?;
    Ok(false)
}

fn save_dialog_destination(
    picked: Result<Option<FilePath>, tokio::sync::oneshot::error::RecvError>,
) -> Result<Option<PathBuf>, String> {
    let failure = |_| i18n::t("Couldn’t save attachment.").to_owned();
    picked
        .map_err(failure)?
        .map(|dest| {
            dest.into_path()
                .map_err(|_| i18n::t("Couldn’t save attachment.").to_owned())
        })
        .transpose()
}

#[tauri::command]
pub async fn save_attachment_as(
    app: AppHandle,
    window: WebviewWindow,
    core: State<'_, Core>,
    bridge: State<'_, AttachmentBridge>,
    attachment: Attachment,
) -> Result<SaveResult, String> {
    if !valid_attachment(&attachment) {
        return Err(i18n::t("Invalid attachment.").into());
    }
    let already_local = local_attachment_path(bridge.data_dir(), &attachment).is_some();
    if !already_local {
        let (available, limit) = host_limits(&core)?;
        if !available {
            return Err(i18n::t(UNSUPPORTED_MESSAGE).into());
        }
        if attachment.size > limit {
            return Err(format_too_large(&attachment.name, attachment.size, limit));
        }
    }
    let default_name = cache_name(&attachment);
    let generation = bridge.downloads().generation();
    let snapshot = snapshot_value(&app);
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_parent(&window)
        .set_file_name(&default_name)
        .save_file(move |dest| {
            let _ = tx.send(dest);
        });
    let Some(dest) = save_dialog_destination(rx.await)? else {
        return Ok(SaveResult::Cancelled);
    };

    let Some(request) = bridge.queue_current_save(generation, attachment.id.clone(), dest) else {
        return Ok(SaveResult::Cancelled);
    };
    if let Some(local) = local_attachment_path(bridge.data_dir(), &attachment) {
        if let Some(target) = bridge.remove_save(&attachment.id, request) {
            let tracker = app.clone();
            let id = attachment.id.clone();
            let saved = tauri::async_runtime::spawn_blocking(move || {
                match tracker.try_state::<AttachmentBridge>() {
                    Some(bridge) => {
                        let Some(recorded) = bridge.save_local_copy(
                            generation,
                            snapshot.as_ref(),
                            &id,
                            &local,
                            &target,
                        )?
                        else {
                            return Ok(false);
                        };
                        report_recorded(&tracker, recorded);
                    }
                    None => copy_to_destination(&local, &target)?,
                }
                Ok::<bool, io::Error>(true)
            })
            .await
            .map_err(|_| i18n::t("Couldn’t save attachment.").to_owned())?
            .map_err(|err| {
                let detail = err.to_string();
                i18n::t_fmt("Couldn’t save attachment: %@", &[Arg::from(&detail)])
            })?;
            return Ok(if saved {
                SaveResult::Saved
            } else {
                SaveResult::Cancelled
            });
        }
        return Ok(SaveResult::Downloading);
    }
    let requested = core
        .0
        .as_ref()
        .ok_or_else(|| i18n::t("connection driver unavailable").to_owned())
        .and_then(|handle| {
            fetch_remembering(
                bridge.downloads(),
                generation,
                snapshot.as_ref(),
                attachment.clone(),
                |command| handle.command(command),
            )
        });
    match requested {
        Ok(true) => Ok(SaveResult::Downloading),
        Ok(false) => {
            let _ = bridge.remove_save(&attachment.id, request);
            Ok(SaveResult::Cancelled)
        }
        Err(err) => {
            let _ = bridge.remove_save(&attachment.id, request);
            Err(err)
        }
    }
}

#[tauri::command]
pub fn reveal_attachment(
    app: AppHandle,
    bridge: State<'_, AttachmentBridge>,
    attachment: Attachment,
) -> Result<(), String> {
    let real = resolve_local(bridge.data_dir(), &attachment)?;
    let path = native_shell_path(real.clone()).unwrap_or(real);
    app.opener().reveal_item_in_dir(path).map_err(|err| {
        let detail = err.to_string();
        i18n::t_fmt(
            "Couldn’t open “%@”: %@",
            &[Arg::from(attachment.name.as_str()), Arg::from(&detail)],
        )
    })
}

#[tauri::command]
pub async fn start_attachment_drag(
    window: WebviewWindow,
    bridge: State<'_, AttachmentBridge>,
    attachment: Attachment,
) -> Result<(), String> {
    let path = native_shell_path(resolve_local(bridge.data_dir(), &attachment)?)?;
    let (mime, size) = (attachment.mime.clone(), attachment.size);
    let icon_path = path.clone();
    let icon = tauri::async_runtime::spawn_blocking(move || drag_icon(&icon_path, &mime, size))
        .await
        .ok()
        .flatten()
        .ok_or_else(|| i18n::t("Couldn’t start dragging the file.").to_owned())?;
    native_drag(window, path, icon).await
}

#[cfg(any(windows, target_os = "macos"))]
async fn native_drag(window: WebviewWindow, path: PathBuf, icon: Vec<u8>) -> Result<(), String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    let target = window.clone();
    window
        .run_on_main_thread(move || {
            let start = || {
                drag::start_drag(
                    &target,
                    drag::DragItem::Files(vec![path]),
                    drag::Image::Raw(icon),
                    |_, _| {},
                    drag::Options::default(),
                )
            };
            #[cfg(windows)]
            let started = contain_panic(start);
            #[cfg(not(windows))]
            let started = start().map_err(|_| ());
            let _ = tx.send(started.is_ok());
        })
        .map_err(|_| i18n::t("Couldn’t start dragging the file.").to_owned())?;
    match rx.await {
        Ok(true) => Ok(()),
        _ => Err(i18n::t("Couldn’t start dragging the file.").into()),
    }
}

#[cfg(any(windows, test))]
fn contain_panic<T, E>(run: impl FnOnce() -> Result<T, E>) -> Result<T, ()> {
    match std::panic::catch_unwind(std::panic::AssertUnwindSafe(run)) {
        Ok(Ok(value)) => Ok(value),
        _ => Err(()),
    }
}

#[cfg(not(any(windows, target_os = "macos")))]
async fn native_drag(window: WebviewWindow, path: PathBuf, icon: Vec<u8>) -> Result<(), String> {
    let _ = (window, path, icon);
    Err(i18n::t("Couldn’t start dragging the file.").into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn saves_both_selected_destinations_when_download_finishes() {
        let dir = TempDir::new("multiple-save-destinations");
        let bridge = paired(&dir.0);
        let source = dir.0.join("download");
        let first = dir.0.join("first");
        let second = dir.0.join("second");
        fs::write(&source, b"downloaded file").unwrap();
        bridge.queue_save("attachment".into(), first.clone());
        let mut failures = 0;
        let invalid = dir.0.join("missing").join("third");
        let cancelled = dir.0.join("cancelled");
        bridge.queue_save("attachment".into(), invalid);
        bridge.queue_save("attachment".into(), second.clone());
        let request = bridge.queue_save("attachment".into(), cancelled.clone());
        assert_eq!(
            bridge.remove_save("attachment", request),
            Some(cancelled.clone())
        );
        let generation = bridge.downloads().generation();
        let saves = bridge.take_pending_save("attachment");
        copy_completed_saves(bridge.downloads(), generation, &source, saves, |_| {
            failures += 1;
        });
        assert_eq!(failures, 1);
        assert!(!cancelled.exists());
        assert!(bridge.take_pending_save("attachment").is_empty());
        assert_eq!(fs::read(first).unwrap(), b"downloaded file");
        assert_eq!(fs::read(second).unwrap(), b"downloaded file");
    }

    fn identified(bridge: AttachmentBridge) -> AttachmentBridge {
        bridge.identified_by(|| Some("pairing".into()))
    }

    fn paired(dir: &Path) -> AttachmentBridge {
        let bridge = identified(AttachmentBridge::new(dir.to_path_buf()));
        bridge.pairing_changed("Paired").unwrap();
        bridge
    }

    struct TempDir(PathBuf);
    impl TempDir {
        fn new(name: &str) -> Self {
            let dir =
                std::env::temp_dir().join(format!("yorozu-att-{name}-{}", uuid::Uuid::new_v4()));
            fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[tokio::test]
    async fn failed_driver_admission_keeps_staged_files() {
        use yorozu_core::{driver::Driver, platform::SystemPlatform, store::Protector};

        struct NoPairing;
        impl Protector for NoPairing {
            fn protect(&self, _: &[u8]) -> io::Result<Vec<u8>> {
                unreachable!()
            }
            fn unprotect(&self, _: &[u8]) -> io::Result<Vec<u8>> {
                unreachable!()
            }
        }
        let dir = TempDir::new("admission");
        let bridge = paired(&dir.0);
        let file = bridge
            .stage_bytes("note.txt", "text/plain", "YWJj", 100)
            .unwrap();
        let ids = vec![file.id];
        let files = bridge.load_staged_files(&ids, 100).unwrap();
        fs::create_dir(dir.0.join("attachments/.pending-sends.json.tmp")).unwrap();
        let (handle, driver) = Driver::new(
            std::sync::Arc::new(SystemPlatform { dir: dir.0.clone() }),
            Box::new(NoPairing),
            Default::default(),
            "test",
            |_| {},
        );
        let task = tokio::spawn(driver.run());
        let result = admit_staged(
            &handle,
            &bridge,
            &ids,
            uuid::Uuid::new_v4().to_string(),
            "caption".into(),
            files,
        )
        .await;
        handle.command(Command::Quit).unwrap();
        task.await.unwrap();
        assert!(result.is_err());
        assert_eq!(
            bridge.load_staged_files(&ids, 100).unwrap()[0].bytes,
            b"abc"
        );
    }

    #[test]
    fn failed_save_preserves_existing_destination() {
        let dir = TempDir::new("save-failure");
        let dest = dir.0.join("saved.txt");
        fs::write(&dest, b"original").unwrap();
        assert!(copy_to_destination(&dir.0, &dest).is_err());
        assert_eq!(fs::read(dest).unwrap(), b"original");
    }

    #[tokio::test]
    async fn picker_distinguishes_cancellation_from_a_missing_callback() {
        let dir = TempDir::new("picker-callback");
        let bridge = paired(&dir.0);
        let (tx, rx) = tokio::sync::oneshot::channel();
        tx.send(None).unwrap();
        assert_eq!(
            stage_dialog_selection(&bridge, rx.await, 100, 5).unwrap(),
            StageBatchResult::default()
        );

        let (tx, rx) = tokio::sync::oneshot::channel();
        drop(tx);
        assert!(stage_dialog_selection(&bridge, rx.await, 100, 5).is_err());
    }

    #[test]
    fn picker_reports_an_invalid_selection_without_losing_a_valid_file() {
        let dir = TempDir::new("picker-invalid");
        let bridge = paired(&dir.0);
        let file = dir.0.join("note.txt");
        fs::write(&file, b"hello").unwrap();
        let invalid = FilePath::Url("https://example.invalid/not-a-file".parse().unwrap());
        let picked = Ok(Some(vec![invalid, FilePath::Path(file)]));
        let result = stage_dialog_selection(&bridge, picked, 100, 5).unwrap();
        assert_eq!(result.staged.len(), 1);
        assert_eq!(result.staged[0].name, "note.txt");
        assert_eq!(result.errors.len(), 1);
    }

    #[tokio::test]
    async fn save_dialog_treats_only_explicit_cancellation_as_cancelled() {
        let (tx, rx) = tokio::sync::oneshot::channel();
        tx.send(None).unwrap();
        assert_eq!(save_dialog_destination(rx.await).unwrap(), None);

        let (tx, rx) = tokio::sync::oneshot::channel();
        let path = PathBuf::from("attachment.txt");
        tx.send(Some(FilePath::Path(path.clone()))).unwrap();
        assert_eq!(save_dialog_destination(rx.await).unwrap(), Some(path));

        let (tx, rx) = tokio::sync::oneshot::channel();
        drop(tx);
        let lost_callback = save_dialog_destination(rx.await);
        let not_a_file = FilePath::Url("https://example.invalid/not-a-file".parse().unwrap());
        let invalid_selection = save_dialog_destination(Ok(Some(not_a_file)));
        assert!(
            lost_callback.is_err(),
            "lost callback reported cancellation"
        );
        assert!(
            invalid_selection.is_err(),
            "invalid destination reported cancellation"
        );
    }

    #[test]
    fn binary_byte_formatting_matches_contract_units() {
        assert_eq!(format_bytes(0), "0 B");
        assert_eq!(format_bytes(512), "512 B");
        assert_eq!(format_bytes(1024), "1 KB");
        assert_eq!(format_bytes(1536), "1.5 KB");
        assert_eq!(format_bytes(1024 * 1024), "1 MB");
        assert_eq!(format_bytes(128 * 1024 * 1024), "128 MB");
        assert_eq!(format_bytes(1024 * 1024 * 1024), "1 GB");
    }

    #[test]
    fn staging_files_enforces_size_limit_directory_rejection_and_count_cap() {
        let dir = TempDir::new("stage-paths");
        let bridge = identified(AttachmentBridge::with_locale(dir.0.clone(), Locale::En));

        let ok_file = dir.0.join("note.txt");
        fs::write(&ok_file, b"hello").unwrap();
        let big_file = dir.0.join("big.bin");
        fs::write(&big_file, vec![7u8; 20]).unwrap();
        let folder = dir.0.join("subdir");
        fs::create_dir_all(&folder).unwrap();

        let res = bridge.stage_paths(vec![ok_file.clone(), big_file, folder], 10, 5);
        assert_eq!(res.staged.len(), 1);
        assert_eq!(res.staged[0].name, "note.txt");
        assert_eq!(res.staged[0].mime, "text/plain");
        assert_eq!(res.staged[0].size, 5);
        assert!(!res.staged[0].is_image);
        assert_eq!(res.errors.len(), 2);
        assert!(res.errors[0].contains("big.bin"));
        assert!(res.errors[0].contains("20 B"));
        assert!(res.errors[0].contains("10 B"));
        assert!(res.errors[1].contains("subdir"));

        let loaded = bridge
            .load_staged_files(std::slice::from_ref(&res.staged[0].id), 10)
            .unwrap();
        assert_eq!(loaded.len(), 1);
        assert_eq!(loaded[0].bytes, b"hello");

        let cap_res = bridge.stage_paths(vec![ok_file.clone(), ok_file], 10, 1);
        assert_eq!(cap_res.staged.len(), 1);
        assert_eq!(
            cap_res.errors,
            vec![format_too_many_for(Locale::En, MAX_PER_MESSAGE)]
        );

        bridge.remove_staged_batch(&[res.staged[0].id.clone(), cap_res.staged[0].id.clone()]);
        assert!(bridge
            .load_staged_files(std::slice::from_ref(&res.staged[0].id), 10)
            .is_err());
    }

    #[test]
    fn detects_file_types_and_restores_extensions() {
        for (ext, mime) in [
            ("py", "text/x-python"),
            ("rs", "text/x-rust"),
            ("go", "text/x-go"),
            ("yaml", "application/yaml"),
            ("toml", "application/toml"),
            ("sh", "application/x-sh"),
            ("sql", "application/sql"),
            ("txt", "text/plain"),
            ("csv", "text/csv"),
            ("md", "text/markdown"),
            ("json", "application/json"),
            ("pdf", "application/pdf"),
            ("rtf", "application/rtf"),
            ("odt", "application/vnd.oasis.opendocument.text"),
            ("ods", "application/vnd.oasis.opendocument.spreadsheet"),
            ("odp", "application/vnd.oasis.opendocument.presentation"),
            ("pages", "application/vnd.apple.pages"),
            ("numbers", "application/vnd.apple.numbers"),
            ("epub", "application/epub+zip"),
            ("zip", "application/zip"),
            ("7z", "application/x-7z-compressed"),
            ("rar", "application/vnd.rar"),
            ("flac", "audio/flac"),
            ("mp3", "audio/mpeg"),
            ("mp4", "video/mp4"),
            ("mkv", "video/x-matroska"),
            ("avi", "video/x-msvideo"),
            ("eml", "message/rfc822"),
            ("ics", "text/calendar"),
            ("vcf", "text/vcard"),
            ("woff2", "font/woff2"),
        ] {
            let name = format!("sample.{ext}");
            assert_eq!(detect_mime(&name, None, &[]), mime);
            assert_eq!(ensure_extension("sample", mime), name);
            assert_eq!(ensure_extension("sample.other", mime), "sample.other");
        }
        assert_eq!(
            detect_mime("test.YML", Some("text/plain"), &[]),
            "application/yaml"
        );
        assert_eq!(detect_mime(".env", None, b"BM"), "text/plain");
        assert_eq!(
            ensure_extension("sample", "Text/Plain; charset=utf-8"),
            "sample.txt"
        );
        assert_eq!(
            ensure_extension("sample", "application/octet-stream"),
            "sample"
        );
    }

    #[test]
    fn only_extensionless_and_image_files_use_image_signatures() {
        for (head, image) in [
            (b"BM".as_slice(), "image/bmp"),
            (b"II*\0", "image/tiff"),
            (b"MM\0*", "image/tiff"),
            (b"\x89PNG\r\n\x1a\n", "image/png"),
            (b"\xff\xd8\xff", "image/jpeg"),
        ] {
            assert_eq!(detect_mime("note.txt", Some(image), head), "text/plain");
            assert_eq!(detect_mime("data.csv", None, head), "text/csv");
            assert_eq!(detect_mime("readme.md", None, head), "text/markdown");
            assert_eq!(
                detect_mime("data.unknown", None, head),
                "application/octet-stream"
            );
            assert_eq!(detect_mime("screenshot", None, head), image);
            assert_eq!(detect_mime("picture.PNG", None, head), image);
        }
    }

    #[test]
    fn pasted_files_get_safe_cache_names_and_keep_their_bytes() {
        let dir = TempDir::new("paste-files");
        let bridge = AttachmentBridge::new(dir.0.clone());
        let staged = bridge
            .stage_bytes("CON", "application/pdf", "YWJj", 100)
            .unwrap();
        assert_eq!(staged.name, "CON.pdf");
        assert!(!staged.is_image);
        let path = bridge.staged_root().join(staged.id).join("_CON.pdf");
        assert_eq!(fs::read(path).unwrap(), b"abc");
    }

    #[test]
    fn staging_pasted_image_sniffs_png_builds_preview_and_rejects_oversize() {
        let dir = TempDir::new("paste");
        let bridge = identified(AttachmentBridge::with_locale(dir.0.clone(), Locale::En));
        let mut png = Cursor::new(Vec::new());
        image::RgbImage::from_pixel(8, 4, image::Rgb([22, 90, 128]))
            .write_to(&mut png, ImageFormat::Png)
            .unwrap();
        let encoded = STANDARD.encode(png.into_inner());

        let staged = bridge
            .stage_bytes("Pasted image", "application/octet-stream", &encoded, 1024)
            .unwrap();
        assert_eq!(staged.name, "Pasted image.png");
        assert_eq!(staged.mime, "image/png");
        assert!(staged.is_image);
        let prefix = staged
            .preview_url
            .as_deref()
            .unwrap()
            .strip_prefix("data:image/png;base64,")
            .unwrap();
        let pixels = image::load_from_memory(&STANDARD.decode(prefix).unwrap())
            .unwrap()
            .to_rgb8();
        assert_eq!(pixels.dimensions(), (8, 4));
        assert_eq!(*pixels.get_pixel(3, 2), image::Rgb([22, 90, 128]));

        let too_big = bridge.stage_bytes("Pasted image", "image/png", &encoded, 4);
        assert!(too_big.is_err());
        assert!(too_big
            .unwrap_err()
            .contains("Yorozu sends files up to 4 B."));
    }

    #[test]
    fn attachment_errors_localize_for_non_english_locales() {
        assert_eq!(
            format_too_large_for(Locale::En, "big.bin", 20, 10),
            "“big.bin” is 20 B. Yorozu sends files up to 10 B."
        );
        assert_eq!(
            format_unreadable_for(Locale::En, "note.txt"),
            "Couldn’t read “note.txt”."
        );
        assert_eq!(
            format_too_many_for(Locale::En, 10),
            "A message can carry up to 10 attachments."
        );

        let ja_large = format_too_large_for(Locale::Ja, "big.bin", 20, 10);
        assert!(ja_large.contains("big.bin"));
        assert!(ja_large.contains("20 B"));
        assert!(ja_large.contains("10 B"));
        assert_ne!(
            ja_large,
            format_too_large_for(Locale::En, "big.bin", 20, 10)
        );

        let ja_unreadable = format_unreadable_for(Locale::Ja, "note.txt");
        assert!(ja_unreadable.contains("note.txt"));
        assert_ne!(ja_unreadable, format_unreadable_for(Locale::En, "note.txt"));

        let ja_many = format_too_many_for(Locale::Ja, 10);
        assert!(ja_many.contains("10"));
        assert_ne!(ja_many, format_too_many_for(Locale::En, 10));

        let dir = TempDir::new("ja-missing");
        let bridge = identified(AttachmentBridge::with_locale(dir.0.clone(), Locale::Ja));
        let missing = bridge
            .load_staged_files(&["11111111-1111-4111-8111-111111111111".into()], 100)
            .unwrap_err();
        assert_eq!(
            missing,
            i18n::lookup(Locale::Ja, "The file is no longer on this device.")
        );
        assert_ne!(missing, "The file is no longer on this device.");
    }

    #[test]
    fn drop_tokens_are_one_shot_and_cannot_be_replayed() {
        let dir = TempDir::new("drop");
        let bridge = paired(&dir.0);
        let p = dir.0.join("a.txt");
        let id = bridge.record_drop(vec![p.clone()]);
        assert!(bridge.take_drop("wrong-id").is_none());
        assert_eq!(bridge.take_drop(&id), Some(vec![p]));
        assert!(bridge.take_drop(&id).is_none());
    }

    #[test]
    fn local_attachment_resolution_stays_inside_data_dir_and_rejects_traversal() {
        let dir = TempDir::new("local");
        let valid_att_id = "11111111-1111-4111-8111-111111111111";
        let folder = dir.0.join("attachments").join(valid_att_id);
        fs::create_dir_all(&folder).unwrap();
        let file = folder.join("report.pdf");
        fs::write(&file, b"pdf-bytes").unwrap();

        let att = Attachment {
            id: valid_att_id.into(),
            name: "report.pdf".into(),
            mime: "application/pdf".into(),
            size: 9,
            uploaded: None,
            failure: None,
        };
        assert_eq!(local_attachment_path(&dir.0, &att), Some(file.clone()));
        assert!(is_attachment_file_inside(&dir.0, valid_att_id, &file));

        let extensionless = Attachment {
            name: "report".into(),
            ..att.clone()
        };
        assert_eq!(
            local_attachment_path(&dir.0, &extensionless),
            Some(file.clone())
        );

        let bad_id = Attachment {
            id: "../outside".into(),
            ..att.clone()
        };
        assert_eq!(local_attachment_path(&dir.0, &bad_id), None);
        assert!(!is_attachment_file_inside(&dir.0, "../outside", &file));

        let wrong_size = Attachment { size: 99, ..att };
        assert_eq!(local_attachment_path(&dir.0, &wrong_size), None);

        let dest = dir.0.join("saved.pdf");
        copy_to_destination(&file, &dest).unwrap();
        assert_eq!(fs::read(&dest).unwrap(), b"pdf-bytes");
    }

    #[test]
    fn startup_cleans_stale_staged_directory() {
        let dir = TempDir::new("cleanup");
        let stale = dir
            .0
            .join("attachments")
            .join(STAGED_DIR_NAME)
            .join("old-id");
        fs::create_dir_all(&stale).unwrap();
        fs::write(stale.join("leftover.txt"), b"x").unwrap();

        let _bridge = paired(&dir.0);
        assert!(!stale.exists());
    }

    const RED_AVIF: &str = concat!(
        "AAAAIGZ0eXBhdmlmAAAAAGF2aWZtaWYxbWlhZk1BMUEAAAGQbWV0YQAAAAAAAAAhaGRscgAAAAAAAAAAcGljdAAA",
        "AAAAAAAAAAAAAAAAAAAOcGl0bQAAAAAAAQAAACxpbG9jAAAAAEQAAAIAAQAAAAEAAAH6AAAAWAACAAAAAQAAAbgA",
        "AABCAAAAQmlpbmYAAAAAAAIAAAAaaW5mZQIAAAAAAQAAYXYwMUNvbG9yAAAAABppbmZlAgAAAAACAABhdjAxQWxw",
        "aGEAAAAAGmlyZWYAAAAAAAAADmF1eGwAAgABAAEAAADNaXBycAAAAKZpcGNvAAAAFGlzcGUAAAAAAAADAAAAAbAA",
        "AAAQcGl4aQAAAAADCAgIAAAADGF2MUOBJAAAAAAAE2NvbHJuY2x4AAEAAgAGgAAAAAlpcm90AQAAAA5waXhpAAAA",
        "AAEIAAAADGF2MUOBBBwAAAAAOGF1eEMAAAAAdXJuOm1wZWc6bXBlZ0I6Y2ljcDpzeXN0ZW1zOmF1eGlsaWFyeTph",
        "bHBoYQAAAAAfaXBtYQAAAAAAAAACAAEFAQKDBIUAAgQBBocIAAAAom1kYXQSAAoHGSYv/XsKgDI1EZAGGFC3qHE+",
        "rpKxlPJ2VsrhDnxKGLlrHhA6ij4134GDXR73K1Vzi4htNKgDx80ONEIOgoASAAoKOSYv/XsICBA0gDJIEZABhhhh",
        "ALSD6iFKShuOIsOVgRwMWI+7bK6RbQeOvq0riiplR6fiSkVCu8hAO4YXgx2aLTsNI6ndkMnAJdiCBVy3emolEpco",
    );

    #[test]
    fn avif_thumbnail_is_png_and_the_staged_file_stays_avif() {
        let dir = TempDir::new("avif-thumbnail");
        let bridge = identified(AttachmentBridge::with_locale(dir.0.clone(), Locale::En));
        let staged = bridge
            .stage_bytes("red", "image/avif", RED_AVIF, 1024)
            .unwrap();
        let preview = staged.preview_url.unwrap();
        let encoded = preview.strip_prefix("data:image/png;base64,").unwrap();
        let png = STANDARD.decode(encoded).unwrap();
        let thumbnail = image::load_from_memory_with_format(&png, ImageFormat::Png)
            .unwrap()
            .to_rgba8();
        assert_eq!(thumbnail.dimensions(), (360, 640));
        let [r, g, b, a] = thumbnail.get_pixel(180, 320).0;
        assert!(r > 230 && g < 40 && b < 40 && a.abs_diff(128) <= 2);

        let files = bridge.load_staged_files(&[staged.id], 1024).unwrap();
        assert_eq!(files[0].mime, "image/avif");
        assert_eq!(files[0].bytes, STANDARD.decode(RED_AVIF).unwrap());
    }

    #[test]
    fn avif_respects_the_decode_budget_and_rejects_mislabeled_files() {
        let bytes = STANDARD.decode(RED_AVIF).unwrap();
        assert!(avif_thumbnail(&bytes, 6 * 1024 * 1024).is_none());

        let dir = TempDir::new("avif-limits");
        let path = dir.0.join("blue.png");
        image::RgbImage::new(8, 4).save(&path).unwrap();
        let size = fs::metadata(&path).unwrap().len();
        assert!(build_preview_url(&path, "image/avif", size).is_none());
    }

    #[test]
    fn large_local_image_gets_a_small_thumbnail_without_replacing_the_original() {
        let dir = TempDir::new("large-image-thumbnail");
        let path = dir.0.join("large.bmp");
        let original = image::RgbImage::from_pixel(2048, 1536, image::Rgb([22, 90, 128]));
        original.save(&path).unwrap();
        let size = fs::metadata(&path).unwrap().len();
        assert!(size > 8 * 1024 * 1024);
        let preview =
            build_preview_url(&path, "image/bmp", size).expect("thumbnail for large image");
        let encoded = preview.strip_prefix("data:image/png;base64,").unwrap();
        let png = STANDARD.decode(encoded).unwrap();
        assert!(png.len() < 64 * 1024);
        let thumbnail = image::load_from_memory(&png).unwrap().to_rgb8();
        assert_eq!(thumbnail.dimensions(), (640, 480));
        assert_eq!(*thumbnail.get_pixel(320, 240), image::Rgb([22, 90, 128]));
        assert_eq!(fs::metadata(&path).unwrap().len(), size);
    }

    #[test]
    fn a_valid_over_limit_image_and_a_mismatched_format_fall_back_to_file_only() {
        let dir = TempDir::new("thumbnail-limits");
        let path = dir.0.join("wide.bmp");
        image::RgbImage::new(MAX_THUMBNAIL_INPUT_EDGE + 1, 2)
            .save(&path)
            .unwrap();
        let size = fs::metadata(&path).unwrap().len();
        assert!(build_preview_url(&path, "image/bmp", size).is_none());
        assert!(build_preview_url(&path, "image/png", size).is_none());
    }

    #[test]
    fn svg_is_not_inlined_as_raster_preview() {
        assert!(is_image_mime("image/svg+xml"));
        let dir = TempDir::new("svg-no-preview");
        let path = dir.0.join("image.svg");
        fs::write(&path, b"<svg xmlns='http://www.w3.org/2000/svg'/>").unwrap();
        assert!(
            build_preview_url(&path, "image/svg+xml", fs::metadata(&path).unwrap().len()).is_none()
        );
    }

    fn cached(dir: &Path, name: &str, bytes: &[u8]) -> Attachment {
        let id = uuid::Uuid::new_v4().to_string();
        let folder = dir.join("attachments").join(&id);
        fs::create_dir_all(&folder).unwrap();
        fs::write(folder.join(safe_name(name)), bytes).unwrap();
        Attachment {
            id,
            name: name.into(),
            mime: "text/plain".into(),
            size: bytes.len() as u64,
            uploaded: None,
            failure: None,
        }
    }

    #[test]
    fn drag_and_reveal_resolve_only_cached_attachment_files() {
        let dir = TempDir::new("resolve-local");
        let good = cached(&dir.0, "notes.txt", b"hello");
        let path = resolve_local(&dir.0, &good).unwrap();
        assert!(path.is_file());
        assert_eq!(path.file_name().unwrap(), "notes.txt");

        let mut missing = good.clone();
        missing.id = uuid::Uuid::new_v4().to_string();
        assert!(resolve_local(&dir.0, &missing).is_err());

        let mut traversal = good.clone();
        traversal.id = "../../etc".into();
        assert!(resolve_local(&dir.0, &traversal).is_err());

        let mut escaping_name = good.clone();
        escaping_name.name = "../../outside.txt".into();
        fs::write(dir.0.join("outside.txt"), b"hello").unwrap();
        assert!(resolve_local(&dir.0, &escaping_name).is_err());

        let mut wrong_size = good.clone();
        wrong_size.size = 99;
        assert!(resolve_local(&dir.0, &wrong_size).is_err());

        let folder = dir.0.join("attachments").join(&good.id);
        fs::remove_file(folder.join("notes.txt")).unwrap();
        fs::create_dir(folder.join("notes.txt")).unwrap();
        assert!(resolve_local(&dir.0, &good).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn drag_and_reveal_refuse_a_symlink_out_of_the_cache() {
        let dir = TempDir::new("resolve-symlink");
        let outside = dir.0.join("secret.txt");
        fs::write(&outside, b"hello").unwrap();
        let attachment = cached(&dir.0, "link.txt", b"");
        let link = dir
            .0
            .join("attachments")
            .join(&attachment.id)
            .join("link.txt");
        fs::remove_file(&link).unwrap();
        std::os::unix::fs::symlink(&outside, &link).unwrap();
        let attachment = Attachment {
            size: 5,
            ..attachment
        };
        assert!(resolve_local(&dir.0, &attachment).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn drag_and_reveal_refuse_a_file_from_another_attachment_folder() {
        let dir = TempDir::new("resolve-sibling");
        let real = cached(&dir.0, "notes.txt", b"hello");
        let other = cached(&dir.0, "notes.txt", b"");
        let link = dir.0.join("attachments").join(&other.id).join("notes.txt");
        fs::remove_file(&link).unwrap();
        let target = dir.0.join("attachments").join(&real.id).join("notes.txt");
        std::os::unix::fs::symlink(&target, &link).unwrap();
        let other = Attachment { size: 5, ..other };
        assert!(resolve_local(&dir.0, &other).is_err());
        assert_eq!(
            resolve_local(&dir.0, &real).unwrap(),
            fs::canonicalize(&target).unwrap()
        );
    }

    fn opened_by_me(attachment: &Attachment) -> Value {
        serde_json::json!({
            "open": {
                "convId": "conv-1",
                "title": "Quarterly",
                "items": [{"id": "m-user", "kind": "user", "attachments": [{"id": attachment.id, "name": attachment.name, "mime": attachment.mime, "size": attachment.size}]}]
            }
        })
    }

    #[test]
    fn save_as_after_a_pairing_change_queues_and_fetches_nothing() {
        let dir = TempDir::new("save-as-stale");
        let bridge = paired(&dir.0);
        let attachment = cached(&dir.0, "mine.txt", b"hello");
        let snapshot = opened_by_me(&attachment);
        let before = bridge.downloads().generation();
        bridge.downloads().wipe().unwrap();

        let dest = dir.0.join("copy.txt");
        assert!(bridge
            .queue_current_save(before, attachment.id.clone(), dest.clone())
            .is_none());
        assert!(bridge.take_pending_save(&attachment.id).is_empty());
        let mut dispatched = false;
        let fetched = fetch_remembering(
            bridge.downloads(),
            before,
            Some(&snapshot),
            attachment.clone(),
            |_| {
                dispatched = true;
                Ok(())
            },
        );
        assert_eq!(fetched, Ok(false));
        assert!(!dispatched);
        let local = dir.0.join("download");
        fs::write(&local, b"hello").unwrap();
        let now = bridge.downloads().generation();
        bridge
            .downloads()
            .record_completed(now, None, &attachment.id, &local, None, 1)
            .unwrap();
        let entry = bridge.downloads().find(&attachment.id).unwrap();
        assert!(entry.message_id.is_empty());
        assert_eq!(entry.sender_kind, downloads::SenderKind::Agent);

        assert!(bridge
            .queue_current_save(now, attachment.id.clone(), dest.clone())
            .is_some());
        assert_eq!(bridge.take_pending_save(&attachment.id).len(), 1);
    }

    #[test]
    fn local_save_as_keeps_the_origin_seen_before_the_dialog() {
        let dir = TempDir::new("save-as-origin");
        let bridge = paired(&dir.0);
        let attachment = cached(&dir.0, "mine.txt", b"hello");
        let before_dialog = opened_by_me(&attachment);
        let local = local_attachment_path(&dir.0, &attachment).unwrap();
        let target = dir.0.join("copy.txt");
        let generation = bridge.downloads().generation();
        let recorded = bridge
            .save_local_copy(
                generation,
                Some(&before_dialog),
                &attachment.id,
                &local,
                &target,
            )
            .unwrap();
        assert!(recorded.unwrap().unwrap());
        assert_eq!(fs::read(&target).unwrap(), b"hello");
        let entry = bridge.downloads().find(&attachment.id).unwrap();
        assert_eq!(entry.conversation_id, "conv-1");
        assert_eq!(entry.message_id, "m-user");
        assert_eq!(entry.sender_kind, downloads::SenderKind::User);
        assert_eq!(
            entry.saved_as_path,
            Some(target.to_string_lossy().into_owned())
        );
    }

    #[test]
    fn opening_an_uncached_attachment_remembers_its_origin() {
        let dir = TempDir::new("open-origin");
        let bridge = paired(&dir.0);
        let attachment = cached(&dir.0, "mine.txt", b"hello");
        let opened = opened_by_me(&attachment);
        let mut dispatched = None;
        let fetched = fetch_remembering(
            bridge.downloads(),
            bridge.downloads().generation(),
            Some(&opened),
            attachment.clone(),
            |command| {
                dispatched = Some(matches!(command, Command::FetchAttachment(_)));
                Ok(())
            },
        );
        assert_eq!(fetched, Ok(true));
        assert_eq!(dispatched, Some(true));
        let closed = serde_json::json!({"open": null, "transfers": [], "list": []});
        let local = local_attachment_path(&dir.0, &attachment).unwrap();
        bridge
            .downloads()
            .record_completed(0, Some(&closed), &attachment.id, &local, None, 1)
            .unwrap();
        let entry = bridge.downloads().find(&attachment.id).unwrap();
        assert_eq!(entry.message_id, "m-user");
        assert_eq!(entry.sender_kind, downloads::SenderKind::User);
    }

    #[test]
    fn windows_drag_paths_refuse_shapes_the_shell_cannot_parse() {
        let dir = TempDir::new("drag-path");
        let plain = |path: &Path| {
            let canonical = fs::canonicalize(path).unwrap();
            PathBuf::from(canonical.to_str().unwrap().trim_start_matches(r"\\?\"))
        };
        let short = dir.0.join("notes.txt");
        fs::write(&short, b"hello").unwrap();
        assert_eq!(validate_windows_drag_path(&short).unwrap(), plain(&short));
        assert!(validate_windows_drag_path(&dir.0.join("absent.txt")).is_err());
        assert!(validate_windows_drag_path(&dir.0).is_err());

        let root = plain(&dir.0);
        let room = WINDOWS_DRAG_MAX_PATH - root.to_str().unwrap().encode_utf16().count() - 1;
        assert!((8..200).contains(&room), "{room}");
        let sized = |extra: usize| {
            let path = dir.0.join("b".repeat(room + extra));
            fs::write(&path, b"hello").unwrap();
            assert!(path.is_file());
            assert_eq!(
                plain(&path).to_str().unwrap().encode_utf16().count(),
                WINDOWS_DRAG_MAX_PATH + extra
            );
            path
        };
        let edge = sized(0);
        assert_eq!(validate_windows_drag_path(&edge).unwrap(), plain(&edge));
        for extra in [1, 2, 4] {
            assert!(
                validate_windows_drag_path(&sized(extra)).is_err(),
                "{extra}"
            );
        }
        let nested = dir.0.join("c".repeat(room / 2));
        fs::create_dir(&nested).unwrap();
        let deep = nested.join("d".repeat(room - room / 2));
        fs::write(&deep, b"hello").unwrap();
        assert!(validate_windows_drag_path(&deep).is_err());

        if cfg!(not(windows)) {
            for name in ["CON.txt", "lpt1", "notes.", "notes "] {
                let odd = dir.0.join(name);
                fs::write(&odd, b"hello").unwrap();
                assert!(validate_windows_drag_path(&odd).is_err(), "{name}");
            }
        }

        for shape in [
            r"\\?\UNC\server\share\notes.txt",
            r"\\?\Volume{0000}\notes.txt",
            r"\\?\C:",
            r"\\server\share\notes.txt",
            "//server/share/notes.txt",
            r"\\.\C:\notes.txt",
        ] {
            assert!(windows_drag_shape(Path::new(shape)).is_err(), "{shape}");
        }
        let verbatim = format!(r"\\?\{}", plain(&short).display());
        assert_eq!(
            windows_drag_shape(Path::new(&verbatim)).ok(),
            cfg!(windows).then(|| plain(&short))
        );
    }

    #[test]
    fn a_panicking_drag_becomes_an_error() {
        assert_eq!(contain_panic(|| Ok::<_, ()>(1)), Ok(1));
        assert_eq!(contain_panic(|| Err::<u8, _>("refused")), Err(()));
        assert_eq!(
            contain_panic(|| -> Result<u8, ()> { panic!("shell item") }),
            Err(())
        );
    }

    #[test]
    fn drag_icon_is_a_decodable_png_for_images_and_other_files() {
        let dir = TempDir::new("drag-icon");
        let picture = dir.0.join("photo.png");
        image::RgbImage::from_pixel(400, 200, image::Rgb([10, 20, 30]))
            .save(&picture)
            .unwrap();
        let size = fs::metadata(&picture).unwrap().len();
        let icon = drag_icon(&picture, "image/png", size).unwrap();
        let decoded = image::load_from_memory(&icon).unwrap();
        assert_eq!(decoded.width(), DRAG_ICON_EDGE);
        assert!(decoded.height() <= DRAG_ICON_EDGE);

        let text = dir.0.join("notes.txt");
        fs::write(&text, b"hello").unwrap();
        let fallback = drag_icon(&text, "text/plain", 5).unwrap();
        assert_eq!(image::guess_format(&fallback).unwrap(), ImageFormat::Png);
        let broken = drag_icon(&text, "image/png", 5).unwrap();
        assert!(image::load_from_memory(&broken).is_ok());
    }

    #[test]
    fn revocation_after_a_first_paired_notification_wipes_history() {
        let dir = TempDir::new("first-paired");
        let bridge = paired(&dir.0);
        let attachment = cached(&dir.0, "mine.txt", b"hello");
        let local = local_attachment_path(&dir.0, &attachment).unwrap();
        assert!(!bridge.pairing_changed("Paired").unwrap());
        let generation = bridge.downloads().generation();
        bridge
            .downloads()
            .record_completed(generation, None, &attachment.id, &local, None, 1)
            .unwrap();
        assert!(bridge.pairing_changed("Removed").unwrap());
        assert!(!dir.0.join(downloads::INDEX_FILE).exists());
        assert!(bridge.downloads().list().unwrap().is_empty());
    }

    #[test]
    fn a_delayed_save_after_a_wipe_copies_nothing_from_a_reused_cache_path() {
        let dir = TempDir::new("delayed-save");
        let bridge = paired(&dir.0);
        let attachment = cached(&dir.0, "mine.txt", b"old");
        let local = local_attachment_path(&dir.0, &attachment).unwrap();
        let before = bridge.downloads().generation();
        bridge.downloads().wipe().unwrap();
        fs::write(&local, b"new").unwrap();

        let target = dir.0.join("copy.txt");
        let recorded = bridge
            .save_local_copy(before, None, &attachment.id, &local, &target)
            .unwrap();
        assert!(recorded.is_none());
        let queued = dir.0.join("queued.txt");
        let saves = vec![(uuid::Uuid::new_v4(), queued.clone())];
        assert_eq!(
            copy_completed_saves(bridge.downloads(), before, &local, saves, |_| {}),
            None
        );
        assert!(!target.exists() && !queued.exists());
        assert!(bridge.downloads().find(&attachment.id).is_none());

        let now = bridge.downloads().generation();
        let saves = vec![(uuid::Uuid::new_v4(), queued.clone())];
        assert_eq!(
            copy_completed_saves(bridge.downloads(), now, &local, saves, |_| {}),
            Some(queued.clone())
        );
        assert_eq!(fs::read(&queued).unwrap(), b"new");
    }

    #[test]
    fn a_save_opened_before_a_reset_never_copies_the_replacement_bytes() {
        let dir = TempDir::new("save-reuse");
        let bridge = paired(&dir.0);
        let attachment = cached(&dir.0, "mine.txt", b"old");
        let local = local_attachment_path(&dir.0, &attachment).unwrap();
        let before = bridge.downloads().generation();
        let input = bridge
            .downloads()
            .when_current(before, || File::open(&local))
            .unwrap()
            .unwrap();
        bridge.downloads().wipe().unwrap();
        let replacement = dir.0.join("replacement");
        fs::write(&replacement, b"new").unwrap();
        fs::rename(&replacement, &local).unwrap();

        let out = dir.0.join("out");
        fs::create_dir(&out).unwrap();
        let target = out.join("copy.txt");
        assert!(!publish_current(bridge.downloads(), before, input, &target).unwrap());
        assert_eq!(fs::read_dir(&out).unwrap().count(), 0);
        assert_eq!(
            bridge
                .downloads()
                .when_current(before, || File::open(&local))
                .map(|_| ()),
            None
        );
    }

    #[test]
    fn a_fetch_after_forgetting_the_pairing_is_never_dispatched() {
        let dir = TempDir::new("forget-fetch");
        let bridge = paired(&dir.0);
        let attachment = cached(&dir.0, "mine.txt", b"hello");
        let generation = bridge.downloads().generation();
        let mut commands = Vec::new();
        bridge
            .leave(|| {
                commands.push("forget");
                Ok(())
            })
            .unwrap();
        let fetched = fetch_remembering(bridge.downloads(), generation, None, attachment, |_| {
            commands.push("fetch");
            Ok(())
        });
        assert_eq!(fetched, Ok(false));
        assert_eq!(commands, ["forget"]);
    }
}
