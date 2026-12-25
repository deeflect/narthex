const decoder = new TextDecoder();
const staticAssetExt =
  /\.(?:js|mjs|cjs|css|map|png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|otf|eot|mp4|webm|mp3|wav|ogg|pdf|zip|gz|br|wasm|glb|gltf|json|xml|rss|atom|webmanifest|ics)$/i;
const nonPage404Ext =
  /\.(?:php|env|bak|sql|yml|yaml|toml|ini|log|txt|xml|json|js|mjs|cjs|css|map|png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|otf|eot|mp4|webm|mp3|wav|ogg|pdf|zip|gz|br|wasm|glb|gltf|webmanifest|ics)$/i;
const protectedSegment = /^(?:api|admin|auth|account|app)(?:\.md)?$/i;
// Origins may fold case, merge slashes, read \ as /, decode %XX or resolve dot segments, so match the path they would route.
export function routed(pathname: string) {
  // Decode ASCII escapes one by one: a malformed %XX elsewhere must not hide a %61pi prefix.
  const decoded = pathname.replace(/%([0-7][0-9a-f])/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
  const stack: string[] = [];
  for (const seg of decoded.split(/[/\\]+/)) {
    if (seg === '..') stack.pop();
    else if (seg && seg !== '.') stack.push(seg);
  }
  return stack;
}
export function isProtectedPath(pathname: string) {
  return protectedSegment.test(routed(pathname)[0] ?? '');
}
export function isWellKnown(pathname: string) {
  return routed(pathname)[0]?.toLowerCase() === '.well-known';
}
export function noTransform(res: Response) {
  return /(?:^|,)\s*no-transform\s*(?:,|$)/i.test(res.headers.get('Cache-Control') ?? '');
}
// RFC 9110 lists can contain quoted strings with commas and escaped quotes.
function split(value: string, separator: string): string[] {
  const parts = [];
  let start = 0,
    quoted = false;
  for (let i = 0; i < value.length; i++) {
    const c = value[i];
    if (quoted && c === '\\') i++;
    else if (c === '"') quoted = !quoted;
    else if (!quoted && c === separator) {
      parts.push(value.slice(start, i));
      start = i + 1;
    }
  }
  if (!quoted) parts.push(value.slice(start));
  return parts;
}
const token = /^[!#$%&'*+\-.^_\x60|~0-9A-Za-z]+$/;
const quotedValue = /^"(?:[\t !#-\[\]-~\x80-\xff]|\\[\t !-~\x80-\xff])*"$/;
function quality(params: string[]): number | undefined {
  let weight: number | undefined;
  for (const param of params) {
    if (!param.trim()) continue;
    const match = /^([^\s=]+)=(.+)$/.exec(param.trim());
    if (!match || !token.test(match[1])) return undefined;
    const [, name, val] = match;
    if (name.toLowerCase() === 'q') {
      if (weight !== undefined || !/^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.test(val)) return undefined;
      weight = Number(val);
    } else if (!token.test(val) && !quotedValue.test(val)) return undefined;
  }
  return weight ?? 1;
}

export function mediaWeights(value: string | null, targets: readonly string[]): Map<string, number> {
  const weights = new Map<string, number>();
  if (!value) return weights;
  const set = new Set(targets);
  for (const range of split(value, ',')) {
    const [media, ...params] = split(range, ';');
    const type = media?.trim().toLowerCase();
    if (!type || !set.has(type)) continue;
    const q = quality(params);
    if (q !== undefined) weights.set(type, Math.max(weights.get(type) ?? 0, q));
  }
  return weights;
}

export function acceptsMarkdown(value: string | null): boolean {
  if (!value) return false;
  const weights = mediaWeights(value, ['text/markdown', 'text/html', 'text/*', '*/*']);
  const markdown = weights.get('text/markdown') ?? 0;
  const html = weights.get('text/html') ?? weights.get('text/*') ?? weights.get('*/*') ?? 0;
  return markdown > 0 && markdown >= html;
}
function withVaryAccept(res: Response) {
  const vary = (res.headers.get('Vary') ?? '')
    .toLowerCase()
    .split(',')
    .map((v) => v.trim());
  if (vary.includes('*') || vary.includes('accept')) return res;
  const copy = new Response(res.body, res);
  copy.headers.append('Vary', 'Accept');
  return copy;
}
// Use a clone for conversions so oversized or unsupported pages can pass through intact.
export async function limitedBytes(res: Request | Response, maxBytes = 2 * 1024 * 1024) {
  if (Number(res.headers.get('Content-Length')) > maxBytes) {
    void res.body?.cancel().catch(() => {});
    return null;
  }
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
export async function limitedText(res: Request | Response, maxBytes?: number) {
  const bytes = await limitedBytes(res, maxBytes);
  return bytes && decoder.decode(bytes);
}

export interface RequestMeta {
  ua?: string | null;
  referer?: string | null;
  ifNoneMatch?: string | null;
  mdSuffix?: string;
  sigAgent?: string | null;
  verifiedBot?: string | null;
}
export interface AgentEdgeBinding {
  isProtected?(url: string): Promise<boolean> | boolean;
  /** Files to read the corpus from, best first. Empty when the answer to this URL is already cached. */
  corpusPaths?(url: string): Promise<readonly string[]> | readonly string[];
  wellKnown(url: string, meta?: RequestMeta): Promise<Response | null>;
  search(url: string, corpus: string | null, meta?: RequestMeta): Promise<Response>;
  ask?(
    url: string,
    method: string,
    accept: string | null,
    bodyText: string | null,
    corpus: string | null,
    meta?: RequestMeta,
  ): Promise<Response>;
  mcp?(
    url: string,
    method: string,
    bodyText: string | null,
    corpus: string | null,
    meta?: RequestMeta,
    pageHtml?: { url: string; html: string } | null,
  ): Promise<Response>;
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
  const cf = (req as Request & { cf?: { verifiedBotCategory?: string } }).cf;
  return {
    ua: req.headers.get('User-Agent'),
    referer: req.headers.get('Referer'),
    ifNoneMatch: req.headers.get('If-None-Match'),
    sigAgent: req.headers.get('Signature-Agent'),
    verifiedBot: cf?.verifiedBotCategory || null,
  };
}
export function privateResponse(req: Request, res: Response) {
  if (!res.headers.has('Set-Cookie') && !req.headers.has('Authorization') && !req.headers.has('Cookie')) return res;
  const copy = new Response(res.body, res);
  copy.headers.set('Cache-Control', 'private, no-store');
  return copy;
}

// A service binding cannot tell whether an older Worker has a method until the call fails.
async function optional<T>(call: () => Promise<T> | T | undefined) {
  try {
    return await call();
  } catch {
    return undefined;
  }
}
async function isPrivate(edge: AgentEdgeBinding, url: URL) {
  return (
    isProtectedPath(url.pathname) ||
    isWellKnown(url.pathname) ||
    (await optional(() => edge.isProtected?.(url.href))) === true
  );
}
async function publicText(handler: Handler, url: URL, path: string, type: RegExp, transform = false) {
  try {
    const target = new URL(path, url);
    // A path like //host/x resolves to another origin.
    if (target.origin !== url.origin) return null;
    const res = await handler(new Request(target, { redirect: 'manual' }));
    if (res.status === 200 && type.test(res.headers.get('Content-Type') ?? '') && !(transform && noTransform(res)))
      return await limitedText(res);
    void res.body?.cancel().catch(() => {});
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
  const isMd =
    url.pathname.endsWith('.md') &&
    url.pathname !== '/auth.md' &&
    url.pathname !== '/.md' &&
    !isWellKnown(url.pathname);
  const wantsMd = /text\/markdown/i.test(request.headers.get('Accept') ?? '');
  if (url.pathname !== '/llms.txt' && !isMd && (!wantsMd || nonPage404Ext.test(url.pathname))) {
    return original;
  }
  const meta = requestMeta(request);
  const plan = await edge.fallbackFor(url.href, request.headers.get('Accept'));
  if (plan.auto) {
    const cached = await edge.autoLlms(url.href, '', null, meta);
    if (cached) {
      void original.body?.cancel().catch(() => {});
      return cached;
    }
    const [home, sitemap] = await Promise.all([
      publicText(publicSource, url, '/', /^text\/html\b/i),
      publicText(publicSource, url, '/sitemap.xml', /^(?:text|application)\/xml\b/i),
    ]);
    const synth = home ? await edge.autoLlms(url.href, home, sitemap, meta) : null;
    if (synth) {
      void original.body?.cancel().catch(() => {});
      return synth;
    }
    return original;
  }
  let res = original;
  if (plan.canonical) {
    void original.body?.cancel().catch(() => {});
    const headers = new Headers(request.headers);
    headers.set('Accept', 'text/html');
    headers.delete('If-None-Match');
    headers.delete('If-Modified-Since');
    headers.delete('Range');
    let method = request.method === 'HEAD' ? 'HEAD' : 'GET';
    let canonical = new URL(plan.canonical);
    for (let hops = 0; ; hops++) {
      res = await next(new Request(canonical, { method, headers, redirect: 'manual' }));
      if (method === 'HEAD' && (res.status === 405 || res.status === 501)) {
        void res.body?.cancel().catch(() => {});
        method = 'GET';
        res = await next(new Request(canonical, { method, headers, redirect: 'manual' }));
      }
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
      void res.body?.cancel().catch(() => {});
      // The visitor's credentials go along, so never fetch a page the site keeps private.
      if (await isPrivate(edge, target)) {
        res = new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store' } });
        break;
      }
      canonical = target;
    }
    if (res.status !== 404) {
      const wrapped = await edge.wrap(canonical.href, 'text/markdown', request.method, privateResponse(request, res), {
        ...meta,
        mdSuffix: url.pathname,
      });
      if (!(plan.recover && wrapped.status === 200 && wrapped.headers.get('x-markdown-tokens') === '0'))
        return wrapped;
      res = wrapped;
    }
  }
  if (plan.recover) {
    const recovered = await edge.notFound(url.href, await corpus(), meta);
    if (recovered) {
      void res.body?.cancel().catch(() => {});
      return request.method === 'HEAD' ? headOnly(recovered) : recovered;
    }
  }
  return request.method === 'HEAD' ? headOnly(res) : res;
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
  if (!edge) return next(request);
  const url = new URL(request.url);
  const meta = requestMeta(request);
  const corpus = async () => {
    const handler = env.ASSETS ? env.ASSETS.fetch.bind(env.ASSETS) : next;
    const paths = await optional(() => edge.corpusPaths?.(url.href));
    // The answer is cached. If another isolate gets the call, null makes the Worker load the corpus itself.
    if (paths && !paths.length) return null;
    for (const path of opts.corpusPaths ?? paths ?? ['/llms-full.txt', '/llms.txt']) {
      const text = await publicText(handler, url, path, /^text\/(?:plain|markdown|x-markdown)(?:;|$)/i);
      if (text?.trim() && !/^\s*(?:<!doctype html|<html\b)/i.test(text)) return text;
    }
    return '';
  };
  if (url.pathname === '/.well-known/mcp' && edge.mcp) {
    if (request.method === 'POST' && request.bodyUsed) return next(request);
    const bodyText = request.method === 'POST' ? await limitedText(request.clone(), 65536) : '';
    let needsCorpus = false;
    let pageHtml: { url: string; html: string } | null = null;
    if (request.method === 'POST' && bodyText) {
      try {
        const rpc = JSON.parse(bodyText) as { method?: string; params?: { name?: string; arguments?: { path?: string } } };
        if (rpc?.method === 'tools/call' && rpc.params?.name === 'search_site') needsCorpus = true;
        if (rpc?.method === 'tools/call' && rpc.params?.name === 'read_page' && typeof rpc.params.arguments?.path === 'string') {
          const raw = rpc.params.arguments.path.trim();
          const target = /^https?:\/\//i.test(raw)
            ? new URL(raw)
            : new URL(raw.startsWith('/') ? raw : '/' + raw, url.origin);
          if (
            target.origin === url.origin &&
            !target.username &&
            !target.password &&
            !target.pathname.startsWith('//') &&
            !(await isPrivate(edge, target))
          ) {
            const localHandler: Handler = env.ASSETS
              ? async (r) => {
                  const res = await next(r);
                  if (res.status !== 404) return res;
                  void res.body?.cancel().catch(() => {});
                  return env.ASSETS!.fetch(r);
                }
              : next;
            const html = await publicText(localHandler, url, target.href, /^text\/html\b/i, true);
            if (html !== null) pageHtml = { url: target.href, html };
          }
        }
      } catch {
        /* Invalid JSON is handled by edge.mcp. */
      }
    }
    const res = await edge.mcp(url.href, request.method, bodyText, needsCorpus ? await corpus() : null, meta, pageHtml);
    if (res.status !== 404) {
      void request.body?.cancel().catch(() => {});
      return res;
    }
  }
  if (url.pathname === '/.well-known/ask' && edge.ask) {
    if (request.method === 'POST' && request.bodyUsed) return next(request);
    const bodyText = request.method === 'POST' ? await limitedText(request.clone(), 16384) : '';
    const hasQuery = request.method === 'POST' || Boolean(url.searchParams.get('q')?.trim() || url.searchParams.get('query')?.trim());
    const res = await edge.ask(
      url.href,
      request.method,
      request.headers.get('Accept'),
      bodyText,
      hasQuery ? await corpus() : null,
      meta,
    );
    if (res.status !== 404) {
      void request.body?.cancel().catch(() => {});
      return res;
    }
  }
  if (!['GET', 'HEAD'].includes(request.method)) return next(request);
  if (request.method === 'HEAD' && (
    url.pathname === '/.well-known/search' || url.pathname === '/llms.txt' || url.pathname === '/robots.txt'
  )) {
    const get = new Request(request, { method: 'GET' });
    return headOnly(await withAgentEdge(get, env, next, opts));
  }
  if (!url.pathname.startsWith('/.well-known/') && staticAssetExt.test(url.pathname))
    return next(request);
  if (url.pathname === '/agents.md' || url.pathname === '/mcp/server-card') {
    const known = await edge.wellKnown(url.href, meta);
    if (known) return request.method === 'HEAD' ? headOnly(known) : known;
  }
  if (url.pathname.startsWith('/.well-known/')) {
    const known = await edge.wellKnown(url.href, meta);
    if (known) return request.method === 'HEAD' ? headOnly(known) : known;
    if (url.pathname === '/.well-known/search' && request.method === 'GET') {
      const text = url.searchParams.get('q')?.trim() ? await corpus() : '';
      const result = await edge.search(url.href, text, meta);
      if (result.status !== 404) return result;
    }
  }
  let res = await next(request);
  let targetUrl = url.href;
  const accept = request.headers.get('Accept');
  if (
    [301, 307, 308].includes(res.status) &&
    !url.pathname.endsWith('/') &&
    res.headers.has('Location')
  ) {
    let nextUrl: URL | null = null;
    try {
      nextUrl = new URL(res.headers.get('Location')!, url);
    } catch {
      nextUrl = null;
    }
    if (
      nextUrl &&
      nextUrl.origin === url.origin &&
      nextUrl.pathname === url.pathname + '/' &&
      nextUrl.search === url.search &&
      !(await isPrivate(edge, nextUrl))
    ) {
      if (acceptsMarkdown(accept)) {
        void res.body?.cancel().catch(() => {});
        const headers = new Headers(request.headers);
        headers.set('Accept', 'text/html,application/xhtml+xml,*/*;q=0.8');
        headers.delete('If-None-Match');
        headers.delete('If-Modified-Since');
        headers.delete('Range');
        res = await next(new Request(nextUrl.href, { method: request.method, headers, redirect: 'manual' }));
        targetUrl = nextUrl.href;
      } else {
        res = withVaryAccept(res);
      }
    }
  }
  if ((request.method === 'GET' || (request.method === 'HEAD' && url.pathname.endsWith('.md'))) && res.status === 404) {
    if (
      env.ASSETS &&
      (url.pathname === '/llms.txt' ||
        (url.pathname.endsWith('.md') &&
          url.pathname !== '/auth.md' &&
          url.pathname !== '/.md' &&
          !isWellKnown(url.pathname)))
    ) {
      const asset = await env.ASSETS.fetch(request);
      if (
        asset.status !== 404 &&
        !(asset.ok && /^text\/html\b/i.test(asset.headers.get('Content-Type') ?? ''))
      ) {
        void res.body?.cancel().catch(() => {});
        return request.method === 'HEAD' ? headOnly(asset) : asset;
      }
      void asset.body?.cancel().catch(() => {});
    }
    const fetchFallback: Handler = env.ASSETS
      ? async (req) => {
          const origin = await next(req);
          if (origin.status !== 404) return origin;
          void origin.body?.cancel().catch(() => {});
          return env.ASSETS!.fetch(req);
        }
      : next;
    return recover404(request, res, edge, next, corpus, fetchFallback);
  }
  const type = res.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase();
  if (
    res.status !== 200 ||
    (type !== 'text/html' && !(type === 'text/plain' && url.pathname === '/robots.txt'))
  )
    return request.method === 'HEAD' ? headOnly(res) : res;
  return edge.wrap(
    targetUrl,
    accept,
    request.method,
    privateResponse(request, res),
    meta,
  );
}
