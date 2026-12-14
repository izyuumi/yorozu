use crate::{model::Item, sync::Machine};
use icu_casemap::CaseMapper;
use icu_normalizer::{
    properties::CanonicalCombiningClassMapBorrowed, DecomposingNormalizerBorrowed,
};
use serde::Serialize;

const CONTEXT: usize = 24;
const LENGTH: usize = 160;
const MARKDOWN: &str = "*_`~[]<>\\&";
const PER_CONVERSATION: usize = 20;
const LIMIT: usize = 200;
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
    prev: Vec<usize>,
    next: Vec<usize>,
}

fn leading(c: char) -> bool {
    ('\u{1100}'..='\u{115F}').contains(&c) || ('\u{A960}'..='\u{A97F}').contains(&c)
}

fn vowel(c: char) -> bool {
    ('\u{1160}'..='\u{11A7}').contains(&c) || ('\u{D7B0}'..='\u{D7C6}').contains(&c)
}

fn trailing(c: char) -> bool {
    ('\u{11A8}'..='\u{11FF}').contains(&c) || ('\u{D7CB}'..='\u{D7FB}').contains(&c)
}

fn syllable(c: char) -> Option<bool> {
    let n = (c as u32).checked_sub(0xAC00).filter(|&n| n < 11_172)?;
    Some(n % 28 == 0)
}

fn joins(prev: Option<char>, c: char, ccc: &CanonicalCombiningClassMapBorrowed) -> bool {
    let Some(p) = prev else {
        return false;
    };
    ccc.get_u8(c) != 0
        || (vowel(c) && (leading(p) || vowel(p) || syllable(p) == Some(true)))
        || (trailing(c) && (vowel(p) || trailing(p) || syllable(p).is_some()))
}

fn fold(chars: &[char]) -> Folded {
    let casemap = CaseMapper::new();
    let nfd = DecomposingNormalizerBorrowed::new_nfd();
    let nfkd = DecomposingNormalizerBorrowed::new_nfkd();
    let ccc = CanonicalCombiningClassMapBorrowed::new();
    let mut text = String::with_capacity(chars.len());
    let mut starts = Vec::with_capacity(chars.len() + 1);
    let mut bounds = Vec::with_capacity(chars.len() + 1);
    let mut buf = [0u8; 4];
    let decompose = |c: char, buf: &mut [u8; 4]| {
        if c == '\u{3000}' || ('\u{FF00}'..='\u{FFEF}').contains(&c) {
            nfkd.normalize(c.encode_utf8(buf)).into_owned()
        } else {
            nfd.normalize(c.encode_utf8(buf)).into_owned()
        }
    };
    let continues = |c: char, buf: &mut [u8; 4]| {
        !c.is_ascii()
            && (ccc.get_u8(c) != 0
                || decompose(c, buf)
                    .chars()
                    .next()
                    .is_some_and(|d| ccc.get_u8(d) != 0))
    };
    let mut prev = None;
    let mut k = 0;
    while k < chars.len() {
        let mut end = k + 1;
        while end < chars.len() && continues(chars[end], &mut buf) {
            end += 1;
        }
        let at = text.len();
        for (j, &c) in chars[k..end].iter().enumerate() {
            starts.push(at);
            bounds.push(j == 0 && !joins(prev, c, &ccc));
            prev = Some(c);
        }
        let segment = &chars[k..end];
        if segment.len() == 1 && segment[0].is_ascii() {
            text.push(segment[0].to_ascii_lowercase());
        } else {
            for &c in segment {
                for d in decompose(c, &mut buf)
                    .chars()
                    .filter(|&d| ccc.get_u8(d) == 0)
                {
                    text.push_str(&casemap.fold_string(d.encode_utf8(&mut buf)));
                }
            }
        }
        k = end;
    }
    starts.push(text.len());
    bounds.push(true);
    let mut prev = Vec::with_capacity(bounds.len());
    for (k, &b) in bounds.iter().enumerate() {
        prev.push(if b || k == 0 { k } else { prev[k - 1] });
    }
    let mut next = vec![0; bounds.len()];
    for k in (0..bounds.len()).rev() {
        next[k] = if bounds[k] { k } else { next[k + 1] };
    }
    Folded {
        text,
        starts,
        prev,
        next,
    }
}

pub fn fold_term(term: &str) -> String {
    fold(&term.chars().collect::<Vec<_>>()).text
}

