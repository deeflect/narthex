import assert from "node:assert/strict";
import test, { beforeEach, mock } from "node:test";
import { answerSql, parseQuery } from "./analytics.mjs";
import { body, env } from "./workers.mjs";

const { query, reader, validateDataset } = await import("../worker/analytics.ts");
const { buildSites } = await import("../worker/stats.ts");
const { check, icon, readPage } = await import("../worker/pages.ts");
const { menu, settings } = await import("../worker/data.ts");
const { GET } = await import("../src/pages/api/icon.ts");
const { POST } = await import("../src/pages/api/auth/[step].ts");

const calls = [];
/** Answers every fetch and remembers it. */
const answer = (make) => {
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), sql: init?.body, accept: init?.headers?.Accept });
    return make(String(url), init);
  };
};
const failure = (code, status) => (e) => e.code === code && (status === undefined || e.status === status);
const html = { headers: { "Content-Type": "text/html" } };
const urlset = (n, at = "") => `<urlset>${Array.from({ length: n }, (_, i) => `<url><loc>https://example.com/${at}${i}</loc></url>`).join("")}</urlset>`;
const index = (n) =>
  `<sitemapindex>${Array.from({ length: n }, (_, i) => `<sitemap><loc>https://example.com/s${i}.xml</loc></sitemap>`).join("")}</sitemapindex>`;
const rows = (n) => Response.json({ data: Array(n).fill({ n: "1" }) });

let errors, warnings;
beforeEach(() => {
  calls.length = 0;
  mock.restoreAll();
  errors = mock.method(console, "error", () => {}).mock;
  warnings = mock.method(console, "warn", () => {}).mock;
});

test("query caches answers and drops the least recently used", async () => {
  answer(() => rows(1));
  await query(env, "keep");
  for (let i = 0; i < 31; i++) await query(env, "lru " + i);
  await query(env, "keep");
  assert.equal(calls.length, 32, "a hit makes no request");
  await query(env, "lru 31");
  await query(env, "keep");
  assert.equal(calls.length, 33, "a hit keeps an answer in");
  await query(env, "lru 0");
  assert.equal(calls.length, 34, "the oldest answer went");
});

test("query does not cache huge answers and warns when one is cut", async () => {
  answer(() => rows(15_001));
  await query(env, "huge");
  await query(env, "huge");
  assert.equal(calls.length, 2);
  assert.equal(warnings.callCount(), 0);
  answer(() => rows(50_000));
  await reader(env, "7d", 0).totals();
  assert.equal(warnings.callCount(), 1);
});

test("query keeps few rows in all and a renewed answer longest", async (t) => {
  let clock = Date.now() + 3_600_000;
  t.mock.method(Date, "now", () => clock);
  answer(() => rows(15_000));
  for (const sql of ["big 0", "big 1", "big 2", "big 3"]) await query(env, sql);
  assert.equal(calls.length, 4);
  for (const sql of ["big 1", "big 2", "big 3"]) await query(env, sql);
  assert.equal(calls.length, 4, "45,000 rows fit");
  await query(env, "big 0");
  assert.equal(calls.length, 5, "the oldest made room");

  // Two requests miss at once, and the slow one saves over an answer that is no longer the newest.
  clock += 3_600_000;
  const waiting = [];
  answer((_, init) => (init.body.startsWith("same") ? new Promise((done) => waiting.push(() => done(rows(15_000)))) : rows(15_000)));
  const [one, two] = [query(env, "same"), query(env, "same")];
  waiting[0]();
  await one;
  await query(env, "next 0");
  await query(env, "next 1");
  waiting[1]();
  await two;
  await query(env, "next 2");
  const before = calls.length;
  await query(env, "same");
  assert.equal(calls.length, before, "saved again, so last to go");
});

test("every answer that reaches its limit warns", async () => {
  const all = reader(env, "7d", 1e12);
  answer(() => rows(999));
  await reader(env, "7d", 2e12).missing();
  assert.equal(warnings.callCount(), 0);
  answer(() => rows(1000));
  await all.missing();
  assert.equal(warnings.callCount(), 1);
  answer(() => rows(5000));
  await all.paths();
  assert.equal(warnings.callCount(), 2);
});

