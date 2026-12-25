// Fake Cloudflare Analytics Engine SQL server for local dev and tests.
// Node only, zero dependencies. Deterministic rows for every query in worker/analytics.ts.
import http from "node:http";
import { pathToFileURL } from "node:url";
import { hosts } from "../../src/sites.ts";

const HOUR = 3_600_000;
const QUIET_HOST = "minimal.example.com";
const LOW_SMALLER = new Set(["docs.example.com"]);

const CRAWLERS = [
  { actor: "OAI-SearchBot", weight: 32 },
  { actor: "PerplexityBot", weight: 28 },
  { actor: "Bingbot", weight: 18 },
  { actor: "meta-webindexer", weight: 15 },
  { actor: "Googlebot", weight: 14 },
  { actor: "KeenableBot", weight: 10 },
  { actor: "ChatGPT-User", weight: 9 },
  { actor: "meta-externalagent", weight: 8 },
  { actor: "GPTBot", weight: 5 },
  { actor: "ExaSearchBot", weight: 5 },
  { actor: "ClaudeBot", weight: 4 },
  { actor: "Claude-User", weight: 2 },
  { actor: "ShapBot", weight: 3 },
  { actor: "Shap-User", weight: 1 },
  { actor: "Cursor", weight: 2 },
  { actor: "Perplexity-User", weight: 1 },
  { actor: "Claude-SearchBot", weight: 1 },
  { actor: "Google-Extended", weight: 1 },
  { actor: "Applebot-Extended", weight: 1 },
  { actor: "RiverBot", weight: 3 },
  { actor: "Verified:AI Search", weight: 2 },
  { actor: "DuckAssistBot", weight: 2 },
  { actor: "ElevenlabsCrawler", weight: 1 },
  { actor: "Amazonbot", weight: 1 },
  { actor: "sig:web-bot-auth.cloudflare-browser-rendering-085.workers.dev", weight: 2 },
  { actor: "sig:web-bot-auth.very-long-unknown-agent-directory-999.workers.dev", weight: 1 },
];
const REFERRERS = [
  { actor: "chatgpt.com", weight: 12 },
  { actor: "perplexity.ai", weight: 4 },
  { actor: "claude.ai", weight: 2 },
  { actor: "gemini.google.com", weight: 1 },
];
const PATHS = ["/", "/docs", "/pricing", "/compare", "/blog/launch", "/projects/alpha", "/[redacted]"];
const MISSING = ["/old-docs", "/v1/guide", "/projects/[redacted]", "/legacy/about", "/draft/2025", "/[redacted]"];

// Stable host weights: top hosts get rich traffic; minimal.example.com stays quiet.
const hostScale = (host) => {
  if (host === QUIET_HOST) return 0;
  if (host === "example.com") return 18;
  if (host === "docs.example.com") return 6;
  const idx = hosts.indexOf(host);
  return idx < 0 ? 1 : idx < 16 ? 2 : 1;
};

const hash = (a, b, c) => {
  let x = (a * 374761393 + b * 668265263 + c * 2147483647) | 0;
  x = Math.imul(x ^ (x >>> 13), 1274126177);
  return ((x ^ (x >>> 16)) >>> 0) % 100;
};

const sqlTime = (ms) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");
const parseSqlTime = (s) => Date.parse(s.replace(" ", "T") + "Z");

