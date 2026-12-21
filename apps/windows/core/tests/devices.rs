use serde_json::{json, Value};
use yorozu_core::{
    devices::{
        DeviceList, DevicePatch, Effect, Event, Machine, PairInvite, Revoke, RevokeView,
        FAILED_INVITE, FAILED_LIST, INCOMPLETE_INVITE, INVITE_WAIT, LOST_INVITE, REVOKE_WAIT,
        SILENT_INVITE,
    },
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
                name: None,
                id: "A".into(),
                push: Some(false),
                removed: None,
            }),
            json!({"kind":"device_patch","data":{"id":"A","push":false}}),
        ),
        (
            Envelope::DevicePatch(DevicePatch {
                name: None,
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
    assert!(m.step(Event::RequestInvite(1), true).is_empty());
    let push = Event::SetPush {
        id: "A".into(),
        push: true,
    };
    assert!(m.step(push, true).is_empty());
    assert_eq!(m.step(Event::RevokeSelf(1), true), vec![Effect::Changed]);
    assert_eq!(m.revoke, Some(Revoke::Failed));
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
        name: None,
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
        name: None,
        id: current,
        push: None,
        removed: Some(true),
    });
    let effects = m.step(Event::RevokeSelf(1), true);
    assert_eq!(
        effects,
        vec![
            Effect::Changed,
            Effect::Send(revoke),
            Effect::After(REVOKE_WAIT, Event::RevokeTimeout(1))
        ]
    );
    assert!(m.revoking());
    assert!(m.step(Event::RevokeSelf(2), true).is_empty());
}

#[test]
fn revoking_this_device_keeps_local_state_until_the_host_confirms() {
    let mut m = capable();
    m.step(Event::Answer(decode("deviceList")), true);
    assert_eq!(m.step(Event::RevokeSelf(1), false), vec![Effect::Changed]);
    assert_eq!(m.revoke, Some(Revoke::Failed));
    assert!(m.devices.is_some());

    m.step(Event::RevokeSelf(2), true);
    assert_eq!(m.step(Event::Lost, false), vec![Effect::Changed]);
    assert_eq!(m.view(false).revoke, Some(RevokeView::Failed));
    assert!(m.step(Event::RevokeTimeout(2), false).is_empty());

    m.step(Event::RevokeSelf(3), true);
    assert_eq!(m.view(true).revoke, Some(RevokeView::Pending));
    assert!(m.step(Event::RevokeTimeout(2), true).is_empty());
    assert!(m.revoking());
    assert_eq!(m.step(Event::RevokeTimeout(3), true), vec![Effect::Changed]);
    assert_eq!(m.revoke, Some(Revoke::Failed));
    assert!(m.devices.is_some());
}

#[test]
fn a_stale_revoke_completion_leaves_a_replacement_pairing_alone() {
    let mut m = capable();
    m.step(Event::Answer(decode("deviceList")), true);
    m.step(Event::RevokeSelf(1), true);
    let mut replacement = capable();
    replacement.step(Event::Answer(decode("deviceList")), true);
    assert!(replacement.step(Event::RevokeTimeout(1), true).is_empty());
    assert_eq!(replacement.revoke, None);
    replacement.step(Event::RevokeSelf(2), true);
    assert!(replacement.step(Event::RevokeTimeout(1), true).is_empty());
    assert!(replacement.revoking());
}

#[test]
fn an_invite_interrupted_by_a_disconnect_becomes_a_retryable_error() {
    let mut m = capable();
    m.step(Event::RequestInvite(1), true);
    assert!(m.view(true).invite_pending);
    assert_eq!(m.step(Event::Lost, false), vec![Effect::Changed]);
    let view = m.view(false);
    assert!(!view.invite_pending);
    assert_eq!(view.invite.unwrap().error.as_deref(), Some(LOST_INVITE));
    assert!(m.step(Event::Lost, false).is_empty());
    m.step(Event::RequestInvite(2), true);
    m.step(Event::Answer(decode("pairInvite")), true);
    assert!(m.invite_wait.is_none());
    assert!(m.step(Event::Lost, false).is_empty());
    assert!(m.invite.as_ref().unwrap().web_link.is_some());
}

