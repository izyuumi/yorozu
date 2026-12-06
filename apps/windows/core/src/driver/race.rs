use super::*;
use crate::{
    direct::{BonjourBrowser, CandidatePlan, DirectOutgoing, LocalInterface, BROWSE_TIMEOUT},
    local_network::{self, LocalNetwork, LocalNetworkStore, LocalNetworkView},
    race::{self, RaceMemory},
};
use futures_util::stream::{self, BoxStream};
use std::collections::{HashSet, VecDeque};
use tokio::sync::oneshot;

pub(super) enum RaceEvent {
    Launch(String),
    Relay,
    Grace(u64),
    Again(bool),
    Found(String),
}

pub(super) type Browse =
    Box<dyn Fn([u8; 32], Arc<dyn Platform>) -> Option<BoxStream<'static, String>> + Send>;

fn bonjour(host_key: [u8; 32], platform: Arc<dyn Platform>) -> Option<BoxStream<'static, String>> {
    let browser = BonjourBrowser::start(host_key, platform, BROWSE_TIMEOUT).ok()?;
    Some(
        stream::unfold(browser, |mut browser| async move {
            browser.next().await.map(|url| (url, browser))
        })
        .boxed(),
    )
}

pub(super) struct Leg {
    pub(super) url: String,
    outgoing: mpsc::UnboundedSender<DirectOutgoing>,
    task: JoinHandle<()>,
    gate: oneshot::Sender<DirectConfig>,
}

pub(super) struct Race {
    pub(super) memory: RaceMemory,
    store: LocalNetworkStore,
    pub(super) local: LocalNetwork,
    pub(super) round: u64,
    pub(super) network: &'static str,
    ignore_failures: bool,
    prefer_direct: bool,
    pub(super) legs: HashMap<u64, Leg>,
    pub(super) waiting: VecDeque<u64>,
    dialed: HashSet<String>,
    pub(super) lan_only: HashSet<String>,
    timers: Vec<JoinHandle<()>>,
    unlaunched: usize,
    relay_due: bool,
    pub(super) granted: Option<u64>,
    pub(super) relay_deferred: bool,
    session_began: u64,
    pub(super) quick_losses: u32,
    again: Option<JoinHandle<()>>,
    pub(super) relay_unreachable: bool,
    seen: Option<Vec<LocalInterface>>,
    pub(super) browse: Browse,
    pub(super) browsing: Option<JoinHandle<()>>,
}

impl Race {
    pub(super) fn new(dir: std::path::PathBuf) -> Self {
        let store = LocalNetworkStore::new(dir.clone());
        Self {
            memory: RaceMemory::new(dir),
            local: store.load(),
            store,
            round: 0,
            network: "none",
            ignore_failures: false,
            prefer_direct: false,
            legs: HashMap::new(),
            waiting: VecDeque::new(),
            dialed: HashSet::new(),
            lan_only: HashSet::new(),
            timers: Vec::new(),
            unlaunched: 0,
            relay_due: false,
            granted: None,
            relay_deferred: false,
            session_began: 0,
            quick_losses: 0,
            again: None,
            relay_unreachable: false,
            seen: None,
            browse: Box::new(bonjour),
            browsing: None,
        }
    }

    fn settle(&mut self) {
        if let Some(browsing) = self.browsing.take() {
            browsing.abort();
        }
        for timer in self.timers.drain(..) {
            timer.abort();
        }
        for (_, leg) in self.legs.drain() {
            leg.task.abort();
        }
        self.waiting.clear();
        self.unlaunched = 0;
        self.relay_due = false;
    }
}

impl Driver {
    pub(super) fn race_end(&mut self) {
        self.race.round = self.race.round.wrapping_add(1);
        if let Some(again) = self.race.again.take() {
            again.abort();
        }
        self.race.settle();
        if !self.direct.is_pending() {
            self.race.granted = None;
            self.race.relay_deferred = false;
        }
    }

    pub(super) fn race_forget(&mut self, room: Option<&str>) {
        self.race_end();
        if let Some(room) = room {
            self.race.memory.forget(room);
        }
        self.race.quick_losses = 0;
        self.race.relay_unreachable = false;
        self.race.dialed.clear();
        self.race.lan_only.clear();
    }

    fn race_active(&self) -> bool {
        matches!(
            self.pairing,
            pairing::State::Pairing | pairing::State::Paired
        )
    }

    fn race_candidates(&self) -> CandidatePlan {
        self.direct.candidates(
            &self.platform.interfaces(),
            self.race.local.allowed,
            self.race.local.denied,
        )
    }

    pub(super) fn race_recover(&mut self, restart: bool) {
        let busy = !restart && !self.race_idle();
        let settled = matches!(self.conn.state, State::Open | State::Idle(Some(_)));
        if settled || self.race.again.is_some() || busy {
            return;
        }
        self.race_start(false);
    }

