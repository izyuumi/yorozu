use serde_json::{json, Value};
use yorozu_core::{
    crons::{CronList, Kind, Schedule, State, Unit},
    events::Envelope,
};

fn fixture() -> Value {
    serde_json::from_str(include_str!("fixtures/cron-list.json")).unwrap()
}

fn decode(value: &Value) -> Option<Envelope> {
    Envelope::decode(&serde_json::to_vec(value).unwrap())
}

fn list(value: &Value) -> CronList {
    match decode(value) {
        Some(Envelope::CronList(list)) => list,
        other => panic!("{other:?}"),
    }
}

#[test]
fn decodes_the_plugin_answer() {
    let answer = list(&fixture()["answer"]);
    assert_eq!(answer.error, None);
    let jobs = answer.jobs.unwrap();
    let ids: Vec<&str> = jobs.iter().map(|j| j.id.as_str()).collect();
    assert_eq!(ids, ["job-brief", "job-backup", "job-webhook"]);
    assert_eq!(jobs[0].next_run_at, Some(1767225600000));
    assert_eq!(jobs[0].last_status.as_deref(), Some("ok"));
    let conv = "00000000-0000-4000-8000-0000000000c1";
    assert_eq!(jobs[0].conv_id(), Some(conv));
    assert!(!jobs[1].enabled);
    assert_eq!(jobs[1].last_error.as_deref(), Some("disk full"));
    assert_eq!(jobs[1].conv_id(), None);
    assert_eq!(jobs[2].conv_id(), None);
}

#[test]
fn request_encodes_as_empty_data_and_is_ignored_as_an_answer() {
    let request = Envelope::CronList(CronList::default());
    let want = json!({"kind":"cron_list","data":{}});
    assert_eq!(serde_json::to_value(request).unwrap(), want);
    let mut state = State::default();
    assert!(!state.answer(list(&fixture()["request"])));
    assert_eq!(state.view(), None);
}

#[test]
fn malformed_answers_are_dropped() {
    for bad in fixture()["invalid"].as_array().unwrap() {
        assert_eq!(decode(bad), None, "{bad}");
    }
}

#[test]
fn an_error_keeps_the_last_list() {
    let mut state = State::default();
    assert!(state.answer(list(&fixture()["answer"])));
    assert!(state.answer(list(&fixture()["error"])));
    let view = state.view().unwrap();
    assert_eq!(view.jobs.as_ref().unwrap().len(), 3);
    assert_eq!(view.error.as_deref(), Some("cron store unreadable"));
    state.session_lost();
    assert_eq!(state.view().unwrap().error, None);
    assert_eq!(state.view().unwrap().jobs.as_ref().unwrap().len(), 3);

    let mut fresh = State::default();
    assert!(fresh.answer(list(&fixture()["error"])));
    let view = serde_json::to_value(fresh.view().unwrap()).unwrap();
    let want = json!({"jobs":null,"error":"cron store unreadable"});
    assert_eq!(view, want);
    fresh.session_lost();
    let view = serde_json::to_value(fresh.view().unwrap()).unwrap();
    assert_eq!(view, json!({"jobs":null,"error":null}));
}

#[test]
fn support_shows_only_after_an_answer() {
    let mut state = State::default();
    state.session_lost();
    assert_eq!(state.view(), None);
    let empty = json!({"kind":"cron_list","data":{"jobs":[]}});
    assert!(state.answer(list(&empty)));
    let view = serde_json::to_value(state.view().unwrap()).unwrap();
    assert_eq!(view, json!({"jobs":[],"error":null}));
}

#[test]
fn view_carries_parsed_schedule_and_conversation() {
    let mut state = State::default();
    state.answer(list(&fixture()["answer"]));
    let value = serde_json::to_value(state.view().unwrap()).unwrap();
    let first = json!({
        "id":"job-brief","name":"Morning brief","enabled":true,
        "schedule":{"kind":"daily","hour":9,"minute":0,"timeZone":"Asia/Tokyo"},
        "scheduleText":"Daily at 09:00 (Asia/Tokyo)",
        "nextRunAt":1767225600000_i64,"lastRunAt":1767139200000_i64,
        "lastStatus":"ok","lastError":null,
        "convId":"00000000-0000-4000-8000-0000000000c1"
    });
    assert_eq!(value["jobs"][0], first);
    let every = json!({"kind":"every","n":30,"unit":"minute"});
    assert_eq!(value["jobs"][1]["schedule"], every);
    assert_eq!(value["jobs"][2]["schedule"], Value::Null);
    assert_eq!(value["jobs"][2]["scheduleText"], "Cron webhook");
}

