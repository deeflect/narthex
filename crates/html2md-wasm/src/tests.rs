use super::{
    markdown::{convert, rendered_len, resolve},
    parser::decode,
    search::{search, stem},
};
use std::borrow::Cow;
const MAX_OUTPUT: usize = 4 * 1024 * 1024;
fn md(s: &str) -> String {
    convert(s, "https://test.com/dir/page?q=1")
}
#[test]
fn headings_and_inline() {
    let s = md("<h1>Hello</h1><h6>There</h6><p><strong>B</strong> <i>I</i><br>line</p><hr>");
    for token in ["# Hello", "###### There", "**B** *I*", "  \\nline", "---"] {
        assert!(s.contains(token), "{s}");
    }
}
#[test]
fn links_and_images() {
    let s =
        md("<a href='../x?x=1&amp;y=2'>read</a><img src='/pic.png' alt='diagram'><img src='bad'>");
    assert!(s.contains("[read](https://test.com/x?x=1&y=2)"));
    assert!(s.contains("![diagram](https://test.com/pic.png)"));
    assert!(!s.contains("bad"));
}
#[test]
fn url_components() {
    let b = "https://test.com/a/p?q=2";
    for (r, e) in [
        ("#t", "https://test.com/a/p?q=2#t"),
        ("?q=1", "https://test.com/a/p?q=1"),
        ("//cdn.net/x", "https://cdn.net/x"),
        ("../../x", "https://test.com/x"),
        ("./é/", "https://test.com/a/é/"),
        ("javascript:alert(1)", ""),
        ("..", "https://test.com/"),
        ("/.", "https://test.com/"),
        ("/..", "https://test.com/"),
    ] {
        assert_eq!(resolve(b, r), e);
    }
}
#[test]
fn metadata() {
    let s=md("<head><title>A &amp; B</title><META name='description' content='four > two'><meta property='og:image' content='/pic'><link rel='alternate canonical' href='/real'></head><p>hi");
    for t in [
        "\"title\":\"A & B\"",
        "\"description\":\"four > two\"",
        "https://test.com/pic",
        "https://test.com/real",
        "\"markdown\":\"hi\"",
    ] {
        assert!(s.contains(t), "{s}");
    }
}
#[test]
fn main_threshold() {
    let long = "é".repeat(160);
    let s = md(&format!("<body>outside<main><b>{long}</b></main></body>"));
    assert!(!s.contains("outside"));
    assert!(md("<body>outside<main>short</main></body>").contains("outside"));
}
#[test]
fn tables() {
    let s=md("<table><thead><tr><th>Col</th><th>N</th></tr></thead><tbody><tr><td>A|B</td><td>2</td></tr></tbody></table>");
    assert!(s.contains("| Col | N |\\n| --- | --- |\\n| A\\\\|B | 2 |"));
}
#[test]
fn code_and_quote() {
    let s = md(
        "<pre><code>a\n  b\n\n\nc &lt; d</code></pre><blockquote>yay</blockquote><code>x</code>",
    );
    assert!(s.contains("\x60\x60\x60\\na\\n  b\\n\\n\\nc < d\\n\x60\x60\x60"));
    assert!(s.contains("> yay"));
    assert!(s.contains("\x60x\x60"));
}
#[test]
fn nested_lists() {
    let s = md("<ol start=2><li>one<ul><li>deep</li></ul></li><li>two</li></ol>");
    assert!(s.contains("2. one\\n   - deep\\n3. two"), "{s}");
}
#[test]
fn hidden_elements() {
    for name in [
        "script", "style", "noscript", "template", "svg", "iframe", "footer", "aside", "nav",
    ] {
        let s = md(&format!("before<{name}>secret</{name}>after"));
        assert!(!s.contains("secret"), "{name}");
        assert!(s.contains("after"));
    }
    for attr in [
        "hidden",
        "Aria-Hidden=TRUE",
        "style='display: NONE !important'",
        "style='visibility:hidden'",
        "style='opacity:0.0'",
        "style='font-size:0px'",
    ] {
        assert!(!md(&format!("<div {attr}><p>secret</p></div>")).contains("secret"));
    }
    assert!(md("<p style='opacity:0.5'>visible").contains("visible"));
}
#[test]
fn raw_text() {
    assert!(!md("<script>\"</main><p>secret\"</ScRiPt><p>ok").contains("secret"));
}
#[test]
fn malformed_utf8_safe() {
    for s in [
        "abc < é",
        "<i 'é",
        "<!-- open",
        "</>",
        "<>",
        "<p a== x='>'>☕",
        "&éééééééé;",
        "<script></s💜",
        "</bad>♥",
    ] {
        let _ = md(s);
    }
    let _ = md(&"<div>".repeat(20000));
}
#[test]
fn entities() {
    assert_eq!(
        decode("&amp;&lt;&gt;&quot;&#39;&apos;&nbsp;&mdash;&ndash;&hellip;&#9731;&#x1F41F;"),
        "&<>\"'' —–…☃🐟"
    );
}
#[test]
fn token_estimate() {
    assert!(md("a b c").contains("\"tokens\":4"));
}
#[test]
fn bm25_rank_and_limit() {
    let corpus="# Docs\n## General\nOnly finance is listed.\n- [Finance guide](https://test/finance): finance resources\n- [News](https://test/news): weather";
    let s = search(corpus, "finance guide", 1);
    assert!(s.starts_with("# Search results for: \"finance guide\"\n\n"));
    assert!(s.contains("https://test/finance"));
    assert!(!s.contains("General"));
}
#[test]
fn search_fallback_and_escape() {
    let s = search("- [Home](/home): Intro", "x\n# none", 2);
    assert!(s.contains("No matching sections found."));
    assert!(s.contains("[Home](/home)"));
    assert!(!s.contains("\n# none"));
}

