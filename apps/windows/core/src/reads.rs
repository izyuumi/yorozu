use crate::events::ReadCursor;
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Gate {
    Send,
    Wait,
    Drop,
}
#[derive(Default)]
pub struct Machine {
    pending: Vec<(ReadCursor, bool)>,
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
    Refresh,
}
impl Machine {
    pub fn reset(&mut self) {
        *self = Self {
            focused: self.focused,
            ..Self::default()
        };
    }
    pub fn step(&mut self, event: Event, gate: impl Fn(&str) -> Gate) -> Vec<ReadCursor> {
        match event {
            Event::SessionOpened | Event::SessionLost => {
                self.open = matches!(event, Event::SessionOpened);
                for (_, sent) in &mut self.pending {
                    *sent = false;
                }
            }
            Event::Focus(focused) => self.focused = focused,
            Event::Answer(cursor) => self
                .pending
                .retain(|(c, _)| c.conv_id != cursor.conv_id || c.ts > cursor.ts),
            Event::Reply(_) if !self.focused => {}
            Event::Opened(cursor) | Event::Reply(cursor) => {
                if !self
                    .pending
                    .iter()
                    .any(|(c, _)| c.conv_id == cursor.conv_id && c.ts >= cursor.ts)
                {
                    self.pending.retain(|(c, _)| c.conv_id != cursor.conv_id);
                    self.pending.push((cursor, false));
                }
            }
            Event::Refresh => {}
        }
        self.pending.retain(|(c, _)| gate(&c.conv_id) != Gate::Drop);
        if !self.open {
            return vec![];
        }
        self.pending
            .iter_mut()
            .filter(|(c, sent)| !sent && gate(&c.conv_id) == Gate::Send)
            .map(|(c, sent)| {
                *sent = true;
                c.clone()
            })
            .collect()
    }
}
