import type { ErrorCode, Period } from "../src/lib/api.ts";
import { hostname } from "./pages.ts";
import { kinds, shape, type Row } from "./stats.ts";

export class Failure extends Error {
  code: ErrorCode;
  status: number;
  constructor(code: ErrorCode, status: number) {
    super(code);
    this.code = code;
    this.status = status;
  }
}
/** The site answered, but with an address we do not follow. Asking again changes nothing. */
export class Refused extends Failure {
  constructor() {
    super("no_answer", 502);
  }
}
export interface Source {
  CF_ACCOUNT_ID: string;
  CF_API_TOKEN?: string;
  DATASET: string;
}
/** `ANALYTICS_URL` in `.env` points local work at `test/analytics.mjs`. */
const api: string = import.meta.env.ANALYTICS_URL ?? "https://api.cloudflare.com/client/v4";
const hour = 3_600_000,
  step = 300_000;
const recent = new Map<string, { until: number; rows: Row[] }>();
/** An isolate has 128 MB, so keep few answers, no huge ones, and not many rows in all. */
const keep = { answers: 32, rows: 15_000, total: 45_000 };
const most = 50_000;

/** The name goes into SQL as it is. */
export function validateDataset(name: string) {
  if (!/^\w+$/.test(name)) throw new Failure("stats_down", 500);
  return name;
}
export async function query(env: Source, sql: string): Promise<Row[]> {
  if (!env.CF_API_TOKEN) throw new Failure("token_missing", 503);
  const down = (err: unknown) => {
    console.error("Analytics Engine", { account: env.CF_ACCOUNT_ID, err: String(err) });
    return new Failure("stats_down", 502);
  };
  const hit = recent.get(sql);
  if (hit && hit.until > Date.now()) {
    // Last in the map is last to go.
    recent.delete(sql);
    recent.set(sql, hit);
    return hit.rows;
  }
  for (const [key, { until }] of recent) if (until <= Date.now()) recent.delete(key);
  let res: Response;
  try {
    res = await fetch(`${api}/accounts/${env.CF_ACCOUNT_ID}/analytics_engine/sql`, {
      method: "POST",
      headers: { Authorization: "Bearer " + env.CF_API_TOKEN },
      body: sql + " FORMAT JSON",
      signal: AbortSignal.timeout(20_000),
    });
  } catch (err) {
    throw down(err);
  }
  if (res.status === 401 || res.status === 403) {
    void res.body?.cancel().catch(() => {});
    throw new Failure("token_refused", 503);
  }
  if (!res.ok) throw down(`${res.status} ${(await res.text().catch(() => "")).slice(0, 300)}`);
  // Cache resolved rows only: sharing an in-flight fetch Promise across requests fails in workerd.
  let body: { data?: Row[] } | null;
  try {
    body = await res.json();
  } catch (err) {
    throw down(err);
  }
  const rows = body?.data;
  if (!Array.isArray(rows)) throw down("No rows in the answer");
  const limit = sql.match(/LIMIT (\d+)$/);
  if (limit && rows.length >= Number(limit[1])) console.warn("Analytics Engine cut the answer short", { rows: rows.length, sql });
  if (rows.length <= keep.rows) {
    // Another request may have saved it meanwhile. Setting a key again would leave it in its old place.
    recent.delete(sql);
    recent.set(sql, { until: Date.now() + step, rows });
    let total = 0;
    for (const old of recent.values()) total += old.rows.length;
    for (const [key, old] of recent) {
      if (recent.size <= keep.answers && total <= keep.total) break;
      recent.delete(key);
      total -= old.rows.length;
    }
  }
  return rows;
}

/** Five-minute steps, so reloads and page changes share one answer. */
export const now = () => Math.floor(Date.now() / step) * step;
const at = (ms: number) => `toDateTime('${new Date(ms).toISOString().slice(0, 19).replace("T", " ")}')`;
const sums = "SUM(_sample_interval) AS n, SUM(_sample_interval * double1) AS h, SUM(_sample_interval * double2) AS m";

/** Every query of one period. */
export function reader(env: Source, period: Period, end: number, site?: string) {
  const dataset = validateDataset(env.DATASET);
  const span = shape[period].hours * hour;
  const bare = site === undefined ? undefined : hostname(site)?.replace(/^www\./, "");
  if (bare === undefined && site !== undefined) throw new Failure("bad_request", 400);
  const where = (from: number, to: number, only: string[]) =>
    `FROM ${dataset} WHERE timestamp >= ${at(from)} AND timestamp < ${at(to)} AND blob2 IN (${only.map((k) => `'${k}'`).join(", ")})` +
    (bare ? ` AND blob1 IN ('${bare}', 'www.${bare}')` : "");
  const start = end - span;
  const unnamed = "blob4 LIKE '%[redacted]%'";
  const { every } = shape[period];
  return {
    hours: () =>
      query(
        env,
        `SELECT toStartOfInterval(timestamp, INTERVAL '1' HOUR) AS t, blob3 AS a, blob2 AS k, ${sums} ${where(start, end, kinds)} GROUP BY t, a, k LIMIT ${most}`,
      ),
    totals: () => query(env, `SELECT blob1 AS host, blob3 AS a, blob2 AS k, ${sums} ${where(start, end, kinds)} GROUP BY host, a, k LIMIT ${most}`),
    prev: () => query(env, `SELECT blob1 AS host, blob3 AS a, blob2 AS k, ${sums} ${where(start - span, start, kinds)} GROUP BY host, a, k LIMIT ${most}`),
    paths: () =>
      query(
        env,
        // Unnamed paths become one row with no host. It comes first, so the limit cannot cut it. Files made for agents are not pages.
        `SELECT if(${unnamed}, '', blob1) AS host, if(${unnamed}, '[redacted]', blob4) AS path, if(${unnamed}, 1, 0) AS unnamed, SUM(_sample_interval) AS n ${where(start, end, ["ai_crawler"])} AND blob4 NOT IN ('/robots.txt', '/llms.txt', '/llms-full.txt', '/agents.md') AND blob4 NOT LIKE '/.well-known/%' GROUP BY host, path, unnamed ORDER BY unnamed DESC, n DESC LIMIT 5000`,
      ),
    missing: () =>
      query(env, `SELECT blob4 AS path, SUM(_sample_interval) AS n ${where(start, end, ["not_found_recovery"])} GROUP BY path ORDER BY n DESC LIMIT 1000`),
    trends: () =>
      query(
        env,
        `SELECT toStartOfInterval(timestamp, INTERVAL ${every < 24 ? `'${every}' HOUR` : "'1' DAY"}) AS t, blob1 AS host, SUM(_sample_interval) AS n ${where(start, end, ["ai_crawler"])} GROUP BY t, host LIMIT ${most}`,
      ),
  };
}
