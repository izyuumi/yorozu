mod device_code;
mod snapshot;

pub use snapshot::{
    ConvSummary, DeviceCodeView, Erased, Item, Notice, OpenConv, PairingView, Snapshot,
};

pub const VERSION: &str = env!("CARGO_PKG_VERSION");

pub mod connection;
pub mod devices;
pub mod direct;
pub mod driver;
pub mod events;
pub mod flow;
pub mod frame;
pub mod host;
pub mod i18n;
#[cfg(target_os = "macos")]
pub mod import_marker;
pub mod link;
pub mod liveness;
pub mod local_network;
#[cfg(target_os = "macos")]
pub mod local_pair;
pub mod pairing;
pub mod platform;
pub mod race;
pub mod status;
pub mod store;
pub mod wire;

pub mod model;
pub mod outbox;
pub mod outgoing;
pub mod patch;
pub mod presentation;
pub mod reactions;
pub mod reads;
pub mod search;
pub mod sync;
pub mod transfer;
pub mod unread;

pub mod crons;

#[cfg(test)]
#[path = "../tests/pq/platform.rs"]
mod pq_test_fixture;
