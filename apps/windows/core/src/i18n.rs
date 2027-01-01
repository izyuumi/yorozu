use serde::Deserialize;
use std::{
    collections::{BTreeMap, HashMap},
    fmt,
    sync::OnceLock,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Locale {
    En,
    Ja,
    ZhHans,
    ZhHant,
    Ko,
    Es,
    Fr,
    De,
    PtBr,
}

impl Locale {
    pub const DEFAULT: Self = Self::En;
    pub const ALL: [Self; 9] = [
        Self::En,
        Self::Ja,
        Self::ZhHans,
        Self::ZhHant,
        Self::Ko,
        Self::Es,
        Self::Fr,
        Self::De,
        Self::PtBr,
    ];

    pub const fn code(self) -> &'static str {
        match self {
            Self::En => "en",
            Self::Ja => "ja",
            Self::ZhHans => "zh-Hans",
            Self::ZhHant => "zh-Hant",
            Self::Ko => "ko",
            Self::Es => "es",
            Self::Fr => "fr",
            Self::De => "de",
            Self::PtBr => "pt-BR",
        }
    }

    pub fn resolve<I, S>(candidates: I) -> Self
    where
        I: IntoIterator<Item = S>,
        S: AsRef<str>,
    {
        for candidate in candidates {
            if let Some(matched) = resolve_single(candidate.as_ref()) {
                return matched;
            }
        }
        Self::DEFAULT
    }

    pub fn system() -> Self {
        Self::resolve(system_candidates())
    }
}

#[derive(Clone, Copy, Debug)]
pub enum Arg<'a> {
    Str(&'a str),
    Int(i64),
    Uint(u64),
    Float(f64),
}

impl Arg<'_> {
    fn as_plural_count(self) -> Option<f64> {
        match self {
            Self::Str(_) => None,
            Self::Int(n) => Some(n as f64),
            Self::Uint(n) => Some(n as f64),
            Self::Float(n) if n.is_finite() => Some(n),
            Self::Float(_) => None,
        }
    }
}

impl fmt::Display for Arg<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Str(s) => f.write_str(s),
            Self::Int(n) => write!(f, "{n}"),
            Self::Uint(n) => write!(f, "{n}"),
            Self::Float(n) => write!(f, "{n}"),
        }
    }
}

impl<'a> From<&'a str> for Arg<'a> {
    fn from(value: &'a str) -> Self {
        Self::Str(value)
    }
}

impl<'a> From<&'a String> for Arg<'a> {
    fn from(value: &'a String) -> Self {
        Self::Str(value.as_str())
    }
}

impl From<i32> for Arg<'_> {
    fn from(value: i32) -> Self {
        Self::Int(i64::from(value))
    }
}

impl From<i64> for Arg<'_> {
    fn from(value: i64) -> Self {
        Self::Int(value)
    }
}

impl From<isize> for Arg<'_> {
    fn from(value: isize) -> Self {
        Self::Int(value as i64)
    }
}

impl From<u32> for Arg<'_> {
    fn from(value: u32) -> Self {
        Self::Uint(u64::from(value))
    }
}

impl From<u64> for Arg<'_> {
    fn from(value: u64) -> Self {
        Self::Uint(value)
    }
}

impl From<usize> for Arg<'_> {
    fn from(value: usize) -> Self {
        Self::Uint(value as u64)
    }
}

impl From<f64> for Arg<'_> {
    fn from(value: f64) -> Self {
        Self::Float(value)
    }
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum Entry {
    Plain(String),
    Plural(BTreeMap<String, String>),
}

type Catalog = HashMap<String, Entry>;

fn parse_catalog(raw: &str) -> Catalog {
    serde_json::from_str(raw).expect("embedded i18n catalog must be valid JSON")
}