test("trends ask for coarser steps over longer periods, and unnamed paths come first", async () => {
  const end = Date.parse("2026-12-23T12:35:00Z");
  answer((_, init) => Response.json({ data: answerSql(init.body) }));
  for (const [period, step, every, most] of [
    ["24h", "'1' HOUR", 1, 25],
    ["7d", "'4' HOUR", 4, 43],
    ["30d", "'1' DAY", 24, 31],
  ]) {
    const found = await reader(env, period, end).trends();
    const { sql } = calls.at(-1);
    assert.ok(sql.includes(`toStartOfInterval(timestamp, INTERVAL ${step})`), sql);
    assert.equal(parseQuery(sql).every, every);
    assert.ok(new Set(found.map((r) => r.t)).size <= most);
    const sites = buildSites(await reader(env, period, end).totals(), found, end, period, [], (host) => host);
    assert.ok(sites.length >= 2);
    for (const s of sites) assert.ok(Math.abs(s.trend.reduce((a, b) => a + b) - s.visits) < 0.001, "no visit is lost");
  }
  const paths = await reader(env, "30d", end).paths();
  assert.match(calls.at(-1).sql, /GROUP BY host, path, unnamed ORDER BY unnamed DESC, n DESC LIMIT 5000 FORMAT JSON$/);
  assert.equal(paths[0].path, "[redacted]");
});

test("query explains failures and never caches them", async () => {
  for (const status of [401, 403]) {
    const res = body("no", { status });
    answer(() => res);
    await assert.rejects(query(env, "refused"), failure("token_refused", 503));
    assert.ok(res.seen.cancelled);
  }
  assert.equal(errors.callCount(), 0);
  const bad = [
    () => new Response("not json"),
    () => Response.json({}),
    () => Response.json(null),
    () => Response.json({ data: "x" }),
    () => new Response("oops", { status: 500 }),
    () => {
      throw new Error("offline");
    },
  ];
  for (const [i, make] of bad.entries()) {
    answer(make);
    await assert.rejects(query(env, "bad"), failure("stats_down", 502));
    assert.equal(errors.callCount(), i + 1);
    assert.equal(errors.calls.at(-1).arguments[1].account, "acc");
  }
  answer(() => rows(1));
  assert.equal((await query(env, "bad")).length, 1);
});

test("reader checks the dataset and the site, and the fake server reads its SQL", async () => {
  assert.equal(validateDataset("agent_edge_events"), "agent_edge_events");
  for (const name of ["", "a b", "a;b", "a-b"]) assert.throws(() => validateDataset(name), failure("stats_down"));
  assert.throws(() => reader({ ...env, DATASET: "x; DROP" }, "7d", 0), failure("stats_down"));
  for (const site of ["", "x' OR 1=1 --", "localhost", "1.2.3.4"]) assert.throws(() => reader(env, "7d", 0, site), failure("bad_request", 400));

  answer(() => rows(0));
  const end = Date.parse("2026-12-23T12:00:00Z");
  for (const site of ["minimal.example.com", "www.minimal.example.com"]) await reader(env, "24h", end, site).totals();
  assert.equal(calls.length, 1, "www. and bare share one answer");
  assert.match(calls[0].sql, /blob1 IN \('minimal\.example\.com', 'www\.minimal\.example\.com'\)/);
  const all = reader(env, "24h", end, "minimal.example.com");
  for (const kind of ["hours", "paths", "missing", "trends"]) {
    await all[kind]();
    const parsed = parseQuery(calls.at(-1).sql);
    assert.equal(parsed.site, "minimal.example.com");
    assert.equal(parsed.kind, kind);
    assert.equal(parsed.end, end);
  }
  assert.equal(parseQuery("WHERE blob1 = 'minimal.example.com'").site, "minimal.example.com");
  assert.equal(parseQuery("WHERE blob2 IN ('markdown')").site, null);

  await reader(env, "24h", end).paths();
  const { sql } = calls.at(-1);
  assert.match(sql, /NOT IN \('\/robots\.txt', '\/llms\.txt', '\/llms-full\.txt', '\/agents\.md'\) AND blob4 NOT LIKE '\/\.well-known\/%'/);
  assert.match(sql, /if\(blob4 LIKE '%\[redacted\]%', '\[redacted\]', blob4\) AS path/);
});

