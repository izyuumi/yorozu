use serde_json::json;
use std::collections::HashSet;
use yorozu_core::{
    events::{ChatError, Envelope, Message, PeerInfo, ReadCursor},
    i18n::Locale,
    liveness::{
        failure_note_for, is_provider, resend_id, FailedRow, FailureNote, Machine, ReplyTo,
        ResendOutcome, TurnState, AWAITING_WINDOW_MS, FAILURE_REASONS_CAPABILITY,
        INTERRUPTED_RAW_MESSAGE, INTERRUPTED_REASON, RUN_FAILED_CODE, SESSION_REPORT_CAPABILITY,
        STALL_TIMEOUT_MS, TYPING_TIMEOUT_MS,
    },
    model::{self, Attachment},
    outbox,
};

const CONV: &str = "6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b";
const CONV_OTHER: &str = "11111111-1111-4111-8111-111111111111";
const MSG: &str = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const QUOTED: &str = "33333333-3333-4333-8333-333333333333";
const ATT_OK: &str = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ATT_FAIL: &str = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

fn plain_message(conv_id: &str, message_id: &str, text: &str) -> Message {
    Message {
        conv_id: conv_id.into(),
        message_id: message_id.into(),
        text: text.into(),
        attachments: None,
        reply_to: None,
    }
}

fn chat_error(
    conv_id: Option<&str>,
    message_id: Option<&str>,
    code: &str,
    message: &str,
    reason: Option<&str>,
    provider: Option<&str>,
) -> ChatError {
    ChatError {
        conv_id: conv_id.map(str::to_owned),
        message_id: message_id.map(str::to_owned),
        code: code.into(),
        message: message.into(),
        reason: reason.map(str::to_owned),
        provider: provider.map(str::to_owned),
    }
}

fn uploaded_attachment() -> Attachment {
    Attachment {
        id: ATT_OK.into(),
        name: "a.png".into(),
        mime: "image/png".into(),
        size: 3,
        uploaded: Some(true),
        failure: None,
    }
}

fn failed_attachment() -> Attachment {
    Attachment {
        id: ATT_FAIL.into(),
        name: "b.pdf".into(),
        mime: "application/pdf".into(),
        size: 4,
        uploaded: None,
        failure: Some("too big".into()),
    }
}

fn user_item(
    id: &str,
    text: &str,
    ts: i64,
    attachments: Vec<Attachment>,
    reply_to: Option<ReplyTo>,
) -> model::Item {
    let mut item = model::Item::live("user", id, text, ts);
    item.attachments = attachments;
    item.reply_to = reply_to;
    item
}

#[test]
fn sent_to_awaiting_to_reply_transition() {
    let mut m = Machine::with_locale(Locale::En);
    let now = 1_000_000;
    m.on_session_opened(Some(vec![
        FAILURE_REASONS_CAPABILITY.into(),
        SESSION_REPORT_CAPABILITY.into(),
    ]));
    assert_eq!(m.state(CONV), TurnState::Idle);
    assert!(!m.is_awaiting(CONV, now));

    m.on_outgoing(&plain_message(CONV, MSG, "Hello"), None, now);
    assert_eq!(m.state(CONV), TurnState::Sent);
    assert!(!m.is_awaiting(CONV, now));

    m.on_sent(CONV, MSG, now);
    assert_eq!(m.state(CONV), TurnState::Awaiting);
    assert!(m.is_awaiting(CONV, now));

    m.on_delivered(CONV, MSG, now + 50);
    assert_eq!(m.state(CONV), TurnState::Awaiting);
    assert!(m.is_awaiting(CONV, now + 50));

    m.on_reply(CONV);
    assert_eq!(m.state(CONV), TurnState::Replied);
    assert!(!m.is_awaiting(CONV, now + 200));
}

#[test]
fn sent_to_awaiting_window_expires_without_start() {
    let mut m = Machine::with_locale(Locale::En);
    let start = 5_000;
    m.on_sent(CONV, MSG, start);
    assert_eq!(m.state(CONV), TurnState::Awaiting);
    assert!(m.is_awaiting(CONV, start));
    assert!(m.is_awaiting(CONV, start + AWAITING_WINDOW_MS));
    assert!(!m.due(start + AWAITING_WINDOW_MS));

    let after = start + AWAITING_WINDOW_MS + 1;
    assert!(!m.is_awaiting(CONV, after));
    assert!(m.due(after));
    assert!(m.tick(after));
    assert_eq!(m.state(CONV), TurnState::Idle);
    assert!(!m.due(after + 1000));
}

#[test]
fn sent_to_awaiting_to_interrupted_on_host_restart() {
    let mut m = Machine::with_locale(Locale::En);
    let start = 10_000;
    m.on_session_opened(Some(vec![
        FAILURE_REASONS_CAPABILITY.into(),
        SESSION_REPORT_CAPABILITY.into(),
    ]));
    assert!(m.host_supports(SESSION_REPORT_CAPABILITY));
    assert!(m.host_supports(FAILURE_REASONS_CAPABILITY));

    let msg = plain_message(CONV, MSG, "Summarise the file");
    m.on_outgoing(&msg, None, start);
    m.on_sent(CONV, MSG, start);
    m.on_delivered(CONV, MSG, start + 10);
    m.on_run_started(CONV, MSG, start + 20);
    assert_eq!(m.state(CONV), TurnState::Running);
    assert!(m.is_typing(CONV, start + 20));
    assert!(m.is_awaiting(CONV, start + 20));

    m.on_session_lost();
    assert!(m.is_typing(CONV, start + 5_000));
    assert!(m.is_awaiting(CONV, start + 5_000));

    m.on_session_opened(Some(vec![
        FAILURE_REASONS_CAPABILITY.into(),
        SESSION_REPORT_CAPABILITY.into(),
    ]));
    let err = chat_error(
        Some(CONV),
        Some(MSG),
        RUN_FAILED_CODE,
        INTERRUPTED_RAW_MESSAGE,
        Some(INTERRUPTED_REASON),
        None,
    );
    assert!(m.on_error(CONV, &err, start + 6_100));
    assert_eq!(m.state(CONV), TurnState::Interrupted);
    assert!(!m.is_typing(CONV, start + 6_100));
    assert!(!m.is_awaiting(CONV, start + 6_100));
    assert!(m.needs_attention(CONV));

    let row = m.error_row(CONV, MSG).unwrap();
    assert_eq!(row.id, format!("error:{MSG}"));
    assert_eq!(row.text, "The host restarted during this reply.");
    assert_eq!(row.raw_message.as_deref(), Some(INTERRUPTED_RAW_MESSAGE));
    assert_eq!(
        row.failure_note_for(Locale::En).and_then(|n| n.command),
        None
    );
    assert!(row.offers_resend());
    let view = row.view(true);
    assert!(view.offers_resend && view.can_resend);
    assert_eq!(view.raw_message.as_deref(), Some(INTERRUPTED_RAW_MESSAGE));
    assert_eq!(view.command, None);
}

