use std::borrow::Cow;

pub fn decode(input: &str) -> Cow<'_, str> {
    if !input.contains('&') {
        return Cow::Borrowed(input);
    }
    let mut out = String::new();
    let mut rest = input;
    while let Some((before, after)) = rest.split_once('&') {
        out.push_str(before);
        let end = after.bytes().take(16).position(|b| b == b';');
        let value = end.and_then(|n| match &after[..n] {
            "amp" => Some('&'),
            "lt" => Some('<'),
            "gt" => Some('>'),
            "quot" => Some('"'),
            "apos" => Some('\''),
            "nbsp" => Some(' '),
            "mdash" => Some('—'),
            "ndash" => Some('–'),
            "hellip" => Some('…'),
            s => {
                let num = if let Some(hex) = s.strip_prefix("#x").or_else(|| s.strip_prefix("#X")) {
                    u32::from_str_radix(hex, 16).ok()
                } else {
                    s.strip_prefix('#').and_then(|d| d.parse().ok())
                };
                num.map(|n| char::from_u32(n).filter(|c| *c != '\0').unwrap_or('�'))
            }
        });
        if let (Some(n), Some(c)) = (end, value) {
            out.push(c);
            rest = &after[n + 1..];
        } else {
            out.push('&');
            rest = after;
        }
    }
    out.push_str(rest);
    Cow::Owned(out)
}

#[derive(Default)]
pub struct Node<'a> {
    pub tag: String,
    pub text: &'a str,
    pub attrs: Vec<(&'a str, &'a str)>,
    pub children: Vec<usize>,
}

impl Node<'_> {
    pub fn attr(&self, name: &str) -> Option<Cow<'_, str>> {
        self.attrs
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| decode(v))
    }
    fn hidden(&self) -> bool {
        if self.attr("hidden").is_some()
            || self
                .attr("aria-hidden")
                .is_some_and(|v| v.trim().eq_ignore_ascii_case("true"))
        {
            return true;
        }
        self.attr("style").is_some_and(|style| {
            style
                .split(';')
                .filter_map(|rule| rule.split_once(':'))
                .any(|(k, v)| {
                    let v = v
                        .split('!')
                        .next()
                        .unwrap_or("")
                        .trim()
                        .to_ascii_lowercase();
                    match k.trim().to_ascii_lowercase().as_str() {
                        "display" => v == "none",
                        "visibility" => v == "hidden",
                        "opacity" | "font-size" => {
                            let n =
                                v.trim_end_matches(|c: char| c.is_ascii_alphabetic() || c == '%');
                            n.parse::<f64>() == Ok(0.0)
                        }
                        _ => false,
                    }
                })
        })
    }
}

fn tag_end(s: &str) -> Option<usize> {
    let mut quote = 0;
    for (i, b) in s.bytes().enumerate() {
        if quote != 0 {
            if b == quote {
                quote = 0;
            }
        } else if matches!(b, b'\'' | b'"') {
            quote = b;
        } else if b == b'>' {
            return Some(i);
        }
    }
    None
}

fn attributes(mut s: &str) -> Vec<(&str, &str)> {
    let mut attrs = Vec::new();
    while !s.is_empty() {
        s = s.trim_start_matches(|c: char| c.is_ascii_whitespace() || c == '/');
        let n = s
            .find(|c: char| c.is_ascii_whitespace() || matches!(c, '/' | '='))
            .unwrap_or(s.len());
        if n == 0 {
            if s.starts_with('=') {
                s = &s[1..];
                continue;
            }
            break;
        }
        let key = &s[..n];
        s = s[n..].trim_start();
        let mut val = "";
        if let Some(after) = s.strip_prefix('=') {
            s = after.trim_start();
            if s.starts_with(['\'', '"']) {
                let quote = s.as_bytes()[0] as char;
                s = &s[1..];
                let end = s.find(quote).unwrap_or(s.len());
                val = &s[..end];
                s = s[end..].strip_prefix(quote).unwrap_or("");
            } else {
                let end = s.find(char::is_whitespace).unwrap_or(s.len());
                val = &s[..end];
                s = &s[end..];
            }
        }
        if [
            "hidden",
            "aria-hidden",
            "style",
            "name",
            "content",
            "property",
            "rel",
            "href",
            "src",
            "alt",
            "start",
            "aria-label",
            "title",
        ]
        .iter()
        .any(|k| key.eq_ignore_ascii_case(k))
            && !attrs
                .iter()
                .any(|(k, _): &(&str, &str)| k.eq_ignore_ascii_case(key))
        {
            attrs.push((key, val));
        }
    }
    attrs
}

