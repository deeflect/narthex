import { mediaWeights } from './accept';
import { isWellKnown } from '../client/agent-edge.ts';
import type { Site } from './sites';
import { convert } from './wasm/engine';

export const mcpPath = '/.well-known/mcp';
export const askPath = '/.well-known/ask';
export const askLimit = 5;

const jsonType = 'application/json; charset=utf-8';
const mdType = 'text/markdown; charset=utf-8';
const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version',
};
const baseHeaders = {
  'X-Content-Type-Options': 'nosniff',
  'X-Robots-Tag': 'noindex',
  'Cache-Control': 'no-store',
  ...corsHeaders,
};

export interface RankedHit {
  rank: number;
  name: string;
  url: string;
  description: string;
}

function unescapeMd(s: string) {
  return s.replace(/\\([\\[\]*_`<>"])/g, '$1');
}

export function parseRanked(markdown: string, origin: string): { matched: boolean; hits: RankedHit[] } {
  const matched = !markdown.includes('\nNo matching sections found.\n');
  const hits: RankedHit[] = [];
  for (const line of markdown.split('\n')) {
    const linked = /^- \[((?:\\.|[^\]\\])+)\]\(([^)]+)\)(?: — (.*))?$/.exec(line);
    if (linked) {
      const href = linked[2].startsWith('/') ? origin + linked[2] : linked[2];
      hits.push({
        rank: hits.length + 1,
        name: unescapeMd(linked[1]),
        url: href,
        description: unescapeMd(linked[3] ?? ''),
      });
      continue;
    }
    const bold = /^- \*\*((?:\\.|[^*\\])+)\*\*(?: — (.*))?$/.exec(line);
    if (bold) {
      hits.push({
        rank: hits.length + 1,
        name: unescapeMd(bold[1]),
        url: origin + '/llms.txt',
        description: unescapeMd(bold[2] ?? ''),
      });
    }
  }
  return { matched: matched && hits.length > 0, hits };
}

function prefersJson(accept: string | null, defaultJson: boolean): boolean {
  const weights = mediaWeights(accept, ['application/json', 'text/markdown', 'text/*', '*/*']);
  const jq = weights.get('application/json');
  const mq = weights.get('text/markdown');
  const fallback = weights.get('*/*') ?? 0;
  const jsonScore = jq ?? fallback;
  const mdScore = mq ?? weights.get('text/*') ?? fallback;
  if (jq === 0 && mdScore > 0) return false;
  if (mq === 0 && jsonScore > 0) return true;
  if (jsonScore === mdScore) return defaultJson;
  return jsonScore > mdScore;
}

function escapeMd(s: string) {
  return s.replace(/[[\]()*_<>!\\`]/g, '\\$&');
}

function safeMdUrl(url: string) {
  return url.replace(/[()<>\\\s]/g, (c) => encodeURIComponent(c));
}

function formatAnswerMd(query: string, matched: boolean, hits: RankedHit[], host: string): string {
  if (!matched || !hits.length) {
    return (
      `# Answer for: "${escapeMd(query)}"\n\n` +
      `No directly matching sections found on ${host}.\n` +
      (hits.length
        ? '\n## Suggested pages\n\n' +
          hits
            .map(
              (h) =>
                `- [${escapeMd(h.name)}](${safeMdUrl(h.url)})${h.description ? ' — ' + escapeMd(h.description) : ''}`,
            )
            .join('\n') +
          '\n'
        : '')
    );
  }
  const lines = hits.map(
    (h) =>
      `${h.rank}. **${escapeMd(h.name)}** — ${escapeMd(h.description || h.url)} ([Source](${safeMdUrl(h.url)}))`,
  );
  return `# Answer for: "${escapeMd(query)}"\n\n${lines.join('\n')}\n`;
}

function formatNlweb(query: string, matched: boolean, hits: RankedHit[], answer: string, latencyMs: number) {
  return {
    _meta: {
      version: '0.55',
      outcome: matched ? 'answered' : 'not_in_sources',
      latency_ms: latencyMs,
    },
    query: { text: query },
    answer: matched ? answer : 'Not covered in published site sources.',
    results: matched
      ? hits.map((h) => ({
          rank: h.rank,
          name: h.name,
          url: h.url,
          description: h.description,
        }))
      : [],
  };
}

export async function handleAsk(opts: {
  site: Site;
  url: URL;
  method: string;
  accept: string | null;
  bodyText: string | null;
  /** Ranked Markdown, or null when the corpus is unavailable. */
  rank: (query: string, limit: number) => Promise<string | null>;
  onAsk: (query: string) => void;
}): Promise<Response> {
  if (opts.method === 'OPTIONS') return new Response(null, { status: 204, headers: baseHeaders });
  if (!['GET', 'HEAD', 'POST'].includes(opts.method))
    return new Response('Method Not Allowed', {
      status: 405,
      headers: { ...baseHeaders, Allow: 'GET, HEAD, POST, OPTIONS' },
    });
  const start = Date.now();
  const isPost = opts.method === 'POST';
  let query = '';
  if (isPost) {
    if (opts.bodyText === null)
      return new Response(JSON.stringify({ error: 'Request body too large.' }), {
        status: 413,
        headers: { ...baseHeaders, 'Content-Type': jsonType },
      });
    try {
      const parsed = JSON.parse(opts.bodyText) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('object');
      const obj = parsed as { query?: { text?: string } | string; question?: string };
      const raw =
        typeof obj.query === 'string'
          ? obj.query
          : obj.query && typeof obj.query === 'object' && typeof obj.query.text === 'string'
            ? obj.query.text
            : typeof obj.question === 'string'
              ? obj.question
              : '';
      query = raw.trim();
    } catch {
      return new Response(JSON.stringify({ error: 'Invalid JSON body.' }), {
        status: 400,
        headers: { ...baseHeaders, 'Content-Type': jsonType },
      });
    }
  } else {
    query = (opts.url.searchParams.get('q') ?? opts.url.searchParams.get('query') ?? '').trim();
  }
  const wantJson = prefersJson(opts.accept, isPost);
  const headers = { ...baseHeaders, Vary: 'Accept', 'Content-Type': wantJson ? jsonType : mdType };
  if (!query) {
    const empty = wantJson
      ? JSON.stringify({ error: 'Provide a non-empty q query parameter or JSON query.text.' })
      : '# Ask ' + opts.site.host + '\n\nPass `?q=<question>` or POST `{"query":{"text":"..."}}`.\n';
    return new Response(opts.method === 'HEAD' ? null : empty, {
      status: isPost ? 400 : 200,
      headers,
    });
  }
  if (query.length > 2048) {
    const err = wantJson ? JSON.stringify({ error: 'Query exceeds 2048 characters.' }) : 'Query exceeds 2048 characters.';
    return new Response(opts.method === 'HEAD' ? null : err, { status: 400, headers });
  }
  opts.onAsk(query);
  const rankedMd = await opts.rank(query, askLimit);
  if (rankedMd === null) {
    const err = wantJson
      ? JSON.stringify({ error: 'The site corpus is temporarily unavailable.' })
      : 'The site corpus is temporarily unavailable.\n';
    return new Response(opts.method === 'HEAD' ? null : err, { status: 503, headers });
  }
  const origin = 'https://' + opts.site.host;
  const { matched, hits } = parseRanked(rankedMd, origin);
  const answerMd = formatAnswerMd(query, matched, hits, opts.site.host);
  const body = wantJson
    ? JSON.stringify(formatNlweb(query, matched, hits, answerMd, Date.now() - start))
    : answerMd;
  return new Response(opts.method === 'HEAD' ? null : body, { status: 200, headers });
}

export const mcpTools = [
  {
    name: 'search_site',
    description: 'Search this site using edge BM25 over its published Markdown index and return ranked citations.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', minLength: 1, maxLength: 2048, description: 'Keywords or natural-language question.' },
        limit: { type: 'integer', minimum: 1, maximum: 10, description: 'Maximum results to return (default 5).' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'read_page',
    description: 'Fetch a public page on this site and return it as clean GitHub-Flavored Markdown with token count.',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          minLength: 1,
          maxLength: 512,
          description: 'Site-relative path (for example /docs) or canonical HTTPS URL on this host.',
        },
      },
      required: ['path'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'send_feedback',
    description: 'Report missing documentation, broken links, or agent friction to the site owner.',
    inputSchema: {
      type: 'object',
      properties: {
        message: { type: 'string', minLength: 1, maxLength: 500, description: 'Short description of the gap or issue.' },
        path: { type: 'string', maxLength: 240, description: 'Optional page path where the issue occurred.' },
      },
      required: ['message'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
] as const;

interface JsonRpcReq {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

function rpcJson(payload: unknown, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { ...baseHeaders, 'Content-Type': jsonType },
  });
}

export async function handleMcp(opts: {
  site: Site;
  method: string;
  bodyText: string | null;
  isProtected: (pathname: string) => boolean;
  sameSite: (hostname: string) => boolean;
  /** Ranked Markdown, or null when the corpus is unavailable. */
  rank: (query: string, limit: number) => Promise<string | null>;
  fetchHtml: (target: URL) => Promise<{ url: string; bytes: Uint8Array } | { error: string }>;
  onTool: (tool: string, detail?: string) => void;
  onFeedback: (message: string, path?: string) => void;
}): Promise<Response> {
  if (opts.method === 'OPTIONS') return new Response(null, { status: 204, headers: baseHeaders });
  if (opts.method !== 'POST')
    return new Response(opts.method === 'HEAD' ? null : 'Method Not Allowed', {
      status: 405,
      headers: { ...baseHeaders, Allow: 'POST, OPTIONS' },
    });
  if (opts.bodyText === null)
    return rpcJson({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Request body exceeds 64 KiB.' } }, 413);
  let req: JsonRpcReq;
  try {
    req = JSON.parse(opts.bodyText) as JsonRpcReq;
  } catch {
    return rpcJson({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400);
  }
  if (
    !req ||
    typeof req !== 'object' ||
    Array.isArray(req) ||
    req.jsonrpc !== '2.0' ||
    typeof req.method !== 'string' ||
    !req.method
  )
    return rpcJson({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } }, 400);

  const method = req.method;
  if (!('id' in req)) return new Response(null, { status: 202, headers: baseHeaders });
  const id = req.id;
  if (id !== null && typeof id !== 'string' && typeof id !== 'number')
    return rpcJson({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request id' } }, 400);

  if (method === 'initialize') {
    return rpcJson({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2025-06-18',
        serverInfo: { name: opts.site.name ?? opts.site.host, version: '1.0.0' },
        capabilities: { tools: { listChanged: false } },
      },
    });
  }
  if (method === 'ping') return rpcJson({ jsonrpc: '2.0', id, result: {} });
  if (method === 'tools/list') return rpcJson({ jsonrpc: '2.0', id, result: { tools: mcpTools } });

  if (method === 'tools/call') {
    if (req.params !== undefined && (!req.params || typeof req.params !== 'object' || Array.isArray(req.params)))
      return rpcJson({ jsonrpc: '2.0', id, error: { code: -32602, message: 'params must be an object.' } });
    const params = req.params ?? {};
    const tool = typeof params.name === 'string' ? params.name : '';
    if (
      params.arguments !== undefined &&
      (!params.arguments || typeof params.arguments !== 'object' || Array.isArray(params.arguments))
    )
      return rpcJson({ jsonrpc: '2.0', id, error: { code: -32602, message: 'arguments must be an object.' } });
    const args = (params.arguments ?? {}) as Record<string, unknown>;

    if (tool === 'search_site') {
      const query = typeof args.query === 'string' ? args.query.trim() : '';
      if (!query || query.length > 2048)
        return rpcJson({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: 'query must be 1 to 2048 characters.' }], isError: true },
        });
      const rawLimit = typeof args.limit === 'number' && Number.isInteger(args.limit) ? args.limit : 5;
      const limit = Math.max(1, Math.min(10, rawLimit));
      opts.onTool('search_site', query);
      const text = await opts.rank(query, limit);
      if (text === null)
        return rpcJson({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: 'The site corpus is temporarily unavailable.' }], isError: true },
        });
      const parsed = parseRanked(text, 'https://' + opts.site.host);
      return rpcJson({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text }],
          structuredContent: { query, matched: parsed.matched, results: parsed.matched ? parsed.hits : [] },
        },
      });
    }

    if (tool === 'read_page') {
      const rawPath = typeof args.path === 'string' ? args.path.trim() : '';
      if (!rawPath || rawPath.length > 512)
        return rpcJson({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: 'path must be 1 to 512 characters.' }], isError: true },
        });
      const origin = 'https://' + opts.site.host;
      let target: URL;
      try {
        target = /^https?:\/\//i.test(rawPath)
          ? new URL(rawPath)
          : new URL(rawPath.startsWith('/') ? rawPath : '/' + rawPath, origin);
      } catch {
        return rpcJson({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: 'Invalid URL or path.' }], isError: true },
        });
      }
      if (
        target.protocol !== 'https:' ||
        target.port ||
        target.username ||
        target.password ||
        !opts.sameSite(target.hostname) ||
        target.pathname.startsWith('//') ||
        opts.isProtected(target.pathname) ||
        isWellKnown(target.pathname)
      ) {
        return rpcJson({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: 'Path must point to a public page on ' + opts.site.host + '.' }], isError: true },
        });
      }
      opts.onTool('read_page', target.pathname);
      const fetched = await opts.fetchHtml(target);
      if ('error' in fetched) {
        return rpcJson({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: fetched.error }], isError: true },
        });
      }
      const page = convert(fetched.bytes, fetched.url);
      if (page.limited) {
        return rpcJson({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: 'Page exceeds Markdown conversion limits.' }], isError: true },
        });
      }
      const out = `# ${page.title || fetched.url}\n\n${page.markdown}\n`;
      return rpcJson({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: out }],
          structuredContent: {
            url: page.canonical || fetched.url,
            title: page.title,
            description: page.description,
            tokens: page.tokens,
          },
        },
      });
    }

    if (tool === 'send_feedback') {
      const message = typeof args.message === 'string' ? args.message.trim() : '';
      const path = typeof args.path === 'string' ? args.path.trim().slice(0, 240) : undefined;
      if (!message || message.length > 500)
        return rpcJson({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: 'message must be 1 to 500 characters.' }], isError: true },
        });
      opts.onTool('send_feedback');
      opts.onFeedback(message, path);
      return rpcJson({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: 'Feedback recorded.' }] },
      });
    }

    return rpcJson({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Unknown tool: ' + tool } });
  }

  return rpcJson({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found: ' + method } });
}