fn catalog(locale: Locale) -> &'static Catalog {
    static EN: OnceLock<Catalog> = OnceLock::new();
    static JA: OnceLock<Catalog> = OnceLock::new();
    static ZH_HANS: OnceLock<Catalog> = OnceLock::new();
    static ZH_HANT: OnceLock<Catalog> = OnceLock::new();
    static KO: OnceLock<Catalog> = OnceLock::new();
    static ES: OnceLock<Catalog> = OnceLock::new();
    static FR: OnceLock<Catalog> = OnceLock::new();
    static DE: OnceLock<Catalog> = OnceLock::new();
    static PT_BR: OnceLock<Catalog> = OnceLock::new();

    match locale {
        Locale::En => EN.get_or_init(|| {
            let mut merged = parse_catalog(include_str!("../../app/src/i18n/desktop/en.json"));
            merged.extend(parse_catalog(include_str!("../../app/src/i18n/en.json")));
            merged
        }),
        Locale::Ja => JA.get_or_init(|| parse_catalog(include_str!("../../app/src/i18n/ja.json"))),
        Locale::ZhHans => {
            ZH_HANS.get_or_init(|| parse_catalog(include_str!("../../app/src/i18n/zh-Hans.json")))
        }
        Locale::ZhHant => {
            ZH_HANT.get_or_init(|| parse_catalog(include_str!("../../app/src/i18n/zh-Hant.json")))
        }
        Locale::Ko => KO.get_or_init(|| parse_catalog(include_str!("../../app/src/i18n/ko.json"))),
        Locale::Es => ES.get_or_init(|| parse_catalog(include_str!("../../app/src/i18n/es.json"))),
        Locale::Fr => FR.get_or_init(|| parse_catalog(include_str!("../../app/src/i18n/fr.json"))),
        Locale::De => DE.get_or_init(|| parse_catalog(include_str!("../../app/src/i18n/de.json"))),
        Locale::PtBr => {
            PT_BR.get_or_init(|| parse_catalog(include_str!("../../app/src/i18n/pt-BR.json")))
        }
    }
}

fn lookup_entry(locale: Locale, key: &str) -> Option<(&'static Entry, Locale)> {
    if let Some(entry) = catalog(locale).get(key) {
        return Some((entry, locale));
    }
    if locale != Locale::DEFAULT {
        if let Some(entry) = catalog(Locale::DEFAULT).get(key) {
            return Some((entry, Locale::DEFAULT));
        }
    }
    None
}

fn plural_category(locale: Locale, count: f64) -> &'static str {
    let abs = count.abs();
    match locale {
        Locale::Ja | Locale::ZhHans | Locale::ZhHant | Locale::Ko => "other",
        Locale::En | Locale::Es | Locale::De => {
            if abs == 1.0 {
                "one"
            } else {
                "other"
            }
        }
        Locale::Fr | Locale::PtBr => {
            if abs < 2.0 {
                "one"
            } else {
                "other"
            }
        }
    }
}

fn select_plural(
    forms: &BTreeMap<String, String>,
    count: Option<f64>,
    locale: Locale,
) -> Option<&str> {
    if let Some(n) = count {
        if n == 0.0 {
            if let Some(zero) = forms.get("zero") {
                return Some(zero.as_str());
            }
        }
        let category = plural_category(locale, n);
        if let Some(value) = forms.get(category) {
            return Some(value.as_str());
        }
    }
    forms
        .get("other")
        .or_else(|| forms.values().next())
        .map(String::as_str)
}

fn resolve_template(locale: Locale, key: &str, count: Option<f64>) -> &str {
    match lookup_entry(locale, key) {
        Some((Entry::Plain(value), _)) => value.as_str(),
        Some((Entry::Plural(forms), matched_locale)) => {
            select_plural(forms, count, matched_locale).unwrap_or(key)
        }
        None => key,
    }
}

pub fn untitled_notification(locale: Locale) -> &'static str {
    match locale {
        Locale::En => "New Conversation",
        _ => lookup(locale, "New conversation"),
    }
}

pub fn lookup(locale: Locale, key: &str) -> &str {
    resolve_template(locale, key, None)
}

