use crate::model::Conversation;
use std::collections::{HashMap, VecDeque};
pub const LIMIT: usize = 4096;
pub const RETRY_MS: u64 = 30_000;
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum State {
    Pending { failed: bool },
    Deleted,
}
struct Entry {
    state: State,
    deadline: u64,
    reported: bool,
}
#[derive(Default)]
pub struct Set {
    entries: HashMap<String, Entry>,
    order: VecDeque<String>,
}
impl Set {
    pub fn state(&self, conv_id: &str) -> Option<State> {
        self.entries.get(conv_id).map(|e| e.state)
    }
    pub fn blocks(&self, conv_id: &str) -> bool {
        self.entries.contains_key(conv_id)
    }
    pub fn begin(&mut self, conv_id: &str, now: u64) {
        if self.state(conv_id) != Some(State::Deleted) {
            self.insert(conv_id, State::Pending { failed: false }, now + RETRY_MS);
        }
    }
    pub fn confirm(&mut self, conv_id: &str) {
        self.insert(conv_id, State::Deleted, u64::MAX);
    }
    pub fn fail(&mut self, conv_id: &str) -> bool {
        match self.entries.get_mut(conv_id) {
            Some(e) if matches!(e.state, State::Pending { .. }) => {
                e.state = State::Pending { failed: true };
                true
            }
            _ => false,
        }
    }
    pub fn host_has(&mut self, conv_id: &str) -> bool {
        if matches!(self.state(conv_id), Some(State::Pending { .. })) {
            self.entries.remove(conv_id);
            self.order.retain(|id| id != conv_id);
        }
        !self.blocks(conv_id)
    }
    pub fn hide(&mut self, list: &mut Vec<Conversation>) {
        for c in list.iter() {
            if self.state(&c.conv_id) == Some(State::Pending { failed: true }) {
                self.host_has(&c.conv_id);
            }
        }
        list.retain(|c| !self.blocks(&c.conv_id));
    }
    pub fn pending(&self) -> Vec<String> {
        self.order
            .iter()
            .filter(|id| matches!(self.state(id), Some(State::Pending { .. })))
            .cloned()
            .collect()
    }
    pub fn due(&self, now: u64) -> bool {
        self.entries
            .values()
            .any(|e| e.state != State::Deleted && now >= e.deadline)
    }
    pub fn expire(&mut self, now: u64) -> Vec<(String, bool)> {
        let mut expired = vec![];
        for id in &self.order {
            if let Some(e) = self
                .entries
                .get_mut(id)
                .filter(|e| e.state != State::Deleted && now >= e.deadline)
            {
                e.deadline = now + RETRY_MS;
                expired.push((id.clone(), !std::mem::replace(&mut e.reported, true)));
            }
        }
        expired
    }
    fn insert(&mut self, conv_id: &str, state: State, deadline: u64) {
        if let Some(e) = self.entries.get_mut(conv_id) {
            e.state = state;
            if state == State::Deleted {
                e.deadline = u64::MAX;
            }
            return;
        }
        while self.order.len() >= LIMIT {
            if let Some(old) = self.order.pop_front() {
                self.entries.remove(&old);
            }
        }
        self.order.push_back(conv_id.into());
        self.entries.insert(
            conv_id.into(),
            Entry {
                state,
                deadline,
                reported: false,
            },
        );
    }
}
