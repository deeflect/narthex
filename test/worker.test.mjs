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
  const rpcClean = `export default { async fetch(req, env) {
    const args = await req.json();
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
          manifest: { mainModule: 'index.js', modulesRoot: dir, modules },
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
