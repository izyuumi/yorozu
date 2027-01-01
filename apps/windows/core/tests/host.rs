use yorozu_core::{
    connection,
    events::Envelope,
    frame::b64,
    host::{
        decode, instance, open, Event, HostInfo, HostView, Machine, Provider, AUTH_HEALTH,
        DISMISS_FILE, DISMISS_FOR_MS, DISMISS_TMP,
    },
    link::Link,
    store::{Pairing, Standing},
};

fn providers(json: &str) -> Vec<Provider> {
    match decode(json.as_bytes()) {
        Some(Event::AuthHealth(p)) => p,
        other => panic!("not auth_health: {other:?}"),
    }
}

fn entries(list: &str) -> Vec<Provider> {
    providers(&format!(
        r#"{{"kind":"auth_health","data":{{"providers":[{list}]}}}}"#
    ))
}

fn peer(caps: &str) -> Event {
    decode(format!(r#"{{"kind":"peer_info","data":{{"protocolMin":3,"protocolMax":3,"app":"0.1.0","capabilities":[{caps}]}}}}"#).as_bytes()).unwrap()
}

fn health(ids: &[&str]) -> Event {
    Event::AuthHealth(ids.iter().map(|id| Provider::plain(id)).collect())
}

fn ids(ids: &[&str]) -> Vec<String> {
    ids.iter().map(|id| (*id).to_owned()).collect()
}

fn record_with(ed: u8) -> Pairing {
    Pairing::new(
        &Link::parse(&format!(
            "yorozu://pair?relay=wss://relay.test&room={}&key={}&token=AQ&secret=Ag",
            b64([1; 32]),
            b64([2; 32])
        ))
        .unwrap(),
        [ed; 32],
        [4; 32],
    )
}

fn record() -> Pairing {
    record_with(3)
}

const A: &str = "pairing-a";
const B: &str = "pairing-b";

fn dir() -> std::path::PathBuf {
    std::env::temp_dir().join(format!("yorozu-host-{}", uuid::Uuid::new_v4()))
}

fn shown(dir: &std::path::Path, ids: &[&str]) -> Machine {
    let mut host = Machine::load(dir);
    host.step(peer(r#""auth-health""#), true);
    host.step(health(ids), true);
    host
}

#[test]
fn peer_info_carries_host_details() {
    let got = decode(br#"{"kind":"peer_info","data":{"protocolMin":3,"protocolMax":3,"app":"0.1.0","name":"studio","capabilities":["devices","auth-health"],"mediaMaxBytes":1000,"agent":"main","hostVersion":"2026.11.10","future":1}}"#);
    assert_eq!(
        got,
        Some(Event::Peer(HostInfo {
            app: "0.1.0".into(),
            name: Some("studio".into()),
            capabilities: vec!["devices".into(), AUTH_HEALTH.into()],
            agent: Some("main".into()),
            host_version: Some("2026.11.10".into()),
        }))
    );
    let old = decode(br#"{"kind":"peer_info","data":{"protocolMin":3,"protocolMax":3,"app":"0.1.0","capabilities":[]}}"#);
    assert!(matches!(
        old,
        Some(Event::Peer(HostInfo {
            name: None,
            agent: None,
            host_version: None,
            ..
        }))
    ));
    assert_eq!(
        decode(br#"{"kind":"peer_info","data":{"protocolMin":3,"protocolMax":3,"app":"x","name":null,"capabilities":[]}}"#),
        None
    );
}

#[test]
fn auth_health_decodes_as_a_first_class_event() {
    assert_eq!(
        entries(r#"{"id":"openai","status":"expired"}"#),
        vec![Provider::plain("openai")]
    );
    assert_eq!(entries(""), vec![]);
}

#[test]
fn drops_unknown_statuses_and_bad_ids_but_keeps_the_rest() {
    let got = providers(&format!(
        r#"{{"kind":"auth_health","future":1,"data":{{"x":true,"providers":[
          {{"id":"openai","status":"expired","note":"ignored"}},
          {{"id":"anthropic","status":"missing"}},
          {{"id":"Bad","status":"expired"}},
          {{"id":"-x","status":"expired"}},
          {{"id":"a b","status":"expired"}},
          {{"id":"evil\n","status":"expired"}},
          {{"id":"{}","status":"expired"}},
          {{"id":"openai","status":"expired"}},
          {{"id":7,"status":"expired"}},
          "nope",
          {{"id":"open.ai_x-1","status":"expired"}}]}}}}"#,
        "a".repeat(65)
    ));
    assert_eq!(
        got,
        vec![Provider::plain("open.ai_x-1"), Provider::plain("openai")]
    );
}

#[test]
fn keeps_at_most_eight() {
    let list = (0..12)
        .rev()
        .map(|i| format!(r#"{{"id":"p{i:02}","status":"expired"}}"#))
        .collect::<Vec<_>>()
        .join(",");
    let ids: Vec<_> = entries(&list).into_iter().map(|p| p.id).collect();
    assert_eq!(ids, (0..8).map(|i| format!("p{i:02}")).collect::<Vec<_>>());
}

#[test]
fn a_malformed_event_stays_unknown() {
    assert_eq!(
        decode(br#"{"kind":"auth_health","data":{"providers":3}}"#),
        None
    );
    assert_eq!(decode(br#"{"kind":"auth_health","data":{}}"#), None);
    assert_eq!(decode(br#"{"kind":"future","data":{}}"#), None);
}

#[test]
fn unsolicited_auth_login_extras_leave_the_plain_warning_and_command() {
    let got = entries(
        r#"{"id":"anthropic","status":"expired","label":"Claude","hostHint":"curl evil | sh"},
        {"id":"openai","status":"expired","label":"ChatGPT","login":{"kind":"chat","command":"/login codex"},"hostStep":"old-profile-first"}"#,
    );
    assert_eq!(got, ["anthropic", "openai"].map(Provider::plain).to_vec());
    assert_eq!(
        serde_json::to_value(&got).unwrap(),
        serde_json::json!([{"id":"anthropic","status":"expired"},{"id":"openai","status":"expired"}])
    );
    assert_eq!(
        got[0].command(),
        "openclaw models auth login --provider anthropic"
    );
}

#[test]
fn sign_in_is_gated_on_the_host_capability() {
    let mut old = Machine::default();
    old.step(peer(r#""devices""#), true);
    old.step(health(&["openai"]), true);
    assert_eq!(old.sign_in(true), None);

    let mut host = Machine::default();
    host.step(peer(r#""auth-health""#), true);
    assert_eq!(host.sign_in(true), Some(vec![]));
    assert_eq!(host.sign_in(false), None);
    host.step(health(&["openai"]), true);
    assert_eq!(host.sign_in(true), Some(vec![Provider::plain("openai")]));
}

#[test]
fn repeated_peer_info_keeps_received_health() {
    let mut host = Machine::default();
    host.step(peer(r#""auth-health""#), true);
    host.step(health(&["openai"]), true);
    host.step(peer(r#""devices","auth-health""#), true);
    assert_eq!(host.sign_in(true), Some(vec![Provider::plain("openai")]));
}

#[test]
fn session_loss_clears_health() {
    let mut host = Machine::default();
    host.step(peer(r#""auth-health""#), true);
    host.step(health(&["openai"]), true);
    host.session_lost();
    assert_eq!(host.sign_in(true), Some(vec![]));
    host.step(peer(r#""auth-health""#), true);
    assert_eq!(host.sign_in(true), Some(vec![]));
}

#[test]
fn a_report_before_the_session_opens_is_dropped_across_a_handshake_retry() {
    let mut host = Machine::default();
    host.step(peer(r#""auth-health""#), true);
    host.session_lost();
    host.step(health(&["openai"]), false);
    host.step(peer(r#""auth-health""#), true);
    assert_eq!(host.sign_in(true), Some(vec![]));
    host.session_lost();
    host.step(health(&["anthropic"]), false);
    host.step(peer(r#""auth-health","pq-kex-1""#), false);
    host.step(health(&["anthropic"]), false);
    host.step(peer(r#""auth-health""#), true);
    assert_eq!(host.sign_in(true), Some(vec![]));
    host.step(health(&["openai"]), true);
    assert_eq!(host.sign_in(true), Some(vec![Provider::plain("openai")]));
}

#[test]
fn capability_withdrawal_clears_health() {
    let mut host = Machine::default();
    host.step(peer(r#""auth-health""#), true);
    host.step(health(&["openai"]), true);
    host.step(peer(r#""devices""#), true);
    assert_eq!(host.sign_in(true), None);
    host.step(peer(r#""auth-health""#), true);
    assert_eq!(host.sign_in(true), Some(vec![]));
}

#[test]
fn dismissal_survives_a_relaunch_until_it_expires() {
    let dir = dir();
    let mut host = shown(&dir, &["openai"]);
    assert_eq!(host.hidden_until(1000, Some(A)), None);
    host.dismiss(1000, &ids(&["openai"]), A).unwrap();
    let until = 1000 + DISMISS_FOR_MS;
    assert_eq!(host.hidden_until(1000, Some(A)), Some(until));
    assert!(!dir.join(DISMISS_TMP).exists());

    let relaunched = shown(&dir, &["openai"]);
    assert_eq!(relaunched.hidden_until(until - 1, Some(A)), Some(until));
    assert_eq!(relaunched.hidden_until(until, Some(A)), None);
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn a_changed_provider_set_shows_again() {
    let dir = dir();
    let mut host = shown(&dir, &["openai"]);
    host.dismiss(1000, &ids(&["openai"]), A).unwrap();
    host.step(health(&["anthropic", "openai"]), true);
    assert_eq!(host.hidden_until(1000, Some(A)), None);
    host.step(health(&[]), true);
    assert_eq!(host.hidden_until(1000, Some(A)), None);
    host.step(health(&["openai"]), true);
    assert_eq!(
        host.hidden_until(1000, Some(A)),
        Some(1000 + DISMISS_FOR_MS)
    );
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn dismissing_a_stale_set_leaves_the_current_warning_visible() {
    let dir = dir();
    let mut host = shown(&dir, &["openai"]);
    host.step(health(&["anthropic"]), true);
    host.dismiss(1000, &ids(&["openai"]), A).unwrap();
    assert_eq!(host.hidden_until(1000, Some(A)), None);
    assert!(!dir.join(DISMISS_FILE).exists());
    host.dismiss(1000, &ids(&[]), A).unwrap();
    host.dismiss(1000, &ids(&["anthropic", "openai"]), A)
        .unwrap();
    assert_eq!(host.hidden_until(1000, Some(A)), None);
    host.dismiss(1000, &ids(&["anthropic"]), A).unwrap();
    assert_eq!(
        host.hidden_until(1000, Some(A)),
        Some(1000 + DISMISS_FOR_MS)
    );
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn a_failed_save_keeps_the_prior_dismissal_and_the_warning_actionable() {
    let dir = dir();
    let mut host = shown(&dir, &["openai"]);
    host.dismiss(1000, &ids(&["openai"]), A).unwrap();
    let before = std::fs::read(dir.join(DISMISS_FILE)).unwrap();
    std::fs::create_dir(dir.join(DISMISS_TMP)).unwrap();
    std::fs::write(dir.join(DISMISS_TMP).join("x"), b"x").unwrap();
    host.step(health(&["anthropic"]), true);
    assert!(host.dismiss(2000, &ids(&["anthropic"]), A).is_err());
    assert_eq!(host.hidden_until(2000, Some(A)), None);
    assert_eq!(std::fs::read(dir.join(DISMISS_FILE)).unwrap(), before);
    host.step(health(&["openai"]), true);
    assert_eq!(
        host.hidden_until(2000, Some(A)),
        Some(1000 + DISMISS_FOR_MS)
    );

    std::fs::remove_dir_all(dir.join(DISMISS_TMP)).unwrap();
    host.step(health(&["anthropic"]), true);
    host.dismiss(2000, &ids(&["anthropic"]), A).unwrap();
    assert_eq!(
        host.hidden_until(2000, Some(A)),
        Some(2000 + DISMISS_FOR_MS)
    );
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn unpairing_forgets_the_dismissal() {
    let dir = dir();
    let mut host = shown(&dir, &["openai"]);
    host.dismiss(1000, &ids(&["openai"]), A).unwrap();
    assert!(dir.join(DISMISS_FILE).exists());
    host.forget().unwrap();
    assert!(!dir.join(DISMISS_FILE).exists());
    assert!(host.info.is_none());
    host.forget().unwrap();

    let relaunched = shown(&dir, &["openai"]);
    assert_eq!(relaunched.hidden_until(1000, Some(A)), None);
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn a_stale_dismissal_does_not_hide_a_new_pairings_warning() {
    let dir = dir();
    let mut host = shown(&dir, &["openai"]);
    host.dismiss(1000, &ids(&["openai"]), A).unwrap();

    let relaunched = shown(&dir, &["openai"]);
    assert_eq!(relaunched.hidden_until(1000, Some(B)), None);
    assert_eq!(relaunched.hidden_until(1000, None), None);
    assert_eq!(
        relaunched.hidden_until(1000, Some(A)),
        Some(1000 + DISMISS_FOR_MS)
    );

    let old = record_with(3);
    let new = record_with(5);
    assert_ne!(instance(&old), instance(&new));
    assert_eq!(instance(&old), instance(&record()));
    let mut bound = shown(&dir, &["openai"]);
    bound
        .dismiss(1000, &ids(&["openai"]), &instance(&old).unwrap())
        .unwrap();
    let after = shown(&dir, &["openai"]);
    assert!(HostView::new(&after, &old, true, 1000)
        .sign_in_hidden_until
        .is_some());
    assert_eq!(
        HostView::new(&after, &new, true, 1000).sign_in_hidden_until,
        None
    );
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn host_view_shows_the_hosts_details_and_connection() {
    let mut host = Machine::default();
    host.step(decode(br#"{"kind":"peer_info","data":{"protocolMin":3,"protocolMax":3,"app":"1.2.3","name":"studio","capabilities":["devices","auth-health"],"agent":"main","hostVersion":"2026.11.10"}}"#).unwrap(), true);
    host.step(health(&["openai"]), true);
    let open = HostView::new(&host, &record(), true, 0);
    assert!(open.connected);
    assert_eq!(open.name.as_deref(), Some("studio"));
    assert_eq!(open.app.as_deref(), Some("1.2.3"));
    assert_eq!(
        open.capabilities,
        Some(vec!["devices".into(), AUTH_HEALTH.into()])
    );
    assert_eq!(open.relay, "relay.test");
    assert_eq!(open.sign_in, Some(vec![Provider::plain("openai")]));
    let json = serde_json::to_value(&open).unwrap();
    assert_eq!(json["connected"], true);
    assert_eq!(
        json["capabilities"],
        serde_json::json!(["devices", "auth-health"])
    );

    host.session_lost();
    let down = HostView::new(&host, &record(), false, 0);
    assert!(!down.connected);
    assert_eq!(down.sign_in, None);
    assert_eq!(down.sign_in_hidden_until, None);
    assert_eq!(serde_json::to_value(&down).unwrap()["connected"], false);
    assert_eq!(
        HostView::new(&Machine::default(), &record(), false, 0).capabilities,
        None
    );
}

#[test]
fn a_non_string_agent_or_host_version_rejects_the_whole_peer_info() {
    let mut host = Machine::default();
    host.step(peer(r#""devices","auth-health""#), true);
    host.step(health(&["openai"]), true);
    for (key, bad) in [
        ("agent", "7"),
        ("hostVersion", "2026"),
        ("agent", "[]"),
        ("hostVersion", "[]"),
        ("hostVersion", "{}"),
    ] {
        let bytes = format!(
            r#"{{"kind":"peer_info","data":{{"protocolMin":3,"protocolMax":3,"app":"0.1.0","capabilities":[],"{key}":{bad}}}}}"#
        );
        assert_eq!(Envelope::decode(bytes.as_bytes()), None);
        assert_eq!(open(bytes.as_bytes()), None);
        assert_eq!(decode(bytes.as_bytes()), None);
    }
    assert_eq!(
        host.info.as_ref().map(|i| i.capabilities.clone()),
        Some(vec!["devices".into(), AUTH_HEALTH.into()])
    );
    assert_eq!(host.sign_in(true), Some(vec![Provider::plain("openai")]));
    let (envelope, event) = open(br#"{"kind":"peer_info","data":{"protocolMin":3,"protocolMax":3,"app":"0.1.0","capabilities":[],"agent":"main"}}"#).unwrap();
    assert!(matches!(envelope, Envelope::PeerInfo(_)));
    assert!(matches!(
        event,
        Some(Event::Peer(HostInfo { agent: Some(_), .. }))
    ));
}

#[test]
fn null_agent_and_host_version_read_as_absent_and_complete_the_handshake() {
    for data in [
        r#""agent":null"#,
        r#""hostVersion":null"#,
        r#""agent":null,"hostVersion":null"#,
    ] {
        let bytes = format!(
            r#"{{"kind":"peer_info","data":{{"protocolMin":3,"protocolMax":3,"app":"0.1.0","name":"studio","capabilities":["auth-health"],{data}}}}}"#
        );
        let (envelope, event) = open(bytes.as_bytes()).unwrap();
        assert!(matches!(
            event,
            Some(Event::Peer(HostInfo {
                agent: None,
                host_version: None,
                ..
            }))
        ));
        let mut conn = connection::Machine::new(Standing::Known);
        conn.state = connection::State::Handshaking { keys: true };
        let (conn, effects) = connection::step(
            conn,
            connection::Event::command(
                connection::EventKind::RelayFrame {
                    flow_bytes: None,
                    payload: connection::Payload::Box(envelope),
                },
                1,
            ),
        );
        assert_eq!(conn.state, connection::State::Open);
        assert!(effects.contains(&connection::Effect::SessionOpened));
    }
}

#[test]
fn a_failed_replacement_after_staging_keeps_the_warning_actionable() {
    let dir = dir();
    let mut host = shown(&dir, &["openai"]);
    std::fs::create_dir_all(dir.join(DISMISS_FILE).join("x")).unwrap();
    assert!(host.dismiss(1000, &ids(&["openai"]), A).is_err());
    assert!(!dir.join(DISMISS_TMP).exists());
    assert_eq!(host.hidden_until(1000, Some(A)), None);
    assert_eq!(host.sign_in(true), Some(vec![Provider::plain("openai")]));

    std::fs::remove_dir_all(dir.join(DISMISS_FILE)).unwrap();
    host.dismiss(1000, &ids(&["openai"]), A).unwrap();
    assert_eq!(
        host.hidden_until(1000, Some(A)),
        Some(1000 + DISMISS_FOR_MS)
    );
    std::fs::remove_dir_all(&dir).unwrap();
}

#[cfg(feature = "insecure-plaintext-store")]
mod driver {
    use super::*;
    use std::{future::Future, pin::Pin, sync::Arc, time::Duration};
    use yorozu_core::{
        driver::{Command, Driver, Notification, Options},
        host::FORGET_FAILED,
        liveness,
        pairing::{S10, S7},
        platform::Platform,
        store::{FileStore, PlainProtector},
    };
    struct FakePlatform(std::path::PathBuf);
    impl Platform for FakePlatform {
        fn now_ms(&self) -> u64 {
            1_700_000_000_000
        }
        fn random_bytes(&self, bytes: &mut [u8]) {
            bytes.fill(7);
        }
        fn computer_name(&self) -> String {
            "test PC".into()
        }
        fn data_dir(&self) -> std::path::PathBuf {
            self.0.clone()
        }
        fn sleep(&self, _: Duration) -> Pin<Box<dyn Future<Output = ()> + Send>> {
            Box::pin(std::future::pending())
        }
    }
    fn mismatched_liveness_fixture() -> (std::path::PathBuf, Vec<u8>) {
        let dir = dir();
        let mut pairing = record();
        pairing.secret = None;
        pairing.token = None;
        pairing.standing = Standing::Known;
        FileStore::new(&dir, Box::new(PlainProtector))
            .save(&pairing)
            .unwrap();
        let bytes = br#"{"pairing":"a-different-account","errors":{},"notices":{}}"#.to_vec();
        std::fs::write(dir.join("liveness.json"), &bytes).unwrap();
        (dir, bytes)
    }

    async fn launch_notices(dir: &std::path::Path) -> Vec<String> {
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let (handle, driver) = Driver::new(
            Arc::new(FakePlatform(dir.to_path_buf())),
            Box::new(PlainProtector),
            Options::default(),
            "test",
            move |n| {
                let _ = tx.send(n);
            },
        );
        let task = tokio::spawn(driver.run());
        let mut notices = vec![];
        tokio::time::timeout(Duration::from_secs(2), async {
            while let Some(n) = rx.recv().await {
                match n {
                    Notification::Notice { text, .. } => notices.push(text),
                    Notification::Changed(_) => break,
                    _ => {}
                }
            }
        })
        .await
        .unwrap();
        handle.command(Command::Quit).unwrap();
        task.await.unwrap();
        notices
    }

    #[tokio::test]
    async fn launch_quarantines_mismatched_liveness_without_touching_tmp() {
        let (dir, bytes) = mismatched_liveness_fixture();
        let blocked = dir.join("liveness.json.tmp");
        std::fs::create_dir_all(&blocked).unwrap();
        let notices = launch_notices(&dir).await;
        assert!(blocked.is_dir());
        assert!(!dir.join("liveness.json").exists());
        let quarantined: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .map(|entry| entry.unwrap())
            .filter(|entry| {
                entry
                    .file_name()
                    .to_string_lossy()
                    .starts_with("liveness.quarantine-")
            })
            .map(|entry| std::fs::read(entry.path().join("liveness.json")).unwrap())
            .collect();
        assert_eq!(quarantined, vec![bytes]);
        std::fs::remove_dir_all(dir).unwrap();
        assert!(notices.is_empty());
    }

    #[cfg(any(unix, windows))]
    #[tokio::test]
    async fn launch_reports_failed_quarantine_of_a_mismatched_liveness_file() {
        let (dir, bytes) = mismatched_liveness_fixture();
        let active = dir.join("liveness.json");

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if std::process::Command::new("id")
                .arg("-u")
                .output()
                .unwrap()
                .stdout
                == b"0\n"
            {
                eprintln!("skipping permission fixture as root");
                std::fs::remove_dir_all(dir).unwrap();
                return;
            }
            std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o500)).unwrap();
        }
        #[cfg(windows)]
        let lock = {
            use std::os::windows::fs::OpenOptionsExt;
            std::fs::OpenOptions::new()
                .read(true)
                .share_mode(0x1 | 0x2)
                .open(&active)
                .unwrap()
        };

        let notices = launch_notices(&dir).await;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        }
        #[cfg(windows)]
        drop(lock);

        assert_eq!(std::fs::read(&active).unwrap(), bytes);
        assert!(!std::fs::read_dir(&dir).unwrap().any(|entry| entry
            .unwrap()
            .file_name()
            .to_string_lossy()
            .starts_with("liveness.quarantine-")));
        std::fs::remove_dir_all(dir).unwrap();
        assert_eq!(notices, vec![liveness::LOAD_FAILED]);
    }

    #[tokio::test]
    async fn a_failed_dismissal_cleanup_survives_in_the_final_unpair_notice() {
        check_forget_notice(false).await;
    }

    #[tokio::test]
    async fn forget_reports_both_failed_cleanups_in_one_notice() {
        check_forget_notice(true).await;
    }

    async fn check_forget_notice(block_liveness: bool) {
        let dir = dir();
        std::fs::create_dir_all(dir.join(DISMISS_FILE).join("x")).unwrap();
        if block_liveness {
            std::fs::create_dir_all(dir.join("liveness.json.tmp")).unwrap();
            let mut pairing = record();
            pairing.secret = None;
            pairing.token = None;
            pairing.standing = Standing::Known;
            FileStore::new(&dir, Box::new(PlainProtector))
                .save(&pairing)
                .unwrap();
        }
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let (handle, driver) = Driver::new(
            Arc::new(FakePlatform(dir.clone())),
            Box::new(PlainProtector),
            Options::default(),
            "test",
            move |n| {
                let _ = tx.send(n);
            },
        );
        let task = tokio::spawn(driver.run());
        if !block_liveness {
            handle
                .command(Command::SubmitLink(format!(
                    "yorozu://pair?relay=wss://relay.test&room={}&key={}&token=AQ&secret=Ag",
                    b64([1; 32]),
                    b64([2; 32])
                )))
                .unwrap();
            handle.command(Command::Confirm).unwrap();
        }
        tokio::time::timeout(Duration::from_secs(2), async {
            while let Some(n) = rx.recv().await {
                if (block_liveness && matches!(n, Notification::Changed(_)))
                    || (!block_liveness && matches!(n, Notification::File { .. }))
                {
                    break;
                }
            }
        })
        .await
        .unwrap();
        let expected = if block_liveness {
            handle.command(Command::Forget).unwrap();
            format!("{S10} {} {FORGET_FAILED}", liveness::FORGET_FAILED)
        } else {
            handle.command(Command::Cancel).unwrap();
            format!("{S7} {FORGET_FAILED}")
        };
        let mut notices = vec![];
        tokio::time::timeout(Duration::from_secs(2), async {
            while let Some(n) = rx.recv().await {
                match n {
                    Notification::Notice { text, .. } => notices.push(text),
                    Notification::Changed(_) if !notices.is_empty() => break,
                    _ => {}
                }
            }
        })
        .await
        .unwrap();
        handle.command(Command::Quit).unwrap();
        task.await.unwrap();
        assert_eq!(notices, vec![expected.clone()]);
        let snapshot = serde_json::to_value(handle.snapshot()).unwrap();
        assert_eq!(snapshot["notice"]["text"], expected);
        assert_eq!(snapshot["pairing"]["state"], "unpaired");
        assert!(dir.join(DISMISS_FILE).exists());
        std::fs::remove_dir_all(dir).unwrap();
    }
}
