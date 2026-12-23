import assert from "node:assert/strict";
import test from "node:test";
import { buildAgents, buildSites, buildStats, parseAdded } from "../worker/stats.ts";

const HOUR = 3_600_000;
const sqlTime = (ms) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");
const same = (host) => host.replace(/^www\./, "");

test("buildStats computes totals, period-over-period change, flow, look, and sentBack", () => {
  const end = Date.parse("2026-12-23T12:00:00Z");
  const hours = [
    { t: sqlTime(end - 2 * HOUR), a: "OAI-SearchBot", k: "ai_crawler", n: "60" },
    { t: sqlTime(end - 2 * HOUR), a: "ChatGPT-User", k: "ai_crawler", n: "20" },
    { t: sqlTime(end - 2 * HOUR), a: "ClaudeBot", k: "ai_crawler", n: "40" },
    { t: sqlTime(end - 2 * HOUR), a: "OAI-SearchBot", k: "markdown", n: "30", h: "300000", m: "60000" },
    { t: sqlTime(end - 2 * HOUR), a: "chatgpt.com", k: "ai_referral", n: "6" },
    { t: sqlTime(end - 2 * HOUR), a: "OAI-SearchBot", k: "not_found_recovery", n: "25" },
  ];
  const totals = [
    { host: "example.com", a: "OAI-SearchBot", k: "ai_crawler", n: "60" },
    { host: "example.com", a: "ChatGPT-User", k: "ai_crawler", n: "20" },
    { host: "docs.example.com", a: "ClaudeBot", k: "ai_crawler", n: "40" },
    { host: "example.com", a: "OAI-SearchBot", k: "markdown", n: "25", h: "250000", m: "125000" },
    { host: "docs.example.com", a: "OAI-SearchBot", k: "markdown", n: "5", h: "50000", m: "5000" },
    { host: "example.com", a: "chatgpt.com", k: "ai_referral", n: "6" },
    { host: "example.com", a: "OAI-SearchBot", k: "not_found_recovery", n: "25" },
  ];
  const prev = [
    { host: "example.com", a: "OAI-SearchBot", k: "ai_crawler", n: "100" },
    { host: "example.com", a: "OAI-SearchBot", k: "markdown", n: "20", h: "200000", m: "40000" },
    { host: "example.com", a: "chatgpt.com", k: "ai_referral", n: "4" },
    { host: "example.com", a: "OAI-SearchBot", k: "not_found_recovery", n: "50" },
  ];

  const s = buildStats({
    period: "7d",
    tz: "UTC",
    end,
    hours,
    totals,
    prev,
    paths: [],
    added: null,
    registered: ["example.com", "docs.example.com", "minimal.example.com"],
    same,
  });

  assert.equal(s.sites, 3);
  assert.equal(s.kpis.visits.value, 120);
  assert.equal(Math.round(s.kpis.visits.change), 20);
  assert.equal(s.kpis.markdown.value, 30);
  assert.equal(Math.round(s.kpis.markdown.change), 50);
  // Current smaller = 100 * (1 - 130000 / 300000) = 56.67%; prev = 80%; delta = -23.33 pts.
  assert.ok(Math.abs(s.kpis.smaller.value - (100 * 17) / 30) < 0.001);
  assert.ok(Math.abs(s.kpis.smaller.change - ((100 * 17) / 30 - 80)) < 0.001);
  assert.equal(s.kpis.sentBack.value, 6);
  assert.equal(Math.round(s.kpis.sentBack.change), 50);
  assert.equal(s.kpis.missing.value, 25);
  assert.equal(Math.round(s.kpis.missing.change), -50);
  assert.deepEqual(s.flow, [
    { agent: "OpenAI", host: "example.com", n: 80 },
    { agent: "Anthropic", host: "docs.example.com", n: 40 },
  ]);
  assert.deepEqual(s.sentBack.sources, [{ source: "ChatGPT", n: 6 }]);
  assert.deepEqual(s.sentBack.hosts, [{ host: "example.com", n: 6 }]);
  // example.com has 25 markdown pages at 50% smaller (<67%) AND 25 missing (>=20).
  assert.deepEqual(s.look, [
    { host: "example.com", reason: "small", value: 50 },
    { host: "example.com", reason: "missing", value: 25 },
  ]);
});

