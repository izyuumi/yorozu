use super::{hints::validate_direct_url, new_nonce, verify_frame_sig, verify_probe_key};
use crate::{
    events::{Envelope, PeerInfo},
    frame::Frame,
    outbox,
    platform::Platform,
    wire::{
        self,
        pq::{PqError, PqHandshake},
        ClientHandshake, Session,
    },
};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::{
    future::Future,
    pin::Pin,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::Duration,
};
use tokio::{
    net::TcpStream,
    sync::{mpsc, oneshot},
    task::JoinHandle,
};
use tokio_tungstenite::{
    connect_async_with_config,
    tungstenite::{protocol::WebSocketConfig, Bytes, Message},
    MaybeTlsStream, WebSocketStream,
};

pub const MAX_FRAME_BYTES: usize = 1_048_576;
pub const PING_INTERVAL: Duration = Duration::from_secs(25);
pub const PONG_TIMEOUT: Duration = Duration::from_secs(10);
pub const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
pub const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(15);

#[derive(Clone)]
pub struct DirectConfig {
    pub url: String,
    pub room: String,
    pub host_key: [u8; 32],
    pub ed_priv: [u8; 32],
    pub x_priv: [u8; 32],
    pub secret: Option<String>,
    pub pq: bool,
    pub local_peer: PeerInfo,
    pub connect_timeout: Duration,
    pub handshake_timeout: Duration,
    pub ping_interval: Duration,
    pub pong_timeout: Duration,
}

impl std::fmt::Debug for DirectConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DirectConfig")
            .field("pq", &self.pq)
            .field("connect_timeout", &self.connect_timeout)
            .field("handshake_timeout", &self.handshake_timeout)
            .field("ping_interval", &self.ping_interval)
            .field("pong_timeout", &self.pong_timeout)
            .finish_non_exhaustive()
    }
}

impl DirectConfig {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        url: impl Into<String>,
        room: impl Into<String>,
        host_key: [u8; 32],
        ed_priv: [u8; 32],
        x_priv: [u8; 32],
        secret: Option<String>,
        pq: bool,
        local_peer: PeerInfo,
    ) -> Self {
        Self {
            url: url.into(),
            room: room.into(),
            host_key,
            ed_priv,
            x_priv,
            secret,
            pq,
            local_peer,
            connect_timeout: CONNECT_TIMEOUT,
            handshake_timeout: HANDSHAKE_TIMEOUT,
            ping_interval: PING_INTERVAL,
            pong_timeout: PONG_TIMEOUT,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DirectError {
    InvalidUrl,
    Connect,
    Timeout,
    ProbeFailed,
    HandshakeFailed,
    PqFailed(PqError),
    PqUpgradeRequired,
    UpdateRequired,
    FrameTooLarge,
    Closed { code: u16, reason: String },
    Protocol,
}

impl std::fmt::Display for DirectError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::InvalidUrl => "direct: invalid URL",
            Self::Connect => "direct: connection failed",
            Self::Timeout => "direct: connection timed out",
            Self::ProbeFailed => "direct: probe failed",
            Self::HandshakeFailed => "direct: handshake failed",
            Self::PqFailed(_) => "direct: pq1 handshake failed",
            Self::PqUpgradeRequired => "direct: pq1 upgrade required",
            Self::UpdateRequired => "direct: update required",
            Self::FrameTooLarge => "direct: frame too large",
            Self::Closed { code, .. } => {
                return write!(f, "direct: connection closed (code {code})");
            }
            Self::Protocol => "direct: protocol error",
        })
    }
}

impl std::error::Error for DirectError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::PqFailed(error) => Some(error),
            _ => None,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DirectIncoming {
    Envelope(Envelope),
    Accepted(String),
    Pong,
    Closed { code: u16, reason: String },
}

pub enum DirectOutgoing {
    Envelope(Envelope),
    Message {
        message_id: String,
        envelope: Envelope,
        cancelled: Arc<AtomicBool>,
    },
}

