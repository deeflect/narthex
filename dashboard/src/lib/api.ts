/** Everything the browser and the Worker agree on. Times are ISO strings in UTC. */
export const periods = ["24h", "7d", "30d"] as const;
export type Period = (typeof periods)[number];
export type Purpose = "answering" | "search" | "training";

export interface Kpi {
  value: number;
  /** Percent against the period before. Points for `smaller`. Null when there is nothing to compare. */
  change: number | null;
  trend: number[];
}
export interface Bucket {
  t: string;
  answering: number;
  search: number;
  training: number;
  markdown: number;
  sentBack: number;
  missing: number;
  html: number;
  md: number;
}
/** Overview and one site: `stats()` in `worker/data.ts`. */
export interface Stats {
  period: Period;
  /** The time zone every bucket is aligned to. */
  tz: string;
  start: string;
  end: string;
  /** Every site with visits in the period, plus registered sites with none. */
  sites: number;
  kpis: Record<"visits" | "markdown" | "smaller" | "sentBack" | "missing", Kpi>;
  /** Chart columns, aligned to local time. */
  bucketHours: number;
  buckets: Bucket[];
  /** Agents that began to be counted inside this period: draw the marker at `at`. */
  counted: { at: string; agents: number } | null;
  /** Agent to site visits. Rows and columns of the door come from this, also when one agent is picked. */
  flow: { agent: string; host: string; n: number }[];
  /** Monday first, 24 local hours each. Null for 24h. */
  heat: number[][] | null;
  weightHours: number;
  weight: { t: string; html: number; md: number }[];
  pages: { top: { host: string; path: string; n: number }[]; unnamed: number };
  sentBack: { sources: { source: string; n: number }[]; hosts: { host: string; n: number }[] };
  look: { host: string; reason: "small" | "missing"; value: number }[];
  /** Only when `site` is set. `path` null is the row for every other path. */
  missingPages?: { path: string | null; n: number }[];
  doors?: Door[];
}
export interface Door {
  name: string;
  path: string;
  on: boolean;
}
/** Sites page, most visited first. `smaller` is null with no Markdown pages. */
export interface SiteRow {
  host: string;
  visits: number;
  trend: number[];
  markdown: number;
  smaller: number | null;
  sentBack: number;
  missing: number;
}
/** Agents page, most visits first. */
export interface Agents {
  purposes: { purpose: Purpose; n: number; trend: number[] }[];
  rows: ({ agent: string; markdown: number; sentBack: number } & Record<Purpose, number>)[];
  /** Markdown pages read by agents with no known name. */
  unnamed: number;
}
/** One page as people and as agents get it. */
export interface Page {
  url: string;
  html: number;
  md: number;
  markdown: string;
}
/** A look at a site before it is added. Null = not found. */
export interface Check {
  domain: string;
  sitemap: number | null;
  html: number | null;
}
/** GET /api/connection?domain= */
export interface Connection {
  connected: boolean;
}
/** Who is asking: signed in, signed out, or nobody has a passkey yet. */
export interface Session {
  state: "in" | "out" | "setup";
}
/** GET /settings. A POST there removes a passkey or signs other devices out. */
export interface Settings {
  passkeys: { id: string; name: string; device: "laptop" | "phone"; usedAt: string | null }[];
  token: "working" | "missing" | "refused" | "unavailable";
  devices: { name: string; device: "laptop" | "phone"; seenAt: string; current: boolean }[];
}
/**
 * Errors are { error: ErrorCode } with a 4xx or 5xx status.
 *
 * Passkeys, JSON in and out:
 *   POST /api/auth/login-options                       -> options for startAuthentication
 *   POST /api/auth/login             {response}        -> Session
 *   POST /api/auth/register-options  {code?}           -> options for startRegistration (code only when signed out)
 *   POST /api/auth/register          {response, name}  -> Session
 * POST /sign-out ends this session and goes to /sign-in.
 * GET /api/icon?host= returns the site's own icon, a blank one when it has none or is retired, or 404 for an invalid host.
 */
export type ErrorCode =
  | "signed_out"
  | "unknown_passkey"
  | "bad_code"
  | "expired"
  | "last_passkey"
  | "bad_request"
  | "not_found"
  | "token_missing"
  | "token_refused"
  | "stats_down"
  | "no_answer"
  | "not_html"
  | "already_markdown"
  | "failed";