    pub(super) fn race_poll(&mut self) -> bool {
        if !self.race_active() {
            self.race.seen = None;
            return false;
        }
        let interfaces = self.platform.interfaces();
        let changed = self
            .race
            .seen
            .as_ref()
            .is_some_and(|seen| *seen != interfaces);
        self.race.seen = Some(interfaces);
        if changed {
            self.race_recover(true);
        }
        changed
    }

    fn race_browse(&mut self) {
        let Some((_, _, host_key)) = self.record.as_ref().and_then(Pairing::keys) else {
            return;
        };
        let Some(mut found) = (self.race.browse)(host_key, self.platform.clone()) else {
            return;
        };
        let tx = self.handle.tx.clone();
        let round = self.race.round;
        self.race.browsing = Some(tokio::spawn(async move {
            while let Some(url) = found.next().await {
                let _ = tx.send(Input::Race(round, RaceEvent::Found(url)));
            }
        }));
    }

    fn race_browses(&self) -> bool {
        self.direct.enabled()
            && self.race.local.usable()
            && self
                .record
                .as_ref()
                .is_some_and(|record| record.secret.is_none())
    }

    fn race_found(&mut self, url: String) {
        if self.race.browsing.is_none()
            || !self.race_browses()
            || self.direct.is_open()
            || !self.race.dialed.insert(url.clone())
            || self.race_recently_failed(&url)
        {
            return;
        }
        self.race.lan_only.insert(url.clone());
        self.race_launch(url);
    }

    pub(super) fn race_start(&mut self, prefer_direct: bool) {
        if !self.race_active() || self.direct.is_open() || self.direct.is_pending() {
            return;
        }
        if self.race.local.allowed {
            if let Some(denied) = local_network::probe_denied(self.direct.hints()) {
                self.local_network_save(LocalNetwork {
                    denied,
                    ..self.race.local
                });
            }
        }
        let plan = self.race_candidates();
        self.race.lan_only = plan.lan_only;
        self.race_begin(plan.candidates, self.platform.network_kind(), prefer_direct);
    }

    pub(super) fn race_begin(
        &mut self,
        candidates: Vec<String>,
        network: &'static str,
        prefer_direct: bool,
    ) {
        self.race_end();
        let Some((room, paired)) = self
            .record
            .as_ref()
            .map(|record| (record.room.clone(), record.secret.is_none()))
        else {
            return;
        };
        self.race.network = network;
        self.race.prefer_direct = prefer_direct;
        self.race.ignore_failures = prefer_direct || !paired;
        self.race.dialed = candidates.iter().cloned().collect();
        let relay_idle = self.conn.state == State::Idle(None);
        if self.conn.state == State::Open && !prefer_direct {
            return;
        }
        let candidates: Vec<String> = candidates
            .into_iter()
            .filter(|url| !self.race_recently_failed(url))
            .collect();
        let last = self.race.memory.winner(&room, network);
        let mut plan = race::plan(&candidates, last.as_deref());
        if prefer_direct {
            plan = plan.prefer_direct();
        }
        self.race.unlaunched = plan.direct.len();
        self.race.relay_due = relay_idle;
        for start in &plan.direct {
            self.race_schedule(
                start.delay,
                RaceEvent::Launch(candidates[start.index].clone()),
            );
        }
        if relay_idle {
            self.race_schedule(plan.relay, RaceEvent::Relay);
        }
        if self.race_browses() {
            self.race_browse();
        }
    }

    fn race_schedule(&mut self, delay: Duration, event: RaceEvent) {
        if delay.is_zero() {
            self.race_event(self.race.round, event);
        } else {
            let timer = self.race_after(delay, event);
            self.race.timers.push(timer);
        }
    }

    fn race_after(&self, delay: Duration, event: RaceEvent) -> JoinHandle<()> {
        let tx = self.handle.tx.clone();
        let round = self.race.round;
        let sleep = self.platform.sleep(delay);
        tokio::spawn(async move {
            sleep.await;
            let _ = tx.send(Input::Race(round, event));
        })
    }

    pub(super) fn race_event(&mut self, round: u64, event: RaceEvent) {
        if round != self.race.round {
            return;
        }
        match event {
            RaceEvent::Launch(url) => {
                self.race.unlaunched = self.race.unlaunched.saturating_sub(1);
                self.race_launch(url);
            }
            RaceEvent::Relay => self.race_relay(),
            RaceEvent::Grace(generation) => self.race_grace(generation),
            RaceEvent::Again(prefer_direct) => {
                self.race.again = None;
                self.race_start(prefer_direct);
            }
            RaceEvent::Found(url) => self.race_found(url),
        }
    }

