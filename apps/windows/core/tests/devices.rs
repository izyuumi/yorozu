use serde_json::{json, Value};
use yorozu_core::{
    devices::{DeviceList, DevicePatch, Effect, Event, Machine, PairInvite},
    events::Envelope,
};

fn fixture(name: &str) -> Value {
    let all: Value = serde_json::from_str(include_str!("fixtures/devices.json")).unwrap();
    all[name].clone()
}

fn decode(name: &str) -> Envelope {
    Envelope::decode(&serde_json::to_vec(&fixture(name)).unwrap()).unwrap()
}

fn capable() -> Machine {
    let mut m = Machine::default();
    m.step(Event::Peer(vec!["devices".into(), "invite".into()]), true);
    m
}

#[test]
fn device_list_keeps_valid_rows_in_order() {
    let Envelope::DeviceList(list) = decode("deviceList") else {
        panic!("not a device list")
    };
    let devices = list.devices.unwrap();
    assert_eq!(devices.len(), 2);
    assert_eq!(devices[0].name.as_deref(), Some("iPhone"));
    assert!(devices[0].push && !devices[0].current);
    assert_eq!(devices[1].name, None);
    assert!(devices[1].current && !devices[1].push);
    assert_eq!(devices[1].paired_at, 1764547200000);
    assert_eq!(list.error, None);
    let Envelope::DeviceList(error) = decode("deviceListError") else {
        panic!("not a device list")
    };
    assert_eq!(error.devices, None);
    assert_eq!(error.error.as_deref(), Some("unknown device"));
}

#[test]
fn pair_invite_decodes_answer_error_and_browser_target() {
    let Envelope::PairInvite(invite) = decode("pairInvite") else {
        panic!("not an invite")
    };
    assert_eq!(
        invite.web_link.as_deref(),
        Some("https://example.invalid/pair#v=3")
    );
    assert_eq!(invite.fingerprint.as_deref(), Some("AAAA BBBB CCCC DDDD"));
    assert_eq!(invite.expires_at, Some(1764461400000));
    let Envelope::PairInvite(browser) = decode("pairInviteBrowser") else {
        panic!("not an invite")
    };
    assert_eq!(browser.target.as_deref(), Some("browser"));
    assert!(
        Envelope::decode(br#"{"kind":"pair_invite","data":{"expiresAt":9007199254740992}}"#)
            .is_none()
    );
    assert!(Envelope::decode(br#"{"kind":"device_patch","data":{"id":""}}"#).is_none());
    assert!(Envelope::decode(br#"{"kind":"device_list","data":{"devices":3}}"#).is_none());
}

#[test]
fn requests_and_patches_encode_like_the_contract() {
    for (envelope, want) in [
        (
            Envelope::DeviceList(DeviceList::default()),
            fixture("deviceListRequest"),
        ),
        (
            Envelope::PairInvite(PairInvite::default()),
            fixture("pairInviteRequest"),
        ),
        (
            Envelope::DevicePatch(DevicePatch {
                id: "A".into(),
                push: Some(false),
                removed: None,
            }),
            json!({"kind":"device_patch","data":{"id":"A","push":false}}),
        ),
        (
            Envelope::DevicePatch(DevicePatch {
                id: "A".into(),
                push: None,
                removed: Some(true),
            }),
            json!({"kind":"device_patch","data":{"id":"A","removed":true}}),
        ),
    ] {
        assert_eq!(serde_json::to_value(&envelope).unwrap(), want);
        assert_eq!(
            Envelope::decode(&serde_json::to_vec(&want).unwrap()),
            Some(envelope)
        );
    }
}

#[test]
fn old_hosts_without_the_capabilities_get_no_requests() {
    let mut m = Machine::default();
    m.step(Event::Peer(vec!["unversioned-wire".into()]), true);
    assert!(!m.available() && !m.invite_available());
    assert!(m.step(Event::Refresh, true).is_empty());
    assert!(m.step(Event::RequestInvite, true).is_empty());
    let push = Event::SetPush {
        id: "A".into(),
        push: true,
    };
    assert!(m.step(push, true).is_empty());
    assert_eq!(m.step(Event::RevokeSelf, true), vec![Effect::Forget]);
    let view = m.view(true);
    assert!(!view.available && !view.invite_available && view.devices.is_none());
}

#[test]
fn list_answers_requests_and_removal_rules() {
    let mut m = capable();
    assert!(m.step(Event::Refresh, false).is_empty());
    assert_eq!(
        m.step(Event::Refresh, true),
        vec![Effect::Send(Envelope::DeviceList(DeviceList::default()))]
    );
    assert!(m
        .step(Event::Answer(decode("deviceListRequest")), true)
        .is_empty());
    assert_eq!(
        m.step(Event::Answer(decode("deviceList")), true),
        vec![Effect::Changed]
    );
    let current = m.current().unwrap().id.clone();
    let other = m.devices.as_ref().unwrap()[0].id.clone();
    assert!(m.step(Event::Remove(current.clone()), true).is_empty());
    assert!(m.step(Event::Remove("missing".into()), true).is_empty());
    let remove = Envelope::DevicePatch(DevicePatch {
        id: other.clone(),
        push: None,
        removed: Some(true),
    });
    assert_eq!(
        m.step(Event::Remove(other), true),
        vec![Effect::Send(remove)]
    );
    assert!(m.step(Event::Remove("x".repeat(65)), true).is_empty());
    m.step(Event::Answer(decode("deviceListError")), true);
    assert_eq!(m.error.as_deref(), Some("unknown device"));
    assert_eq!(m.devices.as_ref().unwrap().len(), 2);
    let revoke = Envelope::DevicePatch(DevicePatch {
        id: current,
        push: None,
        removed: Some(true),
    });
    let effects = m.step(Event::RevokeSelf, true);
    assert_eq!(effects, vec![Effect::Send(revoke), Effect::Forget]);
    assert_eq!(m.step(Event::RevokeSelf, false), vec![Effect::Forget]);
}

#[test]
fn invite_answers_replace_the_pending_code_and_ignore_browser_ones() {
    let mut m = capable();
    assert!(m.step(Event::RequestInvite, false).is_empty());
    let request = Effect::Send(Envelope::PairInvite(PairInvite::default()));
    let effects = m.step(Event::RequestInvite, true);
    assert_eq!(effects, vec![Effect::Changed, request]);
    assert!(m
        .step(Event::Answer(decode("pairInviteRequest")), true)
        .is_empty());
    assert!(m
        .step(Event::Answer(decode("pairInviteBrowser")), true)
        .is_empty());
    assert!(m.invite.is_none());
    m.step(Event::Answer(decode("pairInvite")), true);
    let view = serde_json::to_value(m.view(true)).unwrap();
    assert_eq!(
        view["invite"]["webLink"],
        "https://example.invalid/pair#v=3"
    );
    assert_eq!(view["invite"]["expiresAt"], 1764461400000i64);
    assert_eq!(view["inviteAvailable"], true);
    m.step(Event::Answer(decode("pairInviteError")), true);
    assert_eq!(
        m.invite.as_ref().unwrap().error.as_deref(),
        Some("relay unreachable")
    );
    assert!(m.invite.as_ref().unwrap().link.is_none());
}
