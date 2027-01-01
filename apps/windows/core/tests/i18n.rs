use yorozu_core::i18n::{
    format, format_named, format_named_template, format_positional, lookup, Arg, Locale,
};

#[test]
fn resolves_all_shipped_locales_and_chinese_scripts() {
    assert_eq!(Locale::resolve(["en-US"]), Locale::En);
    assert_eq!(Locale::resolve(["ja-JP"]), Locale::Ja);
    assert_eq!(Locale::resolve(["ja_JP.UTF-8"]), Locale::Ja);
    assert_eq!(Locale::resolve(["zh-Hans"]), Locale::ZhHans);
    assert_eq!(Locale::resolve(["zh-Hans-TW"]), Locale::ZhHans);
    assert_eq!(Locale::resolve(["zh-CN"]), Locale::ZhHans);
    assert_eq!(Locale::resolve(["zh-SG"]), Locale::ZhHans);
    assert_eq!(Locale::resolve(["zh"]), Locale::ZhHans);
    assert_eq!(Locale::resolve(["zh-Hant"]), Locale::ZhHant);
    assert_eq!(Locale::resolve(["zh-Hant-CN"]), Locale::ZhHant);
    assert_eq!(Locale::resolve(["zh-TW"]), Locale::ZhHant);
    assert_eq!(Locale::resolve(["zh-HK"]), Locale::ZhHant);
    assert_eq!(Locale::resolve(["zh-MO"]), Locale::ZhHant);
    assert_eq!(Locale::resolve(["zh-CN-x-tw"]), Locale::ZhHans);
    assert_eq!(Locale::resolve(["zh-TW-u-ca-chinese"]), Locale::ZhHant);
    assert_eq!(Locale::resolve(["ko-KR"]), Locale::Ko);
    assert_eq!(Locale::resolve(["es-MX"]), Locale::Es);
    assert_eq!(Locale::resolve(["fr-CA"]), Locale::Fr);
    assert_eq!(Locale::resolve(["de-AT"]), Locale::De);
    assert_eq!(Locale::resolve(["pt-BR"]), Locale::PtBr);
    assert_eq!(Locale::resolve(["pt-PT"]), Locale::PtBr);
    assert_eq!(Locale::resolve(["pt"]), Locale::PtBr);
    assert_eq!(Locale::resolve(["it-IT", "ko-KR", "en-US"]), Locale::Ko);
    assert_eq!(Locale::resolve(["it-IT", "ru-RU"]), Locale::En);
    assert_eq!(Locale::resolve(["C"]), Locale::En);
    assert_eq!(Locale::resolve(["", "  "]), Locale::En);
    assert_eq!(Locale::resolve(std::iter::empty::<&str>()), Locale::En);
}

#[test]
fn loads_all_nine_catalogs_and_falls_back_to_english_then_key() {
    for locale in Locale::ALL {
        assert!(!lookup(locale, "Settings").is_empty(), "{}", locale.code());
    }
    assert_eq!(lookup(Locale::En, "Settings"), "Settings");
    assert_eq!(lookup(Locale::Ja, "Settings"), "設定");
    assert_eq!(lookup(Locale::ZhHans, "Settings"), "设置");
    assert_eq!(lookup(Locale::ZhHant, "Settings"), "設定");
    assert_eq!(lookup(Locale::Ko, "Settings"), "설정");
    assert_eq!(lookup(Locale::Es, "Settings"), "Ajustes");
    assert_eq!(lookup(Locale::Fr, "Settings"), "Réglages");
    assert_eq!(lookup(Locale::De, "Settings"), "Einstellungen");
    assert_eq!(lookup(Locale::PtBr, "Settings"), "Ajustes");

    assert_eq!(
        lookup(Locale::En, "Yorozu finished."),
        "Your host is back online."
    );
    assert_eq!(
        lookup(Locale::Ja, "Yorozu finished."),
        "ホストがオンラインに戻りました。"
    );

    assert_eq!(lookup(Locale::Ja, "Details"), "詳細");
    assert_eq!(lookup(Locale::Fr, "Details"), "Details");
    assert_eq!(lookup(Locale::De, "Details"), "Details");

    assert_eq!(
        lookup(Locale::Ja, "untranslated-custom-key"),
        "untranslated-custom-key"
    );
}