fn request(generation: u64) -> Vec<Effect> {
    vec![
        Effect::Changed,
        Effect::Send(Envelope::PairInvite(PairInvite::default())),
        Effect::After(INVITE_WAIT, Event::InviteTimeout(generation)),
    ]
}

#[test]
fn reopening_add_a_device_before_the_answer_mints_one_code() {
    let mut m = capable();
    assert_eq!(m.step(Event::RequestInvite(1), true), request(1));
    assert_eq!(m.step(Event::RequestInvite(2), true), vec![Effect::Changed]);
    assert_eq!(m.step(Event::RequestInvite(3), true), vec![Effect::Changed]);
    assert_eq!(m.view(true).invite_asked, 3);
    assert_eq!(m.invite_wait, Some(1));
    assert!(m.step(Event::InviteTimeout(2), true).is_empty());
    m.step(Event::Answer(decode("pairInvite")), true);
    assert!(m
        .step(Event::Answer(decode("pairInviteError")), true)
        .is_empty());
    let invite = m.invite.as_ref().unwrap();
    assert!(invite.web_link.is_some() && invite.error.is_none());
    assert!(m.step(Event::InviteTimeout(1), true).is_empty());
    assert_eq!(m.step(Event::RequestInvite(4), true), request(4));
}

#[test]
fn a_held_invite_answer_released_after_reconnect_still_shows_its_code() {
    let mut m = capable();
    m.step(Event::RequestInvite(1), true);
    m.step(Event::Lost, false);
    assert_eq!(
        m.invite.as_ref().unwrap().error.as_deref(),
        Some(LOST_INVITE)
    );
    assert_eq!(
        m.step(Event::Answer(decode("pairInvite")), true),
        vec![Effect::Changed]
    );
    let invite = m.invite.as_ref().unwrap();
    assert!(invite.web_link.is_some() && invite.error.is_none());
    assert!(m.step(Event::InviteTimeout(1), true).is_empty());
}

#[test]
fn an_older_error_does_not_end_a_retried_invite() {
    let mut m = capable();
    m.step(Event::RequestInvite(1), true);
    m.step(Event::Lost, false);
    assert_eq!(m.step(Event::RequestInvite(2), true), request(2));
    assert!(m
        .step(Event::Answer(decode("pairInviteError")), true)
        .is_empty());
    assert!(m.view(true).invite_pending);
    assert_eq!(
        m.step(Event::Answer(decode("pairInvite")), true),
        vec![Effect::Changed]
    );
    assert!(m.invite.as_ref().unwrap().web_link.is_some());
    assert!(!m.view(true).invite_pending);
}

#[test]
fn a_valid_code_recovers_after_an_older_error_was_shown() {
    let mut m = capable();
    m.step(Event::RequestInvite(1), true);
    m.step(Event::InviteTimeout(1), true);
    m.step(Event::RequestInvite(2), true);
    m.step(Event::Answer(decode("pairInviteError")), true);
    assert_eq!(
        m.invite.as_ref().unwrap().error.as_deref(),
        Some("relay unreachable")
    );
    m.step(Event::Answer(decode("pairInvite")), true);
    let invite = m.invite.as_ref().unwrap();
    assert!(invite.web_link.is_some() && invite.error.is_none());
}

#[test]
fn a_missing_invite_answer_on_a_live_connection_times_out_and_can_be_retried() {
    let mut m = capable();
    assert_eq!(m.step(Event::RequestInvite(1), true), request(1));
    assert_eq!(m.step(Event::InviteTimeout(1), true), vec![Effect::Changed]);
    let view = m.view(true);
    assert!(!view.invite_pending);
    assert_eq!(view.invite.unwrap().error.as_deref(), Some(SILENT_INVITE));
    assert!(m.step(Event::InviteTimeout(1), true).is_empty());
    assert_eq!(m.step(Event::RequestInvite(2), true), request(2));
    m.step(Event::Answer(decode("pairInviteError")), true);
    assert_eq!(
        m.invite.as_ref().unwrap().error.as_deref(),
        Some("relay unreachable")
    );
}