fn find(f: &Folded, term: &str, from: usize) -> Option<(usize, usize)> {
    if term.is_empty() {
        return None;
    }
    let mut at = f.starts[from];
    while at < f.text.len() {
        let a = at + f.text[at..].find(term)?;
        let b = a + term.len();
        let start = f.prev[f.starts.partition_point(|&s| s <= a) - 1];
        let end = f.next[f.starts.partition_point(|&s| s < b)];
        if start >= from && f.starts[start] == a && f.starts[end] == b {
            return Some((start, end));
        }
        at = a + f.text[a..].chars().next().map_or(1, char::len_utf8);
    }
    None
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
    let mut parser = Parser {
        budget: chars.len().saturating_mul(32).saturating_add(4096),
        failed: false,
    };
    let out = parser.inline(&chars, 0);
    if parser.failed {
        text.to_owned()
    } else {
        out
    }
}

const DEPTH: usize = 16;

enum Piece {
    Text(String),
    Run {
        c: char,
        n: usize,
        open: bool,
        close: bool,
    },
}

struct Parser {
    budget: usize,
    failed: bool,
}

fn run_of(chars: &[char], i: usize) -> usize {
    chars[i..].iter().take_while(|&&c| c == chars[i]).count()
}

fn resolve(pieces: Vec<Piece>) -> String {
    let mut used = vec![0; pieces.len()];
    let mut stacks: [Vec<usize>; 3] = Default::default();
    let kind = |c: char| match c {
        '*' => 0,
        '_' => 1,
        _ => 2,
    };
    for i in 0..pieces.len() {
        let Piece::Run { c, n, open, close } = pieces[i] else {
            continue;
        };
        while close && used[i] < n {
            let Some(&j) = stacks[kind(c)].last() else {
                break;
            };
            let Piece::Run { n: m, .. } = pieces[j] else {
                break;
            };
            let (a, b) = (n - used[i], m - used[j]);
            let k = match c {
                '~' if a == b && a <= 2 => a,
                '~' => break,
                _ if a >= 2 && b >= 2 => 2,
                _ => 1,
            };
            used[i] += k;
            used[j] += k;
            for stack in &mut stacks {
                while stack.last().is_some_and(|&top| top > j) {
                    stack.pop();
                }
            }
            if used[j] == m {
                stacks[kind(c)].pop();
            }
        }
        if open && used[i] < n {
            stacks[kind(c)].push(i);
        }
    }
    let mut out = String::new();
    for (piece, used) in pieces.into_iter().zip(used) {
        match piece {
            Piece::Text(t) => out.push_str(&t),
            Piece::Run { c, n, .. } => out.extend(std::iter::repeat_n(c, n - used)),
        }
    }
    out
}

fn entity(name: &str) -> Option<String> {
    let Some(n) = name.strip_prefix('#') else {
        if !name.chars().all(|c| c.is_ascii_alphanumeric()) {
            return None;
        }
        let &(a, b) = web_atoms::NAMED_ENTITIES.get(format!("{name};").as_str())?;
        return [a, b]
            .into_iter()
            .filter(|&c| c != 0)
            .map(char::from_u32)
            .collect::<Option<String>>()
            .filter(|s| !s.is_empty());
    };
    let (digits, radix, max) = match n.strip_prefix(['x', 'X']) {
        Some(hex) => (hex, 16, 6),
        None => (n, 10, 7),
    };
    if digits.is_empty() || digits.len() > max || !digits.chars().all(|c| c.is_digit(radix)) {
        return None;
    }
    let code = u32::from_str_radix(digits, radix).ok()?;
    Some(
        char::from_u32(code)
            .filter(|&c| c != '\0')
            .unwrap_or('\u{FFFD}')
            .into(),
    )
}

impl Parser {
    fn spend(&mut self) -> bool {
        if self.budget == 0 {
            self.failed = true;
        } else {
            self.budget -= 1;
        }
        !self.failed
    }