export function parseQuery(sql) {
  const times = [...sql.matchAll(/toDateTime\('([^']+)'\)/g)].map((m) => parseSqlTime(m[1]));
  const m = sql.match(/blob1 (?:= '([^']+)'|IN \('([^']+)'(?:,\s*'[^']+')?\))/);
  const site = m?.[1] ?? m?.[2] ?? null;
  const isProbe = /SELECT\s+COUNT\(\)/i.test(sql);
  const isHours = /GROUP BY t, a, k/i.test(sql);
  const isTotals = /GROUP BY host, a, k/i.test(sql);
  const isPaths = /GROUP BY host, path/i.test(sql);
  const isMissing = /GROUP BY path/i.test(sql) && !isPaths;
  const isTrends = /GROUP BY t, host/i.test(sql);
  const [, size, unit] = sql.match(/toStartOfInterval\(timestamp, INTERVAL '(\d+)' (HOUR|DAY)\)/) ?? [];
  return {
    every: Number(size ?? 1) * (unit === "DAY" ? 24 : 1),
    start: times[0] ?? Date.now() - 168 * HOUR,
    end: times[1] ?? Date.now(),
    site,
    kind: isProbe ? "probe" : isHours ? "hours" : isTotals ? "totals" : isPaths ? "paths" : isMissing ? "missing" : isTrends ? "trends" : "unknown",
  };
}

/** Deterministic per-hour synthetic event counts for one host in [start, end). */
function generateEvents(start, end, onlySite) {
  const targetHosts = onlySite ? [onlySite] : hosts;
  const startHour = Math.floor(start / HOUR);
  const endHour = Math.ceil(end / HOUR);
  const spanHours = Math.max(1, endHour - startHour);
  const step = spanHours > 200 ? 3 : 1; // Keep 30d fast while covering every day/hour slot.
  const scaleStep = step;
  const rows = [];

  for (let hIdx = startHour; hIdx < endHour; hIdx += step) {
    const ms = hIdx * HOUR;
    const t = sqlTime(ms);
    const hourOfDay = new Date(ms).getUTCHours();
    // Diurnal wave so heatmaps and column charts look alive.
    const wave = 0.65 + 0.7 * Math.sin(((hourOfDay - 5) / 24) * Math.PI * 2) ** 2;
    // Slight upward drift across days so period-over-period change is realistic and non-zero.
    const drift = 0.82 + 0.36 * ((hIdx % 336) / 336);

    for (let hi = 0; hi < targetHosts.length; hi++) {
      const host = targetHosts[hi];
      const hs = hostScale(host);
      if (hs === 0) continue;

      for (let ci = 0; ci < CRAWLERS.length; ci++) {
        const c = CRAWLERS[ci];
        const jitter = 0.75 + (hash(hIdx, hi + 1, ci + 1) / 100) * 0.5;
        const n = Math.max(0, Math.round(hs * c.weight * 0.14 * wave * drift * jitter * scaleStep));
        if (n > 0) rows.push({ t, host, a: c.actor, k: "ai_crawler", n, h: 0, m: 0 });
      }

      // Markdown pages: named actors plus OtherBot for unnamed count.
      const mdActors = ["OAI-SearchBot", "meta-webindexer", "ClaudeBot", "OtherBot"];
      for (let mi = 0; mi < mdActors.length; mi++) {
        const n = Math.max(0, Math.round(hs * (mi === 3 ? 1.8 : 0.7) * wave * drift * scaleStep));
        if (n > 0) {
          const htmlPer = 56_000;
          // LOW_SMALLER hosts produce ~55% smaller (<67%) so "Needs a look" shows them.
          const mdPer = LOW_SMALLER.has(host) ? 25_000 : 6_200;
          rows.push({ t, host, a: mdActors[mi], k: "markdown", n, h: n * htmlPer, m: n * mdPer });
        }
      }

      // Referrals (people sent back) on top hosts.
      if (hs >= 3 && hash(hIdx, hi, 99) < 35) {
        const ref = REFERRERS[hash(hIdx, hi, 77) % REFERRERS.length];
        const n = Math.max(1, Math.round((hs * ref.weight) / 40));
        rows.push({ t, host, a: ref.actor, k: "ai_referral", n, h: 0, m: 0 });
      }

      // Missing pages (not_found_recovery) on top two hosts so "Needs a look" shows missing too.
      if (hs >= 6 && hash(hIdx, hi, 55) < 40) {
        const n = hs >= 15 ? 2 : 1;
        rows.push({ t, host, a: "OAI-SearchBot", k: "not_found_recovery", n, h: 0, m: 0 });
      }
    }
  }
  return rows;
}

export function answerSql(sql) {
  const q = parseQuery(sql);
  if (q.kind === "probe") return [{ n: "42" }];
  if (q.kind === "paths") {
    const targetHosts = q.site ? [q.site] : hosts;
    const out = [];
    let unnamed = 0;
    for (let hi = 0; hi < targetHosts.length; hi++) {
      const host = targetHosts[hi];
      const hs = hostScale(host);
      if (hs === 0) continue;
      for (let pi = 0; pi < PATHS.length; pi++) {
        const n = Math.max(1, Math.round(hs * (PATHS.length - pi) * 18));
        if (PATHS[pi] === "/[redacted]") unnamed += n;
        else out.push({ host, path: PATHS[pi], n: String(n) });
      }
    }
    out.sort((a, b) => Number(b.n) - Number(a.n));
    if (unnamed) out.unshift({ host: "", path: "[redacted]", n: String(unnamed) });
    return out.slice(0, 5000).map((r) => ({ ...r, unnamed: r.host ? "0" : "1" }));
  }
  if (q.kind === "missing") {
    const hs = q.site ? hostScale(q.site) : 6;
    if (hs === 0) return [];
    return MISSING.map((path, i) => ({ path, n: String(Math.max(1, Math.round(hs * (MISSING.length - i)))) }));
  }

  const events = generateEvents(q.start, q.end, q.site);
  if (q.kind === "hours") {
    const acc = new Map();
    for (const e of events) {
      const key = `${e.t}\0${e.a}\0${e.k}`;
      const cur = acc.get(key) ?? { t: e.t, a: e.a, k: e.k, n: 0, h: 0, m: 0 };
      cur.n += e.n;
      cur.h += e.h;
      cur.m += e.m;
      acc.set(key, cur);
    }
    return [...acc.values()].map((r) => ({ ...r, n: String(r.n), h: String(r.h), m: String(r.m) }));
  }
  if (q.kind === "totals") {
    const acc = new Map();
    for (const e of events) {
      const key = `${e.host}\0${e.a}\0${e.k}`;
      const cur = acc.get(key) ?? { host: e.host, a: e.a, k: e.k, n: 0, h: 0, m: 0 };
      cur.n += e.n;
      cur.h += e.h;
      cur.m += e.m;
      acc.set(key, cur);
    }
    return [...acc.values()].map((r) => ({ ...r, n: String(r.n), h: String(r.h), m: String(r.m) }));
  }
  if (q.kind === "trends") {
    const acc = new Map();
    for (const e of events) {
      if (e.k !== "ai_crawler") continue;
      const size = q.every * HOUR;
      const t = sqlTime(Math.floor(parseSqlTime(e.t) / size) * size);
      const key = `${t}\0${e.host}`;
      const cur = acc.get(key) ?? { t, host: e.host, n: 0 };
      cur.n += e.n;
      acc.set(key, cur);
    }
    return [...acc.values()].map((r) => ({ ...r, n: String(r.n) }));
  }
  return [];
}

const readBody = (req) =>
  new Promise((resolve, reject) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => resolve(body));
    req.on("error", reject);
  });

export function createAnalyticsServer(initialMode = process.env.ANALYTICS_MODE ?? process.env.MODE ?? "ok") {
  let mode = initialMode;
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname === "/_mode") {
      if (req.method === "POST") mode = (await readBody(req)).trim() || "ok";
      else if (url.searchParams.has("set")) mode = url.searchParams.get("set") || "ok";
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ mode }));
      return;
    }

    const match = url.pathname.match(/^(?:\/(empty|401|500|slow))?\/accounts\/[^/]+\/analytics_engine\/sql$/);
    if (req.method !== "POST" || !match) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "not_found" }));
      return;
    }

    const active = match[1] ?? mode;
    const sql = await readBody(req);
    if (active === "401") {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ success: false, errors: [{ code: 10000, message: "Authentication error" }] }));
      return;
    }
    if (active === "500") {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ success: false, errors: [{ code: 500, message: "Internal error" }] }));
      return;
    }
    if (active === "slow") await new Promise((r) => setTimeout(r, 1500));

    const data = active === "empty" ? [] : answerSql(sql);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ data }));
  });
  return {
    server,
    setMode(next) {
      mode = next;
    },
    getMode() {
      return mode;
    },
  };
}

export async function startAnalytics({ port = Number(process.env.PORT ?? 4558), mode } = {}) {
  const handle = createAnalyticsServer(mode);
  await new Promise((resolve) => handle.server.listen(port, "127.0.0.1", resolve));
  const address = handle.server.address();
  const actualPort = typeof address === "object" && address ? address.port : port;
  return {
    ...handle,
    port: actualPort,
    url: `http://localhost:${actualPort}`,
    close: () => new Promise((resolve) => handle.server.close(resolve)),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { url, getMode } = await startAnalytics();
  console.log(`fake analytics listening on ${url} (mode=${getMode()})`);
}
