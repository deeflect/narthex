import type { ErrorCode, Period } from "../src/lib/api.ts";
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

export async function query(env: Source, sql: string): Promise<Row[]> {
  if (!env.CF_API_TOKEN) throw new Failure("token_missing", 503);
  const hit = recent.get(sql);
  if (hit && hit.until > Date.now()) return hit.rows;
  for (const [key, { until }] of recent) if (until <= Date.now()) recent.delete(key);
  let res: Response;
  try {
    res = await fetch(`${api}/accounts/${env.CF_ACCOUNT_ID}/analytics_engine/sql`, {
      method: "POST",
      headers: { Authorization: "Bearer " + env.CF_API_TOKEN },
      body: sql + " FORMAT JSON",
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    throw new Failure("stats_down", 502);
  }
  if (res.status === 401 || res.status === 403) throw new Failure("token_refused", 503);
  if (!res.ok) {
    console.error("Analytics Engine", res.status, (await res.text()).slice(0, 300));
    throw new Failure("stats_down", 502);
  }
  // Cache resolved rows only: sharing an in-flight fetch Promise across requests fails in workerd.
  const rows = ((await res.json()) as { data: Row[] }).data;
  recent.set(sql, { until: Date.now() + step, rows });
  return rows;
}

/** Five-minute steps, so reloads and page changes share one answer. */
export const now = () => Math.floor(Date.now() / step) * step;
const at = (ms: number) => `toDateTime('${new Date(ms).toISOString().slice(0, 19).replace("T", " ")}')`;
const sums = "SUM(_sample_interval) AS n, SUM(_sample_interval * double1) AS h, SUM(_sample_interval * double2) AS m";

/** Every query of one period. `site` must already be a checked hostname. */
export function reader(env: Source, period: Period, end: number, site?: string) {
  if (!/^\w+$/.test(env.DATASET)) throw new Failure("stats_down", 500);
  const span = shape[period].hours * hour;
  const bare = site?.replace(/^www\./, "");
  const where = (from: number, to: number, only: string[]) =>
    `FROM ${env.DATASET} WHERE timestamp >= ${at(from)} AND timestamp < ${at(to)} AND blob2 IN (${only.map((k) => `'${k}'`).join(", ")})` +
    (bare ? ` AND blob1 IN ('${bare}', 'www.${bare}')` : "");
  const start = end - span;
  return {
    hours: () =>
      query(
        env,
        `SELECT toStartOfInterval(timestamp, INTERVAL '1' HOUR) AS t, blob3 AS a, blob2 AS k, ${sums} ${where(start, end, kinds)} GROUP BY t, a, k LIMIT 50000`,
      ),
    totals: () => query(env, `SELECT blob1 AS host, blob3 AS a, blob2 AS k, ${sums} ${where(start, end, kinds)} GROUP BY host, a, k LIMIT 50000`),
    prev: () => query(env, `SELECT blob1 AS host, blob3 AS a, blob2 AS k, ${sums} ${where(start - span, start, kinds)} GROUP BY host, a, k LIMIT 50000`),
    paths: () =>
      query(
        env,
        `SELECT blob1 AS host, blob4 AS path, SUM(_sample_interval) AS n ${where(start, end, ["ai_crawler"])} GROUP BY host, path ORDER BY n DESC LIMIT 5000`,
      ),
    missing: () =>
      query(env, `SELECT blob4 AS path, SUM(_sample_interval) AS n ${where(start, end, ["not_found_recovery"])} GROUP BY path ORDER BY n DESC LIMIT 1000`),
    trends: () =>
      query(
        env,
        `SELECT toStartOfInterval(timestamp, INTERVAL '1' HOUR) AS t, blob1 AS host, SUM(_sample_interval) AS n ${where(start, end, ["ai_crawler"])} GROUP BY t, host LIMIT 50000`,
      ),
  };
}
