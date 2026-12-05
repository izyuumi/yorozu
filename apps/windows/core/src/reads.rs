use crate::{events::ReadCursor, tombstone};
#[derive(Default)]
pub struct Machine {
    pending: Vec<ReadCursor>,
    open: bool,
    resend: bool,
    focused: bool,
}
pub enum Event {
    Opened(ReadCursor),
    Reply(ReadCursor),
    Answer(ReadCursor),
    SessionOpened,
    Synced,
    SessionLost,
    Focus(bool),
}
impl Machine {
    pub fn reset(&mut self) {
        *self = Self {
            focused: self.focused,
            ..Self::default()
        };
    }
    pub fn step(&mut self, event: Event, tombstones: &tombstone::Set) -> Vec<ReadCursor> {
        self.pending.retain(|c| !tombstones.blocks(&c.conv_id));
        match event {
            Event::SessionOpened => {
                self.open = true;
                self.resend = true;
                vec![]
            }
            Event::Synced if self.open && std::mem::take(&mut self.resend) => self.pending.clone(),
            Event::Synced => vec![],
            Event::SessionLost => {
                self.open = false;
                self.resend = false;
                vec![]
            }
            Event::Focus(focused) => {
                self.focused = focused;
                vec![]
            }
            Event::Answer(cursor) => {
                self.pending
                    .retain(|c| c.conv_id != cursor.conv_id || c.ts > cursor.ts);
                vec![]
            }
            Event::Reply(_) if !self.focused => vec![],
            Event::Opened(cursor) | Event::Reply(cursor) => {
                if tombstones.blocks(&cursor.conv_id)
                    || self
                        .pending
                        .iter()
                        .any(|c| c.conv_id == cursor.conv_id && c.ts >= cursor.ts)
                {
                    return vec![];
                }
                self.pending.retain(|c| c.conv_id != cursor.conv_id);
                self.pending.push(cursor.clone());
                if self.open {
                    vec![cursor]
                } else {
                    vec![]
                }
            }
        }
    }
}
