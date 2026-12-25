import { hosts as registered, siteFor, type Site } from './sites.ts';
import { parseSitemap, siteUrl } from './sitemap.ts';
import { limitedText } from '../client/agent-edge.ts';

const day = 86_400_000;
const maxUrls = 5000;
type Pages = Record<string, string>;
type Pending = Record<string, 'add' | 'change' | 'remove'>;
interface Snapshot {
  pages: Pages;
  pending: Pending;
  sent: Record<string, number>;
  canonical: string;
  lastStatus?: number;
  backoffUntil?: number;
  lastPost?: number;
}
interface Store {
  get<T>(key: string, type: 'json'): Promise<T | null>;
  put(key: string, value: string): Promise<void>;
}
interface Report {
  host: string;
  status: string;
  pages?: number;
  eligible?: string[];
  submitted?: number;
  httpStatus?: number;
  retryAt?: number;
  endpointRetryAt?: number;
  preview?: Snapshot;
}

function retryAt(response: Response) {
  const header = response.headers.get('Retry-After') ?? '';
  const until = /^\d+$/.test(header) ? Date.now() + Number(header) * 1000 : Date.parse(header);
  return Number.isFinite(until) ? until : 0;
}
class Backoff extends Error {
  until: number;
  endpoint: boolean;
  constructor(response: Response, endpoint = false) {
    super('HTTP 429');
    this.until = retryAt(response);
    this.endpoint = endpoint;
  }
}
async function publicFile(href: string, host: string, limit: number) {
  for (let hop = 0; hop < 5; hop++) {
    if (!siteUrl(href, host)) throw Error('Foreign redirect');
    const res = await fetch(href, { redirect: 'manual', signal: AbortSignal.timeout(15000) });
    if (res.status === 429) {
      void res.body?.cancel().catch(() => {});
      throw new Backoff(res);
    }
    if ([301, 302, 303, 307, 308].includes(res.status) && res.headers.has('Location')) {
      href = new URL(res.headers.get('Location')!, href).href;
      void res.body?.cancel().catch(() => {});
      continue;
    }
    if (res.status !== 200) {
      void res.body?.cancel().catch(() => {});
      throw Error('HTTP ' + res.status);
    }
    const body = await limitedText(res, limit);
    if (body === null) throw Error('File exceeds limit');
    return { href, body };
  }
  throw Error('Too many redirects');
}

async function crawl(site: Site) {
  const root = await publicFile('https://' + site.host + site.sitemap, site.host, 4 << 20);
  const doc = parseSitemap(root.body, site.host, maxUrls);
  const entries = new Map<string, string>();
  let truncated = doc.truncated;
  if (doc.index) {
    let children = 0;
    for (const href of doc.entries.keys()) {
      if (children++ === 10 || (truncated && entries.size >= maxUrls)) {
        truncated = true;
        break;
      }
      const child = await publicFile(href, site.host, 4 << 20);
      const parsed = parseSitemap(child.body, site.host, maxUrls);
      if (parsed.index) throw Error('Nested sitemap index');
      truncated ||= parsed.truncated;
      for (const [url, stamp] of parsed.entries) {
        if (entries.size < maxUrls || entries.has(url)) entries.set(url, stamp);
        else truncated = true;
      }
    }
  } else {
    for (const [url, stamp] of doc.entries) entries.set(url, stamp);
  }
  const first = entries.keys().next().value;
  const canonical = new URL(first ?? root.href).hostname;
  for (const href of entries.keys()) {
    if (new URL(href).hostname !== canonical) throw Error('Mixed canonical hosts');
  }
  return { pages: Object.fromEntries(entries), canonical, truncated };
}