test("readPage reads both versions and gives up bodies it does not want", async () => {
  const pair = (plain, asked) => {
    answer((_, init) => (init.headers.Accept === "text/markdown" ? asked : plain));
    return [plain, asked];
  };
  const md = { headers: { "Content-Type": "text/markdown; charset=utf-8" } };
  pair(body("<p>Hello</p>", html), body("Hello", md));
  assert.deepEqual(await readPage("example.com", "docs"), { url: "https://example.com/docs", html: 12, md: 5, markdown: "Hello" });
  for (const [plain, asked, code] of [
    [body("x", { ...html, status: 500 }), body("x", md), "no_answer"],
    [body("x", md), body("x", md), "already_markdown"],
    [body("x", { headers: { "Content-Type": "image/png" } }), body("x", md), "not_html"],
    [body("x", html), body("x", html), "failed"],
  ]) {
    pair(plain, asked);
    await assert.rejects(readPage("example.com", "/"), failure(code));
    assert.ok(plain.seen.cancelled && asked.seen.cancelled, code);
  }
  // One side never answers: the other must not be left open.
  const plain = body("x", html);
  answer((_, init) => {
    if (init.headers.Accept === "text/markdown") throw new Error("offline");
    return plain;
  });
  await assert.rejects(readPage("example.com", "/"), failure("no_answer"));
  await new Promise(setImmediate);
  assert.ok(plain.seen.cancelled);
  await assert.rejects(readPage("example.com", "x".repeat(1001)), failure("bad_request", 400));
});

test("check counts sitemap parts at most two at a time", async () => {
  let open = 0,
    peak = 0;
  answer(async (url) => {
    if (url.endsWith("/sitemap.xml")) return new Response(index(6));
    if (!/\/s\d\.xml$/.test(url)) return new Response("<p>", html);
    peak = Math.max(peak, ++open);
    await new Promise((r) => setTimeout(r, 5));
    open--;
    return url.endsWith("/s0.xml") ? new Response("", { status: 500 }) : new Response(urlset(2, url.at(-5) + "/"));
  });
  assert.deepEqual(await check("example.com"), { domain: "example.com", sitemap: 10, html: 3 });
  assert.equal(peak, 2);
});

test("check finds no sitemap when every part fails or is an index", async () => {
  for (const part of [() => new Response("", { status: 404 }), () => new Response(index(1)), () => new Response("<html>")]) {
    answer((url) => (url.endsWith("/sitemap.xml") ? new Response(index(3)) : part()));
    assert.equal((await check("example.com")).sitemap, null);
  }
});

test("check falls back to the other sitemap address and gives up unread bodies", async () => {
  // Some sites answer every path with their app.
  for (const first of [() => body("", { status: 404 }), () => body("<!doctype html><p>", html)]) {
    answer((url) =>
      url.endsWith("/sitemap-index.xml") ? new Response(urlset(4)) : url.endsWith("/sitemap.xml") ? first() : new Response("", { status: 404 }),
    );
    assert.equal((await check("example.com")).sitemap, 4);
  }
  const all = [];
  answer(() => {
    const res = body("x", { status: 503 });
    all.push(res);
    return res;
  });
  assert.deepEqual(await check("example.com"), { domain: "example.com", sitemap: null, html: null });
  assert.equal(all.length, 3);
  assert.ok(all.every((r) => r.seen.cancelled));
});