#[test]
fn formats_sequential_positional_escaped_and_named_placeholders_in_one_pass() {
    assert_eq!(
        format(Locale::En, "Version %@", &[Arg::from("0.15.0 (abc1234)")]),
        "Version 0.15.0 (abc1234)"
    );
    assert_eq!(
        format(Locale::Ja, "Version %@", &[Arg::from("0.15.0 (abc1234)")]),
        "バージョン 0.15.0 (abc1234)"
    );
    assert_eq!(
        format(
            Locale::Ja,
            "Paused at %@ of %@",
            &[Arg::from("4 MB"), Arg::from("10 MB")]
        ),
        "一時停止中（10 MB 中 4 MB）"
    );
    assert_eq!(
        format(
            Locale::En,
            "Paused at %@ of %@",
            &[Arg::from("4 MB"), Arg::from("10 MB")]
        ),
        "Paused at 4 MB of 10 MB"
    );
    assert_eq!(
        format(
            Locale::Ja,
            "The model is %@ by %@, under the %@ license.",
            &[Arg::from("Whisper"), Arg::from("OpenAI"), Arg::from("MIT")]
        ),
        "モデルは OpenAI の Whisper で、MIT ライセンスです。"
    );

    assert_eq!(
        format_positional("%lld%% complete (%@)", &[Arg::from(50), Arg::from("ok")]),
        "50% complete (ok)"
    );
    assert_eq!(
        format_positional("50% off %@", &[Arg::from("today")]),
        "50% off today"
    );
    assert_eq!(
        format_positional("Value: %@", &[Arg::from("%@ %1$@ %%")]),
        "Value: %@ %1$@ %%"
    );
    assert_eq!(
        format_positional(
            "%1$@ and %2$@ and %9999999999999999999999$@",
            &[Arg::from("A")]
        ),
        "A and %2$@ and %9999999999999999999999$@"
    );
    assert_eq!(
        format_named_template(
            "Hello {name}, {{literal}} {missing}",
            &[("name", Arg::from("{other}")), ("other", Arg::from("NO"))]
        ),
        "Hello {other}, {literal} {missing}"
    );
    assert_eq!(
        format_named(Locale::Ja, "Custom {host}", &[("host", Arg::from("mini"))]),
        "Custom mini"
    );
}

#[test]
fn selects_plurals_per_locale() {
    assert_eq!(
        format(Locale::En, "%lld tool calls", &[Arg::from(0)]),
        "0 tool calls"
    );
    assert_eq!(
        format(Locale::En, "%lld tool calls", &[Arg::from(1)]),
        "1 tool call"
    );
    assert_eq!(
        format(Locale::En, "%lld tool calls", &[Arg::from(3)]),
        "3 tool calls"
    );
    assert_eq!(
        format(Locale::Ja, "%lld tool calls", &[Arg::from(1)]),
        "ツール呼び出し 1 件"
    );
    assert_eq!(
        format(Locale::Ja, "%lld tool calls", &[Arg::from(3)]),
        "ツール呼び出し 3 件"
    );
    assert_eq!(
        format(Locale::Fr, "%lld tool calls", &[Arg::from(0)]),
        "0 appel d’outil"
    );
    assert_eq!(
        format(Locale::Fr, "%lld tool calls", &[Arg::from(1)]),
        "1 appel d’outil"
    );
    assert_eq!(
        format(Locale::Fr, "%lld tool calls", &[Arg::from(2)]),
        "2 appels d’outils"
    );
    assert_eq!(
        format(Locale::PtBr, "%lld tool calls", &[Arg::from(1)]),
        "1 chamada de ferramenta"
    );
    assert_eq!(
        format(Locale::PtBr, "%lld tool calls", &[Arg::from(2)]),
        "2 chamadas de ferramentas"
    );
}

#[test]
fn pairing_notices_and_desktop_keys_fall_back_to_english_across_all_locales() {
    for &notice in yorozu_core::pairing::ALL_NOTICES.iter() {
        for locale in Locale::ALL {
            assert_eq!(
                yorozu_core::pairing::text(locale, notice),
                notice,
                "{} fallback mismatch for {notice}",
                locale.code()
            );
        }
    }
    assert_eq!(
        lookup(Locale::Ja, yorozu_core::outbox::TOO_LONG),
        yorozu_core::outbox::TOO_LONG
    );
    assert_eq!(
        lookup(Locale::Fr, yorozu_core::devices::LOST_INVITE),
        yorozu_core::devices::LOST_INVITE
    );
    assert_eq!(
        lookup(Locale::De, yorozu_core::reactions::NOT_SENT),
        yorozu_core::reactions::NOT_SENT
    );
}