pub(crate) async fn next_outgoing(
    rx: &mut mpsc::UnboundedReceiver<DirectOutgoing>,
) -> Option<DirectOutgoing> {
    loop {
        let outgoing = rx.recv().await?;
        let cancelled = matches!(&outgoing, DirectOutgoing::Message { cancelled, .. } if cancelled.load(Ordering::Relaxed));
        if !cancelled {
            return Some(outgoing);
        }
    }
}

#[derive(Clone, Debug)]
pub enum DirectEvent {
    Ready {
        generation: u64,
    },
    Opened {
        generation: u64,
        url: String,
        peer: PeerInfo,
        pq: bool,
    },
    Envelope {
        generation: u64,
        envelope: Envelope,
    },
    Accepted {
        generation: u64,
        sig: String,
    },
    FrameSent {
        generation: u64,
        message_id: String,
        sig: String,
    },
    FrameRefused {
        generation: u64,
        message_id: String,
    },
    PqUpgradeRequired {
        generation: u64,
    },
    PqFailed {
        generation: u64,
        error: PqError,
    },
    UpdateRequired {
        generation: u64,
    },
    Closed {
        generation: u64,
        code: u16,
        reason: String,
    },
    Failed {
        generation: u64,
    },
}

impl DirectEvent {
    pub fn generation(&self) -> u64 {
        match self {
            Self::Opened { generation, .. }
            | Self::Envelope { generation, .. }
            | Self::Accepted { generation, .. }
            | Self::FrameSent { generation, .. }
            | Self::FrameRefused { generation, .. }
            | Self::Ready { generation }
            | Self::PqUpgradeRequired { generation }
            | Self::PqFailed { generation, .. }
            | Self::UpdateRequired { generation }
            | Self::Closed { generation, .. }
            | Self::Failed { generation } => *generation,
        }
    }
}

enum PendingHandshake {
    Classical(Box<ClientHandshake>),
    Pq(Box<PqHandshake>),
}

enum HandshakePhase {
    AwaitingResponse(PendingHandshake),
    AwaitingPeerInfo(Session),
}

enum RawRead {
    Text(String),
    Ping(Bytes),
    Close(u16, String),
    Ignore,
}

pub struct DirectProbe {
    url: String,
    host_signing: [u8; 32],
    socket: WebSocketStream<MaybeTlsStream<TcpStream>>,
}

impl DirectProbe {
    pub async fn connect(
        config: &DirectConfig,
        platform: &dyn Platform,
    ) -> Result<Self, DirectError> {
        let url = validate_direct_url(&config.url).ok_or(DirectError::InvalidUrl)?;
        let ws_config = WebSocketConfig::default()
            .max_message_size(Some(2 * MAX_FRAME_BYTES))
            .max_frame_size(Some(2 * MAX_FRAME_BYTES));
        let (mut socket, _) = tokio::time::timeout(
            config.connect_timeout,
            connect_async_with_config(url.as_str(), Some(ws_config), false),
        )
        .await
        .map_err(|_| DirectError::Timeout)?
        .map_err(|_| DirectError::Connect)?;

        let host_signing =
            probe_socket(&mut socket, &config.room, config.connect_timeout, platform).await?;

        Ok(Self {
            url,
            host_signing,
            socket,
        })
    }
}

pub struct DirectChannel {
    url: String,
    ed_priv: [u8; 32],
    host_signing: [u8; 32],
    session: Session,
    peer_info: PeerInfo,
    pq: bool,
    socket: WebSocketStream<MaybeTlsStream<TcpStream>>,
}

impl DirectChannel {
    pub async fn connect(
        config: DirectConfig,
        platform: Arc<dyn Platform>,
    ) -> Result<Self, DirectError> {
        let probed = DirectProbe::connect(&config, platform.as_ref()).await?;
        Self::open(probed, config, platform).await
    }

    pub async fn open(
        probed: DirectProbe,
        config: DirectConfig,
        platform: Arc<dyn Platform>,
    ) -> Result<Self, DirectError> {
        let DirectProbe {
            url,
            host_signing,
            mut socket,
        } = probed;
        let (session, peer_info) =
            handshake_socket(&mut socket, &config, &host_signing, platform).await?;

        Ok(Self {
            url,
            ed_priv: config.ed_priv,
            host_signing,
            session,
            peer_info,
            pq: config.pq,
            socket,
        })
    }

