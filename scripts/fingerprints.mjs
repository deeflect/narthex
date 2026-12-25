#!/usr/bin/env node
// Fingerprint live AI agents, signed bots, Accept: text/markdown callers, and unnamed .md traffic via Cloudflare SQL.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { botFamily } from '../src/telemetry.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export function detectAccount(explicit = process.env.CLOUDFLARE_ACCOUNT_ID, rootDir = root) {
  if (explicit) {
    if (!/^[0-9a-f]{32}$/.test(explicit)) throw Error('Account ID must be a 32-character hex string');
    return explicit;
  }
  for (const file of ['wrangler.jsonc', 'dashboard/cloudflare.config.ts']) {
    const p = resolve(rootDir, file);
    if (!existsSync(p)) continue;
    const match = readFileSync(p, 'utf8').match(/(?:account_id|accountId|account)["']?\s*[:=]\s*["']([0-9a-f]{32})["']/);
    if (match) return match[1];
  }
  throw Error('Pass --account <32-hex-id> or set CLOUDFLARE_ACCOUNT_ID');
}

export function markdownAcceptWhere(accepts) {
  const list = [...new Set(accepts.filter((a) => typeof a === 'string' && /markdown/i.test(a)))].slice(0, 50);
  if (!list.length) return null;
  const quote = (s) => "'" + s.replace(/\\/g, '\\\\').replace(/'/g, "\\'") + "'";
  return '(' + list.map((a) => `attributes['$workers.event.request.headers.accept'] = ${quote(a)}`).join(' OR ') + ')';
}

function main() {
  const { values } = parseArgs({
    options: {
      days: { type: 'string', default: '3' },
      account: { type: 'string' },
      limit: { type: 'string', default: '40' },
    },
  });

  const days = Number(values.days);
  const limit = Number(values.limit);
  if (!/^\d+$/.test(values.days) || !Number.isSafeInteger(days) || days < 1 || days > 30)
    throw Error('--days must be between 1 and 30');
  if (!/^\d+$/.test(values.limit) || !Number.isSafeInteger(limit) || limit < 1 || limit > 200)
    throw Error('--limit must be between 1 and 200');

  const account = detectAccount(values.account);
  const since = new Date(Date.now() - days * 86_400_000).toISOString();

  function query(sql) {
    const raw = execFileSync(
      'cf',
      ['sql', 'query', '-q', '--scope-account', account, '--time-since', since, sql + ' FORMAT JSON'],
      { encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 },
    );
    return JSON.parse(raw).data ?? [];
  }

  const trim = (v, max = 80) => String(v ?? '').replace(/[\r\n]+/g, ' ').slice(0, max);
  const cell = (v, max = 80) => trim(v, max).replaceAll('|', '\\|');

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
    org: trim(r.org, 24),
    sig: trim(r.sig, 34),
    tls: trim(r.tls_ext, 12),
    ua: trim(r.ua, 72),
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
    sig: trim(r.sig, 42),
    ua: trim(r.ua, 64),
  }));

  printTable('RFC 9421 Signature-Agent callers', ['reqs', 'classified', 'vbot', 'asn', 'sig', 'ua'], signed);

  // Cloudflare SQL rejects LIKE/LOWER/IN on JSON attributes, so resolve distinct markdown Accept values first.
  const acceptRows = query(`
    SELECT
      attributes['$workers.event.request.headers.accept'] AS accept,
      SUM(sampleInterval) AS reqs
    FROM logs.workersLogs
    WHERE invocationType = 'fetch'
      AND attributes['$workers.event.request.headers.accept'] != ''
    GROUP BY accept
    ORDER BY reqs DESC
    LIMIT 1000
  `);
  const acceptWhere = markdownAcceptWhere(acceptRows.map((r) => r.accept));
  const markdownAccept = acceptWhere
    ? query(`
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
      AND ${acceptWhere}
    GROUP BY accept, ua, asn, org, vbot, sig
    ORDER BY reqs DESC
    LIMIT ${limit}
  `).map((r) => ({
        reqs: r.reqs,
        classified: botFamily(r.ua ?? '', { sigAgent: r.sig, verifiedBot: r.vbot }),
        asn: r.asn,
        org: trim(r.org, 22),
        accept: trim(r.accept, 42),
        ua: trim(r.ua, 64),
      }))
    : [];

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
      AND (url LIKE '%.md%' OR url LIKE '%/llms%.txt%' OR url LIKE '%/.well-known/%' OR url LIKE '%/agents.md%')
    GROUP BY ua, asn, org, vbot, sig, tls_ext
    ORDER BY reqs DESC
    LIMIT 500
  `)
    .map((r) => ({
      reqs: r.reqs,
      classified: botFamily(r.ua ?? '', { sigAgent: r.sig, verifiedBot: r.vbot }),
      asn: r.asn,
      org: trim(r.org, 24),
      tls: trim(r.tls_ext, 12),
      ua: trim(r.ua, 72),
    }))
    .filter((r) => r.classified === 'OtherBot' || r.classified === 'Browser/Unknown')
    .slice(0, limit);

  printTable('Top unnamed .md & discovery callers', ['reqs', 'classified', 'asn', 'org', 'tls', 'ua'], unnamedMd);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