test("counted marker excludes late-added agents from visits change", () => {
  const end = Date.parse("2026-12-23T12:00:00Z");
  const added = parseAdded("2026-12-22T03:00:00Z ShapBot Shap-User KeenableBot");
  assert.ok(added);

  const s = buildStats({
    period: "7d",
    tz: "UTC",
    end,
    hours: [],
    totals: [
      { host: "example.com", a: "OAI-SearchBot", k: "ai_crawler", n: "100" },
      { host: "example.com", a: "ShapBot", k: "ai_crawler", n: "500" },
    ],
    prev: [{ host: "example.com", a: "OAI-SearchBot", k: "ai_crawler", n: "100" }],
    paths: [],
    added,
    registered: ["example.com"],
    same,
  });

  // Total visits includes ShapBot, but change compares only agents counted across both periods.
  assert.equal(s.kpis.visits.value, 600);
  assert.equal(s.kpis.visits.change, 0);
  // ShapBot + Shap-User are both Parallel; KeenableBot is Keenable -> 2 families.
  assert.deepEqual(s.counted, { at: "2026-12-22T03:00:00.000Z", agents: 2 });

  // Prefix wildcards exclude Verified:* and sig:* from period-over-period change.
  const wildAdded = parseAdded("2026-12-22T03:00:00Z Verified:* sig:*");
  const sw = buildStats({
    period: "7d",
    tz: "UTC",
    end,
    hours: [],
    totals: [
      { host: "example.com", a: "OAI-SearchBot", k: "ai_crawler", n: "100" },
      { host: "example.com", a: "sig:chatgpt.com", k: "ai_crawler", n: "200" },
      { host: "example.com", a: "Verified:AI Search", k: "ai_crawler", n: "50" },
    ],
    prev: [{ host: "example.com", a: "OAI-SearchBot", k: "ai_crawler", n: "100" }],
    paths: [],
    added: wildAdded,
    registered: ["example.com"],
    same,
  });
  assert.equal(sw.kpis.visits.value, 350);
  assert.equal(sw.kpis.visits.change, 0);

  // www. and bare hosts merge under the dominant observed host instead of splitting into duplicate rows.
  const merged = buildSites(
    [
      { host: "example.com", a: "OAI-SearchBot", k: "ai_crawler", n: "80" },
      { host: "www.example.com", a: "ClaudeBot", k: "ai_crawler", n: "20" },
    ],
    [
      { t: sqlTime(end - HOUR), host: "example.com", a: "", k: "", n: "80" },
      { t: sqlTime(end - HOUR), host: "www.example.com", a: "", k: "", n: "20" },
    ],
    end,
    "7d",
    ["example.com"],
    same,
  );
  assert.equal(merged.length, 1);
  assert.equal(merged[0].host, "example.com");
  assert.equal(merged[0].visits, 100);

  // Outside the window: counted is null.
  const oldAdded = parseAdded("2026-11-01T00:00:00Z ShapBot");
  const s2 = buildStats({
    period: "7d",
    tz: "UTC",
    end,
    hours: [],
    totals: [],
    prev: [],
    paths: [],
    added: oldAdded,
    registered: ["example.com"],
    same,
  });
  assert.equal(s2.counted, null);
});

test("DST transition day aligns daily buckets to local midnight and places heat in local hours", () => {
  // 2026-03-08 is US spring-forward in America/Los_Angeles (02:00 PST -> 03:00 PDT).
  const end = Date.parse("2026-03-10T12:00:00Z");
  const beforeJump = Date.parse("2026-03-08T09:00:00Z"); // Sun 01:00 PST
  const afterJump = Date.parse("2026-03-08T10:00:00Z"); // Sun 03:00 PDT
  const s = buildStats({
    period: "30d",
    tz: "America/Los_Angeles",
    end,
    hours: [
      { t: sqlTime(beforeJump), a: "OAI-SearchBot", k: "ai_crawler", n: "11" },
      { t: sqlTime(afterJump), a: "OAI-SearchBot", k: "ai_crawler", n: "22" },
    ],
    totals: [{ host: "example.com", a: "OAI-SearchBot", k: "ai_crawler", n: "33" }],
    prev: [],
    paths: [],
    added: null,
    registered: ["example.com"],
    same,
  });

  // Daily buckets on March 7 (PST = UTC-8) start at 08:00Z; March 9 (PDT = UTC-7) starts at 07:00Z.
  const bucketStarts = s.buckets.map((b) => b.t);
  assert.ok(bucketStarts.includes("2026-03-07T08:00:00.000Z"), "PST midnight should be 08:00Z");
  assert.ok(bucketStarts.includes("2026-03-09T07:00:00.000Z"), "PDT midnight should be 07:00Z");
  // Sunday is index 6 (Monday = 0). 01:00 PST -> col 1, 03:00 PDT -> col 3, skipped 02:00 -> 0.
  assert.ok(s.heat);
  assert.equal(s.heat[6][1], 11);
  assert.equal(s.heat[6][2], 0);
  assert.equal(s.heat[6][3], 22);
});

