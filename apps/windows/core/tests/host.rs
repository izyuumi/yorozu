use yorozu_core::host::{decode, Event, HostInfo, Login, Machine, Provider, AUTH_HEALTH};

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
fn login_fields_decode_and_bad_ones_drop() {
    assert_eq!(
        entries(
            r#"{"id":"anthropic","status":"expired","label":"Claude","hostHint":"openclaw models auth login --provider anthropic"},
            {"id":"openai","status":"expired","label":"ChatGPT","login":{"kind":"chat","command":"/login codex"},"hostStep":"old-profile-first"}"#
        ),
        vec![
            Provider {
                label: Some("Claude".into()),
                host_hint: Some("openclaw models auth login --provider anthropic".into()),
                ..Provider::plain("anthropic")
            },
            Provider {
                label: Some("ChatGPT".into()),
                login: Some(Login {
                    kind: "chat".into(),
                    command: "/login codex".into()
                }),
                host_step: Some("old-profile-first".into()),
                ..Provider::plain("openai")
            },
        ]
    );
    let got = entries(&format!(
        r#"{{"id":"a","status":"expired","login":{{"kind":"browser","command":"/login codex"}},"hostStep":"someday","future":{{"x":1}}}},
        {{"id":"b","status":"expired","login":{{"kind":"chat"}},"label":7,"hostHint":["x"]}},
        {{"id":"c","status":"expired","login":{{"kind":"chat","command":"/login codex\nrm -rf"}},"label":"Chat\nGPT","hostHint":"x\ny"}},
        {{"id":"d","status":"expired","login":"chat","label":"","hostHint":"{}"}}"#,
        "x".repeat(300)
    ));
    assert_eq!(got, ["a", "b", "c", "d"].map(Provider::plain).to_vec());
    assert_eq!(
        Provider::plain("openai-codex").command(),
        "openclaw models auth login --provider openai-codex"
    );
}

#[test]
fn sign_in_is_gated_on_the_host_capability_and_cleared_per_session() {
    let peer = |caps: &str| {
        decode(format!(r#"{{"kind":"peer_info","data":{{"protocolMin":3,"protocolMax":3,"app":"0.1.0","capabilities":[{caps}]}}}}"#).as_bytes()).unwrap()
    };
    let health = || {
        decode(
            br#"{"kind":"auth_health","data":{"providers":[{"id":"openai","status":"expired"}]}}"#,
        )
        .unwrap()
    };
    let mut old = Machine::default();
    old.step(peer(r#""devices""#));
    old.step(health());
    assert_eq!(old.sign_in(true), None);

    let mut host = Machine::default();
    host.step(peer(r#""auth-health""#));
    assert_eq!(host.sign_in(true), Some(vec![]));
    assert_eq!(host.sign_in(false), None);
    host.step(health());
    assert_eq!(host.sign_in(true), Some(vec![Provider::plain("openai")]));
    host.session_lost();
    assert_eq!(host.sign_in(true), Some(vec![]));
    host.step(health());
    host.step(peer(r#""auth-health""#));
    assert_eq!(host.sign_in(true), Some(vec![]));
    assert!(host.info.is_some());
}
