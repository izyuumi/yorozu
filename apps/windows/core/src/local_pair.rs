use crate::{
    direct::{new_nonce, verify_probe_key},
    frame::{b64, unb64},
    link::Link,
    platform::Platform,
};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::Read,
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    sync::Arc,
    time::Duration,
};
use tokio::net::TcpStream;
use tokio_tungstenite::{
    connect_async_with_config,
    tungstenite::{protocol::WebSocketConfig, Message},
    MaybeTlsStream, WebSocketStream,
};
use zeroize::Zeroizing;

pub const TIMEOUT: Duration = Duration::from_secs(5);
pub const MAX_FILE_BYTES: u64 = 4096;
const MAX_MESSAGE_BYTES: usize = 64 << 10;

pub const NOTICE_NOT_FOUND: &str = "No OpenClaw Gateway with Yorozu was found on this Mac.";
pub const NOTICE_HOST_FAILED: &str =
    "The Gateway on this Mac couldn’t make a pairing code. Check `openclaw channels status`.";
pub const NOTICE_FILE: &str =
    "The Gateway on this Mac answered, but its pairing file couldn’t be read or doesn’t match it.";

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Found {
    pub path: String,
    pub room: String,
    pub url: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Failure {
    NotFound,
    HostFailed,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FileFailure {
    NotAbsolute,
    Unreadable,
    NotPrivate,
    TooLarge,
    Malformed,
    WrongHost,
}

pub fn urls(port: u16) -> [String; 2] {
    [
        format!("ws://127.0.0.1:{port}"),
        format!("ws://[::1]:{port}"),
    ]
}

pub async fn find(
    port: u16,
    timeout: Duration,
    platform: Arc<dyn Platform>,
) -> Result<Found, Failure> {
    let mut failure = Failure::NotFound;
    for url in urls(port) {
        match tokio::time::timeout(timeout, ask(&url, platform.as_ref())).await {
            Ok(Ok(found)) => return Ok(found),
            Ok(Err(Failure::HostFailed)) => failure = Failure::HostFailed,
            _ => {}
        }
    }
    Err(failure)
}

async fn exchange(
    socket: &mut WebSocketStream<MaybeTlsStream<TcpStream>>,
    message: Value,
) -> Result<Value, Failure> {
    socket
        .send(Message::Text(message.to_string().into()))
        .await
        .map_err(|_| Failure::NotFound)?;
    loop {
        match socket.next().await {
            Some(Ok(Message::Text(text))) => {
                return serde_json::from_str::<Value>(&text)
                    .ok()
                    .filter(Value::is_object)
                    .ok_or(Failure::NotFound)
            }
            Some(Ok(Message::Ping(_) | Message::Pong(_))) => {}
            _ => return Err(Failure::NotFound),
        }
    }
}

async fn ask(url: &str, platform: &dyn Platform) -> Result<Found, Failure> {
    let config = WebSocketConfig::default()
        .max_message_size(Some(MAX_MESSAGE_BYTES))
        .max_frame_size(Some(MAX_MESSAGE_BYTES));
    let (mut socket, _) = connect_async_with_config(url, Some(config), false)
        .await
        .map_err(|_| Failure::NotFound)?;
    let nonce = new_nonce(platform);
    let answer = exchange(&mut socket, json!({"type":"probe","nonce":nonce})).await?;
    let text = |value: &Value, key: &str| value.get(key).and_then(Value::as_str).map(str::to_owned);
    let (Some("probe"), Some(pubkey), Some(sig)) = (
        answer.get("type").and_then(Value::as_str),
        text(&answer, "pubkey"),
        text(&answer, "sig"),
    ) else {
        return Err(Failure::NotFound);
    };
    let room = b64(Sha256::digest(unb64(&pubkey).ok_or(Failure::NotFound)?));
    verify_probe_key(&room, &nonce, &pubkey, &sig).ok_or(Failure::NotFound)?;
    let reply = exchange(&mut socket, json!({"type":"local_pair"})).await?;
    if reply.get("type").and_then(Value::as_str) != Some("local_pair") {
        return Err(Failure::NotFound);
    }
    let path = text(&reply, "path")
        .filter(|path| path.starts_with('/'))
        .ok_or(Failure::HostFailed)?;
    let _ = socket.close(None).await;
    Ok(Found {
        path,
        room,
        url: url.to_owned(),
    })
}

pub fn read_file(path: &str, room: &str) -> Result<Link, FileFailure> {
    read_file_as(path, room, unsafe { libc::getuid() })
}

pub fn read_file_as(path: &str, room: &str, uid: u32) -> Result<Link, FileFailure> {
    if !path.starts_with('/') {
        return Err(FileFailure::NotAbsolute);
    }
    let named = fs::symlink_metadata(path).map_err(|_| FileFailure::Unreadable)?;
    if !named.file_type().is_file() {
        return Err(FileFailure::NotPrivate);
    }
    let file = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .map_err(|_| FileFailure::Unreadable)?;
    let opened = file.metadata().map_err(|_| FileFailure::Unreadable)?;
    if !opened.file_type().is_file()
        || opened.dev() != named.dev()
        || opened.ino() != named.ino()
        || opened.uid() != uid
        || opened.mode() & 0o077 != 0
    {
        return Err(FileFailure::NotPrivate);
    }
    if opened.len() > MAX_FILE_BYTES {
        return Err(FileFailure::TooLarge);
    }
    let mut bytes = Zeroizing::new(Vec::new());
    file.take(MAX_FILE_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| FileFailure::Unreadable)?;
    if bytes.len() as u64 > MAX_FILE_BYTES {
        return Err(FileFailure::TooLarge);
    }
    let link = std::str::from_utf8(&bytes)
        .ok()
        .and_then(|text| Link::parse_native(text).ok())
        .ok_or(FileFailure::Malformed)?;
    if link.room != room {
        return Err(FileFailure::WrongHost);
    }
    Ok(link)
}

pub async fn pair(
    port: u16,
    timeout: Duration,
    platform: Arc<dyn Platform>,
) -> Result<(Link, String), &'static str> {
    let found = find(port, timeout, platform)
        .await
        .map_err(|failure| match failure {
            Failure::NotFound => NOTICE_NOT_FOUND,
            Failure::HostFailed => NOTICE_HOST_FAILED,
        })?;
    read_file(&found.path, &found.room)
        .map(|link| (link, found.url))
        .map_err(|_| NOTICE_FILE)
}
