use crate::{
    connection::{Machine, State, Terminal},
    i18n::{self, Locale},
    pairing::{S14, S9},
};
pub const PQ_OLDER_PLUGIN: &str =
    "Your Mac's Yorozu plugin is older than this app. Update it to reconnect.";
pub const CONNECTING: &str = "Connecting…";
pub const HOST_OFFLINE: &str = "Your host is offline.";
pub const HOST_UNRESPONSIVE: &str =
    "Your host isn't answering. Check that its Yorozu plugin is up to date and that this PC's clock is right.";
pub const CONNECTING_HOST: &str = "Connecting to your host…";
pub fn text_for(locale: Locale, m: &Machine) -> Option<String> {
    let key = match m.state {
        State::Dialing
        | State::AwaitNonce
        | State::Joining
        | State::Backoff
        | State::Handshaking { .. }
            if m.pq_error.is_some() =>
        {
            PQ_OLDER_PLUGIN
        }
        State::Dialing | State::AwaitNonce | State::Joining | State::Backoff => CONNECTING,
        State::Joined => HOST_OFFLINE,
        State::Handshaking { .. } if m.inits >= 3 => HOST_UNRESPONSIVE,
        State::Handshaking { .. } => CONNECTING_HOST,
        State::Idle(Some(Terminal::UpdateRequired)) => S9,
        State::Idle(Some(Terminal::Replaced)) => S14,
        _ => return None,
    };
    Some(i18n::lookup(locale, key).to_owned())
}
pub fn text(m: &Machine) -> Option<String> {
    text_for(Locale::system(), m)
}
pub fn last_close(m: &Machine) -> Option<String> {
    match m.state {
        State::Dialing | State::AwaitNonce | State::Joining | State::Backoff => {
            let (code, reason) = m.last_close.as_ref()?;
            Some(if reason.is_empty() {
                code.to_string()
            } else {
                format!("{code} {reason}")
            })
        }
        _ => None,
    }
}
