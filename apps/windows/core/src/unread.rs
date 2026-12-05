use crate::events::ReadCursor;
use serde::{Deserialize, Serialize};
use std::{collections::HashMap, fs, io, path::PathBuf};

#[derive(Default, Serialize, Deserialize)]
struct Conv {
    #[serde(default)]
    replies: HashMap<String, i64>,
    #[serde(default)]
    cursor: Option<ReadCursor>,
    #[serde(default)]
    rev: Option<i64>,
    #[serde(skip)]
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
    fn recount(&mut self) {
        let after = self.read_up_to();
        let anchor = self.cursor.as_ref().map(|c| c.message_id.as_str());
        self.replies
            .retain(|id, ts| *ts > after || Some(id.as_str()) == anchor);
        let later = self.replies.values().filter(|ts| **ts > after).count();
        self.count = later.max(usize::from(self.cursor.as_ref().is_some_and(|c| c.unread)));
    }
}

#[derive(Default)]
pub struct Tally {
    convs: HashMap<String, Conv>,
    wanted: HashMap<String, i64>,
    total: usize,
    path: Option<PathBuf>,
    dirty: bool,
}

impl Tally {
    pub fn load(path: PathBuf) -> Self {
        let mut convs: HashMap<String, Conv> = fs::read(&path)
            .ok()
            .and_then(|data| serde_json::from_slice(&data).ok())
            .unwrap_or_default();
        for conv in convs.values_mut() {
            conv.recount();
        }
        Self {
            total: convs.values().map(|c| c.count).sum(),
            convs,
            path: Some(path),
            ..Self::default()
        }
    }
    pub fn save(&mut self) -> io::Result<()> {
        let Some(path) = self.path.as_ref().filter(|_| self.dirty) else {
            return Ok(());
        };
        if self.convs.is_empty() {
            match fs::remove_file(path) {
                Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(e),
                _ => {}
            }
        } else {
            let dir = path.parent().unwrap_or(path);
            fs::create_dir_all(dir)?;
            let tmp = path.with_extension("json.tmp");
            crate::store::write_synced(&tmp, &serde_json::to_vec(&self.convs)?)
                .and_then(|()| crate::store::atomic_replace(&tmp, path))
                .inspect_err(|_| {
                    let _ = fs::remove_file(&tmp);
                })?;
        }
        self.dirty = false;
        Ok(())
    }
    pub fn clear(&mut self) {
        self.convs.clear();
        self.wanted.clear();
        self.total = 0;
        self.dirty = true;
    }
    fn edit(&mut self, conv_id: &str, change: impl FnOnce(&mut Conv)) {
        let conv = self.convs.entry(conv_id.into()).or_default();
        let before = conv.count;
        change(conv);
        conv.recount();
        self.total = self.total - before + conv.count;
        self.dirty = true;
    }
    pub fn reply(&mut self, conv_id: &str, message_id: &str, ts: i64) {
        self.edit(conv_id, |c| {
            c.replies.insert(message_id.into(), ts);
        });
    }
    pub fn page(&mut self, conv_id: &str, replies: &[(String, i64)], newest: bool) {
        let rev = newest.then(|| self.wanted.remove(conv_id)).flatten();
        self.edit(conv_id, |c| {
            for (id, ts) in replies {
                c.replies.insert(id.clone(), *ts);
            }
            if rev.is_some() {
                c.rev = rev;
            }
        });
    }
    pub fn read(&mut self, cursor: &ReadCursor) {
        self.edit(&cursor.conv_id, |c| match &mut c.cursor {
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
        self.wanted.remove(conv_id);
        if let Some(conv) = self.convs.remove(conv_id) {
            self.total -= conv.count;
            self.dirty = true;
        }
    }
    pub fn listed(
        &mut self,
        rows: &[(String, Option<i64>)],
        capped: bool,
        keep: impl Fn(&str) -> bool,
    ) -> Vec<String> {
        if !capped {
            let gone: Vec<_> = self
                .convs
                .keys()
                .filter(|id| !rows.iter().any(|(r, _)| r == *id) && !keep(id))
                .cloned()
                .collect();
            for id in gone {
                self.remove(&id);
            }
        }
        let mut stale = vec![];
        for (id, rev) in rows {
            if let Some(rev) = rev {
                if self.convs.get(id).and_then(|c| c.rev) != Some(*rev) {
                    self.wanted.insert(id.clone(), *rev);
                    stale.push(id.clone());
                }
            }
        }
        stale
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
    fn survives_a_restart() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let path = dir.join("unread.json");
        let mut tally = Tally::load(path.clone());
        tally.reply("a", "m1", 10);
        tally.read(&cursor("b", "m2", 20, true));
        tally.save().unwrap();
        let mut again = Tally::load(path.clone());
        assert_eq!(again.total(), 2);
        assert_eq!(again.count("a"), 1);
        again.clear();
        again.save().unwrap();
        assert!(!path.exists());
        assert_eq!(Tally::load(path).total(), 0);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn listing_drops_unlisted_chats_unless_capped_or_kept_and_asks_for_changed_ones() {
        let mut tally = Tally::default();
        tally.reply("a", "m1", 10);
        tally.reply("b", "m2", 10);
        tally.reply("c", "m3", 10);
        let rows = [("b".to_string(), Some(4)), ("d".to_string(), None)];
        assert_eq!(tally.listed(&rows, true, |_| false), ["b"]);
        assert_eq!(tally.total(), 3);
        assert_eq!(tally.listed(&rows, false, |id| id == "c"), ["b"]);
        assert_eq!(tally.total(), 2);
        assert_eq!(tally.count("a"), 0);
        tally.page("b", &[], true);
        assert!(tally.listed(&rows, false, |_| false).is_empty());
        assert_eq!(tally.total(), 1);
    }
}