#[test]
fn whitespace_inside_emphasis() {
    let s = md("<p>one<strong> two </strong>three <em> </em></p>");
    assert!(s.contains("one **two** three"), "{s}");
    assert!(!s.contains("****"));
}

#[test]
fn skips_dense_inline_svg_without_hitting_depth_limit() {
    let mut html = String::from("<main><h1>Deeflect</h1><svg viewBox=\"0 0 100 100\">");
    for _ in 0..120 {
        html.push_str("<path d=\"M0 0 L10 10\" />");
    }
    html.push_str("<svg><circle r=\"5\"/></svg></svg><p>Real copy survives.</p></main>");
    let s = md(&html);
    assert!(!s.contains("\"limited\":true"), "{s}");
    assert!(s.contains("# Deeflect"), "{s}");
    assert!(s.contains("Real copy survives."), "{s}");
}

#[test]
fn adversarial_nesting_and_node_floods_stay_bounded() {
    let quotes = "<blockquote>".repeat(90) + &"<br>".repeat(60000);
    assert!(md(&quotes).len() < 64 * 1024 * 1024);
    for html in [
        "<p>x</p>".repeat(40000),
        "<a href=\"//e.com/\">".repeat(200),
        "<ul><li>".repeat(100),
        "<!--".repeat(1000),
    ] {
        let s = md(&html);
        assert!(s.starts_with('{') && s.len() < 64 * 1024 * 1024);
    }
    // Unsafe schemes never reach link destinations, even with obfuscation.
    let s = md("<a href=' java&#9;script:alert(1)'>x</a><a href='&#106;avascript:1'>y</a><img src='data:text/html,x' alt='z'>");
    assert!(!s.contains("script:") && !s.contains("data:"), "{s}");
}

#[test]
fn search_inherits_source_only_within_page() {
    let corpus = "# Pears\nSource: https://example.com/pears\n## Grow\nOrchard\n# Unrelated\nOther";
    assert!(search(corpus, "Orchard", 1).contains("[Grow](https://example.com/pears)"));
    assert!(!search(corpus, "Other", 1).contains("/pears"));
}

#[test]
fn search_links_tool_directory_entries() {
    let corpus = "### Tools\n- robots.txt: https://example.com/tools/robots-txt/\n- AI: https://example.com/tools/ai/";
    assert!(search(corpus, "robots", 1).contains("[robots.txt](https://example.com/tools/robots-txt/)"));
}
#[test]
fn search_stopwords_stemming_canonical_and_paren_links() {
    let corpus = "# App\nCanonical URL: https://app.example/\nSource: https://github.com/org/app\n## Pricing\nFair price for teams.\n## Keyboard shortcut\nFast shortcut key.\n- Calculator (https://app.example/calc)\n## Random blog\nWhat is this anyway?";
    let p = search(corpus, "pricing", 2);
    assert!(p.contains("[Pricing](https://app.example/)"), "{p}");
    assert!(!p.contains("github.com/org/app"), "{p}");
    let sc = search(corpus, "shortcuts", 2);
    assert!(sc.contains("Keyboard shortcut"), "{sc}");
    let sw = search(corpus, "what is pricing", 1);
    assert!(sw.contains("Pricing"), "{sw}");
    let paren = search(corpus, "calculator", 1);
    assert!(paren.contains("[Calculator](https://app.example/calc)"), "{paren}");
}
#[test]
fn icon_links_use_aria_label_or_title() {
    let s = md("<a href='/'><svg></svg></a><a href='/a' aria-label='Home'><svg></svg></a><a href='/b' title='GitHub'><svg></svg></a>");
    assert!(s.contains("[Home](https://test.com/a)"), "{s}");
    assert!(s.contains("[GitHub](https://test.com/b)"), "{s}");
}

