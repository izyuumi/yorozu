use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::sync::Arc;
use tokio::net::TcpListener;
use tokio_tungstenite::{
    accept_hdr_async,
    tungstenite::{
        handshake::server::{ErrorResponse, Request, Response},
        Message,
    },
};
use yorozu_core::{
    direct::{
        sign_probe, verify_frame_sig, DirectChannel, DirectConfig, DirectError, DirectHints,
        DirectIncoming, LanHint,
    },
    events::{Envelope, Message as ChatMessage, MessageRef, PeerInfo, Reply, Typing},
    frame::{b64, unb64, Frame},
    platform::SystemPlatform,
    wire::{self, pq::PqError, sign, signing_public, static_public, Session},
};

#[test]
fn direct_config_debug_only_includes_connection_controls() {
    let config = DirectConfig::new(
        "ws://example.invalid",
        "fixture-room",
        [112; 32],
        [113; 32],
        [114; 32],
        Some("fixture-secret".into()),
        true,
        PeerInfo::client("fixture-peer"),
    );
    for output in [format!("{config:?}"), format!("{config:#?}")] {
        assert!(output.contains("pq: true"));
        assert!(output.contains("connect_timeout"));
        for excluded in [
            "example.invalid",
            "fixture-room",
            "fixture-secret",
            "fixture-peer",
            "host_key",
            "ed_priv",
            "x_priv",
            "112",
            "113",
            "114",
        ] {
            assert!(
                !output.contains(excluded),
                "unexpected field in debug output"
            );
        }
    }
}

struct HostKeys {
    ed: [u8; 32],
    x: [u8; 32],
    room: String,
}

impl HostKeys {
    fn new(ed: [u8; 32], x: [u8; 32]) -> Self {
        let room = b64(Sha256::digest(signing_public(&ed)));
        Self { ed, x, room }
    }

    fn static_pub(&self) -> [u8; 32] {
        static_public(&self.x)
    }

    fn signing_pub_b64(&self) -> String {
        b64(signing_public(&self.ed))
    }

    fn sign_frame(&self, frame: &Frame) -> String {
        let payload = frame.encode();
        let sig = sign(&self.ed, &payload);
        json!({"type":"frame","payload":payload,"sig":sig}).to_string()
    }
}

#[allow(clippy::result_large_err)]
fn accept_no_origin(req: &Request, res: Response) -> Result<Response, ErrorResponse> {
    assert!(
        req.headers().get("origin").is_none(),
        "direct client must never send Origin header"
    );
    Ok(res)
}

fn host_peer(caps: &[&str]) -> PeerInfo {
    PeerInfo {
        protocol_min: 3,
        protocol_max: 3,
        app: "host-test".into(),
        name: Some("test-mac".into()),
        capabilities: caps.iter().map(|s| (*s).to_owned()).collect(),
        media_max_bytes: None,
    }
}

fn accept_classical_noise(
    host: &HostKeys,
    expected_client_signing: &[u8; 32],
    frame: &Frame,
) -> (Frame, Session) {
    let Frame::Init { signing, message } = frame else {
        panic!("expected classical init frame");
    };
    assert_eq!(signing, expected_client_signing);
    let prologue = format!("yorozu|{}|{}", host.room, b64(signing));
    let mut responder = snow::Builder::new("Noise_IK_25519_ChaChaPoly_SHA256".parse().unwrap())
        .local_private_key(&host.x)
        .unwrap()
        .prologue(prologue.as_bytes())
        .unwrap()
        .build_responder()
        .unwrap();
    let mut buf = vec![0; 65535];
    let n = responder.read_message(message, &mut buf).unwrap();
    let init_payload: Value = serde_json::from_slice(&buf[..n]).unwrap();
    assert!(init_payload.get("ts").and_then(Value::as_u64).is_some());
    let len = responder.write_message(&[], &mut buf).unwrap();
    let sid: [u8; 8] = message[..8].try_into().unwrap();
    let (recv, send) = responder.dangerously_get_raw_split();
    (
        Frame::Response {
            sid,
            message: buf[..len].to_vec(),
        },
        Session::new(sid, send, recv),
    )
}

