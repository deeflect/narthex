const decoder = new TextDecoder();
// Use a clone for conversions so oversized or unsupported pages can pass through intact.
export async function limitedBytes(res: Response, maxBytes = 2 * 1024 * 1024) {
  if (Number(res.headers.get('Content-Length')) > maxBytes) return null;
  const reader = res.body?.getReader();
  if (!reader) return new Uint8Array(0);
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > maxBytes) {
        void reader.cancel().catch(() => {});
        return null;
      }
      parts.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  return bytes;
}
export async function limitedText(res: Response, maxBytes?: number) {
  const bytes = await limitedBytes(res, maxBytes);
  return bytes && decoder.decode(bytes);
}

export interface RequestMeta {
  ua?: string | null;
  referer?: string | null;
  ifNoneMatch?: string | null;
  mdSuffix?: string;
}
export interface AgentEdgeBinding {
  wellKnown(url: string, meta?: RequestMeta): Promise<Response | null>;
  search(url: string, corpus: string | null, meta?: RequestMeta): Promise<Response>;
  wrap(
    url: string,
    accept: string | null,
    method: string,
    response: Response,
    meta?: RequestMeta,
  ): Promise<Response>;
  fallbackFor(
    url: string,
    accept: string | null,
  ): Promise<{ canonical?: string; recover?: boolean; auto?: boolean }>;
  notFound(url: string, corpus: string | null, meta?: RequestMeta): Promise<Response | null>;
  autoLlms(
    url: string,
    homeHtml: string,
    sitemapXml: string | null,
    meta?: RequestMeta,
  ): Promise<Response | null>;
}
interface SiteEnv {
  AGENT_EDGE?: AgentEdgeBinding;
  ASSETS?: { fetch(request: Request): Promise<Response> };
}
type Handler = (request: Request) => Promise<Response>;
export function requestMeta(req: Request) {
  return {
    ua: req.headers.get('User-Agent'),
    referer: req.headers.get('Referer'),
    ifNoneMatch: req.headers.get('If-None-Match'),
  };
}
export function privateResponse(req: Request, res: Response) {
  if (!res.headers.has('Set-Cookie') && !req.headers.has('Authorization') && !req.headers.has('Cookie')) return res;
  const copy = new Response(res.body, res);
  copy.headers.set('Cache-Control', 'private, no-store');
  return copy;
}

async function publicText(handler: Handler, url: URL, path: string, type: RegExp) {
  try {
    const res = await handler(new Request(new URL(path, url), { redirect: 'manual' }));
    if (res.status === 200 && type.test(res.headers.get('Content-Type') ?? ''))
      return await limitedText(res);
  } catch {
    /* Missing optional source. */
  }
  return null;
}

// Also used by zone routes. Only called after the actual requested resource returned 404.
export async function recover404(
  request: Request,
  original: Response,
  edge: AgentEdgeBinding,
  next: Handler,
  corpus: () => Promise<string | null>,
  publicSource: Handler = next,
) {
  const url = new URL(request.url);
  const meta = requestMeta(request);
  const plan = await edge.fallbackFor(url.href, request.headers.get('Accept'));
  if (plan.auto) {
    const cached = await edge.autoLlms(url.href, '', null, meta);
    if (cached) return cached;
    const [home, sitemap] = await Promise.all([
      publicText(publicSource, url, '/', /^text\/html\b/i),
      publicText(publicSource, url, '/sitemap.xml', /^(?:text|application)\/xml\b/i),
    ]);
    return home ? ((await edge.autoLlms(url.href, home, sitemap, meta)) ?? original) : original;
  }
  let res = original;
  if (plan.canonical) {
    const headers = new Headers(request.headers);
    headers.set('Accept', 'text/html');
    let canonical = new URL(plan.canonical);
    for (let hops = 0; ; hops++) {
      res = await next(new Request(canonical, { headers, redirect: 'manual' }));
      if (hops === 3 || ![301, 302, 303, 307, 308].includes(res.status)) break;
      const location = res.headers.get('Location');
      if (!location) break;
      let target: URL;
      try {
        target = new URL(location, canonical);
      } catch {
        break;
      }
      if (target.origin !== url.origin || target.username || target.password) break;
      void res.body?.cancel();
      canonical = target;
    }
    if (res.status !== 404)
      return edge.wrap(canonical.href, 'text/markdown', 'GET', privateResponse(request, res), {
        ...meta,
        mdSuffix: url.pathname,
      });
  }
  if (plan.recover) return (await edge.notFound(url.href, await corpus(), meta)) ?? res;
  return res;
}

export function headOnly(res: Response) {
  void res.body?.cancel().catch(() => {});
  return new Response(null, res);
}

export async function withAgentEdge(
  request: Request,
  env: SiteEnv,
  next: Handler,
  opts: { corpusPaths?: readonly string[] } = {},
): Promise<Response> {
  const edge = env.AGENT_EDGE;
  if (!edge || !['GET', 'HEAD'].includes(request.method)) return next(request);
  const url = new URL(request.url);
  if (request.method === 'HEAD' && (
    url.pathname.endsWith('.md') || url.pathname === '/.well-known/search' || url.pathname === '/llms.txt'
  )) {
    const get = new Request(request, { method: 'GET' });
    return headOnly(await withAgentEdge(get, env, next, opts));
  }
  const meta = requestMeta(request);
  const corpus = async () => {
    const handler = env.ASSETS ? env.ASSETS.fetch.bind(env.ASSETS) : next;
    for (const path of opts.corpusPaths ?? ['/llms-full.txt', '/llms.txt']) {
      const text = await publicText(handler, url, path, /^text\/(?:plain|markdown|x-markdown)(?:;|$)/i);
      if (text?.trim() && !/^\s*(?:<!doctype html|<html\b)/i.test(text)) return text;
    }
    return '';
  };
  if (url.pathname.startsWith('/.well-known/')) {
    const known = await edge.wellKnown(url.href, meta);
    if (known) return request.method === 'HEAD' ? new Response(null, known) : known;
    if (url.pathname === '/.well-known/search' && request.method === 'GET') {
      const text = url.searchParams.get('q')?.trim() ? await corpus() : '';
      const result = await edge.search(url.href, text, meta);
      if (result.status !== 404) return result;
    }
  }
  const res = await next(request);
  if (request.method === 'GET' && res.status === 404) {
    if (
      env.ASSETS &&
      (url.pathname === '/llms.txt' ||
        (url.pathname.endsWith('.md') &&
          url.pathname !== '/auth.md' &&
          !url.pathname.startsWith('/.well-known/')))
    ) {
      const asset = await env.ASSETS.fetch(request);
      if (
        asset.status !== 404 &&
        !(asset.ok && /^text\/html\b/i.test(asset.headers.get('Content-Type') ?? ''))
      )
        return asset;
    }
    const fetchFallback: Handler = env.ASSETS
      ? async (req) => {
          const origin = await next(req);
          return origin.status === 404 ? env.ASSETS!.fetch(req) : origin;
        }
      : next;
    return recover404(request, res, edge, next, corpus, fetchFallback);
  }
  const type = res.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase();
  if (
    res.status !== 200 ||
    (type !== 'text/html' && !(type === 'text/plain' && url.pathname === '/robots.txt'))
  )
    return res;
  return edge.wrap(
    url.href,
    request.headers.get('Accept'),
    request.method,
    privateResponse(request, res),
    meta,
  );
}
