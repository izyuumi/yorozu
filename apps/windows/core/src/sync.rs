use crate::{
    events::{ConvList, Envelope, History, Message},
    i18n::{self, Locale},
    model::{Conversation, Item},
    outbox,
    patch::{clip_title, ConvPatch},
};
use std::collections::{HashMap, HashSet, VecDeque};
pub const REMOVED: &str = "This conversation was archived or deleted on another device.";
pub const RENAME_FAILED: &str = "The host couldn’t rename this conversation.";
#[derive(Default)]
pub struct Machine {
    pub current_device: Option<(String, Option<String>)>,
    pub list: Vec<Conversation>,
    pub open: Option<Open>,
    pub erased: Vec<(u64, String)>,
    erased_seq: u64,
    stash: HashMap<String, Vec<Item>>,
    seen: HashMap<String, Vec<Item>>,
    floors: HashMap<String, i64>,
    hosted: HashSet<String>,
    complete_list: bool,
    renames: Vec<(String, String)>,
    online: bool,
    history_ids: bool,
    queue: VecDeque<Request>,
    flight: Option<Flight>,
    unread_queue: VecDeque<UnreadScan>,
    unread_flight: Option<UnreadFlight>,
    unread_scanned: HashMap<String, u64>,
    arrival: u64,
    revision: u64,
    unconfirmed_cards: VecDeque<(String, String)>,
    retries: usize,
    retry_at: Option<u64>,
    owed: Vec<Owed>,
    requeued: bool,
}
pub struct Open {
    pub conv_id: String,
    pub items: Vec<Item>,
    pub older_more: bool,
    floor: Option<i64>,
    pub fresh: bool,
}
impl Open {
    pub fn message_mut(&mut self, conv_id: &str, id: &str) -> Option<&mut Item> {
        if self.conv_id != conv_id {
            return None;
        }
        self.items
            .iter_mut()
            .find(|i| matches!(i.kind.as_str(), "user" | "agent") && i.id == id)
    }
}
#[derive(Clone, Debug, PartialEq, Eq)]
enum Request {
    Erase(String),
    List,
    History {
        conv_id: String,
        before: Option<i64>,
    },
    Rename {
        conv_id: String,
        title: String,
    },
}
const ERASE_UNCONFIRMED: &str = "The host didn’t confirm the conversation was deleted.";
const RENAME_WINDOW: u64 = 5_000;
const RETRY_DELAYS: [u64; 3] = [1_000, 5_000, 15_000];
const REQUEST_WINDOW: u64 = 30_000;
const MAX_UNCONFIRMED_CARDS: usize = 64;
struct Flight {
    request: Request,
    request_id: Option<String>,
    arrival: u64,
    deadline: u64,
    obsolete: bool,
}
struct UnreadScan {
    conv_id: String,
    rev: Option<u64>,
    before: Option<i64>,
    retried: bool,
}
struct UnreadFlight {
    scan: UnreadScan,
    request_id: String,
    deadline: u64,
}
struct Owed {
    conv_id: String,
    arrival: u64,
    until: u64,
    alone: bool,
}
pub enum Event {
    Erase(String),
    SessionOpened(bool),
    SessionLost,
    Open(Option<String>),
    New(String),
    Older(String),
    Outgoing(Message),
    Retried { conv_id: String, message_id: String },
    Rename { conv_id: String, title: String },
    Section { conv_id: String, section: String },
    Live(Envelope),
    Tick,
}
#[derive(Debug)]
pub enum Effect {
    Send(Envelope),
    Notice(&'static str),
    Erased(String),
    Listed,
    UnreadPage(String, Vec<(String, i64)>),
    Page {
        conv_id: String,
        items: usize,
        more: bool,
        newest: bool,
        opened: bool,
        replied: bool,
        recovered: Vec<String>,
        replies: Vec<(String, i64)>,
    },
    Reacted {
        conv_id: String,
        message_id: String,
        reactions: crate::reactions::Reactions,
    },
}
impl Machine {
    pub(crate) fn title_hint(&self, conv: &Conversation) -> Option<String> {
        conv.title.clone().or_else(|| {
            self.items(&conv.conv_id)
                .iter()
                .find(|i| i.kind == "user")
                .and_then(|i| i.text.lines().next())
                .map(str::to_owned)
        })
    }

    pub fn title_for(&self, locale: Locale, conv: &Conversation) -> String {
        self.title_hint(conv)
            .unwrap_or_else(|| i18n::lookup(locale, "New conversation").to_owned())
    }