#[test]
fn removing_another_device_across_a_disconnect_is_reported_and_retryable() {
    let mut m = capable();
    m.step(Event::Answer(decode("deviceList")), true);
    let other = m.devices.as_ref().unwrap()[0].id.clone();
    let remove = Effect::Send(Envelope::DevicePatch(DevicePatch {
        name: None,
        id: other.clone(),
        push: None,
        removed: Some(true),
    }));

    assert_eq!(
        m.step(Event::Remove(other.clone()), false),
        vec![Effect::Changed]
    );
    assert_eq!(m.view(false).unconfirmed, vec![other.clone()]);

    m.step(Event::Answer(decode("deviceList")), true);
    assert_eq!(m.unconfirmed, vec![other.clone()]);
    assert_eq!(
        m.step(Event::Remove(other.clone()), true),
        vec![remove.clone()]
    );
    assert_eq!(m.unconfirmed, vec![other.clone()]);
    m.step(Event::Answer(decode("deviceListError")), true);
    assert_eq!(m.unconfirmed, vec![other.clone()]);
    m.step(Event::Answer(decode("deviceList")), true);
    assert_eq!(m.view(true).unconfirmed, vec![other.clone()]);
    assert!(m.step(Event::Lost, false).is_empty());
    assert_eq!(m.unconfirmed, vec![other.clone()]);

    m.step(Event::Answer(decode("deviceList")), true);
    assert_eq!(m.step(Event::Remove(other.clone()), true), vec![remove]);
    let Envelope::DeviceList(mut list) = decode("deviceList") else {
        panic!("not a device list")
    };
    list.devices.as_mut().unwrap().retain(|d| d.id != other);
    m.step(Event::Answer(Envelope::DeviceList(list)), true);
    assert!(m.removing.is_empty());
    assert!(m.step(Event::Lost, false).is_empty());
    assert!(m.view(false).unconfirmed.is_empty());
}

#[test]
fn unconfirmed_removals_are_tracked_per_device_until_a_roster_confirms() {
    let Envelope::DeviceList(mut list) = decode("deviceList") else {
        panic!("not a device list")
    };
    let mut third = list.devices.as_ref().unwrap()[0].clone();
    third.id = "D".repeat(43);
    list.devices.as_mut().unwrap().push(third);
    let roster = |keep: &dyn Fn(&str) -> bool| {
        let mut l = list.clone();
        l.devices.as_mut().unwrap().retain(|d| keep(&d.id));
        Event::Answer(Envelope::DeviceList(l))
    };
    let mut m = capable();
    m.step(roster(&|_| true), true);
    let a = "A".repeat(43);
    let b = "D".repeat(43);

    m.step(Event::Remove(a.clone()), false);
    m.step(roster(&|_| true), true);
    m.step(Event::Remove(b.clone()), true);
    assert_eq!(m.unconfirmed, vec![a.clone()]);
    assert_eq!(m.removing, vec![a.clone(), b.clone()]);

    m.step(Event::Answer(decode("deviceListError")), true);
    assert_eq!(m.unconfirmed, vec![a.clone()]);
    assert_eq!(m.removing.len(), 2);

    m.step(Event::Lost, false);
    assert_eq!(m.unconfirmed, vec![a.clone(), b.clone()]);

    m.step(roster(&|id| id != b), true);
    assert_eq!(m.view(true).unconfirmed, vec![a.clone()]);
    m.step(Event::Answer(decode("deviceListError")), true);
    assert_eq!(m.view(true).unconfirmed, vec![a.clone()]);
    m.step(roster(&|id| id != a && id != b), true);
    assert!(m.view(true).unconfirmed.is_empty() && m.removing.is_empty());
}

#[test]
fn every_list_answer_counts_including_errors() {
    let mut m = capable();
    m.step(Event::Answer(decode("deviceListError")), true);
    m.step(Event::Answer(decode("deviceListRequest")), true);
    let view = m.view(true);
    assert_eq!((view.roster, view.answered), (0, 1));
    m.step(Event::Answer(decode("deviceList")), true);
    let view = m.view(true);
    assert_eq!((view.roster, view.answered, view.error), (1, 2, None));
}

