#!/usr/bin/env node
// Fingerprint live AI agents, signed bots, Accept: text/markdown callers, and unnamed .md traffic via Cloudflare SQL.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { botFamily } from '../src/telemetry.ts';

const { values } = parseArgs({
  options: {
    days: { type: 'string', default: '3' },
    account: { type: 'string' },
    limit: { type: 'string', default: '40' },
  },
});

const days = Number(values.days);
const limit = Number(values.limit);
if (!/^\d+$/.test(values.days) || !Number.isSafeInteger(days) || days < 1)
  throw Error('--days requires a positive integer');
if (!/^\d+$/.test(values.limit) || !Number.isSafeInteger(limit) || limit < 1 || limit > 200)
  throw Error('--limit must be between 1 and 200');

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
function detectAccount() {
  if (values.account) return values.account;
  if (process.env.CLOUDFLARE_ACCOUNT_ID) return process.env.CLOUDFLARE_ACCOUNT_ID;
  for (const file of ['wrangler.jsonc', 'cloudflare.config.ts']) {
    const p = resolve(root, file);
    if (!existsSync(p)) continue;
    const match = readFileSync(p, 'utf8').match(/(?:account_id|accountId|account)["']?\s*[:=]\s*["']([0-9a-f]{32})["']/);
    if (match) return match[1];
  }
  throw Error('Pass --account <32-hex-id> or set CLOUDFLARE_ACCOUNT_ID');
}

const account = detectAccount();
const since = new Date(Date.now() - days * 86_400_000).toISOString();

function query(sql) {
  const raw = execFileSync(
    'cf',
    ['sql', 'query', '-q', '--scope-account', account, '--time-since', since, sql + ' FORMAT JSON'],
    { encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 },
  );
  return JSON.parse(raw).data ?? [];
}

const cell = (v, max = 80) =>
  String(v ?? '')
    .replaceAll('|', '\\|')
    .replace(/[\r\n]+/g, ' ')
    .slice(0, max);

function printTable(title, cols, rows) {
  console.log(`\n## ${title} (last ${days}d)\n`);
  console.log('| ' + cols.join(' | ') + ' |');
  console.log('| ' + cols.map(() => '---').join(' | ') + ' |');
  for (const row of rows) console.log('| ' + cols.map((c) => cell(row[c])).join(' | ') + ' |');
}

const verifiedAi = query(`
  SELECT
    attributes['$workers.event.request.cf.verifiedBotCategory'] AS vbot,
    attributes['$workers.event.request.headers.user-agent'] AS ua,
    attributes['$workers.event.request.cf.asn'] AS asn,
    attributes['$workers.event.request.cf.asOrganization'] AS org,
    attributes['$workers.event.request.headers.signature-agent'] AS sig,
    attributes['$workers.event.request.cf.httpProtocol'] AS proto,
    attributes['$workers.event.request.cf.tlsClientExtensionsSha1'] AS tls_ext,
    attributes['$workers.event.request.headers.accept'] AS accept,
    SUM(sampleInterval) AS reqs
  FROM logs.workersLogs
  WHERE invocationType = 'fetch'
    AND (
      attributes['$workers.event.request.cf.verifiedBotCategory'] = 'AI Crawler'
      OR attributes['$workers.event.request.cf.verifiedBotCategory'] = 'AI Search'
      OR attributes['$workers.event.request.cf.verifiedBotCategory'] = 'AI Assistant'
    )
  GROUP BY vbot, ua, asn, org, sig, proto, tls_ext, accept
  ORDER BY reqs DESC
  LIMIT ${limit}
`).map((r) => ({
  reqs: r.reqs,
  classified: botFamily(r.ua ?? '', { sigAgent: r.sig, verifiedBot: r.vbot }),
  vbot: r.vbot,
  asn: r.asn,
  org: cell(r.org, 24),
  sig: cell(r.sig, 34),
  tls: cell(r.tls_ext, 12),
  ua: cell(r.ua, 72),
}));