test("check counts a page listed twice once, and at most 50,000", async () => {
  answer((url) => (url.endsWith("/sitemap.xml") ? new Response(index(3)) : new Response(urlset(url.endsWith("/s2.xml") ? 5 : 3))));
  assert.equal((await check("example.com")).sitemap, 5);
  answer((url) => (url.endsWith("/sitemap.xml") ? new Response(index(2)) : new Response(urlset(30_000, url.at(-5) + "/"))));
  assert.equal((await check("example.com")).sitemap, 50_000);
});

test("check asks a site that does not answer for one sitemap only", async () => {
  const asked = () => calls.filter((c) => c.url.includes("sitemap")).length;
  answer(() => {
    throw new DOMException("slow", "TimeoutError");
  });
  assert.deepEqual(await check("example.com"), { domain: "example.com", sitemap: null, html: null });
  assert.equal(asked(), 1);
  // A redirect we do not follow is an answer: the other address may still work.
  answer((url) =>
    url.endsWith("/sitemap.xml")
      ? new Response(null, { status: 301, headers: { Location: "http://example.com/x" } })
      : url.endsWith("/sitemap-index.xml")
        ? new Response(urlset(2))
        : new Response("", { status: 404 }),
  );
  assert.equal((await check("example.com")).sitemap, 2);
});

test("icon takes a timeout or a 429 as busy, and a foreign icon as none", async () => {
  const home = () => new Response("<p>", html);
  const slow = () => {
    throw new DOMException("slow", "TimeoutError");
  };
  const late = () =>
    new Response(
      new ReadableStream({
        pull: slow,
      }),
      { headers: { "Content-Type": "image/png" } },
    );
  for (const busy of [slow, late, () => new Response("", { status: 429 })]) {
    answer((url) => (url.endsWith("/favicon.ico") ? busy() : home()));
    await assert.rejects(icon("example.com"), failure("no_answer", 502));
  }
  answer((url) => (url.endsWith("/favicon.ico") ? new Response("", { status: 404 }) : new Response("", { status: 429 })));
  await assert.rejects(icon("example.com"), failure("no_answer", 502));
  answer((url) => (url.endsWith("/favicon.ico") ? new Response(null, { status: 302, headers: { Location: "https://cdn.example/i.ico" } }) : home()));
  await assert.rejects(icon("example.com"), failure("not_found", 404));
  assert.ok(!calls.some((c) => c.url.includes("cdn.example")));
});

test("icon stops reading a huge home page and tells no icon from a site that is down", async () => {
  const home = body("x", { headers: { "Content-Type": "text/html", "Content-Length": String(3 << 20) } });
  answer((url) => (url.endsWith("/favicon.ico") ? new Response("ico", { headers: { "Content-Type": "image/x-icon" } }) : home));
  assert.equal(await (await icon("example.com")).text(), "ico");
  assert.ok(home.seen.cancelled);
  answer(() => new Response("", { status: 404 }));
  await assert.rejects(icon("example.com"), failure("not_found", 404));
  answer(() => new Response("", { status: 503 }));
  await assert.rejects(icon("example.com"), failure("no_answer", 502));
});

test("icon decodes inline data:image/* icons safely and skips non-image or broken ones", async () => {
  const svg = "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'><rect width='100%' height='100%'/></svg>";
  answer(() => new Response(`<link rel="icon" href="data:image/svg+xml,${encodeURIComponent(svg).replace(/%25/g, "%")}">`, html));
  const res = await icon("docs.example.com");
  assert.equal(res.headers.get("Content-Type"), "image/svg+xml");
  assert.match(res.headers.get("Content-Security-Policy") ?? "", /\bsandbox\b/);
  assert.equal(res.headers.get("X-Content-Type-Options"), "nosniff");
  assert.equal(await res.text(), svg);
  assert.equal(calls.length, 1, "no second fetch needed for an inline icon");

  const png = Buffer.from([137, 80, 78, 71]).toString("base64");
  answer(() => new Response(`<link rel="icon" href="data:image/png;base64,${png}">`, html));
  const pngRes = await icon("docs.example.com");
  assert.equal(pngRes.headers.get("Content-Type"), "image/png");
  assert.deepEqual([...new Uint8Array(await pngRes.arrayBuffer())], [137, 80, 78, 71]);

  // Non-image, malformed base64, and oversize data: URIs are skipped in favor of /favicon.ico.
  for (const href of ["data:text/html,<script>1</script>", "data:image/png;base64,!!!", `data:image/svg+xml,${"a".repeat(720_000)}`]) {
    answer((url) =>
      url.endsWith("/favicon.ico") ? new Response("ico", { headers: { "Content-Type": "image/x-icon" } }) : new Response(`<link rel="icon" href="${href}">`, html),
    );
    assert.equal(await (await icon("docs.example.com")).text(), "ico", href.slice(0, 32));
  }
});