function changes(old: Snapshot, pages: Pages, truncated: boolean) {
  const pending = { ...old.pending };
  const stamps = new Map<string, number>();
  const changed: string[] = [];
  let existing = 0;
  for (const [url, stamp] of Object.entries(pages)) {
    if (!(url in old.pages)) {
      pending[url] = pending[url] === 'remove' ? 'change' : 'add';
    } else {
      existing++;
      if (stamp && stamp !== old.pages[url]) {
        changed.push(url);
        stamps.set(stamp, (stamps.get(stamp) ?? 0) + 1);
      }
    }
  }
  for (const url of changed) {
    if (!pending[url] && changed.length <= existing * 0.4 && stamps.get(pages[url])! <= 25)
      pending[url] = 'change';
  }
  for (const url of Object.keys(old.pages)) {
    if (url in pages) continue;
    if (truncated || pending[url] === 'add') delete pending[url];
    else pending[url] = 'remove';
  }
  return pending;
}
async function runHost(store: Store, site: Site, dry: boolean): Promise<Report> {
  const host = site.host,
    key = site.indexNowKey!,
    stateKey = 'v1:' + host;
  const old = await store.get<Snapshot>(stateKey, 'json');
  const now = Date.now();
  if (old?.backoffUntil && old.backoffUntil > now) return { host, status: 'backoff', retryAt: old.backoffUntil };
  let state = old;
  const save = async () => {
    const next = JSON.stringify(state);
    if (!dry && next !== JSON.stringify(old)) await store.put(stateKey, next);
  };
  try {
    const { pages, canonical, truncated } = await crawl(site);
    // A broken build can publish an empty sitemap. Keep the last good list instead of announcing removals.
    if (!Object.keys(pages).length && Object.keys(old?.pages ?? {}).length)
      return { host, status: 'empty sitemap', pages: 0 };
    const baseline = !old?.pages || canonical !== old.canonical;
    const pending = baseline ? {} : changes(old, pages, truncated);
    const sent = Object.fromEntries(Object.entries(old?.sent ?? {}).filter(([, at]) => at + day > now));
    state = { ...old, canonical, pages, pending, sent, backoffUntil: 0 };
    const eligible: string[] = [];
    let removed = 0;
    if (!baseline && Math.floor((old.lastPost ?? 0) / day) !== Math.floor(now / day)) {
      for (const [url, kind] of Object.entries(pending)) {
        if (sent[url] || (kind === 'remove' && (truncated || removed === 50))) continue;
        if (kind === 'remove') removed++;
        eligible.push(url);
        if (eligible.length === 200) break;
      }
    }
    const report: Report = {
      host,
      pages: Object.keys(pages).length,
      eligible,
      submitted: 0,
      status: baseline ? 'baseline' : eligible.length ? 'ready' : 'no eligible changes',
    };
    if (dry) return { ...report, preview: state };
    if (eligible.length) {
      const keyLocation = 'https://' + canonical + '/' + key + '.txt';
      // A site deploy can remove a previously valid file while the KV snapshot survives.
      const file = await publicFile(keyLocation, host, 256);
      if (file.href !== keyLocation || file.body.trim() !== key) {
        await save();
        return { ...report, status: 'key mismatch' };
      }
      state.lastPost = now;
      const response = await fetch('https://www.bing.com/indexnow', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8', 'User-Agent': 'Narthex/1.0 (+https://narthex.sh/)' },
        body: JSON.stringify({ host: canonical, key, keyLocation, urlList: eligible }),
        redirect: 'manual',
        signal: AbortSignal.timeout(15000),
      });
      state.lastStatus = response.status;
      if (response.status === 429) {
        void response.body?.cancel().catch(() => {});
        throw new Backoff(response, true);
      }
      void response.body?.cancel().catch(() => {});
      if (![200, 202].includes(response.status)) {
        // An explicit refusal used up nothing, so the batch may go out again today.
        state.lastPost = old?.lastPost;
        throw Error('IndexNow HTTP ' + response.status);
      }
      for (const url of eligible) {
        delete pending[url];
        sent[url] = now;
      }
      report.httpStatus = response.status;
      report.submitted = eligible.length;
      report.status = 'submitted';
    }
    await save();
    return report;
  } catch (error) {
    if (error instanceof Backoff) {
      // A sitemap can rate-limit even before the first baseline exists.
      const until = Math.max(Date.now() + day, error.until);
      if (!dry) await store.put(stateKey, JSON.stringify({ ...state, backoffUntil: until }));
      return { host, status: 'backoff', httpStatus: 429, retryAt: until, endpointRetryAt: error.endpoint ? error.until : undefined };
    }
    if (state && state !== old) await save();
    throw error;
  }
}

