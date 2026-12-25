use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::fmt::Write;

#[derive(Default)]
struct Entry {
    title: String,
    url: String,
    body: String,
}

// shortcut: labels and URLs over 4 KiB are not links, raise if real corpora need it.
const MAX_LINK_PART: usize = 4096;
/// Splits `s` at the bracket closing one opened just before it, honoring nesting and escapes.
fn balanced(s: &str, open: u8, close: u8) -> Option<(&str, &str)> {
    let mut depth = 1;
    let mut escaped = false;
    for (i, b) in s.bytes().enumerate().take(MAX_LINK_PART) {
        if escaped {
            escaped = false;
        } else if b == b'\\' {
            escaped = true;
        } else if b == open {
            depth += 1;
        } else if b == close {
            depth -= 1;
            if depth == 0 {
                return Some((&s[..i], &s[i + 1..]));
            }
        }
    }
    None
}
fn markdown_link(s: &str) -> Option<(&str, &str, &str)> {
    let (title, rest) = balanced(s.strip_prefix('[')?, b'[', b']')?;
    let (url, rest) = balanced(rest.strip_prefix('(')?, b'(', b')')?;
    Some((title, url, rest))
}
fn link(s: &str) -> Option<(&str, &str, &str)> {
    let (title, url, desc) = markdown_link(s)?;
    Some((title, url, desc.trim_start_matches([' ', ':', '-'])))
}
fn labelled_link(s: &str) -> Option<(&str, &str, &str)> {
    if let Some((title, url)) = s.split_once(": ") {
        if !title.is_empty()
            && title != "URL"
            && title != "Canonical URL"
            && title != "Source"
            && url.starts_with("https://")
            && !url.contains(char::is_whitespace)
        {
            return Some((title, url, ""));
        }
    }
    if let Some(body) = s.strip_suffix(')') {
        if let Some((title, url)) = body.rsplit_once(" (") {
            let title = title.trim();
            if !title.is_empty()
                && url.starts_with("https://")
                && !url.contains(char::is_whitespace)
            {
                return Some((title, url, ""));
            }
        }
    }
    None
}

