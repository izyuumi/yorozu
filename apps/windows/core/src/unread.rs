use crate::{events::ReadCursor, model::Conversation};
use std::collections::{HashMap, HashSet};

#[derive(Default)]
struct Conv {
    replies: HashMap<String, i64>,
    cursor: Option<ReadCursor>,
    count: usize,
}

impl Conv {
    fn read_up_to(&self) -> i64 {
        self.cursor.as_ref().map_or(i64::MIN, |c| {
            self.replies
                .get(&c.message_id)
                .map_or(c.ts, |ts| c.ts.max(*ts))
        })
    }
    fn marked(&self) -> usize {
        usize::from(self.cursor.as_ref().is_some_and(|c| c.unread))
    }
    fn recount(&mut self) {
        let after = self.read_up_to();
        let anchor = self.cursor.as_ref().map(|c| c.message_id.as_str());
        self.replies
            .retain(|id, ts| *ts > after || Some(id.as_str()) == anchor);
        let later = self.replies.values().filter(|ts| **ts > after).count();
        self.count = later.max(self.marked());
    }
}

#[derive(Default)]
pub struct Tally {
    convs: HashMap<String, Conv>,
    total: usize,
    catalogued: HashSet<String>,
}

impl Tally {
    pub fn clear(&mut self) {
        *self = Self::default();
    }
    fn recount(&mut self, conv_id: &str, change: impl FnOnce(&mut Conv)) {
        let conv = self.convs.entry(conv_id.into()).or_default();
        let before = conv.count;
        change(conv);
        conv.recount();
        self.total = self.total - before + conv.count;
    }
    pub fn reply(&mut self, conv_id: &str, message_id: &str, ts: i64) {
        if self
            .cursor(conv_id)
            .is_some_and(|c| c.message_id == message_id)
        {
            return self.recount(conv_id, |c| {
                c.replies.insert(message_id.into(), ts);
            });
        }
        let conv = self.convs.entry(conv_id.into()).or_default();
        if ts <= conv.read_up_to() || conv.replies.insert(message_id.into(), ts).is_some() {
            return;
        }
        let anchored = conv
            .cursor
            .as_ref()
            .is_some_and(|c| conv.replies.contains_key(&c.message_id));
        let count = (conv.replies.len() - usize::from(anchored)).max(conv.marked());
        self.total = self.total - conv.count + count;
        conv.count = count;
    }
    pub fn read(&mut self, cursor: &ReadCursor) {
        self.recount(&cursor.conv_id, |c| match &mut c.cursor {
            Some(old) if old.ts > cursor.ts => old.unread = cursor.unread,
            _ => c.cursor = Some(cursor.clone()),
        });
    }
    pub fn cursor(&self, conv_id: &str) -> Option<&ReadCursor> {
        self.convs.get(conv_id)?.cursor.as_ref()
    }
    pub fn behind(&self, conv_id: &str, ts: i64) -> bool {
        self.convs.get(conv_id).is_none_or(|c| ts > c.read_up_to())
    }
    pub fn remove(&mut self, conv_id: &str) {
        self.catalogued.remove(conv_id);
        if let Some(conv) = self.convs.remove(conv_id) {
            self.total -= conv.count;
        }
    }
    pub fn catalog(
        &mut self,
        rows: &[Conversation],
        capped: bool,
        kept: impl Fn(&str) -> bool,
    ) -> Vec<String> {
        let listed: HashSet<&str> = rows
            .iter()
            .filter(|c| !c.deleted)
            .map(|c| c.conv_id.as_str())
            .collect();
        let deleted = |id: &str| rows.iter().any(|c| c.deleted && c.conv_id == id);
        let gone: Vec<String> = self
            .convs
            .keys()
            .filter(|id| {
                deleted(id)
                    || (!capped
                        && self.catalogued.contains(*id)
                        && !listed.contains(id.as_str())
                        && !kept(id))
            })
            .cloned()
            .collect();
        for id in &gone {
            self.remove(id);
        }
        if !capped {
            self.catalogued.retain(|id| kept(id));
        }
        self.catalogued.retain(|id| !deleted(id));
        self.catalogued
            .extend(listed.into_iter().map(str::to_owned));
        gone
    }
    pub fn count(&self, conv_id: &str) -> usize {
        self.convs.get(conv_id).map_or(0, |c| c.count)
    }
    pub fn total(&self) -> u32 {
        u32::try_from(self.total).unwrap_or(u32::MAX)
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
        tally.reply("a", "m1", 10);
        assert_eq!(tally.total(), 1);
        tally.remove("b");
        assert_eq!(tally.total(), 0);
    }

    fn conv(conv_id: &str, archived: bool, deleted: bool) -> Conversation {
        Conversation {
            conv_id: conv_id.into(),
            updated_at: 1,
            title: None,
            archived,
            deleted,
        }
    }

    #[test]
    fn a_catalog_evicts_only_catalogued_chats_it_no_longer_lists() {
        let mut tally = Tally::default();
        assert!(tally
            .catalog(
                &[conv("a", false, false), conv("b", true, false)],
                false,
                |_| false
            )
            .is_empty());
        tally.reply("a", "a1", 10);
        tally.reply("b", "b1", 10);
        tally.reply("c", "c1", 10);
        tally.reply("d", "d1", 10);
        assert_eq!(tally.total(), 4);
        assert!(tally.catalog(&[], true, |_| false).is_empty());
        assert_eq!(tally.total(), 4);
        let mut gone = tally.catalog(&[conv("d", false, true)], false, |id| id == "b");
        gone.sort();
        assert_eq!(gone, ["a", "d"]);
        assert_eq!((tally.count("b"), tally.count("c")), (1, 1));
        assert_eq!(tally.total(), 2);
        assert_eq!(tally.catalog(&[], false, |_| false), ["b"]);
        assert_eq!(tally.total(), 1);
    }

    #[test]
    fn keeps_only_replies_the_cursor_has_not_passed() {
        let mut tally = Tally::default();
        for n in 0..100 {
            tally.reply("a", &format!("m{n}"), n);
        }
        tally.read(&cursor("a", "m98", 98, false));
        assert_eq!(tally.count("a"), 1);
        assert_eq!(tally.convs["a"].replies.len(), 2);
    }

    #[test]
    fn a_reply_counts_incrementally_against_the_cursor_and_its_mark() {
        let mut tally = Tally::default();
        tally.read(&cursor("a", "m1", 10, true));
        assert_eq!(tally.total(), 1);
        tally.reply("a", "m1", 10);
        assert_eq!(tally.total(), 1);
        tally.reply("a", "m2", 20);
        assert_eq!(tally.total(), 1);
        tally.reply("a", "m3", 30);
        assert_eq!(tally.total(), 2);
        tally.reply("a", "m3", 30);
        assert_eq!(tally.total(), 2);
        tally.read(&cursor("a", "m3", 30, false));
        assert_eq!(tally.total(), 0);
        tally.reply("a", "m4", 40);
        assert_eq!(tally.total(), 1);
    }
}
