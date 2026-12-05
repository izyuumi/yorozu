use crate::{events::ReadCursor, gate::Verdict};
#[derive(Default)]
pub struct Machine {
    pending: Vec<Pending>,
    open: bool,
    focused: bool,
}
struct Pending {
    cursor: ReadCursor,
    sent: bool,
}
pub enum Event {
    Opened(ReadCursor),
    Reply(ReadCursor),
    Answer(ReadCursor),
    SessionOpened,
    SessionLost,
    Focus(bool),
    Release,
}
impl Machine {
    pub fn reset(&mut self) {
        *self = Self {
            focused: self.focused,
            ..Self::default()
        };
    }
    pub fn step(&mut self, event: Event, verdict: impl Fn(&str) -> Verdict) -> Vec<ReadCursor> {
        match event {
            Event::SessionOpened => self.open = true,
            Event::SessionLost => {
                self.open = false;
                for p in &mut self.pending {
                    p.sent = false;
                }
            }
            Event::Focus(focused) => self.focused = focused,
            Event::Answer(cursor) => self.pending.retain(|p| {
                p.cursor.conv_id != cursor.conv_id
                    || cursor.ts < p.cursor.ts
                    || cursor.unread != p.cursor.unread
            }),
            Event::Reply(_) if !self.focused => {}
            Event::Opened(cursor) | Event::Reply(cursor) => {
                if !self
                    .pending
                    .iter()
                    .any(|p| p.cursor.conv_id == cursor.conv_id && p.cursor.ts >= cursor.ts)
                {
                    self.pending.retain(|p| p.cursor.conv_id != cursor.conv_id);
                    self.pending.push(Pending {
                        cursor,
                        sent: false,
                    });
                }
            }
            Event::Release => {}
        }
        self.pending
            .retain(|p| !matches!(verdict(&p.cursor.conv_id), Verdict::Pending | Verdict::Drop));
        if !self.open {
            return vec![];
        }
        self.pending
            .iter_mut()
            .filter(|p| !p.sent && verdict(&p.cursor.conv_id) == Verdict::Send)
            .map(|p| {
                p.sent = true;
                p.cursor.clone()
            })
            .collect()
    }
}
