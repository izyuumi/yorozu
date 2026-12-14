use crate::driver::Settle;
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
    settle: Option<Settle>,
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
        self.write(value, None, None);
    }
    pub(crate) fn send_settled(&mut self, conv_id: &str, value: Value, settle: Settle) {
        let cancelled = self.tokens.entry(conv_id.to_owned()).or_default().clone();
        self.write(value, Some(cancelled), Some(settle));
    }
    pub fn try_send(&self, value: Value) -> bool {
        self.write(value, None, None)
    }
    pub fn send_for(&mut self, conv_id: &str, value: Value) {
        let cancelled = self.tokens.entry(conv_id.to_owned()).or_default().clone();
        self.write(value, Some(cancelled), None);
    }
    fn write(
        &self,
        value: Value,
        cancelled: Option<Arc<AtomicBool>>,
        settle: Option<Settle>,
    ) -> bool {
        self.tx.as_ref().is_some_and(|tx| {
            tx.send(Write {
                value,
                cancelled,
                settle,
            })
            .is_ok()
        })
    }
    pub fn cancel(&mut self, conv_id: &str) {
        if let Some(token) = self.tokens.remove(conv_id) {
            token.store(true, Ordering::Relaxed);
        }
    }
}
impl Writer {
    pub async fn recv(&mut self) -> Option<Value> {
        self.recv_settled().await.map(|(value, _)| value)
    }
    pub(crate) async fn recv_settled(&mut self) -> Option<(Value, Option<Settle>)> {
        loop {
            let write = self.0.recv().await?;
            if !write.cancelled.is_some_and(|c| c.load(Ordering::Relaxed)) {
                return Some((write.value, write.settle));
            }
        }
    }
    #[cfg(test)]
    pub(crate) fn try_recv_settled(&mut self) -> Option<(Value, Option<Settle>)> {
        loop {
            let write = self.0.try_recv().ok()?;
            if !write.cancelled.is_some_and(|c| c.load(Ordering::Relaxed)) {
                return Some((write.value, write.settle));
            }
        }
    }
}
