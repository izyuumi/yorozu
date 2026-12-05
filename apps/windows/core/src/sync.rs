use crate::{
    events::{ConvList, Envelope, History, Message},
    model::{Conversation, Item},
    outbox,
    patch::{clip_title, ConvPatch},
};
use std::collections::{HashMap, VecDeque};
pub const REMOVED: &str = "This conversation was deleted on another device.";
pub const UNSURE: &str =
    "The host didn’t confirm a conversation change. Yorozu will check the list again.";
#[derive(Default)]
pub struct Machine {
    pub list: Vec<Conversation>,
    pub open: Option<Open>,
    seen: HashMap<String, Cached>,
    pending: HashMap<String, Conversation>,
    stale: Vec<ConvPatch>,
    unsure: bool,
    online: bool,
    queue: VecDeque<Request>,
    flight: Option<Flight>,
    arrival: u64,
    revision: u64,
}
#[derive(Default)]
struct Cached {
    items: Vec<Item>,
    older_more: bool,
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
    Patch(ConvPatch),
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
    Patch(ConvPatch),
    Live(Envelope),
    Tick,
}
#[derive(Debug)]
pub enum Effect {
    Send(Envelope),
    Notice(&'static str),
    Failed(String),
    Fresh,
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
                self.items(&conv.conv_id)
                    .iter()
                    .find(|i| i.kind == "user")
                    .and_then(|i| i.text.lines().next())
                    .map(str::to_owned)
            })
            .unwrap_or_else(|| "New conversation".into())
    }
    pub fn step(&mut self, event: Event, outbox: &outbox::Machine, now: u64) -> Vec<Effect> {
        let mut effects = vec![];
        let quiet = matches!(
            event,
            Event::Tick
                | Event::Live(
                    Envelope::Typing(_)
                        | Envelope::ReadCursor(_)
                        | Envelope::Delivered(_)
                        | Envelope::Tool(_)
                        | Envelope::RunStarted(_)
                )
        );
        match event {
            Event::SessionOpened => {
                self.online = true;
                self.queue.clear();
                self.flight = None;
                if self.settle() {
                    effects.push(Effect::Listed);
                }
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
                if self.settle() {
                    effects.push(Effect::Listed);
                }
            }
            Event::Open(id) => {
                if self.open.as_ref().map(|o| &o.conv_id) == id.as_ref() {
                    return effects;
                }
                self.close();
                self.open = id.map(|conv_id| {
                    let cached = self.seen.remove(&conv_id).unwrap_or_default();
                    Open {
                        conv_id,
                        items: cached.items,
                        older_more: cached.older_more,
                        typing_until: None,
                        fresh: true,
                    }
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
                        o.items.retain(|i| !i.same_key(&item));
                        o.items.push(item);
                    }
                }
                self.queue
                    .retain(|r| matches!(r, Request::List | Request::Patch(_)));
                if let Some(o) = &self.open {
                    if self.online {
                        self.queue.push_back(Request::History {
                            conv_id: o.conv_id.clone(),
                            before: None,
                        });
                    }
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
                if !self.list.iter().any(|c| c.conv_id == message.conv_id) {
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
            }
            Event::Retried(id) => {
                if let Some(o) = &mut self.open {
                    o.items.retain(|i| i.kind != "user" || i.id != id);
                }
                for cached in self.seen.values_mut() {
                    cached.items.retain(|i| i.kind != "user" || i.id != id);
                }
            }
            Event::Patch(mut patch) => 'patch: {
                patch.title = patch.title.map(|t| clip_title(&t));
                let Some(i) = self.list.iter().position(|c| c.conv_id == patch.conv_id) else {
                    break 'patch;
                };
                if !self.online || (patch.deleted == Some(true) && !self.list[i].archived) {
                    break 'patch;
                }
                let row = &self.list[i];
                let redundant = patch.deleted != Some(true)
                    && patch.pinned.is_none()
                    && patch.archived.is_none_or(|a| a == row.archived)
                    && patch.title.as_ref().is_none_or(|t| {
                        row.title.as_deref() == Some(t.as_str()) || (t.is_empty() && row.title.is_none())
                    });
                if redundant {
                    break 'patch;
                }
                let id = patch.conv_id.clone();
                let leaves = patch.deleted == Some(true) || patch.archived == Some(true);
                self.pending
                    .entry(id.clone())
                    .or_insert_with(|| self.list[i].clone());
                self.queue.push_back(Request::Patch(patch));
                self.reconcile(&id);
                if leaves && self.open.as_ref().is_some_and(|o| o.conv_id == id) {
                    self.close();
                    effects.push(Effect::Fresh);
                }
                effects.push(Effect::Listed);
            }
            Event::Tick => {
                if self.flight.as_ref().is_some_and(|f| now >= f.deadline) {
                    match self.flight.take().map(|f| f.request) {
                        Some(Request::Patch(p)) => {
                            self.stale.push(p);
                            if !self.queue.contains(&Request::List) {
                                self.queue.push_front(Request::List);
                            }
                        }
                        Some(Request::List) if !self.stale.is_empty() => {
                            if !std::mem::replace(&mut self.unsure, true) {
                                effects.push(Effect::Failed(UNSURE.into()));
                            }
                            self.queue.retain(|r| *r != Request::List);
                            self.queue.push_front(Request::List);
                        }
                        _ => {}
                    }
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
                        conversations: Some(rows),
                        raw,
                    }) if matches!(
                        self.flight.as_ref().map(|f| &f.request),
                        Some(Request::List)
                    ) =>
                    {
                        let capped = raw.max(rows.len()) >= 2000;
                        self.list.retain(|c| {
                            !rows.iter().any(|r| r.conv_id == c.conv_id)
                                && (capped
                                    || self.open.as_ref().is_some_and(|o| o.conv_id == c.conv_id)
                                    || outbox.pending(&c.conv_id, None))
                        });
                        if !capped {
                            let gone: Vec<String> = self
                                .pending
                                .keys()
                                .filter(|id| !rows.iter().any(|r| r.conv_id == **id))
                                .cloned()
                                .collect();
                            for id in gone {
                                self.pending.remove(&id);
                                self.queue.retain(
                                    |r| !matches!(r, Request::Patch(p) if p.conv_id == id),
                                );
                            }
                        }
                        for c in rows {
                            match self.pending.get_mut(&c.conv_id) {
                                Some(base) => *base = c,
                                None => self.upsert(c),
                            }
                        }
                        self.flight = None;
                        self.stale.clear();
                        let ids: Vec<String> = self.pending.keys().cloned().collect();
                        for id in ids {
                            self.reconcile(&id);
                        }
                        effects.push(Effect::Listed);
                    }
                    Envelope::History(History {
                        conv_id,
                        items: Some(items),
                        more,
                        before,
                    }) => {
                        if let Some(flight) = self.flight.as_ref().filter(|f| {
                            matches!(&f.request, Request::History {conv_id:id,before:b} if *id==conv_id && *b==before)
                        }) {
                            let newest = before.is_none();
                            if let Some(o) = self.open.as_mut().filter(|o|o.conv_id==conv_id) {
                                let opened = newest && std::mem::take(&mut o.fresh);
                                let mut older_more = more;
                                if newest {
                                    self.queue.retain(|r| !matches!(r, Request::History {conv_id:id,before:Some(_)} if *id==conv_id));
                                    let floor = items.iter().filter_map(|i| i.seq).min();
                                    let keep = floor.filter(|floor| more && o.items.iter().filter_map(|i| i.seq).max().is_some_and(|top| top >= *floor));
                                    if keep.is_some() {
                                        older_more = o.older_more;
                                    }
                                    o.items.retain(|i| {
                                        keep.is_some_and(|floor| i.seq.is_some_and(|s| s < floor))
                                        || (i.kind=="user" && outbox.pending(&conv_id,Some(&i.id)))
                                        || (i.seq.is_none() && i.arrival>flight.arrival && !items.iter().any(|p|p.same_key(i)))
                                    });
                                }
                                for item in &items {
                                    o.items.retain(|i|!i.same_key(item));
                                    o.items.push(item.clone());
                                }
                                o.older_more=older_more;
                                effects.push(Effect::Page {conv_id,items:items.len(),more,newest,opened});
                            }
                            self.flight=None;
                        }
                    }
                    Envelope::Error(e) => {
                        let ours = |id: &String| e.conv_id.as_ref().is_none_or(|c| c == id);
                        match self.flight.as_ref().map(|f| &f.request) {
                            Some(Request::Patch(p)) if ours(&p.conv_id) => {
                                let id = p.conv_id.clone();
                                self.flight = None;
                                self.reconcile(&id);
                                effects.push(Effect::Failed(format!(
                                    "The host couldn’t change this conversation: {}",
                                    e.message
                                )));
                                effects.push(Effect::Listed);
                            }
                            Some(Request::History { conv_id, .. }) if ours(conv_id) => {
                                self.flight = None
                            }
                            Some(Request::List) if e.conv_id.is_some() => {
                                let id = e.conv_id.clone().unwrap_or_default();
                                if let Some(k) = self.stale.iter().position(|p| p.conv_id == id) {
                                    self.stale.remove(k);
                                    self.reconcile(&id);
                                    effects.push(Effect::Failed(format!(
                                        "The host couldn’t change this conversation: {}",
                                        e.message
                                    )));
                                    effects.push(Effect::Listed);
                                }
                            }
                            Some(Request::List) => {
                                self.flight = None;
                                if !self.stale.is_empty() {
                                    for p in std::mem::take(&mut self.stale) {
                                        self.reconcile(&p.conv_id);
                                    }
                                    effects.push(Effect::Failed(format!(
                                        "The host couldn’t refresh the conversation list: {}",
                                        e.message
                                    )));
                                    effects.push(Effect::Listed);
                                }
                            }
                            _ => {}
                        }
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
                        let id = c.conv_id.clone();
                        let confirms = |p: &ConvPatch| {
                            c.deleted
                                || (p.deleted != Some(true)
                                    && p.archived.is_none_or(|a| a == c.archived)
                                    && p.title.as_ref().is_none_or(|t| c.title.as_ref() == Some(t)))
                        };
                        if matches!(self.flight.as_ref().map(|f| &f.request), Some(Request::Patch(p)) if p.conv_id == id && confirms(p))
                        {
                            self.flight = None;
                        }
                        if c.deleted {
                            self.pending.remove(&id);
                            self.stale.retain(|p| p.conv_id != id);
                            self.queue
                                .retain(|r| !matches!(r, Request::Patch(p) if p.conv_id == id));
                            self.list.retain(|old| old.conv_id != id);
                            self.seen.remove(&id);
                            if self.open.as_ref().is_some_and(|o| o.conv_id == id) {
                                self.open = None;
                                effects.push(Effect::Notice(REMOVED));
                                effects.push(Effect::Fresh);
                            }
                        } else {
                            c.updated_at = self
                                .list
                                .iter()
                                .find(|old| old.conv_id == id)
                                .or(self.pending.get(&id))
                                .map_or(now as i64, |old| old.updated_at);
                            match self.pending.get_mut(&id) {
                                Some(base) => *base = c,
                                None => self.upsert(c),
                            }
                            self.reconcile(&id);
                        }
                        effects.push(Effect::Listed);
                    }
                    Envelope::Reply(r) => {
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
                        self.reconcile(&r.conv_id);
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
        if self.online && self.flight.is_none() {
            while let Some(mut request) = self.queue.pop_front() {
                if let Request::Patch(p) = &request {
                    let base = self.pending.get(&p.conv_id);
                    let refused = p.deleted == Some(true) && !base.is_some_and(|b| b.archived);
                    let redundant = base.is_some_and(|b| {
                        p.deleted != Some(true)
                            && p.pinned.is_none()
                            && p.archived.is_none_or(|a| a == b.archived)
                            && p.title
                                .as_ref()
                                .is_none_or(|t| !t.is_empty() && b.title.as_ref() == Some(t))
                    });
                    if refused || redundant {
                        let id = p.conv_id.clone();
                        self.reconcile(&id);
                        if refused {
                            effects.push(Effect::Failed(
                                "This conversation wasn’t deleted because it isn’t archived."
                                    .into(),
                            ));
                        }
                        effects.push(Effect::Listed);
                        continue;
                    }
                    if p.title.as_ref().is_some_and(String::is_empty) {
                        effects.push(Effect::Send(Envelope::ConvPatch(p.clone())));
                        self.stale.push(p.clone());
                        self.queue.retain(|r| *r != Request::List);
                        request = Request::List;
                    }
                }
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
                    Request::Patch(p) => Envelope::ConvPatch(p.clone()),
                };
                self.flight = Some(Flight {
                    request,
                    arrival: self.arrival,
                    deadline: now + 30_000,
                });
                effects.push(Effect::Send(envelope));
                break;
            }
        }
        self.unsure &= !self.stale.is_empty();
        if let Some(o) = &mut self.open {
            o.items
                .sort_by_key(|i| (i.seq.is_none(), i.seq.unwrap_or(0), i.arrival));
        }
        self.list.sort_by_key(|c| std::cmp::Reverse(c.updated_at));
        if !quiet || effects.iter().any(|e| !matches!(e, Effect::Send(_))) {
            self.revision += 1;
        }
        effects
    }
    pub fn due(&self, now: u64) -> bool {
        self.flight.as_ref().is_some_and(|f| now >= f.deadline)
            || self
                .open
                .as_ref()
                .is_some_and(|o| o.typing_until.is_some_and(|t| now >= t))
    }
    fn enqueue(&mut self, request: Request) {
        if self.online
            && !self.queue.contains(&request)
            && !self.flight.as_ref().is_some_and(|f| f.request == request)
        {
            self.queue.push_back(request);
        }
    }
    pub fn items(&self, conv_id: &str) -> &[Item] {
        match &self.open {
            Some(o) if o.conv_id == conv_id => &o.items,
            _ => self
                .seen
                .get(conv_id)
                .map(|c| c.items.as_slice())
                .unwrap_or_default(),
        }
    }
    pub fn revision(&self) -> u64 {
        self.revision
    }
    fn close(&mut self) {
        if let Some(o) = self.open.take() {
            self.seen.insert(
                o.conv_id,
                Cached {
                    items: o.items,
                    older_more: o.older_more,
                },
            );
        }
    }
    fn settle(&mut self) -> bool {
        if !self.unsure {
            self.stale.clear();
        }
        let ids: Vec<String> = self.pending.keys().cloned().collect();
        for id in &ids {
            self.reconcile(id);
        }
        !ids.is_empty()
    }
    fn reconcile(&mut self, conv_id: &str) {
        let Some(base) = self.pending.get(conv_id) else {
            return;
        };
        let mut row = base.clone();
        let ops: Vec<&ConvPatch> = self
            .stale
            .iter()
            .chain(
                self.flight
                    .iter()
                    .map(|f| &f.request)
                    .chain(&self.queue)
                    .filter_map(|r| match r {
                        Request::Patch(p) => Some(p),
                        _ => None,
                    }),
            )
            .filter(|p| p.conv_id == conv_id)
            .collect();
        let empty = ops.is_empty();
        let mut gone = row.deleted;
        for p in ops {
            if let Some(title) = &p.title {
                row.title = (!title.is_empty()).then(|| title.clone());
            }
            if let Some(archived) = p.archived {
                row.archived = archived;
            }
            gone |= p.deleted == Some(true);
        }
        if let Some(shown) = self.list.iter().find(|c| c.conv_id == conv_id) {
            row.updated_at = row.updated_at.max(shown.updated_at);
        }
        if empty {
            self.pending.remove(conv_id);
        }
        match self.list.iter().position(|c| c.conv_id == conv_id) {
            Some(i) if gone => {
                self.list.remove(i);
            }
            Some(i) => self.list[i] = row,
            None if !gone => self.list.push(row),
            None => {}
        }
    }
    fn upsert(&mut self, conv: Conversation) {
        self.list.retain(|c| c.conv_id != conv.conv_id);
        if !conv.deleted {
            self.list.push(conv);
        }
    }
    fn add(&mut self, conv_id: &str, mut item: Item) {
        self.arrival += 1;
        item.arrival = self.arrival;
        let items = match self.open.as_mut().filter(|o| o.conv_id == conv_id) {
            Some(o) => &mut o.items,
            None if self.list.iter().any(|c| c.conv_id == conv_id) => {
                &mut self.seen.entry(conv_id.to_owned()).or_default().items
            }
            None => return,
        };
        items.retain(|i| !i.same_key(&item));
        items.push(item);
    }
}
