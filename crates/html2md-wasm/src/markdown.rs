use crate::parser::{decode, parse, Node};
use std::fmt::Write;

pub fn resolve(base: &str, reference: &str) -> String {
    let r = reference.trim();
    if r.chars().any(char::is_control) {
        return String::new();
    }
    if let Some((scheme, _)) = r.split_once(':') {
        if !scheme.is_empty()
            && scheme
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'-' | b'.'))
        {
            return if matches!(
                scheme.to_ascii_lowercase().as_str(),
                "https" | "http" | "mailto" | "tel"
            ) {
                r.to_owned()
            } else {
                String::new()
            };
        }
    }
    let Some((scheme, rest)) = base.split_once("://") else {
        return r.to_owned();
    };
    if r.starts_with("//") {
        return format!("{scheme}:{r}");
    }
    let origin_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let origin = format!("{scheme}://{}", &rest[..origin_end]);
    if r.is_empty() {
        return base.split('#').next().unwrap_or(base).to_string();
    }
    if r.starts_with('#') {
        return format!("{}{r}", base.split('#').next().unwrap_or(base));
    }
    if r.starts_with('?') {
        return format!("{}{r}", base.split(['?', '#']).next().unwrap_or(base));
    }
    let split = r.find(['?', '#']).unwrap_or(r.len());
    let path = if r.starts_with('/') {
        r[..split].to_string()
    } else {
        let current = rest[origin_end..].split(['?', '#']).next().unwrap_or("");
        format!(
            "{}/{}",
            current.rsplit_once('/').map_or("", |(dir, _)| dir),
            &r[..split]
        )
    };
    let mut parts = Vec::new();
    for segment in path.trim_start_matches('/').split('/') {
        match segment {
            "." => {}
            ".." => {
                parts.pop();
            }
            _ => parts.push(segment),
        }
    }
    let slash = if path.ends_with("/.") || path.ends_with("/..") {
        "/"
    } else {
        ""
    };
    format!("{origin}/{}{slash}{}", parts.join("/"), &r[split..])
}