test("24h period returns heat: null with 1-hour buckets", () => {
  const end = Date.parse("2026-12-23T12:00:00Z");
  const s = buildStats({
    period: "24h",
    tz: "UTC",
    end,
    hours: [{ t: sqlTime(end - HOUR), a: "GPTBot", k: "ai_crawler", n: "5" }],
    totals: [{ host: "example.com", a: "GPTBot", k: "ai_crawler", n: "5" }],
    prev: [],
    paths: [],
    added: null,
    registered: ["example.com"],
    same,
  });
  assert.equal(s.heat, null);
  assert.equal(s.bucketHours, 1);
  assert.equal(s.buckets.length, 24);
  assert.equal(s.kpis.visits.trend.length, 12);
});

test("unnamed redacted paths and discovery paths are handled correctly", () => {
  const end = Date.parse("2026-12-23T12:00:00Z");
  const s = buildStats({
    period: "7d",
    tz: "UTC",
    end,
    hours: [],
    totals: [{ host: "example.com", a: "OAI-SearchBot", k: "ai_crawler", n: "100" }],
    prev: [],
    paths: [
      { host: "example.com", path: "/docs", a: "", k: "", n: "40" },
      { host: "example.com", path: "/[redacted]", a: "", k: "", n: "15" },
      { host: "example.com", path: "/account/[redacted]", a: "", k: "", n: "10" },
      { host: "example.com", path: "/robots.txt", a: "", k: "", n: "99" },
      { host: "example.com", path: "/llms.txt", a: "", k: "", n: "88" },
      { host: "example.com", path: "/.well-known/search", a: "", k: "", n: "77" },
      { host: "example.com", path: "/agents.md", a: "", k: "", n: "66" },
    ],
    added: null,
    registered: ["example.com"],
    same,
  });
  assert.deepEqual(s.pages.top, [{ host: "example.com", path: "/docs", n: 40 }]);
  assert.equal(s.pages.unnamed, 25);
});

test("single site folds redacted and overflow missing pages", () => {
  const end = Date.parse("2026-12-23T12:00:00Z");
  const s = buildStats({
    period: "7d",
    tz: "UTC",
    end,
    hours: [],
    totals: [{ host: "example.com", a: "OAI-SearchBot", k: "ai_crawler", n: "10" }],
    prev: [],
    paths: [],
    added: null,
    registered: ["example.com"],
    same,
    missing: [
      { path: "/a", a: "", k: "", n: "10" },
      { path: "/b", a: "", k: "", n: "9" },
      { path: "/projects/[redacted]", a: "", k: "", n: "8" },
      { path: "/d", a: "", k: "", n: "7" },
      { path: "/e", a: "", k: "", n: "3" },
      { path: "/[redacted]", a: "", k: "", n: "4" },
    ],
  });
  assert.equal(s.sites, 1);
  assert.deepEqual(s.missingPages, [
    { path: "/a", n: 10 },
    { path: "/b", n: 9 },
    { path: "/projects/…", n: 8 },
    { path: "/d", n: 7 },
    { path: null, n: 7 },
  ]);
});

test("buildSites and buildAgents aggregate rows correctly", () => {
  const end = Date.parse("2026-12-23T12:00:00Z");
  const totals = [
    { host: "www.example.com", a: "OAI-SearchBot", k: "ai_crawler", n: "50" },
    { host: "www.example.com", a: "OAI-SearchBot", k: "markdown", n: "10", h: "100000", m: "10000" },
    { host: "www.example.com", a: "OtherBot", k: "markdown", n: "4", h: "40000", m: "4000" },
    { host: "www.example.com", a: "chatgpt.com", k: "ai_referral", n: "2" },
  ];
  const trends = [{ t: sqlTime(end - HOUR), host: "www.example.com", a: "", k: "", n: "50" }];
  const siteRows = buildSites(totals, trends, end, "7d", ["example.com", "minimal.example.com"], same);
  assert.equal(siteRows.length, 2);
  assert.equal(siteRows[0].host, "www.example.com");
  assert.equal(siteRows[0].visits, 50);
  assert.equal(siteRows[0].smaller, 90);
  assert.equal(siteRows[1].host, "minimal.example.com");
  assert.equal(siteRows[1].visits, 0);
  assert.equal(siteRows[1].smaller, null);

  const hours = [{ t: sqlTime(end - HOUR), a: "OAI-SearchBot", k: "ai_crawler", n: "50" }];
  const agentData = buildAgents(hours, totals, end, "7d");
  assert.equal(agentData.unnamed, 4);
  assert.deepEqual(agentData.rows, [{ agent: "OpenAI", answering: 0, search: 50, training: 0, markdown: 10, sentBack: 2 }]);
  assert.equal(agentData.purposes.find((p) => p.purpose === "search")?.n, 50);
});
