use crate::events::ReadCursor;
use std::collections::HashSet;
#[derive(Default)]
pub struct Machine {
    pending: Vec<ReadCursor>,
    awaiting_read_after_unread: HashSet<String>,
    open: bool,
    focused: bool,
}
pub enum Event {
    Opened(ReadCursor),
    Reply(ReadCursor),
    Answer(ReadCursor),
    SessionOpened,
    SessionLost,
    Focus(bool),
}
impl Machine {
    pub fn pending(&self) -> &[ReadCursor] {
        &self.pending
    }
    pub fn focused(&self) -> bool {
        self.focused
    }
    pub fn forget(&mut self, conv_id: &str) {
        self.pending.retain(|c| c.conv_id != conv_id);
        self.awaiting_read_after_unread.remove(conv_id);
    }
    pub fn reset(&mut self) {
        *self = Self {
            focused: self.focused,
            ..Self::default()
        };
    }
    pub fn step(&mut self, event: Event) -> Vec<ReadCursor> {
        match event {
            Event::SessionOpened => {
                self.open = true;
                self.pending.clone()
            }
            Event::SessionLost => {
                self.open = false;
                vec![]
            }
            Event::Focus(focused) => {
                self.focused = focused;
                vec![]
            }
            Event::Answer(cursor) => {
                let waiting = self.awaiting_read_after_unread.contains(&cursor.conv_id);
                self.pending.retain(|c| {
                    c.conv_id != cursor.conv_id
                        || c.ts > cursor.ts
                        || (waiting && c.ts == cursor.ts && c.unread != cursor.unread)
                });
                if !self.pending.iter().any(|c| c.conv_id == cursor.conv_id) {
                    self.awaiting_read_after_unread.remove(&cursor.conv_id);
                }
                vec![]
            }
            Event::Reply(_) if !self.focused => vec![],
            Event::Opened(cursor) => self.send(cursor, true),
            Event::Reply(cursor) => self.send(cursor, false),
        }
    }

    fn send(&mut self, cursor: ReadCursor, explicit_open: bool) -> Vec<ReadCursor> {
        let replacing_unread = self
            .pending
            .iter()
            .find(|c| c.conv_id == cursor.conv_id)
            .is_some_and(|c| explicit_open && c.ts == cursor.ts && c.unread && !cursor.unread);
        if !replacing_unread
            && self
                .pending
                .iter()
                .any(|c| c.conv_id == cursor.conv_id && c.ts >= cursor.ts)
        {
            return vec![];
        }
        self.forget(&cursor.conv_id);
        if replacing_unread {
            self.awaiting_read_after_unread
                .insert(cursor.conv_id.clone());
        }
        self.pending.push(cursor.clone());
        if self.open {
            vec![cursor]
        } else {
            vec![]
        }
    }
}
