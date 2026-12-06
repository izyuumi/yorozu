use crate::events::ReadCursor;
#[derive(Default)]
pub struct Machine {
    pending: Vec<ReadCursor>,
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
                self.pending
                    .retain(|c| c.conv_id != cursor.conv_id || c.ts > cursor.ts);
                vec![]
            }
            Event::Reply(_) if !self.focused => vec![],
            Event::Opened(cursor) | Event::Reply(cursor) => {
                if self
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
