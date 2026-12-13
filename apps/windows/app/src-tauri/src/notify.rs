use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use sha2::{Digest, Sha256};
use std::{collections::HashMap, sync::Arc};
use yorozu_core::{
    i18n::{self, Locale},
    model::valid_id,
};

pub const SOUND_THROTTLE_MS: u64 = 10_000;
pub const DELIVERY_SLACK_MS: i64 = 15_000;
pub const MAX_TITLE_CHARS: usize = 80;
pub const MAX_BODY_CHARS: usize = 180;

pub type OpenConversationCallback = Arc<dyn Fn(String) + Send + Sync>;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ReplyNotification {
    pub conv_id: String,
    pub title: String,
    pub text: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PreparedNotification {
    pub identifier: String,
    pub conv_id: String,
    pub thread_id: String,
    pub title: String,
    pub body: String,
    pub play_sound: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DeliveredRecord {
    pub identifier: String,
    pub thread_id: String,
    pub conv_id: Option<String>,
    pub delivered_at_ms: i64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DeliveryAction {
    Suppressed,
    RequestAuthorization,
    DeliverNow(PreparedNotification),
}

pub trait Notifier: Send + Sync {
    fn notify_reply(&self, reply: ReplyNotification);
    fn remove_delivered(&self, conv_id: &str, read_up_to_ms: Option<i64>);
    fn set_focused(&self, focused: bool);
}

pub struct AppNotifier(pub Option<Arc<dyn Notifier>>);

impl AppNotifier {
    pub fn set_focused(&self, focused: bool) {
        if let Some(notifier) = &self.0 {
            notifier.set_focused(focused);
        }
    }
}

pub fn thread_ref(conv_id: &str) -> String {
    let digest = Sha256::digest(conv_id.as_bytes());
    URL_SAFE_NO_PAD.encode(digest).chars().take(8).collect()
}

pub fn request_identifier(conv_id: &str) -> String {
    format!("reply:{conv_id}")
}

pub fn format_title_for(locale: Locale, title: &str) -> String {
    let source = if title.trim().is_empty() {
        i18n::lookup(locale, "New conversation")
    } else {
        title
    };
    source.chars().take(MAX_TITLE_CHARS).collect()
}

pub fn format_title(title: &str) -> String {
    format_title_for(Locale::system(), title)
}

pub fn format_body(text: &str) -> String {
    text.split(|c: char| {
        matches!(
            c,
            '\n' | '\r' | '\u{000B}' | '\u{000C}' | '\u{0085}' | '\u{2028}' | '\u{2029}'
        )
    })
    .map(str::trim)
    .find(|line| !line.is_empty())
    .unwrap_or("")
    .chars()
    .take(MAX_BODY_CHARS)
    .collect()
}

pub fn matching_delivered_ids(
    conv_id: &str,
    read_up_to_ms: Option<i64>,
    delivered: &[DeliveredRecord],
) -> Vec<String> {
    let target_thread = thread_ref(conv_id);
    let cutoff = read_up_to_ms.map(|ts| ts.saturating_add(DELIVERY_SLACK_MS));
    delivered
        .iter()
        .filter(|record| {
            record.thread_id == target_thread || record.conv_id.as_deref() == Some(conv_id)
        })
        .filter(|record| cutoff.is_none_or(|limit| record.delivered_at_ms <= limit))
        .map(|record| record.identifier.clone())
        .collect()
}

#[derive(Clone, Debug)]
struct PendingDelivery {
    prepared: PreparedNotification,
    delivered_at_ms: i64,
}

#[derive(Default)]
enum AuthState {
    #[default]
    Unrequested,
    Pending(Vec<PendingDelivery>),
    Completed,
}

#[derive(Default)]
pub struct Bookkeeper {
    focused: bool,
    auth_state: AuthState,
    last_sound: HashMap<String, u64>,
    delivered: HashMap<String, DeliveredRecord>,
    known_threads: HashMap<String, String>,
}

impl Bookkeeper {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn set_focused(&mut self, focused: bool) {
        self.focused = focused;
    }

    pub fn is_focused(&self) -> bool {
        self.focused
    }

    pub fn prepare_reply(
        &mut self,
        reply: &ReplyNotification,
        monotonic_ms: u64,
        wall_ms: i64,
    ) -> PreparedNotification {
        let thread_id = thread_ref(&reply.conv_id);
        let identifier = request_identifier(&reply.conv_id);
        let play_sound = self
            .last_sound
            .get(&reply.conv_id)
            .is_none_or(|&prev| monotonic_ms.saturating_sub(prev) >= SOUND_THROTTLE_MS);
        if play_sound {
            self.last_sound.insert(reply.conv_id.clone(), monotonic_ms);
        }
        self.known_threads
            .insert(thread_id.clone(), reply.conv_id.clone());
        self.delivered.insert(
            identifier.clone(),
            DeliveredRecord {
                identifier: identifier.clone(),
                thread_id: thread_id.clone(),
                conv_id: Some(reply.conv_id.clone()),
                delivered_at_ms: wall_ms,
            },
        );
        PreparedNotification {
            identifier,
            conv_id: reply.conv_id.clone(),
            thread_id,
            title: format_title(&reply.title),
            body: format_body(&reply.text),
            play_sound,
        }
    }

    pub fn enqueue_reply(
        &mut self,
        reply: &ReplyNotification,
        monotonic_ms: u64,
        wall_ms: i64,
    ) -> DeliveryAction {
        if self.focused {
            return DeliveryAction::Suppressed;
        }
        let prepared = self.prepare_reply(reply, monotonic_ms, wall_ms);
        match &mut self.auth_state {
            AuthState::Unrequested => {
                self.auth_state = AuthState::Pending(vec![PendingDelivery {
                    prepared,
                    delivered_at_ms: wall_ms,
                }]);
                DeliveryAction::RequestAuthorization
            }
            AuthState::Pending(queue) => {
                if let Some(existing) = queue
                    .iter_mut()
                    .find(|item| item.prepared.identifier == prepared.identifier)
                {
                    let play_sound = existing.prepared.play_sound || prepared.play_sound;
                    existing.prepared = PreparedNotification {
                        play_sound,
                        ..prepared
                    };
                    existing.delivered_at_ms = wall_ms;
                } else {
                    queue.push(PendingDelivery {
                        prepared,
                        delivered_at_ms: wall_ms,
                    });
                }
                DeliveryAction::Suppressed
            }
            AuthState::Completed => DeliveryAction::DeliverNow(prepared),
        }
    }

    pub fn finish_authorization(&mut self, granted: bool) -> Vec<PreparedNotification> {
        let pending = match std::mem::replace(&mut self.auth_state, AuthState::Completed) {
            AuthState::Pending(queue) => queue,
            AuthState::Unrequested | AuthState::Completed => Vec::new(),
        };
        if !granted || self.focused {
            for item in &pending {
                self.delivered.remove(&item.prepared.identifier);
            }
            return Vec::new();
        }
        pending.into_iter().map(|item| item.prepared).collect()
    }

    pub fn remove_delivered(&mut self, conv_id: &str, read_up_to_ms: Option<i64>) -> Vec<String> {
        let records: Vec<DeliveredRecord> = self.delivered.values().cloned().collect();
        let ids = matching_delivered_ids(conv_id, read_up_to_ms, &records);
        for id in &ids {
            self.delivered.remove(id);
        }
        if let AuthState::Pending(queue) = &mut self.auth_state {
            let pending_records: Vec<DeliveredRecord> = queue
                .iter()
                .map(|item| DeliveredRecord {
                    identifier: item.prepared.identifier.clone(),
                    thread_id: item.prepared.thread_id.clone(),
                    conv_id: Some(item.prepared.conv_id.clone()),
                    delivered_at_ms: item.delivered_at_ms,
                })
                .collect();
            let drop_ids = matching_delivered_ids(conv_id, read_up_to_ms, &pending_records);
            if !drop_ids.is_empty() {
                queue.retain(|item| !drop_ids.contains(&item.prepared.identifier));
            }
        }
        ids
    }

    pub fn resolve_conversation(
        &self,
        conv_id: Option<&str>,
        thread_id: Option<&str>,
    ) -> Option<String> {
        if let Some(id) = conv_id {
            if valid_id(id) {
                return Some(id.to_owned());
            }
        }
        thread_id
            .and_then(|ref_id| self.known_threads.get(ref_id))
            .filter(|id| valid_id(id))
            .cloned()
    }

    pub fn delivered_count(&self) -> usize {
        self.delivered.len()
    }
}

#[cfg(not(target_os = "macos"))]
struct NoopNotifier;

#[cfg(not(target_os = "macos"))]
impl Notifier for NoopNotifier {
    fn notify_reply(&self, _: ReplyNotification) {}
    fn remove_delivered(&self, _: &str, _: Option<i64>) {}
    fn set_focused(&self, _: bool) {}
}

pub fn create(on_open: OpenConversationCallback) -> Arc<dyn Notifier> {
    #[cfg(target_os = "macos")]
    {
        Arc::new(crate::notify_macos::MacNotifier::new(on_open))
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = on_open;
        Arc::new(NoopNotifier)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn reply(conv_id: &str, title: &str, text: &str) -> ReplyNotification {
        ReplyNotification {
            conv_id: conv_id.into(),
            title: title.into(),
            text: text.into(),
        }
    }

    #[test]
    fn thread_ref_matches_swift_and_plugin_vectors() {
        assert_eq!(thread_ref(""), "47DEQpj8");
        assert_eq!(thread_ref("conv-1"), "NlJP2PZ0");
        assert_eq!(
            thread_ref("123e4567-e89b-12d3-a456-426614174000"),
            "mGwNyVbc"
        );
        assert_ne!(thread_ref("conv-1"), thread_ref("conv-2"));
        assert_eq!(request_identifier("conv-1"), "reply:conv-1");
    }

    #[test]
    fn title_and_body_formatting_match_push_swift() {
        assert_eq!(format_title_for(Locale::En, ""), "New conversation");
        assert_eq!(format_title_for(Locale::En, "   \t "), "New conversation");
        assert_eq!(format_title_for(Locale::Ja, ""), "新しい会話");
        let long_title = "語".repeat(95);
        assert_eq!(format_title(&long_title).chars().count(), MAX_TITLE_CHARS);

        assert_eq!(
            format_body("\n  \r\n   First line  \nSecond line"),
            "First line"
        );
        assert_eq!(format_body("   \n\t\r\u{2028}  "), "");
        let long_body = "あ".repeat(220);
        assert_eq!(format_body(&long_body).chars().count(), MAX_BODY_CHARS);
    }

    #[test]
    fn sound_throttle_is_ten_seconds_per_conversation() {
        let mut bookkeeper = Bookkeeper::new();

        let first = bookkeeper.prepare_reply(&reply("conv-a", "A", "one"), 1_000, 100_000);
        assert!(first.play_sound);
        assert_eq!(first.identifier, "reply:conv-a");
        assert_eq!(first.thread_id, thread_ref("conv-a"));

        let same_ms = bookkeeper.prepare_reply(&reply("conv-a", "A", "two"), 1_000, 100_000);
        assert!(!same_ms.play_sound);

        let mid = bookkeeper.prepare_reply(&reply("conv-a", "A", "three"), 6_000, 105_000);
        assert!(!mid.play_sound);

        let just_before = bookkeeper.prepare_reply(&reply("conv-a", "A", "four"), 10_999, 109_999);
        assert!(!just_before.play_sound);

        let other_conv = bookkeeper.prepare_reply(&reply("conv-b", "B", "hi"), 6_500, 105_500);
        assert!(other_conv.play_sound);

        let after_window = bookkeeper.prepare_reply(&reply("conv-a", "A", "five"), 11_000, 110_000);
        assert!(after_window.play_sound);

        let throttled_again =
            bookkeeper.prepare_reply(&reply("conv-a", "A", "six"), 20_999, 119_999);
        assert!(!throttled_again.play_sound);

        let allowed_again =
            bookkeeper.prepare_reply(&reply("conv-a", "A", "seven"), 21_000, 120_000);
        assert!(allowed_again.play_sound);
    }

    #[test]
    fn focused_replies_are_suppressed_without_burning_throttle_or_auth() {
        let mut bookkeeper = Bookkeeper::new();
        bookkeeper.set_focused(true);
        assert!(bookkeeper.is_focused());

        assert_eq!(
            bookkeeper.enqueue_reply(&reply("conv-a", "A", "while focused"), 1_000, 100_000),
            DeliveryAction::Suppressed
        );
        assert_eq!(bookkeeper.delivered_count(), 0);

        bookkeeper.set_focused(false);
        assert_eq!(
            bookkeeper.enqueue_reply(&reply("conv-a", "A", "now background"), 2_000, 101_000),
            DeliveryAction::RequestAuthorization
        );
        let ready = bookkeeper.finish_authorization(true);
        assert_eq!(ready.len(), 1);
        assert!(ready[0].play_sound);
        assert_eq!(ready[0].body, "now background");
    }

    #[test]
    fn authorization_requests_once_coalesces_pending_and_respects_remove_on_read() {
        let mut bookkeeper = Bookkeeper::new();

        assert_eq!(
            bookkeeper.enqueue_reply(&reply("conv-a", "A", "first"), 0, 50_000),
            DeliveryAction::RequestAuthorization
        );
        assert_eq!(
            bookkeeper.enqueue_reply(&reply("conv-a", "A", "second"), 2_000, 52_000),
            DeliveryAction::Suppressed
        );
        assert_eq!(
            bookkeeper.enqueue_reply(&reply("conv-b", "B", "other"), 3_000, 53_000),
            DeliveryAction::Suppressed
        );

        let removed = bookkeeper.remove_delivered("conv-b", None);
        assert_eq!(removed, vec!["reply:conv-b".to_owned()]);

        let granted = bookkeeper.finish_authorization(true);
        assert_eq!(granted.len(), 1);
        assert_eq!(granted[0].conv_id, "conv-a");
        assert_eq!(granted[0].body, "second");
        assert!(granted[0].play_sound);

        let next = bookkeeper.enqueue_reply(&reply("conv-c", "C", "after auth"), 4_000, 54_000);
        assert!(matches!(
            next,
            DeliveryAction::DeliverNow(ref prepared)
                if prepared.conv_id == "conv-c" && prepared.play_sound
        ));
    }

    #[test]
    fn denied_authorization_clears_pending_delivered_bookkeeping() {
        let mut bookkeeper = Bookkeeper::new();
        assert_eq!(
            bookkeeper.enqueue_reply(&reply("conv-a", "A", "hello"), 0, 10_000),
            DeliveryAction::RequestAuthorization
        );
        assert_eq!(bookkeeper.delivered_count(), 1);
        assert!(bookkeeper.finish_authorization(false).is_empty());
        assert_eq!(bookkeeper.delivered_count(), 0);
    }

    #[test]
    fn remove_on_read_matches_thread_id_conv_id_and_delivery_slack() {
        let delivered = vec![
            DeliveredRecord {
                identifier: "by-thread".into(),
                thread_id: thread_ref("conv-a"),
                conv_id: None,
                delivered_at_ms: 100_000,
            },
            DeliveredRecord {
                identifier: "by-userinfo-within-slack".into(),
                thread_id: "unrelated".into(),
                conv_id: Some("conv-a".into()),
                delivered_at_ms: 115_000,
            },
            DeliveredRecord {
                identifier: "after-slack".into(),
                thread_id: thread_ref("conv-a"),
                conv_id: Some("conv-a".into()),
                delivered_at_ms: 115_001,
            },
            DeliveredRecord {
                identifier: "other-conv".into(),
                thread_id: thread_ref("conv-b"),
                conv_id: Some("conv-b".into()),
                delivered_at_ms: 90_000,
            },
        ];

        assert_eq!(
            matching_delivered_ids("conv-a", Some(100_000), &delivered),
            vec!["by-thread", "by-userinfo-within-slack"]
        );
        assert_eq!(
            matching_delivered_ids("conv-a", None, &delivered),
            vec!["by-thread", "by-userinfo-within-slack", "after-slack"]
        );
        assert_eq!(
            matching_delivered_ids("conv-b", Some(100_000), &delivered),
            vec!["other-conv"]
        );
    }

    #[test]
    fn bookkeeper_tracks_and_removes_delivered_on_read_and_resolves_clicks() {
        let conv_a = "123e4567-e89b-12d3-a456-426614174000";
        let conv_b = "123e4567-e89b-12d3-a456-426614174001";
        let conv_direct = "123e4567-e89b-12d3-a456-426614174002";

        let mut bookkeeper = Bookkeeper::new();
        bookkeeper.prepare_reply(&reply(conv_a, "A", "old"), 0, 100_000);
        bookkeeper.prepare_reply(&reply(conv_b, "B", "b"), 1_000, 101_000);
        assert_eq!(bookkeeper.delivered_count(), 2);

        bookkeeper.prepare_reply(&reply(conv_a, "A", "newer"), 5_000, 200_000);
        assert_eq!(bookkeeper.delivered_count(), 2);

        assert!(bookkeeper
            .remove_delivered(conv_a, Some(100_000))
            .is_empty());
        assert_eq!(bookkeeper.delivered_count(), 2);

        assert_eq!(
            bookkeeper.remove_delivered(conv_a, Some(185_000)),
            vec![format!("reply:{conv_a}")]
        );
        assert_eq!(bookkeeper.delivered_count(), 1);

        assert_eq!(
            bookkeeper.remove_delivered(conv_b, None),
            vec![format!("reply:{conv_b}")]
        );
        assert_eq!(bookkeeper.delivered_count(), 0);

        assert_eq!(
            bookkeeper.resolve_conversation(Some(conv_direct), None),
            Some(conv_direct.into())
        );
        assert_eq!(
            bookkeeper.resolve_conversation(Some("not-a-uuid"), None),
            None
        );
        assert_eq!(
            bookkeeper.resolve_conversation(Some("not-a-uuid"), Some(&thread_ref(conv_a))),
            Some(conv_a.into())
        );
        assert_eq!(
            bookkeeper.resolve_conversation(None, Some(&thread_ref(conv_b))),
            Some(conv_b.into())
        );
        assert_eq!(bookkeeper.resolve_conversation(None, Some("unknown")), None);
    }
}
