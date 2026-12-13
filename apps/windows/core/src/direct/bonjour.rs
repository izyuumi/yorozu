use super::{
    candidates::{on_lan, LocalInterface},
    hints::direct_url,
};
use crate::{frame::b64, platform::Platform};
use hmac::{Hmac, Mac};
use mdns_sd::{ServiceDaemon, ServiceEvent};
use sha2::Sha256;
use std::{collections::HashSet, net::Ipv4Addr, sync::Arc, time::Duration};
use tokio::{
    sync::{mpsc, oneshot},
    task::JoinHandle,
};

pub const BONJOUR_SERVICE_TYPE: &str = "_yorozu._tcp";
pub const BONJOUR_MDNS_SERVICE_TYPE: &str = "_yorozu._tcp.local.";
pub const BROWSE_TIMEOUT: Duration = Duration::from_secs(5);

type HmacSha256 = Hmac<Sha256>;

pub fn bonjour_epoch(unix_secs: i64) -> i64 {
    unix_secs.div_euclid(3600)
}

pub fn bonjour_epoch_ms(unix_ms: i64) -> i64 {
    unix_ms.div_euclid(3_600_000)
}

pub fn bonjour_tag(host_key: &[u8; 32], epoch: i64) -> String {
    let mut mac = HmacSha256::new_from_slice(host_key).expect("HMAC accepts any key length");
    mac.update(format!("yorozu-bonjour:{epoch}").as_bytes());
    let out = mac.finalize().into_bytes();
    b64(&out[..9])
}

pub fn bonjour_tags(host_key: &[u8; 32], unix_secs: i64) -> HashSet<String> {
    let epoch = bonjour_epoch(unix_secs);
    (epoch - 1..=epoch + 1)
        .map(|e| bonjour_tag(host_key, e))
        .collect()
}

pub fn match_service(
    host_key: &[u8; 32],
    unix_secs: i64,
    txt_tag: Option<&str>,
    addresses: &[Ipv4Addr],
    port: u16,
    interfaces: &[LocalInterface],
) -> Vec<String> {
    if port == 0 {
        return Vec::new();
    }
    let Some(tag) = txt_tag else {
        return Vec::new();
    };
    if !bonjour_tags(host_key, unix_secs).contains(tag) {
        return Vec::new();
    }
    let mut sorted = addresses.to_vec();
    sorted.sort();
    let mut urls = Vec::new();
    for ip in sorted {
        let host = ip.to_string();
        if !on_lan(&host, interfaces) {
            continue;
        }
        if let Some(url) = direct_url(&host, port) {
            if !urls.contains(&url) {
                urls.push(url);
            }
        }
    }
    urls
}

pub struct BonjourBrowser {
    rx: mpsc::UnboundedReceiver<String>,
    stop: Option<oneshot::Sender<()>>,
    daemon: Option<ServiceDaemon>,
    task: JoinHandle<()>,
}

impl BonjourBrowser {
    pub fn start(
        host_key: [u8; 32],
        platform: Arc<dyn Platform>,
        timeout: Duration,
    ) -> Result<Self, mdns_sd::Error> {
        let daemon = ServiceDaemon::new()?;
        let receiver = daemon.browse(BONJOUR_MDNS_SERVICE_TYPE)?;
        let (tx, rx) = mpsc::unbounded_channel();
        let (stop_tx, mut stop_rx) = oneshot::channel();
        let task_daemon = daemon.clone();
        let task = tokio::spawn(async move {
            let mut seen = HashSet::new();
            let sleep = platform.sleep(timeout);
            tokio::pin!(sleep);
            loop {
                tokio::select! {
                    _ = &mut stop_rx => break,
                    _ = &mut sleep => break,
                    event = receiver.recv_async() => {
                        let Ok(event) = event else { break };
                        if let ServiceEvent::ServiceResolved(info) = event {
                            let tag = info.get_property_val_str("t");
                            let addrs: Vec<Ipv4Addr> = info.get_addresses_v4().into_iter().collect();
                            let port = info.get_port();
                            let unix_secs = (platform.now_ms() as i64).div_euclid(1000);
                            let interfaces = LocalInterface::current();
                            for url in match_service(&host_key, unix_secs, tag, &addrs, port, &interfaces) {
                                if seen.insert(url.clone()) && tx.send(url).is_err() {
                                    break;
                                }
                            }
                        }
                    }
                }
            }
            let _ = task_daemon.stop_browse(BONJOUR_MDNS_SERVICE_TYPE);
            let _ = task_daemon.shutdown();
        });
        Ok(Self {
            rx,
            stop: Some(stop_tx),
            daemon: Some(daemon),
            task,
        })
    }

    pub async fn next(&mut self) -> Option<String> {
        self.rx.recv().await
    }

    pub fn stop(mut self) {
        self.shutdown_inner();
    }

    fn shutdown_inner(&mut self) {
        if let Some(stop) = self.stop.take() {
            let _ = stop.send(());
        }
        self.task.abort();
        if let Some(daemon) = self.daemon.take() {
            let _ = daemon.stop_browse(BONJOUR_MDNS_SERVICE_TYPE);
            let _ = daemon.shutdown();
        }
    }
}

impl Drop for BonjourBrowser {
    fn drop(&mut self) {
        self.shutdown_inner();
    }
}
