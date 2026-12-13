mod pq;
mod transfer_wire;
use serde_json::{json, Value};
use std::{
    fs,
    io::{self, BufRead},
    path::PathBuf,
    sync::Arc,
};
use yorozu_core::{
    driver::{Command, Driver, Notification, Options},
    i18n::Locale,
    model::Attachment,
    platform::SystemPlatform,
    store::{PlainProtector, Standing},
    transfer::OutgoingFile,
};
#[tokio::main]
async fn main() {
    let args: Vec<_> = std::env::args().collect();
    if let [_, mode, host, room] = args.as_slice() {
        if mode == "--pq-wire" {
            pq::run(host, room);
            return;
        }
    }
    if let [_, mode, fixtures_dir] = args.as_slice() {
        if mode == "--transfer-wire" {
            transfer_wire::run(fixtures_dir);
            return;
        }
    }
    let dir = args
        .windows(2)
        .find(|w| w.first().is_some_and(|s| s == "--dir"))
        .and_then(|w| w.get(1))
        .map(PathBuf::from);
    let Some(dir) = dir else {
        eprintln!("--dir DIR required");
        std::process::exit(2);
    };
    let exit_joined = args.iter().any(|s| s == "--exit-after-joined-persist");
    let options = Options {
        fast: args.iter().any(|s| s == "--fast"),
        ..Options::default()
    };
    let locale = args
        .windows(2)
        .find(|w| w.first().is_some_and(|s| s == "--locale"))
        .and_then(|w| w.get(1))
        .map(|raw| Locale::resolve([raw.as_str()]))
        .unwrap_or(Locale::En);
    let protector = Box::new(PlainProtector);
    let (handle, driver) = Driver::new(
        Arc::new(SystemPlatform { dir }),
        protector,
        options,
        "probe",
        move |event| {
            let value = match event {
                Notification::Pairing(state) => json!({"ev":"pairing","state":state}),
                Notification::Connection(state) => json!({"ev":"conn","state":state}),
                Notification::Close(code, reason) => {
                    json!({"ev":"close","code":code,"reason":reason})
                }
                Notification::Notice { state, text } => {
                    json!({"ev":"pairing","state":state,"notice":text})
                }
                Notification::File {
                    standing,
                    has_token,
                    has_secret,
                } => {
                    let value = json!({"ev":"file","standing":standing,"hasToken":has_token,"hasSecret":has_secret});
                    if exit_joined && standing == Standing::Known && has_secret {
                        println!("{value}");
                        std::process::exit(0);
                    }
                    value
                }
                Notification::Chat(value) => value,
                Notification::Read {
                    conv_id,
                    read_up_to,
                } => json!({"ev":"read","convId":conv_id,"readUpTo":read_up_to}),
                Notification::Changed(_) | Notification::Reply { .. } => return,
            };
            println!("{value}");
        },
    );
    let driver = driver.with_locale(locale);
    let reader = handle.clone();
    std::thread::spawn(move || {
        'stdin: for line in io::stdin().lock().lines() {
            let Ok(line) = line else {
                break;
            };
            let Ok(value) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            let command = match value.get("cmd").and_then(Value::as_str) {
                Some("pair") => {
                    if let Some(link) = value.get("link").and_then(Value::as_str) {
                        let _ = reader.command(Command::SubmitLink(link.into()));
                        Command::Confirm
                    } else {
                        continue;
                    }
                }
                Some("new") => Command::NewConversation(None),
                Some("open") => Command::OpenConversation(
                    value
                        .get("convId")
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                ),
                Some("older") => match value.get("convId").and_then(Value::as_str) {
                    Some(id) => Command::LoadOlder(id.into()),
                    None => continue,
                },
                Some("send") => match (
                    value.get("convId").and_then(Value::as_str),
                    value.get("text").and_then(Value::as_str),
                ) {
                    (Some(id), Some(text)) => Command::SendMessage {
                        conv_id: id.into(),
                        text: text.into(),
                        drop_on_accepted: value.get("dropOn").and_then(Value::as_str)
                            == Some("accepted"),
                    },
                    _ => continue,
                },
                Some("send_files") => {
                    let Some(conv_id) = value.get("convId").and_then(Value::as_str) else {
                        eprintln!("send_files: expected a conversation ID");
                        continue;
                    };
                    let text = value
                        .get("text")
                        .and_then(Value::as_str)
                        .unwrap_or_default();
                    let Some(raw_files) = value.get("files").and_then(Value::as_array) else {
                        eprintln!("send_files: expected a files array");
                        continue;
                    };
                    let mut files = Vec::with_capacity(raw_files.len());
                    for entry in raw_files {
                        let name = entry
                            .get("name")
                            .and_then(Value::as_str)
                            .unwrap_or_default()
                            .to_owned();
                        let mime = entry
                            .get("mime")
                            .and_then(Value::as_str)
                            .unwrap_or("application/octet-stream")
                            .to_owned();
                        let bytes = if let Some(path) = entry.get("path").and_then(Value::as_str) {
                            match fs::read(path) {
                                Ok(bytes) => bytes,
                                Err(error) => {
                                    eprintln!(
                                        "send_files: could not read attachment {} ({:?}); no files sent",
                                        files.len() + 1,
                                        error.kind()
                                    );
                                    continue 'stdin;
                                }
                            }
                        } else if let Some(inline) = entry.get("text").and_then(Value::as_str) {
                            inline.as_bytes().to_vec()
                        } else {
                            Vec::new()
                        };
                        files.push(OutgoingFile { name, mime, bytes });
                    }
                    Command::SendAttachments {
                        conv_id: conv_id.into(),
                        text: text.into(),
                        files,
                    }
                }
                Some("fetch") => {
                    let Some(raw) = value.get("attachment") else {
                        eprintln!("fetch: missing attachment");
                        continue;
                    };
                    let Ok(attachment) = serde_json::from_value::<Attachment>(raw.clone()) else {
                        eprintln!("fetch: invalid attachment");
                        continue;
                    };
                    Command::FetchAttachment(attachment)
                }
                Some("transfers") => {
                    let snapshot = reader.snapshot();
                    println!(
                        "{}",
                        json!({
                            "ev": "transfers",
                            "transfers": snapshot.transfers,
                            "attachmentsAvailable": snapshot.attachments_available,
                            "mediaMaxBytes": snapshot.media_max_bytes,
                            "open": snapshot.open,
                        })
                    );
                    continue;
                }
                Some("devices") => Command::RefreshDevices,
                Some("invite") => Command::RequestInvite,
                Some("remove") => match value.get("id").and_then(Value::as_str) {
                    Some(id) => Command::RemoveDevice(id.into()),
                    None => continue,
                },
                Some("push") => match (
                    value.get("id").and_then(Value::as_str),
                    value.get("on").and_then(Value::as_bool),
                ) {
                    (Some(id), Some(push)) => Command::SetDevicePush {
                        id: id.into(),
                        push,
                    },
                    _ => continue,
                },
                Some("revoke_self") => Command::RevokeThisDevice,
                Some("react") => match (
                    value.get("convId").and_then(Value::as_str),
                    value.get("messageId").and_then(Value::as_str),
                    value.get("emoji").and_then(Value::as_str),
                ) {
                    (Some(conv_id), Some(message_id), Some(emoji)) => Command::React {
                        conv_id: conv_id.into(),
                        message_id: message_id.into(),
                        emoji: emoji.into(),
                    },
                    _ => continue,
                },
                Some("host") => {
                    let snapshot = reader.snapshot();
                    println!(
                        "{}",
                        json!({"ev":"host","host":snapshot.host,"notice":snapshot.notice})
                    );
                    continue;
                }
                Some("dismiss") => Command::DismissSignIn(
                    value
                        .get("ids")
                        .and_then(Value::as_array)
                        .into_iter()
                        .flatten()
                        .filter_map(Value::as_str)
                        .map(str::to_owned)
                        .collect(),
                ),
                Some("erase") => match value.get("convId").and_then(Value::as_str) {
                    Some(id) => Command::Erase(id.into()),
                    None => continue,
                },
                Some("rename") => match (
                    value.get("convId").and_then(Value::as_str),
                    value.get("title").and_then(Value::as_str),
                ) {
                    (Some(id), Some(title)) => Command::Rename {
                        conv_id: id.into(),
                        title: title.into(),
                    },
                    _ => continue,
                },
                Some("search") => match value.get("query").and_then(Value::as_str) {
                    Some(query) => Command::Search(query.into()),
                    None => continue,
                },
                Some("resend") => match (
                    value.get("convId").and_then(Value::as_str),
                    value.get("originalMessageId").and_then(Value::as_str),
                    value.get("itemId").and_then(Value::as_str),
                ) {
                    (Some(conv_id), Some(original_message_id), Some(item_id)) => {
                        Command::ResendMessage {
                            conv_id: conv_id.into(),
                            original_message_id: original_message_id.into(),
                            item_id: item_id.into(),
                        }
                    }
                    _ => continue,
                },
                Some("snapshot") => {
                    let snapshot = reader.snapshot();
                    let mut value = json!({
                        "ev": "snapshot",
                        "list": snapshot.list,
                        "unread": snapshot.unread,
                        "open": snapshot.open,
                        "canPatch": snapshot.can_patch,
                        "replaced": snapshot.replaced,
                        "status": snapshot.status,
                        "pairing": snapshot.pairing,
                    });
                    if let Some(search) = snapshot.search {
                        value["search"] = json!(search);
                    }
                    println!("{value}");
                    continue;
                }
                Some("retry") => Command::Retry,
                Some("crons") => Command::RefreshCrons,
                Some("focus") => Command::Focus(value.get("focused") == Some(&Value::Bool(true))),
                Some("forget") => Command::Forget,
                Some("drop") => Command::Drop,
                Some("quit") => Command::Quit,
                Some(cmd) => {
                    println!("{}", json!({"ev":"unsupported","cmd":cmd}));
                    continue;
                }
                _ => continue,
            };
            if reader.command(command).is_err() {
                return;
            }
        }
        let _ = reader.command(Command::Quit);
    });
    driver.run().await;
}
