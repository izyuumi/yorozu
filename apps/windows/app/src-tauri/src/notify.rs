use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use sha2::{Digest, Sha256};
use std::{collections::HashMap, sync::Arc};
use unicode_segmentation::UnicodeSegmentation;
use yorozu_core::{
    i18n::{self, Locale},
    model::valid_id,
};

pub const SOUND_THROTTLE_MS: i64 = 10_000;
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
    Dispatch,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Authorization {
    Granted,
    Denied,
    Failed,
}

impl Authorization {
    pub fn from_response(granted: bool, has_error: bool) -> Self {
        if has_error {
            Self::Failed
        } else if granted {
            Self::Granted
        } else {
            Self::Denied
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum Operation {
    Submit(PreparedNotification),
    Clear(Option<i64>),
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
    let mut encoded = URL_SAFE_NO_PAD.encode(digest);
    encoded.truncate(8);
    encoded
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
    source.graphemes(true).take(MAX_TITLE_CHARS).collect()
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
    .graphemes(true)
    .take(MAX_BODY_CHARS)
    .collect()
}

fn covered_by_read(at_ms: i64, read_up_to_ms: Option<i64>) -> bool {
    read_up_to_ms.is_none_or(|ts| at_ms <= ts.saturating_add(DELIVERY_SLACK_MS))
}

pub fn matching_delivered_ids(
    conv_id: &str,
    read_up_to_ms: Option<i64>,
    delivered: &[DeliveredRecord],
) -> Vec<String> {
    let target_thread = thread_ref(conv_id);
    delivered
        .iter()
        .filter(|record| {
            record.thread_id == target_thread || record.conv_id.as_deref() == Some(conv_id)
        })
        .filter(|record| covered_by_read(record.delivered_at_ms, read_up_to_ms))
        .map(|record| record.identifier.clone())
        .collect()
}

struct PendingDelivery {
    prepared: PreparedNotification,
    queued_at_ms: i64,
}

#[derive(Default, PartialEq, Eq)]
enum AuthState {
    #[default]
    Unrequested,
    Pending,
    Completed,
}

enum InFlight {
    Clearing,
    Silent,
    Audible { submitted_at_ms: i64 },
}

#[derive(Default)]
pub struct Bookkeeper {
    focused: bool,
    auth_state: AuthState,
    pending: HashMap<String, PendingDelivery>,
    clears: HashMap<String, Option<i64>>,
    in_flight: HashMap<String, InFlight>,
    last_sound: HashMap<String, i64>,
    known_threads: HashMap<String, String>,
}

impl Bookkeeper {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn set_focused(&mut self, focused: bool) {
        self.focused = focused;
        if focused {
            self.pending.clear();
        }
    }

    pub fn is_focused(&self) -> bool {
        self.focused
    }

    pub fn enqueue_reply(&mut self, reply: &ReplyNotification, wall_ms: i64) -> DeliveryAction {
        if self.focused {
            return DeliveryAction::Suppressed;
        }
        let prepared = PreparedNotification {
            identifier: request_identifier(&reply.conv_id),
            conv_id: reply.conv_id.clone(),
            thread_id: thread_ref(&reply.conv_id),
            title: format_title(&reply.title),
            body: format_body(&reply.text),
            play_sound: false,
        };
        self.pending.insert(
            reply.conv_id.clone(),
            PendingDelivery {
                prepared,
                queued_at_ms: wall_ms,
            },
        );
        match self.auth_state {
            AuthState::Unrequested => {
                self.auth_state = AuthState::Pending;
                DeliveryAction::RequestAuthorization
            }
            AuthState::Pending => DeliveryAction::Suppressed,
            AuthState::Completed => DeliveryAction::Dispatch,
        }
    }

    pub fn finish_authorization(&mut self, result: Authorization) -> Vec<String> {
        match result {
            Authorization::Failed => {
                self.auth_state = AuthState::Unrequested;
                Vec::new()
            }
            Authorization::Denied => {
                self.auth_state = AuthState::Completed;
                self.pending.clear();
                Vec::new()
            }
            Authorization::Granted => {
                self.auth_state = AuthState::Completed;
                self.pending.keys().cloned().collect()
            }
        }
    }

    pub fn remove_delivered(&mut self, conv_id: &str, read_up_to_ms: Option<i64>) {
        if self
            .pending
            .get(conv_id)
            .is_some_and(|item| covered_by_read(item.queued_at_ms, read_up_to_ms))
        {
            self.pending.remove(conv_id);
        }
        self.clears
            .entry(conv_id.to_owned())
            .and_modify(|old| *old = old.zip(read_up_to_ms).map(|(a, b)| a.max(b)))
            .or_insert(read_up_to_ms);
    }

    pub fn next_operation(&mut self, conv_id: &str, now_ms: i64) -> Option<Operation> {
        if self.in_flight.contains_key(conv_id) {
            return None;
        }
        if let Some(cutoff) = self.clears.remove(conv_id) {
            self.in_flight
                .insert(conv_id.to_owned(), InFlight::Clearing);
            return Some(Operation::Clear(cutoff));
        }
        if self.auth_state != AuthState::Completed {
            return None;
        }
        let mut prepared = self.pending.remove(conv_id)?.prepared;
        prepared.play_sound = self
            .last_sound
            .get(conv_id)
            .is_none_or(|&prev| now_ms.saturating_sub(prev) >= SOUND_THROTTLE_MS);
        let submission = if prepared.play_sound {
            InFlight::Audible {
                submitted_at_ms: now_ms,
            }
        } else {
            InFlight::Silent
        };
        self.in_flight.insert(conv_id.to_owned(), submission);
        self.known_threads
            .insert(prepared.thread_id.clone(), conv_id.to_owned());
        Some(Operation::Submit(prepared))
    }

    pub fn finish_operation(&mut self, conv_id: &str, success: bool) {
        if let Some(InFlight::Audible { submitted_at_ms }) = self.in_flight.remove(conv_id) {
            if success {
                self.last_sound.insert(conv_id.to_owned(), submitted_at_ms);
            }
        }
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
    fn previews_keep_whole_graphemes_at_the_limit() {
        for cluster in ["👨‍👩‍👧‍👦", "a\u{301}"] {
            let title = format!("{}{cluster}", "x".repeat(MAX_TITLE_CHARS - 1));
            let body = format!("{}{cluster}", "x".repeat(MAX_BODY_CHARS - 1));
            assert_eq!(format_title(&format!("{title}!")), title);
            assert_eq!(format_body(&format!("  {body}!\nnext")), body);
        }
    }

    fn submit(book: &mut Bookkeeper, id: &str, now: i64) -> PreparedNotification {
        let Some(Operation::Submit(prepared)) = book.next_operation(id, now) else {
            panic!("expected a submission");
        };
        prepared
    }

    #[test]
    fn delayed_grant_starts_the_sound_window_at_submission() {
        let mut book = Bookkeeper::new();
        let first = reply("a", "A", "one");
        book.enqueue_reply(&first, 0);
        book.finish_authorization(Authorization::Granted);
        let prepared = submit(&mut book, "a", 20_000);
        assert!(prepared.play_sound);
        assert_eq!(prepared.identifier, "reply:a");
        assert_eq!(prepared.thread_id, thread_ref("a"));
        book.finish_operation("a", true);

        book.enqueue_reply(&reply("b", "B", "other"), 20_000);
        assert!(submit(&mut book, "b", 20_000).play_sound);
        for (now, sound) in [
            (20_000, false),
            (21_000, false),
            (29_999, false),
            (30_000, true),
            (39_999, false),
            (40_000, true),
        ] {
            book.enqueue_reply(&first, now);
            assert_eq!(submit(&mut book, "a", now).play_sound, sound);
            book.finish_operation("a", true);
        }
    }

    #[test]
    fn focused_replies_are_suppressed_without_burning_throttle_or_auth() {
        let mut book = Bookkeeper::new();
        let item = reply("a", "A", "hello");
        book.set_focused(true);
        assert!(book.is_focused());
        assert_eq!(book.enqueue_reply(&item, 0), DeliveryAction::Suppressed);
        book.set_focused(false);
        assert_eq!(
            book.enqueue_reply(&item, 1),
            DeliveryAction::RequestAuthorization
        );
        book.set_focused(true);
        assert!(book.finish_authorization(Authorization::Granted).is_empty());
        book.set_focused(false);
        assert_eq!(book.enqueue_reply(&item, 2), DeliveryAction::Dispatch);
        assert!(submit(&mut book, "a", 2).play_sound);
    }

    #[test]
    fn cancelled_pending_reply_does_not_reserve_sound() {
        let mut book = Bookkeeper::new();
        let item = reply("a", "A", "old");
        book.enqueue_reply(&item, 0);
        book.remove_delivered("a", None);
        assert_eq!(book.next_operation("a", 0), Some(Operation::Clear(None)));
        assert!(book.finish_authorization(Authorization::Granted).is_empty());
        book.enqueue_reply(&item, 1);
        assert_eq!(book.next_operation("a", 1), None);
        book.finish_operation("a", true);
        assert!(submit(&mut book, "a", 1).play_sound);
    }

    #[test]
    fn grant_then_read_before_dispatch_cancels_the_preview() {
        let mut book = Bookkeeper::new();
        book.enqueue_reply(&reply("a", "A", "first"), 50_000);
        let ready = book.finish_authorization(Authorization::Granted);
        assert_eq!(ready, ["a"]);
        book.remove_delivered("a", Some(35_000));
        assert_eq!(
            book.next_operation(&ready[0], 50_001),
            Some(Operation::Clear(Some(35_000)))
        );
        book.finish_operation("a", true);
        assert_eq!(book.next_operation("a", 50_002), None);
    }

    #[test]
    fn grant_then_newer_reply_before_dispatch_submits_only_the_replacement() {
        let mut book = Bookkeeper::new();
        book.enqueue_reply(&reply("a", "A", "old"), 0);
        let ready = book.finish_authorization(Authorization::Granted);
        book.enqueue_reply(&reply("a", "A", "new"), 1);
        assert_eq!(submit(&mut book, "a", 1).body, "new");
        book.finish_operation("a", true);
        assert_eq!(book.next_operation(&ready[0], 2), None);
    }

    #[test]
    fn newer_submission_waits_for_the_grant_submission() {
        let mut book = Bookkeeper::new();
        book.enqueue_reply(&reply("a", "A", "first"), 0);
        book.finish_authorization(Authorization::Granted);
        let first = submit(&mut book, "a", 20_000);
        book.enqueue_reply(&reply("a", "A", "newer"), 21_000);
        assert_eq!(book.next_operation("a", 21_000), None);
        book.finish_operation("a", true);
        let newer = submit(&mut book, "a", 30_000);
        assert_eq!(newer.identifier, first.identifier);
        assert_eq!(newer.body, "newer");
        assert!(newer.play_sound);
    }

    #[test]
    fn read_waits_for_submission_and_replacement_waits_for_clear() {
        let mut book = Bookkeeper::new();
        book.enqueue_reply(&reply("a", "A", "first"), 0);
        book.finish_authorization(Authorization::Granted);
        assert_eq!(submit(&mut book, "a", 1).body, "first");
        book.remove_delivered("a", None);
        assert_eq!(book.next_operation("a", 2), None);
        book.finish_operation("a", true);
        assert_eq!(book.next_operation("a", 3), Some(Operation::Clear(None)));
        book.enqueue_reply(&reply("a", "A", "newer"), 4);
        assert_eq!(book.next_operation("a", 4), None);
        book.enqueue_reply(&reply("b", "B", "independent"), 5);
        assert_eq!(submit(&mut book, "b", 5).body, "independent");
        book.finish_operation("a", true);
        let newer = submit(&mut book, "a", 6);
        assert_eq!(newer.body, "newer");
        assert!(!newer.play_sound);
    }

    #[test]
    fn overlapping_reads_preserve_the_broadest_clear() {
        let mut book = Bookkeeper::new();
        for (first, second, expected) in [
            (Some(2), Some(1), Some(2)),
            (Some(1), Some(2), Some(2)),
            (None, Some(1), None),
            (Some(1), None, None),
        ] {
            book.remove_delivered("a", first);
            book.remove_delivered("a", second);
            assert_eq!(
                book.next_operation("a", 3),
                Some(Operation::Clear(expected))
            );
            book.finish_operation("a", true);
            assert_eq!(book.next_operation("a", 4), None);
        }
    }

    #[test]
    fn authorization_requests_once_and_coalesces_outside_the_read_cutoff() {
        let mut book = Bookkeeper::new();
        assert_eq!(
            book.enqueue_reply(&reply("a", "A", "first"), 0),
            DeliveryAction::RequestAuthorization
        );
        assert_eq!(
            book.enqueue_reply(&reply("a", "A", "second"), 15_001),
            DeliveryAction::Suppressed
        );
        book.remove_delivered("a", Some(0));
        book.finish_authorization(Authorization::Granted);
        assert_eq!(
            book.next_operation("a", 15_002),
            Some(Operation::Clear(Some(0)))
        );
        book.finish_operation("a", true);
        let latest = submit(&mut book, "a", 15_003);
        assert_eq!(latest.body, "second");
        assert!(latest.play_sound);
    }

    #[test]
    fn authorization_error_allows_retry_but_denial_completes_the_request() {
        let mut book = Bookkeeper::new();
        book.enqueue_reply(&reply("a", "A", "obsolete"), 0);
        book.enqueue_reply(&reply("b", "B", "other"), 1);
        assert!(book
            .finish_authorization(Authorization::from_response(false, true))
            .is_empty());
        assert_eq!(book.next_operation("a", 2), None);
        book.remove_delivered("b", None);
        assert_eq!(
            book.enqueue_reply(&reply("a", "A", "retry"), 3),
            DeliveryAction::RequestAuthorization
        );
        assert_eq!(
            book.finish_authorization(Authorization::from_response(true, false)),
            ["a"]
        );
        let retried = submit(&mut book, "a", 4);
        assert_eq!(retried.body, "retry");
        assert!(retried.play_sound);

        let mut denied = Bookkeeper::new();
        let item = reply("a", "A", "hello");
        denied.enqueue_reply(&item, 0);
        assert!(denied
            .finish_authorization(Authorization::from_response(false, false))
            .is_empty());
        assert_eq!(denied.next_operation("a", 1), None);
        assert_eq!(denied.enqueue_reply(&item, 2), DeliveryAction::Dispatch);
    }

    #[test]
    fn failed_queued_and_immediate_submissions_release_the_sound_slot_and_next_reply() {
        let mut book = Bookkeeper::new();
        book.enqueue_reply(&reply("a", "A", "first"), 0);
        book.finish_authorization(Authorization::Granted);
        assert!(submit(&mut book, "a", 0).play_sound);
        for body in ["second", "third"] {
            book.enqueue_reply(&reply("a", "A", body), 1);
            assert_eq!(book.next_operation("a", 1), None);
            book.finish_operation("a", false);
            let next = submit(&mut book, "a", 1);
            assert_eq!(next.body, body);
            assert!(next.play_sound);
        }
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
    fn bookkeeper_resolves_clicks_from_direct_ids_or_submitted_threads() {
        let conv_a = "123e4567-e89b-12d3-a456-426614174000";
        let conv_b = "123e4567-e89b-12d3-a456-426614174001";
        let conv_direct = "123e4567-e89b-12d3-a456-426614174002";

        let mut bookkeeper = Bookkeeper::new();
        bookkeeper.enqueue_reply(&reply(conv_a, "A", "old"), 0);
        bookkeeper.enqueue_reply(&reply(conv_b, "B", "b"), 1);
        bookkeeper.finish_authorization(Authorization::Granted);
        submit(&mut bookkeeper, conv_a, 2);
        submit(&mut bookkeeper, conv_b, 2);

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