pub fn parse(html: &str) -> Option<Vec<Node<'_>>> {
    let mut nodes = vec![Node::default()];
    let mut stack = vec![(String::new(), Some(0usize))];
    let mut s = html;
    while !s.is_empty() {
        if nodes.len() >= 65536 {
            return None;
        }
        let parent = stack.last().and_then(|p| p.1);
        let next = s.as_bytes().get(1).copied().unwrap_or(0);
        if !s.starts_with('<')
            || !(next.is_ascii_alphabetic() || matches!(next, b'!' | b'/' | b'?'))
        {
            let start = usize::from(s.starts_with('<'));
            let end = s[start..].find('<').map_or(s.len(), |n| n + start);
            if let Some(p) = parent {
                let id = nodes.len();
                nodes[p].children.push(id);
                nodes.push(Node {
                    text: &s[..end],
                    ..Node::default()
                });
            }
            s = &s[end..];
            continue;
        }
        if let Some(after) = s.strip_prefix("<!--") {
            s = after.split_once("-->").map_or("", |(_, tail)| tail);
            continue;
        }
        let Some(end) = tag_end(&s[1..]).map(|i| i + 1) else {
            break;
        };
        let token = &s[1..end];
        s = &s[end + 1..];
        if token.starts_with(['!', '?']) {
            continue;
        }
        let closing = token.starts_with('/');
        let token = token.trim_start_matches('/');
        let n = token
            .find(|c: char| c.is_ascii_whitespace() || c == '/')
            .unwrap_or(token.len());
        if n == 0 {
            continue;
        }
        let name = token[..n].to_ascii_lowercase();
        if closing {
            if let Some(i) = stack.iter().rposition(|p| p.0 == name) {
                stack.truncate(i);
            }
            continue;
        }
        // Raw-text bodies can contain arbitrary apparent tags, including ancestor closes.
        if matches!(name.as_str(), "script" | "style" | "iframe" | "noscript") {
            let mut rest = s;
            s = "";
            while let Some((_, tail)) = rest.split_once("</") {
                if tail
                    .get(..name.len())
                    .is_some_and(|v| v.eq_ignore_ascii_case(&name))
                    && tail
                        .as_bytes()
                        .get(name.len())
                        .is_some_and(|b| b.is_ascii_whitespace() || *b == b'>' || *b == b'/')
                {
                    s = tail.split_once('>').map_or("", |(_, r)| r);
                    break;
                }
                rest = tail;
            }
            continue;
        }
        let self_closing = token.trim_end().ends_with('/');
        if name == "svg" {
            if self_closing {
                continue;
            }
            let mut depth = 1usize;
            while !s.is_empty() && depth > 0 {
                let Some(lt) = s.find('<') else {
                    s = "";
                    break;
                };
                s = &s[lt..];
                if let Some(after) = s.strip_prefix("<!--") {
                    s = after.split_once("-->").map_or("", |(_, tail)| tail);
                    continue;
                }
                let Some(te) = tag_end(&s[1..]).map(|i| i + 1) else {
                    s = "";
                    break;
                };
                let t = &s[1..te];
                s = &s[te + 1..];
                let is_close = t.starts_with('/');
                let body = t.trim_start_matches('/');
                let tn = body
                    .find(|c: char| c.is_ascii_whitespace() || c == '/')
                    .unwrap_or(body.len());
                if body[..tn].eq_ignore_ascii_case("svg") {
                    if is_close {
                        depth -= 1;
                    } else if !t.trim_end().ends_with('/') {
                        depth += 1;
                    }
                }
            }
            continue;
        }
        let top = stack.last().map(|p| p.0.as_str()).unwrap_or("");
        if matches!(
            (top, name.as_str()),
            ("p", "p" | "div" | "ul" | "ol" | "section")
                | ("li", "li")
                | ("tr", "tr")
                | ("td" | "th", "td" | "th")
        ) {
            stack.pop();
        }
        let mut id = None;
        if let Some(p) = stack.last().and_then(|pair| pair.1) {
            if !matches!(
                name.as_str(),
                "footer" | "aside" | "nav" | "svg" | "template"
            ) {
                let node = Node {
                    tag: name.clone(),
                    attrs: attributes(&token[n..]),
                    ..Node::default()
                };
                if !node.hidden() {
                    let index = nodes.len();
                    id = Some(index);
                    nodes[p].children.push(index);
                    nodes.push(node);
                }
            }
        }
        if !matches!(
            name.as_str(),
            "br" | "img"
                | "hr"
                | "meta"
                | "link"
                | "input"
                | "area"
                | "base"
                | "col"
                | "embed"
                | "param"
                | "source"
                | "track"
                | "wbr"
        ) && !self_closing
        {
            // Bound stack use and work for adversarial nesting.
            if stack.len() >= 96 {
                return None;
            }
            stack.push((name, id));
        }
    }
    Some(nodes)
}
