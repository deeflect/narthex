import { env } from "cloudflare:workers";
import { hosts, siteFor } from "../../src/sites.ts";
import { periods, type Agents, type Period, type Settings, type SiteRow, type Stats } from "../src/lib/api.ts";
import { Failure, now, query, reader, validateDataset, type Source } from "./analytics.ts";
import { owner } from "./owner.ts";
import { doors, hostname } from "./pages.ts";
import { buildAgents, buildSites, buildStats, parseAdded } from "./stats.ts";

/** What each page shows. Every function throws a `Failure` with a code the page can explain. */
const source = env as unknown as Source & { AGENTS_ADDED?: string };
const same = (host: string) => siteFor(host)?.host ?? host;

/** `?period=`, or the usual week. */
export function periodOf(url: URL): Period {
  const asked = url.searchParams.get("period");
  return periods.find((p) => p === asked) ?? "7d";
}
/** The visitor's own time zone, as Cloudflare sees it. */
export function zone(request: Request) {
  const tz = (request as Request<unknown, IncomingRequestCfProperties>).cf?.timezone;
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: tz }).resolvedOptions().timeZone;
  } catch {
    return "UTC";
  }
}
/** A site of this Narthex, or null. */
export function known(value: string | undefined | null) {
  const host = hostname(value ?? null);
  return host && siteFor(host) ? host : null;
}
export async function stats(period: Period, tz: string, site?: string): Promise<Stats> {
  const end = now();
  const r = reader(source, period, end, site);
  const [hours, totals, prev, paths, missing] = await Promise.all([r.hours(), r.totals(), r.prev(), r.paths(), site ? r.missing() : undefined]);
  const added = parseAdded(source.AGENTS_ADDED);
  const built = buildStats({ period, tz, end, hours, totals, prev, paths, missing, same, added, registered: site ? [site] : hosts });
  return site ? { ...built, doors: doors(site) } : built;
}
export async function sites(period: Period): Promise<SiteRow[]> {
  const end = now();
  const r = reader(source, period, end);
  const [totals, trends] = await Promise.all([r.totals(), r.trends()]);
  return buildSites(totals, trends, end, period, hosts, same);
}
export async function agents(period: Period): Promise<Agents> {
  const end = now();
  const r = reader(source, period, end);
  const [hours, totals] = await Promise.all([r.hours(), r.totals()]);
  return buildAgents(hours, totals, end, period);
}
/** Every site for the menu, most visited first. */
export function menu({ flow }: Stats) {
  const visits = new Map(hosts.map((host) => [host, 0]));
  for (const { host, n } of flow) {
    const site = same(host);
    // Only sites of this Narthex have a page to open.
    if (visits.has(site)) visits.set(site, visits.get(site)! + n);
  }
  return [...visits].sort(([a, m], [b, n]) => n - m || a.localeCompare(b)).map(([host]) => host);
}
export async function settings(token: string): Promise<Settings> {
  const probe = async (): Promise<Settings["token"]> => {
    try {
      await query(source, `SELECT COUNT() AS n FROM ${validateDataset(source.DATASET)} WHERE timestamp > NOW() - INTERVAL '1' HOUR`);
    } catch (e) {
      if (e instanceof Failure && e.code === "token_missing") return "missing";
      if (e instanceof Failure && e.code === "token_refused") return "refused";
      return "unavailable";
    }
    return "working";
  };
  const [state, saved] = await Promise.all([probe(), owner().settings(token)]);
  return { ...saved, token: state };
}
