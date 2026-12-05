use crate::{model::Item, sync::Machine};
use icu_normalizer::{
    properties::CanonicalCombiningClassMapBorrowed, DecomposingNormalizerBorrowed,
};
use serde::Serialize;

const CONTEXT: usize = 24;
const LENGTH: usize = 160;
const MARKDOWN: &str = "*_`~[]<>\\&";
pub const MAX_QUERY: usize = 200;

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Hit {
    pub conv_id: String,
    pub message_id: Option<String>,
    pub ts: i64,
    pub snippet: String,
    pub highlights: Vec<[usize; 2]>,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Group {
    pub conv_id: String,
    pub title: String,
    pub archived: bool,
    pub hits: Vec<Hit>,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Results {
    pub query: String,
    pub terms: Vec<String>,
    pub groups: Vec<Group>,
    pub truncated: bool,
}

pub fn terms(query: &str) -> Vec<String> {
    let mut terms = vec![];
    let mut current = String::new();
    let mut closer = None;
    let mut flush = |current: &mut String| {
        let term = current.trim();
        if !term.is_empty() {
            terms.push(term.to_owned());
        }
        current.clear();
    };
    for c in query.chars() {
        let opener = match c {
            '"' => Some('"'),
            '「' => Some('」'),
            '“' => Some('”'),
            _ => None,
        };
        if let Some(close) = closer {
            if c == close {
                flush(&mut current);
                closer = None;
            } else {
                current.push(c);
            }
        } else if let Some(close) = opener {
            flush(&mut current);
            closer = Some(close);
        } else if c.is_whitespace() {
            flush(&mut current);
        } else {
            current.push(c);
        }
    }
    flush(&mut current);
    terms
}

struct Folded {
    text: String,
    starts: Vec<usize>,
}

fn fold(chars: &[char]) -> Folded {
    let nfkd = DecomposingNormalizerBorrowed::new_nfkd();
    let ccc = CanonicalCombiningClassMapBorrowed::new();
    let mut text = String::with_capacity(chars.len());
    let mut starts = Vec::with_capacity(chars.len() + 1);
    let mut buf = [0u8; 4];
    for &c in chars {
        starts.push(text.len());
        if c.is_ascii() {
            text.push(c.to_ascii_lowercase());
        } else if ('\u{AC00}'..='\u{D7A3}').contains(&c) {
            text.push(c);
        } else {
            for d in nfkd.normalize(c.encode_utf8(&mut buf)).chars() {
                if ccc.get_u8(d) == 0 {
                    text.extend(d.to_lowercase());
                }
            }
        }
    }
    starts.push(text.len());
    Folded { text, starts }
}

pub fn fold_term(term: &str) -> String {
    fold(&term.chars().collect::<Vec<_>>()).text
}

fn find(f: &Folded, term: &str, from: usize) -> Option<(usize, usize)> {
    if term.is_empty() {
        return None;
    }
    let at = f.starts[from];
    let a = at + f.text[at..].find(term)?;
    let b = a + term.len();
    let start = f.starts.partition_point(|&s| s <= a) - 1;
    let end = f.starts.partition_point(|&s| s < b);
    Some((start, end))
}

fn matches(text: &str, terms: &[String]) -> bool {
    let f = fold(&text.chars().collect::<Vec<_>>());
    !terms.is_empty() && terms.iter().all(|t| find(&f, t, 0).is_some())
}

fn width(c: char) -> usize {
    if c as u32 >= 0x2E80 {
        2
    } else {
        1
    }
}

fn highlights(chars: &[char], terms: &[String]) -> Vec<[usize; 2]> {
    let f = fold(chars);
    let mut ranges = vec![];
    for term in terms {
        let mut from = 0;
        while from < chars.len() {
            let Some((start, end)) = find(&f, term, from) else {
                break;
            };
            if end <= start {
                break;
            }
            ranges.push((start, end));
            from = end;
        }
    }
    ranges.sort_unstable();
    let mut merged: Vec<(usize, usize)> = vec![];
    for (start, end) in ranges {
        match merged.last_mut() {
            Some(last) if start <= last.1 => last.1 = last.1.max(end),
            _ => merged.push((start, end)),
        }
    }
    let mut utf16 = Vec::with_capacity(chars.len() + 1);
    let mut at = 0;
    for c in chars {
        utf16.push(at);
        at += c.len_utf16();
    }
    utf16.push(at);
    merged
        .into_iter()
        .map(|(start, end)| [utf16[start], utf16[end]])
        .collect()
}

pub fn snippet(text: &str, terms: &[String]) -> (String, Vec<[usize; 2]>) {
    let terms: Vec<String> = terms.iter().map(|t| fold_term(t)).collect();
    let line = text
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    let chars: Vec<char> = line.chars().collect();
    let mut start = 0;
    if let Some((m, _)) = terms.first().and_then(|t| find(&fold(&chars), t, 0)) {
        let mut from = m;
        let mut used = 0;
        while from > 0 {
            used += width(chars[from - 1]);
            if used > CONTEXT {
                break;
            }
            from -= 1;
        }
        if from > 0 {
            start = chars[from..m]
                .iter()
                .position(|c| c.is_whitespace())
                .map_or(from, |p| from + p + 1);
        }
    }
    let end = (start + LENGTH).min(chars.len());
    let mut out = chars[start..end]
        .iter()
        .collect::<String>()
        .trim()
        .to_owned();
    if start > 0 {
        out.insert(0, '…');
    }
    if end < chars.len() {
        out.push('…');
    }
    let marks = highlights(&out.chars().collect::<Vec<_>>(), &terms);
    (out, marks)
}

pub fn visible(item: &Item) -> Option<String> {
    let summary = if item.text.is_empty() {
        item.attachments
            .first()
            .map(|a| format!("📎 {}", a.name))
            .unwrap_or_default()
    } else {
        item.text.clone()
    };
    match item.kind.as_str() {
        "user" => Some(summary),
        "agent" => Some(plain(&summary)),
        _ => None,
    }
}

pub fn plain(text: &str) -> String {
    if !text.contains(|c| MARKDOWN.contains(c)) {
        return text.to_owned();
    }
    let chars: Vec<char> = text.chars().collect();
    let mut out = String::with_capacity(text.len());
    inline(&chars, &mut out);
    out
}

fn run_of(chars: &[char], i: usize) -> usize {
    chars[i..].iter().take_while(|&&c| c == chars[i]).count()
}

fn closing(chars: &[char], open: usize, pair: (char, char)) -> Option<usize> {
    let mut depth = 0;
    let mut i = open;
    while i < chars.len() {
        match chars[i] {
            '\\' => i += 1,
            c if c == pair.0 => depth += 1,
            c if c == pair.1 => {
                depth -= 1;
                if depth == 0 {
                    return Some(i);
                }
            }
            _ => {}
        }
        i += 1;
    }
    None
}

fn entity(name: &str) -> Option<char> {
    match name {
        "amp" => Some('&'),
        "lt" => Some('<'),
        "gt" => Some('>'),
        "quot" => Some('"'),
        "apos" => Some('\''),
        "nbsp" => Some('\u{a0}'),
        _ => {
            let n = name.strip_prefix('#')?;
            let code = match n.strip_prefix(['x', 'X']) {
                Some(hex) => u32::from_str_radix(hex, 16).ok()?,
                None => n.parse().ok()?,
            };
            char::from_u32(code)
        }
    }
}

fn inline(chars: &[char], out: &mut String) {
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        match c {
            '\\' if chars.get(i + 1).is_some_and(char::is_ascii_punctuation) => {
                out.push(chars[i + 1]);
                i += 2;
            }
            '`' => {
                let run = run_of(chars, i);
                let body = i + run;
                let close = (body..chars.len())
                    .find(|&j| chars[j] == '`' && chars[j - 1] != '`' && run_of(chars, j) == run);
                match close {
                    Some(j) => {
                        let code: String = chars[body..j].iter().collect();
                        let trimmed = code
                            .strip_prefix(' ')
                            .and_then(|s| s.strip_suffix(' '))
                            .filter(|s| !s.trim().is_empty());
                        out.push_str(trimmed.unwrap_or(&code));
                        i = j + run;
                    }
                    None => {
                        out.extend(&chars[i..body]);
                        i = body;
                    }
                }
            }
            '*' | '_' | '~' => {
                let run = run_of(chars, i);
                let before = i.checked_sub(1).map(|b| chars[b]);
                let after = chars.get(i + run).copied();
                let flanking = after.is_some_and(|a| !a.is_whitespace())
                    || before.is_some_and(|b| !b.is_whitespace());
                let intraword = c == '_'
                    && before.is_some_and(char::is_alphanumeric)
                    && after.is_some_and(char::is_alphanumeric);
                if !flanking || intraword {
                    out.extend(&chars[i..i + run]);
                }
                i += run;
            }
            '!' | '[' => {
                let open = if c == '!' { i + 1 } else { i };
                let link = (chars.get(open) == Some(&'['))
                    .then(|| closing(chars, open, ('[', ']')))
                    .flatten()
                    .filter(|&close| chars.get(close + 1) == Some(&'('))
                    .and_then(|close| Some((close, closing(chars, close + 1, ('(', ')'))?)));
                match link {
                    Some((close, end)) => {
                        inline(&chars[open + 1..close], out);
                        i = end + 1;
                    }
                    None => {
                        out.push(c);
                        i += 1;
                    }
                }
            }
            '<' => {
                let end = chars[i + 1..]
                    .iter()
                    .position(|&c| c == '>' || c == '<' || c.is_whitespace())
                    .map(|p| i + 1 + p)
                    .filter(|&k| chars[k] == '>');
                match end {
                    Some(k) if chars[i + 1..k].iter().any(|&c| c == ':' || c == '@') => {
                        out.extend(&chars[i + 1..k]);
                        i = k + 1;
                    }
                    _ => {
                        out.push(c);
                        i += 1;
                    }
                }
            }
            '&' => {
                let decoded = chars[i + 1..]
                    .iter()
                    .take(32)
                    .position(|&c| c == ';')
                    .and_then(|p| {
                        let name: String = chars[i + 1..i + 1 + p].iter().collect();
                        Some((entity(&name)?, p))
                    });
                match decoded {
                    Some((ch, p)) => {
                        out.push(ch);
                        i += p + 2;
                    }
                    None => {
                        out.push(c);
                        i += 1;
                    }
                }
            }
            _ => {
                out.push(c);
                i += 1;
            }
        }
    }
}

pub fn run(chat: &Machine, query: &str) -> Option<Results> {
    let terms = terms(query);
    if terms.is_empty() {
        return None;
    }
    let folded: Vec<String> = terms.iter().map(|t| fold_term(t)).collect();
    let mut truncated = false;
    let mut groups = vec![];
    for c in &chat.list {
        let title = chat.title(c);
        let mut hits = vec![];
        for item in chat.items(&c.conv_id).iter().rev() {
            let Some(text) = visible(item).filter(|t| matches(t, &folded)) else {
                continue;
            };
            if hits.len() == 20 {
                truncated = true;
                break;
            }
            let (snippet, highlights) = snippet(&text, &folded);
            hits.push(Hit {
                conv_id: c.conv_id.clone(),
                message_id: Some(item.id.clone()),
                ts: item.ts,
                snippet,
                highlights,
            });
        }
        if hits.is_empty() && matches(&title, &folded) {
            let (snippet, highlights) = snippet(&title, &folded);
            hits.push(Hit {
                conv_id: c.conv_id.clone(),
                message_id: None,
                ts: c.updated_at,
                snippet,
                highlights,
            });
        }
        if hits.is_empty() {
            continue;
        }
        hits.sort_by_key(|h| std::cmp::Reverse(h.ts));
        groups.push(Group {
            conv_id: c.conv_id.clone(),
            title,
            archived: c.archived,
            hits,
        });
    }
    groups.sort_by(|a, b| (b.hits[0].ts, &b.conv_id).cmp(&(a.hits[0].ts, &a.conv_id)));
    let mut remaining = 200;
    for g in &mut groups {
        if g.hits.len() > remaining {
            truncated = true;
            g.hits.truncate(remaining);
        }
        remaining -= g.hits.len();
    }
    groups.retain(|g| !g.hits.is_empty());
    Some(Results {
        query: query.into(),
        terms,
        groups,
        truncated,
    })
}
