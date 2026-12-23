import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { Miniflare } from 'miniflare';
import { withAgentEdge } from '../client/agent-edge.js';

const base = 'https://example.com',
  minimal = 'https://minimal.example.com',
  md = 'text/markdown';
let dir;
let mf, rpc;

before(async () => {
  mkdirSync('.local', { recursive: true });
  dir = mkdtempSync(resolve('.local/test-bundle-'));
  execFileSync(
    resolve('node_modules/.bin/wrangler'),
    ['deploy', '--dry-run', '--config', 'wrangler.example.jsonc', '--outdir', dir],
    {
      env: {
        ...process.env,
        WRANGLER_SEND_METRICS: 'false',
        WRANGLER_LOG_PATH: resolve('.local/logs'),
        XDG_CONFIG_HOME: resolve('.local/config'),
      },
      stdio: 'pipe',
    },
  );
  const modules = Object.fromEntries(
    readdirSync(dir)
      .filter((f) => /\.(js|wasm|txt)$/.test(f))
      .map((f) => [
        f,
        {
          type: f.endsWith('.wasm') ? 'wasm' : f.endsWith('.txt') ? 'text' : 'esm',
          contents: readFileSync(resolve(dir, f)),
        },
      ]),
  );
  modules['instrumented.js'] = {
    type: 'esm',
    contents: `
    import Edge from './index.js';
    const points = [];
    export default class extends Edge {
      constructor(ctx, env) { super(ctx, { ...env, AGENT_TELEMETRY: { writeDataPoint(p) { points.push(p); } } }); }
      async events() { return points.splice(0); }
    }`,
  };
  const rpcClean = `export default { async fetch(req, env) {
    const args = await req.json();
    if (args.op === 'events') return Response.json(await env.EDGE.events());
    if (args.op === 'fallbackFor') return Response.json(await env.EDGE.fallbackFor(args.url, args.accept ?? null));
    if (args.op === 'notFound') return (await env.EDGE.notFound(args.url,args.corpus)) ?? new Response(null,{status:204});
    if (args.op === 'autoLlms') return (await env.EDGE.autoLlms(args.url,args.home,args.xml)) ?? new Response(null,{status:204});
    if (args.op === 'wellKnown') return (await env.EDGE.wellKnown(args.url)) ?? new Response(null,{status:404});
    if (args.op === 'search') return env.EDGE.search(args.url,args.corpus);
    return env.EDGE.wrap(args.url,args.accept,args.method,new Response(args.body,args.init),args.meta);
  }};`;
  mf = new Miniflare({
    cf: false,
    enableDevRegistry: false,
    resourcePersistencePath: resolve('.local/miniflare'),
    workers: [
      {
        config: {
          name: 'rpc-client',
          compatibilityDate: '2026-12-01',
          manifest: {
            mainModule: 'client.js',
            modules: { 'client.js': { type: 'esm', contents: rpcClean } },
          },
          env: { EDGE: { type: 'worker', worker: 'agent-edge' } },
        },
      },
      {
        config: {
          name: 'agent-edge',
          compatibilityDate: '2026-12-01',
          manifest: { mainModule: 'instrumented.js', modulesRoot: dir, modules },
        },
        dev: {
          outboundService: {
            type: 'fetcher',
            // An origin that honours Range, so a forwarded Range header would truncate the page.
            handler: (req) => {
              const p = new URL(req.url).pathname;
              if (p === '/llms.txt')
                return new Response('- [Apples](/fruit): Orchard', { headers: { 'Content-Type': 'text/plain' } });
              if (p.endsWith('.md')) return new Response(null, { status: 404 });
              return req.headers.has('Range')
                ? new Response('<html', { status: 206, headers: { 'Content-Type': 'text/html' } })
                : new Response('<html><body><h1>Whole page</h1></body></html>', {
                    headers: { 'Content-Type': 'text/html' },
                  });
            },
          },
        },
      },
    ],
  });
  const worker = await mf.getWorker('rpc-client');
  rpc = (body) => worker.fetch('http://client/', { method: 'POST', body: JSON.stringify(body) });
});