fn plain(nodes: &[Node], i: usize, out: &mut String) {
    let n = &nodes[i];
    if !n.text.is_empty() {
        out.push_str(&decode(n.text));
    }
    if n.tag == "br" {
        out.push('\n');
    }
    for &j in &n.children {
        plain(nodes, j, out);
    }
}
fn text_of(nodes: &[Node], i: usize) -> String {
    let mut s = String::new();
    plain(nodes, i, &mut s);
    s
}
fn block(s: &mut String) {
    while s.ends_with(' ') {
        s.pop();
    }
    if !s.is_empty() && !s.ends_with("\n\n") {
        if !s.ends_with('\n') {
            s.push('\n');
        }
        s.push('\n');
    }
}
fn inline(text: &str, s: &mut String) {
    for c in text.chars() {
        if c.is_whitespace() {
            if !s.is_empty() && !s.ends_with([' ', '\n']) {
                s.push(' ');
            }
        } else {
            if matches!(c, '\\' | '*' | '_' | '[' | ']' | '\x60' | '<' | '>') {
                s.push('\\');
            }
            s.push(c);
        }
    }
}
fn fence(text: &str, min: usize) -> String {
    let longest = text.split(|c| c != '\x60').map(str::len).max().unwrap_or(0);
    "\x60".repeat(min.max(longest + 1))
}
fn dest(url: &str) -> String {
    url.replace(' ', "%20")
        .replace('(', "%28")
        .replace(')', "%29")
        .replace('<', "%3C")
        .replace('>', "%3E")
        .replace('\\', "%5C")
}
const MAX_OUTPUT: usize = 4 * 1024 * 1024;
const LIMITED: &str = r#"{"title":"","description":"","image":"","canonical":"","tokens":0,"markdown":"","limited":true}"#;
struct Renderer<'a> {
    limited: std::cell::Cell<bool>,
    nodes: &'a [Node<'a>],
    base: &'a str,
}
impl Renderer<'_> {
    fn within_budget(&self, s: &str) -> bool {
        if s.len() > MAX_OUTPUT {
            self.limited.set(true);
        }
        !self.limited.get()
    }
    fn children(&self, n: &Node, s: &mut String) {
        let mut prev_tag = "";
        for &j in &n.children {
            let tag = self.nodes[j].tag.as_str();
            if matches!(prev_tag, "span" | "button" | "label" | "a" | "small" | "time")
                && matches!(tag, "span" | "button" | "label" | "a" | "small" | "time")
                && !s.is_empty()
                && !s.ends_with(char::is_whitespace)
            {
                s.push(' ');
            }
            self.render(j, s);
            prev_tag = tag;
        }
    }
    fn list(&self, n: &Node, depth: usize, out: &mut String) {
        let mut count = n
            .attr("start")
            .and_then(|v| v.parse::<i64>().ok())
            .unwrap_or(1);
        for child in &n.children {
            if !self.within_budget(out) {
                return;
            }
            let item = &self.nodes[*child];
            if item.tag != "li" {
                continue;
            }
            if !out.ends_with('\n') && !out.is_empty() {
                out.push('\n');
            }
            let prefix = if n.tag == "ol" {
                format!("{count}. ")
            } else {
                "- ".into()
            };
            count = count.saturating_add(1);
            out.push_str(&" ".repeat(depth));
            out.push_str(&prefix);
            let indent = depth + prefix.len();
            let mut text = String::new();
            for &j in &item.children {
                let sub = &self.nodes[j];
                if matches!(sub.tag.as_str(), "ul" | "ol") {
                    out.push_str(
                        &text
                            .trim()
                            .replace('\n', &format!("\n{}", " ".repeat(indent))),
                    );
                    text.clear();
                    self.list(sub, indent, out);
                } else {
                    self.render(j, &mut text);
                }
            }
            if !text.trim().is_empty() {
                if out.ends_with('\n') {
                    out.push_str(&" ".repeat(indent));
                }
                out.push_str(
                    &text
                        .trim()
                        .replace('\n', &format!("\n{}", " ".repeat(indent))),
                );
            }
            if !out.ends_with('\n') {
                out.push('\n');
            }
        }
    }
    fn rows(&self, n: &Node, rows: &mut Vec<Vec<String>>) {
        for &j in &n.children {
            let row = &self.nodes[j];
            match row.tag.as_str() {
                "thead" | "tbody" | "tfoot" => self.rows(row, rows),
                "tr" => {
                    let cells = row
                        .children
                        .iter()
                        .map(|&k| &self.nodes[k])
                        .filter(|c| matches!(c.tag.as_str(), "td" | "th"))
                        .map(|c| {
                            let mut s = String::new();
                            self.children(c, &mut s);
                            s.split_whitespace()
                                .collect::<Vec<_>>()
                                .join(" ")
                                .replace('|', "\\|")
                        })
                        .collect::<Vec<_>>();
                    if !cells.is_empty() {
                        rows.push(cells);
                    }
                }
                _ => {}
            }
        }
    }
    fn render(&self, i: usize, s: &mut String) {
        if !self.within_budget(s) {
            return;
        }
        let n = &self.nodes[i];
        match n.tag.as_str() {
            "" if !n.text.is_empty() => inline(&decode(n.text), s),
            "head" | "title" | "meta" | "link" => {}
            "h1" | "h2" | "h3" | "h4" | "h5" | "h6" => {
                block(s);
                s.push_str(&"#".repeat((n.tag.as_bytes()[1] - b'0') as usize));
                s.push(' ');
                self.children(n, s);
                block(s);
            }
            "p" | "section" | "div" | "article" | "main" | "header" | "figure"
            | "figcaption" | "dl" | "dt" | "dd" | "details" | "summary" | "form"
            | "fieldset" => {
                block(s);
                self.children(n, s);
                block(s);
            }
            "br" => {
                while s.ends_with(' ') {
                    s.pop();
                }
                s.push_str("  \n");
            }
            "hr" => {
                block(s);
                s.push_str("---");
                block(s);
            }
            "b" | "strong" | "em" | "i" => {
                let mark = if matches!(n.tag.as_str(), "strong" | "b") {
                    "**"
                } else {
                    "*"
                };
                let start = s.len();
                s.push_str(mark);
                let content = s.len();
                self.children(n, s);
                // GFM requires non-whitespace immediately inside emphasis delimiters.
                let leading = s[content..].starts_with(' ');
                let trailing = s[content..].ends_with(' ');
                if leading {
                    s.remove(content);
                }
                if trailing && s.len() > content {
                    s.pop();
                }
                if s.len() == content {
                    s.truncate(start);
                } else {
                    if leading && start > 0 && !s[..start].ends_with(char::is_whitespace) {
                        s.insert(start, ' ');
                    }
                    s.push_str(mark);
                }
                if trailing && !s.ends_with(char::is_whitespace) {
                    s.push(' ');
                }
            }
            "a" | "img" => {
                let img = n.tag == "img";
                let mut label = String::new();
                if img {
                    inline(&n.attr("alt").unwrap_or_default(), &mut label);
                    if label.trim().is_empty() {
                        return;
                    }
                } else {
                    self.children(n, &mut label);
                    if label.trim().is_empty() {
                        if let Some(fallback) =
                            n.attr("aria-label").or_else(|| n.attr("title"))
                        {
                            inline(&fallback, &mut label);
                        }
                    }
                    if label.trim().is_empty() {
                        return;
                    }
                }
                let url = n
                    .attr(if img { "src" } else { "href" })
                    .map(|r| resolve(self.base, &r))
                    .unwrap_or_default();
                if !s.is_empty()
                    && !s.ends_with(char::is_whitespace)
                    && !s.ends_with(['(', '[', '/'])
                {
                    s.push(' ');
                }
                if url.is_empty() {
                    s.push_str(label.trim());
                } else {
                    if img {
                        s.push('!');
                    }
                    let _ = write!(s, "[{}]({})", label.trim(), dest(&url));
                }
            }
            "pre" | "code" => {
                let raw = text_of(self.nodes, i);
                if n.tag == "pre" {
                    block(s);
                    let mark = fence(&raw, 3);
                    let _ = write!(s, "{mark}\n{}", raw.trim_end_matches('\n'));
                    s.push('\n');
                    s.push_str(&mark);
                    block(s);
                } else {
                    let mark = fence(&raw, 1);
                    let pad = if raw.starts_with('\x60') || raw.ends_with('\x60') {
                        " "
                    } else {
                        ""
                    };
                    let _ = write!(s, "{mark}{pad}{raw}{pad}{mark}");
                }
            }
            "blockquote" => {
                block(s);
                let mut body = String::new();
                self.children(n, &mut body);
                for line in body.trim().lines() {
                    s.push_str("> ");
                    s.push_str(line);
                    s.push('\n');
                }
                block(s);
            }
            "ul" | "ol" => {
                block(s);
                self.list(n, 0, s);
                block(s);
            }
            "table" => {
                block(s);
                let mut rows = Vec::new();
                self.rows(n, &mut rows);
                // GFM pads short data rows; only the header needs the full width.
                let cols = rows.iter().map(Vec::len).max().unwrap_or(0);
                for (i, row) in rows.iter().enumerate() {
                    s.push('|');
                    for k in 0..if i == 0 { cols } else { row.len() } {
                        let _ = write!(s, " {} |", row.get(k).map(String::as_str).unwrap_or(""));
                    }
                    s.push('\n');
                    if i == 0 {
                        s.push('|');
                        s.push_str(&" --- |".repeat(cols));
                        s.push('\n');
                    }
                }
                block(s);
            }
            _ => self.children(n, s),
        }
    }
}