fn entries(corpus: &str) -> Option<Vec<Entry>> {
    let mut results = Vec::new();
    let mut current = Entry::default();
    let mut section = 0;
    let mut source = None;
    for line in corpus.lines().map(str::trim) {
        let head = line.trim_start_matches('#');
        let bullet = line
            .strip_prefix("- ")
            .or_else(|| line.strip_prefix("* "))
            .and_then(|s| link(s).or_else(|| labelled_link(s)));
        let heading = head.len() < line.len() && head.starts_with(' ');
        // A page in a concatenated documentation export can span many subheadings.
        if heading {
            section = line.len() - head.len();
            if source.is_some_and(|(level, _)| section <= level) {
                source = None;
            }
        }
        if let Some(url) = line
            .strip_prefix("- URL: ")
            .or_else(|| line.strip_prefix("- Canonical URL: "))
            .or_else(|| line.strip_prefix("Canonical URL: "))
            .or_else(|| line.strip_prefix("Source: "))
            .filter(|s| {
                s.starts_with("https://") && s.len() <= 512 && !s.contains(char::is_whitespace)
            })
        {
            if section > 0 && current.url.is_empty() {
                current.url = url.into();
                source = Some((section, url));
                continue;
            }
        }
        if heading || bullet.is_some() {
            if !current.title.is_empty() || !current.body.is_empty() {
                if results.len() >= 16384 {
                    return None;
                }
                results.push(std::mem::take(&mut current));
            }
            let (title, url, desc) = bullet.or_else(|| link(head.trim())).unwrap_or((
                head.trim(),
                source.map_or("", |(_, url)| url),
                "",
            ));
            current = Entry {
                title: title.into(),
                url: url.into(),
                body: desc.into(),
            };
        } else if !line.is_empty() {
            if !current.body.is_empty() {
                current.body.push(' ');
            }
            current.body.push_str(line.trim_start_matches("> "));
        }
    }
    if !current.title.is_empty() || !current.body.is_empty() {
        results.push(current);
    }
    Some(results)
}
fn terms(s: &str) -> impl Iterator<Item = &str> {
    s.split(|c: char| !c.is_alphanumeric())
        .filter(|s| !s.is_empty())
}
fn is_stopword(w: &str) -> bool {
    matches!(
        w,
        "a" | "an"
            | "the"
            | "is"
            | "are"
            | "was"
            | "were"
            | "be"
            | "been"
            | "being"
            | "what"
            | "where"
            | "when"
            | "why"
            | "who"
            | "how"
            | "which"
            | "that"
            | "this"
            | "these"
            | "those"
            | "do"
            | "does"
            | "did"
            | "can"
            | "could"
            | "will"
            | "would"
            | "should"
            | "to"
            | "of"
            | "in"
            | "on"
            | "for"
            | "with"
            | "at"
            | "by"
            | "from"
            | "as"
            | "into"
            | "about"
            | "and"
            | "or"
            | "but"
            | "if"
            | "it"
            | "its"
            | "we"
            | "you"
            | "your"
            | "my"
            | "our"
            | "they"
            | "their"
            | "i"
    )
}
pub fn stem(word: &str) -> Cow<'_, str> {
    if !word.is_ascii() || word.len() < 4 {
        return Cow::Borrowed(word);
    }
    if word.len() >= 5 && word.ends_with("ies") {
        let mut out = word[..word.len() - 3].to_string();
        out.push('y');
        return Cow::Owned(out);
    }
    let mut s = word;
    if s.len() >= 6 && s.ends_with("ing") {
        s = &s[..s.len() - 3];
        let b = s.as_bytes();
        if b.len() >= 3 && b[b.len() - 1] == b[b.len() - 2] {
            s = &s[..s.len() - 1];
        }
    } else if s.len() >= 5 && s.ends_with("ed") {
        s = &s[..s.len() - 2];
        let b = s.as_bytes();
        if b.len() >= 3 && b[b.len() - 1] == b[b.len() - 2] {
            s = &s[..s.len() - 1];
        }
    } else if s.ends_with('s')
        && !s.ends_with("ss")
        && !s.ends_with("us")
        && !s.ends_with("is")
    {
        s = &s[..s.len() - 1];
    }
    if s.len() >= 4 && s.ends_with('e') && !s.ends_with("ee") {
        s = &s[..s.len() - 1];
    }
    Cow::Borrowed(s)
}
fn escape(s: &str) -> String {
    let mut out = String::new();
    for c in s.chars() {
        if matches!(c, '\\' | '[' | ']' | '*' | '_' | '\x60' | '<' | '>' | '"') {
            out.push('\\');
        }
        out.push(if c.is_control() { ' ' } else { c });
    }
    out
}
const SNIPPET: usize = 200;
/// Plain text of `s` with whitespace collapsed, cut one character past SNIPPET to show truncation.
fn clean_snippet(s: &str) -> String {
    let mut plain = String::with_capacity(512);
    let mut count = 0;
    let mut space = false;
    // Returns false once the snippet is full.
    let mut push = |c: char| {
        if c.is_whitespace() {
            space = count > 0;
        } else if count > 0 || !matches!(c, '-' | ':') {
            if std::mem::take(&mut space) {
                plain.push(' ');
                count += 1;
            }
            plain.push(c);
            count += 1;
        }
        count <= SNIPPET
    };
    let mut rest = s.trim();
    // Bytes left at the next ']', so a run of unclosed '[' is searched once.
    let mut close = usize::MAX;
    while let Some(ch) = rest.chars().next() {
        if ch == '[' {
            if close > rest.len() {
                close = rest.find(']').map_or(0, |i| rest.len() - i);
            }
            if close > 0 && rest.len() - close <= MAX_LINK_PART {
                if let Some((text, _, tail)) = markdown_link(rest) {
                    if !text.chars().all(&mut push) {
                        break;
                    }
                    rest = tail;
                    continue;
                }
            }
        }
        rest = &rest[ch.len_utf8()..];
        if !matches!(ch, '*' | '\x60') && !push(if ch.is_control() { ' ' } else { ch }) {
            break;
        }
    }
    plain
}
fn item(e: &Entry, out: &mut String) {
    let title = if e.title.is_empty() {
        "Overview"
    } else {
        &e.title
    };
    let url = e.url.trim();
    if url.starts_with("https://")
        || url.starts_with("http://")
        || url.starts_with('/') && !url.starts_with("//")
    {
        let safe = url
            .replace(['\n', '\r'], "")
            .replace(' ', "%20")
            .replace(')', "%29")
            .replace('(', "%28")
            .replace('<', "%3C")
            .replace('>', "%3E")
            .replace('\\', "%5C");
        let _ = write!(out, "- [{}]({safe})", escape(title));
    } else {
        let _ = write!(out, "- **{}**", escape(title));
    }
    let cleaned = clean_snippet(&e.body);
    let snippet = cleaned.chars().take(SNIPPET).collect::<String>();
    if !snippet.is_empty() {
        let _ = write!(out, " — {}", escape(snippet.trim()));
        if snippet.len() < cleaned.len() {
            out.push('…');
        }
    }
    out.push('\n');
}