    fn race_relay(&mut self) {
        if !std::mem::take(&mut self.race.relay_due) {
            return;
        }
        if self.race_active() && self.conn.state == State::Idle(None) && !self.direct.is_open() {
            self.conn_event(EventKind::Start, None);
        }
    }

    fn race_lacks_local_network(&self, url: &str) -> bool {
        self.race.lan_only.contains(url) && !self.race.local.usable()
    }

    pub(super) fn race_launch(&mut self, url: String) -> bool {
        if !self.direct.enabled() || self.direct.is_open() || self.race_lacks_local_network(&url) {
            return false;
        }
        let Some(config) = self.direct_config(&url) else {
            return false;
        };
        let generation = self.direct.reserve();
        let (gate, gated) = oneshot::channel();
        let tx = self.handle.tx.clone();
        let (outgoing, task) = direct::spawn_direct_gated(
            generation,
            config,
            self.platform.clone(),
            gated,
            move |event| {
                let _ = tx.send(Input::Direct(event));
            },
        );
        self.race.legs.insert(
            generation,
            Leg {
                url,
                outgoing,
                task,
                gate,
            },
        );
        true
    }

    pub(super) fn race_leg_event(&mut self, event: &DirectEvent) -> bool {
        let generation = event.generation();
        if !self.race.legs.contains_key(&generation) {
            return false;
        }
        if matches!(event, DirectEvent::Ready { .. }) {
            self.race.waiting.push_back(generation);
            self.race_next();
        } else {
            if let Some(leg) = self.race.legs.remove(&generation) {
                leg.task.abort();
            }
            self.race.waiting.retain(|waiting| *waiting != generation);
            self.race_hurry();
        }
        true
    }

    pub(super) fn race_idle(&self) -> bool {
        self.race.legs.is_empty() && self.race.unlaunched == 0 && !self.direct.is_pending()
    }

    fn race_hurry(&mut self) {
        if self.race_idle() {
            self.race_relay();
        }
    }

    fn race_relay_busy(&self) -> bool {
        match self.conn.state {
            State::Open => !self.race.prefer_direct,
            State::Handshaking { .. } => !self.race.relay_deferred,
            _ => false,
        }
    }

    fn race_can_fall_back(&self) -> bool {
        !self.race.waiting.is_empty()
            || (!matches!(self.conn.state, State::Idle(Some(_)))
                && self.deferred_terminal.is_none())
    }

    pub(super) fn race_next(&mut self) {
        if self.direct.is_pending() || self.direct.is_open() || self.race_relay_busy() {
            return;
        }
        while let Some(generation) = self.race.waiting.pop_front() {
            let Some(leg) = self.race.legs.remove(&generation) else {
                continue;
            };
            if self.conn.pq && !self.persist_pq() {
                leg.task.abort();
                for waiting in std::mem::take(&mut self.race.waiting) {
                    if let Some(leg) = self.race.legs.remove(&waiting) {
                        leg.task.abort();
                    }
                }
                return;
            }
            let config = if self.mark_direct_first() {
                self.direct_config(&leg.url)
            } else {
                None
            };
            let Some(config) = config else {
                leg.task.abort();
                continue;
            };
            self.direct
                .adopt(generation, leg.url, leg.outgoing, leg.task);
            self.race.granted = Some(generation);
            let _ = leg.gate.send(config);
            if self.race_can_fall_back() {
                let grace =
                    self.race_after(race::DIRECT_HANDSHAKE_TIMEOUT, RaceEvent::Grace(generation));
                self.race.timers.push(grace);
            }
            return;
        }
    }

    fn race_grace(&mut self, generation: u64) {
        if self.race.granted != Some(generation)
            || self.direct.generation() != generation
            || !self.direct.is_pending()
            || !self.race_can_fall_back()
        {
            return;
        }
        self.race_record_failure();
        self.drop_direct();
    }

    fn race_recently_failed(&self, url: &str) -> bool {
        if self.race.ignore_failures {
            return false;
        }
        self.record
            .as_ref()
            .filter(|record| record.secret.is_none())
            .is_some_and(|record| {
                self.race.memory.recently_failed(
                    url,
                    &record.room,
                    self.race.network,
                    self.platform.now_ms(),
                )
            })
    }

    pub(super) fn race_record_failure(&mut self) {
        if self.race.granted != Some(self.direct.generation()) || !self.direct.is_pending() {
            return;
        }
        let (Some(record), Some(url)) = (&self.record, self.direct.active_url()) else {
            return;
        };
        if record.secret.is_none() {
            self.race.memory.record_failure(
                url,
                &record.room,
                self.race.network,
                self.platform.now_ms(),
            );
        }
    }

    pub(super) fn race_release(&mut self) -> Option<bool> {
        if self.race.granted != Some(self.direct.generation()) {
            return None;
        }
        self.race.granted = None;
        Some(std::mem::take(&mut self.race.relay_deferred))
    }

