use super::*;
use crate::pq_test_fixture::{bytes, fixture, VectorPlatform};
use crate::{platform::SystemPlatform, wire::ClientHandshake};
use serde_json::Value;
use std::{collections::HashSet, path::PathBuf};

fn init(v: &Value, room: &str) -> (PqHandshake, Frame) {
    PqHandshake::new(
        &bytes(v, "deviceStaticPrivate").try_into().unwrap(),
        &bytes(v, "deviceSigningSeed").try_into().unwrap(),
        &bytes(v, "hostStaticPublic").try_into().unwrap(),
        room,
        v["ts"].as_u64().unwrap(),
        None,
        &VectorPlatform::new(v),
    )
    .unwrap()
}

#[test]
fn shared_transcript_and_transport() {
    let v = fixture("pq-hybrid-kex.json");
    let (client, frame) = init(&v, v["room"].as_str().unwrap());
    let Frame::PqInit { message, .. } = &frame else {
        panic!()
    };
    assert_eq!(message, &bytes(&v, "message1"));
    assert_eq!(frame.bytes(), bytes(&v, "initFrame"));
    fn wipes_on_drop(_: &impl zeroize::ZeroizeOnDrop) {}
    wipes_on_drop(&client.dk);
    let response = Frame::from_bytes(&bytes(&v, "responseFrame")).unwrap();
    let (mut session, hash) = client.finish(&response).unwrap();
    assert_eq!(hash.as_slice(), bytes(&v, "handshakeHash"));
    assert_eq!(session.send.as_slice(), bytes(&v, "initiatorSendKey"));
    assert_eq!(session.recv.as_slice(), bytes(&v, "initiatorReceiveKey"));
    let plain = bytes(&v, "boxPlaintext");
    assert_eq!(
        session.seal(&plain).unwrap().bytes(),
        bytes(&v, "initiatorFirstBox")
    );
    let incoming = Frame::from_bytes(&bytes(&v, "responderFirstBox")).unwrap();
    assert_eq!(session.open(&incoming).unwrap(), plain);
}

#[test]
fn fresh_encapsulation_key_each_time() {
    let platform = SystemPlatform {
        dir: PathBuf::new(),
    };
    let host = super::super::static_public(&[1; 32]);
    let mut keys = HashSet::new();
    for _ in 0..100 {
        let (client, _) =
            PqHandshake::new(&[2; 32], &[3; 32], &host, "room", 1000, None, &platform).unwrap();
        assert!(keys.insert(client.dk.encapsulation_key().to_bytes()));
    }
}

#[test]
fn corrupted_or_cross_protocol_responses_fail_closed() {
    let v = fixture("pq-hybrid-kex.json");
    let room = v["room"].as_str().unwrap();
    let response = bytes(&v, "responseFrame");
    let mut damaged = response.clone();
    damaged[9 + 32] ^= 1;
    let error = |room: &str, bytes: &[u8]| {
        init(&v, room)
            .0
            .finish(&Frame::from_bytes(bytes).unwrap())
            .err()
    };
    assert_eq!(error(room, &damaged), Some(PqError::Authentication));
    let mut other_room = room.as_bytes().to_vec();
    other_room[0] ^= 1;
    assert_eq!(
        error(std::str::from_utf8(&other_room).unwrap(), &response),
        Some(PqError::Authentication)
    );

    let mut classical = ClientHandshake::with_ephemeral_for_testing(
        &bytes(&v, "deviceStaticPrivate").try_into().unwrap(),
        &bytes(&v, "deviceSigningSeed").try_into().unwrap(),
        &bytes(&v, "hostStaticPublic").try_into().unwrap(),
        room,
        v["ts"].as_u64().unwrap(),
        &bytes(&v, "initiatorEphemeralPrivate").try_into().unwrap(),
    )
    .unwrap();
    let prologue = format!("yorozu|{room}|{}", b64(bytes(&v, "deviceSigningPublic")));
    let host = bytes(&v, "hostStaticPrivate");
    let mut responder = snow::Builder::new("Noise_IK_25519_ChaChaPoly_SHA256".parse().unwrap())
        .local_private_key(&host)
        .unwrap()
        .prologue(prologue.as_bytes())
        .unwrap()
        .build_responder()
        .unwrap();
    let Frame::Init { message, .. } = &classical.frame else {
        panic!()
    };
    let mut buf = vec![0; 2048];
    responder.read_message(message, &mut buf).unwrap();
    let len = responder.write_message(&[0; 1120], &mut buf).unwrap();
    buf.truncate(len);
    let mut classic_response = Frame::Response {
        sid: classical.sid,
        message: buf,
    }
    .bytes();
    assert_eq!(error(room, &classic_response), Some(PqError::Response));
    classic_response[0] = 0x16;
    assert_eq!(
        error(room, &classic_response),
        Some(PqError::Authentication)
    );
    let mut disguised = response.clone();
    disguised[0] = 0x12;
    assert_eq!(error(room, &disguised), Some(PqError::Response));
    assert!(classical
        .finish(&Frame::from_bytes(&response).unwrap())
        .is_none());
    assert!(classical
        .finish(&Frame::from_bytes(&disguised).unwrap())
        .is_none());
}

#[test]
fn authenticated_response_requires_exact_confirmation() {
    let v = fixture("pq-hybrid-kex.json");
    let room = v["room"].as_str().unwrap();
    let (mut client, _) = init(&v, room);
    let mut response = bytes(&v, "message2");
    response.truncate(32 + 1088 + 16);
    let (re, ct) = response.split_first_chunk::<32>().unwrap();
    let public = PublicKey::from(*re);
    client.state.mix_hash(re);
    client.state.mix_dh(&client.ephemeral, &public).unwrap();
    client.state.mix_hash(ct);
    client.state.mix_key(&bytes(&v, "kemSharedSecret"));
    client.state.mix_dh(&client.device, &public).unwrap();
    response.extend(client.state.encrypt(br#"{"kex":"other"}"#).unwrap());
    let response = Frame::PqResponse {
        sid: client.sid,
        message: response,
    };
    assert_eq!(
        init(&v, room).0.finish(&response).err(),
        Some(PqError::Confirmation)
    );
}