pub fn search(corpus: &str, query: &str, limit: usize) -> String {
    let mut out = format!("# Search results for: \"{}\"\n\n", escape(query.trim()));
    let Some(docs) = entries(corpus) else {
        out.push_str("Search corpus exceeds the section limit.");
        return out;
    };
    let phrase = query.trim().to_lowercase();
    let raw_terms: Vec<&str> = terms(&phrase).take(64).collect();
    let filtered: HashSet<String> = raw_terms
        .iter()
        .copied()
        .filter(|w| !is_stopword(w))
        .map(|w| stem(w).into_owned())
        .collect();
    let needles: HashSet<String> = if filtered.is_empty() {
        raw_terms
            .into_iter()
            .map(|w| stem(w).into_owned())
            .collect()
    } else {
        filtered
    };
    let mut df = HashMap::new();
    let mut total = 0usize;
    let mut stats = Vec::new();
    for e in &docs {
        let title = e.title.to_lowercase();
        let body = e.body.to_lowercase();
        let mut freq: HashMap<&str, usize> = HashMap::new();
        let mut len = 0;
        let mut title_hits = 0usize;
        for token in terms(&title) {
            len += 1;
            if let Some(needle) = needles.get(&*stem(token)) {
                title_hits += 1;
                *freq.entry(needle).or_insert(0usize) += 1;
            }
        }
        for token in terms(&body) {
            len += 1;
            if let Some(needle) = needles.get(&*stem(token)) {
                *freq.entry(needle).or_insert(0usize) += 1;
            }
        }
        for token in freq.keys() {
            *df.entry(*token).or_insert(0usize) += 1;
        }
        total += len;
        let exact = !phrase.is_empty() && (title.contains(&phrase) || body.contains(&phrase));
        stats.push((freq, len, title_hits, exact));
    }
    let avg = total.max(1) as f64 / docs.len().max(1) as f64;
    let mut ranked = Vec::new();
    for (i, (freq, len, title_hits, exact)) in stats.iter().enumerate() {
        if freq.is_empty() {
            continue;
        }
        let k = 1.2 * (0.25 + 0.75 * (*len as f64) / avg);
        let mut score = (*title_hits).min(8) as f64 * 2.0 + if *exact { 3.0 } else { 0.0 };
        for (token, tf) in freq {
            let idf = ((docs.len() as f64 + 1.0) / (df[token] as f64 + 0.5)).ln();
            score += idf * (*tf as f64) * 2.2 / (*tf as f64 + k);
        }
        ranked.push((i, score));
    }
    ranked.sort_by(|a, b| b.1.total_cmp(&a.1).then(a.0.cmp(&b.0)));
    if ranked.is_empty() {
        out.push_str("No matching sections found.\n");
        for e in docs.iter().filter(|e| !e.url.is_empty()).take(limit.min(3)) {
            item(e, &mut out);
        }
    } else {
        for (i, _) in ranked.into_iter().take(limit) {
            item(&docs[i], &mut out);
        }
    }
    out
}