#[test]
fn roster_counts_fresh_lists_and_probe_events_hide_invite_links() {
    let mut m = capable();
    assert_eq!(m.view(true).roster, 0);
    m.step(Event::Answer(decode("deviceList")), true);
    m.step(Event::Answer(decode("deviceListError")), true);
    assert_eq!(m.view(true).roster, 1);
    m.step(Event::Answer(decode("deviceList")), true);
    assert_eq!(m.view(true).roster, 2);
    m.step(Event::RequestInvite(1), true);
    m.step(Event::Answer(decode("pairInvite")), true);
    let event = m.redacted();
    let text = event.to_string();
    assert!(!text.contains("example.invalid") && !text.contains("yorozu://"));
    assert_eq!(event["invite"]["hasLink"], true);
    assert_eq!(event["invite"]["fingerprint"], "AAAA BBBB CCCC DDDD");
    assert_eq!(event["roster"], 2);
}

#[test]
fn invite_answers_replace_the_pending_code_and_ignore_browser_ones() {
    let mut m = capable();
    assert_eq!(
        m.step(Event::RequestInvite(1), false),
        vec![Effect::Changed]
    );
    assert_eq!(
        m.invite.as_ref().unwrap().error.as_deref(),
        Some(LOST_INVITE)
    );
    assert_eq!(m.step(Event::RequestInvite(2), true), request(2));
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
    m.step(Event::RequestInvite(3), true);
    m.step(Event::Answer(decode("pairInviteError")), true);
    assert_eq!(
        m.invite.as_ref().unwrap().error.as_deref(),
        Some("relay unreachable")
    );
    assert!(m.invite.as_ref().unwrap().link.is_none());
}

#[test]
fn a_tracked_device_with_an_unreadable_row_keeps_its_last_row_and_warning() {
    let mut m = capable();
    m.step(Event::Answer(decode("deviceList")), true);
    let a = "A".repeat(43);
    m.step(Event::Remove(a.clone()), false);
    let shown = m.devices.as_ref().unwrap()[0].clone();
    let Envelope::DeviceList(list) = decode("deviceListUnreadable") else {
        panic!("not a device list")
    };
    assert_eq!(list.unreadable, vec![a.clone()]);
    assert!(!list.incomplete);
    m.step(Event::Answer(Envelope::DeviceList(list)), true);
    assert_eq!(m.unconfirmed, vec![a.clone()]);
    assert_eq!(m.removing, vec![a.clone()]);
    assert!(m.devices.as_ref().unwrap().contains(&shown));
    m.step(Event::Answer(decode("deviceList")), true);
    assert_eq!(m.view(true).unconfirmed, vec![a.clone()]);

    let Envelope::DeviceList(idless) = decode("deviceListIdless") else {
        panic!("not a device list")
    };
    assert!(idless.incomplete);
    m.step(Event::Answer(Envelope::DeviceList(idless)), true);
    assert_eq!(m.unconfirmed, vec![a.clone()]);
    assert!(m.devices.as_ref().unwrap().contains(&shown));
}

#[test]
fn an_error_after_a_lost_invite_is_shown_when_no_code_follows() {
    let mut m = capable();
    m.step(Event::RequestInvite(1), true);
    m.step(Event::Lost, false);
    assert_eq!(m.step(Event::RequestInvite(2), true), request(2));
    assert!(m
        .step(Event::Answer(decode("pairInviteError")), true)
        .is_empty());
    assert!(m.view(true).invite_pending);
    assert_eq!(m.step(Event::InviteTimeout(2), true), vec![Effect::Changed]);
    assert_eq!(
        m.invite.as_ref().unwrap().error.as_deref(),
        Some("relay unreachable")
    );
    assert_eq!(m.step(Event::RequestInvite(3), true), request(3));
    assert_eq!(m.step(Event::InviteTimeout(3), true), vec![Effect::Changed]);
    assert_eq!(
        m.invite.as_ref().unwrap().error.as_deref(),
        Some(SILENT_INVITE)
    );
}

