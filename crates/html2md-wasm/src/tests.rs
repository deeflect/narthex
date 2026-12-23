use super::{
    markdown::{convert, resolve},
    parser::decode,
    search::search,
};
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
