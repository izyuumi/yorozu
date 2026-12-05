use serde_json::Value;
use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
};
use tokio::sync::mpsc;

struct Write {
    value: Value,
    cancelled: Option<Arc<AtomicBool>>,
}
#[derive(Default)]
pub struct Queue {
    tx: Option<mpsc::UnboundedSender<Write>>,
    tokens: HashMap<String, Arc<AtomicBool>>,
}
pub struct Writer(mpsc::UnboundedReceiver<Write>);
impl Queue {
    pub fn open(&mut self) -> Writer {
        let (tx, rx) = mpsc::unbounded_channel();
        self.close();
        self.tx = Some(tx);
        Writer(rx)
    }
    pub fn close(&mut self) {
        self.tx = None;
        self.tokens.clear();
    }
    pub fn send(&self, value: Value) {
        self.write(value, None);
    }
    pub fn send_for(&mut self, conv_id: &str, value: Value) {
        let cancelled = self.tokens.entry(conv_id.to_owned()).or_default().clone();
        self.write(value, Some(cancelled));
    }
    fn write(&self, value: Value, cancelled: Option<Arc<AtomicBool>>) {
        if let Some(tx) = &self.tx {
            let _ = tx.send(Write { value, cancelled });
        }
    }
    pub fn cancel(&mut self, conv_id: &str) {
        if let Some(token) = self.tokens.remove(conv_id) {
            token.store(true, Ordering::Relaxed);
        }
    }
}
impl Writer {
    pub async fn recv(&mut self) -> Option<Value> {
        loop {
            let write = self.0.recv().await?;
            if !write.cancelled.is_some_and(|c| c.load(Ordering::Relaxed)) {
                return Some(write.value);
            }
        }
    }
}