#[test]
fn nested_line_prefixes_share_the_output_budget() {
    let pre = format!("<pre>x{}x</pre>", "\n".repeat(500_000));
    for open in ["<blockquote>".repeat(90), "<ul><li>".repeat(47)] {
        assert!(md(&format!("{open}{pre}")).contains("\"limited\":true"));
    }
}
#[test]
fn sibling_buffers_share_the_output_budget() {
    // Each level alone fits; only their sum exceeds the cap.
    let base = format!("https://test.com/{}/", "p".repeat(2048));
    let level = format!("<blockquote>{}", "<a href=x>x</a>".repeat(500));
    assert!(convert(&level.repeat(6), &base).contains("\"limited\":true"));
    assert!(convert(&level.repeat(2), &base).contains("> > [x]("));
}
#[test]
fn table_cells_share_the_output_budget() {
    let base = format!("https://test.com/{}/", "p".repeat(2048));
    for cells in [
        "<td><a href=\"x\">x</a></td>".repeat(10_000),
        "<tr><td><a href=\"x\">x</a></td></tr>".repeat(10_000),
    ] {
        let s = convert(&format!("<table><tr>{cells}</table>"), &base);
        assert!(s.contains("\"limited\":true") && s.len() <= MAX_OUTPUT);
    }
}
#[test]
fn deeply_nested_emphasis() {
    let body = "y".repeat(50 * 1024);
    let s = md(&format!("{}{body}{}", "<b> ".repeat(90), " </b>".repeat(90)));
    let marks = "**".repeat(90);
    assert!(s.contains(&format!("\"markdown\":\"{marks}{body}{marks}\"")));
    // A link still separates itself from text before the emphasis.
    let s = md("<p>one<b><a href=/y>two</a></b></p>");
    assert!(s.contains("one **[two](https://test.com/y)**"), "{s}");
}
#[test]
fn json_escaping_stays_bounded() {
    for c in ["\u{1}", "\"", "\\"] {
        let s = md(&format!("<p>{}</p>", c.repeat(1_500_000)));
        assert!(s.len() <= MAX_OUTPUT, "{c:?}");
        assert!(c == "\"" || s.contains("\"limited\":true"), "{c:?}");
    }
    let long = "\u{1}".repeat(1_500_000);
    let s = md(&format!(
        "<title>{long}</title><meta name=description content='{long}'><meta property=og:image content='/{}'><p>hi",
        "i".repeat(4096)
    ));
    assert!(s.len() < 64 * 1024 && s.contains("\"markdown\":\"hi\""));
    assert!(s.contains("\"image\":\"\""));
}
#[test]
fn first_non_empty_metadata_wins() {
    let s = md("<meta name=description content=''><meta name=description content=real><meta property=og:image content=/pic><link rel=canonical href=/real><meta name=description content=''><meta property=og:image content=''><link rel=canonical href=''><p>hi");
    for t in [
        "\"description\":\"real\"",
        "\"image\":\"https://test.com/pic\"",
        "\"canonical\":\"https://test.com/real\"",
    ] {
        assert!(s.contains(t), "{s}");
    }
    assert!(md("<link rel=canonical href=''>").contains("\"canonical\":\"https://test.com/dir/page?q=1\""));
}
#[test]
fn quotes_inside_unquoted_attributes() {
    for tag in ["<div title=it's>", "<div title=a='b>", "<div title = 'a>b'>"] {
        let s = md(&format!("{tag}hi</div><p>after</p>"));
        assert!(s.contains("\"markdown\":\"hi\\n\\nafter\""), "{s}");
    }
}
#[test]
fn omitted_table_end_tags() {
    for (html, b) in [
        ("<table><tr><td>A<td>B<tr><td>C<td>D</table>", "B"),
        ("<table><thead><tr><th>A<th><b>B<tbody><tr><td><p>C<td>D</table>", "**B**"),
    ] {
        let s = md(html);
        assert!(s.contains(&format!("| A | {b} |\\n| --- | --- |\\n| C | D |\"")), "{s}");
    }
    // A nested table must not close the cell that contains it.
    let s = md("<table><tr><td>A<table><tr><td>in</table><td>B</table>");
    assert!(s.contains("in \\\\| \\\\| --- \\\\| | B |"), "{s}");
}
#[test]
fn svg_raw_text_does_not_close_svg() {
    for inner in [
        "<script>var s=\"</svg>\";</script>",
        "<style>/*</svg>*/</style>",
        "<![CDATA[</svg>]]>",
        "<!--</svg>-->",
        "<style/>",
    ] {
        let s = md(&format!(
            "<main><svg>{inner}<p>LEAK</p></svg><p>real</p></main>"
        ));
        assert!(s.contains("\"markdown\":\"real\""), "{s}");
    }
}
#[test]
fn search_links_balance_brackets() {
    let s = search("- [a](https://example.com/x(1)): desc", "desc", 1);
    assert!(s.contains("- [a](https://example.com/x%281%29) — desc\n"), "{s}");
    let s = search("- [a] more text [b](https://example.com/b) hello", "hello", 1);
    assert!(s.contains("\\[a\\] more text b hello\n"), "{s}");
    let s = search("- [f[0]](https://example.com/f): see [g](/g(2)) now", "now", 1);
    assert!(s.contains("- [f\\[0\\]](https://example.com/f) — see g now\n"), "{s}");
}
#[test]
fn stem_borrows() {
    for (word, stemmed) in [("pricing", "pric"), ("stopped", "stop"), ("teams", "team"), ("the", "the"), ("café", "café")] {
        assert!(matches!(stem(word), Cow::Borrowed(s) if s == stemmed), "{word}");
    }
    assert_eq!(stem("queries"), "query");
}
#[test]
fn search_snippet_stops_early_on_unclosed_brackets() {
    let brackets = "[".repeat(100_000);
    let expected = format!(" — {}…\n", "\\[".repeat(200));
    let started = std::time::Instant::now();
    for body in [
        format!("{brackets} needle"),
        format!("{brackets} needle{}", "]".repeat(100_000)),
    ] {
        let s = search(&format!("# T\n{body}"), "needle", 1);
        assert!(s.ends_with(&expected), "{}", s.len());
    }
    // The unbounded scan took 400M steps here.
    assert!(started.elapsed().as_secs() < 2);
}
#[test]
fn search_snippet_truncation_boundary() {
    for (body, snippet) in [
        (format!("- : *needle*  {}", "x".repeat(193)), format!("needle {}\n", "x".repeat(193))),
        (format!("needle {}", "x".repeat(194)), format!("needle {}…\n", "x".repeat(193))),
        (format!("needle {} y", "x".repeat(192)), format!("needle {}…\n", "x".repeat(192))),
        ("needle [[a](/b) [](/c) [d](/e)".into(), "needle \\[a d\n".into()),
    ] {
        let s = search(&format!("# T\n{body}"), "needle", 1);
        assert!(s.ends_with(&format!(" — {snippet}")), "{s}");
    }
}
#[test]
fn escaping_stays_within_the_output_budget() {
    let mib = 1024 * 1024;
    let spaces = " ".repeat(2 * mib);
    let stars = "*".repeat(2 * mib);
    let ticks = "\x60".repeat(2 * mib);
    for html in [
        format!("<a href=\"/{spaces}x\">x</a>"),
        format!("<img alt=x src=\"/{spaces}x\">"),
        format!("<p>x{stars}</p>"),
        format!("<p>{stars}{stars}</p>"),
        format!("<img src=/x alt=\"{stars}{stars}\">"),
        format!("<a href=/x title=\"{stars}{stars}\"></a>"),
        format!("<pre>{ticks}</pre>"),
        format!("<code>{ticks}</code>"),
    ] {
        let name = &html[..12];
        assert!(md(&html).contains("\"limited\":true"), "{name}");
        // The check runs per character, so only a few closing bytes may follow it.
        assert!(rendered_len(&html) <= MAX_OUTPUT + 16, "{name}");
    }
}