    fn label_end(&mut self, chars: &[char], open: usize) -> Option<usize> {
        let mut depth = 0usize;
        let mut i = open;
        while i < chars.len() && self.spend() {
            match chars[i] {
                '\\' => i += 1,
                '`' => {
                    let run = run_of(chars, i);
                    i = self
                        .code(chars, i + run, run)
                        .map_or(i + run, |end| end + run);
                    continue;
                }
                '[' => depth += 1,
                ']' => {
                    depth = depth.saturating_sub(1);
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

    fn code(&mut self, chars: &[char], body: usize, run: usize) -> Option<usize> {
        for j in body..chars.len() {
            if !self.spend() {
                return None;
            }
            if chars[j] == '`' && chars[j - 1] != '`' && run_of(chars, j) == run {
                return Some(j);
            }
        }
        None
    }

    fn link_end(&mut self, chars: &[char], open: usize) -> Option<usize> {
        let skip = |i: &mut usize| {
            while chars.get(*i).is_some_and(|c| c.is_whitespace()) {
                *i += 1;
            }
        };
        let mut i = open + 1;
        skip(&mut i);
        if chars.get(i) == Some(&'<') {
            i += 1;
            loop {
                if !self.spend() {
                    return None;
                }
                match chars.get(i).copied() {
                    None | Some('<' | '\n') => return None,
                    Some('\\') => i += 2,
                    Some('>') => {
                        i += 1;
                        break;
                    }
                    _ => i += 1,
                }
            }
        } else {
            let mut depth = 0usize;
            while let Some(&c) = chars.get(i) {
                if !self.spend() {
                    return None;
                }
                match c {
                    '\\' if chars.get(i + 1).is_some_and(char::is_ascii_punctuation) => i += 1,
                    c if c.is_whitespace() || c.is_control() => break,
                    '(' => depth += 1,
                    ')' if depth == 0 => break,
                    ')' => depth -= 1,
                    _ => {}
                }
                i += 1;
            }
            if depth > 0 {
                return None;
            }
        }
        let gap = i;
        skip(&mut i);
        if chars.get(i) == Some(&')') {
            return Some(i);
        }
        let close = match chars.get(i) {
            _ if i == gap => return None,
            Some('"') => '"',
            Some('\'') => '\'',
            Some('(') => ')',
            _ => return None,
        };
        i += 1;
        loop {
            if !self.spend() {
                return None;
            }
            match chars.get(i).copied() {
                None => return None,
                Some('\\') => i += 2,
                Some(c) if c == close => {
                    i += 1;
                    break;
                }
                Some('(') if close == ')' => return None,
                _ => i += 1,
            }
        }
        skip(&mut i);
        (chars.get(i) == Some(&')')).then_some(i)
    }

    fn inline(&mut self, chars: &[char], depth: usize) -> String {
        if depth > DEPTH {
            self.failed = true;
        }
        let mut pieces = vec![];
        let mut out = String::new();
        let mut i = 0;
        while i < chars.len() && !self.failed {
            let c = chars[i];
            match c {
                '\\' if chars.get(i + 1).is_some_and(char::is_ascii_punctuation) => {
                    out.push(chars[i + 1]);
                    i += 2;
                }
                '`' => {
                    let run = run_of(chars, i);
                    let body = i + run;
                    match self.code(chars, body, run) {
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
                    let space = |c: Option<char>| c.is_none_or(char::is_whitespace);
                    let punct = |c: Option<char>| {
                        c.is_some_and(|c| !c.is_alphanumeric() && !c.is_whitespace())
                    };
                    let left = !space(after) && (!punct(after) || space(before) || punct(before));
                    let right = !space(before) && (!punct(before) || space(after) || punct(after));
                    let (open, close) = if c == '_' {
                        (
                            left && (!right || punct(before)),
                            right && (!left || punct(after)),
                        )
                    } else {
                        (left, right)
                    };
                    if !out.is_empty() {
                        pieces.push(Piece::Text(std::mem::take(&mut out)));
                    }
                    pieces.push(Piece::Run {
                        c,
                        n: run,
                        open,
                        close,
                    });
                    i += run;
                }
                '!' | '[' => {
                    let open = if c == '!' { i + 1 } else { i };
                    let label = if chars.get(open) == Some(&'[') {
                        self.label_end(chars, open)
                    } else {
                        None
                    };
                    let link = label
                        .filter(|&close| chars.get(close + 1) == Some(&'('))
                        .and_then(|close| Some((close, self.link_end(chars, close + 1)?)));
                    match link {
                        Some((close, end)) => {
                            let label = self.inline(&chars[open + 1..close], depth + 1);
                            out.push_str(&label);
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
                            out.push_str(&ch);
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
        pieces.push(Piece::Text(out));
        resolve(pieces)
    }
}

pub fn run(chat: &Machine, query: &str) -> Option<Results> {
    let terms: Vec<String> = terms(query).iter().map(|t| fold_term(t)).collect();
    if terms.is_empty() {
        return None;
    }
    let mut truncated = false;
    let mut groups = vec![];
    for c in &chat.list {
        let title = chat.title(c);
        let mut hits = vec![];
        for item in chat.items(&c.conv_id).iter().rev() {
            let Some(text) = visible(item).filter(|t| matches(t, &terms)) else {
                continue;
            };
            if hits.len() == PER_CONVERSATION {
                truncated = true;
                break;
            }
            let (snippet, highlights) = snippet(&text, &terms);
            hits.push(Hit {
                conv_id: c.conv_id.clone(),
                message_id: Some(item.id.clone()),
                ts: item.ts,
                snippet,
                highlights,
            });
        }
        if hits.is_empty() && matches(&title, &terms) {
            let (snippet, highlights) = snippet(&title, &terms);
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
    groups.sort_by(|a, b| (b.hits[0].ts, &a.conv_id).cmp(&(a.hits[0].ts, &b.conv_id)));
    let mut remaining = LIMIT;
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
        groups,
        truncated,
    })
}