fn cron(expr: &str) -> Option<Kind> {
    let value = json!({"kind":"cron","expr":expr});
    Some(Schedule::parse(&value)?.kind)
}

fn every(ms: Value) -> Option<Kind> {
    let value = json!({"kind":"every","everyMs":ms});
    Some(Schedule::parse(&value)?.kind)
}

fn kind(value: Value) -> Option<Kind> {
    Some(Schedule::parse(&value)?.kind)
}

fn each(n: i64, unit: Unit) -> Option<Kind> {
    Some(Kind::Every { n, unit })
}

fn daily(hour: u8, minute: u8) -> Option<Kind> {
    Some(Kind::Daily { hour, minute })
}

fn weekdays(hour: u8, minute: u8) -> Option<Kind> {
    Some(Kind::Weekdays { hour, minute })
}

fn weekly(weekday: u8, hour: u8, minute: u8) -> Option<Kind> {
    Some(Kind::Weekly {
        weekday,
        hour,
        minute,
    })
}

fn monthly(day: u8, hour: u8, minute: u8) -> Option<Kind> {
    Some(Kind::Monthly { day, hour, minute })
}

fn time_zone(tz: &str) -> Option<String> {
    let value = json!({"kind":"cron","expr":"0 9 * * *","tz":tz});
    Schedule::parse(&value)?.time_zone
}

#[test]
fn simple_kinds() {
    let at = json!({"kind":"at","at":"2026-11-01T09:00:00Z"});
    assert_eq!(kind(at), Some(Kind::Once));
    assert_eq!(kind(json!({"kind":"on-exit"})), Some(Kind::OnExit));
    assert_eq!(kind(json!({"kind":"stream"})), Some(Kind::Stream));
}

#[test]
fn every_picks_the_largest_whole_unit() {
    assert_eq!(every(json!(86_400_000)), each(1, Unit::Day));
    assert_eq!(every(json!(172_800_000)), each(2, Unit::Day));
    assert_eq!(every(json!(7_200_000)), each(2, Unit::Hour));
    assert_eq!(every(json!(1_800_000)), each(30, Unit::Minute));
    assert_eq!(every(json!(90_000)), each(90, Unit::Second));
    for ms in [1_500.0, 0.0, -60_000.0, 0.5] {
        assert_eq!(every(json!(ms)), None, "{ms}");
    }
    assert_eq!(every(json!("60000")), None);
}

#[test]
fn cron_shapes() {
    assert_eq!(cron("*/15 * * * *"), each(15, Unit::Minute));
    assert_eq!(cron("5 * * * *"), Some(Kind::Hourly { minute: 5 }));
    assert_eq!(cron("0 9 * * *"), daily(9, 0));
    assert_eq!(cron("  30 8 * * 1-5 "), weekdays(8, 30));
    assert_eq!(cron("30 8 * * MON-FRI"), weekdays(8, 30));
    assert_eq!(cron("0 10 * * 3"), weekly(3, 10, 0));
    assert_eq!(cron("0 7 15 * *"), monthly(15, 7, 0));
    assert_eq!(cron("0 9 * * 0"), weekly(0, 9, 0));
    assert_eq!(cron("0 9 * * 7"), weekly(0, 9, 0));
}

#[test]
fn keeps_the_time_zone() {
    assert_eq!(time_zone("Asia/Tokyo").as_deref(), Some("Asia/Tokyo"));
    assert_eq!(time_zone(""), None);
}

#[test]
fn unsupported_shapes_fall_back() {
    for expr in [
        "0 9 * * 1,3",
        "0 9 1 1 *",
        "0 9 1 * 1",
        "0 */2 * * *",
        "*/0 * * * *",
        "*/5 9 * * *",
        "0 9 * *",
        "0 9 * * * *",
        "123 9 * * *",
        "0 24 * * *",
        "60 * * * *",
        "0 9 0 * *",
        "0 9 * * 8",
        "@daily",
    ] {
        assert_eq!(cron(expr), None, "{expr}");
    }
    assert_eq!(kind(json!({"kind":"webhook"})), None);
    assert_eq!(kind(json!({"kind":"cron"})), None);
    assert_eq!(kind(json!("cron")), None);
}
