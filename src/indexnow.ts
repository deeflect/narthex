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
  verified?: string;
  backoffUntil?: number;
  lastPost?: number;
}
interface Store {
  get(key: string, type: 'json'): Promise<Snapshot | null>;
  put(key: string, value: string): Promise<void>;
}
interface Report {
  host: string;
  status: string;
  pages?: number;
  eligible?: string[];
  submitted?: number;
  preview?: Snapshot;
}

function retryAt(response: Response) {
  const header = response.headers.get('Retry-After') ?? '';
  const until = /^\d+$/.test(header) ? Date.now() + Number(header) * 1000 : Date.parse(header);
  return Math.max(Date.now() + day, Number.isFinite(until) ? until : 0);
}
class Backoff extends Error {
  until: number;
  constructor(response: Response) {
    super('HTTP 429');
    this.until = retryAt(response);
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
  const root = await publicFile('https://' + site.host + site.sitemap, site.host, 16 << 20);
  const doc = parseSitemap(root.body, site.host, maxUrls);
  const entries = new Map<string, string>();
  let truncated = doc.truncated;
  if (doc.index) {
    let children = 0;
    for (const href of doc.entries.keys()) {
      if (children++ === 10 || entries.size >= maxUrls) {
        truncated = true;
        break;
      }
      const child = await publicFile(href, site.host, 16 << 20);
      const parsed = parseSitemap(child.body, site.host, maxUrls - entries.size);
      if (parsed.index) throw Error('Nested sitemap index');
      for (const [url, stamp] of parsed.entries) entries.set(url, stamp);
      truncated ||= parsed.truncated;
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
  const old = await store.get(stateKey, 'json');
  const now = Date.now();
  if ((old?.backoffUntil ?? 0) > now) return { host, status: 'backoff' };
  let state = old;
  const save = async () => {
    if (!dry) await store.put(stateKey, JSON.stringify(state));
  };
  try {
    const { pages, canonical, truncated } = await crawl(site);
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
      if (state.verified !== keyLocation) {
        const file = await publicFile(keyLocation, host, 256);
        if (file.href !== keyLocation || file.body.trim() !== key)
          return { ...report, status: 'key mismatch' };
        state.verified = keyLocation;
      }
      state.lastPost = now;
      const response = await fetch('https://api.indexnow.org/indexnow', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ host: canonical, key, keyLocation, urlList: eligible }),
        redirect: 'manual',
        signal: AbortSignal.timeout(15000),
      });
      if (response.status === 429) {
        void response.body?.cancel().catch(() => {});
        throw new Backoff(response);
      }
      void response.body?.cancel().catch(() => {});
      if (![200, 202].includes(response.status)) throw Error('IndexNow HTTP ' + response.status);
      for (const url of eligible) {
        delete pending[url];
        sent[url] = now;
      }
      report.submitted = eligible.length;
      report.status = 'submitted';
    }
    await save();
    return report;
  } catch (error) {
    if (error instanceof Backoff) {
      // A sitemap can rate-limit even before the first baseline exists.
      if (!dry) await store.put(stateKey, JSON.stringify({ ...state, backoffUntil: error.until }));
      return { host, status: 'backoff' };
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
    if (!site?.sitemap) continue;
    try {
      if (!site.indexNowKey) {
        // Nothing to announce, but the public page list lets the stats name those pages.
        const { pages, canonical } = await crawl(site);
        if (!opts.dryRun)
          await env.INDEXNOW_STATE.put('v1:' + site.host, JSON.stringify({ canonical, pages, pending: {}, sent: {} }));
        continue;
      }
      reports.push(await runHost(env.INDEXNOW_STATE, site, opts.dryRun === true));
    } catch (error) {
      reports.push({ host, status: error instanceof Error ? error.message : 'failed' });
    }
  }
  return reports;
}
