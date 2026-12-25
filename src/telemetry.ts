import type { RequestMeta } from '../client/agent-edge';
type Event =
  | 'markdown'
  | 'md_suffix'
  | 'search'
  | 'ask'
  | 'mcp'
  | 'mcp_feedback'
  | 'not_found_recovery'
  | 'well_known'
  | 'ai_crawler'
  | 'ai_referral';

const bots = [
  'OAI-SearchBot',
  'GPTBot',
  'ChatGPT-User',
  'Codex',
  'Claude-SearchBot',
  'Claude-User',
  'Claude-Agent',
  'ClaudeBot',
  'ClaudeCode',
  'PerplexityBot',
  'Perplexity-User',
  'Google-Extended',
  'GoogleOther',
  'Applebot-Extended',
  'Applebot',
  'Googlebot',
  'Bingbot',
  'Cursor',
  'OpenCode',
  'ShapBot',
  'Shap-User',
  'KeenableBot',
  'ExaSearchBot',
  'ExaUser',
  'meta-webindexer',
  'meta-externalagent',
  'Amazonbot',
  'Amzn-SearchBot',
  'Amzn-User',
  'RiverBot',
  'ElevenlabsCrawler',
  'DuckAssistBot',
  'Bravebot',
  'YouBot',
  'LinkupBot',
  'Andi-SearchBot',
  'GrokBot',
  'PetalBot',
];
const verifiedAiCategories = new Set(['AI Crawler', 'AI Search', 'AI Assistant']);
const validSigHost = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const boundaryBots = new Set(['Codex', 'OpenCode', 'Cursor']);
const matchers = bots.map((bot) => {
  const key = bot.toLowerCase();
  return { bot, key, pattern: boundaryBots.has(bot) && new RegExp(`(?:^|[\\s(])${key}(?:[/_\\s;)]|$)`) };
});
function sigAgentHost(header?: string | null) {
  const raw = header?.match(/https:\/\/[^"'\s,;]+/i)?.[0];
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port) return null;
    const host = parsed.hostname.toLowerCase();
    return host.length <= 80 && validSigHost.test(host) ? host : null;
  } catch {
    return null;
  }
}
export function botFamily(ua = '', meta?: Pick<RequestMeta, 'sigAgent' | 'verifiedBot'>) {
  const normalized = ua
    .toLowerCase()
    .replace(/claude[ -]code/g, 'claudecode')
    .replace(/(?:^|[\s(])codex(?:[-_]mcp[-_]client|[-_]cli[-_]rs|\/)/g, (m) => (m[0] === 'c' ? 'codex/' : m[0] + 'codex/'))
    .replace(/grok-(?:pulse|deepsearch)|xai-searchbot/g, 'grokbot');
  const matched = matchers.find(({ key, pattern }) => (pattern ? pattern.test(normalized) : normalized.includes(key)));
  if (matched) return matched.bot;
  // Only trust Signature-Agent / verifiedBotCategory when Cloudflare's edge classified the request as a verified AI bot.
  if (meta?.verifiedBot && verifiedAiCategories.has(meta.verifiedBot)) {
    const host = sigAgentHost(meta.sigAgent);
    return host ? 'sig:' + host : 'Verified:' + meta.verifiedBot;
  }
  return /bot\b|crawler|spider|slurp/i.test(ua) ? 'OtherBot' : 'Browser/Unknown';
}
const engines = [
  'chatgpt.com',
  'perplexity.ai',
  'claude.ai',
  'gemini.google.com',
  'copilot.microsoft.com',
  'you.com',
  'phind.com',
];
export { bots, engines };
export function referral(url: URL, referer?: string | null) {
  for (const source of [referer, url.searchParams.get('utm_source')]) {
    if (!source) continue;
    try {
      const ref = new URL(source.includes('://') ? source : 'https://' + source);
      if (!['http:', 'https:'].includes(ref.protocol)) continue;
      const engine = engines.find((host) => ref.hostname === host || ref.hostname.endsWith('.' + host));
      if (engine) return engine;
    } catch {
      /* Unknown referral. */
    }
  }
}

// Free-form queries and route parameters can contain names or credentials. Only retain public vocabulary.
const terms = new Set(
  (
    'a an the how what where when why is are to for of on in at and with do i can find get about home pricing price plans features products services help docs documentation api mcp search ask poppy tools skills agents ai geo markdown llms robots sitemap blog contact faq support compare benchmark benchmarks install setup deploy quickstart cloudflare worker workers wasm rust edge cache telemetry indexnow license'
  ).split(' '),
);
export function safeQuery(query: string) {
  const words = query.toLowerCase().trim().split(/\s+/);
  return words
    .map((word) => (terms.has(word) ? word : '[redacted]'))
    .join(' ')
    .slice(0, 120);
}
export function safePath(path: string) {
  if (
    /^\/(?:\.well-known\/(?:search|ask|mcp|poppy\.json|api-catalog|ai-catalog\.json|openapi\.json|webmcp\.js|oauth-authorization-server|oauth-protected-resource|mcp\/server-card(?:\.json)?|agent-skills\/index\.json)|mcp\/server-card|agents\.md|index\.md|robots\.txt|llms(?:-full)?\.txt)$/.test(
      path,
    )
  )
    return path;
  return path
    .split('/')
    .map((segment) =>
      !segment ||
      segment
        .replace(/\.md$/, '')
        .split(/[-_]/)
        .every((w) => terms.has(w))
        ? segment
        : '[redacted]',
    )
    .join('/')
    .slice(0, 240);
}
export function emit(
  dataset: AnalyticsEngineDataset | undefined,
  url: URL,
  kind: Event,
  actor: string,
  detail = '',
  doubles = [0, 0, 0, 0],
  path = safePath(url.pathname),
) {
  if (!dataset) return;
  try {
    dataset.writeDataPoint({
      indexes: [url.hostname],
      blobs: [url.hostname, kind, actor, path, detail],
      doubles,
    });
  } catch {
    /* Analytics must never interrupt serving. */
  }
}
interface Sitemaps {
  store: Pick<KVNamespace, 'get'>;
  /** The host the IndexNow snapshot is stored under. */
  host: string;
  waitUntil(work: Promise<unknown>): void;
}
const bare = (path: string) => path.replace(/\/+$/, '');
const listed = new Map<string, { until: number; paths: Map<string, string> }>();
/** Paths the site already publishes in its sitemap, from the latest IndexNow snapshot. */
async function publicPaths({ store, host }: Sitemaps) {
  const hit = listed.get(host);
  if (hit && hit.until > Date.now()) return hit.paths;
  const paths = new Map<string, string>();
  let state: { pages?: Record<string, string> } | null = null;
  try {
    state = await store.get<{ pages?: Record<string, string> }>('v1:' + host, 'json');
  } catch {
    /* Counted without a name, and read again soon. */
  }
  for (const href of Object.keys(state?.pages ?? {})) {
    try {
      const path = new URL(href).pathname;
      paths.set(bare(path), path);
    } catch {
      /* One bad entry must not hide the rest. */
    }
  }
  // Keep only settled values here: Workers forbid awaiting another request's pending I/O.
  const now = Date.now();
  for (const [key, entry] of listed) if (entry.until <= now) listed.delete(key);
  listed.delete(host);
  if (listed.size >= 64) listed.delete(listed.keys().next().value!);
  // An empty read may only mean the snapshot has not reached this location yet.
  listed.set(host, { until: now + (paths.size ? 3_600_000 : 60_000), paths });
  return paths;
}
export function visit(
  dataset: AnalyticsEngineDataset | undefined,
  url: URL,
  meta: RequestMeta,
  html: boolean,
  sitemaps?: Sitemaps,
) {
  if (!dataset) return;
  const actor = botFamily(meta.ua ?? '', meta);
  if (actor !== 'OtherBot' && actor !== 'Browser/Unknown') {
    // A path is only written out when the site itself already lists it in public.
    if (sitemaps && safePath(url.pathname).includes('[redacted]'))
      sitemaps.waitUntil(
        publicPaths(sitemaps).then((paths) =>
          emit(dataset, url, 'ai_crawler', actor, '', undefined, paths.get(bare(url.pathname))?.slice(0, 240)),
        ),
      );
    else emit(dataset, url, 'ai_crawler', actor);
  }
  if (html && actor === 'Browser/Unknown') {
    const engine = referral(url, meta.referer);
    if (engine) emit(dataset, url, 'ai_referral', engine);
  }
}
