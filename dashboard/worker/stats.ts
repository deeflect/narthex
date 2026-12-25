import { engines, familyOf, purposeOf } from "../src/lib/agents.ts";
import type { Agents, Bucket, Kpi, Period, Purpose, SiteRow, Stats } from "../src/lib/api.ts";

const hour = 3_600_000;
export const kinds = ["ai_crawler", "markdown", "ai_referral", "not_found_recovery"];
/** All in hours. `every` is the step of the rows behind each site's trend: 1 to 23, or a whole day. */
export const shape: Record<Period, { hours: number; bucket: number; weight: number; trend: number; every: number }> = {
  "24h": { hours: 24, bucket: 1, weight: 3, trend: 2, every: 1 },
  "7d": { hours: 168, bucket: 4, weight: 24, trend: 12, every: 4 },
  "30d": { hours: 720, bucket: 24, weight: 72, trend: 48, every: 24 },
};
/** n = events, h/m = HTML and Markdown bytes. Analytics Engine sends whole numbers as strings. */
export interface Row {
  t?: string;
  host?: string;
  path?: string;
  a: string;
  k: string;
  n: number | string;
  h?: number | string;
  m?: number | string;
}
/** Agents first counted later than the rest, so weeks stay comparable. */
type Batch = { at: number; actors: Set<string>; prefixes: string[] };
export type Added = Batch[] | null;
export function parseAdded(value = ""): Added {
  const batches: Batch[] = [];
  for (const part of value.split(";")) {
    const [at, ...raw] = part.trim().split(/\s+/);
    const time = Date.parse(at);
    if (!Number.isFinite(time) || !raw.length) continue;
    const actors = new Set<string>();
    const prefixes: string[] = [];
    for (const item of raw) {
      if (item.endsWith("*") && item.length > 1) prefixes.push(item.slice(0, -1));
      else actors.add(item);
    }
    if (actors.size || prefixes.length) batches.push({ at: time, actors, prefixes });
  }
  return batches.length ? batches.sort((a, b) => a.at - b.at) : null;
}

/** Reads Analytics Engine times. Make one per answer: thousands of rows share a few hundred hours. */
function times() {
  const seen = new Map<string, number>();
  return (t: string) => {
    let ms = seen.get(t);
    if (ms === undefined) seen.set(t, (ms = Date.parse(t.replace(" ", "T") + "Z")));
    return ms;
  };
}
const sum = (rows: Row[], k: string, f: "n" | "h" | "m" = "n") => rows.reduce((s, r) => (r.k === k ? s + Number(r[f] ?? 0) : s), 0);
const smaller = (h: number, m: number) => (h ? 100 * (1 - m / h) : 0);
function group<T>(rows: T[], key: (r: T) => string | undefined, n: (r: T) => number) {
  const out = new Map<string, number>();
  for (const r of rows) {
    const k = key(r);
    if (k !== undefined) out.set(k, (out.get(k) ?? 0) + n(r));
  }
  return [...out].sort((a, b) => b[1] - a[1]);
}
const N = (r: Row) => Number(r.n);

/** Local wall-clock parts for hour starts. Cached per offset because Intl is slow. */
export function clock(tz: string) {
  const f = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
  });
  const seen = new Map<number, number>();
  /** Milliseconds to add to UTC to read local time with the UTC getters. */
  return (ms: number) => {
    const at = Math.floor(ms / hour) * hour;
    let off = seen.get(at);
    if (off === undefined) {
      const p = Object.fromEntries(f.formatToParts(at).map((x) => [x.type, Number(x.value)]));
      off = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - at;
      seen.set(at, off);
    }
    return off;
  };
}
const floorTo = (ms: number, size: number, off: (ms: number) => number) => {
  const wall = Math.floor((ms + off(ms)) / size) * size;
  // The clock may change between the bucket start and `ms`, so ask again at the start.
  return wall - off(wall - off(ms));
};
/** Start of the local bucket that holds `ms`, as UTC. Buckets of a day or more start at local midnight. */
function floorLocal(ms: number, hours: number, off: (ms: number) => number, origin: number) {
  const size = hours * hour;
  if (hours <= 24) return floorTo(ms, size, off);
  const first = floorTo(origin, 24 * hour, off);
  return first + Math.floor((ms - first) / size) * size;
}

/** Families that began to be counted. A wildcard stands for one agent until its first visit says which. */
function countAdded(batches: Batch[], visits: Row[]) {
  const actors = new Set<string>();
  const prefixes = new Set<string>();
  for (const b of batches) {
    for (const a of b.actors) actors.add(a);
    for (const p of b.prefixes) prefixes.add(p);
  }
  const list = [...prefixes];
  const wild = visits.map((r) => r.a).filter((a) => list.some((p) => a.startsWith(p)));
  const unseen = list.filter((p) => !wild.some((a) => a.startsWith(p)));
  return new Set([...actors, ...wild].map((a) => familyOf(a) ?? a)).size + unseen.length;
}