pub fn format(locale: Locale, key: &str, args: &[Arg<'_>]) -> String {
    let count = args.iter().find_map(|arg| arg.as_plural_count());
    let template = resolve_template(locale, key, count);
    format_positional(template, args)
}

pub fn format_named(locale: Locale, key: &str, args: &[(&str, Arg<'_>)]) -> String {
    let count = args
        .iter()
        .find(|(name, _)| *name == "count")
        .and_then(|(_, arg)| arg.as_plural_count())
        .or_else(|| args.iter().find_map(|(_, arg)| arg.as_plural_count()));
    let template = resolve_template(locale, key, count);
    format_named_template(template, args)
}

pub fn t(key: &str) -> &str {
    lookup(Locale::system(), key)
}

pub fn t_fmt(key: &str, args: &[Arg<'_>]) -> String {
    format(Locale::system(), key, args)
}

fn is_conversion_specifier(byte: u8) -> bool {
    matches!(
        byte,
        b'@' | b'd'
            | b'D'
            | b'i'
            | b'I'
            | b'u'
            | b'U'
            | b'x'
            | b'X'
            | b'o'
            | b'O'
            | b'f'
            | b'F'
            | b'e'
            | b'E'
            | b'g'
            | b'G'
            | b's'
            | b'S'
    )
}

enum Token {
    Percent,
    Positional(Option<usize>),
    Sequential,
}

fn parse_printf_token(bytes: &[u8], start: usize) -> Option<(usize, Token)> {
    let mut cursor = start + 1;
    if cursor >= bytes.len() {
        return None;
    }
    if bytes[cursor] == b'%' {
        return Some((cursor + 1, Token::Percent));
    }

    let digits_start = cursor;
    while cursor < bytes.len() && bytes[cursor].is_ascii_digit() {
        cursor += 1;
    }
    let positional = if cursor > digits_start && cursor < bytes.len() && bytes[cursor] == b'$' {
        let number = std::str::from_utf8(&bytes[digits_start..cursor])
            .ok()
            .and_then(|s| s.parse::<usize>().ok());
        cursor += 1;
        Some(number)
    } else {
        cursor = start + 1;
        None
    };

    if cursor + 1 < bytes.len()
        && ((bytes[cursor] == b'h' && bytes[cursor + 1] == b'h')
            || (bytes[cursor] == b'l' && bytes[cursor + 1] == b'l'))
    {
        cursor += 2;
    } else if cursor < bytes.len() && matches!(bytes[cursor], b'h' | b'l' | b'z' | b't' | b'j') {
        cursor += 1;
    }

    if cursor < bytes.len() && is_conversion_specifier(bytes[cursor]) {
        let token = match positional {
            Some(index) => Token::Positional(index),
            None => Token::Sequential,
        };
        return Some((cursor + 1, token));
    }
    None
}

pub fn format_positional(template: &str, args: &[Arg<'_>]) -> String {
    if args.is_empty() {
        return template.to_owned();
    }
    let bytes = template.as_bytes();
    let mut out = String::with_capacity(template.len());
    let mut chunk_start = 0;
    let mut cursor = 0;
    let mut sequential = 0;

    while cursor < bytes.len() {
        if bytes[cursor] == b'%' {
            if let Some((end, token)) = parse_printf_token(bytes, cursor) {
                out.push_str(&template[chunk_start..cursor]);
                match token {
                    Token::Percent => out.push('%'),
                    Token::Positional(Some(pos)) if pos >= 1 && pos <= args.len() => {
                        let _ = fmt::write(&mut out, format_args!("{}", args[pos - 1]));
                    }
                    Token::Positional(_) => out.push_str(&template[cursor..end]),
                    Token::Sequential if sequential < args.len() => {
                        let _ = fmt::write(&mut out, format_args!("{}", args[sequential]));
                        sequential += 1;
                    }
                    Token::Sequential => out.push_str(&template[cursor..end]),
                }
                cursor = end;
                chunk_start = end;
                continue;
            }
        }
        cursor += 1;
    }
    out.push_str(&template[chunk_start..]);
    out
}

fn is_name_start(byte: u8) -> bool {
    byte.is_ascii_alphabetic() || byte == b'_'
}

fn is_name_continue(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'-')
}

pub fn format_named_template(template: &str, args: &[(&str, Arg<'_>)]) -> String {
    let bytes = template.as_bytes();
    let mut out = String::with_capacity(template.len());
    let mut chunk_start = 0;
    let mut cursor = 0;

    while cursor < bytes.len() {
        if bytes[cursor] == b'{' {
            if cursor + 1 < bytes.len() && bytes[cursor + 1] == b'{' {
                out.push_str(&template[chunk_start..cursor]);
                out.push('{');
                cursor += 2;
                chunk_start = cursor;
                continue;
            }
            if cursor + 1 < bytes.len() && is_name_start(bytes[cursor + 1]) {
                let mut end = cursor + 2;
                while end < bytes.len() && is_name_continue(bytes[end]) {
                    end += 1;
                }
                if end < bytes.len() && bytes[end] == b'}' {
                    let name = &template[cursor + 1..end];
                    if let Some((_, value)) = args.iter().find(|(key, _)| *key == name) {
                        out.push_str(&template[chunk_start..cursor]);
                        let _ = fmt::write(&mut out, format_args!("{value}"));
                        cursor = end + 1;
                        chunk_start = cursor;
                        continue;
                    }
                }
            }
        } else if bytes[cursor] == b'}' && cursor + 1 < bytes.len() && bytes[cursor + 1] == b'}' {
            out.push_str(&template[chunk_start..cursor]);
            out.push('}');
            cursor += 2;
            chunk_start = cursor;
            continue;
        }
        cursor += 1;
    }
    out.push_str(&template[chunk_start..]);
    out
}

fn resolve_single(raw: &str) -> Option<Locale> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let cleaned = trimmed.split(['.', '@']).next()?;
    if cleaned.is_empty() {
        return None;
    }
    let raw_parts: Vec<String> = cleaned
        .split(['-', '_'])
        .filter(|part| !part.is_empty())
        .map(str::to_ascii_lowercase)
        .collect();
    let lang = raw_parts.first()?.as_str();

    let mut subtags: Vec<&str> = Vec::with_capacity(raw_parts.len());
    for part in raw_parts.iter().skip(1) {
        if part.len() == 1 {
            break;
        }
        subtags.push(part.as_str());
    }

    match lang {
        "en" => Some(Locale::En),
        "ja" => Some(Locale::Ja),
        "ko" => Some(Locale::Ko),
        "es" => Some(Locale::Es),
        "fr" => Some(Locale::Fr),
        "de" => Some(Locale::De),
        "pt" => Some(Locale::PtBr),
        "zh" => {
            if subtags.contains(&"hant") {
                Some(Locale::ZhHant)
            } else if subtags.contains(&"hans") {
                Some(Locale::ZhHans)
            } else if subtags
                .iter()
                .any(|part| matches!(*part, "tw" | "hk" | "mo"))
            {
                Some(Locale::ZhHant)
            } else {
                Some(Locale::ZhHans)
            }
        }
        _ => None,
    }
}

pub(crate) fn parse_env_locales(
    lc_all: Option<&str>,
    lc_messages: Option<&str>,
    language: Option<&str>,
    lang: Option<&str>,
) -> Vec<String> {
    fn non_empty(value: Option<&str>) -> Option<&str> {
        value.map(str::trim).filter(|s| !s.is_empty())
    }
    if let Some(all) = non_empty(lc_all) {
        return vec![all.to_owned()];
    }
    let is_posix = |s: &str| {
        let base = s.split(['.', '@']).next().unwrap_or(s);
        base.eq_ignore_ascii_case("c") || base.eq_ignore_ascii_case("posix")
    };
    let effective = non_empty(lc_messages).or_else(|| non_empty(lang));
    if let Some(value) = effective {
        if is_posix(value) {
            return vec![value.to_owned()];
        }
    }
    let mut out = Vec::new();
    if let Some(list) = non_empty(language) {
        out.extend(
            list.split(':')
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned),
        );
    }
    if let Some(messages) = non_empty(lc_messages) {
        out.push(messages.to_owned());
    }
    if let Some(lang_val) = non_empty(lang) {
        out.push(lang_val.to_owned());
    }
    out
}

fn env_languages() -> Vec<String> {
    let var = |key: &str| std::env::var(key).ok();
    let lc_all = var("LC_ALL");
    let lc_messages = var("LC_MESSAGES");
    let language = var("LANGUAGE");
    let lang = var("LANG");
    parse_env_locales(
        lc_all.as_deref(),
        lc_messages.as_deref(),
        language.as_deref(),
        lang.as_deref(),
    )
}

fn system_candidates() -> Vec<String> {
    let mut out = platform_languages();
    out.extend(env_languages());
    out
}

#[cfg(target_os = "macos")]
fn platform_languages() -> Vec<String> {
    use core_foundation::{
        array::{CFArray, CFArrayRef},
        base::TCFType,
        string::CFString,
    };

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFLocaleCopyPreferredLanguages() -> CFArrayRef;
    }

    // SAFETY: CFLocaleCopyPreferredLanguages takes no arguments and returns a retained CFArray of CFString.
    let array: CFArray<CFString> = unsafe {
        let raw = CFLocaleCopyPreferredLanguages();
        if raw.is_null() {
            return Vec::new();
        }
        CFArray::wrap_under_create_rule(raw)
    };
    array.iter().map(|item| item.to_string()).collect()
}

#[cfg(windows)]
fn platform_languages() -> Vec<String> {
    const MUI_LANGUAGE_NAME: u32 = 0x8;

    #[link(name = "kernel32")]
    extern "system" {
        fn GetUserPreferredUILanguages(
            dw_flags: u32,
            pul_num_languages: *mut u32,
            pwsz_languages_buffer: *mut u16,
            pcch_languages_buffer: *mut u32,
        ) -> i32;
    }

    let mut count: u32 = 0;
    let mut len: u32 = 0;
    // SAFETY: passing a null buffer with len = 0 queries the required UTF-16 buffer length.
    let ok = unsafe {
        GetUserPreferredUILanguages(
            MUI_LANGUAGE_NAME,
            &mut count,
            std::ptr::null_mut(),
            &mut len,
        )
    };
    if ok == 0 || len == 0 {
        return Vec::new();
    }
    let mut buf = vec![0u16; len as usize];
    // SAFETY: buf holds len UTF-16 units as requested by the sizing call above.
    let ok = unsafe {
        GetUserPreferredUILanguages(MUI_LANGUAGE_NAME, &mut count, buf.as_mut_ptr(), &mut len)
    };
    if ok == 0 {
        return Vec::new();
    }
    let used = (len as usize).min(buf.len());
    buf[..used]
        .split(|&unit| unit == 0)
        .filter(|slice| !slice.is_empty())
        .filter_map(|slice| String::from_utf16(slice).ok())
        .collect()
}

#[cfg(not(any(target_os = "macos", windows)))]
fn platform_languages() -> Vec<String> {
    Vec::new()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn env_locale_precedence_respects_lc_all_and_posix() {
        assert_eq!(
            parse_env_locales(Some("C"), Some("ja_JP.UTF-8"), Some("fr:de"), Some("ko_KR")),
            vec!["C"]
        );
        assert_eq!(
            parse_env_locales(None, Some("C"), Some("ja:fr"), Some("de_DE")),
            vec!["C"]
        );
        assert_eq!(
            parse_env_locales(None, None, Some("ja:fr"), Some("POSIX")),
            vec!["POSIX"]
        );
        assert_eq!(
            parse_env_locales(None, None, Some("fr:ja_JP"), Some("en_US.UTF-8")),
            vec!["fr", "ja_JP", "en_US.UTF-8"]
        );
    }

    #[test]
    fn system_locale_resolves_to_a_shipped_locale() {
        assert!(Locale::ALL.contains(&Locale::system()));
    }
}