    pub fn url(&self) -> &str {
        &self.url
    }

    pub fn peer_info(&self) -> &PeerInfo {
        &self.peer_info
    }

    pub fn is_pq(&self) -> bool {
        self.pq
    }

    pub fn prepare_envelope(
        &mut self,
        envelope: &Envelope,
    ) -> Result<(String, String), DirectError> {
        let bytes = serde_json::to_vec(envelope).map_err(|_| DirectError::Protocol)?;
        let frame = self.session.seal(&bytes).ok_or(DirectError::Protocol)?;
        let payload = frame.encode();
        let sig = wire::sign(&self.ed_priv, &payload);
        let encoded = json!({"type":"frame","sig":sig,"payload":payload}).to_string();
        if !outbox::relay_fits(&encoded) {
            return Err(DirectError::FrameTooLarge);
        }
        Ok((encoded, sig))
    }

    pub async fn send_raw(&mut self, encoded: String) -> Result<(), DirectError> {
        if encoded.len() > MAX_FRAME_BYTES {
            return Err(DirectError::FrameTooLarge);
        }
        self.socket
            .send(Message::Text(encoded.into()))
            .await
            .map_err(|_| DirectError::Connect)
    }

    pub async fn send_envelope(&mut self, envelope: &Envelope) -> Result<String, DirectError> {
        let (encoded, sig) = self.prepare_envelope(envelope)?;
        self.send_raw(encoded).await?;
        Ok(sig)
    }