export interface Input {
  period: Period;
  tz: string;
  end: number;
  /** Hourly, by actor and kind. */
  hours: Row[];
  /** Whole period, by host, actor and kind. */
  totals: Row[];
  prev: Row[];
  /** Agent visits by host and path. */
  paths: Row[];
  added: Added;
  /** Registered sites, as the host agents see. */
  registered: string[];
  /** Same site for www and bare hosts. */
  same: (host: string) => string;
  /** Set for one site: its missing pages. */
  missing?: Row[];
}

const change = (now: number, before: number) => (before ? 100 * (now / before - 1) : null);
function trendOf(rows: Row[], utc: (t: string) => number, start: number, hours: number, bins: number, pick: (r: Row) => number) {
  const out = Array<number>(bins).fill(0);
  for (const r of rows) out[Math.max(0, Math.min(bins - 1, Math.floor(((utc(r.t!) - start) * bins) / (hours * hour))))] += pick(r);
  return out;
}
/** Rows of `size` ms rarely line up with the bins, so each is shared out over the bins it covers. */
function spread(rows: Row[], utc: (t: string) => number, start: number, end: number, size: number, bins: number) {
  const out = Array<number>(bins).fill(0),
    wide = (end - start) / bins;
  for (const r of rows) {
    const from = Math.max(start, utc(r.t!)),
      to = Math.min(end, utc(r.t!) + size);
    for (let at = from; at < to;) {
      const bin = Math.floor((at - start) / wide),
        next = Math.min(to, start + (bin + 1) * wide);
      out[bin] += (N(r) * (next - at)) / (to - from);
      at = next;
    }
  }
  return out;
}
/** Pick one canonical display host per site group so www. and bare hosts merge cleanly. */
function hostMap(totals: Row[], registered: string[], same: (host: string) => string) {
  const bySite = new Map<string, Map<string, number>>();
  for (const r of totals) {
    if (!r.host) continue;
    const key = same(r.host);
    let counts = bySite.get(key);
    if (!counts) bySite.set(key, (counts = new Map()));
    counts.set(r.host, (counts.get(r.host) ?? 0) + (r.k === "ai_crawler" ? N(r) * 1000 : N(r)));
  }
  const canonical = new Map<string, string>();
  for (const [key, counts] of bySite) {
    const best = [...counts].sort((a, b) => b[1] - a[1] || a[0].length - b[0].length)[0];
    if (best) canonical.set(key, best[0]);
  }
  for (const h of registered) if (!canonical.has(same(h))) canonical.set(same(h), h);
  return (host: string) => canonical.get(same(host)) ?? host;
}
/** Rows of each site, under its display host. */
function byHost(rows: Row[], canon: (host: string) => string) {
  const out = new Map<string, Row[]>();
  for (const r of rows) {
    if (!r.host) continue;
    const host = canon(r.host),
      mine = out.get(host);
    if (mine) mine.push(r);
    else out.set(host, [r]);
  }
  return out;
}
function allHosts(totals: Row[], registered: string[], same: (host: string) => string, canon: (host: string) => string) {
  const seen = group(
    totals.filter((r) => r.k === "ai_crawler"),
    (r) => (r.host ? canon(r.host) : undefined),
    N,
  );
  const visited = new Set(seen.map(([h]) => h));
  for (const [host] of group(totals, (r) => (r.host ? canon(r.host) : undefined), N)) if (!visited.has(host)) seen.push([host, 0]);
  const have = new Set(seen.map(([h]) => same(h)));
  return [...seen, ...registered.filter((h) => !have.has(same(h))).map((h) => [h, 0] as [string, number])];
}