after(async () => {
  await mf?.dispose();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const wrap = ({
  url = base + '/',
  accept = md,
  method = 'GET',
  body = '<html><head><title>Example</title></head><body><main><h1>Example</h1><p>Edge markdown.</p></main></body></html>',
  headers = { 'Content-Type': 'text/html; charset=utf-8' },
  status = 200,
  meta,
} = {}) => rpc({ op: 'wrap', url, accept, method, body, init: { status, headers }, meta });

test('negotiates Markdown with frontmatter, token count, Content-Signal, and Vary', async () => {
  const res = await wrap();
  assert.equal(res.status, 200);
  assert.match(res.headers.get('Content-Type') ?? '', /^text\/markdown/);
  assert.match(res.headers.get('Vary') ?? '', /Accept/);
  assert.match(res.headers.get('Content-Signal') ?? '', /ai-input=yes/);
  assert.ok(Number(res.headers.get('x-markdown-tokens')) > 0);
  const text = await res.text();
  assert.match(text, /^---\n/);
  assert.match(text, /# Example/);
  assert.match(text, /Edge markdown\./);
});

test('preserves HTML for browsers and emits alternate Markdown link + entity graph', async () => {
  const res = await wrap({ accept: 'text/html,*/*;q=0.8' });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('Content-Type') ?? '', /^text\/html/);
  const html = await res.text();
  assert.match(html, /rel="alternate" type="text\/markdown"/);
  assert.match(html, /data-agent-edge="entity"/);
  assert.match(html, /https:\/\/example\.com\/#org/);
});

test('returns 304 Not Modified on matching derived weak ETag', async () => {
  const first = await wrap({ headers: { 'Content-Type': 'text/html', ETag: '"v1"' } });
  const etag = first.headers.get('ETag');
  assert.ok(etag);
  const second = await wrap({
    headers: { 'Content-Type': 'text/html', ETag: '"v1"' },
    meta: { ifNoneMatch: etag },
  });
  assert.equal(second.status, 304);
  assert.match(second.headers.get('Content-Type'), /^text\/markdown/);
});

test('serves BM25 search over site corpus and 404 recovery suggestions', async () => {
  const corpus = '- [Quick start](/docs): Deploy Narthex with cf deploy\n- [Compare](/compare): Cost comparison';
  const search = await rpc({ op: 'search', url: base + '/.well-known/search?q=deploy', corpus });
  assert.equal(search.status, 200);
  assert.equal(search.headers.get('X-Robots-Tag'), 'noindex');
  assert.match(await search.text(), /Quick start/);

  const nf = await rpc({ op: 'notFound', url: base + '/deploi', corpus });
  assert.equal(nf.status, 404);
  assert.match(nf.headers.get('Content-Type') ?? '', /^text\/markdown/);
  assert.match(await nf.text(), /Quick start/);
});

test('serves opt-in well-known discovery catalogs and verified skill SHA-256 digests', async () => {
  const cat = await rpc({ op: 'wellKnown', url: base + '/.well-known/api-catalog' });
  assert.equal(cat.status, 200);
  assert.match(await cat.text(), /https:\/\/example\.com\/docs/);

  const idx = await (await rpc({ op: 'wellKnown', url: base + '/.well-known/agent-skills/index.json' })).json();
  assert.equal(idx.skills.length, 1);
  const skill = await (await rpc({ op: 'wellKnown', url: new URL(idx.skills[0].url, base).href })).text();
  const digest = 'sha256:' + createHash('sha256').update(skill).digest('hex');
  assert.equal(idx.skills[0].digest, digest);
});

test('synthesizes /llms.txt for autoLlmsTxt hosts when origin returns 404', async () => {
  const res = await rpc({
    op: 'autoLlms',
    url: minimal + '/llms.txt',
    home: '<html><head><title>Minimal</title><meta name="description" content="Auto llms"></head><body><h1>Minimal</h1></body></html>',
    xml: null,
  });
  assert.equal(res.status, 200);
  assert.match(await res.text(), /# Minimal/);
});

test('withAgentEdge helper passes through when AGENT_EDGE is absent', async () => {
  const res = await withAgentEdge(new Request(base + '/'), {}, async () => new Response('ok'));
  assert.equal(await res.text(), 'ok');
});

test('honors the preferred representation, origin revalidation and Markdown HEAD', async () => {
  const html = await wrap({ accept: 'text/html, text/markdown;q=0.1' });
  assert.match(html.headers.get('Content-Type'), /^text\/html/);
  const headers = { 'Content-Type': 'text/html', ETag: '"rev1"', 'Cache-Control': 'max-age=0, must-revalidate' };
  const res = await wrap({ method: 'HEAD', headers });
  assert.match(res.headers.get('Content-Type'), /^text\/markdown/);
  assert.equal(res.headers.get('Cache-Control'), headers['Cache-Control']);
  assert.equal(await res.text(), '');
});

test('Next.js RSC Vary tokens keep Markdown cacheable, normalize Vary, hit LRU, and serve 304', async () => {
  await rpc({ op: 'events' });
  const nextVary =
    'RSC, Next-Router-State-Tree, Next-Router-Prefetch, Next-Router-Segment-Prefetch, Next-Url';
  const headers = {
    'Content-Type': 'text/html; charset=utf-8',
    Vary: nextVary,
    'Cache-Control': 's-maxage=31536000, stale-while-revalidate=2592000',
    ETag: '"next-v1"',
  };
  const url = base + '/pricing';
  const first = await wrap({ url, body: '<main><h1>Pricing</h1><p>Self-serve</p></main>', headers });
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('Cache-Control'), headers['Cache-Control']);
  assert.equal(first.headers.get('Vary'), 'Accept');
  assert.equal(first.headers.get('ETag'), 'W/"ae2-md-next-v1"');
  assert.match(await first.text(), /Pricing/);

  const second = await wrap({ url, body: 'unused-on-hit', headers });
  assert.match(await second.text(), /Pricing/);
  const events = await (await rpc({ op: 'events' })).json();
  const mdEvents = events.filter((e) => e.blobs[1] === 'markdown');
  assert.deepEqual(
    mdEvents.map((e) => e.blobs[4]),
    ['miss', 'hit'],
  );

  const notMod = await wrap({ url, body: 'unused', headers, meta: { ifNoneMatch: 'W/"ae2-md-next-v1"' } });
  assert.equal(notMod.status, 304);
  assert.equal(notMod.headers.get('Vary'), 'Accept');
  assert.equal(await notMod.text(), '');

  const priv = await wrap({ url, body: '<p>secret</p>', headers: { ...headers, Vary: nextVary + ', Cookie' } });
  assert.equal(priv.headers.get('Cache-Control'), 'private, no-store');
  assert.match(priv.headers.get('Vary') ?? '', /\bCookie\b/);
});

test('no-ETag origins with must-revalidate preserve Cache-Control, derive digest ETag, hit LRU, and return 304', async () => {
  await rpc({ op: 'events' });
  for (const [path, cc] of [
    ['/guide', 'public, max-age=14400, must-revalidate'],
    ['/article', 'public, max-age=0, must-revalidate'],
  ]) {
    const url = base + path;
    const body = '<main><h1>Guide</h1><p>Body copy for digest caching.</p></main>';
    const headers = { 'Content-Type': 'text/html', 'Cache-Control': cc, Vary: 'accept-encoding' };
    const first = await wrap({ url, body, headers });
    assert.equal(first.status, 200);
    assert.equal(first.headers.get('Cache-Control'), cc);
    const etag = first.headers.get('ETag');
    assert.match(etag ?? '', /^W\/"ae2-md-[0-9a-f]{24}"$/);
    assert.match(await first.text(), /Body copy/);

    const second = await wrap({ url, body, headers });
    assert.equal(second.headers.get('ETag'), etag);
    assert.match(await second.text(), /Body copy/);

    const notMod = await wrap({ url, body, headers, meta: { ifNoneMatch: etag } });
    assert.equal(notMod.status, 304);
    assert.equal(notMod.headers.get('ETag'), etag);
    assert.equal(await notMod.text(), '');
  }
  const events = await (await rpc({ op: 'events' })).json();
  const details = events.filter((e) => e.blobs[1] === 'markdown').map((e) => e.blobs[4]);
  assert.deepEqual(details, ['miss', 'hit', 'miss', 'hit']);
});

test('double-wrapped HTML strips ae2-html prefix and skips duplicate decoration and telemetry', async () => {
  await rpc({ op: 'events' });
  const url = base + '/projects/';
  const preDecorated = { 'Content-Type': 'text/html', ETag: 'W/"ae2-html-orig99"', 'Content-Signal': 'ai-train=yes' };
  const html = await wrap({
    url,
    accept: 'text/html',
    body: '<head></head><body>Already decorated</body>',
    headers: preDecorated,
    meta: { ua: 'OAI-SearchBot/1.0' },
  });
  assert.equal(html.status, 200);
  assert.equal(await html.text(), '<head></head><body>Already decorated</body>');
  assert.deepEqual(await (await rpc({ op: 'events' })).json(), []);

  const mdRes = await wrap({
    url,
    accept: md,
    body: '<main><h1>Projects</h1></main>',
    headers: preDecorated,
    meta: { ua: 'OAI-SearchBot/1.0' },
  });
  assert.equal(mdRes.headers.get('ETag'), 'W/"ae2-md-orig99"');
  const events = await (await rpc({ op: 'events' })).json();
  assert.equal(events.filter((e) => e.blobs[1] === 'ai_crawler').length, 0);
  assert.equal(events.filter((e) => e.blobs[1] === 'markdown').length, 1);
});

test('withAgentEdge skips RPC on scanner 404 probes and static assets, and handles HEAD .md without WASM', async () => {
  const rpcCalls = [];
  const originMethods = [];
  const env = {
    AGENT_EDGE: {
      wellKnown: async () => (rpcCalls.push('wellKnown'), null),
      search: async () => (rpcCalls.push('search'), new Response(null, { status: 404 })),
      fallbackFor: async (u) => {
        rpcCalls.push('fallbackFor:' + new URL(u).pathname);
        return { canonical: base + '/pricing', recover: true };
      },
      notFound: async () => (rpcCalls.push('notFound'), new Response('404 md', { status: 404 })),
      autoLlms: async () => (rpcCalls.push('autoLlms'), null),
      wrap: async (_u, _a, method, _res, meta) => {
        rpcCalls.push('wrap:' + method + ':' + (meta?.mdSuffix ?? ''));
        return new Response(method === 'HEAD' ? null : 'converted', {
          status: 200,
          headers: { 'Content-Type': md, 'X-Robots-Tag': 'noindex' },
        });
      },
    },
  };
  const next = async (req) => {
    const p = new URL(req.url).pathname;
    originMethods.push(req.method + ':' + p);
    if (p === '/pricing') {
      assert.equal(req.headers.get('If-Modified-Since'), null);
      assert.equal(req.headers.get('If-None-Match'), null);
      return new Response(req.method === 'HEAD' ? null : '<p>Pricing</p>', {
        headers: { 'Content-Type': 'text/html', ETag: '"p1"' },
      });
    }
    if (p === '/_astro/app.js') return new Response('console.log(1)', { headers: { 'Content-Type': 'application/javascript' } });
    return new Response('missing', { status: 404 });
  };

  for (const [path, accept] of [
    ['/wp-login.php', 'text/html'],
    ['/gcp-credentials.json', 'text/markdown'],
    ['/actuator/env', '*/*'],
    ['/missing-browser', 'text/html'],
    ['/_astro/app.js', 'text/markdown'],
  ]) {
    const res = await withAgentEdge(new Request(base + path, { headers: { Accept: accept } }), env, next);
    await res.text();
  }
  assert.deepEqual(rpcCalls, []);

  const headRes = await withAgentEdge(
    new Request(base + '/pricing.md', { method: 'HEAD', headers: { 'If-Modified-Since': 'Thu, 10 Dec 2026 00:00:00 GMT' } }),
    env,
    next,
  );
  assert.equal(headRes.status, 200);
  assert.equal(await headRes.text(), '');
  assert.ok(originMethods.includes('HEAD:/pricing'));
  assert.deepEqual(rpcCalls, ['fallbackFor:/pricing.md', 'wrap:HEAD:/pricing.md']);
});

test('protected paths omit .md alternates, /.md returns empty fallback, and synthetic responses set nosniff', async () => {
  for (const path of ['/auth', '/api/status', '/admin/panel']) {
    const res = await wrap({ url: base + path, accept: 'text/html', body: '<head></head><body>ok</body>' });
    assert.ok(!(res.headers.get('Link') ?? '').includes('.md>'), path);
    assert.ok(!(await res.text()).includes('type="text/markdown"'), path);
  }
  const dotMd = await (await rpc({ op: 'fallbackFor', url: base + '/.md', accept: 'text/html' })).json();
  assert.equal(dotMd.canonical, undefined);

  const search = await rpc({ op: 'search', url: base + '/.well-known/search?q=deploy', corpus: '- [Docs](/docs): deploy' });
  assert.equal(search.headers.get('X-Content-Type-Options'), 'nosniff');
  const nf = await rpc({ op: 'notFound', url: base + '/missing', corpus: '- [Docs](/docs): deploy' });
  assert.equal(nf.headers.get('X-Content-Type-Options'), 'nosniff');
  const cat = await rpc({ op: 'wellKnown', url: base + '/.well-known/api-catalog' });
  assert.equal(cat.headers.get('X-Content-Type-Options'), 'nosniff');
  const ard = await (await rpc({ op: 'wellKnown', url: base + '/.well-known/ai-catalog.json' })).text();
  assert.doesNotMatch(ard, /Awesome GEO/i);
});

test('protected paths pass through wrap untouched however they are spelled, look-alikes still convert', async () => {
  const body = '<html><head></head><body>private</body></html>';
  for (const path of ['/api', '/Admin', '/app/x', '/%61pi', '//api', '/x/../api', '/x%2f..%2fapi', '/%5Capi/x', '/%61pi/%zz']) {
    const res = await wrap({ url: base + path, body });
    assert.match(res.headers.get('Content-Type'), /^text\/html/, path);
    assert.equal(res.headers.get('X-Agent-Edge'), null, path);
    assert.equal(await res.text(), body, path);
  }
  for (const path of ['/apiary', '/application', '/administrator', '/api.v2']) {
    const res = await wrap({ url: base + path });
    assert.match(res.headers.get('Content-Type'), /^text\/markdown/, path);
  }
  const nf = await rpc({ op: 'notFound', url: base + '/API/missing', corpus: '- [A](/a)' });
  assert.equal(nf.status, 204);
  const twin = await (await rpc({ op: 'fallbackFor', url: base + '/AUTH.md', accept: md })).json();
  assert.equal(twin.canonical, undefined);
});
test('protocol-relative paths never become Markdown alternates', async () => {
  const res = await wrap({ url: base + '//evil.example/page', accept: 'text/html', body: '<head></head><body>ok</body>' });
  assert.ok(!(res.headers.get('Link') ?? '').includes('<//'));
  assert.ok(!(await res.text()).includes('href="//'));
});
test('search queries cannot evict cached Markdown pages', async () => {
  const read = async (text) =>
    (await wrap({ url: base + '/evict-probe', body: text, headers: { 'Content-Type': 'text/html', ETag: '"e1"' } })).text();
  assert.match(await read('kept'), /kept/);
  const corpus = '- [Apples](/fruit): Orchard';
  for (let i = 0; i < 600; i++)
    await (await rpc({ op: 'search', url: base + '/.well-known/search?q=flood' + i, corpus })).text();
  assert.match(await read('refetched'), /kept/);
});
test('search reports an unavailable corpus as an uncached 503', async () => {
  const res = await rpc({ op: 'search', url: base + '/.well-known/search?q=apples', corpus: '' });
  assert.equal(res.status, 503);
  assert.equal(res.headers.get('Cache-Control'), 'no-store');
});
test('.md twins that fall back to HTML stay noindex', async () => {
  const body = '<div>'.repeat(150) + 'deep' + '</div>'.repeat(150);
  const res = await wrap({ url: base + '/deep-twin', body, meta: { mdSuffix: '/deep-twin.md' } });
  assert.match(res.headers.get('Content-Type'), /^text\/html/);
  assert.equal(res.headers.get('X-Robots-Tag'), 'noindex');
});
test('HEAD and GET return the same derived HTML ETag', async () => {
  const opts = { url: base + '/etag-head', accept: 'text/html', headers: { 'Content-Type': 'text/html', ETag: '"h1"' } };
  const get = await wrap(opts);
  await get.text();
  const head = await wrap({ ...opts, method: 'HEAD' });
  assert.equal(get.headers.get('ETag'), 'W/"ae2-html-h1"');
  assert.equal(head.headers.get('ETag'), get.headers.get('ETag'));
});
test('Range requests still get the full Markdown representation', async () => {
  const worker = await mf.getWorker('agent-edge');
  const res = await worker.fetch(base + '/ranged', { headers: { Accept: md, Range: 'bytes=0-4' } });
  assert.equal(res.status, 200);
  assert.match(await res.text(), /# Whole page/);
});
test('edge MCP, NLWeb /ask, poppy.json, /agents.md, and .md canonical Link header', async () => {
  const worker = await mf.getWorker('agent-edge');
  const mcpUrl = base + '/.well-known/mcp';
  const post = (body) =>
    worker.fetch(mcpUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'ClaudeCode/1.0' },
      body: JSON.stringify(body),
    });

  const init = await (await post({ jsonrpc: '2.0', id: 1, method: 'initialize' })).json();
  assert.equal(init.result.serverInfo.name, 'Example');
  const list = await (await post({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).json();
  assert.deepEqual(
    list.result.tools.map((t) => t.name),
    ['search_site', 'read_page', 'send_feedback'],
  );
  const searched = await (
    await post({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'search_site', arguments: { query: 'apples' } },
    })
  ).json();
  assert.equal(searched.result.structuredContent.matched, true);

  const blocked = await (
    await post({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'read_page', arguments: { path: 'https://evil.example/secret' } },
    })
  ).json();
  assert.equal(blocked.result.isError, true);

  const askRes = await worker.fetch(base + '/.well-known/ask', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: { text: 'apples' } }),
  });
  const askJson = await askRes.json();
  assert.equal(askJson._meta.version, '0.55');
  assert.equal(askJson._meta.outcome, 'answered');

  const poppy = await (await worker.fetch(base + '/.well-known/poppy.json')).json();
  assert.equal(poppy.protocol_version, '1.0');
  assert.equal(poppy.organization.domain, 'example.com');
  assert.equal(poppy.apis[0].url, 'https://example.com/.well-known/mcp');

  const agents = await worker.fetch(base + '/agents.md');
  assert.equal(agents.status, 200);
  assert.match(await agents.text(), /\/\.well-known\/mcp/);

  const twin = await worker.fetch(base + '/docs.md');
  assert.equal(twin.headers.get('X-Robots-Tag'), 'noindex');
  assert.match(twin.headers.get('Link') ?? '', /<https:\/\/example\.com\/docs>; rel="canonical"/);
});
test('private paths never come back through a .md twin', async () => {
  const twin = async (path) => (await rpc({ op: 'fallbackFor', url: base + path, accept: md })).json();
  assert.equal((await twin('/public.md')).canonical, base + '/public');
  for (const path of ['/internal.md', '/internal/report.md', '/INTERNAL.md', '/%69nternal.md', '//internal.md', '/x/../internal.md'])
    assert.deepEqual(await twin(path), {}, path);
  // A public address that redirects to a private page.
  for (const path of ['/internal', '/admin'])
    assert.equal((await wrap({ url: base + path, meta: { mdSuffix: '/old.md' } })).status, 404, path);
  const plain = await wrap({ url: base + '/internal' });
  assert.match(plain.headers.get('Content-Type'), /^text\/html/);
  assert.equal(plain.headers.get('X-Agent-Edge'), null);
});
test('MCP read_page refuses private paths', async () => {
  const worker = await mf.getWorker('agent-edge');
  const read = async (path) =>
    (
      await (
        await worker.fetch(base + '/.well-known/mcp', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'read_page', arguments: { path } } }),
        })
      ).json()
    ).result;
  assert.ok(!(await read('/docs')).isError);
  for (const path of ['/internal', '/internal/report', '/%69nternal', base + '/INTERNAL/x', '/docs/../internal'])
    assert.equal((await read(path)).isError, true, path);
});
