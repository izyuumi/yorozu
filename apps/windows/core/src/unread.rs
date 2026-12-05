use crate::events::ReadCursor;
use std::collections::{BTreeSet, HashMap};

#[derive(Default)]
pub struct Tally {
    replies: HashMap<String, HashMap<String, i64>>,
    cursors: HashMap<String, ReadCursor>,
}

impl Tally {
    pub fn reply(&mut self, conv_id: &str, message_id: &str, ts: i64) {
        self.replies
            .entry(conv_id.into())
            .or_default()
            .insert(message_id.into(), ts);
    }
    pub fn read(&mut self, cursor: &ReadCursor) {
        match self.cursors.get_mut(&cursor.conv_id) {
            Some(old) if old.ts > cursor.ts => old.unread = cursor.unread,
            _ => {
                self.cursors.insert(cursor.conv_id.clone(), cursor.clone());
            }
        }
    }
    pub fn remove(&mut self, conv_id: &str) {
        self.replies.remove(conv_id);
        self.cursors.remove(conv_id);
    }
    pub fn count(&self, conv_id: &str) -> usize {
        let replies = self.replies.get(conv_id);
        let cursor = self.cursors.get(conv_id);
        let after = cursor.map_or(i64::MIN, |c| {
            replies
                .and_then(|r| r.get(&c.message_id))
                .map_or(c.ts, |ts| c.ts.max(*ts))
        });
        let later = replies.map_or(0, |r| r.values().filter(|ts| **ts > after).count());
        later.max(usize::from(cursor.is_some_and(|c| c.unread)))
    }
    pub fn total(&self) -> u32 {
        let convs: BTreeSet<_> = self.replies.keys().chain(self.cursors.keys()).collect();
        let total: usize = convs.into_iter().map(|c| self.count(c)).sum();
        u32::try_from(total).unwrap_or(u32::MAX)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cursor(conv_id: &str, message_id: &str, ts: i64, unread: bool) -> ReadCursor {
        ReadCursor {
            conv_id: conv_id.into(),
            message_id: message_id.into(),
            ts,
            unread,
        }
    }

    #[test]
    fn counts_replies_after_the_cursor_like_the_swift_client() {
        let mut tally = Tally::default();
        tally.reply("a", "m1", 10);
        tally.reply("a", "m2", 20);
        tally.reply("b", "m3", 5);
        assert_eq!(tally.total(), 3);
        tally.read(&cursor("a", "m1", 10, false));
        assert_eq!(tally.count("a"), 1);
        tally.read(&cursor("a", "m0", 5, false));
        assert_eq!(tally.count("a"), 1);
        tally.read(&cursor("a", "m2", 20, true));
        assert_eq!(tally.count("a"), 1);
        tally.read(&cursor("a", "m2", 20, false));
        assert_eq!(tally.total(), 1);
        tally.remove("b");
        assert_eq!(tally.total(), 0);
    }
}
