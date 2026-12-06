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