export function buildStats(input: Input): Stats {
  const { period, end, hours, totals, prev, paths, added, tz } = input;
  const s = shape[period],
    start = end - s.hours * hour,
    // Charts begin at the first whole hour, so an `end` inside an hour adds no extra column.
    first = Math.ceil(start / hour) * hour,
    utc = times(),
    off = clock(tz);
  const of = (k: string) => (r: Row) => (r.k === k ? N(r) : 0);
  const bins = Math.round(s.hours / s.trend);
  const trend = (k: string) => trendOf(hours, utc, start, s.hours, bins, of(k));
  const count = (k: string): Kpi => ({ value: sum(totals, k), change: change(sum(totals, k), sum(prev, k)), trend: trend(k) });

  // Agents that were not counted for the whole of both periods would fake a rise.
  const late = (added ?? []).filter((b) => b.at > start - s.hours * hour);
  const isLate = (a: string) => late.some((b) => b.actors.has(a) || b.prefixes.some((p) => a.startsWith(p)));
  const old = (rows: Row[]) =>
    sum(
      rows.filter((r) => !isLate(r.a)),
      "ai_crawler",
    );
  const visits = { ...count("ai_crawler"), change: change(old(totals), old(prev)) };

  const h = sum(totals, "markdown", "h"),
    m = sum(totals, "markdown", "m");
  const ph = sum(prev, "markdown", "h"),
    pm = sum(prev, "markdown", "m");
  const md = hours.filter((r) => r.k === "markdown");
  const th = trendOf(md, utc, start, s.hours, 7, (r) => Number(r.h)),
    tm = trendOf(md, utc, start, s.hours, 7, (r) => Number(r.m));

  const buckets = new Map<number, Bucket>(),
    weight = new Map<number, { t: string; html: number; md: number }>();
  const slot = <T>(map: Map<number, T>, at: number, make: (t: string) => T) => {
    let v = map.get(at);
    if (!v) map.set(at, (v = make(new Date(at).toISOString())));
    return v;
  };
  // The last 24 hours count from their own start: local three-hour bars would show one label twice.
  const floor = (ms: number, size: number) =>
    period === "24h" ? first + Math.floor((ms - first) / (size * hour)) * size * hour : floorLocal(ms, size, off, first);
  const bucket = (ms: number) =>
    slot(buckets, floor(ms, s.bucket), (t) => ({
      t,
      answering: 0,
      search: 0,
      training: 0,
      markdown: 0,
      sentBack: 0,
      missing: 0,
      html: 0,
      md: 0,
    }));
  const weigh = (ms: number) => slot(weight, floor(ms, s.weight), (t) => ({ t, html: 0, md: 0 }));
  for (let ms = first; ms < end; ms += hour) {
    bucket(ms);
    weigh(ms);
  }
  const heat = period === "24h" ? null : Array.from({ length: 7 }, () => Array<number>(24).fill(0));
  for (const r of hours) {
    const ms = utc(r.t!),
      n = N(r);
    if (heat && r.k === "ai_crawler") {
      const local = new Date(ms + off(ms));
      heat[(local.getUTCDay() + 6) % 7][local.getUTCHours()] += n;
    }
    // The cut-off hour before the first column.
    if (ms < first) continue;
    const b = bucket(ms);
    if (r.k === "ai_crawler") b[purposeOf(r.a)] += n;
    else if (r.k === "markdown") {
      b.markdown += n;
      b.html += Number(r.h);
      b.md += Number(r.m);
      const w = weigh(ms);
      w.html += Number(r.h);
      w.md += Number(r.m);
    } else if (r.k === "ai_referral") b.sentBack += n;
    else if (r.k === "not_found_recovery") b.missing += n;
  }

  const canon = hostMap(totals, input.registered, input.same);
  const visitsRows = totals.filter((r) => r.k === "ai_crawler");
  const flow = new Map<string, { agent: string; host: string; n: number }>();
  for (const r of visitsRows) {
    const agent = familyOf(r.a) ?? r.a,
      host = canon(r.host!),
      key = agent + " " + host;
    const f = flow.get(key) ?? { agent, host, n: 0 };
    f.n += N(r);
    flow.set(key, f);
  }
  const top = new Map<string, { host: string; path: string; n: number }>();
  let unnamed = 0;
  for (const r of paths) {
    if (r.path!.includes("[redacted]")) unnamed += N(r);
    else if (!/^\/(?:robots\.txt|llms(?:-full)?\.txt|agents\.md|\.well-known\/.*)$/.test(r.path!)) {
      const host = canon(r.host!),
        key = host + r.path,
        p = top.get(key) ?? { host, path: r.path!, n: 0 };
      p.n += N(r);
      top.set(key, p);
    }
  }
  const back = totals.filter((r) => r.k === "ai_referral");
  const hosts = allHosts(totals, input.registered, input.same, canon),
    rowsOf = byHost(totals, canon);
  const look = hosts
    .flatMap(([host]) => {
      const rows = rowsOf.get(host) ?? [],
        htmlBytes = sum(rows, "markdown", "h"),
        missing = sum(rows, "not_found_recovery"),
        small = smaller(htmlBytes, sum(rows, "markdown", "m"));
      const out: Stats["look"] = [];
      if (sum(rows, "markdown") >= 20 && htmlBytes > 0 && small < 67) out.push({ host, reason: "small", value: small });
      if (missing >= 20) out.push({ host, reason: "missing", value: missing });
      return out;
    })
    .sort((a, b) => (a.reason === b.reason ? (a.reason === "small" ? a.value - b.value : b.value - a.value) : a.reason === "small" ? -1 : 1));

  const inWindow = (added ?? []).filter((b) => b.at > start && b.at < end);
  const stats: Stats = {
    period,
    tz,
    start: new Date(start).toISOString(),
    end: new Date(end).toISOString(),
    sites: hosts.length,
    kpis: {
      visits,
      markdown: count("markdown"),
      smaller: { value: smaller(h, m), change: h && ph ? smaller(h, m) - smaller(ph, pm) : null, trend: th.map((v, i) => smaller(v, tm[i])) },
      sentBack: count("ai_referral"),
      missing: count("not_found_recovery"),
    },
    bucketHours: s.bucket,
    buckets: [...buckets].sort((a, b) => a[0] - b[0]).map(([, b]) => b),
    counted: inWindow.length ? { at: new Date(inWindow[0].at).toISOString(), agents: countAdded(inWindow, visitsRows) } : null,
    flow: [...flow.values()].sort((a, b) => b.n - a.n),
    heat,
    weightHours: s.weight,
    weight: [...weight].sort((a, b) => a[0] - b[0]).map(([, w]) => w),
    pages: { top: [...top.values()].sort((a, b) => b.n - a.n).slice(0, 8), unnamed },
    sentBack: {
      sources: group(back, (r) => engines[r.a]?.[0] ?? r.a, N).map(([source, n]) => ({ source, n })),
      hosts: group(back, (r) => (r.host ? canon(r.host) : undefined), N).map(([host, n]) => ({ host, n })),
    },
    look: look.slice(0, 5),
  };
  if (input.missing) {
    // Redacted tails read as "/projects/…", and paths with no public part share one row.
    const rows = group(
      input.missing,
      (r) => {
        const at = r.path!.indexOf("[redacted]");
        return at < 0 ? r.path : at > 1 ? r.path!.slice(0, at) + "…" : "";
      },
      N,
    );
    const named = rows.filter(([p]) => p).slice(0, 4),
      rest = rows.filter((r) => !named.includes(r));
    const other = rest.reduce((t, [, n]) => t + n, 0);
    stats.missingPages = [...named.map(([path, n]) => ({ path, n })), ...(other ? [{ path: null, n: other }] : [])];
  }
  return stats;
}