test("the icon route remembers only a sure answer", async () => {
  const saved = [];
  globalThis.caches = { default: { match: async () => undefined, put: async (_, res) => void saved.push(res) } };
  const ask = (host = "example.com") => GET({ url: new URL(`https://n.test/api/icon?host=${encodeURIComponent(host)}`), locals: { cfContext: { waitUntil() {} } } });
  answer(() => new Response("", { status: 503 }));
  assert.equal((await ask()).headers.get("Cache-Control"), "private, max-age=60");
  assert.equal(saved.length, 0);
  answer(() => new Response("", { status: 404 }));
  assert.equal((await ask()).headers.get("Cache-Control"), "private, max-age=86400");
  assert.equal(saved.length, 1);
  assert.equal(saved[0].headers.get("Cache-Control"), "public, max-age=86400");
  globalThis.caches.default.match = async () => saved[0];
  assert.equal((await ask()).headers.get("Cache-Control"), "private, max-age=86400", "a saved answer is private too");

  // Retired/unregistered public hosts leave a blank gap without fetching or caching; invalid hosts 404.
  const before = calls.length;
  const retired = await ask("retired.example");
  assert.equal(retired.status, 200);
  assert.equal(retired.headers.get("Content-Type"), "image/svg+xml");
  assert.equal(retired.headers.get("Cache-Control"), "private, max-age=300");
  assert.equal(calls.length, before);
  assert.equal(saved.length, 1);
  assert.equal((await ask("not-a-host")).status, 404);
});

test("the auth route refuses a body that is too large", async () => {
  env.AUTH_LIMIT = { limit: async () => ({ success: true }) };
  const auth = { loginOptions: async () => ({ challenge: "c" }) };
  globalThis.__exports.Auth = { idFromName: () => 0, get: () => auth };
  const ask = (text) =>
    POST({
      params: { step: "login-options" },
      locals: { token: null },
      request: new Request("https://n.test/", { method: "POST", body: text, headers: { "Content-Type": "application/json" } }),
    });
  assert.equal((await ask("")).status, 200);
  assert.equal((await ask(JSON.stringify({ x: "x".repeat(70_000) }))).status, 400);
});

test("menu lists each registered site once, most visited first", () => {
  const list = menu({
    flow: [
      { agent: "a", host: "www.minimal.example.com", n: 5 },
      { agent: "b", host: "minimal.example.com", n: 5 },
      { agent: "a", host: "example.com", n: 8 },
      { agent: "a", host: "stranger.example", n: 99 },
    ],
  });
  assert.deepEqual(list.slice(0, 2), ["minimal.example.com", "example.com"]);
  assert.equal(new Set(list).size, list.length);
  assert.ok(!list.includes("www.minimal.example.com") && !list.includes("stranger.example"));
});

test("settings says what is wrong with the token", async () => {
  globalThis.__exports.Auth = { idFromName: () => 0, get: () => ({ settings: async () => ({ passkeys: [], devices: [] }) }) };
  const token = async () => (await settings("t")).token;
  answer(() => new Response("", { status: 500 }));
  assert.equal(await token(), "unavailable");
  answer(() => new Response("", { status: 403 }));
  assert.equal(await token(), "refused");
  env.DATASET = "a b";
  assert.equal(await token(), "unavailable");
  env.DATASET = "events";
  answer(() => rows(1));
  assert.equal(await token(), "working");
});
