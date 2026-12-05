use std::collections::{HashMap, HashSet, VecDeque};
pub const TOMBSTONES: usize = 4096;
pub const LIST_CAP: usize = 2000;
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Verdict {
    Send,
    Hold,
    Pending,
    Drop,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Listing {
    Full,
    Partial,
}
impl Listing {
    pub fn of(raw: usize, decoded: usize) -> Self {
        if raw < LIST_CAP && decoded == raw {
            Self::Full
        } else {
            Self::Partial
        }
    }
}
#[derive(Default)]
pub struct Gate {
    full: bool,
    proven: HashSet<String>,
    born: HashSet<String>,
    known: HashSet<String>,
    local: HashSet<String>,
    deleted: HashSet<String>,
    order: VecDeque<String>,
    pending: HashMap<String, bool>,
    revision: u64,
}
impl Gate {
    pub fn verdict(&self, id: &str) -> Verdict {
        if self.deleted.contains(id) {
            Verdict::Drop
        } else if self.pending.contains_key(id) {
            Verdict::Pending
        } else if self.full || self.proven.contains(id) || !self.known.contains(id) {
            Verdict::Send
        } else {
            Verdict::Hold
        }
    }
    pub fn hidden(&self, id: &str) -> bool {
        matches!(self.verdict(id), Verdict::Pending | Verdict::Drop)
    }
    pub fn known(&self, id: &str) -> bool {
        self.known.contains(id)
    }
    pub fn revision(&self) -> u64 {
        self.revision
    }
    pub fn session_lost(&mut self) {
        self.full = false;
        self.proven.clear();
        self.born.clear();
        self.revision += 1;
    }
    pub fn create(&mut self, id: &str) -> bool {
        if self.deleted.contains(id) {
            return false;
        }
        if !self.known.contains(id) {
            self.local.insert(id.into());
        }
        true
    }
    pub fn learn(&mut self, id: &str) {
        if !self.deleted.contains(id) && !self.local.contains(id) {
            self.known.insert(id.into());
        }
    }
    pub fn transmitted(&mut self, id: &str) {
        if self.local.remove(id) {
            self.known.insert(id.into());
            self.proven.insert(id.into());
            self.born.insert(id.into());
        }
    }
    pub fn prove(&mut self, id: &str) {
        if self.deleted.contains(id) {
            return;
        }
        self.local.remove(id);
        self.known.insert(id.into());
        self.proven.insert(id.into());
        if self.pending.get(id) == Some(&true) {
            self.pending.remove(id);
        }
        self.revision += 1;
    }
    pub fn listed<'a>(
        &mut self,
        ids: impl IntoIterator<Item = &'a str>,
        listing: Listing,
    ) -> Vec<String> {
        let listed: HashSet<&str> = ids.into_iter().collect();
        for id in &listed {
            self.prove(id);
        }
        if listing == Listing::Partial {
            return vec![];
        }
        self.full = true;
        self.revision += 1;
        let absent: Vec<String> = self
            .known
            .iter()
            .filter(|id| !listed.contains(id.as_str()) && !self.born.contains(*id))
            .cloned()
            .collect();
        for id in &absent {
            self.delete(id);
        }
        absent
    }
    pub fn delete(&mut self, id: &str) {
        self.known.remove(id);
        self.local.remove(id);
        self.proven.remove(id);
        self.born.remove(id);
        self.pending.remove(id);
        self.revision += 1;
        if self.deleted.insert(id.into()) {
            self.order.push_back(id.into());
            if self.order.len() > TOMBSTONES {
                if let Some(oldest) = self.order.pop_front() {
                    self.deleted.remove(&oldest);
                }
            }
        }
    }
    pub fn begin_delete(&mut self, id: &str) -> bool {
        if self.deleted.contains(id) {
            return false;
        }
        self.local.remove(id);
        self.known.insert(id.into());
        self.pending.entry(id.into()).or_insert(false);
        self.revision += 1;
        true
    }
    pub fn delete_failed(&mut self, id: &str) {
        if let Some(failed) = self.pending.get_mut(id) {
            *failed = true;
        }
    }
}