    pub(super) fn race_defers_relay(&mut self) -> bool {
        let held = self.race.granted == Some(self.direct.generation()) && self.direct.is_pending();
        if held {
            self.race.relay_deferred = true;
        }
        held
    }

    fn race_won(&mut self, key: &str) {
        self.race.session_began = self.platform.now_ms();
        if let Some(record) = &self.record {
            self.race
                .memory
                .record_winner(key, &record.room, self.race.network);
        }
    }

    pub(super) fn race_direct_won(&mut self, url: &str) {
        self.race.granted = None;
        self.race.relay_deferred = false;
        self.race.settle();
        self.race_won(url);
    }

    pub(super) fn race_lost(&mut self) {
        if !self.race_active() {
            return;
        }
        let lived = self
            .platform
            .now_ms()
            .saturating_sub(self.race.session_began);
        self.race.quick_losses =
            race::quick_losses(self.race.quick_losses, Duration::from_millis(lived));
        self.race_again_after(race::pause(self.race.quick_losses), false);
    }

    fn race_again_after(&mut self, pause: Duration, prefer_direct: bool) {
        if self.race.again.is_some() {
            return;
        }
        if pause.is_zero() {
            self.race_start(prefer_direct);
        } else {
            self.race.again = Some(self.race_after(pause, RaceEvent::Again(prefer_direct)));
        }
    }

    pub(super) fn race_again(&mut self) {
        if let Some(again) = self.race.again.take() {
            again.abort();
        }
        self.race_start(true);
    }

    pub(super) fn race_relay_changed(&mut self, before: &State, stopped: bool) {
        if *before == self.conn.state {
            return;
        }
        if self.conn.state == State::Open {
            self.race_won(race::RELAY_KEY);
            if !self.race.prefer_direct {
                self.race.settle();
            }
        } else if *before == State::Open
            && !stopped
            && !matches!(self.conn.state, State::Joined | State::Idle(Some(_)))
        {
            self.race_lost();
        }
        if self.pairing == pairing::State::Pairing
            && matches!(
                self.conn.state,
                State::Backoff | State::Idle(Some(connection::Terminal::PairingFailed))
            )
        {
            self.race.relay_unreachable = true;
        }
        self.race_next();
    }

    pub(super) fn race_hints(&mut self) {
        if self.conn.state != State::Open || self.pairing != pairing::State::Paired {
            return;
        }
        let fresh = self
            .race_candidates()
            .candidates
            .iter()
            .any(|url| !self.race.dialed.contains(url) && !self.race_recently_failed(url));
        if fresh {
            self.race_again();
        }
    }

    pub(super) fn local_network_save(&mut self, flags: LocalNetwork) {
        if flags != self.race.local {
            let _ = self.race.store.save(&flags);
            self.race.local = flags;
        }
        if !self.race.local.usable() {
            if let Some(browsing) = self.race.browsing.take() {
                browsing.abort();
            }
        }
    }

    pub(super) fn set_local_network(&mut self, allowed: bool) {
        let mut flags = LocalNetwork {
            allowed,
            ..self.race.local
        };
        if allowed {
            flags.explained = true;
            if let Some(denied) = local_network::probe_denied(self.direct.hints()) {
                flags.denied = denied;
            }
        }
        self.local_network_save(flags);
        self.race_again();
    }

    pub(super) fn explain_local_network(&mut self) {
        self.local_network_save(LocalNetwork {
            explained: true,
            ..self.race.local
        });
    }

    pub(super) fn recheck_local_network(&mut self) -> bool {
        let flags = self.race.local;
        let cleared = flags.allowed
            && flags.denied
            && local_network::probe_denied(self.direct.hints()) == Some(false);
        if cleared {
            self.local_network_save(LocalNetwork {
                denied: false,
                ..flags
            });
            self.race_again();
        }
        cleared
    }

    pub(super) fn local_network_view(&self) -> Option<LocalNetworkView> {
        let paired = self.pairing == pairing::State::Paired;
        let joining = self.pairing == pairing::State::Pairing;
        if !self.direct.enabled() || (!paired && !joining) {
            return None;
        }
        let flags = self.race.local;
        let ready = self.conn.state == State::Open || self.direct.is_open();
        let lan_hints = self.direct.hints().is_some_and(|h| !h.lan.is_empty());
        let due = local_network::explainer_due(paired, false, flags.explained, ready)
            || local_network::pairing_explainer_due(
                joining,
                self.race.relay_unreachable,
                lan_hints,
                flags.explained,
                flags.denied,
            );
        Some(LocalNetworkView {
            allowed: flags.allowed,
            denied: flags.denied,
            explainer: local_network::explainer_shown(local_network::ASKS, due),
        })
    }
}
