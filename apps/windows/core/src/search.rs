use crate::sync::Machine;
use serde::Serialize;

const CONTEXT: usize = 24;
const LENGTH: usize = 160;

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Hit {
    pub conv_id: String,
    pub message_id: Option<String>,
    pub ts: i64,
    pub snippet: String,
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

fn find(chars: &[char], term: &str) -> Option<usize> {
    let mut folded = String::new();
    let mut starts = Vec::with_capacity(chars.len());
    for c in chars {
        starts.push(folded.len());
        folded.extend(c.to_lowercase());
    }
    let at = folded.find(&term.to_lowercase())?;
    starts.iter().rposition(|&s| s <= at)
}

fn matches(text: &str, terms: &[String]) -> bool {
    let folded = text.to_lowercase();
    terms.iter().all(|t| folded.contains(&t.to_lowercase()))
}

fn width(c: char) -> usize {
    if c as u32 >= 0x2E80 {
        2
    } else {
        1
    }
}

pub fn snippet(text: &str, terms: &[String]) -> String {
    let line = text
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    let chars: Vec<char> = line.chars().collect();
    let mut start = 0;
    if let Some(m) = terms.first().and_then(|t| find(&chars, t)) {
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
    out
}

pub fn run(chat: &Machine, query: &str) -> Option<Results> {
    let terms = terms(query);
    if terms.is_empty() {
        return None;
    }
    let mut truncated = false;
    let mut groups = vec![];
    for c in &chat.list {
        let title = chat.title(c);
        let mut hits = vec![];
        for item in chat.items(&c.conv_id).iter().rev() {
            if !matches!(item.kind.as_str(), "user" | "agent") || !matches(&item.text, &terms) {
                continue;
            }
            if hits.len() == 20 {
                truncated = true;
                break;
            }
            hits.push(Hit {
                conv_id: c.conv_id.clone(),
                message_id: Some(item.id.clone()),
                ts: item.ts,
                snippet: snippet(&item.text, &terms),
            });
        }
        if hits.is_empty() && matches(&title, &terms) {
            hits.push(Hit {
                conv_id: c.conv_id.clone(),
                message_id: None,
                ts: c.updated_at,
                snippet: snippet(&title, &terms),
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