#[test]
fn each_recognized_failure_reason_shows_its_sentence_and_only_safe_commands() {
    let cases = [
        (
            "signin_expired",
            Some("OpenAI"),
            Some("openclaw models auth login --provider openai"),
            "command below",
        ),
        (
            "host_db_damaged",
            None,
            Some("openclaw doctor --fix"),
            "command below",
        ),
        ("model_unavailable", None, None, "Wait a minute"),
        ("timed_out", None, None, "check your host"),
        ("interrupted", None, None, "restarted during this reply"),
        (
            "signin_expired",
            Some("openai; rm -rf ~"),
            Some("openclaw configure"),
            "model provider",
        ),
        (
            "signin_expired",
            None,
            Some("openclaw configure"),
            "model provider",
        ),
    ];

    assert!(is_provider("openai"));
    assert!(is_provider("a1._-z"));
    assert!(!is_provider(""));
    assert!(!is_provider("-bad"));
    assert!(!is_provider("OpenAI"));
    assert!(!is_provider("openai; rm -rf ~"));
    assert!(!is_provider(&"a".repeat(65)));

    let mut m = Machine::with_locale(Locale::En);
    for (idx, (reason, provider, command, mentions)) in cases.iter().enumerate() {
        let mid = format!("00000000-0000-4000-8000-{idx:012}");
        let raw = format!("raw {reason}");
        let err = chat_error(
            Some(CONV),
            Some(&mid),
            RUN_FAILED_CODE,
            &raw,
            Some(reason),
            *provider,
        );
        assert!(m.on_error(CONV, &err, 1_000 + idx as u64));
        let row = m.error_row(CONV, &mid).unwrap();
        let note = row.failure_note_for(Locale::En).unwrap();
        assert_eq!(row.text, note.sentence);
        assert!(row.text.contains(mentions));
        assert!(!row.text.contains("Mac mini"));
        assert!(!row.text.contains("<provider>"));
        assert!(!row.text.contains("openclaw"));
        if command.is_some() {
            assert!(row.text.contains("command below"));
        }
        assert_eq!(note.command.as_deref(), *command);
        assert_eq!(row.raw_message.as_deref(), Some(raw.as_str()));
        assert!(row.offers_resend());
        let view = row.view(true);
        assert_eq!(view.command.as_deref(), *command);
        assert_eq!(view.raw_message.as_deref(), Some(raw.as_str()));
    }
    assert_eq!(
        failure_note_for(Locale::En, Some("interrupted"), None),
        Some(FailureNote {
            sentence: "The host restarted during this reply.".into(),
            command: None,
        })
    );
}