#[tokio::test]
async fn loopback_tcp_noise_round_trip() {
    let host = HostKeys::new([0x11; 32], [0x22; 32]);
    let client_ed = [0x33; 32];
    let client_x = [0x44; 32];
    let client_ed_pub = signing_public(&client_ed);
    let conv_id = "00000000-0000-4000-8000-000000000001";
    let msg_id = "00000000-0000-4000-8000-000000000002";
    let reply_id = "00000000-0000-4000-8000-000000000003";

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server_host = HostKeys::new(host.ed, host.x);
    let server = tokio::spawn(async move {
        let (stream, _) = listener.accept().await.unwrap();
        let mut ws = accept_hdr_async(stream, accept_no_origin).await.unwrap();

        let probe_text = match ws.next().await.unwrap().unwrap() {
            Message::Text(t) => t.to_string(),
            other => panic!("expected probe text, got {other:?}"),
        };
        let probe_val: Value = serde_json::from_str(&probe_text).unwrap();
        assert_eq!(probe_val["type"], "probe");
        let nonce = probe_val["nonce"].as_str().unwrap();
        assert_eq!(unb64(nonce).unwrap().len(), 32);
        let answer = json!({
            "type": "probe",
            "pubkey": server_host.signing_pub_b64(),
            "sig": sign_probe(&server_host.ed, &server_host.room, nonce),
        });
        ws.send(Message::Text(answer.to_string().into()))
            .await
            .unwrap();

        let init_text = match ws.next().await.unwrap().unwrap() {
            Message::Text(t) => t.to_string(),
            other => panic!("expected init text, got {other:?}"),
        };
        let init_val: Value = serde_json::from_str(&init_text).unwrap();
        assert_eq!(init_val["type"], "frame");
        let init_payload = init_val["payload"].as_str().unwrap();
        let init_sig = init_val["sig"].as_str().unwrap();
        assert!(verify_frame_sig(&client_ed_pub, init_payload, init_sig));
        let init_frame = Frame::decode(init_payload).unwrap();
        let (resp_frame, mut session) =
            accept_classical_noise(&server_host, &client_ed_pub, &init_frame);
        ws.send(Message::Text(server_host.sign_frame(&resp_frame).into()))
            .await
            .unwrap();

        let peer_bytes = serde_json::to_vec(&Envelope::PeerInfo(host_peer(&[
            "unversioned-wire",
            "direct",
        ])))
        .unwrap();
        let peer_box = session.seal(&peer_bytes).unwrap();
        ws.send(Message::Text(server_host.sign_frame(&peer_box).into()))
            .await
            .unwrap();

        let client_peer_text = match ws.next().await.unwrap().unwrap() {
            Message::Text(t) => t.to_string(),
            other => panic!("expected peer_info text, got {other:?}"),
        };
        let client_peer_val: Value = serde_json::from_str(&client_peer_text).unwrap();
        let cp_payload = client_peer_val["payload"].as_str().unwrap();
        let cp_sig = client_peer_val["sig"].as_str().unwrap();
        assert!(verify_frame_sig(&client_ed_pub, cp_payload, cp_sig));
        let cp_plain = session.open(&Frame::decode(cp_payload).unwrap()).unwrap();
        assert!(matches!(
            Envelope::decode(&cp_plain),
            Some(Envelope::PeerInfo(_))
        ));
        ws.send(Message::Text(
            json!({"type":"accepted","sig":cp_sig}).to_string().into(),
        ))
        .await
        .unwrap();

        let msg_text = match ws.next().await.unwrap().unwrap() {
            Message::Text(t) => t.to_string(),
            other => panic!("expected message text, got {other:?}"),
        };
        let msg_val: Value = serde_json::from_str(&msg_text).unwrap();
        let m_payload = msg_val["payload"].as_str().unwrap();
        let m_sig = msg_val["sig"].as_str().unwrap();
        assert!(verify_frame_sig(&client_ed_pub, m_payload, m_sig));
        let m_plain = session.open(&Frame::decode(m_payload).unwrap()).unwrap();
        assert_eq!(
            Envelope::decode(&m_plain),
            Some(Envelope::Message(ChatMessage {
                conv_id: conv_id.into(),
                message_id: msg_id.into(),
                text: "hello direct".into(),
                attachments: None,
                reply_to: None,
            }))
        );

        ws.send(Message::Text(
            json!({"type":"accepted","sig":m_sig}).to_string().into(),
        ))
        .await
        .unwrap();

        for env in [
            Envelope::Delivered(MessageRef {
                conv_id: conv_id.into(),
                message_id: msg_id.into(),
            }),
            Envelope::Reply(Reply {
                conv_id: conv_id.into(),
                message_id: reply_id.into(),
                text: "direct reply".into(),
                ts: 1_700_000_000_000,
                attachments: None,
                presentation: None,
            }),
            Envelope::DirectHints(DirectHints::new(
                port,
                vec![LanHint {
                    address: "192.168.1.5".into(),
                    prefix: 24,
                }],
                vec![],
                Some("mac.tail0.ts.net".into()),
            )),
        ] {
            let sealed = session.seal(&serde_json::to_vec(&env).unwrap()).unwrap();
            ws.send(Message::Text(server_host.sign_frame(&sealed).into()))
                .await
                .unwrap();
        }

        let ping_text = match ws.next().await.unwrap().unwrap() {
            Message::Text(t) => t.to_string(),
            other => panic!("expected ping, got {other:?}"),
        };
        assert_eq!(ping_text, r#"{"type":"ping"}"#);
        ws.send(Message::Text(r#"{"type":"pong"}"#.into()))
            .await
            .unwrap();
    });

    let config = DirectConfig::new(
        format!("ws://127.0.0.1:{port}"),
        host.room.clone(),
        host.static_pub(),
        client_ed,
        client_x,
        None,
        false,
        PeerInfo::client("test-desktop"),
    );
    let platform = Arc::new(SystemPlatform {
        dir: std::env::temp_dir(),
    });
    let mut channel = DirectChannel::connect(config, platform).await.unwrap();
    assert_eq!(channel.peer_info().app, "host-test");
    assert!(channel
        .peer_info()
        .capabilities
        .iter()
        .any(|c| c == "direct"));

    let _peer_accepted = channel.recv().await.unwrap();
    assert!(matches!(_peer_accepted, DirectIncoming::Accepted(_)));

    let sig = channel
        .send_envelope(&Envelope::Message(ChatMessage {
            conv_id: conv_id.into(),
            message_id: msg_id.into(),
            text: "hello direct".into(),
            attachments: None,
            reply_to: None,
        }))
        .await
        .unwrap();
    assert_eq!(channel.recv().await.unwrap(), DirectIncoming::Accepted(sig));
    assert_eq!(
        channel.recv().await.unwrap(),
        DirectIncoming::Envelope(Envelope::Delivered(MessageRef {
            conv_id: conv_id.into(),
            message_id: msg_id.into(),
        }))
    );
    assert_eq!(
        channel.recv().await.unwrap(),
        DirectIncoming::Envelope(Envelope::Reply(Reply {
            conv_id: conv_id.into(),
            message_id: reply_id.into(),
            text: "direct reply".into(),
            ts: 1_700_000_000_000,
            attachments: None,
            presentation: None,
        }))
    );
    assert_eq!(
        channel.recv().await.unwrap(),
        DirectIncoming::Envelope(Envelope::DirectHints(DirectHints::new(
            port,
            vec![LanHint {
                address: "192.168.1.5".into(),
                prefix: 24,
            }],
            vec![],
            Some("mac.tail0.ts.net".into()),
        )))
    );

    channel.send_ping().await.unwrap();
    assert_eq!(channel.recv().await.unwrap(), DirectIncoming::Pong);
    channel.close().await;
    server.await.unwrap();
}

#[tokio::test]
async fn loopback_rejects_wrong_host_probe_and_relay_nonce_without_sending_init() {
    let expected_host = HostKeys::new([0x11; 32], [0x22; 32]);
    let imposter = HostKeys::new([0x99; 32], [0x88; 32]);
    let platform = Arc::new(SystemPlatform {
        dir: std::env::temp_dir(),
    });

    for relay_nonce in [false, true] {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let imposter_ed = imposter.ed;
        let imposter_pub = imposter.signing_pub_b64();
        let imposter_room = imposter.room.clone();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut ws = accept_hdr_async(stream, accept_no_origin).await.unwrap();
            let probe_text = match ws.next().await.unwrap().unwrap() {
                Message::Text(t) => t.to_string(),
                other => panic!("expected probe, got {other:?}"),
            };
            let probe_val: Value = serde_json::from_str(&probe_text).unwrap();
            let nonce = probe_val["nonce"].as_str().unwrap();
            let reply = if relay_nonce {
                json!({"type":"nonce","nonce":"evil-relay-nonce"})
            } else {
                json!({
                    "type": "probe",
                    "pubkey": imposter_pub,
                    "sig": sign_probe(&imposter_ed, &imposter_room, nonce),
                })
            };
            ws.send(Message::Text(reply.to_string().into()))
                .await
                .unwrap();
            while let Some(Ok(msg)) = ws.next().await {
                if let Message::Text(text) = msg {
                    panic!("client must not send anything after bad probe: {text}");
                }
            }
        });

        let config = DirectConfig::new(
            format!("ws://127.0.0.1:{port}"),
            expected_host.room.clone(),
            expected_host.static_pub(),
            [0x33; 32],
            [0x44; 32],
            None,
            false,
            PeerInfo::client("test-desktop"),
        );
        let err = DirectChannel::connect(config, platform.clone())
            .await
            .err()
            .unwrap();
        assert_eq!(err, DirectError::ProbeFailed);
        server.await.unwrap();
    }
}

#[tokio::test]
async fn loopback_ignores_forged_host_frames_and_relay_messages_after_open() {
    let host = HostKeys::new([0x11; 32], [0x22; 32]);
    let forger = HostKeys::new([0xaa; 32], [0xbb; 32]);
    let client_ed = [0x33; 32];
    let client_x = [0x44; 32];
    let client_ed_pub = signing_public(&client_ed);
    let conv_id = "00000000-0000-4000-8000-000000000009";

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server_host = HostKeys::new(host.ed, host.x);
    let server = tokio::spawn(async move {
        let (stream, _) = listener.accept().await.unwrap();
        let mut ws = accept_hdr_async(stream, accept_no_origin).await.unwrap();
        let probe: Value =
            serde_json::from_str(&ws.next().await.unwrap().unwrap().into_text().unwrap()).unwrap();
        let nonce = probe["nonce"].as_str().unwrap();
        ws.send(Message::Text(
            json!({
                "type":"probe",
                "pubkey":server_host.signing_pub_b64(),
                "sig":sign_probe(&server_host.ed,&server_host.room,nonce),
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();

        let init: Value =
            serde_json::from_str(&ws.next().await.unwrap().unwrap().into_text().unwrap()).unwrap();
        let (resp, mut session) = accept_classical_noise(
            &server_host,
            &client_ed_pub,
            &Frame::decode(init["payload"].as_str().unwrap()).unwrap(),
        );
        ws.send(Message::Text(server_host.sign_frame(&resp).into()))
            .await
            .unwrap();
        let peer_box = session
            .seal(&serde_json::to_vec(&Envelope::PeerInfo(host_peer(&["direct"]))).unwrap())
            .unwrap();
        ws.send(Message::Text(server_host.sign_frame(&peer_box).into()))
            .await
            .unwrap();
        let _ = ws.next().await;

        for bogus in [
            json!({"type":"nonce","nonce":"abc"}).to_string(),
            json!({"type":"joined","ownerOnline":true}).to_string(),
            json!({"type":"owner","online":false}).to_string(),
        ] {
            ws.send(Message::Text(bogus.into())).await.unwrap();
        }
        let forged_box = session
            .seal(
                &serde_json::to_vec(&Envelope::Typing(Typing {
                    conv_id: conv_id.into(),
                    active: false,
                }))
                .unwrap(),
            )
            .unwrap();
        ws.send(Message::Text(forger.sign_frame(&forged_box).into()))
            .await
            .unwrap();

        let valid_box = session
            .seal(
                &serde_json::to_vec(&Envelope::Typing(Typing {
                    conv_id: conv_id.into(),
                    active: true,
                }))
                .unwrap(),
            )
            .unwrap();
        ws.send(Message::Text(server_host.sign_frame(&valid_box).into()))
            .await
            .unwrap();
    });

    let config = DirectConfig::new(
        format!("ws://127.0.0.1:{port}"),
        host.room.clone(),
        host.static_pub(),
        client_ed,
        client_x,
        None,
        false,
        PeerInfo::client("test-desktop"),
    );
    let platform = Arc::new(SystemPlatform {
        dir: std::env::temp_dir(),
    });
    let mut channel = DirectChannel::connect(config, platform).await.unwrap();
    assert_eq!(
        channel.recv().await.unwrap(),
        DirectIncoming::Envelope(Envelope::Typing(Typing {
            conv_id: conv_id.into(),
            active: true,
        }))
    );
    channel.close().await;
    server.await.unwrap();
}

#[tokio::test]
async fn loopback_pq_upgrade_and_fail_closed_on_classical_response() {
    let host = HostKeys::new([0x11; 32], [0x22; 32]);
    let client_ed = [0x33; 32];
    let client_x = [0x44; 32];
    let client_ed_pub = signing_public(&client_ed);
    let platform = Arc::new(SystemPlatform {
        dir: std::env::temp_dir(),
    });

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server_host = HostKeys::new(host.ed, host.x);
    let server = tokio::spawn(async move {
        let (stream, _) = listener.accept().await.unwrap();
        let mut ws = accept_hdr_async(stream, accept_no_origin).await.unwrap();
        let probe: Value =
            serde_json::from_str(&ws.next().await.unwrap().unwrap().into_text().unwrap()).unwrap();
        let nonce = probe["nonce"].as_str().unwrap();
        ws.send(Message::Text(
            json!({
                "type":"probe",
                "pubkey":server_host.signing_pub_b64(),
                "sig":sign_probe(&server_host.ed,&server_host.room,nonce),
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
        let init: Value =
            serde_json::from_str(&ws.next().await.unwrap().unwrap().into_text().unwrap()).unwrap();
        let (resp, mut session) = accept_classical_noise(
            &server_host,
            &client_ed_pub,
            &Frame::decode(init["payload"].as_str().unwrap()).unwrap(),
        );
        ws.send(Message::Text(server_host.sign_frame(&resp).into()))
            .await
            .unwrap();
        let peer_box = session
            .seal(&serde_json::to_vec(&Envelope::PeerInfo(host_peer(&["pq-kex-1"]))).unwrap())
            .unwrap();
        ws.send(Message::Text(server_host.sign_frame(&peer_box).into()))
            .await
            .unwrap();
    });

    let config = DirectConfig::new(
        format!("ws://127.0.0.1:{port}"),
        host.room.clone(),
        host.static_pub(),
        client_ed,
        client_x,
        None,
        false,
        PeerInfo::client("test-desktop"),
    );
    let err = DirectChannel::connect(config, platform.clone())
        .await
        .err()
        .unwrap();
    assert_eq!(err, DirectError::PqUpgradeRequired);
    server.await.unwrap();

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server_host = HostKeys::new(host.ed, host.x);
    let server = tokio::spawn(async move {
        let (stream, _) = listener.accept().await.unwrap();
        let mut ws = accept_hdr_async(stream, accept_no_origin).await.unwrap();
        let probe: Value =
            serde_json::from_str(&ws.next().await.unwrap().unwrap().into_text().unwrap()).unwrap();
        let nonce = probe["nonce"].as_str().unwrap();
        ws.send(Message::Text(
            json!({
                "type":"probe",
                "pubkey":server_host.signing_pub_b64(),
                "sig":sign_probe(&server_host.ed,&server_host.room,nonce),
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
        let init: Value =
            serde_json::from_str(&ws.next().await.unwrap().unwrap().into_text().unwrap()).unwrap();
        let Frame::PqInit { message, .. } =
            Frame::decode(init["payload"].as_str().unwrap()).unwrap()
        else {
            panic!("expected pq init");
        };
        let sid: [u8; 8] = message[..8].try_into().unwrap();
        let fake_classical = Frame::Response {
            sid,
            message: vec![0; 48],
        };
        ws.send(Message::Text(
            server_host.sign_frame(&fake_classical).into(),
        ))
        .await
        .unwrap();
    });

    let config = DirectConfig::new(
        format!("ws://127.0.0.1:{port}"),
        host.room.clone(),
        host.static_pub(),
        client_ed,
        client_x,
        None,
        true,
        PeerInfo::client("test-desktop"),
    );
    let err = DirectChannel::connect(config, platform)
        .await
        .err()
        .unwrap();
    assert_eq!(err, DirectError::PqFailed(PqError::Response));
    server.await.unwrap();
}

#[cfg(feature = "insecure-plaintext-store")]
#[tokio::test]
async fn driver_direct_stays_off_without_hints_and_roundtrips_over_loopback() {
    use std::time::Duration;
    use tokio_tungstenite::tungstenite::protocol::{frame::coding::CloseCode, CloseFrame};
    use yorozu_core::{
        direct::{DirectHintStore, DirectRoute, CLOSE_UNAUTHORIZED},
        driver::{Command, Driver, Notification, Options},
        events::ConvList,
        link::Link,
        store::{FileStore, Loaded, Pairing, PlainProtector, Standing},
        PairingView,
    };

    let host = HostKeys::new([0x51; 32], [0x52; 32]);
    let client_ed = [0x53; 32];
    let client_x = [0x54; 32];
    let client_ed_pub = signing_public(&client_ed);
    let conv_id = "00000000-0000-4000-8000-000000000010";
    let reply_id = "00000000-0000-4000-8000-000000000011";

    let dir = std::env::temp_dir().join(format!("yorozu-driver-direct-{}", uuid::Uuid::new_v4()));
    let link = Link::parse(&format!(
        "yorozu://pair?v=3&relay=ws://127.0.0.1:1&key={}&room={}&token=AQ&secret=Ag",
        b64(host.static_pub()),
        host.room
    ))
    .unwrap();
    let mut record = Pairing::new(&link, client_ed, client_x);
    record.standing = Standing::Known;
    record.token = None;
    record.secret = None;
    record.paired_at = Some(100);
    FileStore::new(&dir, Box::new(PlainProtector))
        .save(&record)
        .unwrap();

    let (notify_tx, mut notify_rx) = tokio::sync::mpsc::unbounded_channel();
    let (handle, driver) = Driver::new(
        Arc::new(SystemPlatform { dir: dir.clone() }),
        Box::new(PlainProtector),
        Options {
            fast: true,
            direct_enabled: true,
        },
        "test",
        move |n| {
            let _ = notify_tx.send(n);
        },
    );
    let driver_task = tokio::spawn(driver.run());

    tokio::time::timeout(Duration::from_secs(2), async {
        while let Some(n) = notify_rx.recv().await {
            if matches!(n, Notification::Pairing("Paired")) {
                break;
            }
        }
    })
    .await
    .unwrap();

    assert_eq!(handle.direct_route(), DirectRoute::Relay);
    assert_eq!(handle.direct_hints(), None);
    handle.command(Command::ConnectDirect(None)).unwrap();
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(handle.direct_route(), DirectRoute::Relay);

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server_host = HostKeys::new(host.ed, host.x);
    let expected_hints = DirectHints::new(
        port,
        vec![LanHint {
            address: "192.168.10.5".into(),
            prefix: 24,
        }],
        vec![],
        Some("gateway.tail0.ts.net".into()),
    );
    let server_hints = expected_hints.clone();
    let (reply_observed_tx, reply_observed_rx) = tokio::sync::oneshot::channel();
    let (close_observed_tx, close_observed_rx) = tokio::sync::oneshot::channel();

    let mut server = tokio::spawn(async move {
        let (stream, _) = listener.accept().await.unwrap();
        let mut ws = accept_hdr_async(stream, accept_no_origin).await.unwrap();
        let probe: Value =
            serde_json::from_str(&ws.next().await.unwrap().unwrap().into_text().unwrap()).unwrap();
        let nonce = probe["nonce"].as_str().unwrap();
        ws.send(Message::Text(
            json!({
                "type":"probe",
                "pubkey":server_host.signing_pub_b64(),
                "sig":sign_probe(&server_host.ed,&server_host.room,nonce),
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();

        let init: Value =
            serde_json::from_str(&ws.next().await.unwrap().unwrap().into_text().unwrap()).unwrap();
        let (resp, mut session) = accept_classical_noise(
            &server_host,
            &client_ed_pub,
            &Frame::decode(init["payload"].as_str().unwrap()).unwrap(),
        );
        ws.send(Message::Text(server_host.sign_frame(&resp).into()))
            .await
            .unwrap();
        let peer_box = session
            .seal(&serde_json::to_vec(&Envelope::PeerInfo(host_peer(&["direct"]))).unwrap())
            .unwrap();
        ws.send(Message::Text(server_host.sign_frame(&peer_box).into()))
            .await
            .unwrap();

        let mut saw_message = false;
        while let Some(Ok(Message::Text(text))) = ws.next().await {
            let val: Value = serde_json::from_str(&text).unwrap();
            if val["type"] == "ping" {
                ws.send(Message::Text(r#"{"type":"pong"}"#.into()))
                    .await
                    .unwrap();
                continue;
            }
            if val["type"] != "frame" {
                continue;
            }
            let payload = val["payload"].as_str().unwrap();
            let sig = val["sig"].as_str().unwrap();
            assert!(verify_frame_sig(&client_ed_pub, payload, sig));
            let plain = session.open(&Frame::decode(payload).unwrap()).unwrap();
            ws.send(Message::Text(
                json!({"type":"accepted","sig":sig}).to_string().into(),
            ))
            .await
            .unwrap();
            match Envelope::decode(&plain) {
                Some(Envelope::PeerInfo(_)) => {
                    let hints_box = session
                        .seal(
                            &serde_json::to_vec(&Envelope::DirectHints(server_hints.clone()))
                                .unwrap(),
                        )
                        .unwrap();
                    ws.send(Message::Text(server_host.sign_frame(&hints_box).into()))
                        .await
                        .unwrap();
                }
                Some(Envelope::ConvList(_)) => {
                    let list_box = session
                        .seal(
                            &serde_json::to_vec(&Envelope::ConvList(ConvList {
                                conversations: Some(vec![]),
                                raw: 0,
                            }))
                            .unwrap(),
                        )
                        .unwrap();
                    ws.send(Message::Text(server_host.sign_frame(&list_box).into()))
                        .await
                        .unwrap();
                }
                Some(Envelope::Message(msg)) => {
                    saw_message = true;
                    let delivered = session
                        .seal(
                            &serde_json::to_vec(&Envelope::Delivered(MessageRef {
                                conv_id: msg.conv_id.clone(),
                                message_id: msg.message_id.clone(),
                            }))
                            .unwrap(),
                        )
                        .unwrap();
                    ws.send(Message::Text(server_host.sign_frame(&delivered).into()))
                        .await
                        .unwrap();
                    let reply = session
                        .seal(
                            &serde_json::to_vec(&Envelope::Reply(Reply {
                                conv_id: msg.conv_id,
                                message_id: reply_id.into(),
                                text: "echo over direct".into(),
                                ts: 1_700_000_000_001,
                                attachments: None,
                                presentation: None,
                            }))
                            .unwrap(),
                        )
                        .unwrap();
                    ws.send(Message::Text(server_host.sign_frame(&reply).into()))
                        .await
                        .unwrap();
                    break;
                }
                _ => {}
            }
        }
        assert!(saw_message);
        reply_observed_rx.await.unwrap();
        ws.send(Message::Close(Some(CloseFrame {
            code: CloseCode::Library(CLOSE_UNAUTHORIZED),
            reason: "unauthorized".into(),
        })))
        .await
        .unwrap();
        close_observed_rx.await.unwrap();
    });

    handle
        .command(Command::ConnectDirect(Some(format!(
            "ws://127.0.0.1:{port}"
        ))))
        .unwrap();

    let mut seen = Vec::new();
    let opened = tokio::time::timeout(Duration::from_secs(3), async {
        while let Some(n) = notify_rx.recv().await {
            let is_open = matches!(n, Notification::Connection("Open"));
            seen.push(format!("{n:?}"));
            if is_open {
                break;
            }
        }
    })
    .await;
    assert!(
        opened.is_ok(),
        "direct did not open; server_finished={} route={:?} seen={seen:?}",
        server.is_finished(),
        handle.direct_route()
    );

    assert_eq!(handle.direct_route(), DirectRoute::ThisMac);
    assert_eq!(handle.snapshot().status, None);

    handle
        .command(Command::OpenConversation(Some(conv_id.into())))
        .unwrap();
    handle
        .command(Command::SendMessage {
            conv_id: conv_id.into(),
            text: "ping direct".into(),
            drop_on_accepted: false,
        })
        .unwrap();

    let reply = tokio::select! {
        done = &mut server => panic!("Direct fixture stopped before observing the reply: {done:?}"),
        reply = tokio::time::timeout(Duration::from_secs(3), async {
            while let Some(note) = notify_rx.recv().await {
                match note {
                    Notification::Chat(val) if val["ev"] == "reply" => return val,
                    Notification::Close(code, reason) => panic!("Direct closed before reply: {code} {reason}"),
                    _ => {}
                }
            }
            panic!("Direct notification channel closed before reply");
        }) => reply.expect("timed out waiting for the Direct reply"),
    };
    assert_eq!(reply["messageId"], reply_id);
    reply_observed_tx.send(()).unwrap();

    let close = tokio::select! {
        done = &mut server => panic!("Direct fixture stopped before observing the close: {done:?}"),
        close = tokio::time::timeout(Duration::from_secs(3), async {
            while let Some(note) = notify_rx.recv().await {
                if let Notification::Close(code, reason) = note {
                    return (code, reason);
                }
            }
            panic!("Direct notification channel closed before close frame");
        }) => close.expect("timed out waiting for the Direct close frame"),
    };
    assert_eq!(close, (CLOSE_UNAUTHORIZED, "unauthorized".into()));
    close_observed_tx.send(()).unwrap();
    server.await.unwrap();

    tokio::time::timeout(Duration::from_secs(2), async {
        while handle.direct_route() != DirectRoute::Relay {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("Direct close did not fall back to Relay");
    assert_eq!(handle.direct_hints(), Some(expected_hints.clone()));
    assert_eq!(
        DirectHintStore::new(&dir).load(&host.room),
        Some(expected_hints)
    );
    assert!(matches!(handle.snapshot().pairing, PairingView::Paired));
    assert!(matches!(
        FileStore::new(&dir, Box::new(PlainProtector)).load(),
        Loaded::Pairing(_)
    ));

    handle.command(Command::Forget).unwrap();
    tokio::time::timeout(Duration::from_secs(2), async {
        while let Some(n) = notify_rx.recv().await {
            if matches!(n, Notification::Pairing("Unpaired")) {
                break;
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(DirectHintStore::new(&dir).load(&host.room), None);

    handle.command(Command::Quit).unwrap();
    driver_task.await.unwrap();
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn peer_that_stops_reading_is_reported_lost_within_the_deadline() {
    use std::time::Duration;
    use yorozu_core::direct::{spawn_direct, DirectEvent, DirectOutgoing};

    let host = HostKeys::new([0x61; 32], [0x62; 32]);
    let client_ed = [0x63; 32];
    let client_x = [0x64; 32];
    let client_ed_pub = signing_public(&client_ed);

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server_host = HostKeys::new(host.ed, host.x);
    let server = tokio::spawn(async move {
        let (stream, _) = listener.accept().await.unwrap();
        let mut ws = accept_hdr_async(stream, accept_no_origin).await.unwrap();
        let probe: Value =
            serde_json::from_str(&ws.next().await.unwrap().unwrap().into_text().unwrap()).unwrap();
        let nonce = probe["nonce"].as_str().unwrap();
        ws.send(Message::Text(
            json!({
                "type":"probe",
                "pubkey":server_host.signing_pub_b64(),
                "sig":sign_probe(&server_host.ed,&server_host.room,nonce),
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
        let init: Value =
            serde_json::from_str(&ws.next().await.unwrap().unwrap().into_text().unwrap()).unwrap();
        let (resp, mut session) = accept_classical_noise(
            &server_host,
            &client_ed_pub,
            &Frame::decode(init["payload"].as_str().unwrap()).unwrap(),
        );
        ws.send(Message::Text(server_host.sign_frame(&resp).into()))
            .await
            .unwrap();
        let peer_box = session
            .seal(&serde_json::to_vec(&Envelope::PeerInfo(host_peer(&["direct"]))).unwrap())
            .unwrap();
        ws.send(Message::Text(server_host.sign_frame(&peer_box).into()))
            .await
            .unwrap();
        let client_peer: Value =
            serde_json::from_str(&ws.next().await.unwrap().unwrap().into_text().unwrap()).unwrap();
        ws.send(Message::Text(
            json!({"type":"accepted","sig":client_peer["sig"]})
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
        tokio::time::sleep(Duration::from_secs(30)).await;
        drop(ws);
    });

    let mut config = DirectConfig::new(
        format!("ws://127.0.0.1:{port}"),
        host.room.clone(),
        host.static_pub(),
        client_ed,
        client_x,
        None,
        false,
        PeerInfo::client("test-desktop"),
    );
    config.ping_interval = Duration::from_secs(15);
    config.pong_timeout = Duration::from_millis(500);
    let (event_tx, mut event_rx) = tokio::sync::mpsc::unbounded_channel();
    let (outgoing, task) = spawn_direct(
        1,
        config,
        Arc::new(SystemPlatform {
            dir: std::env::temp_dir(),
        }),
        move |event| {
            let _ = event_tx.send(event);
        },
    );

    let opened = tokio::time::timeout(Duration::from_secs(5), event_rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert!(matches!(opened, DirectEvent::Opened { .. }));

    for i in 0..80 {
        let _ = outgoing.send(DirectOutgoing::Envelope(Envelope::Message(ChatMessage {
            conv_id: "00000000-0000-4000-8000-000000000001".into(),
            message_id: format!("00000000-0000-4000-8000-{i:012}"),
            text: "x".repeat(500_000),
            attachments: None,
            reply_to: None,
        })));
    }

    let lost = tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(event) = event_rx.recv().await {
            if matches!(event, DirectEvent::Failed { .. }) {
                return true;
            }
        }
        false
    })
    .await;
    assert_eq!(lost, Ok(true));
    task.abort();
    server.abort();
}

#[test]
fn peer_info_client_does_not_advertise_direct_yet() {
    let peer = PeerInfo::client("test");
    assert!(!peer.capabilities.iter().any(|c| c == "direct"));
    assert!(peer.capabilities.iter().any(|c| c == "unversioned-wire"));
    assert_eq!(wire::signing_public(&[1; 32]).len(), 32);
}
