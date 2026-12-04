use std::io::{self, BufRead};
use yorozu_core::{
    frame::{unb64, Frame},
    platform::{Platform, SystemPlatform},
    wire::{pq::PqHandshake, sign},
};

pub fn run(host: &str, room: &str) {
    let host = unb64(host).unwrap().try_into().unwrap();
    let platform = SystemPlatform {
        dir: Default::default(),
    };
    let mut ed = [0; 32];
    let mut x = [0; 32];
    platform.random_bytes(&mut ed);
    platform.random_bytes(&mut x);
    let (handshake, init) = PqHandshake::new(
        &x,
        &ed,
        &host,
        room,
        platform.now_ms(),
        Some("conformance"),
        &platform,
    )
    .unwrap();
    let payload = init.encode();
    println!(
        "{}",
        serde_json::json!({"payload": payload, "sig": sign(&ed, &payload)})
    );
    let mut lines = io::stdin().lock().lines();
    let mut receive = || Frame::decode(&lines.next().unwrap().unwrap()).unwrap();
    let (mut session, _) = handshake.finish(&receive()).unwrap();
    for i in 0..100 {
        println!(
            "{}",
            session
                .seal(format!("device {i}").as_bytes())
                .unwrap()
                .encode()
        );
        assert_eq!(
            session.open(&receive()).unwrap(),
            format!("host {i}").as_bytes()
        );
    }
}
