#!/usr/bin/env node
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { hosts, siteFor } from '../src/sites.ts';

async function probe(url, init = {}) {
  try {
    return await fetch(url, { signal: AbortSignal.timeout(12000), ...init });
  } catch {
    return null;
  }
}
export async function wellKnown(origin, site) {
  const checks = [
    [site?.apiCatalog, 'api-catalog', 'application/linkset+json', (b) => Boolean(b?.linkset?.length)],
    [site?.mcp || site?.edgeMcp, 'mcp/server-card.json', 'application/json', (b) => Boolean(b?.serverInfo?.name || b?.name)],
    [site?.poppy, 'poppy.json', 'application/json', (b) => b?.protocol_version === '1.0' && Boolean(b?.organization?.domain)],
    [site?.skills, 'agent-skills/index.json', 'application/json', (b) => Boolean(b?.skills?.length)],
    [site?.ard, 'ai-catalog.json', 'application/json', (b) => Boolean(b?.entries?.length)],
    [site?.openapi, 'openapi.json', 'application/json', (b) => Boolean(b?.openapi)],
    [site?.webMcp, 'webmcp.js', 'javascript', null],
  ].filter(([flag]) => flag);
  if (!checks.length) return '—';
  const ok = await Promise.all(
    checks.map(async ([, path, type, valid]) => {
      const res = await probe(origin + '/.well-known/' + path);
      if (!res?.ok || !res.headers.get('content-type')?.includes(type)) {
        void res?.body?.cancel().catch(() => {});
        return false;
      }
      if (type === 'javascript') return (await res.text()).includes('registerTool');
      const body = await res.json().catch(() => null);
      return valid(body);
    }),
  );
  return ok.filter(Boolean).length + '/' + ok.length;
}
export async function scan(url) {
  const res = await probe('https://isitagentready.com/api/scan', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url }),
    signal: AbortSignal.timeout(90000),
  });
  if (!res?.ok) {
    void res?.body?.cancel().catch(() => {});
    return 'error ' + (res?.status ?? 'network');
  }
  const data = await res.json().catch(() => null);
  if (!data?.checks || data.siteError) return 'scan error';
  const checks = Object.values(data.checks).flatMap((group) => Object.values(group));
  return 'L' + data.level + ' / ' + checks.filter((c) => c.status === 'pass').length + ' passed';
}
export async function botHtmlCheck(origin) {
  const res = await probe(origin, {
    headers: {
      Accept: 'text/html',
      'User-Agent': 'Mozilla/5.0 (compatible; OAI-SearchBot/1.0; +https://openai.com/searchbot)',
    },
  });
  if (!res?.ok) {
    void res?.body?.cancel().catch(() => {});
    return 'err ' + (res?.status ?? 'net');
  }
  const html = await res.text();
  const visible = html
    .replace(/<(script|style|noscript|svg)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  // Bounded non-tag attribute windows keep this strictly linear on unterminated `<div ` floods.
  const emptyRoot = /<div\s[^<>]{0,500}?\bid=["'](?:root|app|__next)["'][^<>]{0,500}>\s*<\/div>/i.test(html);
  if (visible.length < 150 || (emptyRoot && visible.length < 300))
    return 'EMPTY(' + visible.length + ')';
  return 'ok(' + visible.length + ')';
}
export function checksPass({ mdOk, twinDisabled, twinOk, searchDisabled, searchOk, wk, botHtml }) {
  const wkMatch = /^(\d+)\/(\d+)$/.exec(wk);
  const wkOk = !wkMatch || Number(wkMatch[1]) === Number(wkMatch[2]);
  const botHtmlOk = !botHtml.startsWith('err') && !botHtml.startsWith('EMPTY');
  return Boolean(mdOk && (twinDisabled || twinOk) && (searchDisabled || searchOk) && wkOk && botHtmlOk);
}
export async function row(host, runScan = false) {
  const origin = 'https://' + host,
    site = siteFor(host);
  const [md, html, twin, head, search, wk, botHtml, level] = await Promise.all([
    probe(origin, { headers: { Accept: 'text/markdown' } }),
    probe(origin, { headers: { Accept: 'text/html' } }),
    probe(origin + '/index.md'),
    probe(origin + '/index.md', { method: 'HEAD' }),
    site?.search === false ? null : probe(origin + '/.well-known/search'),
    wellKnown(origin, site),
    botHtmlCheck(origin),
    runScan ? scan(origin) : '—',
  ]);
  const yes = (value) => (value ? 'yes' : '—');
  const headers = html?.headers;
  const tokenCount = md?.headers.get('x-markdown-tokens');
  const searchOk = Boolean(
    search?.ok &&
      search.headers.get('Accept-Query') === 'q' &&
      search.headers.get('Content-Type')?.startsWith('text/markdown') &&
      (await search.text()).startsWith('# Search results for:'),
  );
  const markdown = (res) => res?.status === 200 && res.headers.get('Content-Type')?.startsWith('text/markdown');
  const mdOk = Boolean(markdown(md));
  const twinOk = Boolean(markdown(twin) && markdown(head) && /\bnoindex\b/i.test(twin.headers.get('X-Robots-Tag') ?? ''));
  const twinDisabled = site?.mdSuffix === false;
  const searchDisabled = site?.search === false;
  const cells = [
    host,
    yes(mdOk),
    twinDisabled ? 'off' : yes(twinOk),
    tokenCount && /^\d+$/.test(tokenCount) ? tokenCount : '—',
    yes(headers?.has('Content-Signal')),
    yes(headers?.has('Link')),
    searchDisabled ? 'off' : yes(searchOk),
    wk,
    botHtml,
    level,
  ];
  await Promise.all(
    [md, html, twin, head, search].map((res) => (res?.body && !res.bodyUsed ? res.body.cancel().catch(() => {}) : null)),
  );
  return {
    line: '| ' + cells.join(' | ') + ' |',
    ok: checksPass({ mdOk, twinDisabled, twinOk, searchDisabled, searchOk, wk, botHtml }),
  };
}

async function main() {
  const { values } = parseArgs({
    options: { domains: { type: 'string' }, scan: { type: 'boolean' }, help: { type: 'boolean' } },
  });
  if (values.help) {
    console.log('node scripts/verify-fleet.mjs [--domains a.com,b.com] [--scan]');
    process.exit(0);
  }
  const domains = [...new Set((values.domains?.split(',') ?? hosts).map((s) => s.trim().toLowerCase()))];
  if (domains.some((h) => !/^(?:[a-z0-9-]+\.)+[a-z0-9-]+$/.test(h)))
    throw new Error('Supply comma-separated hostnames.');
  console.log(
    '| domain | md | index.md GET/HEAD + noindex | tokens | cs | link | search | wellKnown | botHtml | scanner |\n|---|---|---|---:|---|---|---|---|---|---|',
  );
  let failed = 0;
  for (let i = 0; i < domains.length; i += 4) {
    const rows = await Promise.all(domains.slice(i, i + 4).map((h) => row(h, Boolean(values.scan))));
    console.log(rows.map((r) => r.line).join('\n'));
    failed += rows.filter((r) => !r.ok).length;
  }
  if (failed > 0) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