#[test]
fn replaced_status_and_mac_pairing_notices_resolve_through_the_catalogs_in_english() {
    use std::collections::HashMap;
    let desktop: HashMap<String, String> =
        serde_json::from_str(include_str!("../../app/src/i18n/desktop/en.json")).unwrap();
    let generated: HashMap<String, serde_json::Value> =
        serde_json::from_str(include_str!("../../app/src/i18n/en.json")).unwrap();

    let replaced = yorozu_core::connection::Machine {
        state: yorozu_core::connection::State::Idle(Some(
            yorozu_core::connection::Terminal::Replaced,
        )),
        ..yorozu_core::connection::Machine::new(yorozu_core::store::Standing::Known)
    };
    assert_eq!(
        yorozu_core::status::text_for(Locale::En, &replaced).as_deref(),
        Some("Yorozu is open on this Mac in the other app. Quit it to use this one.")
    );

    #[allow(unused_mut)]
    let mut desktop_only = vec![(
        yorozu_core::pairing::S14,
        "Yorozu is open on this Mac in the other app. Quit it to use this one.",
    )];
    #[allow(unused_mut)]
    let mut shared: Vec<(&str, &str)> = Vec::new();
    #[cfg(target_os = "macos")]
    {
        use yorozu_core::{import_macos as m, local_pair as l};
        desktop_only.extend([
            (m::NOTICE_UNAVAILABLE, "Couldn't import a pairing from the Yorozu Mac app. You can pair as a new device instead."),
            (m::NOTICE_DENIED, "Keychain access was denied. You can pair as a new device or try again later."),
            (m::NOTICE_TIMEOUT, "Timed out waiting for Keychain access. If a macOS Keychain dialog is still open, dismiss it before retrying the import or pairing as a new device."),
            (m::NOTICE_REVOKED, "Your host no longer accepts the pairing this app copied from the Yorozu Mac app, so the copy was removed. The Mac app may have to pair again too. Pair this app as a new device."),
            (m::NOTICE_FORGOTTEN, "This app forgot its copy of the Yorozu Mac app's pairing. The Mac app is still paired and still listed on your host; removing that device there signs out the Mac app too."),
            (m::NOTICE_BUSY, "This Mac hasn't finished the earlier Keychain request, so this link isn't paired yet. Confirm again in a moment; if a macOS Keychain dialog is open, dismiss it first."),
            (m::NOTICE_DIALOG_OPEN, "Dismiss the outstanding macOS Keychain dialog before trying again."),
        ]);
        shared.extend([
            (l::NOTICE_NOT_FOUND, "No OpenClaw Gateway with Yorozu was found on this Mac."),
            (l::NOTICE_HOST_FAILED, "The Gateway on this Mac couldn’t make a pairing code. Check `openclaw channels status`."),
            (l::NOTICE_FILE, "The Gateway on this Mac answered, but its pairing file couldn’t be read or doesn’t match it."),
        ]);
    }
    for (key, english) in desktop_only {
        assert_eq!(key, english);
        assert_eq!(desktop.get(key).map(String::as_str), Some(english));
        assert!(!generated.contains_key(key), "{key}");
        for locale in Locale::ALL {
            assert_eq!(lookup(locale, key), english, "{}", locale.code());
        }
    }
    for (key, english) in shared {
        assert_eq!(key, english);
        assert_eq!(generated.get(key).and_then(|v| v.as_str()), Some(english));
        assert!(!desktop.contains_key(key), "{key}");
        assert_eq!(lookup(Locale::En, key), english);
        assert_ne!(lookup(Locale::Ja, key), english);
    }
}

