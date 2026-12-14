pub mod bonjour;
pub mod candidates;
pub mod hints;
pub mod transport;

pub use bonjour::{
    bonjour_epoch, bonjour_epoch_ms, bonjour_tag, bonjour_tags, match_service, BonjourBrowser,
    BONJOUR_MDNS_SERVICE_TYPE, BONJOUR_SERVICE_TYPE, BROWSE_TIMEOUT,
};
pub use candidates::{
    host_may_be_local, is_tailscale, on_lan, plan, CandidatePlan, DirectRoute, LocalInterface,
};
pub use hints::{
    direct_url, host_name, ip_bytes, subnet_contains, validate_direct_url, DirectHintStore,
    DirectHints, IpBytes, LanHint, TailscaleHint, MAX_LINK_LAN, MAX_LINK_TAILSCALE,
};
pub use transport::{
    spawn_direct, spawn_direct_gated, DirectChannel, DirectConfig, DirectError, DirectEvent,
    DirectIncoming, DirectOutgoing, DirectProbe, CONNECT_TIMEOUT, HANDSHAKE_TIMEOUT,
    MAX_FRAME_BYTES, PING_INTERVAL, PONG_TIMEOUT,
};

use crate::{
    events::Envelope,
    frame::{b64, unb64},
    platform::Platform,
    wire,
};
use ed25519_dalek::{Signature, Verifier, VerifyingKey};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
};
use tokio::{sync::mpsc, task::JoinHandle};

pub const DEFAULT_PORT: u16 = 8738;
pub const CAPABILITY: &str = "direct";
pub const DIRECT_ENABLED: bool = false;
pub const CLOSE_UNAUTHORIZED: u16 = 4101;
pub const CLOSE_REPLACED: u16 = 4102;
pub const CLOSE_TOO_LARGE: u16 = 4103;
pub const RELAY_ONLY: &str = "This isn’t available over a direct connection yet.";
pub const UNCONFIRMED: &str = "Pairing could not be confirmed. Your keys were kept. Restart to retry, or cancel to use a new link.";

pub fn new_nonce(platform: &dyn Platform) -> String {
    let mut bytes = [0u8; 32];
    platform.random_bytes(&mut bytes);
    b64(bytes)
}

pub fn probe_text(room: &str, nonce: &str) -> String {
    format!("yorozu-direct|{room}|{nonce}")
}

pub fn sign_probe(ed: &[u8; 32], room: &str, nonce: &str) -> String {
    wire::sign(ed, &probe_text(room, nonce))
}

pub fn verify_frame_sig(pubkey: &[u8; 32], payload: &str, sig: &str) -> bool {
    let Ok(verifying) = VerifyingKey::from_bytes(pubkey) else {
        return false;
    };
    let Some(raw_sig) = unb64(sig) else {
        return false;
    };
    let Ok(sig_bytes): Result<[u8; 64], _> = raw_sig.try_into() else {
        return false;
    };
    let signature = Signature::from_bytes(&sig_bytes);
    verifying.verify(payload.as_bytes(), &signature).is_ok()
}

pub fn verify_probe_key(room: &str, nonce: &str, pubkey: &str, sig: &str) -> Option<[u8; 32]> {
    let key: [u8; 32] = unb64(pubkey)?.try_into().ok()?;
    if b64(Sha256::digest(key)) != room {
        return None;
    }
    let text = probe_text(room, nonce);
    verify_frame_sig(&key, &text, sig).then_some(key)
}

pub fn verify_probe(room: &str, nonce: &str, pubkey: &str, sig: &str) -> bool {
    verify_probe_key(room, nonce, pubkey, sig).is_some()
}

pub(crate) struct DriverDirect {
    enabled: bool,
    store: DirectHintStore,
    hints: Option<DirectHints>,
    generation: u64,
    issued: u64,
    pending_url: Option<String>,
    open_url: Option<String>,
    route: DirectRoute,
    outgoing: Option<mpsc::UnboundedSender<DirectOutgoing>>,
    tokens: HashMap<String, Arc<AtomicBool>>,
    task: Option<JoinHandle<()>>,
}

impl DriverDirect {
    pub fn new(dir: PathBuf, enabled: bool) -> Self {
        Self {
            enabled,
            store: DirectHintStore::new(dir),
            hints: None,
            generation: 0,
            issued: 0,
            pending_url: None,
            open_url: None,
            route: DirectRoute::Relay,
            outgoing: None,
            tokens: HashMap::new(),
            task: None,
        }
    }