    pub async fn send_ping(&mut self) -> Result<(), DirectError> {
        self.socket
            .send(Message::Text(r#"{"type":"ping"}"#.into()))
            .await
            .map_err(|_| DirectError::Connect)
    }

    pub async fn recv(&mut self) -> Result<DirectIncoming, DirectError> {
        loop {
            match read_raw(&mut self.socket).await? {
                RawRead::Ping(bytes) => {
                    self.socket
                        .send(Message::Pong(bytes))
                        .await
                        .map_err(|_| DirectError::Connect)?;
                }
                RawRead::Close(code, reason) => {
                    return Ok(DirectIncoming::Closed { code, reason });
                }
                RawRead::Ignore => {}
                RawRead::Text(text) => {
                    if let Some(item) = self.decode_incoming(&text) {
                        return Ok(item);
                    }
                }
            }
        }
    }

    pub async fn close(mut self) {
        let _ = self.socket.send(Message::Close(None)).await;
    }

    fn decode_incoming(&mut self, text: &str) -> Option<DirectIncoming> {
        if text.len() > MAX_FRAME_BYTES {
            return None;
        }
        let value: Value = serde_json::from_str(text).ok()?;
        let msg_type = value.get("type").and_then(Value::as_str)?;
        if matches!(msg_type, "nonce" | "joined" | "owner") {
            return None;
        }
        match msg_type {
            "pong" => Some(DirectIncoming::Pong),
            "accepted" => value
                .get("sig")
                .and_then(Value::as_str)
                .map(|s| DirectIncoming::Accepted(s.to_owned())),
            "frame" => {
                let payload = value.get("payload").and_then(Value::as_str)?;
                let sig = value.get("sig").and_then(Value::as_str)?;
                if !verify_frame_sig(&self.host_signing, payload, sig) {
                    return None;
                }
                let frame = Frame::decode(payload)?;
                let Frame::Box { .. } = frame else {
                    return None;
                };
                let bytes = self.session.open(&frame)?;
                let envelope = Envelope::decode(&bytes)?;
                Some(DirectIncoming::Envelope(envelope))
            }
            _ => None,
        }
    }
}

async fn read_raw(
    socket: &mut WebSocketStream<MaybeTlsStream<TcpStream>>,
) -> Result<RawRead, DirectError> {
    match socket.next().await {
        Some(Ok(Message::Text(text))) => Ok(RawRead::Text(text.to_string())),
        Some(Ok(Message::Ping(bytes))) => Ok(RawRead::Ping(bytes)),
        Some(Ok(Message::Close(close))) => {
            let (code, reason) = close.map_or((1005, String::new()), |c| {
                (u16::from(c.code), c.reason.to_string())
            });
            Ok(RawRead::Close(code, reason))
        }
        Some(Ok(_)) => Ok(RawRead::Ignore),
        _ => Err(DirectError::Connect),
    }
}

async fn probe_socket(
    socket: &mut WebSocketStream<MaybeTlsStream<TcpStream>>,
    room: &str,
    timeout: Duration,
    platform: &dyn Platform,
) -> Result<[u8; 32], DirectError> {
    let nonce = new_nonce(platform);
    let probe = json!({"type":"probe","nonce":nonce}).to_string();
    tokio::time::timeout(timeout, async {
        socket
            .send(Message::Text(probe.into()))
            .await
            .map_err(|_| DirectError::Connect)?;
        loop {
            match read_raw(socket).await? {
                RawRead::Ping(bytes) => {
                    socket
                        .send(Message::Pong(bytes))
                        .await
                        .map_err(|_| DirectError::Connect)?;
                }
                RawRead::Close(code, reason) => {
                    return Err(DirectError::Closed { code, reason });
                }
                RawRead::Ignore => {}
                RawRead::Text(text) => {
                    if text.len() > MAX_FRAME_BYTES {
                        let _ = socket.send(Message::Close(None)).await;
                        return Err(DirectError::ProbeFailed);
                    }
                    let Ok(value) = serde_json::from_str::<Value>(&text) else {
                        let _ = socket.send(Message::Close(None)).await;
                        return Err(DirectError::ProbeFailed);
                    };
                    if value.get("type").and_then(Value::as_str) != Some("probe") {
                        let _ = socket.send(Message::Close(None)).await;
                        return Err(DirectError::ProbeFailed);
                    }
                    let Some(pubkey) = value.get("pubkey").and_then(Value::as_str) else {
                        let _ = socket.send(Message::Close(None)).await;
                        return Err(DirectError::ProbeFailed);
                    };
                    let Some(sig) = value.get("sig").and_then(Value::as_str) else {
                        let _ = socket.send(Message::Close(None)).await;
                        return Err(DirectError::ProbeFailed);
                    };
                    if let Some(key) = verify_probe_key(room, &nonce, pubkey, sig) {
                        return Ok(key);
                    }
                    let _ = socket.send(Message::Close(None)).await;
                    return Err(DirectError::ProbeFailed);
                }
            }
        }
    })
    .await
    .map_err(|_| DirectError::Timeout)?
}

async fn handshake_socket(
    socket: &mut WebSocketStream<MaybeTlsStream<TcpStream>>,
    config: &DirectConfig,
    host_signing: &[u8; 32],
    platform: Arc<dyn Platform>,
) -> Result<(Session, PeerInfo), DirectError> {
    let now = platform.now_ms();
    let (pending, init_frame) = if config.pq {
        let (hs, frame) = PqHandshake::new(
            &config.x_priv,
            &config.ed_priv,
            &config.host_key,
            &config.room,
            now,
            config.secret.as_deref(),
            platform.as_ref(),
        )
        .map_err(DirectError::PqFailed)?;
        (PendingHandshake::Pq(Box::new(hs)), frame)
    } else {
        let hs = ClientHandshake::new(
            &config.x_priv,
            &config.ed_priv,
            &config.host_key,
            &config.room,
            now,
            config.secret.as_deref(),
            platform,
        )
        .map_err(|_| DirectError::HandshakeFailed)?;
        let frame = hs.frame.clone();
        (PendingHandshake::Classical(Box::new(hs)), frame)
    };

    let init_payload = init_frame.encode();
    let init_sig = wire::sign(&config.ed_priv, &init_payload);
    let init_msg = json!({"type":"frame","sig":init_sig,"payload":init_payload}).to_string();

    let mut phase = HandshakePhase::AwaitingResponse(pending);
    let outcome = tokio::time::timeout(config.handshake_timeout, async {
        socket
            .send(Message::Text(init_msg.into()))
            .await
            .map_err(|_| DirectError::Connect)?;
        loop {
            match read_raw(socket).await {
                Err(DirectError::Connect)
                    if config.pq && matches!(phase, HandshakePhase::AwaitingResponse(_)) =>
                {
                    return Err(DirectError::PqFailed(PqError::Disconnected));
                }
                Err(e) => return Err(e),
                Ok(RawRead::Ping(bytes)) => {
                    socket
                        .send(Message::Pong(bytes))
                        .await
                        .map_err(|_| DirectError::Connect)?;
                }
                Ok(RawRead::Close(code, reason)) => {
                    if config.pq && matches!(phase, HandshakePhase::AwaitingResponse(_)) {
                        return Err(DirectError::PqFailed(PqError::Disconnected));
                    }
                    return Err(DirectError::Closed { code, reason });
                }
                Ok(RawRead::Ignore) => {}
                Ok(RawRead::Text(text)) => {
                    if text.len() > MAX_FRAME_BYTES {
                        continue;
                    }
                    let Ok(value) = serde_json::from_str::<Value>(&text) else {
                        continue;
                    };
                    let Some(msg_type) = value.get("type").and_then(Value::as_str) else {
                        continue;
                    };
                    if msg_type != "frame" {
                        continue;
                    }
                    let (Some(payload), Some(sig)) = (
                        value.get("payload").and_then(Value::as_str),
                        value.get("sig").and_then(Value::as_str),
                    ) else {
                        continue;
                    };
                    if !verify_frame_sig(host_signing, payload, sig) {
                        continue;
                    }
                    let Some(frame) = Frame::decode(payload) else {
                        continue;
                    };
                    match &mut phase {
                        HandshakePhase::AwaitingResponse(PendingHandshake::Pq(_)) => {
                            let (Frame::PqResponse { sid, .. } | Frame::Response { sid, .. }) =
                                &frame
                            else {
                                continue;
                            };
                            let HandshakePhase::AwaitingResponse(PendingHandshake::Pq(pq)) =
                                std::mem::replace(
                                    &mut phase,
                                    HandshakePhase::AwaitingPeerInfo(Session::new(
                                        [0; 8], [0; 32], [0; 32],
                                    )),
                                )
                            else {
                                unreachable!()
                            };
                            if pq.sid() != sid {
                                phase = HandshakePhase::AwaitingResponse(PendingHandshake::Pq(pq));
                                continue;
                            }
                            let (mut session, _) =
                                pq.finish(&frame).map_err(DirectError::PqFailed)?;
                            send_peer_info(
                                socket,
                                &mut session,
                                &config.ed_priv,
                                &config.local_peer,
                            )
                            .await?;
                            phase = HandshakePhase::AwaitingPeerInfo(session);
                        }
                        HandshakePhase::AwaitingResponse(PendingHandshake::Classical(client)) => {
                            let Frame::Response { .. } = &frame else {
                                continue;
                            };
                            let Some(mut session) = client.finish(&frame) else {
                                continue;
                            };
                            send_peer_info(
                                socket,
                                &mut session,
                                &config.ed_priv,
                                &config.local_peer,
                            )
                            .await?;
                            phase = HandshakePhase::AwaitingPeerInfo(session);
                        }
                        HandshakePhase::AwaitingPeerInfo(session) => {
                            let Frame::Box { .. } = &frame else {
                                continue;
                            };
                            let Some(bytes) = session.open(&frame) else {
                                continue;
                            };
                            let Some(envelope) = Envelope::decode(&bytes) else {
                                continue;
                            };
                            match envelope {
                                Envelope::PeerInfo(peer) => {
                                    if !peer.compatible() {
                                        return Err(DirectError::UpdateRequired);
                                    }
                                    if !config.pq
                                        && peer.capabilities.iter().any(|c| c == "pq-kex-1")
                                    {
                                        return Err(DirectError::PqUpgradeRequired);
                                    }
                                    let HandshakePhase::AwaitingPeerInfo(opened) = phase else {
                                        unreachable!()
                                    };
                                    return Ok((opened, peer));
                                }
                                Envelope::Error(e) if e.code == "update_required" => {
                                    return Err(DirectError::UpdateRequired);
                                }
                                Envelope::MessageError(e) if e.code == "update_required" => {
                                    return Err(DirectError::UpdateRequired);
                                }
                                _ => {}
                            }
                        }
                    }
                }
            }
        }
    })
    .await;

    match outcome {
        Ok(res) => res,
        Err(_) if config.pq => Err(DirectError::PqFailed(PqError::Timeout)),
        Err(_) => Err(DirectError::Timeout),
    }
}

async fn send_peer_info(
    socket: &mut WebSocketStream<MaybeTlsStream<TcpStream>>,
    session: &mut Session,
    ed_priv: &[u8; 32],
    local_peer: &PeerInfo,
) -> Result<(), DirectError> {
    let bytes = serde_json::to_vec(&Envelope::PeerInfo(local_peer.clone()))
        .map_err(|_| DirectError::Protocol)?;
    let frame = session.seal(&bytes).ok_or(DirectError::Protocol)?;
    let payload = frame.encode();
    let sig = wire::sign(ed_priv, &payload);
    let msg = json!({"type":"frame","sig":sig,"payload":payload}).to_string();
    socket
        .send(Message::Text(msg.into()))
        .await
        .map_err(|_| DirectError::Connect)
}

async fn bounded<T>(
    limit: Duration,
    fut: impl Future<Output = Result<T, DirectError>>,
) -> Result<T, DirectError> {
    tokio::time::timeout(limit, fut)
        .await
        .unwrap_or(Err(DirectError::Connect))
}

async fn wait_optional(fut: &mut Option<Pin<Box<dyn Future<Output = ()> + Send>>>) {
    match fut {
        Some(f) => f.as_mut().await,
        None => std::future::pending().await,
    }
}

pub fn spawn_direct<F>(
    generation: u64,
    config: DirectConfig,
    platform: Arc<dyn Platform>,
    emit: F,
) -> (mpsc::UnboundedSender<DirectOutgoing>, JoinHandle<()>)
where
    F: Fn(DirectEvent) + Send + 'static,
{
    spawn(generation, config, platform, None, emit)
}

pub fn spawn_direct_gated<F>(
    generation: u64,
    config: DirectConfig,
    platform: Arc<dyn Platform>,
    gate: oneshot::Receiver<DirectConfig>,
    emit: F,
) -> (mpsc::UnboundedSender<DirectOutgoing>, JoinHandle<()>)
where
    F: Fn(DirectEvent) + Send + 'static,
{
    spawn(generation, config, platform, Some(gate), emit)
}

fn spawn<F>(
    generation: u64,
    config: DirectConfig,
    platform: Arc<dyn Platform>,
    gate: Option<oneshot::Receiver<DirectConfig>>,
    emit: F,
) -> (mpsc::UnboundedSender<DirectOutgoing>, JoinHandle<()>)
where
    F: Fn(DirectEvent) + Send + 'static,
{
    let (out_tx, mut out_rx) = mpsc::unbounded_channel();
    let ping_interval = config.ping_interval;
    let pong_timeout = config.pong_timeout;
    let write_timeout = pong_timeout;
    let task = tokio::spawn(async move {
        let connected = match gate {
            None => DirectChannel::connect(config, platform.clone())
                .await
                .map(Some),
            Some(gate) => match DirectProbe::connect(&config, platform.as_ref()).await {
                Err(error) => Err(error),
                Ok(probed) => {
                    emit(DirectEvent::Ready { generation });
                    match gate.await {
                        Ok(config) => DirectChannel::open(probed, config, platform.clone())
                            .await
                            .map(Some),
                        Err(_) => Ok(None),
                    }
                }
            },
        };
        let mut channel = match connected {
            Ok(Some(channel)) => channel,
            Ok(None) => return,
            Err(DirectError::PqUpgradeRequired) => {
                emit(DirectEvent::PqUpgradeRequired { generation });
                return;
            }
            Err(DirectError::PqFailed(error)) => {
                emit(DirectEvent::PqFailed { generation, error });
                return;
            }
            Err(DirectError::UpdateRequired) => {
                emit(DirectEvent::UpdateRequired { generation });
                return;
            }
            Err(DirectError::Closed { code, reason }) => {
                emit(DirectEvent::Closed {
                    generation,
                    code,
                    reason,
                });
                return;
            }
            Err(_) => {
                emit(DirectEvent::Failed { generation });
                return;
            }
        };

        emit(DirectEvent::Opened {
            generation,
            url: channel.url().to_owned(),
            peer: channel.peer_info().clone(),
            pq: channel.is_pq(),
        });

        let mut ping_sleep = platform.sleep(ping_interval);
        let mut pong_deadline: Option<Pin<Box<dyn Future<Output = ()> + Send>>> = None;

        loop {
            let next_msg = tokio::select! {
                outgoing = next_outgoing(&mut out_rx) => {
                    match outgoing {
                        None => {
                            let _ = tokio::time::timeout(write_timeout, channel.close()).await;
                            return;
                        }
                        Some(DirectOutgoing::Envelope(envelope)) => {
                            if bounded(write_timeout, channel.send_envelope(&envelope)).await.is_err() {
                                break;
                            }
                        }
                        Some(DirectOutgoing::Message { message_id, envelope, .. }) => {
                            match channel.prepare_envelope(&envelope) {
                                Ok((encoded, sig)) => {
                                    emit(DirectEvent::FrameSent {
                                        generation,
                                        message_id,
                                        sig,
                                    });
                                    if bounded(write_timeout, channel.send_raw(encoded)).await.is_err() {
                                        break;
                                    }
                                }
                                Err(DirectError::FrameTooLarge) => {
                                    emit(DirectEvent::FrameRefused {
                                        generation,
                                        message_id,
                                    });
                                }
                                Err(_) => break,
                            }
                        }
                    }
                    continue;
                }
                _ = ping_sleep.as_mut() => {
                    ping_sleep = platform.sleep(ping_interval);
                    if pong_deadline.is_none() {
                        if bounded(write_timeout, channel.send_ping()).await.is_err() {
                            break;
                        }
                        pong_deadline = Some(platform.sleep(pong_timeout));
                    }
                    continue;
                }
                _ = wait_optional(&mut pong_deadline) => {
                    let _ = tokio::time::timeout(write_timeout, channel.close()).await;
                    break;
                }
                incoming = channel.socket.next() => incoming,
            };

            match next_msg {
                Some(Ok(Message::Ping(bytes))) => {
                    if bounded(write_timeout, async {
                        channel
                            .socket
                            .send(Message::Pong(bytes))
                            .await
                            .map_err(|_| DirectError::Connect)
                    })
                    .await
                    .is_err()
                    {
                        break;
                    }
                }
                Some(Ok(Message::Close(close))) => {
                    let (code, reason) = close.map_or((1005, String::new()), |c| {
                        (u16::from(c.code), c.reason.to_string())
                    });
                    emit(DirectEvent::Closed {
                        generation,
                        code,
                        reason,
                    });
                    return;
                }
                Some(Ok(Message::Text(text))) => {
                    if let Some(item) = channel.decode_incoming(text.as_str()) {
                        match item {
                            DirectIncoming::Pong => {
                                pong_deadline = None;
                            }
                            DirectIncoming::Accepted(sig) => {
                                emit(DirectEvent::Accepted { generation, sig });
                            }
                            DirectIncoming::Envelope(envelope) => {
                                emit(DirectEvent::Envelope {
                                    generation,
                                    envelope,
                                });
                            }
                            DirectIncoming::Closed { code, reason } => {
                                emit(DirectEvent::Closed {
                                    generation,
                                    code,
                                    reason,
                                });
                                return;
                            }
                        }
                    }
                }
                Some(Ok(_)) => {}
                _ => break,
            }
        }
        emit(DirectEvent::Failed { generation });
    });
    (out_tx, task)
}