export function buildSites(totals: Row[], trends: Row[], end: number, period: Period, registered: string[], same: (host: string) => string): SiteRow[] {
  const s = shape[period],
    start = end - s.hours * hour,
    bins = Math.round(s.hours / s.trend),
    utc = times(),
    canon = hostMap(totals, registered, same),
    rowsOf = byHost(totals, canon),
    trendsOf = byHost(trends, canon);
  return allHosts(totals, registered, same, canon).map(([host, visits]) => {
    const rows = rowsOf.get(host) ?? [],
      htmlBytes = sum(rows, "markdown", "h");
    return {
      host,
      visits,
      markdown: sum(rows, "markdown"),
      trend: spread(trendsOf.get(host) ?? [], utc, start, end, s.every * hour, bins),
      smaller: htmlBytes > 0 ? smaller(htmlBytes, sum(rows, "markdown", "m")) : null,
      sentBack: sum(rows, "ai_referral"),
      missing: sum(rows, "not_found_recovery"),
    };
  });
}

export function buildAgents(hours: Row[], totals: Row[], end: number, period: Period): Agents {
  const s = shape[period],
    start = end - s.hours * hour,
    utc = times(),
    bins = Math.round(s.hours / s.trend);
  const rows = new Map<string, Agents["rows"][number]>();
  const row = (agent: string) => {
    let r = rows.get(agent);
    if (!r) rows.set(agent, (r = { agent, answering: 0, search: 0, training: 0, markdown: 0, sentBack: 0 }));
    return r;
  };
  let unnamed = 0;
  for (const r of totals) {
    const agent = r.k === "ai_referral" ? engines[r.a]?.[1] : familyOf(r.a);
    if (r.k === "markdown" && !agent) unnamed += N(r);
    if (!agent) continue;
    if (r.k === "ai_crawler") row(agent)[purposeOf(r.a)] += N(r);
    else if (r.k === "markdown") row(agent).markdown += N(r);
    else if (r.k === "ai_referral") row(agent).sentBack += N(r);
  }
  const all = (r: Agents["rows"][number]) => r.answering + r.search + r.training;
  const visits = hours.filter((r) => r.k === "ai_crawler");
  return {
    purposes: (["answering", "search", "training"] as Purpose[]).map((purpose) => {
      const mine = visits.filter((r) => purposeOf(r.a) === purpose);
      return { purpose, n: mine.reduce((t, r) => t + N(r), 0), trend: trendOf(mine, utc, start, s.hours, bins, N) };
    }),
    rows: [...rows.values()].sort((a, b) => all(b) - all(a)),
    unnamed,
  };
}