#[test]
fn core_machines_localize_xcstrings_keys_and_fall_back_for_desktop_only_text() {
    let connecting = yorozu_core::connection::Machine {
        state: yorozu_core::connection::State::Dialing,
        ..yorozu_core::connection::Machine::new(yorozu_core::store::Standing::Known)
    };
    assert_eq!(
        yorozu_core::status::text_for(Locale::En, &connecting).as_deref(),
        Some("Connecting…")
    );
    assert_eq!(
        yorozu_core::status::text_for(Locale::Ja, &connecting).as_deref(),
        Some(lookup(Locale::Ja, "Connecting…"))
    );
    assert_ne!(
        yorozu_core::status::text_for(Locale::Ja, &connecting),
        yorozu_core::status::text_for(Locale::En, &connecting)
    );
    let offline = yorozu_core::connection::Machine {
        state: yorozu_core::connection::State::Joined,
        ..yorozu_core::connection::Machine::new(yorozu_core::store::Standing::Known)
    };
    assert_eq!(
        yorozu_core::status::text_for(Locale::Ja, &offline).as_deref(),
        Some(yorozu_core::status::HOST_OFFLINE)
    );

    let err = yorozu_core::events::ChatError {
        conv_id: Some("c1".into()),
        message_id: Some("m1".into()),
        code: "run_failed".into(),
        message: "boom".into(),
        reason: None,
        provider: None,
    };
    let ja_row = yorozu_core::liveness::FailedRow::from_error_for(Locale::Ja, "c1", "m1", &err, 0);
    assert_eq!(
        ja_row.localized_text(Locale::Ja),
        format(Locale::Ja, "The agent run failed: %@", &[Arg::from("boom")])
    );
    assert_ne!(
        ja_row.localized_text(Locale::Ja),
        "The agent run failed: boom"
    );
    assert_eq!(
        yorozu_core::liveness::failure_note_for(Locale::Fr, Some("timed_out"), None)
            .map(|note| note.sentence)
            .as_deref(),
        Some(lookup(
            Locale::Fr,
            "The request timed out. Tap Resend to try again. If it keeps happening, check your host."
        ))
    );

    let sync_machine = yorozu_core::sync::Machine::default();
    let untitled = yorozu_core::model::Conversation {
        conv_id: "c1".into(),
        rev: None,
        updated_at: 0,
        title: None,
        archived: false,
        deleted: false,
        ..Default::default()
    };
    for locale in Locale::ALL {
        assert_eq!(
            sync_machine.title_for(locale, &untitled),
            lookup(locale, "New conversation")
        );
    }
    assert_ne!(
        sync_machine.title_for(Locale::Ja, &untitled),
        sync_machine.title_for(Locale::En, &untitled)
    );

    let missing_file = yorozu_core::transfer::TransferError::MissingLocalFile;
    assert_eq!(
        missing_file.localized(Locale::Ja),
        lookup(Locale::Ja, "The file is no longer on this device.")
    );
    assert_ne!(
        missing_file.localized(Locale::Ja),
        missing_file.localized(Locale::En)
    );
    let too_large = yorozu_core::transfer::TransferError::TooLarge {
        name: "a.bin".into(),
        size: 20,
        limit: 10,
    };
    assert_eq!(
        too_large.localized(Locale::Ja),
        "a.bin is 20 bytes; the limit is 10 bytes."
    );

    let mut item = yorozu_core::model::Item::live("agent", "i1", "", 0);
    item.attachments.push(yorozu_core::model::Attachment {
        id: "11111111-1111-4111-8111-111111111111".into(),
        name: "report.pdf".into(),
        mime: "application/pdf".into(),
        size: 10,
        uploaded: None,
        failure: None,
    });
    assert_eq!(
        item.compose_for(Locale::Ja, ""),
        "(Attachment: report.pdf; update Yorozu to open it.)"
    );
}

#[tokio::test]
async fn driver_with_locale_emits_localized_notices_and_status() {
    use std::sync::Arc;
    use yorozu_core::{
        driver::{Command, Driver, Options},
        platform::SystemPlatform,
        store::Protector,
    };

    struct NoStore;
    impl Protector for NoStore {
        fn protect(&self, _: &[u8]) -> std::io::Result<Vec<u8>> {
            Err(std::io::Error::other("unused"))
        }
        fn unprotect(&self, _: &[u8]) -> std::io::Result<Vec<u8>> {
            Err(std::io::Error::other("unused"))
        }
    }

    let dir = std::env::temp_dir().join(format!("yorozu-i18n-driver-{}", uuid::Uuid::new_v4()));
    let (handle, driver) = Driver::new(
        Arc::new(SystemPlatform { dir: dir.clone() }),
        Box::new(NoStore),
        Options::default(),
        "test",
        |_| {},
    );
    let driver = driver.with_locale(Locale::Ja);
    assert_eq!(handle.locale(), Locale::Ja);
    let task = tokio::spawn(driver.run());
    handle
        .command(Command::SubmitLink("not-a-link".into()))
        .unwrap();
    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    assert_eq!(
        handle.snapshot().notice.map(|n| n.text),
        Some(yorozu_core::pairing::S2.to_owned())
    );
    handle.command(Command::Quit).unwrap();
    task.await.unwrap();
    let _ = std::fs::remove_dir_all(dir);
}
