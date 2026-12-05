use crate::{
    events::{ConvList, Envelope, History, Message},
    model::{Conversation, Item},
    outbox,
    reads::Gate,
    tombstone::{self, RETRY_MS},
};
use std::collections::{HashMap, HashSet, VecDeque};
pub const REMOVED: &str = "This conversation was archived or deleted on another device.";
pub const UNCONFIRMED: &str =
    "The host has not confirmed the delete yet. The conversation stays hidden until it does.";
#[derive(Default)]
pub struct Machine {
    pub list: Vec<Conversation>,
    pub open: Option<Open>,
    tombstones: tombstone::Set,
    listed: HashSet<String>,
    observed: HashSet<String>,
    verified: HashSet<String>,
    abandoned: HashMap<String, usize>,
    reconciled: bool,
    retry_at: Option<u64>,
    online: bool,
    queue: VecDeque<Request>,
    flight: Option<Flight>,
    arrival: u64,
}
pub struct Open {
    pub conv_id: String,
    pub items: Vec<Item>,
    pub older_more: bool,
    pub typing_until: Option<u64>,
    pub fresh: bool,
}
#[derive(Clone, Debug, PartialEq, Eq)]
enum Request {
    List,
    History {
        conv_id: String,
        before: Option<i64>,
    },
}
struct Flight {
    request: Request,
    arrival: u64,
    deadline: u64,
}
pub enum Event {
    SessionOpened,
    SessionLost,
    Open(Option<String>),
    New(String),
    Older(String),
    Outgoing(Message),
    Retried(String),
    Delete(String),
    Live(Envelope),
    Tick,
}
#[derive(Debug)]
pub enum Effect {
    Send(Envelope),
    Notice(&'static str),
    Listed,
    Page {
        conv_id: String,
        items: usize,
        more: bool,
        newest: bool,
        opened: bool,
    },
}
impl Machine {
    pub fn title(&self, conv: &Conversation) -> String {
        conv.title
            .clone()
            .or_else(|| {
                self.open
                    .as_ref()
                    .filter(|o| o.conv_id == conv.conv_id)
                    .and_then(|o| {
                        o.items
                            .iter()
                            .find(|i| i.kind == "user")
                            .and_then(|i| i.text.lines().next())
                            .map(str::to_owned)
                    })
            })
            .unwrap_or_else(|| "New conversation".into())
    }
    pub fn blocks(&self, conv_id: &str) -> bool {
        self.tombstones.blocks(conv_id)
    }
    pub fn deletion(&self, conv_id: &str) -> Option<tombstone::State> {
        self.tombstones.state(conv_id)
    }
    pub fn gate(&self, conv_id: &str) -> Gate {
        if self.tombstones.blocks(conv_id) {
            Gate::Drop
        } else if self.online && self.verified.contains(conv_id) {
            Gate::Send
        } else {
            Gate::Wait
        }
    }
    pub fn is_deleted(&self, conv_id: &str) -> bool {
        self.tombstones.state(conv_id) == Some(tombstone::State::Deleted)
    }
    pub fn send_gate(&self, conv_id: &str) -> Gate {
        match self.tombstones.state(conv_id) {
            Some(tombstone::State::Deleted) => Gate::Drop,
            Some(tombstone::State::Pending { .. }) => Gate::Wait,
            None if self.verified.contains(conv_id) || !self.known(conv_id) => Gate::Send,
            None => Gate::Wait,
        }
    }
    fn known(&self, conv_id: &str) -> bool {
        self.listed.contains(conv_id) || self.observed.contains(conv_id)
    }
    fn acknowledged(&mut self, conv_id: &str) {
        if !self.listed.contains(conv_id) {
            self.observed.insert(conv_id.into());
        }
        self.verified.insert(conv_id.into());
    }
    fn probe(&mut self, outbox: &outbox::Machine) {
        let held: Vec<String> = outbox
            .rows
            .iter()
            .filter(|r| r.mark.pending() && !self.tombstones.blocks(&r.message.conv_id))
            .map(|r| r.message.conv_id.clone())
            .filter(|id| self.send_gate(id) == Gate::Wait)
            .collect();
        for conv_id in held {
            self.enqueue(Request::History {
                conv_id,
                before: None,
            });
        }
    }
    pub fn step(&mut self, event: Event, outbox: &outbox::Machine, now: u64) -> Vec<Effect> {
        let mut effects = vec![];
        if matches!(event, Event::SessionOpened | Event::SessionLost) {
            self.verified.clear();
            self.abandoned.clear();
            self.reconciled = false;
            self.retry_at = None;
        }
        match event {
            Event::SessionOpened => {
                self.online = true;
                self.queue.clear();
                self.flight = None;
                self.queue.push_back(Request::List);
                if let Some(o) = &self.open {
                    self.queue.push_back(Request::History {
                        conv_id: o.conv_id.clone(),
                        before: None,
                    });
                }
            }
            Event::SessionLost => {
                self.online = false;
                self.queue.clear();
                self.flight = None;
                if let Some(o) = &mut self.open {
                    o.typing_until = None;
                }
            }
            Event::Open(id) => {
                if id.as_ref().is_some_and(|id| self.tombstones.blocks(id))
                    || self.open.as_ref().map(|o| &o.conv_id) == id.as_ref()
                {
                    return effects;
                }
                self.open = id.map(|conv_id| Open {
                    conv_id,
                    items: vec![],
                    older_more: false,
                    typing_until: None,
                    fresh: true,
                });
                if let Some(o) = &mut self.open {
                    for row in outbox
                        .rows
                        .iter()
                        .filter(|r| r.message.conv_id == o.conv_id && r.mark.pending())
                    {
                        self.arrival += 1;
                        let mut item = Item::live(
                            "user",
                            &row.message.message_id,
                            &row.message.text,
                            now as i64,
                        );
                        item.arrival = self.arrival;
                        o.items.push(item);
                    }
                }
                self.queue.retain(|r| match r {
                    Request::List => true,
                    Request::History { conv_id, before } => {
                        before.is_none() && outbox.pending(conv_id, None)
                    }
                });
                if let Some(conv_id) = self.open.as_ref().map(|o| o.conv_id.clone()) {
                    self.enqueue(Request::History {
                        conv_id,
                        before: None,
                    });
                }
            }
            Event::New(id) => {
                self.upsert(Conversation {
                    conv_id: id.clone(),
                    updated_at: now as i64,
                    title: None,
                    archived: false,
                    deleted: false,
                });
                effects.extend(self.step(Event::Open(Some(id)), outbox, now));
            }
            Event::Older(id) => {
                if let Some(o) = self
                    .open
                    .as_ref()
                    .filter(|o| o.conv_id == id && o.older_more)
                {
                    if let Some(before) = o.items.iter().filter_map(|i| i.seq).min() {
                        self.enqueue(Request::History {
                            conv_id: id,
                            before: Some(before),
                        });
                    }
                }
            }
            Event::Outgoing(message) => {
                if !self.tombstones.blocks(&message.conv_id)
                    && !self.list.iter().any(|c| c.conv_id == message.conv_id)
                {
                    self.upsert(Conversation {
                        conv_id: message.conv_id.clone(),
                        updated_at: now as i64,
                        title: None,
                        archived: false,
                        deleted: false,
                    });
                }
                self.add(
                    &message.conv_id,
                    Item::live("user", &message.message_id, &message.text, now as i64),
                );
                if self.reconciled {
                    self.probe(outbox);
                }
            }
            Event::Retried(id) => {
                if let Some(o) = &mut self.open {
                    o.items.retain(|i| i.kind != "user" || i.id != id);
                }
            }
            Event::Delete(id) => self.tombstones.begin(&id, now),
            Event::Tick => {
                if let Some(f) = self.flight.take_if(|f| now >= f.deadline) {
                    match f.request {
                        Request::List => self.relist(now),
                        Request::History { conv_id, .. } => {
                            *self.abandoned.entry(conv_id).or_default() += 1;
                        }
                    }
                }
                if self.retry_at.is_some_and(|t| now >= t) {
                    self.retry_at = None;
                    self.enqueue(Request::List);
                }
                let expiry = self.tombstones.expire(now);
                if expiry.retry {
                    self.enqueue(Request::List);
                }
                if expiry.notify {
                    effects.push(Effect::Notice(UNCONFIRMED));
                }
                if let Some(o) = &mut self.open {
                    if o.typing_until.is_some_and(|t| now >= t) {
                        o.typing_until = None;
                    }
                }
            }
            Event::Live(event) => {
                match event {
                    Envelope::ConvList(ConvList {
                        conversations: Some(mut rows),
                        raw,
                    }) if matches!(
                        self.flight.as_ref().map(|f| &f.request),
                        Some(Request::List)
                    ) =>
                    {
                        let complete = raw == rows.len() && raw < 2000;
                        if complete {
                            let gone: Vec<String> = self
                                .listed
                                .iter()
                                .filter(|id| {
                                    !self.tombstones.blocks(id)
                                        && !rows.iter().any(|r| r.conv_id == **id)
                                })
                                .cloned()
                                .collect();
                            for id in gone {
                                self.tombstones.confirm(&id);
                                self.listed.remove(&id);
                            }
                        }
                        self.tombstones.hide(&mut rows);
                        for r in &rows {
                            self.observed.remove(&r.conv_id);
                        }
                        self.listed.extend(rows.iter().map(|r| r.conv_id.clone()));
                        self.verified.extend(rows.iter().map(|r| r.conv_id.clone()));
                        self.list.retain(|c| {
                            !rows.iter().any(|r| r.conv_id == c.conv_id)
                                && (!complete
                                    || self.observed.contains(&c.conv_id)
                                    || self.open.as_ref().is_some_and(|o| o.conv_id == c.conv_id)
                                    || outbox.pending(&c.conv_id, None))
                        });
                        for c in rows {
                            self.upsert(c);
                        }
                        self.flight = None;
                        self.reconciled = true;
                        self.retry_at = None;
                        self.probe(outbox);
                        effects.push(Effect::Listed);
                    }
                    Envelope::History(History {
                        conv_id,
                        items: Some(items),
                        more,
                        before,
                    }) => {
                        if let Some(arrival) = self.flight.as_ref().filter(|f| {
                            matches!(&f.request, Request::History {conv_id:id,before:b} if *id==conv_id && *b==before)
                        }).map(|f| f.arrival) {
                            if !items.is_empty() && !self.tombstones.blocks(&conv_id) {
                                self.acknowledged(&conv_id);
                            }
                            let newest = before.is_none();
                            if let Some(o) = self.open.as_mut().filter(|o|o.conv_id==conv_id) {
                                let opened = newest && std::mem::take(&mut o.fresh);
                                if newest {
                                    self.queue.retain(|r| !matches!(r, Request::History {conv_id:id,before:Some(_)} if *id==conv_id));
                                    o.items.retain(|i| {
                                        (i.kind=="user" && outbox.pending(&conv_id,Some(&i.id)))
                                        || (i.seq.is_none() && i.arrival>arrival && !items.iter().any(|p|p.same_key(i)))
                                    });
                                }
                                for item in &items {
                                    o.items.retain(|i|!i.same_key(item));
                                    o.items.push(item.clone());
                                }
                                o.older_more=more;
                                effects.push(Effect::Page {conv_id,items:items.len(),more,newest,opened});
                            }
                            self.flight=None;
                        } else {
                            self.settle(&conv_id);
                        }
                    }
                    Envelope::Error(e) => match e.conv_id {
                        None => {
                            if self.flight.take_if(|f| f.request == Request::List).is_some() {
                                self.relist(now);
                            }
                        }
                        Some(c) => {
                            if self.flight.as_ref().is_some_and(|f| {
                                matches!(&f.request, Request::History { conv_id, .. } if *conv_id == c)
                            }) {
                                self.flight = None;
                            } else if !self.settle(&c)
                                && e.code == "internal"
                                && self.tombstones.fail(&c)
                            {
                                self.enqueue(Request::List);
                            }
                        }
                    },
                    Envelope::Delivered(r)
                        if outbox.rows.iter().any(|o| {
                            o.message.conv_id == r.conv_id && o.message.message_id == r.message_id
                        }) && !self.tombstones.blocks(&r.conv_id) =>
                    {
                        self.acknowledged(&r.conv_id);
                    }
                    Envelope::MessageError(e) if e.code == "run_failed" => {
                        if let Some(o) = self
                            .open
                            .as_mut()
                            .filter(|o| e.conv_id.as_ref().is_none_or(|c| *c == o.conv_id))
                        {
                            for item in &mut o.items {
                                if item.kind == "user" && e.message_id.as_ref() == Some(&item.id) {
                                    item.run_failed = true;
                                }
                            }
                        }
                    }
                    Envelope::ConvUpdate(mut c) => {
                        if c.deleted {
                            self.tombstones.confirm(&c.conv_id);
                            self.listed.remove(&c.conv_id);
                        } else if self.tombstones.host_has(&c.conv_id) {
                            self.verified.insert(c.conv_id.clone());
                        }
                        if c.archived || self.tombstones.blocks(&c.conv_id) {
                            self.observed.remove(&c.conv_id);
                            self.list.retain(|old| old.conv_id != c.conv_id);
                            if self.open.as_ref().is_some_and(|o| o.conv_id == c.conv_id) {
                                self.open = None;
                                effects.push(Effect::Notice(REMOVED));
                            }
                        } else {
                            if !self.listed.contains(&c.conv_id) {
                                self.observed.insert(c.conv_id.clone());
                            }
                            c.updated_at = self
                                .list
                                .iter()
                                .find(|old| old.conv_id == c.conv_id)
                                .map_or(now as i64, |old| old.updated_at);
                            self.upsert(c);
                        }
                        effects.push(Effect::Listed);
                    }
                    Envelope::Reply(r) if self.tombstones.blocks(&r.conv_id) => {}
                    Envelope::Reply(r) => {
                        if !self.known(&r.conv_id) {
                            self.observed.insert(r.conv_id.clone());
                            if self.reconciled {
                                self.verified.insert(r.conv_id.clone());
                            }
                        }
                        if let Some(c) = self.list.iter_mut().find(|c| c.conv_id == r.conv_id) {
                            c.updated_at = c.updated_at.max(r.ts);
                        } else {
                            self.upsert(Conversation {
                                conv_id: r.conv_id.clone(),
                                updated_at: r.ts,
                                title: None,
                                archived: false,
                                deleted: false,
                            });
                        }
                        if let Some(o) = self.open.as_mut().filter(|o| o.conv_id == r.conv_id) {
                            o.typing_until = None;
                        }
                        self.add(
                            &r.conv_id,
                            Item::live("agent", &r.message_id, &r.text, r.ts),
                        );
                    }
                    Envelope::RunStarted(r) => {
                        if self.open.as_ref().is_some_and(|o| {
                            o.conv_id == r.conv_id
                                && !o
                                    .items
                                    .iter()
                                    .any(|i| i.kind == "user" && i.id == r.message_id)
                        }) {
                            let request = Request::History {
                                conv_id: r.conv_id,
                                before: None,
                            };
                            if self.online && !self.queue.contains(&request) {
                                self.queue.push_back(request);
                            }
                        }
                    }
                    Envelope::Typing(t) => {
                        if let Some(o) = self.open.as_mut().filter(|o| o.conv_id == t.conv_id) {
                            o.typing_until = t.active.then_some(now + 30_000);
                        }
                    }
                    Envelope::Tool(t) if t.call.known() => {
                        if let Some(o) = self.open.as_mut().filter(|o| o.conv_id == t.conv_id) {
                            if let Some(i) = o
                                .items
                                .iter_mut()
                                .find(|i| i.kind == "tools" && i.id == t.message_id)
                            {
                                i.tools.retain(|c| c.call_id != t.call.call_id);
                                i.tools.push(t.call);
                            } else {
                                let mut item = Item::live("tools", &t.message_id, "", now as i64);
                                item.tools.push(t.call);
                                self.add(&t.conv_id, item);
                            }
                        }
                    }
                    _ => {}
                }
            }
        }
        self.list.retain(|c| !self.tombstones.blocks(&c.conv_id));
        self.queue.retain(
            |r| !matches!(r, Request::History { conv_id, .. } if self.tombstones.blocks(conv_id)),
        );
        if self
            .open
            .as_ref()
            .is_some_and(|o| self.tombstones.blocks(&o.conv_id))
        {
            self.open = None;
            effects.push(Effect::Notice(REMOVED));
        }
        if let Some(o) = &mut self.open {
            o.items
                .sort_by_key(|i| (i.seq.is_none(), i.seq.unwrap_or(0), i.arrival));
        }
        self.list.sort_by_key(|c| std::cmp::Reverse(c.updated_at));
        if self.online && self.flight.is_none() {
            if let Some(request) = self.queue.pop_front() {
                let envelope = match &request {
                    Request::List => Envelope::ConvList(ConvList {
                        conversations: None,
                        raw: 0,
                    }),
                    Request::History { conv_id, before } => Envelope::History(History {
                        conv_id: conv_id.clone(),
                        before: *before,
                        items: None,
                        more: false,
                    }),
                };
                self.flight = Some(Flight {
                    request,
                    arrival: self.arrival,
                    deadline: now + 30_000,
                });
                effects.push(Effect::Send(envelope));
            }
        }
        effects
    }
    pub fn due(&self, now: u64) -> bool {
        self.flight.as_ref().is_some_and(|f| now >= f.deadline)
            || self.retry_at.is_some_and(|t| now >= t)
            || self.tombstones.due(now)
            || self
                .open
                .as_ref()
                .is_some_and(|o| o.typing_until.is_some_and(|t| now >= t))
    }
    fn relist(&mut self, now: u64) {
        if !self.reconciled {
            self.retry_at = Some(now + RETRY_MS);
        }
    }
    fn settle(&mut self, conv_id: &str) -> bool {
        let Some(n) = self.abandoned.get_mut(conv_id) else {
            return false;
        };
        *n -= 1;
        if *n == 0 {
            self.abandoned.remove(conv_id);
        }
        true
    }
    fn enqueue(&mut self, request: Request) {
        if self.online
            && !self.queue.contains(&request)
            && !self.flight.as_ref().is_some_and(|f| f.request == request)
        {
            self.queue.push_back(request);
        }
    }
    fn upsert(&mut self, conv: Conversation) {
        self.list.retain(|c| c.conv_id != conv.conv_id);
        if !conv.archived && !conv.deleted {
            self.list.push(conv);
        }
    }
    fn add(&mut self, conv_id: &str, mut item: Item) {
        if let Some(o) = self.open.as_mut().filter(|o| o.conv_id == conv_id) {
            self.arrival += 1;
            item.arrival = self.arrival;
            o.items.retain(|i| !i.same_key(&item));
            o.items.push(item);
        }
    }
}