printTable('Verified AI bots', ['reqs', 'classified', 'vbot', 'asn', 'org', 'sig', 'tls', 'ua'], verifiedAi);

const signed = query(`
  SELECT
    attributes['$workers.event.request.headers.signature-agent'] AS sig,
    attributes['$workers.event.request.headers.user-agent'] AS ua,
    attributes['$workers.event.request.cf.asn'] AS asn,
    attributes['$workers.event.request.cf.verifiedBotCategory'] AS vbot,
    SUM(sampleInterval) AS reqs
  FROM logs.workersLogs
  WHERE invocationType = 'fetch'
    AND attributes['$workers.event.request.headers.signature-agent'] != ''
  GROUP BY sig, ua, asn, vbot
  ORDER BY reqs DESC
  LIMIT ${limit}
`).map((r) => ({
  reqs: r.reqs,
  classified: botFamily(r.ua ?? '', { sigAgent: r.sig, verifiedBot: r.vbot }),
  vbot: r.vbot,
  asn: r.asn,
  sig: cell(r.sig, 42),
  ua: cell(r.ua, 64),
}));

printTable('RFC 9421 Signature-Agent callers', ['reqs', 'classified', 'vbot', 'asn', 'sig', 'ua'], signed);

const markdownAccept = query(`
  SELECT
    attributes['$workers.event.request.headers.accept'] AS accept,
    attributes['$workers.event.request.headers.user-agent'] AS ua,
    attributes['$workers.event.request.cf.asn'] AS asn,
    attributes['$workers.event.request.cf.asOrganization'] AS org,
    attributes['$workers.event.request.cf.verifiedBotCategory'] AS vbot,
    attributes['$workers.event.request.headers.signature-agent'] AS sig,
    SUM(sampleInterval) AS reqs
  FROM logs.workersLogs
  WHERE invocationType = 'fetch'
  GROUP BY accept, ua, asn, org, vbot, sig
  ORDER BY reqs DESC
  LIMIT 1000
`)
  .filter((r) => /markdown/i.test(r.accept ?? ''))
  .slice(0, limit)
  .map((r) => ({
    reqs: r.reqs,
    classified: botFamily(r.ua ?? '', { sigAgent: r.sig, verifiedBot: r.vbot }),
    asn: r.asn,
    org: cell(r.org, 22),
    accept: cell(r.accept, 42),
    ua: cell(r.ua, 64),
  }));

printTable('Accept: text/markdown callers', ['reqs', 'classified', 'asn', 'org', 'accept', 'ua'], markdownAccept);

const unnamedMd = query(`
  SELECT
    attributes['$workers.event.request.headers.user-agent'] AS ua,
    attributes['$workers.event.request.cf.asn'] AS asn,
    attributes['$workers.event.request.cf.asOrganization'] AS org,
    attributes['$workers.event.request.cf.verifiedBotCategory'] AS vbot,
    attributes['$workers.event.request.headers.signature-agent'] AS sig,
    attributes['$workers.event.request.cf.tlsClientExtensionsSha1'] AS tls_ext,
    SUM(sampleInterval) AS reqs
  FROM logs.workersLogs
  WHERE invocationType = 'fetch'
    AND (url LIKE '%.md' OR url LIKE '%/llms%.txt' OR url LIKE '%/.well-known/%' OR url LIKE '%/agents.md')
  GROUP BY ua, asn, org, vbot, sig, tls_ext
  ORDER BY reqs DESC
  LIMIT 120
`)
  .map((r) => ({
    reqs: r.reqs,
    classified: botFamily(r.ua ?? '', { sigAgent: r.sig, verifiedBot: r.vbot }),
    asn: r.asn,
    org: cell(r.org, 24),
    tls: cell(r.tls_ext, 12),
    ua: cell(r.ua, 72),
  }))
  .filter((r) => r.classified === 'OtherBot' || r.classified === 'Browser/Unknown')
  .slice(0, limit);

printTable('Top unnamed .md & discovery callers', ['reqs', 'classified', 'asn', 'org', 'tls', 'ua'], unnamedMd);
