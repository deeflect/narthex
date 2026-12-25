import { WorkerEntrypoint } from 'cloudflare:workers';
import { acceptsMarkdown } from './accept';
import { Lru } from './cache';
import { agentsMd, discover, links, mcpCard, searchMeta, searchPath, sha256 } from './discovery';
import { askLimit, askPath, handleAsk, handleMcp, mcpPath } from './mcp';
import { siteFor, type Site } from './sites';
import { convert, rank } from './wasm/engine';

import { entityId, entityScript } from './entities';
import { runScheduled, savePages } from './indexnow';
import { parseSitemap } from './sitemap';
import { botFamily, emit, safePath, safeQuery, visit } from './telemetry';
import {
  type RequestMeta,
  headOnly,
  isProtectedPath,
  isWellKnown,
  limitedBytes,
  limitedText,
  noTransform,
  privateResponse,
  recover404,
  requestMeta,
  routed,
} from '../client/agent-edge.ts';

export interface Env {
  AGENT_TELEMETRY?: AnalyticsEngineDataset;
  INDEXNOW_STATE?: KVNamespace;
}
const markdownType = 'text/markdown; charset=utf-8';
const twoMiB = 2 * 1024 * 1024;
interface CachedPage {
  body: string;
  tokens: number;
  htmlBytes: number;
  outBytes: number;
  reduction: number;
  digest?: string;
}
const cache = new Lru<CachedPage>(512, 16 * 1024 * 1024);
// Visitors choose page URLs and search keys, so corpora and answers get pools of their own.
const corpusCache = new Lru<string>(128, 8 * 1024 * 1024);
const searchCache = new Lru<string>(128, 2 * 1024 * 1024);
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const emptySpaShell = /<div\s[^<>]{0,500}?\bid=["'](?:root|app|__next)["'][^<>]{0,500}>\s*<\/div>/i;
const frameworkVary = new Set([
  'rsc',
  'next-router-state-tree',
  'next-router-prefetch',
  'next-router-segment-prefetch',
  'next-url',
]);
const allowedVary = new Set(['', 'accept', 'accept-encoding', ...frameworkVary]);
const staticAssetExt =
  /\.(?:js|mjs|cjs|css|map|png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|otf|eot|mp4|webm|mp3|wav|ogg|pdf|zip|gz|br|wasm|glb|gltf|json|xml|rss|atom|webmanifest|ics)$/i;
function isProtected(pathname: string, site: Site) {
  if (isProtectedPath(pathname)) return true;
  const path = '/' + routed(pathname).join('/').toLowerCase();
  if (site.privateRegex?.test(path)) return true;
  // A plain prefix, so /internal also covers /internal.md and everything below it.
  return !!site.privatePaths?.some((entry) =>
    path.startsWith('/' + routed(new URL(entry, 'https://' + site.host).pathname).join('/').toLowerCase()),
  );
}
/** Whether a redirect target is still a public page of the same site. */
function isPublic(target: URL, site: Site) {
  return (
    target.protocol === 'https:' &&
    !target.port &&
    !target.username &&
    !target.password &&
    siteFor(target.hostname) === site &&
    !isProtected(target.pathname, site) &&
    !isWellKnown(target.pathname)
  );
}

function mime(res: Response) {
  return res.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase();
}
function varied(headers: Headers) {
  const fields = (headers.get('Vary') ?? '')
    .toLowerCase()
    .split(',')
    .map((f) => f.trim());
  if (!fields.includes('*') && !fields.includes('accept')) headers.append('Vary', 'Accept');
}
function changed(headers: Headers) {
  for (const field of [
    'Content-Length',
    'Content-Encoding',
    'Content-Range',
    'Accept-Ranges',
    'ETag',
    'Last-Modified',
    'Content-MD5',
    'Digest',
    'Content-Digest',
    'Repr-Digest',
  ])
    headers.delete(field);
}
function shared(headers: Headers, allowRevalidate = false) {
  const policy = headers.get('Cache-Control') ?? '';
  const disallow = allowRevalidate
    ? /(?:^|,)\s*(?:private|no-store)\b/i
    : /(?:^|,)\s*(?:private|no-store|no-cache|max-age\s*=\s*0|s-maxage\s*=\s*0)\b/i;
  return (
    !headers.has('Set-Cookie') &&
    !disallow.test(policy) &&
    !(headers.get('Vary') ?? '')
      .split(',')
      .some((v) => !allowedVary.has(v.trim().toLowerCase()))
  );
}
function stripFrameworkVary(headers: Headers) {
  const raw = headers.get('Vary');
  if (!raw) return;
  const kept = raw
    .split(',')
    .map((v) => v.trim())
    .filter((v) => v && !frameworkVary.has(v.toLowerCase()));
  headers.set('Vary', kept.length ? kept.join(', ') : 'Accept');
}
function corpusPaths(site: Site) {
  return site.llmsFullTxt === false ? ['/llms.txt'] : [site.llmsFullTxt ?? '/llms-full.txt', '/llms.txt'];
}
async function corpusFor(site: Site, url: URL, short = false) {
  const origin = 'https://' + url.hostname;
  const key = (short ? 'index:' : 'corpus:') + origin;
  const hit = corpusCache.get(key);
  if (hit) return hit;
  for (const path of short ? ['/llms.txt'] : corpusPaths(site)) {
    const missing = 'missing:' + origin + path;
    if (corpusCache.get(missing)) continue;
    try {
      // Follow only known aliases of the same site. Never forward visitor credentials.
      let target = new URL(path, origin);
      for (let i = 0; i < 4; i++) {
        const res = await fetch(target, { redirect: 'manual', signal: AbortSignal.timeout(8000) });
        if ([301, 302, 303, 307, 308].includes(res.status) && res.headers.has('Location')) {
          void res.body?.cancel().catch(() => {});
          target = new URL(res.headers.get('Location')!, target);
          if (!isPublic(target, site)) break;
          continue;
        }
        if (res.status === 404) corpusCache.set(missing, '404', 3, 60_000);
        if (!res.ok || !/^text\/(?:plain|markdown|x-markdown)$/.test(mime(res) ?? '')) {
          void res.body?.cancel().catch(() => {});
          break;
        }
        const body = await limitedText(res);
        if (!body?.trim() || /^\s*(?:<!doctype\s+html|<html\b)/i.test(body)) break;
        if (shared(res.headers, true)) corpusCache.set(key, body, body, shared(res.headers) ? 600_000 : 300_000);
        return body;
      }
    } catch {
      /* A missing or unreachable full corpus can fall back to the short one. */
    }
  }
  return null;
}
function slugQuery(pathname: string) {
  let slug = pathname;
  try {
    slug = decodeURIComponent(slug);
  } catch {
    /* Use the encoded slug. */
  }
  return slug
    .replace(/\.(?:md|html?)$/i, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .slice(0, 2048);
}
const rankKey = (host: string, query: string, limit: number) => 'rank:' + host + ':' + limit + ':' + query;
/** The searchCache key for a GET. Search and ask echo the query verbatim, so keys must not fold case. */
function answerKey(url: URL) {
  const q = url.searchParams.get('q');
  if (url.pathname === searchPath) return 'search:' + url.hostname + ':' + (q ?? '').trim();
  if (url.pathname === askPath)
    return rankKey(url.hostname, (q ?? url.searchParams.get('query') ?? '').trim(), askLimit);
  return '404:' + url.hostname + ':' + slugQuery(url.pathname);
}
/** `load` returns null when the corpus is unavailable, which is usually transient and never cached. */
async function cachedRank(key: string, load: () => Promise<string | null>) {
  const hit = searchCache.get(key);
  if (hit !== undefined) return hit;
  const body = await load();
  if (body !== null) searchCache.set(key, body, body, 300_000);
  return body;
}
function siteRank(site: Site, url: URL, corpusText: string | null) {
  return (query: string, limit: number) =>
    cachedRank(rankKey(url.hostname, query, limit), async () => {
      const corpus = corpusText ?? (await corpusFor(site, url));
      if (!corpus?.trim()) return null;
      const bytes = encoder.encode(corpus);
      return bytes.byteLength <= twoMiB ? rank(bytes, query, limit) : null;
    });
}
function rankedLinks(corpus: string | Uint8Array, query: string, limit: number) {
  return rank(corpus, query, limit).split('\n').filter((line) => line.startsWith('- [')).join('\n');
}
// A prose section can outrank every URL, so this searches only the linked entries.
function linkedOnly(corpus: string, query: string, limit: number) {
  const links = corpus.split('\n').filter((line) => /^\s*(?:[-*]|#+) \[/.test(line)).join('\n');
  return links ? rankedLinks(links, query, limit) : '';
}

function mdAlternatePath(pathname: string, site: Site): string | null {
  if (pathname === '/') return '/index.md';
  // A leading // would make the alternate a protocol-relative link to another host.
  if (pathname.startsWith('//') || isWellKnown(pathname) || isProtected(pathname, site)) return null;
  const trimmed = pathname.replace(/\/+$/, '');
  if (!trimmed || trimmed.endsWith('.md')) return null;
  if (/\.[a-z0-9]{2,5}$/i.test(trimmed) && !/\.html?$/i.test(trimmed)) return null;
  const page = trimmed.replace(/\.html?$/i, '');
  return page + (site.mdDirectoryIndex && !page.slice(1).includes('/') ? '/index.md' : '.md');
}
function derivedEtag(originEtag: string | null, variant: 'md' | 'html'): string | null {
  if (!originEtag) return null;
  const clean = originEtag
    .trim()
    .replace(/^W\//i, '')
    .replace(/^"|"$/g, '')
    .replace(/^(?:ae2-(?:html|md)-)+/i, '')
    .replace(/[^A-Za-z0-9._:-]/g, '');
  return clean ? `W/"ae2-${variant}-${clean}"` : null;
}
function matchesIfNoneMatch(header: string | null | undefined, etag: string | null): boolean {
  if (!header || !etag) return false;
  const target = etag.replace(/^W\//i, '').trim();
  for (const part of header.split(',')) {
    const token = part.trim();
    if (token === '*' || token.replace(/^W\//i, '').trim() === target) return true;
  }
  return false;
}
function htmlHeaders(res: Response, site: Site, pathname: string) {
  const headers = new Headers(res.headers);
  varied(headers);
  headers.set('Content-Signal', site.contentSignal);
  const existing = headers.get('Link') ?? '';
  const allLinks = [...links(site)];
  const alt = site.markdown && site.mdSuffix ? mdAlternatePath(pathname, site) : null;
  if (alt) allLinks.push(`<${alt}>; rel="alternate"; type="text/markdown"`);
  for (const entry of allLinks) if (!existing.includes(entry)) headers.append('Link', entry);
  return headers;
}
function yamlString(value: string) {
  return JSON.stringify(value).replace(
    /[\u007f-\u009f\u2028\u2029]/g,
    (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'),
  );
}
function xml(value: string) {
  return value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
}
function decorate(res: Response, host: string, site: Site, pathname: string) {
  const rw = new HTMLRewriter();
  rw.on('script[data-agent-edge="entity"]', {
    element(el) {
      el.remove();
    },
  });
  const targetId = entityId(site.entityGroup);
  const entityHtml = entityScript(site.entityGroup);
  let hasOriginEntity = false;
  if (targetId) {
    let buf = '';
    rw.on('head script[type="application/ld+json"]', {
      element(el) {
        if (el.getAttribute('data-agent-edge') === 'entity') return;
        buf = '';
        el.onEndTag(() => {
          if (buf.includes(targetId)) hasOriginEntity = true;
          buf = '';
        });
      },
      text(chunk) {
        if (!hasOriginEntity && buf.length < 32768) buf += chunk.text;
      },
    });
  }
  let insert = '';
  const alt = site.markdown && site.mdSuffix ? mdAlternatePath(pathname, site) : null;
  if (alt) {
    rw.on('head link[rel="alternate"][type="text/markdown"]', {
      element(el) {
        el.remove();
      },
    });
    insert += '<link rel="alternate" type="text/markdown" href="' + xml(alt) + '">';
  }
  if (site.search)
    for (const [name, value] of Object.entries(searchMeta(host))) {
      rw.on('head meta[name="agent:' + name + '"]', {
        element(el) {
          el.remove();
        },
      });
      insert += '<meta name="agent:' + name + '" content="' + xml(value) + '">';
    }
  if (site.webMcp) {
    rw.on('head script[src="/.well-known/webmcp.js"]', {
      element(el) {
        el.remove();
      },
    });
    insert += '<script src="/.well-known/webmcp.js" defer></script>';
  }
  let inserted = false;
  return rw
    .on('head', {
      element(el) {
        if (inserted) return;
        inserted = true;
        el.onEndTag((end) => {
          const tail = (entityHtml && !hasOriginEntity ? entityHtml : '') + insert;
          if (tail) end.before(tail, { html: true });
        });
      },
    })
    .transform(res);
}
async function robots(res: Response, site: Site) {
  const text = await limitedText(res.clone());
  if (text === null) return res;
  const newline = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  let starIndex = lines.findIndex((line) => /^\s*user-agent\s*:\s*\*\s*(?:#.*)?$/i.test(line));
  if (!lines.some((line) => /^\s*content-signal\s*:/i.test(line))) {
    const rule = 'Content-Signal: ' + site.contentSignal;
    if (starIndex < 0) {
      lines.push('', 'User-agent: *', rule);
      starIndex = lines.length - 2;
    } else {
      lines.splice(starIndex + 1, 0, rule);
    }
  }
  // Ensure every User-agent group (RFC 9309) inherits Disallow: /cdn-cgi/ unless already blocked.
  for (let i = 0; i < lines.length; i += 1) {
    if (!/^\s*user-agent\s*:/i.test(lines[i])) continue;
    while (i + 1 < lines.length && /^\s*user-agent\s*:/i.test(lines[i + 1])) i += 1;
    let end = i + 1;
    let hasCdnCgi = false;
    while (end < lines.length && lines[end].trim() !== '' && !/^\s*(?:user-agent|sitemap)\s*:/i.test(lines[end])) {
      if (/^\s*disallow\s*:\s*(?:\/cdn-cgi\/?|\/)\s*(?:#.*)?$/i.test(lines[end])) hasCdnCgi = true;
      end += 1;
    }
    if (!hasCdnCgi) {
      lines.splice(end, 0, 'Disallow: /cdn-cgi/');
      i = end;
    } else {
      i = end - 1;
    }
  }
  const directive = (line: string) =>
    line.trim().replace(/^[^:]+:(?:[ \t]*)/, (key) => key.trim().toLowerCase().replace(/:.*$/, ':'));
  for (const extra of site.extraRobotsLines ?? [])
    if (!lines.some((l) => directive(l) === directive(extra))) lines.push(extra);
  const result = lines.join(newline);
  if (result === text) return res;
  void res.body?.cancel().catch(() => {});
  const headers = new Headers(res.headers);
  changed(headers);
  return new Response(result.endsWith(newline) ? result : result + newline, { headers });
}

// Outcomes that need no attention. Any other IndexNow status is logged as an error.
const quiet = new Set(['submitted', 'baseline', 'no eligible changes', 'backoff', 'endpoint backoff', 'empty sitemap']);

export default class AgentEdge extends WorkerEntrypoint<Env> {
  isProtected(reqUrl: string) {
    const url = new URL(reqUrl),
      site = siteFor(url.hostname);
    return !!site && isProtected(url.pathname, site);
  }
  /** Tells a bound site which files to send as the corpus: none when the answer to this URL is cached. */
  corpusPaths(reqUrl: string) {
    const url = new URL(reqUrl),
      site = siteFor(url.hostname);
    if (!site) return ['/llms-full.txt', '/llms.txt'];
    // Other discovery routes, like /mcp, would share a 404 key with look-alike page paths.
    const answers =
      url.pathname === searchPath ||
      (url.pathname === askPath
        ? !!(url.searchParams.get('q') || url.searchParams.get('query'))
        : !isWellKnown(url.pathname));
    return answers && searchCache.get(answerKey(url)) !== undefined ? [] : corpusPaths(site);
  }
  async wellKnown(reqUrl: string, meta: RequestMeta = {}): Promise<Response | null> {
    const url = new URL(reqUrl),
      site = siteFor(url.hostname);
    if (!site) return null;
    if (url.pathname === '/agents.md' && site.agentsMd) {
      emit(this.env.AGENT_TELEMETRY, url, 'well_known', botFamily(meta.ua ?? '', meta), 'agents_md');
      return agentsMd(site);
    }
    if (url.pathname === '/mcp/server-card' && mcpCard(site)) {
      const card = await discover(site, '/.well-known/mcp/server-card.json');
      if (card) {
        card.headers.set('X-Content-Type-Options', 'nosniff');
        emit(this.env.AGENT_TELEMETRY, url, 'well_known', botFamily(meta.ua ?? '', meta), 'mcp');
      }
      return card;
    }
    if (!url.pathname.startsWith('/.well-known/')) return null;
    const res = await discover(site, url.pathname);
    if (res) {
      res.headers.set('X-Content-Type-Options', 'nosniff');
      const name = url.pathname.slice('/.well-known/'.length).split('/')[0];
      const detail = name.startsWith('oauth-')
        ? 'oauth'
        : (
            {
              'api-catalog': 'api-catalog',
              'openapi.json': 'api-catalog',
              'ai-catalog.json': 'ard',
              'poppy.json': 'poppy',
              'webmcp.js': 'webmcp',
              mcp: 'mcp',
              'agent-skills': 'skills',
            } as Record<string, string>
          )[name];
      if (detail) emit(this.env.AGENT_TELEMETRY, url, 'well_known', botFamily(meta.ua ?? '', meta), detail);
    }
    return res;
  }
  async ask(
    reqUrl: string,
    method: string,
    acceptHeader: string | null,
    bodyText: string | null,
    corpusText: string | null,
    meta: RequestMeta = {},
  ): Promise<Response> {
    const url = new URL(reqUrl),
      site = siteFor(url.hostname);
    if (!site || !(site.ask || site.edgeMcp) || url.pathname !== askPath) return new Response(null, { status: 404 });
    return handleAsk({
      site,
      url,
      method,
      accept: acceptHeader,
      bodyText,
      rank: siteRank(site, url, corpusText),
      onAsk: (q) => emit(this.env.AGENT_TELEMETRY, url, 'ask', botFamily(meta.ua ?? '', meta), safeQuery(q)),
    });
  }
  async mcp(
    reqUrl: string,
    method: string,
    bodyText: string | null,
    corpusText: string | null,
    meta: RequestMeta = {},
    pageHtml?: { url: string; html: string } | null,
  ): Promise<Response> {
    const url = new URL(reqUrl),
      site = siteFor(url.hostname);
    if (!site?.edgeMcp || url.pathname !== mcpPath) return new Response(null, { status: 404 });
    return handleMcp({
      site,
      method,
      bodyText,
      isProtected: (pathname) => isProtected(pathname, site),
      sameSite: (hostname) => siteFor(hostname) === site,
      rank: siteRank(site, url, corpusText),
      fetchHtml: async (target) => {
        if (pageHtml) {
          let page: URL;
          try {
            page = new URL(pageHtml.url);
          } catch {
            return { error: 'Invalid page URL.' };
          }
          if (!isPublic(page, site) || page.pathname.startsWith('//'))
            return { error: 'Page is outside the public site boundary.' };
          const bytes = encoder.encode(pageHtml.html);
          if (bytes.byteLength > twoMiB) return { error: 'Page exceeds the 2 MiB size limit.' };
          return { url: page.href, bytes };
        }
        try {
          let current = target;
          for (let i = 0; i < 4; i++) {
            const res = await fetch(current, {
              redirect: 'manual',
              headers: { Accept: 'text/html,application/xhtml+xml,*/*;q=0.8' },
              signal: AbortSignal.timeout(8000),
            });
            if ([301, 302, 303, 307, 308].includes(res.status) && res.headers.has('Location')) {
              void res.body?.cancel().catch(() => {});
              let next: URL;
              try {
                next = new URL(res.headers.get('Location')!, current);
              } catch {
                return { error: 'Invalid redirect URL.' };
              }
              if (!isPublic(next, site)) return { error: 'Redirect left the public site boundary.' };
              current = next;
              continue;
            }
            if (!res.ok) {
              void res.body?.cancel().catch(() => {});
              return { error: 'Origin returned HTTP ' + res.status + '.' };
            }
            if (mime(res) !== 'text/html') {
              void res.body?.cancel().catch(() => {});
              return { error: 'Target is not an HTML page.' };
            }
            if (noTransform(res)) {
              void res.body?.cancel().catch(() => {});
              return { error: 'Page does not allow conversion (Cache-Control: no-transform).' };
            }
            const bytes = await limitedBytes(res);
            if (bytes === null) return { error: 'Page exceeds the 2 MiB size limit.' };
            return { url: current.href, bytes };
          }
          return { error: 'Too many redirects.' };
        } catch {
          return { error: 'Could not fetch page.' };
        }
      },
      onTool: (tool, detail) =>
        emit(
          this.env.AGENT_TELEMETRY,
          url,
          'mcp',
          botFamily(meta.ua ?? '', meta),
          detail ? tool + ':' + (tool === 'read_page' ? safePath(detail) : safeQuery(detail)) : tool,
        ),
      onFeedback: (message, path) => {
        const fbUrl = new URL(url);
        if (path && path.startsWith('/')) fbUrl.pathname = path;
        emit(this.env.AGENT_TELEMETRY, fbUrl, 'mcp_feedback', botFamily(meta.ua ?? '', meta), safeQuery(message));
      },
    });
  }
  async search(reqUrl: string, corpusText: string | null, meta: RequestMeta = {}): Promise<Response> {
    const url = new URL(reqUrl),
      site = siteFor(url.hostname);
    if (!site?.search || url.pathname !== searchPath) return new Response(null, { status: 404 });
    const headers = {
      'Accept-Query': 'q',
      'Content-Type': markdownType,
      'X-Robots-Tag': 'noindex',
      'X-Content-Type-Options': 'nosniff',
    };
    const query = (url.searchParams.get('q') ?? '').trim();
    if (!query)
      return new Response('# Search results for: ""\n\nPass `?q=<query>` to search this site.', {
        headers,
      });
    if (query.length > 2048)
      return new Response('Query exceeds 2048 characters.', { status: 400, headers });
    emit(this.env.AGENT_TELEMETRY, url, 'search', botFamily(meta.ua ?? '', meta), safeQuery(query));
    const key = answerKey(url);
    const cached = searchCache.get(key);
    if (cached !== undefined) return new Response(cached, { headers });
    const corpus = corpusText ?? (await corpusFor(site, url));
    // Bound sites pass '' when neither corpus file loads.
    if (!corpus?.trim())
      return new Response(rank('', query) + '\nThe site corpus is temporarily unavailable.', {
        status: 503,
        headers: { ...headers, 'Cache-Control': 'no-store' },
      });
    const bytes = encoder.encode(corpus);
    if (bytes.length > twoMiB)
      return new Response('Search corpus exceeds 2 MiB.', { status: 413, headers });
    let body = rank(bytes, query);
    if (!body.includes('\n- [') && site.llmsTxt) {
      const index = await corpusFor(site, url, true);
      const links = index
        ? (index !== corpus && rankedLinks(index, query, 3)) || linkedOnly(index, query, 3)
        : '';
      if (links) body += '\nRelated pages:\n' + links + '\n';
      else if (body.includes('\n- **'))
        body += '\n[Source index](https://' + url.hostname + '/llms.txt)\n';
    }
    searchCache.set(key, body, body, 300_000);
    return new Response(body, { headers });
  }
  async wrap(
    reqUrl: string,
    acceptHeader: string | null,
    method: string,
    res: Response,
    meta: RequestMeta = {},
  ): Promise<Response> {
    const url = new URL(reqUrl),
      site = siteFor(url.hostname);
    // A public .md address can redirect to a page that Cloudflare Access would have stopped.
    if (site && meta.mdSuffix && isProtected(url.pathname, site)) {
      void res.body?.cancel().catch(() => {});
      return new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store' } });
    }
    // Binding callers reach here for every page; protected paths go back byte-identical.
    if (!site || res.status !== 200 || !['GET', 'HEAD'].includes(method) || isProtected(url.pathname, site)) return res;
    const type = mime(res);
    const originEtag = res.headers.get('ETag');
    const alreadyDecorated = type === 'text/html' && /^W\/"ae2-html-/i.test(originEtag ?? '');
    if ((type === 'text/html' && !alreadyDecorated) || url.pathname === '/robots.txt')
      visit(this.env.AGENT_TELEMETRY, url, meta, type === 'text/html', this.env.INDEXNOW_STATE && {
        store: this.env.INDEXNOW_STATE,
        host: site.host,
        waitUntil: (work) => this.ctx.waitUntil(work),
      });
    const immutable = noTransform(res);
    if (url.pathname === '/robots.txt' && type === 'text/plain' && !immutable) {
      // An empty HEAD body says nothing about the file, so callers answer HEAD from a GET.
      return method === 'HEAD' ? headOnly(res) : robots(res, site);
    }
    if (type !== 'text/html') return res;
    const headers = htmlHeaders(res, site, url.pathname);
    const originLastModified = res.headers.get('Last-Modified');
    if (!immutable && site.markdown && acceptsMarkdown(acceptHeader)) {
      // Covers the HTML fallback too, so a .md URL never becomes an indexable copy.
      if (meta.mdSuffix) {
        headers.set('X-Robots-Tag', 'noindex');
        const canonLink = `<https://${site.host}${url.pathname}>; rel="canonical"`;
        if (!/\brel\s*=\s*"?canonical"?/i.test(headers.get('Link') ?? '')) headers.append('Link', canonLink);
      }
      url.hash = '';
      const etag = originEtag;
      let mdEtag = derivedEtag(etag, 'md');
      const cacheable = shared(headers, true);
      const policy = cacheable
        ? headers.get('Cache-Control') || 'public, max-age=300'
        : 'private, no-store';
      const unchanged = cacheable && matchesIfNoneMatch(meta.ifNoneMatch, mdEtag);
      if (unchanged || method === 'HEAD') {
        changed(headers);
        stripFrameworkVary(headers);
        if (mdEtag) headers.set('ETag', mdEtag);
        if (originLastModified) headers.set('Last-Modified', originLastModified);
        headers.set('Content-Type', markdownType);
        headers.set('Cache-Control', policy);
        headers.set('X-Agent-Edge', '1');
        headers.set('X-Content-Type-Options', 'nosniff');
        void res.body?.cancel().catch(() => {});
        return new Response(null, { status: unchanged ? 304 : 200, headers });
      }
      const key = url.href + '::' + (etag || 'no-etag');
      const hit = cacheable ? cache.get(key) : undefined;
      let page = etag ? hit : undefined;
      if (!page) {
        const bytes = await limitedBytes(res.clone());
        if (bytes === null) return new Response(res.body, { headers });
        const digest = cacheable && !etag ? await sha256(bytes) : undefined;
        if (digest) mdEtag = `W/"ae2-md-${digest.slice(0, 24)}"`;
        if (cacheable && digest && matchesIfNoneMatch(meta.ifNoneMatch, mdEtag)) {
          changed(headers);
          stripFrameworkVary(headers);
          headers.set('ETag', mdEtag!);
          if (originLastModified) headers.set('Last-Modified', originLastModified);
          headers.set('Content-Type', markdownType);
          headers.set('Cache-Control', policy);
          headers.set('X-Agent-Edge', '1');
          headers.set('X-Content-Type-Options', 'nosniff');
          void res.body?.cancel().catch(() => {});
          return new Response(null, { status: 304, headers });
        }
        if (cacheable && digest && hit?.digest === digest) page = hit;
        else {
          const converted = convert(bytes, url.href);
          if (
            converted.limited ||
            (!meta.mdSuffix && converted.tokens === 0 && !converted.markdown.trim() && emptySpaShell.test(decoder.decode(bytes)))
          )
            return new Response(res.body, { headers });
          const pageMeta = {
            title: converted.title,
            description: converted.description,
            image: converted.image,
            url: converted.canonical || url.href,
          };
          const front = Object.entries(pageMeta).map(([k, v]) => k + ': ' + yamlString(v));
          if (site.search)
            front.push(
              'agent:',
              ...Object.entries(searchMeta(url.hostname)).map(
                ([k, v]) => '  ' + k + ': ' + yamlString(v),
              ),
            );
          const body = '---\n' + front.join('\n') + '\n---\n\n' + converted.markdown + '\n';
          const htmlBytes = bytes.byteLength,
            outBytes = encoder.encode(body).length;
          const reduction = htmlBytes
            ? Math.max(0, Math.min(99, Math.round(100 * (1 - outBytes / htmlBytes))))
            : 0;
          page = {
            body,
            tokens: converted.tokens,
            htmlBytes,
            outBytes,
            reduction,
            digest,
          };
          if (cacheable && page.tokens > 0) cache.set(key, page, outBytes, 1_800_000);
        }
      }
      changed(headers);
      stripFrameworkVary(headers);
      if (mdEtag) headers.set('ETag', mdEtag);
      if (originLastModified) headers.set('Last-Modified', originLastModified);
      headers.set('Content-Type', markdownType);
      headers.set('Cache-Control', policy);
      headers.set('X-Agent-Edge', '1');
      headers.set('X-Content-Type-Options', 'nosniff');
      headers.set('X-Markdown-Reduction', page.reduction + '%');
      if (page.tokens > 0) {
        const numbers = [page.htmlBytes, page.outBytes, page.tokens, page.reduction];
        const actor = botFamily(meta.ua ?? '', meta);
        const detail = page === hit ? 'hit' : 'miss';
        emit(this.env.AGENT_TELEMETRY, url, 'markdown', actor, detail, numbers);
        if (meta.mdSuffix) {
          const requested = new URL(url);
          requested.pathname = meta.mdSuffix;
          emit(this.env.AGENT_TELEMETRY, requested, 'md_suffix', actor, detail, numbers);
        }
      }
      headers.set('x-markdown-tokens', String(page.tokens));
      void res.body?.cancel().catch(() => {});
      return new Response(page.body, { headers });
    }
    if (alreadyDecorated) {
      if (shared(headers, true) && matchesIfNoneMatch(meta.ifNoneMatch, originEtag)) {
        changed(headers);
        headers.set('ETag', originEtag!);
        if (originLastModified) headers.set('Last-Modified', originLastModified);
        void res.body?.cancel().catch(() => {});
        return new Response(null, { status: 304, headers });
      }
      if (method === 'HEAD') void res.body?.cancel().catch(() => {});
      return new Response(method === 'HEAD' ? null : res.body, { headers });
    }
    if (
      !immutable &&
      (site.search || site.webMcp || site.entityGroup || (site.markdown && site.mdSuffix))
    ) {
      const htmlEtag = derivedEtag(originEtag, 'html');
      if (shared(headers, true) && matchesIfNoneMatch(meta.ifNoneMatch, htmlEtag)) {
        changed(headers);
        headers.set('ETag', htmlEtag!);
        if (originLastModified) headers.set('Last-Modified', originLastModified);
        void res.body?.cancel().catch(() => {});
        return new Response(null, { status: 304, headers });
      }
      changed(headers);
      if (originLastModified) headers.set('Last-Modified', originLastModified);
      if (method === 'HEAD') {
        if (htmlEtag) headers.set('ETag', htmlEtag);
        void res.body?.cancel().catch(() => {});
        return new Response(null, { headers });
      }
      const decorated = decorate(new Response(res.body, { headers }), url.hostname, site, url.pathname);
      if (!htmlEtag) return decorated;
      const outHeaders = new Headers(decorated.headers);
      outHeaders.set('ETag', htmlEtag);
      return new Response(decorated.body, {
        status: decorated.status,
        statusText: decorated.statusText,
        headers: outHeaders,
      });
    }
    if (method === 'HEAD') void res.body?.cancel().catch(() => {});
    return new Response(method === 'HEAD' ? null : res.body, { headers });
  }
  async scheduled(controller: ScheduledController) {
    const { INDEXNOW_STATE } = this.env;
    if (!INDEXNOW_STATE) return;
    // One after the other: each can hold up to eleven parsed sitemaps.
    await savePages({ INDEXNOW_STATE }, controller.scheduledTime);
    const reports = await runScheduled({ INDEXNOW_STATE }, controller.scheduledTime);
    for (const { host, status, submitted, httpStatus, retryAt, endpointRetryAt } of reports)
      console[quiet.has(status) ? 'log' : 'error']('IndexNow', host, status, submitted ?? 0, httpStatus ?? '-', retryAt ?? '-', endpointRetryAt ?? '-');
  }

  async fallbackFor(reqUrl: string, accept: string | null) {
    const url = new URL(reqUrl),
      site = siteFor(url.hostname);
    if (!site) return {};
    if (site.autoLlmsTxt && url.pathname === '/llms.txt') return { auto: true };
    if (isProtected(url.pathname, site) || isWellKnown(url.pathname)) return {};
    const page = url.pathname.replace(/\/index\.md$/, '/').replace(/\.md$/, '');
    const suffix =
      site.markdown &&
      site.mdSuffix !== false &&
      url.pathname.endsWith('.md') &&
      url.pathname !== '/.md' &&
      !isProtected(page, site);
    const recover = site.search && (suffix || acceptsMarkdown(accept));
    if (!suffix) return { recover };
    url.pathname = page;
    return { canonical: url.href, recover };
  }

  async notFound(reqUrl: string, corpusText: string | null, meta: RequestMeta = {}) {
    const url = new URL(reqUrl),
      site = siteFor(url.hostname);
    if (!site?.search || isProtected(url.pathname, site)) return null;
    const ranked = await cachedRank(answerKey(url), async () => {
      const query = slugQuery(url.pathname);
      const corpus = corpusText ?? (await corpusFor(site, url));
      if (!corpus?.trim()) return null;
      const bytes = encoder.encode(corpus);
      if (bytes.length > twoMiB) return null;
      const links = rankedLinks(bytes, query, 5) || linkedOnly(corpus, query, 5);
      if (links || !site.llmsTxt) return links;
      const index = await corpusFor(site, url, true);
      return index && index !== corpus ? rankedLinks(index, query, 5) || linkedOnly(index, query, 5) : '';
    });
    // The path is attacker-controlled: keep Markdown metacharacters inert in the heading.
    const shown = url.pathname.replace(
      /[[\]()*_<>!\\]/g,
      (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase(),
    );
    const body =
      '# Page not found: ' +
      shown +
      '\n\nClosest matching pages on ' +
      url.hostname +
      ':\n\n' +
      (ranked || 'No matching pages found.') +
      '\n';
    emit(this.env.AGENT_TELEMETRY, url, 'not_found_recovery', botFamily(meta.ua ?? '', meta));
    return new Response(body, {
      status: 404,
      headers: {
        'Content-Type': markdownType,
        Vary: 'Accept',
        'X-Agent-Edge': '1',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
      },
    });
  }

  async autoLlms(reqUrl: string, homeHtml: string, sitemapXml: string | null, meta: RequestMeta = {}) {
    const url = new URL(reqUrl),
      site = siteFor(url.hostname);
    if (url.pathname !== '/llms.txt' || !site?.autoLlmsTxt) return null;
    const key = 'auto_llms:' + url.hostname;
    let body = corpusCache.get(key);
    if (!body) {
      const html = encoder.encode(homeHtml);
      if (!html.length || html.length > twoMiB) return null;
      const page = convert(html, url.origin + '/');
      const clean = (text: string) => text.replace(/\s+/g, ' ').trim();
      body = '# ' + (clean(page.title) || url.hostname) + '\n\n';
      if (page.description) body += '> ' + clean(page.description) + '\n\n';
      const paths = new Set([url.origin + '/']);
      if (sitemapXml && sitemapXml.length <= twoMiB) {
        try {
          const parsed = parseSitemap(sitemapXml, site.host, 50);
          if (!parsed.index) for (const href of parsed.entries.keys()) paths.add(href);
        } catch {
          /* A missing or invalid sitemap still leaves the homepage. */
        }
      }
      body += '## Pages\n\n';
      for (const href of paths) {
        const label = new URL(href).pathname.replace(/^\/|\/$/g, '').replace(/[-_/]/g, ' ') || 'Home';
        body +=
          '- [' +
          label.replace(/[[\]\\]/g, '\\$&') +
          '](' +
          href.replace(/\(/g, '%28').replace(/\)/g, '%29') +
          ')\n';
      }
      corpusCache.set(key, body, body, 1_800_000);
    }
    emit(this.env.AGENT_TELEMETRY, url, 'well_known', botFamily(meta.ua ?? '', meta), 'auto_llms');
    return new Response(body, {
      headers: { 'Content-Type': markdownType, 'Cache-Control': 'public, max-age=1800', 'X-Content-Type-Options': 'nosniff' },
    });
  }
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url),
      site = siteFor(url.hostname);
    if (!site) return fetch(request);
    if (url.pathname === mcpPath && site.edgeMcp) {
      const bodyText = request.method === 'POST' ? await limitedText(request, 65536) : '';
      return this.mcp(request.url, request.method, bodyText, null, requestMeta(request));
    }
    if (url.pathname === askPath && (site.ask || site.edgeMcp)) {
      const bodyText = request.method === 'POST' ? await limitedText(request, 16384) : '';
      return this.ask(
        request.url,
        request.method,
        request.headers.get('Accept'),
        bodyText,
        null,
        requestMeta(request),
      );
    }
    if (!['GET', 'HEAD'].includes(request.method)) return fetch(request);
    // The bound Wattlas client only handles deep Markdown twins on GET.
    const bridge = '/.well-known/narthex-head/';
    if (site.headBridge && url.pathname.startsWith(bridge)) {
      url.pathname = url.pathname.slice(bridge.length - 1);
      if (request.method !== 'HEAD' || !url.pathname.endsWith('.md') ||
          isProtected(url.pathname, site) || isWellKnown(url.pathname) ||
          request.headers.has('Cookie') || request.headers.has('Authorization'))
        return new Response(null, { status: 404 });
      return headOnly(await fetch(new Request(url, { redirect: 'manual' })));
    }
    if (isProtected(url.pathname, site)) return fetch(request);
    if (url.pathname === '/sitemap.xml' && site.redirectSitemap && site.sitemap && site.sitemap !== url.pathname) {
      url.pathname = site.sitemap;
      return Response.redirect(url.href, 301);
    }
    if ((site.publicOnly || url.pathname === '/index.md') &&
        (request.headers.has('Cookie') || request.headers.has('Authorization')))
      return fetch(request);
    if (request.method === 'HEAD' && (
      url.pathname === searchPath || url.pathname === '/robots.txt' || (site.autoLlmsTxt && url.pathname === '/llms.txt')
    )) return headOnly(await this.fetch(new Request(request, { method: 'GET' })));
    if (site.serveIndexNowKey && url.pathname === '/' + site.indexNowKey + '.txt')
      return new Response(request.method === 'HEAD' ? null : site.indexNowKey, {
        headers: { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' },
      });
    const known = await this.wellKnown(request.url, requestMeta(request));
    if (known) return request.method === 'HEAD' ? headOnly(known) : known;
    if (request.method === 'GET' && url.pathname === searchPath && site.search)
      return this.search(request.url, null, requestMeta(request));
    if (!url.pathname.startsWith('/.well-known/') && staticAssetExt.test(url.pathname))
      return fetch(request);
    const accept = request.headers.get('Accept');
    let upstreamReq = request;
    if (acceptsMarkdown(accept)) {
      const headers = new Headers(request.headers);
      headers.set('Accept', 'text/html,application/xhtml+xml,*/*;q=0.8');
      headers.delete('If-None-Match');
      headers.delete('If-Modified-Since');
      headers.delete('Range');
      upstreamReq = new Request(request, { headers });
    }
    let origin = await fetch(upstreamReq);
    let targetUrl = request.url;
    if (
      [301, 307, 308].includes(origin.status) &&
      !url.pathname.endsWith('/') &&
      origin.headers.has('Location')
    ) {
      let next: URL | null = null;
      try {
        next = new URL(origin.headers.get('Location')!, url);
      } catch {
        next = null;
      }
      if (
        next &&
        next.origin === url.origin &&
        next.pathname === url.pathname + '/' &&
        next.search === url.search &&
        !isProtected(next.pathname, site)
      ) {
        if (acceptsMarkdown(accept)) {
          void origin.body?.cancel().catch(() => {});
          origin = await fetch(
            new Request(next.href, { method: upstreamReq.method, headers: upstreamReq.headers, redirect: 'manual' }),
          );
          targetUrl = next.href;
        } else {
          const headers = new Headers(origin.headers);
          varied(headers);
          origin = new Response(origin.body, {
            status: origin.status,
            statusText: origin.statusText,
            headers,
          });
        }
      }
    }
    if (site.mdSuffix && site.markdown && url.pathname.endsWith('.md') && url.pathname !== '/auth.md' &&
        url.pathname !== '/.md' && !isWellKnown(url.pathname) && origin.status === 200 &&
        mime(origin) === 'text/html') {
      // SPA fallbacks can return a successful HTML shell for a nonexistent Markdown file.
      void origin.body?.cancel().catch(() => {});
      return recover404(request, new Response(null, { status: 404 }), this, fetch, () => corpusFor(site, url));
    }
    if ((request.method === 'GET' || (request.method === 'HEAD' && url.pathname.endsWith('.md'))) && origin.status === 404)
      return recover404(request, origin, this, fetch, () => corpusFor(site, url));
    const res =
      origin.status === 200 && mime(origin) === 'text/html'
        ? privateResponse(request, origin)
        : origin;
    return this.wrap(targetUrl, accept, request.method, res, requestMeta(request));
  }
}