    pub fn title(&self, conv: &Conversation) -> String {
        self.title_for(Locale::system(), conv)
    }
    pub fn items(&self, conv_id: &str) -> &[Item] {
        match &self.open {
            Some(o) if o.conv_id == conv_id => &o.items,
            _ => self.seen.get(conv_id).map_or(&[], Vec::as_slice),
        }
    }
    pub fn revision(&self) -> u64 {
        self.revision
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
                        | Envelope::RunStarted(_)
                        | Envelope::Tool(_)
                )
        );
        match event {
            Event::SessionOpened(history_ids) => {
                self.online = true;
                self.history_ids = history_ids;
                self.owed.retain(|d| now < d.until);
                self.drop_patches(&mut effects);
                self.queue.clear();
                self.flight = None;
                self.unread_queue.clear();
                self.unread_flight = None;
                self.owed.iter_mut().for_each(|d| d.alone = false);
                self.rest();
                self.hosted.clear();
                self.complete_list = false;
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
                self.history_ids = false;
                self.drop_patches(&mut effects);
                self.queue.clear();
                self.flight = None;
                self.unread_queue.clear();
                self.unread_flight = None;
                self.rest();
                if let Some(o) = &mut self.open {
                    o.fresh |= !o.older_more && o.items.iter().all(|i| i.kind == "tools");
                }
            }
            Event::Open(id) => {
                if self.open.as_ref().map(|o| &o.conv_id) == id.as_ref() {
                    return effects;
                }
                self.rest();
                self.owed.iter_mut().for_each(|d| d.alone = false);
                self.flight.take_if(|f| f.request_id.is_some());
                if let Some(o) = self.open.take().filter(|o| !o.items.is_empty()) {
                    if let Some(floor) = o.floor {
                        self.floors.insert(o.conv_id.clone(), floor);
                    }
                    self.seen.insert(o.conv_id, o.items);
                }
                self.open = id.map(|conv_id| Open {
                    items: self.seen.remove(&conv_id).unwrap_or_default(),
                    floor: self.floors.remove(&conv_id),
                    conv_id,
                    older_more: false,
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
                        if let Some(device) = &self.current_device {
                            item.set_sender(device);
                        }
                        item.attachments = row
                            .message
                            .attachments
                            .clone()
                            .unwrap_or_default()
                            .into_iter()
                            .map(|a| crate::model::Attachment {
                                uploaded: Some(true),
                                ..a
                            })
                            .collect();
                        item.reply_to = row.message.reply_to.clone();
                        item.arrival = self.arrival;
                        if !o.items.iter().any(|i| i.same_key(&item)) {
                            o.items.push(item);
                        }
                    }
                    for item in self.stash.remove(&o.conv_id).unwrap_or_default() {
                        put_item(&mut o.items, item, false);
                    }
                }
                self.queue.retain(|r| {
                    matches!(
                        r,
                        Request::List | Request::Rename { .. } | Request::Erase(_)
                    )
                });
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
                self.ensure_draft(&id, now);
                effects.extend(self.step(Event::Open(Some(id)), outbox, now));
            }
            Event::Older(id) => {
                let Some(o) = self.open.as_ref().filter(|o| o.conv_id == id) else {
                    return effects;
                };
                let before = if self.history_ids {
                    o.floor
                } else {
                    o.floor
                        .or_else(|| o.items.iter().filter_map(|i| i.seq).min())
                };
                if self.newest_due(now) {
                    if self.enqueue(Request::History {
                        conv_id: id,
                        before: None,
                    }) {
                        self.requeued = true;
                        self.retry_at = None;
                    }
                } else if let Some(before) = before.filter(|_| o.older_more) {
                    self.enqueue(Request::History {
                        conv_id: id,
                        before: Some(before),
                    });
                }
            }
            Event::Outgoing(message) => {
                self.ensure_draft(&message.conv_id, now);
                let mut item = Item::live("user", &message.message_id, &message.text, now as i64);
                if let Some(device) = &self.current_device {
                    item.set_sender(device);
                }
                if let Some(c) = self
                    .list
                    .iter_mut()
                    .find(|c| c.conv_id == message.conv_id && c.local_draft)
                {
                    c.local_draft = false;
                    if c.origin_device_id.is_none() {
                        c.origin_device_id.clone_from(&item.sender_device_id);
                        c.origin_device_name.clone_from(&item.sender_device_name);
                    }
                }
                item.attachments = message
                    .attachments
                    .unwrap_or_default()
                    .into_iter()
                    .map(|a| crate::model::Attachment {
                        uploaded: Some(true),
                        ..a
                    })
                    .collect();
                item.reply_to = message.reply_to.clone();
                self.add(&message.conv_id, item);
            }
            Event::Retried {
                conv_id,
                message_id,
            } => {
                if let Some(o) = self.open.as_mut().filter(|o| o.conv_id == conv_id) {
                    o.items.retain(|i| i.kind != "user" || i.id != message_id);
                }
                if let Some(items) = self.seen.get_mut(&conv_id) {
                    items.retain(|i| i.kind != "user" || i.id != message_id);
                }
            }
            Event::Erase(id) => {
                if self.hosted(&id) {
                    self.enqueue(Request::Erase(id));
                }
            }
            Event::Section { conv_id, section } => {
                let section = section.trim();
                if self.online
                    && self.hosted(&conv_id)
                    && section.encode_utf16().take(65).count() <= 64
                {
                    effects.push(Effect::Send(Envelope::ConvPatch(ConvPatch {
                        conv_id,
                        section: Some((!section.is_empty()).then(|| section.to_owned())),
                        title: None,
                        deleted: None,
                    })));
                }
            }
            Event::Rename { conv_id, title } => {
                let title = clip_title(&title);
                let renaming = |r: &Request| matches!(r, Request::Rename { conv_id: id, .. } if *id == conv_id);
                let outstanding = self.queue.iter().any(renaming)
                    || self.flight.as_ref().is_some_and(|f| renaming(&f.request))
                    || self.renames.iter().any(|(id, _)| *id == conv_id);
                let same = self
                    .list
                    .iter()
                    .find(|c| c.conv_id == conv_id)
                    .is_some_and(|c| c.title.as_deref().unwrap_or("") == title);
                if self.online && self.hosted(&conv_id) && (outstanding || !same) {
                    self.queue.retain(|r| !renaming(r));
                    self.queue.push_back(Request::Rename { conv_id, title });
                }
            }
            Event::Tick => {
                if self.flight.as_ref().is_some_and(|f| now >= f.deadline) {
                    if matches!(
                        self.flight.as_ref().map(|f| &f.request),
                        Some(Request::Erase(_))
                    ) {
                        effects.push(Effect::Notice(ERASE_UNCONFIRMED));
                    }
                    self.fail(now);
                }
                if self.retry_at.is_some_and(|at| now >= at) {
                    self.retry_at = None;
                    if let Some(conv_id) = self.open.as_ref().map(|o| o.conv_id.clone()) {
                        self.requeued |= self.enqueue(Request::History {
                            conv_id,
                            before: None,
                        });
                    }
                }
            }
            Event::Live(event) => match event {
                Envelope::ConvList(ConvList {
                    conversations: Some(rows),
                    raw,
                }) if matches!(
                    self.flight.as_ref().map(|f| &f.request),
                    Some(Request::List)
                ) =>
                {
                    let capped = raw.max(rows.len()) >= 2000;
                    self.complete_list = !capped && raw == rows.len();
                    self.list.retain(|c| {
                        !rows.iter().any(|r| r.conv_id == c.conv_id)
                            && (capped
                                || self.open.as_ref().is_some_and(|o| o.conv_id == c.conv_id)
                                || outbox.pending(&c.conv_id, None))
                    });
                    for c in rows {
                        if c.deleted {
                            self.erase(&c.conv_id, &mut effects);
                        } else {
                            self.hosted.insert(c.conv_id.clone());
                            self.upsert(c);
                        }
                    }
                    self.flight = None;
                    if self.history_ids {
                        for c in &self.list {
                            if !c.archived
                                && !c.deleted
                                && self.hosted.contains(&c.conv_id)
                                && self.open.as_ref().is_none_or(|o| o.conv_id != c.conv_id)
                                && c.rev.is_none_or(|rev| {
                                    self.unread_scanned.get(&c.conv_id) != Some(&rev)
                                })
                                && self
                                    .unread_flight
                                    .as_ref()
                                    .is_none_or(|f| f.scan.conv_id != c.conv_id)
                                && !self.unread_queue.iter().any(|s| s.conv_id == c.conv_id)
                            {
                                self.unread_queue.push_back(UnreadScan {
                                    conv_id: c.conv_id.clone(),
                                    rev: c.rev,
                                    before: None,
                                    retried: false,
                                });
                            }
                        }
                    }
                    effects.push(Effect::Listed);
                }
                Envelope::History(ref page) if self.accepts_unread_page(page) => {
                    let mut scan = self.unread_flight.take().unwrap().scan;
                    if let Some(items) = page.items.as_ref().filter(|_| {
                        self.list
                            .iter()
                            .any(|c| c.conv_id == scan.conv_id && !c.archived && !c.deleted)
                    }) {
                        effects.push(Effect::UnreadPage(
                            scan.conv_id.clone(),
                            items
                                .iter()
                                .filter(|i| i.kind == "agent")
                                .map(|i| (i.id.clone(), i.ts))
                                .collect(),
                        ));
                        if !page.more {
                            if let Some(rev) = scan.rev {
                                self.unread_scanned.insert(scan.conv_id, rev);
                            }
                        } else if let Some(next) = items
                            .iter()
                            .filter_map(|i| i.seq)
                            .min()
                            .filter(|next| scan.before.is_none_or(|before| *next < before))
                        {
                            scan.before = Some(next);
                            scan.retried = false;
                            self.unread_queue.push_back(scan);
                        }
                    }
                }
                Envelope::History(ref page) if !self.accepts_page(page) => return effects,
                Envelope::History(History {
                    conv_id,
                    items: Some(items),
                    more,
                    before,
                    ..
                }) => {
                    let newest = before.is_none();
                    let asked = Request::History {
                        conv_id: conv_id.clone(),
                        before,
                    };
                    let flight = self.flight.take_if(|f| f.request == asked);
                    let stale = flight.as_ref().is_some_and(|f| f.obsolete);
                    let selected = self.open.as_ref().is_some_and(|o| o.conv_id == conv_id);
                    let live = newest && self.online && !stale && selected;
                    let debt = if !self.history_ids && newest && self.online && !stale {
                        self.settle(&conv_id, now)
                    } else {
                        None
                    };
                    let sure = self.history_ids || debt.as_ref().is_some_and(|d| d.alone);
                    let merge = match newest {
                        true => live && (sure || !items.is_empty()),
                        false => selected && flight.is_some() && !stale,
                    };
                    let unsure = live && !merge && (debt.is_some() || flight.is_some());
                    let missing = newest
                        && sure
                        && !more
                        && items.is_empty()
                        && self.complete_list
                        && !self.hosted(&conv_id);
                    let mark = if self.history_ids {
                        flight.as_ref().map_or(0, |f| f.arrival)
                    } else {
                        debt.map_or(0, |d| d.arrival)
                    };
                    if let Some(o) = self.open.as_ref().filter(|_| unsure) {
                        effects.push(Effect::Page {
                            conv_id: conv_id.clone(),
                            items: 0,
                            more: o.older_more,
                            newest,
                            opened: false,
                            replied: false,
                            recovered: Vec::new(),
                            replies: Vec::new(),
                        });
                    }
                    if let Some(o) = self.open.as_mut().filter(|_| merge) {
                        let opened = newest && std::mem::take(&mut o.fresh);
                        let seqs = || o.items.iter().filter_map(|i| i.seq);
                        let top = seqs().max();
                        let cursor = top.and(o.floor.or(seqs().min()));
                        let replied = newest
                            && items.iter().any(|p| {
                                p.kind == "agent"
                                    && p.seq.is_none_or(|s| top.is_none_or(|t| s > t))
                                    && !o.items.iter().any(|i| i.same_key(p))
                            });
                        if newest {
                            self.retries = 0;
                            self.retry_at = None;
                            let again = std::mem::take(&mut self.requeued);
                            self.queue.retain(|r| !matches!(r, Request::History {conv_id:id,before} if *id==conv_id && (again || before.is_some())));
                            o.items.retain(|i| {
                                (!missing && i.seq.is_some())
                                    || (i.kind == "user"
                                        && (outbox.pending(&conv_id, Some(&i.id))
                                            || outbox.failed(&conv_id, &i.id)))
                                    || (!missing
                                        && self.unconfirmed_cards.iter().any(|(c, id)| {
                                            c == &conv_id && id == &i.id && has_card(i)
                                        }))
                                    || (i.arrival > mark && !items.iter().any(|p| p.same_key(i)))
                            });
                        }
                        let low = items.iter().filter_map(|i| i.seq).min();
                        let high = items.iter().filter_map(|i| i.seq).max();
                        match (low.zip(high), cursor) {
                            _ if missing => {
                                o.floor = None;
                                o.older_more = false;
                            }
                            _ if self.history_ids => {
                                o.floor = low.or(before);
                                o.older_more = more;
                            }
                            _ if !newest => {
                                o.floor = match low {
                                    Some(l) if more => Some(l),
                                    None if more => o.floor,
                                    _ => None,
                                };
                                o.older_more = more;
                            }
                            (Some((_, h)), Some(c)) if h < c => o.floor = Some(c),
                            (Some((l, _)), Some(c)) if l > c => {
                                if more && top.is_some_and(|t| t < l) {
                                    o.floor = Some(l);
                                }
                                o.older_more |= more;
                            }
                            (Some((l, _)), _) => {
                                o.floor = more.then_some(l);
                                o.older_more = more;
                            }
                            (None, None) => {
                                o.floor = None;
                                o.older_more = more;
                            }
                            (None, Some(_)) => {}
                        }
                        let more = o.older_more;
                        for item in &items {
                            let mut item = item.clone();
                            if item.kind != "agent" {
                                item.presentation = None;
                            }
                            put_item(&mut o.items, item, true);
                        }
                        self.unconfirmed_cards.retain(|(c, id)| {
                            c != &conv_id
                                || o.items
                                    .iter()
                                    .any(|i| i.id == *id && i.seq.is_none() && has_card(i))
                        });
                        effects.push(Effect::Page {
                            conv_id: conv_id.clone(),
                            items: items.len(),
                            more,
                            newest,
                            opened,
                            replied,
                            replies: items
                                .iter()
                                .filter(|i| i.kind == "agent")
                                .map(|i| (i.id.clone(), i.ts))
                                .collect(),
                            recovered: items
                                .iter()
                                .filter(|item| {
                                    item.kind == "user"
                                        && item.seq.is_some()
                                        && outbox.failed(&conv_id, &item.id)
                                })
                                .map(|item| item.id.clone())
                                .collect(),
                        });
                    }
                    let owed = self.owed.iter().filter(|d| d.conv_id == conv_id);
                    match owed.map(|d| d.until).max() {
                        _ if self.history_ids || !live || !(merge || unsure) => {}
                        Some(until) => {
                            self.retry_at.get_or_insert(until);
                        }
                        None if self.awaits_newest(&conv_id) => {
                            self.requeued |= self.enqueue(Request::History {
                                conv_id: conv_id.clone(),
                                before: None,
                            });
                        }
                        None => self.retry_at = None,
                    }
                    if merge && !items.is_empty() {
                        self.hosted.insert(conv_id);
                    }
                }
                Envelope::HistoryError {
                    ref request_id,
                    ref error,
                } if self.unread_flight.as_ref().is_some_and(|f| {
                    f.request_id == *request_id
                        && error
                            .conv_id
                            .as_ref()
                            .is_none_or(|id| id == &f.scan.conv_id)
                }) =>
                {
                    if let Some(flight) = self.unread_flight.take() {
                        self.retry_unread(flight.scan);
                    }
                }
                Envelope::HistoryError { request_id, error } => {
                    let matches = self.flight.as_ref().is_some_and(|f| {
                        !f.obsolete && f.request_id.as_ref() == Some(&request_id)
                            && matches!(&f.request, Request::History { conv_id, .. } if error.conv_id.as_ref().is_none_or(|id| id == conv_id))
                    });
                    if !matches {
                        return effects;
                    }
                    self.fail(now);
                }
                Envelope::Error(e) => {
                    let scoped = |id: &String| e.conv_id.as_ref().is_none_or(|c| c == id);
                    let flying = match self.flight.as_ref().map(|f| &f.request) {
                        Some(Request::Rename { conv_id, .. }) => Some(conv_id.clone()),
                        _ => None,
                    };
                    let renamed = match &e.conv_id {
                        Some(id) => self.renames.iter().position(|r| r.0 == *id),
                        None => flying
                            .as_ref()
                            .and_then(|id| self.renames.iter().rposition(|r| r.0 == *id)),
                    };
                    match self.flight.as_ref().map(|f| &f.request) {
                        Some(Request::Erase(id)) if scoped(id) && renamed.is_none() => {
                            effects.push(Effect::Notice(ERASE_UNCONFIRMED));
                            self.flight = None;
                        }
                        _ if renamed.is_some() => {
                            let (id, _) = self.renames.remove(renamed.unwrap_or_default());
                            effects.push(Effect::Notice(RENAME_FAILED));
                            if flying.as_ref() == Some(&id) {
                                self.flight = None;
                            }
                        }
                        Some(Request::Rename { conv_id, .. }) if scoped(conv_id) => {
                            effects.push(Effect::Notice(RENAME_FAILED));
                            self.flight = None;
                        }
                        Some(Request::History { .. }) if self.history_ids => {}
                        Some(Request::History { conv_id, before }) if scoped(conv_id) => {
                            if let Some(id) = before.is_none().then(|| conv_id.clone()) {
                                self.settle(&id, now);
                            }
                            self.fail(now);
                        }
                        _ if e.conv_id.is_none() => self.flight = None,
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
                    if self.flight.as_ref().is_some_and(|f| {
                            matches!(&f.request, Request::Rename { conv_id, .. } if *conv_id == c.conv_id)
                        }) {
                            self.flight = None;
                        }
                    if let Some(at) = self.renames.iter().position(|(id, title)| {
                        *id == c.conv_id && (c.deleted || c.title.as_deref().unwrap_or("") == title)
                    }) {
                        self.renames.remove(at);
                    }
                    if c.deleted {
                        self.erase(&c.conv_id, &mut effects);
                    } else if c.archived {
                        self.forget_unread_scan(&c.conv_id);
                        self.list.retain(|old| old.conv_id != c.conv_id);
                        self.close(&c.conv_id, &mut effects);
                    } else {
                        c.updated_at = self
                            .list
                            .iter()
                            .find(|old| old.conv_id == c.conv_id)
                            .map_or(now as i64, |old| old.updated_at);
                        self.hosted.insert(c.conv_id.clone());
                        self.upsert(c);
                    }
                    effects.push(Effect::Listed);
                }
                Envelope::Reply(r) => {
                    let open = self.open.as_ref().is_some_and(|o| o.conv_id == r.conv_id);
                    let listed = self.list.iter().any(|c| c.conv_id == r.conv_id);
                    let item = reply_item(&r);
                    if !open && (!listed || self.stash.contains_key(&r.conv_id)) {
                        self.arrival += 1;
                        let mut item = item.clone();
                        item.arrival = self.arrival;
                        put_item(
                            self.stash.entry(r.conv_id.clone()).or_default(),
                            item,
                            false,
                        );
                    }
                    if let Some(c) = self.list.iter_mut().find(|c| c.conv_id == r.conv_id) {
                        c.updated_at = c.updated_at.max(r.ts);
                    } else {
                        self.upsert(Conversation {
                            conv_id: r.conv_id.clone(),
                            rev: None,
                            updated_at: r.ts,
                            title: None,
                            archived: false,
                            deleted: false,
                            ..Default::default()
                        });
                    }
                    self.add(&r.conv_id, item);
                    self.track_unconfirmed_card(r.conv_id, r.message_id);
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
                        self.requeued = false;
                        if self.online && !self.queue.contains(&request) {
                            self.queue.push_back(request);
                        }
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
                Envelope::Reaction(r) => {
                    let open = self.open.as_mut();
                    if let Some(item) = open.and_then(|o| o.message_mut(&r.conv_id, &r.message_id))
                    {
                        if crate::reactions::apply(&mut item.reactions, &r) {
                            effects.push(Effect::Reacted {
                                conv_id: r.conv_id,
                                message_id: r.message_id,
                                reactions: item.reactions.clone().unwrap_or_default(),
                            });
                        }
                    }
                }
                _ => {}
            },
        }
        if let Some(o) = &mut self.open {
            o.items
                .sort_by_key(|i| (i.seq.is_none(), i.seq.unwrap_or(0), i.arrival));
        }
        self.list.sort_by_key(|c| std::cmp::Reverse(c.updated_at));
        if self.online && self.flight.is_none() {
            if let Some(request) = self.queue.pop_front() {
                let request_id = (self.history_ids && matches!(request, Request::History { .. }))
                    .then(|| crate::frame::b64(uuid::Uuid::new_v4().as_bytes()));
                let envelope = match &request {
                    Request::List => Envelope::ConvList(ConvList {
                        conversations: None,
                        raw: 0,
                    }),
                    Request::History { conv_id, before } => Envelope::History(History {
                        request_id: request_id.clone(),
                        conv_id: conv_id.clone(),
                        before: *before,
                        items: None,
                        more: false,
                    }),
                    Request::Erase(id) => Envelope::ConvPatch(ConvPatch {
                        conv_id: id.clone(),
                        section: None,
                        deleted: Some(true),
                        title: None,
                    }),
                    Request::Rename { conv_id, title } => {
                        self.renames.push((conv_id.clone(), title.clone()));
                        Envelope::ConvPatch(ConvPatch::rename(conv_id, title))
                    }
                };
                let wait = match request {
                    Request::Rename { .. } => RENAME_WINDOW,
                    _ => REQUEST_WINDOW,
                };
                if let Request::History {
                    conv_id,
                    before: None,
                } = &request
                {
                    if !self.history_ids {
                        self.owed.retain(|d| now < d.until);
                        let mut alone = true;
                        for d in self.owed.iter_mut().filter(|d| d.conv_id == *conv_id) {
                            d.alone = false;
                            alone = false;
                        }
                        self.owed.push(Owed {
                            conv_id: conv_id.clone(),
                            arrival: self.arrival,
                            until: now + 2 * REQUEST_WINDOW,
                            alone,
                        });
                    }
                }
                self.flight = Some(Flight {
                    request_id,
                    arrival: self.arrival,
                    request,
                    deadline: now + wait,
                    obsolete: false,
                });
                effects.push(Effect::Send(envelope));
            }
        }
        if let Some(flight) = self.unread_flight.take_if(|f| now >= f.deadline) {
            self.retry_unread(flight.scan);
        }
        if self.online && self.history_ids && self.flight.is_none() && self.unread_flight.is_none()
        {
            while let Some(scan) = self.unread_queue.pop_front() {
                if self
                    .open
                    .as_ref()
                    .is_some_and(|o| o.conv_id == scan.conv_id)
                    || !self
                        .list
                        .iter()
                        .any(|c| c.conv_id == scan.conv_id && !c.archived && !c.deleted)
                {
                    continue;
                }
                let request_id = crate::frame::b64(uuid::Uuid::new_v4().as_bytes());
                effects.push(Effect::Send(Envelope::History(History {
                    conv_id: scan.conv_id.clone(),
                    before: scan.before,
                    request_id: Some(request_id.clone()),
                    items: None,
                    more: false,
                })));
                self.unread_flight = Some(UnreadFlight {
                    scan,
                    request_id,
                    deadline: now + REQUEST_WINDOW,
                });
                break;
            }
        }
        if !quiet {
            self.revision += 1;
        }
        effects
    }
    pub fn due(&self, now: u64) -> bool {
        self.flight.as_ref().is_some_and(|f| now >= f.deadline)
            || self.retry_at.is_some_and(|at| now >= at)
            || self
                .unread_flight
                .as_ref()
                .is_some_and(|f| now >= f.deadline)
    }
    fn rest(&mut self) {
        self.retries = 0;
        self.retry_at = None;
        self.requeued = false;
    }
    fn settle(&mut self, conv_id: &str, now: u64) -> Option<Owed> {
        self.owed.retain(|d| now < d.until);
        let oldest = self.owed.iter().position(|d| d.conv_id == conv_id)?;
        Some(self.owed.remove(oldest))
    }
    fn awaits_newest(&self, conv_id: &str) -> bool {
        self.open
            .as_ref()
            .is_some_and(|o| o.fresh && o.conv_id == conv_id)
    }
    pub(crate) fn accepts_unread_page(&self, page: &History) -> bool {
        self.unread_flight.as_ref().is_some_and(|f| {
            page.request_id.as_ref() == Some(&f.request_id)
                && page.conv_id == f.scan.conv_id
                && page.before == f.scan.before
        })
    }
    pub(crate) fn accepts_page(&self, page: &History) -> bool {
        if !self.history_ids {
            return page.request_id.is_none();
        }
        self.flight.as_ref().is_some_and(|f| {
            !f.obsolete && f.request_id.is_some() && f.request_id == page.request_id
                && matches!(&f.request, Request::History { conv_id, before } if *conv_id == page.conv_id && *before == page.before)
                && self.open.as_ref().is_some_and(|o| o.conv_id == page.conv_id)
        })
    }
    fn fail(&mut self, now: u64) {
        let Some(flight) = self.flight.take() else {
            return;
        };
        let newest = matches!(&flight.request, Request::History { conv_id, before: None } if self.open.as_ref().is_some_and(|o| o.conv_id == *conv_id && (self.history_ids || o.fresh)));
        if newest && !flight.obsolete && self.retry_at.is_none() {
            if let Some(delay) = RETRY_DELAYS.get(self.retries) {
                self.retries += 1;
                self.retry_at = Some(now + delay);
            }
        }
    }
    pub fn reset(&mut self) {
        *self = Self {
            erased_seq: self.erased_seq,
            ..Self::default()
        };
    }
    pub fn acknowledge(&mut self, seq: u64) {
        self.erased.retain(|e| e.0 > seq);
    }
    fn close(&mut self, conv_id: &str, effects: &mut Vec<Effect>) {
        if self.open.as_ref().is_some_and(|o| o.conv_id == conv_id) {
            self.open = None;
            self.unconfirmed_cards.retain(|(c, _)| c != conv_id);
            effects.push(Effect::Notice(REMOVED));
        }
    }
    fn erase(&mut self, conv_id: &str, effects: &mut Vec<Effect>) {
        let requested = self
            .flight
            .take_if(|f| matches!(&f.request, Request::Erase(id) if id == conv_id))
            .is_some();
        self.list.retain(|c| c.conv_id != conv_id);
        if requested {
            self.open.take_if(|o| o.conv_id == conv_id);
        } else {
            self.close(conv_id, effects);
        }
        self.stash.remove(conv_id);
        self.seen.remove(conv_id);
        self.unconfirmed_cards.retain(|(c, _)| c != conv_id);
        self.floors.remove(conv_id);
        self.hosted.remove(conv_id);
        self.forget_unread_scan(conv_id);
        self.renames.retain(|r| r.0 != conv_id);
        self.owed.retain(|d| d.conv_id != conv_id);
        self.queue.retain(|r| {
            !matches!(r, Request::History { conv_id: id, .. } | Request::Rename { conv_id: id, .. } | Request::Erase(id) if id == conv_id)
        });
        if let Some(f) = self
            .flight
            .as_mut()
            .filter(|f| matches!(&f.request, Request::History { conv_id: id, .. } if id == conv_id))
        {
            f.obsolete = true;
        }
        self.erased_seq += 1;
        self.erased.push((self.erased_seq, conv_id.to_owned()));
        effects.push(Effect::Erased(conv_id.to_owned()));
    }
    fn retry_unread(&mut self, mut scan: UnreadScan) {
        if !scan.retried {
            scan.retried = true;
            self.unread_queue.push_back(scan);
        }
    }
    fn forget_unread_scan(&mut self, conv_id: &str) {
        self.unread_scanned.remove(conv_id);
        self.unread_queue.retain(|scan| scan.conv_id != conv_id);
        self.unread_flight.take_if(|f| f.scan.conv_id == conv_id);
    }
    pub fn hosted(&self, conv_id: &str) -> bool {
        self.hosted.contains(conv_id)
    }
    fn drop_patches(&mut self, effects: &mut Vec<Effect>) {
        if self.queue.iter().any(|r| matches!(r, Request::Erase(_)))
            || matches!(
                self.flight.as_ref().map(|f| &f.request),
                Some(Request::Erase(_))
            )
        {
            effects.push(Effect::Notice(ERASE_UNCONFIRMED));
        }
        self.renames.clear();
        let rename = |r: &Request| matches!(r, Request::Rename { .. });
        if self.queue.iter().any(rename) || self.flight.as_ref().is_some_and(|f| rename(&f.request))
        {
            effects.push(Effect::Notice(RENAME_FAILED));
        }
    }
    fn newest_due(&self, now: u64) -> bool {
        self.open.as_ref().is_some_and(|o| {
            if self.history_ids {
                return o.fresh || (self.retries > 0 && !o.older_more);
            }
            let owed = self.retry_at.is_some()
                || self
                    .owed
                    .iter()
                    .any(|d| d.conv_id == o.conv_id && now < d.until);
            o.fresh || (owed && !o.older_more)
        })
    }
    pub(crate) fn opening_refresh_unavailable(&self) -> bool {
        self.open.as_ref().is_some_and(|o| o.fresh) && (!self.online || self.retries != 0)
    }
    pub fn retry(&self, now: u64) -> bool {
        self.open.as_ref().is_some_and(|o| {
            self.newest_due(now)
                && self.idle(&Request::History {
                    conv_id: o.conv_id.clone(),
                    before: None,
                })
        })
    }
    fn enqueue(&mut self, request: Request) -> bool {
        let added = self.idle(&request);
        if added {
            self.queue.push_back(request);
        }
        added
    }
    fn idle(&self, request: &Request) -> bool {
        self.online
            && !self.queue.contains(request)
            && !self
                .flight
                .as_ref()
                .is_some_and(|f| f.request == *request && !f.obsolete)
    }
    fn ensure_draft(&mut self, id: &str, now: u64) {
        if !self.list.iter().any(|c| c.conv_id == id) {
            self.list.push(Conversation {
                conv_id: id.to_owned(),
                local_draft: !self.hosted(id),
                updated_at: now as i64,
                ..Default::default()
            });
        }
    }
    fn upsert(&mut self, conv: Conversation) {
        self.list.retain(|c| c.conv_id != conv.conv_id);
        if !conv.archived && !conv.deleted {
            self.list.push(conv);
        }
    }
    fn track_unconfirmed_card(&mut self, conv_id: String, id: String) {
        if !self
            .items(&conv_id)
            .iter()
            .any(|i| i.id == id && i.seq.is_none() && has_card(i))
        {
            return;
        }
        self.unconfirmed_cards
            .retain(|(c, old)| c != &conv_id || old != &id);
        self.unconfirmed_cards.push_back((conv_id, id));
        if self.unconfirmed_cards.len() <= MAX_UNCONFIRMED_CARDS {
            return;
        }
        let Some((conv_id, id)) = self.unconfirmed_cards.pop_front() else {
            return;
        };
        if let Some(o) = self.open.as_mut().filter(|o| o.conv_id == conv_id) {
            expire_unconfirmed_card(&mut o.items, &id);
        }
        if let Some(items) = self.seen.get_mut(&conv_id) {
            expire_unconfirmed_card(items, &id);
        }
        if let Some(items) = self.stash.get_mut(&conv_id) {
            expire_unconfirmed_card(items, &id);
        }
    }
    fn add(&mut self, conv_id: &str, mut item: Item) {
        let items = match self.open.as_mut().filter(|o| o.conv_id == conv_id) {
            Some(o) => &mut o.items,
            None if self.list.iter().any(|c| c.conv_id == conv_id) => {
                self.seen.entry(conv_id.to_owned()).or_default()
            }
            None => return,
        };
        self.arrival += 1;
        item.arrival = self.arrival;
        put_item(items, item, false);
    }
}

fn reply_item(reply: &crate::events::Reply) -> Item {
    let mut item = Item::live("agent", &reply.message_id, &reply.text, reply.ts);
    item.attachments = reply.attachments.clone().unwrap_or_default();
    item.presentation = reply.presentation.clone();
    item
}

fn has_card(item: &Item) -> bool {
    item.kind == "agent" && item.presentation.as_ref().is_some_and(|p| p.renders())
}

fn expire_unconfirmed_card(items: &mut [Item], id: &str) {
    if let Some(item) = items
        .iter_mut()
        .find(|i| i.id == id && i.seq.is_none() && has_card(i))
    {
        if let Some(card) = item.presentation.take() {
            if item.text.is_empty() {
                item.text = card.fallback_text();
            }
        }
    }
}

fn put_item(items: &mut Vec<Item>, mut incoming: Item, history: bool) {
    if let Some(index) = items.iter().position(|old| old.same_key(&incoming)) {
        let old = items.remove(index);
        if has_card(&old) || has_card(&incoming) {
            merge_card_row(&mut incoming, old, history);
        }
    }
    items.push(incoming);
}

fn merge_card_row(incoming: &mut Item, old: Item, history: bool) {
    let had_card = has_card(incoming);
    if !history {
        incoming.seq = incoming.seq.or(old.seq);
    }
    match (incoming.presentation.as_mut(), old.presentation) {
        (Some(new), Some(prior))
            if !history && old.seq.is_none() && had_card && prior.renders() && *new != prior =>
        {
            let was_fallback = new.is_fallback(&incoming.text);
            let mut combined = new.clone();
            combined.title = combined.title.or_else(|| prior.title.clone());
            combined.tone = combined.tone.or(prior.tone);
            combined.blocks = prior.blocks;
            if let Some(title) = prior
                .title
                .filter(|t| Some(t) != new.title.as_ref() && new.title.is_some())
            {
                combined
                    .blocks
                    .insert(0, crate::presentation::Block::Context { text: title });
            }
            for block in &new.blocks {
                if !combined.blocks.contains(block) {
                    combined.blocks.push(block.clone());
                }
            }
            if serde_json::to_vec(&combined)
                .is_ok_and(|bytes| bytes.len() <= crate::presentation::MAX_BYTES)
            {
                *new = combined;
                if was_fallback {
                    incoming.text = new.fallback_text();
                }
            }
        }
        (_, Some(prior)) if !had_card => incoming.presentation = Some(prior),
        _ => {}
    }
    for attachment in old.attachments {
        if incoming.attachments.len() >= crate::transfer::MAX_PER_MESSAGE {
            break;
        }
        if !incoming.attachments.iter().any(|a| a.id == attachment.id) {
            incoming.attachments.push(attachment);
        }
    }
    trim_redundant_notices(incoming);
    let allowance = crate::transfer::MAX_PER_MESSAGE.saturating_sub(
        incoming
            .text
            .rsplit("\n\n")
            .take_while(|line| legacy_attachment_name(line).is_some())
            .count(),
    );
    let notices = old
        .text
        .rsplit("\n\n")
        .map_while(|line| legacy_attachment_name(line).map(|name| (line, name)))
        .take(allowance)
        .collect::<Vec<_>>();
    for (notice, name) in notices.into_iter().rev() {
        if !incoming.attachments.iter().any(|a| a.name == name)
            && !incoming.text.split("\n\n").any(|line| line == notice)
        {
            if !incoming.text.is_empty() {
                incoming.text.push_str("\n\n");
            }
            incoming.text.push_str(notice);
        }
    }
}

fn trim_redundant_notices(item: &mut Item) {
    if item.attachments.is_empty() {
        return;
    }
    let trailing = item
        .text
        .rsplit("\n\n")
        .map_while(|line| legacy_attachment_name(line).map(|name| (line, name)))
        .take(crate::transfer::MAX_PER_MESSAGE)
        .collect::<Vec<_>>();
    if !trailing
        .iter()
        .any(|(_, name)| item.attachments.iter().any(|a| a.name == *name))
    {
        return;
    }
    let suffix_bytes = trailing
        .iter()
        .map(|(line, _)| line.len() + 2)
        .sum::<usize>();
    let mut kept = item.text[..item.text.len().saturating_sub(suffix_bytes)].to_owned();
    for (line, name) in trailing.into_iter().rev() {
        if !item.attachments.iter().any(|a| a.name == name) {
            if !kept.is_empty() {
                kept.push_str("\n\n");
            }
            kept.push_str(line);
        }
    }
    item.text = kept;
}

fn legacy_attachment_name(line: &str) -> Option<&str> {
    line.strip_prefix("(Attachment: ")?
        .strip_suffix("; update Yorozu to open it.)")
        .filter(|name| !name.is_empty() && !name.contains('\n'))
}