    pub fn enabled(&self) -> bool {
        self.enabled
    }

    pub fn load_hints(&mut self, room: &str) {
        self.hints = self.store.load(room);
    }

    pub fn save_hints(&mut self, room: &str, hints: DirectHints) {
        let _ = self.store.save(room, &hints);
        self.hints = Some(hints);
    }

    pub fn hints(&self) -> Option<&DirectHints> {
        self.hints.as_ref()
    }

    pub fn route(&self) -> DirectRoute {
        self.route
    }

    pub fn is_open(&self) -> bool {
        self.open_url.is_some()
    }

    pub fn is_pending(&self) -> bool {
        self.pending_url.is_some()
    }

    pub fn active_url(&self) -> Option<&str> {
        self.open_url.as_deref().or(self.pending_url.as_deref())
    }

    pub fn generation(&self) -> u64 {
        self.generation
    }

    pub fn candidates(
        &self,
        interfaces: &[LocalInterface],
        lan_allowed: bool,
        lan_denied: bool,
    ) -> CandidatePlan {
        if !self.enabled {
            return CandidatePlan::default();
        }
        let Some(hints) = &self.hints else {
            return CandidatePlan::default();
        };
        plan(
            Some(hints),
            interfaces,
            cfg!(target_os = "macos"),
            lan_allowed,
            lan_denied,
            DEFAULT_PORT,
        )
    }

    pub fn select_candidate(&self, explicit: Option<String>, lan_allowed: bool) -> Option<String> {
        if !self.enabled {
            return None;
        }
        if let Some(url) = explicit {
            return validate_direct_url(&url);
        }
        self.candidates(&LocalInterface::current(), lan_allowed, false)
            .candidates
            .into_iter()
            .next()
    }

    pub fn reserve(&mut self) -> u64 {
        self.issued = self.issued.wrapping_add(1);
        self.issued
    }

    pub fn next_generation(&mut self) -> u64 {
        self.stop();
        self.generation = self.reserve();
        self.generation
    }

    pub fn adopt(
        &mut self,
        generation: u64,
        url: String,
        outgoing: mpsc::UnboundedSender<DirectOutgoing>,
        task: JoinHandle<()>,
    ) {
        self.stop();
        self.generation = generation;
        self.attach(url, outgoing, task);
    }

    pub fn attach(
        &mut self,
        url: String,
        outgoing: mpsc::UnboundedSender<DirectOutgoing>,
        task: JoinHandle<()>,
    ) {
        self.pending_url = Some(url);
        self.outgoing = Some(outgoing);
        self.task = Some(task);
    }

    pub fn mark_open(&mut self, url: String, network: &str) {
        self.pending_url = None;
        self.route = DirectRoute::of(Some(&url), network);
        self.open_url = Some(url);
    }

    pub fn send_envelope(&self, envelope: &Envelope) -> bool {
        self.open_url.is_some()
            && self
                .outgoing
                .as_ref()
                .is_some_and(|tx| tx.send(DirectOutgoing::Envelope(envelope.clone())).is_ok())
    }

    pub fn send_message(&mut self, conv_id: &str, message_id: String, envelope: Envelope) -> bool {
        let cancelled = self.tokens.entry(conv_id.to_owned()).or_default().clone();
        self.open_url.is_some()
            && self.outgoing.as_ref().is_some_and(|tx| {
                tx.send(DirectOutgoing::Message {
                    message_id,
                    envelope,
                    cancelled,
                })
                .is_ok()
            })
    }

    pub fn cancel(&mut self, conv_id: &str) {
        if let Some(token) = self.tokens.remove(conv_id) {
            token.store(true, Ordering::Relaxed);
        }
    }

    pub fn stop(&mut self) -> bool {
        let was_open = self.open_url.take().is_some();
        self.pending_url = None;
        self.route = DirectRoute::Relay;
        self.outgoing = None;
        self.tokens.clear();
        self.generation = self.reserve();
        if let Some(task) = self.task.take() {
            task.abort();
        }
        was_open
    }

    pub fn wipe(&mut self, room: Option<&str>) {
        self.stop();
        self.hints = None;
        if let Some(room) = room {
            let _ = self.store.forget(room);
        }
    }
}