#[test]
fn absent_or_unknown_reason_falls_back_and_only_run_failed_offers_resend() {
    let mut m = Machine::with_locale(Locale::En);
    let old_host_err = chat_error(Some(CONV), Some(MSG), RUN_FAILED_CODE, "boom", None, None);
    assert!(m.on_error(CONV, &old_host_err, 100));
    let row = m.error_row(CONV, MSG).unwrap();
    assert_eq!(row.text, "The agent run failed: boom");
    assert_eq!(row.failure_note_for(Locale::En), None);
    assert!(row.offers_resend());
    assert_eq!(row.view(true).raw_message, None);
    assert_eq!(m.state(CONV), TurnState::Failed);

    let m2 = "44444444-4444-4444-8444-444444444444";
    let unknown_reason = chat_error(
        Some(CONV),
        Some(m2),
        RUN_FAILED_CODE,
        "tool crashed",
        Some("someday"),
        None,
    );
    assert!(m.on_error(CONV, &unknown_reason, 200));
    let row2 = m.error_row(CONV, m2).unwrap();
    assert_eq!(row2.text, "The agent run failed: tool crashed");
    assert_eq!(row2.failure_note_for(Locale::En), None);
    assert!(row2.offers_resend());

    let m3 = "55555555-5555-4555-8555-555555555555";
    let bad_req = chat_error(Some(CONV), Some(m3), "bad_request", "nope", None, None);
    assert!(m.on_error(CONV, &bad_req, 300));
    let row3 = m.error_row(CONV, m3).unwrap();
    assert_eq!(row3.text, "The host couldn’t handle this: nope");
    assert!(!row3.offers_resend());
    assert!(!row3.view(true).can_resend);

    let legacy: FailedRow =
        serde_json::from_str(r#"{"id":"error:x","text":"old","ts":1}"#).unwrap();
    assert_eq!(legacy.error_code, None);
    assert_eq!(legacy.reason, None);
    assert_eq!(legacy.provider, None);
    assert_eq!(legacy.raw_message, None);
    assert!(!legacy.resent);
    assert!(!legacy.offers_resend());
    assert_eq!(legacy.failure_note_for(Locale::En), None);
}

#[test]
fn later_run_failed_upserts_in_place_but_never_overwrites_resent() {
    let mut m = Machine::with_locale(Locale::En);
    let original = user_item(MSG, "Hello", 1, vec![], None);
    let err_missing = chat_error(
        Some(CONV),
        Some(MSG),
        "attachment_missing",
        "file gone",
        None,
        None,
    );
    assert!(m.on_error(CONV, &err_missing, 10));
    assert!(!m.error_row(CONV, MSG).unwrap().offers_resend());

    let err_db = chat_error(
        Some(CONV),
        Some(MSG),
        RUN_FAILED_CODE,
        "SqliteIntegrityError",
        Some("host_db_damaged"),
        None,
    );
    assert!(m.on_error(CONV, &err_db, 20));
    assert_eq!(m.errors(CONV).len(), 1);
    let row = m.error_row(CONV, MSG).unwrap();
    assert!(row.offers_resend());
    assert_eq!(
        row.failure_note_for(Locale::En)
            .and_then(|n| n.command)
            .as_deref(),
        Some("openclaw doctor --fix")
    );

    let outcome = m.prepare_resend(CONV, MSG, &format!("error:{MSG}"), true, &[original], &[]);
    assert!(matches!(outcome, ResendOutcome::Send(_)));
    assert!(m.error_row(CONV, MSG).unwrap().resent);

    let err_late = chat_error(
        Some(CONV),
        Some(MSG),
        RUN_FAILED_CODE,
        "again",
        Some("timed_out"),
        None,
    );
    assert!(!m.on_error(CONV, &err_late, 30));
    let row = m.error_row(CONV, MSG).unwrap();
    assert!(row.resent);
    assert_eq!(row.raw_message.as_deref(), Some("SqliteIntegrityError"));
}

#[test]
fn resend_creates_fresh_derived_id_keeps_payload_and_collapses_row() {
    let vector_original = "22222222-2222-4222-8222-222222222222";
    let vector_resend = resend_id(vector_original);
    assert_eq!(vector_resend, "2d08bbd9-1819-4742-ac9d-e1cf9daebe20");
    assert!(model::valid_id(&vector_resend));
    assert_eq!(vector_resend.as_bytes()[14], b'4');
    assert!(b"89ab".contains(&vector_resend.as_bytes()[19]));
    assert_eq!(resend_id(vector_original), vector_resend);
    assert_ne!(resend_id(&vector_resend), vector_resend);

    let mut m = Machine::with_locale(Locale::En);
    let stored_reply = ReplyTo {
        message_id: QUOTED.into(),
        text: Some("the quote as it was sent".into()),
    };
    let original = user_item(
        MSG,
        "Summarise the file",
        2,
        vec![uploaded_attachment(), failed_attachment()],
        Some(stored_reply.clone()),
    );
    let open_items = vec![original.clone()];

    let err = chat_error(
        Some(CONV),
        Some(MSG),
        RUN_FAILED_CODE,
        INTERRUPTED_RAW_MESSAGE,
        Some(INTERRUPTED_REASON),
        None,
    );
    m.on_error(CONV, &err, 100);
    assert!(m.needs_attention(CONV));
    assert!(m.can_resend(CONV, MSG, true, &open_items, &[]));

    let derived = resend_id(MSG);
    assert_ne!(derived, MSG);

    let outcome = m.prepare_resend(CONV, MSG, &format!("error:{MSG}"), true, &open_items, &[]);
    let ResendOutcome::Send(sent) = outcome else {
        panic!("expected Send outcome, got {outcome:?}");
    };
    assert_eq!(sent.conv_id, CONV);
    assert_eq!(sent.message_id, derived);
    assert_eq!(sent.text, "Summarise the file");
    assert_eq!(
        sent.attachments,
        Some(vec![Attachment {
            id: ATT_OK.into(),
            name: "a.png".into(),
            mime: "image/png".into(),
            size: 3,
            uploaded: None,
            failure: None,
        }])
    );
    assert_eq!(sent.reply_to, Some(stored_reply));
    let other = chat_error(
        Some(CONV_OTHER),
        Some(MSG),
        RUN_FAILED_CODE,
        "failed",
        None,
        None,
    );
    m.on_error(CONV_OTHER, &other, 100);
    let intact = user_item(
        MSG,
        "All files present",
        2,
        vec![uploaded_attachment()],
        None,
    );
    let ResendOutcome::Send(other_sent) = m.prepare_resend(
        CONV_OTHER,
        MSG,
        &format!("error:{MSG}"),
        true,
        &[intact],
        &[],
    ) else {
        panic!("expected resend in second conversation");
    };
    assert_eq!(other_sent.message_id, derived);
    let shown_notice = |machine: &Machine, conv: &str| {
        let item = resent_user_item(&derived);
        machine
            .merge_open_items(conv, vec![item], &[], &[], true)
            .into_iter()
            .find(|row| row.id == derived)
            .unwrap()
            .notice
    };
    let dir = temp_dir();
    m.save_file(&dir, "k").unwrap();
    let mut reloaded = Machine::with_locale(Locale::En);
    reloaded.load_file(&dir, "k").unwrap();
    std::fs::remove_dir_all(&dir).unwrap();
    for machine in [&m, &reloaded] {
        assert_eq!(
            shown_notice(machine, CONV).as_deref(),
            Some("1 attachment wasn’t resent")
        );
        assert_eq!(shown_notice(machine, CONV_OTHER), None);
    }

    let row = m.error_row(CONV, MSG).unwrap();
    assert!(row.resent);
    assert!(!row.offers_resend());
    assert!(!m.needs_attention(CONV));
    let collapsed_view = row.view(true);
    assert!(collapsed_view.resent);
    assert_eq!(collapsed_view.command, None);
    assert_eq!(collapsed_view.raw_message, None);
    assert!(!collapsed_view.offers_resend);
    assert!(!collapsed_view.can_resend);

    let second = m.prepare_resend(CONV, MSG, &format!("error:{MSG}"), true, &open_items, &[]);
    assert_eq!(second, ResendOutcome::Ignored);

    let err_derived = chat_error(
        Some(CONV),
        Some(&derived),
        RUN_FAILED_CODE,
        "second failure",
        None,
        None,
    );
    assert!(m.on_error(CONV, &err_derived, 200));
    assert!(m.error_row(CONV, &derived).unwrap().offers_resend());
    assert!(m.error_row(CONV, MSG).unwrap().resent);
    assert_ne!(resend_id(&derived), derived);
    assert_ne!(resend_id(&derived), MSG);
}

#[test]
fn resend_guards_offline_missing_original_empty_payload_and_observed_derived_id() {
    let mut m = Machine::with_locale(Locale::En);
    let original = user_item(MSG, "Hello", 1, vec![], None);
    let err = chat_error(Some(CONV), Some(MSG), RUN_FAILED_CODE, "boom", None, None);
    m.on_error(CONV, &err, 10);

    assert!(!m.can_resend(CONV, MSG, false, std::slice::from_ref(&original), &[]));
    assert_eq!(
        m.prepare_resend(
            CONV,
            MSG,
            &format!("error:{MSG}"),
            false,
            std::slice::from_ref(&original),
            &[]
        ),
        ResendOutcome::Ignored
    );
    assert!(!m.error_row(CONV, MSG).unwrap().resent);

    assert!(!m.can_resend(CONV, MSG, true, &[], &[]));
    assert_eq!(
        m.prepare_resend(CONV, MSG, &format!("error:{MSG}"), true, &[], &[]),
        ResendOutcome::Ignored
    );
    assert!(!m.error_row(CONV, MSG).unwrap().resent);

    let bare_id = "77777777-7777-4777-8777-777777777777";
    let bare = user_item(bare_id, "", 2, vec![failed_attachment()], None);
    let bare_err = chat_error(
        Some(CONV),
        Some(bare_id),
        RUN_FAILED_CODE,
        "boom",
        None,
        None,
    );
    m.on_error(CONV, &bare_err, 20);
    let visible_can_resend = |machine: &Machine, item: &model::Item| {
        machine
            .merge_open_items(CONV, vec![], std::slice::from_ref(item), &[], true)
            .into_iter()
            .filter_map(|item| item.failure)
            .find(|f| f.original_message_id == item.id && f.offers_resend)
            .unwrap()
            .can_resend
    };
    assert!(!visible_can_resend(&m, &bare));
    assert!(visible_can_resend(&m, &original));

    let mut text_only = Machine::with_locale(Locale::En);
    text_only.on_error(CONV, &err, 10);
    let ResendOutcome::Send(text_sent) = text_only.prepare_resend(
        CONV,
        MSG,
        &format!("error:{MSG}"),
        true,
        std::slice::from_ref(&original),
        &[],
    ) else {
        panic!("expected text-only resend");
    };
    assert_eq!(text_sent.text, "Hello");
    assert!(text_sent.attachments.is_none());
    assert_eq!(
        m.prepare_resend(
            CONV,
            bare_id,
            &format!("error:{bare_id}"),
            true,
            &[bare],
            &[]
        ),
        ResendOutcome::Ignored
    );
    assert!(!m.error_row(CONV, bare_id).unwrap().resent);

    let multi_id = "88888888-8888-4888-8888-888888888888";
    let multi = user_item(
        multi_id,
        "Keep text",
        3,
        vec![failed_attachment(), failed_attachment()],
        None,
    );
    let multi_err = chat_error(
        Some(CONV),
        Some(multi_id),
        RUN_FAILED_CODE,
        "boom",
        None,
        None,
    );
    m.on_error(CONV, &multi_err, 30);
    assert!(visible_can_resend(&m, &multi));
    let ResendOutcome::Send(sent) = m.prepare_resend(
        CONV,
        multi_id,
        &format!("error:{multi_id}"),
        true,
        &[multi],
        &[],
    ) else {
        panic!("expected resend");
    };
    assert_eq!(sent.text, "Keep text");
    assert!(sent.attachments.is_none());
    assert_eq!(
        m.notice(CONV, &sent.message_id),
        Some("2 attachments weren’t resent")
    );

    let attachment_only_id = "99999999-9999-4999-8999-999999999999";
    let attachment_only = user_item(
        attachment_only_id,
        " \t\n ",
        4,
        vec![uploaded_attachment()],
        None,
    );
    let attachment_only_err = chat_error(
        Some(CONV),
        Some(attachment_only_id),
        RUN_FAILED_CODE,
        "boom",
        None,
        None,
    );
    m.on_error(CONV, &attachment_only_err, 40);
    assert!(visible_can_resend(&m, &attachment_only));
    let ResendOutcome::Send(sent) = m.prepare_resend(
        CONV,
        attachment_only_id,
        &format!("error:{attachment_only_id}"),
        true,
        &[attachment_only],
        &[],
    ) else {
        panic!("expected attachment-only resend");
    };
    let mut expected_attachment = uploaded_attachment();
    expected_attachment.uploaded = None;
    assert_eq!(sent.attachments, Some(vec![expected_attachment]));

    let derived = resend_id(MSG);
    let history_items = vec![
        original.clone(),
        user_item(&derived, "Hello", 4, vec![], None),
    ];
    assert!(m.on_history(CONV, &history_items, true, 50));
    assert!(m.error_row(CONV, MSG).unwrap().resent);
    assert_eq!(
        m.prepare_resend(
            CONV,
            MSG,
            &format!("error:{MSG}"),
            true,
            &history_items,
            &[]
        ),
        ResendOutcome::Ignored
    );
}

#[test]
fn typing_follows_host_frames_alone_and_lapses_30_s_after_the_last_one() {
    let mut m = Machine::with_locale(Locale::En);
    let t0 = 1_000_000;
    m.on_session_opened(None);
    m.on_sent(CONV, MSG, t0);
    m.on_run_started(CONV, MSG, t0 + 10);
    assert!(m.is_typing(CONV, t0 + 10));
    assert!(m.is_awaiting(CONV, t0 + 10));
    assert!(!m.is_stalled(CONV, t0 + 10));

    m.on_reply(CONV);
    assert!(!m.is_typing(CONV, t0 + 1_000));
    assert!(!m.is_awaiting(CONV, t0 + 1_000));
    assert_eq!(m.state(CONV), TurnState::Replied);
    m.on_tool(CONV, t0 + 1_500);
    assert!(!m.is_typing(CONV, t0 + 1_500));
    m.on_typing(CONV, true, t0 + 3_000);
    assert!(m.is_typing(CONV, t0 + 3_000));
    assert_eq!(m.state(CONV), TurnState::Running);
    m.on_reply(CONV);
    assert!(!m.is_typing(CONV, t0 + 4_000));
    assert!(!m.due(t0 + 4_000 + TYPING_TIMEOUT_MS));

    let t1 = t0 + 60_000;
    m.on_typing(CONV, true, t1);
    m.on_session_lost();
    m.on_session_opened(None);
    m.on_tool(CONV, t1 + 20_000);
    let lapse = t1 + TYPING_TIMEOUT_MS;
    assert!(m.is_typing(CONV, lapse - 1));
    assert!(!m.due(lapse - 1));
    assert!(!m.is_typing(CONV, lapse));
    assert!(!m.is_awaiting(CONV, lapse));
    assert!(m.due(lapse));
    assert!(m.tick(lapse));
    assert_eq!(m.state(CONV), TurnState::Replied);
    assert!(!m.due(lapse + 1));

    let t2 = t1 + 100_000;
    m.on_run_started(CONV, MSG, t2);
    m.on_session_lost();
    assert!(m.is_typing(CONV, t2 + TYPING_TIMEOUT_MS - 1));
    assert!(m.tick(t2 + TYPING_TIMEOUT_MS));
    assert!(!m.is_typing(CONV, t2 + TYPING_TIMEOUT_MS));
    assert!(!m.is_stalled(CONV, t2 + TYPING_TIMEOUT_MS));
    assert!(!m.due(t2 + AWAITING_WINDOW_MS));
    m.on_session_opened(None);
    assert!(!m.is_typing(CONV, t2 + TYPING_TIMEOUT_MS + 1));

    let t3 = t2 + AWAITING_WINDOW_MS;
    m.on_run_started(CONV, MSG, t3);
    let stall = t3 + STALL_TIMEOUT_MS;
    let mut keepalive = t3;
    while keepalive + 8_000 < stall {
        keepalive += 8_000;
        m.on_typing(CONV, true, keepalive);
        assert!(!m.tick(keepalive));
    }
    assert!(!m.is_stalled(CONV, stall - 1));
    assert!(m.tick(stall));
    assert!(m.is_typing(CONV, stall));
    assert!(m.is_stalled(CONV, stall));
    m.on_tool(CONV, stall + 1_000);
    assert!(!m.is_stalled(CONV, stall + 1_000));
    assert!(m.is_typing(CONV, stall + 1_000));
    assert!(!m.is_typing(CONV, keepalive + TYPING_TIMEOUT_MS));

    m.on_run_started(CONV, MSG, stall + 2_000);
    assert!(m.is_typing(CONV, stall + 2_000));
    m.clear();
    assert!(!m.is_typing(CONV, stall + 2_000));
    assert!(!m.is_stalled(CONV, stall + 2_000));
    assert!(!m.is_awaiting(CONV, stall + 2_000));
}

#[test]
fn session_report_outside_open_conversation_attention_merge_and_persistence() {
    let mut m = Machine::with_locale(Locale::En);
    m.on_session_opened(Some(vec![
        FAILURE_REASONS_CAPABILITY.into(),
        SESSION_REPORT_CAPABILITY.into(),
    ]));

    let err = chat_error(
        Some(CONV_OTHER),
        Some(MSG),
        RUN_FAILED_CODE,
        INTERRUPTED_RAW_MESSAGE,
        Some(INTERRUPTED_REASON),
        None,
    );
    assert!(m.on_error(CONV_OTHER, &err, 2_000));
    assert!(m.needs_attention(CONV_OTHER));

    m.on_read_cursor(&ReadCursor {
        conv_id: CONV_OTHER.into(),
        message_id: QUOTED.into(),
        ts: 1_500,
        unread: false,
    });
    assert!(m.needs_attention(CONV_OTHER));

    let raw_items = vec![
        user_item(MSG, "Check status", 1_000, vec![], None),
        user_item(&resend_id(MSG), "Check status", 3_000, vec![], None),
    ];
    let base_items: Vec<yorozu_core::Item> = raw_items
        .iter()
        .map(|i| yorozu_core::Item {
            sender_device_id: None,
            sender_device_name: None,
            id: i.id.clone(),
            kind: i.kind.clone(),
            text: i.display_text(),
            tools: vec![],
            mark: None,
            run_failed: false,
            notice: None,
            failure: None,
            presentation: None,
            reaction_pending: false,
            reactions: None,
            attachments: Vec::new(),
        })
        .collect();

    let merged = m.merge_open_items(CONV_OTHER, base_items, &raw_items, &[], true);
    assert_eq!(merged.len(), 3);
    assert_eq!(merged[0].id, MSG);
    assert_eq!(merged[1].kind, "error");
    assert_eq!(merged[1].id, format!("error:{MSG}"));
    assert_eq!(merged[2].id, resend_id(MSG));

    let dir = std::env::temp_dir().join(format!("yorozu-liveness-{}", uuid::Uuid::new_v4()));
    assert!(m.on_history(CONV_OTHER, &raw_items, true, 3_500));
    assert!(!m.needs_attention(CONV_OTHER));
    m.save_file(&dir, "k").unwrap();

    let mut reloaded = Machine::with_locale(Locale::En);
    reloaded.load_file(&dir, "k").unwrap();
    let row = reloaded.error_row(CONV_OTHER, MSG).unwrap();
    assert_eq!(row.error_code.as_deref(), Some(RUN_FAILED_CODE));
    assert_eq!(row.reason.as_deref(), Some(INTERRUPTED_REASON));
    assert!(row.resent);
    assert!(!reloaded.needs_attention(CONV_OTHER));

    let mut keep = HashSet::new();
    keep.insert(MSG.to_owned());
    assert!(!reloaded.without_stray_errors(CONV_OTHER, &keep));
    assert!(reloaded.error_row(CONV_OTHER, MSG).is_some());

    keep.clear();
    assert!(reloaded.without_stray_errors(CONV_OTHER, &keep));
    assert!(reloaded.error_row(CONV_OTHER, MSG).is_none());

    Machine::wipe_file(&dir).unwrap();
    let _ = std::fs::remove_dir_all(&dir);
}

fn open_items_for(m: &Machine, conv: &str) -> Vec<yorozu_core::Item> {
    m.merge_open_items(conv, vec![], &[], &[], true)
}

fn temp_dir() -> std::path::PathBuf {
    std::env::temp_dir().join(format!("yorozu-liveness-{}", uuid::Uuid::new_v4()))
}

fn resent_user_item(id: &str) -> yorozu_core::Item {
    yorozu_core::Item {
        id: id.into(),
        kind: "user".into(),
        text: "Resent text".into(),
        tools: vec![],
        mark: None,
        run_failed: false,
        notice: None,
        failure: None,
        presentation: None,
        reaction_pending: false,
        reactions: None,
        attachments: vec![],
        sender_device_id: None,
        sender_device_name: None,
    }
}

#[test]
fn legacy_unscoped_notices_are_omitted_but_saved_failures_remain_visible() {
    let dir = temp_dir();
    std::fs::create_dir_all(&dir).unwrap();
    let derived = resend_id(MSG);
    let failure_id = format!("error:{QUOTED}");
    let legacy = json!({
        "pairing": "k",
        "errors": {
            (CONV): [{"id": failure_id, "text": "An earlier failure", "ts": 1}]
        },
        "notices": {(derived.clone()): "1 attachment wasn’t resent"}
    });
    std::fs::write(
        dir.join("liveness.json"),
        serde_json::to_vec(&legacy).unwrap(),
    )
    .unwrap();
    let mut m = Machine::with_locale(Locale::En);
    m.load_file(&dir, "k").unwrap();
    std::fs::remove_dir_all(dir).unwrap();

    for conv in [CONV, CONV_OTHER] {
        let items = m.merge_open_items(conv, vec![resent_user_item(&derived)], &[], &[], true);
        let user_row = items.iter().find(|item| item.id == derived).unwrap();
        assert_eq!(user_row.notice, None);
        let failure = items.iter().find(|item| item.id == failure_id);
        if conv == CONV {
            let failure = failure.unwrap();
            assert_eq!(failure.kind, "error");
            assert_eq!(failure.text, "An earlier failure");
        } else {
            assert!(failure.is_none());
        }
    }
}

fn check_forget_conversation_removes_saved_notices(keep_erased_error: bool) {
    let mut m = Machine::with_locale(Locale::En);
    let derived = resend_id(MSG);
    let notice = Some("1 attachment wasn’t resent");

    // Create actual resend notices in two independent conversations with the
    // same derived message ID. The second conversation is our retention control.
    for conv in [CONV, CONV_OTHER] {
        let err = chat_error(Some(conv), Some(MSG), RUN_FAILED_CODE, "failed", None, None);
        assert!(m.on_error(conv, &err, 100));
        let original = user_item(MSG, "Keep text", 1, vec![failed_attachment()], None);
        assert!(matches!(
            m.prepare_resend(conv, MSG, &format!("error:{MSG}"), true, &[original], &[]),
            ResendOutcome::Send(sent) if sent.message_id == derived
        ));
        assert_eq!(m.notice(conv, &derived), notice);
        assert!(m.error_row(conv, MSG).is_some());
    }
    if !keep_erased_error {
        // A history update can remove the old failed row while leaving the
        // explanatory notice on the derived resend.
        assert!(m.without_stray_errors(CONV, &HashSet::new()));
        assert!(m.error_row(CONV, MSG).is_none());
        assert_eq!(m.notice(CONV, &derived), notice);
    }

    let dir = temp_dir();
    m.save_file(&dir, "k").unwrap();
    let mut opened = Machine::with_locale(Locale::En);
    opened.load_file(&dir, "k").unwrap();
    assert_eq!(opened.notice(CONV, &derived), notice);
    assert_eq!(opened.error_row(CONV, MSG).is_some(), keep_erased_error);

    // Mirror both driver forget paths: only persist if durable state changed.
    let changed = opened.forget_conversation(CONV);
    if changed {
        opened.save_file(&dir, "k").unwrap();
    }
    let mut relaunched = Machine::with_locale(Locale::En);
    relaunched.load_file(&dir, "k").unwrap();
    std::fs::remove_dir_all(dir).unwrap();

    assert!(changed, "notice removal alone must trigger persistence");
    for machine in [&opened, &relaunched] {
        assert_eq!(machine.notice(CONV, &derived), None);
        assert!(machine.error_row(CONV, MSG).is_none());
        assert_eq!(machine.notice(CONV_OTHER, &derived), notice);
        assert!(machine.error_row(CONV_OTHER, MSG).is_some());
    }
    assert!(!relaunched.forget_conversation(CONV));
}

#[test]
fn forget_conversation_persists_erasure_of_notice_only() {
    check_forget_conversation_removes_saved_notices(false);
}

#[test]
fn forget_conversation_persists_erasure_of_notice_and_error() {
    check_forget_conversation_removes_saved_notices(true);
}

#[test]
fn retried_message_drops_its_rejected_error_row_and_survives_reload() {
    let mut m = Machine::with_locale(Locale::En);
    let rejected = chat_error(Some(CONV), Some(MSG), "bad_request", "no", None, None);
    assert!(m.on_error(CONV, &rejected, 2_000));
    let other = chat_error(Some(CONV_OTHER), Some(MSG), "bad_request", "no", None, None);
    assert!(m.on_error(CONV_OTHER, &other, 2_000));
    assert!(m.needs_attention(CONV));
    assert_eq!(open_items_for(&m, CONV).len(), 1);

    assert!(m.forget_message(CONV, MSG));
    assert!(!m.forget_message(CONV, MSG));
    assert!(open_items_for(&m, CONV).iter().all(|i| i.kind != "error"));
    assert!(!m.needs_attention(CONV));
    assert!(m.error_row(CONV_OTHER, MSG).is_some());

    let dir = temp_dir();
    m.save_file(&dir, "k").unwrap();
    let mut reloaded = Machine::with_locale(Locale::En);
    reloaded.load_file(&dir, "k").unwrap();
    assert!(open_items_for(&reloaded, CONV)
        .iter()
        .all(|i| i.kind != "error"));
    assert!(!reloaded.needs_attention(CONV));
    assert!(reloaded.error_row(CONV_OTHER, MSG).is_some());
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn forget_message_keeps_the_resent_source_row() {
    let mut m = Machine::with_locale(Locale::En);
    let err = chat_error(
        Some(CONV),
        Some(MSG),
        RUN_FAILED_CODE,
        INTERRUPTED_RAW_MESSAGE,
        Some(INTERRUPTED_REASON),
        None,
    );
    assert!(m.on_error(CONV, &err, 2_000));
    let raw = vec![user_item(MSG, "hi", 1_000, vec![], None)];
    m.prepare_resend(CONV, MSG, &format!("error:{MSG}"), true, &raw, &[]);
    assert!(m.error_row(CONV, MSG).unwrap().resent);
    assert!(!m.forget_message(CONV, MSG));
    assert!(m.error_row(CONV, MSG).is_some());
}

#[test]
fn failed_save_returns_an_error_and_keeps_rows_in_memory() {
    let mut m = Machine::with_locale(Locale::En);
    let err = chat_error(
        Some(CONV),
        Some(MSG),
        RUN_FAILED_CODE,
        INTERRUPTED_RAW_MESSAGE,
        Some(INTERRUPTED_REASON),
        None,
    );
    assert!(m.on_error(CONV, &err, 2_000));
    let dir = temp_dir();
    std::fs::write(&dir, b"not a directory").unwrap();
    assert!(m.save_file(&dir, "k").is_err());
    assert!(m.error_row(CONV, MSG).is_some());
    assert!(m.needs_attention(CONV));
    let _ = std::fs::remove_file(&dir);
}

#[cfg(windows)]
#[test]
fn locked_staging_file_does_not_discard_the_last_saved_transcript() {
    use std::os::windows::fs::OpenOptionsExt;
    use windows::Win32::Storage::FileSystem::{FILE_SHARE_READ, FILE_SHARE_WRITE};

    let mut m = Machine::with_locale(Locale::En);
    let old = chat_error(Some(CONV), Some(MSG), "bad_request", "old", None, None);
    assert!(m.on_error(CONV, &old, 2_000));
    let dir = temp_dir();
    m.save_file(&dir, "k").unwrap();
    let file = dir.join("liveness.json");
    let contents = std::fs::read(&file).unwrap();

    let staging = std::fs::OpenOptions::new()
        .create_new(true)
        .read(true)
        .write(true)
        .share_mode((FILE_SHARE_READ | FILE_SHARE_WRITE).0)
        .open(dir.join("liveness.json.tmp"))
        .unwrap();
    let new = chat_error(
        Some(CONV_OTHER),
        Some(MSG),
        "bad_request",
        "new",
        None,
        None,
    );
    assert!(m.on_error(CONV_OTHER, &new, 3_000));
    let attempted = m.save_file(&dir, "k");
    let staged_size = staging.metadata().unwrap().len();
    drop(staging);

    assert!(staged_size > 0);
    assert!(attempted.is_err());
    assert_eq!(std::fs::read(&file).unwrap(), contents);
    let mut reloaded = Machine::with_locale(Locale::En);
    reloaded.load_file(&dir, "k").unwrap();
    assert!(reloaded.error_row(CONV, MSG).is_some());
    assert!(reloaded.error_row(CONV_OTHER, MSG).is_none());

    m.save_file(&dir, "k").unwrap();
    reloaded.load_file(&dir, "k").unwrap();
    assert!(reloaded.error_row(CONV_OTHER, MSG).is_some());
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn load_reports_unreadable_data_but_not_a_missing_file() {
    let dir = temp_dir();
    let mut m = Machine::with_locale(Locale::En);
    assert!(m.load_file(&dir, "k").is_ok());
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("liveness.json"), b"{broken").unwrap();
    assert!(m.load_file(&dir, "k").is_err());
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn rows_saved_under_another_pairing_never_load() {
    let mut m = Machine::with_locale(Locale::En);
    let err = chat_error(Some(CONV), Some(MSG), "bad_request", "no", None, None);
    assert!(m.on_error(CONV, &err, 2_000));
    let dir = temp_dir();
    m.save_file(&dir, "old").unwrap();

    let mut next = Machine::with_locale(Locale::En);
    next.load_file(&dir, "new").unwrap();
    assert!(next.error_row(CONV, MSG).is_none());
    assert!(!next.needs_attention(CONV));
    assert!(!dir.join("liveness.json").exists());
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn decode_yorozuwire_session_report_and_failure_reason_fixtures() {
    let client = PeerInfo::client("Desktop");
    assert!(client.capabilities.contains(&"unversioned-wire".to_owned()));
    assert!(client
        .capabilities
        .contains(&FAILURE_REASONS_CAPABILITY.to_owned()));
    assert!(client
        .capabilities
        .contains(&SESSION_REPORT_CAPABILITY.to_owned()));

    let peer_bytes = serde_json::to_vec(&json!({
        "kind": "peer_info",
        "data": {
            "protocolMin": 3,
            "protocolMax": 3,
            "app": "yorozu",
            "capabilities": ["failure-reasons", "session-report", "someday"],
            "x": true
        }
    }))
    .unwrap();
    let Envelope::PeerInfo(peer) = Envelope::decode(&peer_bytes).unwrap() else {
        panic!("expected peer_info");
    };
    assert_eq!(
        peer.capabilities,
        vec!["failure-reasons", "session-report", "someday"]
    );

    let old_host_bytes = serde_json::to_vec(&json!({
        "kind": "peer_info",
        "data": {
            "protocolMin": 3,
            "protocolMax": 3,
            "app": "yorozu",
            "capabilities": ["unversioned-wire"]
        }
    }))
    .unwrap();
    let Envelope::PeerInfo(old_host) = Envelope::decode(&old_host_bytes).unwrap() else {
        panic!("expected peer_info");
    };
    let mut old_machine = Machine::with_locale(Locale::En);
    old_machine.on_session_opened(Some(old_host.capabilities));
    assert!(!old_machine.host_supports(SESSION_REPORT_CAPABILITY));
    assert!(!old_machine.host_supports(FAILURE_REASONS_CAPABILITY));
    old_machine.on_sent(CONV, MSG, 1_000);
    assert!(old_machine.is_awaiting(CONV, 1_000));
    assert!(old_machine.errors(CONV).is_empty());

    let signin_bytes = serde_json::to_vec(&json!({
        "kind": "error",
        "data": {
            "code": "run_failed",
            "message": "Couldn't sign in to openai.",
            "convId": CONV,
            "messageId": MSG,
            "reason": "signin_expired",
            "provider": "openai",
            "someday": {"a": 1}
        }
    }))
    .unwrap();
    assert_eq!(
        Envelope::decode(&signin_bytes),
        Some(Envelope::MessageError(ChatError {
            conv_id: Some(CONV.into()),
            message_id: Some(MSG.into()),
            code: "run_failed".into(),
            message: "Couldn't sign in to openai.".into(),
            reason: Some("signin_expired".into()),
            provider: Some("openai".into()),
        }))
    );

    let plain_bytes = serde_json::to_vec(&json!({
        "kind": "error",
        "data": {
            "code": "run_failed",
            "message": "boom",
            "messageId": MSG
        }
    }))
    .unwrap();
    assert_eq!(
        Envelope::decode(&plain_bytes),
        Some(Envelope::MessageError(ChatError {
            conv_id: None,
            message_id: Some(MSG.into()),
            code: "run_failed".into(),
            message: "boom".into(),
            reason: None,
            provider: None,
        }))
    );

    let interrupted_bytes = serde_json::to_vec(&json!({
        "kind": "error",
        "data": {
            "code": "run_failed",
            "message": "interrupted by a host restart",
            "convId": CONV,
            "messageId": MSG,
            "reason": "interrupted"
        }
    }))
    .unwrap();
    assert_eq!(
        Envelope::decode(&interrupted_bytes),
        Some(Envelope::MessageError(ChatError {
            conv_id: Some(CONV.into()),
            message_id: Some(MSG.into()),
            code: "run_failed".into(),
            message: "interrupted by a host restart".into(),
            reason: Some("interrupted".into()),
            provider: None,
        }))
    );

    let history_bytes = serde_json::to_vec(&json!({
        "kind": "history",
        "data": {
            "convId": CONV,
            "more": false,
            "rev": 1,
            "items": [{
                "kind": "user",
                "id": MSG,
                "seq": 1,
                "ts": 100,
                "text": "Summarise",
                "attachments": [{"id": ATT_OK, "name": "a.png", "mime": "image/png", "size": 3}],
                "replyTo": {"messageId": QUOTED, "text": "quoted line"}
            }]
        }
    }))
    .unwrap();
    let Envelope::History(page) = Envelope::decode(&history_bytes).unwrap() else {
        panic!("expected history");
    };
    let items = page.items.unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0].attachments[0].id, ATT_OK);
    assert_eq!(items[0].attachments[0].mime, "image/png");
    assert_eq!(items[0].attachments[0].size, 3);
    assert_eq!(
        items[0].reply_to,
        Some(ReplyTo {
            message_id: QUOTED.into(),
            text: Some("quoted line".into()),
        })
    );

    let resent_msg = Message {
        conv_id: CONV.into(),
        message_id: resend_id(MSG),
        text: "Summarise".into(),
        attachments: Some(vec![Attachment {
            id: ATT_OK.into(),
            name: "a.png".into(),
            mime: "image/png".into(),
            size: 3,
            uploaded: None,
            failure: None,
        }]),
        reply_to: Some(ReplyTo {
            message_id: QUOTED.into(),
            text: Some("quoted line".into()),
        }),
    };
    let encoded_resent = serde_json::to_vec(&Envelope::Message(resent_msg.clone())).unwrap();
    assert_eq!(
        Envelope::decode(&encoded_resent),
        Some(Envelope::Message(resent_msg.clone()))
    );

    let plain_encoded =
        serde_json::to_value(Envelope::Message(plain_message(CONV, MSG, "hi"))).unwrap();
    assert_eq!(
        plain_encoded,
        json!({"kind": "message", "data": {"convId": CONV, "messageId": MSG, "text": "hi"}})
    );

    let mut outbox = outbox::Machine::default();
    outbox.step(outbox::Event::SessionOpened);
    let attach_only = Message {
        conv_id: CONV.into(),
        message_id: resend_id(MSG),
        text: String::new(),
        attachments: resent_msg.attachments,
        reply_to: None,
    };
    let effects = outbox.step(outbox::Event::Send(attach_only.clone()));
    assert_eq!(effects, vec![outbox::Effect::Send(attach_only)]);

    assert_eq!(
        Envelope::decode(br#"{"kind":"session_report","data":{"items":[]}}"#),
        Some(Envelope::Unknown)
    );
}