export async function runIndexNow(
  env: { INDEXNOW_STATE: Store },
  opts: { dryRun?: boolean; hosts?: string[] } = {},
) {
  const reports: Report[] = [];
  for (const host of new Set(opts.hosts ?? registered)) {
    const site = siteFor(host);
    if (!site?.indexNowKey || !site.sitemap) continue;
    try {
      reports.push(await runHost(env.INDEXNOW_STATE, site, opts.dryRun === true));
    } catch (error) {
      reports.push({ host, status: error instanceof Error ? error.message : 'failed' });
    }
  }
  return reports;
}

const scheduledSites = registered.filter((host) => {
  const site = siteFor(host);
  return site?.indexNowKey && site.sitemap;
});
export function scheduledHost(time: number): string | undefined {
  // Start at 02:15 UTC so Wattlas keeps the first slot after its old 07:00 cooldown.
  return scheduledSites[(new Date(time).getUTCHours() + 22) % 24];
}

const unannounced = registered.filter((host) => siteFor(host)?.sitemap && !siteFor(host)?.indexNowKey);
/** Sites that announce nothing still keep their public page list, so visits to those pages can be named. */
export async function savePages(env: { INDEXNOW_STATE: Store }, time: number) {
  // shortcut: one site an hour, 24 at most. Take two per hour when there are more.
  const host = unannounced[new Date(time).getUTCHours()];
  if (!host) return;
  try {
    const { pages, canonical, truncated } = await crawl(siteFor(host)!);
    const count = Object.keys(pages).length;
    if (!count) return;
    const old = await env.INDEXNOW_STATE.get<Snapshot>('v1:' + host, 'json');
    if (truncated && Object.keys(old?.pages ?? {}).length > count) return;
    const next = JSON.stringify({ canonical, pages, pending: {}, sent: {} });
    if (next !== JSON.stringify(old)) await env.INDEXNOW_STATE.put('v1:' + host, next);
  } catch (error) {
    console.error('Page list', host, error instanceof Error ? error.stack : error);
  }
}

export async function runScheduled(env: { INDEXNOW_STATE: Store }, time: number): Promise<Report[]> {
  const host = scheduledHost(time);
  if (!host) return [];
  const store = env.INDEXNOW_STATE;
  const key = 'indexnow:throttle';
  const read = () => store.get<{ until: number; failures: number }>(key, 'json');
  const throttle = await read();
  if (throttle && throttle.until > Date.now())
    return [{ host, status: 'endpoint backoff', retryAt: throttle.until }];

  const reports = await runIndexNow(env, { hosts: [host] });
  const result = reports[0];
  if (result?.endpointRetryAt !== undefined && result.httpStatus === 429) {
    // Another run may have written since the first read.
    const latest = await read();
    const failures = Math.min(4, (latest?.failures ?? 0) + 1);
    // Keep the full host cooldown. Only an endpoint 429 pauses other sites.
    const delay = 2 ** failures * 3_600_000;
    const until = Math.max(Date.now() + delay, result.endpointRetryAt, latest?.until ?? 0);
    await store.put(key, JSON.stringify({ until, failures }));
  } else if (result?.submitted) {
    const latest = await read();
    if (latest?.failures && latest.until <= Date.now())
      await store.put(key, JSON.stringify({ until: 0, failures: 0 }));
  }
  return reports;
}