#[test]
fn an_invite_reply_without_a_displayable_code_is_a_retryable_error() {
    let mut m = capable();
    m.step(Event::RequestInvite(1), true);
    assert_eq!(
        m.step(Event::Answer(decode("pairInviteLinkOnly")), true),
        vec![Effect::Changed]
    );
    let view = m.view(true);
    assert!(!view.invite_pending);
    assert_eq!(
        view.invite.unwrap().error.as_deref(),
        Some(INCOMPLETE_INVITE)
    );
    assert!(m.step(Event::InviteTimeout(1), true).is_empty());
    assert_eq!(m.step(Event::RequestInvite(2), true), request(2));
    m.step(Event::Answer(decode("pairInvite")), true);
    let invite = m.invite.as_ref().unwrap();
    assert!(invite.web_link.is_some() && invite.error.is_none());
    assert!(m
        .step(Event::Answer(decode("pairInviteLinkOnly")), true)
        .is_empty());
    assert!(m.invite.as_ref().unwrap().web_link.is_some());
}

#[test]
fn a_tracked_warning_survives_an_empty_id_row_and_an_error_with_rows() {
    let mut m = capable();
    m.step(Event::Answer(decode("deviceListComplete")), true);
    let a = "A".repeat(43);
    let shown = m.devices.as_ref().unwrap()[0].clone();
    m.step(Event::Remove(a.clone()), false);
    let Envelope::DeviceList(empty) = decode("deviceListEmptyId") else {
        panic!("not a device list")
    };
    assert!(empty.incomplete && empty.unreadable.is_empty());
    m.step(Event::Answer(Envelope::DeviceList(empty)), true);
    assert!(m.devices.as_ref().unwrap().contains(&shown));
    assert_eq!(m.view(true).unconfirmed, vec![a.clone()]);
    m.step(Event::Answer(decode("deviceListComplete")), true);
    assert_eq!(m.view(true).unconfirmed, vec![a.clone()]);

    m.step(Event::Answer(decode("deviceListErrorWithRows")), true);
    assert_eq!(m.error.as_deref(), Some("host busy"));
    assert!(m.devices.as_ref().unwrap().contains(&shown));
    assert_eq!(m.view(true).unconfirmed, vec![a.clone()]);
    assert_eq!(m.removing, vec![a.clone()]);
    m.step(Event::Answer(decode("deviceListComplete")), true);
    assert_eq!(m.view(true).unconfirmed, vec![a.clone()]);

    let Envelope::DeviceList(mut gone) = decode("deviceListComplete") else {
        panic!("not a device list")
    };
    gone.devices.as_mut().unwrap().retain(|d| d.id != a);
    m.step(Event::Answer(Envelope::DeviceList(gone)), true);
    assert!(m.view(true).unconfirmed.is_empty() && m.removing.is_empty());
}

#[test]
fn only_a_complete_roster_is_marked_complete() {
    let mut m = capable();
    m.step(Event::Answer(decode("deviceListEmptyId")), true);
    let view = m.view(true);
    assert_eq!((view.roster, view.complete), (1, false));
    m.step(Event::Answer(decode("deviceListComplete")), true);
    let view = m.view(true);
    assert_eq!((view.roster, view.complete), (2, true));
    m.step(Event::Answer(decode("deviceList")), true);
    let view = m.view(true);
    assert_eq!((view.roster, view.complete), (3, false));
    m.step(Event::Answer(decode("deviceListComplete")), true);
    m.step(Event::Answer(decode("deviceListErrorWithRows")), true);
    let view = m.view(true);
    assert_eq!((view.roster, view.complete), (4, true));
    assert_eq!(view.devices.unwrap().len(), 2);
}

#[test]
fn a_second_disconnect_surfaces_the_held_error_and_still_takes_a_late_code() {
    let mut m = capable();
    m.step(Event::RequestInvite(1), true);
    m.step(Event::Lost, false);
    assert_eq!(m.step(Event::RequestInvite(2), true), request(2));
    assert!(m
        .step(Event::Answer(decode("pairInviteError")), true)
        .is_empty());
    assert_eq!(m.step(Event::Lost, false), vec![Effect::Changed]);
    let view = m.view(false);
    assert!(!view.invite_pending);
    assert_eq!(
        view.invite.unwrap().error.as_deref(),
        Some("relay unreachable")
    );
    assert!(m.step(Event::InviteTimeout(2), true).is_empty());
    m.step(Event::Answer(decode("pairInvite")), true);
    let invite = m.invite.as_ref().unwrap();
    assert!(invite.web_link.is_some() && invite.error.is_none());
}

