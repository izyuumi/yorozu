mod fixture;
use crate::platform::Platform;
pub use fixture::{bytes, fixture};
use serde_json::Value;
use std::{
    future::Future,
    io::{Cursor, Read},
    path::PathBuf,
    pin::Pin,
    sync::Mutex,
    time::Duration,
};

pub struct VectorPlatform {
    random: Mutex<Cursor<Vec<u8>>>,
    ts: u64,
}
impl VectorPlatform {
    pub fn new(v: &Value) -> Self {
        let bytes = ["initiatorEphemeralPrivate", "kemSeedD", "kemSeedZ"]
            .map(|k| bytes(v, k))
            .concat();
        Self {
            random: Mutex::new(Cursor::new(bytes)),
            ts: v["ts"].as_u64().unwrap(),
        }
    }
}
impl Platform for VectorPlatform {
    fn random_bytes(&self, out: &mut [u8]) {
        self.random.lock().unwrap().read_exact(out).unwrap();
    }
    fn now_ms(&self) -> u64 {
        self.ts
    }
    fn computer_name(&self) -> String {
        "vector".into()
    }
    fn data_dir(&self) -> PathBuf {
        unreachable!()
    }
    fn sleep(&self, _: Duration) -> Pin<Box<dyn Future<Output = ()> + Send>> {
        Box::pin(std::future::pending())
    }
}
