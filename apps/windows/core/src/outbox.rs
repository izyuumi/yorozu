use crate::{
    events::{ChatError, Message, MessageRef},
    i18n::{self, Locale},
};
use serde::Serialize;
pub const TOO_LONG: &str = "This message is too long. The limit is 60,000 characters.";
pub const RELAY_LIMIT: &str = "Relay message exceeds 1,048,576 bytes.";
pub fn relay_fits(message: &str) -> bool {
    message.len() <= 1_048_576
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "state", content = "reason", rename_all = "snake_case")]
pub enum Mark {
    Queued,
    Sent,
    Delivered,
    Read,
    Failed(String),
}
impl Mark {
    pub fn pending(&self) -> bool {
        matches!(self, Self::Queued | Self::Sent)
    }
    pub fn name(&self) -> &str {
        match self {
            Self::Queued => "queued",
            Self::Sent => "sent",
            Self::Delivered => "delivered",
            Self::Read => "read",
            Self::Failed(_) => "failed",
        }
    }
}
#[derive(Clone, Debug)]
pub struct Row {
    pub message: Message,
    pub mark: Mark,
    pub sig: Option<String>,
    framed_at: Option<std::time::Instant>,
    pub run_failed: bool,
}
pub struct Machine {
    pub rows: Vec<Row>,
    open: bool,
    locale: Locale,
}
impl Default for Machine {
    fn default() -> Self {
        Self::with_locale(Locale::system())
    }
}
impl Machine {
    pub fn with_locale(locale: Locale) -> Self {
        Self {
            rows: Vec::new(),
            open: false,
            locale,
        }
    }
    pub fn set_locale(&mut self, locale: Locale) {
        self.locale = locale;
    }
}
pub enum Event {
    Send(Message),
    Restore(Message, String),
    SessionOpened,
    SessionLost,
    Frame {
        message_id: String,
        sig: String,
    },
    Accepted(String),
    Delivered(MessageRef),
    Recovered(MessageRef),
    Read(MessageRef),
    Error(ChatError),
    Retry {
        conv_id: String,
        message_id: String,
        new_id: String,
    },
    RefusedFrame(String),
}
#[derive(Debug, PartialEq, Eq)]
pub enum Effect {
    Send(Message),
    Refused(String),
}
impl Machine {
    pub fn delivery_overdue(&self, timeout: std::time::Duration) -> bool {
        self.rows.iter().any(|row| {
            row.mark.pending() && row.framed_at.is_some_and(|at| at.elapsed() >= timeout)
        })
    }
    pub fn forget(&mut self, conv_id: &str) {
        self.rows.retain(|r| r.message.conv_id != conv_id);
    }
    pub fn pending(&self, conv_id: &str, id: Option<&str>) -> bool {
        self.rows.iter().any(|r| {
            r.message.conv_id == conv_id
                && id.is_none_or(|id| r.message.message_id == id)
                && r.mark.pending()
        })
    }
    pub fn failed(&self, conv_id: &str, id: &str) -> bool {
        self.rows.iter().any(|r| {
            r.message.conv_id == conv_id
                && r.message.message_id == id
                && matches!(r.mark, Mark::Failed(_))
        })
    }
    pub fn step(&mut self, event: Event) -> Vec<Effect> {
        match event {
            Event::Send(message) => {
                if message.text.trim().is_empty()
                    && message.attachments.as_ref().is_none_or(Vec::is_empty)
                {
                    return vec![];
                }
                if message.text.encode_utf16().count() > 60_000 {
                    return vec![Effect::Refused(
                        i18n::lookup(self.locale, TOO_LONG).to_owned(),
                    )];
                }
                self.rows.push(Row {
                    message: message.clone(),
                    mark: Mark::Queued,
                    sig: None,
                    framed_at: None,
                    run_failed: false,
                });
                if self.open {
                    vec![Effect::Send(message)]
                } else {
                    vec![]
                }
            }
            Event::Restore(message, reason) => {
                self.rows.push(Row {
                    message,
                    mark: Mark::Failed(reason),
                    sig: None,
                    framed_at: None,
                    run_failed: false,
                });
                vec![]
            }
            Event::Retry {
                conv_id,
                message_id,
                new_id,
            } => {
                let Some(row) = self.rows.iter_mut().find(|r| {
                    r.message.conv_id == conv_id
                        && r.message.message_id == message_id
                        && matches!(r.mark, Mark::Failed(_))
                }) else {
                    return vec![];
                };
                row.message.message_id = new_id;
                row.mark = Mark::Queued;
                row.sig = None;
                row.framed_at = None;
                row.run_failed = false;
                if self.open {
                    vec![Effect::Send(row.message.clone())]
                } else {
                    vec![]
                }
            }
            Event::SessionOpened => {
                self.open = true;
                self.rows
                    .iter()
                    .filter(|r| r.mark.pending())
                    .map(|r| Effect::Send(r.message.clone()))
                    .collect()
            }
            Event::SessionLost => {
                self.open = false;
                for row in &mut self.rows {
                    row.sig = None;
                    row.framed_at = None;
                    if row.mark == Mark::Sent {
                        row.mark = Mark::Queued;
                    }
                }
                vec![]
            }
            other => {
                for row in &mut self.rows {
                    match &other {
                        Event::Frame { message_id, sig }
                            if row.message.message_id == *message_id =>
                        {
                            row.framed_at = Some(std::time::Instant::now());
                            row.sig = Some(sig.clone())
                        }
                        Event::Accepted(sig)
                            if self.open
                                && row.sig.as_ref() == Some(sig)
                                && row.mark == Mark::Queued =>
                        {
                            row.mark = Mark::Sent
                        }
                        Event::Delivered(r)
                            if row.message.conv_id == r.conv_id
                                && row.message.message_id == r.message_id
                                && row.mark.pending() =>
                        {
                            row.mark = Mark::Delivered
                        }
                        Event::Recovered(r)
                            if row.message.conv_id == r.conv_id
                                && row.message.message_id == r.message_id
                                && matches!(row.mark, Mark::Failed(_)) =>
                        {
                            row.mark = Mark::Delivered
                        }
                        Event::Read(r)
                            if row.message.conv_id == r.conv_id
                                && row.message.message_id == r.message_id
                                && !matches!(row.mark, Mark::Failed(_)) =>
                        {
                            row.mark = Mark::Read
                        }
                        Event::Error(e)
                            if e.message_id.as_ref() == Some(&row.message.message_id)
                                && e.conv_id.as_ref().is_none_or(|c| c == &row.message.conv_id) =>
                        {
                            if e.code == "bad_request" {
                                row.mark = Mark::Failed(e.message.clone());
                            }
                            if e.code == "run_failed" {
                                row.run_failed = true;
                            }
                        }
                        Event::RefusedFrame(id) if row.message.message_id == *id => {
                            row.mark =
                                Mark::Failed(i18n::lookup(self.locale, RELAY_LIMIT).to_owned())
                        }
                        _ => {}
                    }
                }
                vec![]
            }
        }
    }
}