pub fn quote(s: &str) -> String {
    let mut out = String::from("\"");
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if c < ' ' => {
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

pub fn convert(html: &str, base: &str) -> String {
    let Some(nodes) = parse(html) else {
        return LIMITED.into();
    };
    let mut sizes = vec![0usize; nodes.len()];
    for (i, n) in nodes.iter().enumerate().rev() {
        sizes[i] = if n.text.is_empty() {
            n.children.iter().map(|&j| sizes[j]).sum()
        } else {
            decode(n.text)
                .split_whitespace()
                .map(|w| w.chars().count() + 1)
                .sum::<usize>()
                .saturating_sub(1)
        };
    }
    let mut title = String::new();
    let mut description = String::new();
    let mut image = String::new();
    let mut canonical = base.to_string();
    for (i, n) in nodes.iter().enumerate() {
        match n.tag.as_str() {
            "title" if title.is_empty() => {
                title = text_of(&nodes, i)
                    .split_whitespace()
                    .collect::<Vec<_>>()
                    .join(" ")
            }
            "meta"
                if n.attr("name")
                    .is_some_and(|v| v.eq_ignore_ascii_case("description")) =>
            {
                description = n.attr("content").unwrap_or_default().into_owned()
            }
            "meta"
                if n.attr("property")
                    .is_some_and(|v| v.eq_ignore_ascii_case("og:image")) =>
            {
                image = n
                    .attr("content")
                    .map_or(String::new(), |v| resolve(base, &v))
            }
            "link"
                if n.attr("rel").is_some_and(|v| {
                    v.split_whitespace()
                        .any(|r| r.eq_ignore_ascii_case("canonical"))
                }) =>
            {
                if let Some(url) = n.attr("href") {
                    canonical = resolve(base, &url);
                }
            }
            _ => {}
        }
    }
    let root = ["main", "article"]
        .iter()
        .find_map(|tag| {
            nodes
                .iter()
                .enumerate()
                .position(|(i, n)| n.tag == *tag && sizes[i] >= 160)
        })
        .or_else(|| nodes.iter().position(|n| n.tag == "body"))
        .unwrap_or(0);
    let mut out = String::new();
    let renderer = Renderer {
        nodes: &nodes,
        base,
        limited: std::cell::Cell::new(false),
    };
    renderer.render(root, &mut out);
    if !renderer.within_budget(&out) {
        return LIMITED.into();
    }
    let md = out.trim();
    let tokens = md
        .chars()
        .count()
        .div_ceil(4)
        .max((md.split_whitespace().count() * 13).div_ceil(10));
    format!("{{\"title\":{},\"description\":{},\"image\":{},\"canonical\":{},\"tokens\":{tokens},\"markdown\":{}}}",quote(&title),quote(&description),quote(&image),quote(&canonical),quote(md))
}