#[test]
fn empty_errors_get_a_fallback_and_a_zero_expiry_is_still_a_code() {
    let Envelope::DeviceList(list) = decode("deviceListEmptyError") else {
        panic!("not a device list")
    };
    assert_eq!(list.error.as_deref(), Some(FAILED_LIST));
    let mut m = capable();
    m.step(Event::Answer(Envelope::DeviceList(list)), true);
    assert_eq!(m.view(true).error.as_deref(), Some(FAILED_LIST));

    m.step(Event::RequestInvite(1), true);
    assert_eq!(
        m.step(Event::Answer(decode("pairInviteEmptyError")), true),
        vec![Effect::Changed]
    );
    assert_eq!(
        m.invite.as_ref().unwrap().error.as_deref(),
        Some(FAILED_INVITE)
    );
    m.step(Event::RequestInvite(2), true);
    m.step(Event::Answer(decode("pairInviteZeroExpiry")), true);
    let invite = m.invite.as_ref().unwrap();
    assert_eq!(invite.expires_at, Some(0));
    assert!(invite.web_link.is_some() && invite.error.is_none());
}

#[test]
fn device_patches_match_the_hosts_utf16_boundary() {
    for (count, valid) in [(32, true), (33, false)] {
        let data =
            json!({"kind": "device_patch", "data": {"id": "😀".repeat(count), "push": true}});
        let decoded = Envelope::decode(&serde_json::to_vec(&data).unwrap());
        assert_eq!(matches!(decoded, Some(Envelope::DevicePatch(_))), valid);
    }
}

#[test]
fn an_overlong_replacement_does_not_confirm_device_removal() {
    let mut m = capable();
    m.step(Event::Answer(decode("deviceListComplete")), true);
    let a = "A".repeat(43);
    let shown = m.devices.as_ref().unwrap()[0].clone();
    m.step(Event::Remove(a.clone()), false);

    let mut roster = fixture("deviceListComplete");
    roster["data"]["devices"][0]["id"] = json!("😀".repeat(33));
    let malformed = Envelope::decode(&serde_json::to_vec(&roster).unwrap()).unwrap();
    m.step(Event::Answer(malformed), true);
    assert!(m.devices.as_ref().unwrap().contains(&shown));
    assert_eq!(m.view(true).unconfirmed, vec![a.clone()]);
    assert!(!m.view(true).complete);

    m.step(Event::Answer(decode("deviceListComplete")), true);
    assert!(m.view(true).complete);
    assert!(m.devices.as_ref().unwrap().contains(&shown));
    assert_eq!(m.view(true).unconfirmed, vec![a]);
    roster["data"]["devices"].as_array_mut().unwrap().remove(0);
    let confirmed = Envelope::decode(&serde_json::to_vec(&roster).unwrap()).unwrap();
    m.step(Event::Answer(confirmed), true);
    assert!(m.view(true).unconfirmed.is_empty() && m.removing.is_empty());
}

#[test]
fn rename_only_a_paired_device_with_a_nonempty_bounded_name() {
    let mut m = capable();
    m.step(Event::Answer(decode("deviceList")), true);
    let id = m.current().unwrap().id.clone();
    let rename = |id: &str, name: &str| Event::Rename {
        id: id.into(),
        name: name.into(),
    };
    assert!(m.step(rename("gone", "New"), true).is_empty());
    assert!(m.step(rename(&id, " "), true).is_empty());
    assert!(m.step(rename(&id, &"x".repeat(65)), true).is_empty());
    assert_eq!(
        m.step(rename(&id, "  Desk  "), true),
        vec![Effect::Send(Envelope::DevicePatch(DevicePatch {
            id,
            name: Some("Desk".into()),
            push: None,
            removed: None
        }))]
    );
}
