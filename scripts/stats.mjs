import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export function detectDataset(explicit, rootDir = root) {
  if (explicit !== undefined) {
    if (!/^\w+$/.test(explicit)) throw Error('--dataset must contain only word characters [A-Za-z0-9_]');
    return explicit;
  }
  const p = resolve(rootDir, 'wrangler.jsonc');
  if (existsSync(p)) {
    const stripped = readFileSync(p, 'utf8').replace(/\/\/[^\n]*/g, '');
    const match = stripped.match(/["']?dataset["']?\s*:\s*["'](\w+)["']/);
    if (match) return match[1];
  }
  return 'agent_edge_events';
}

function main() {
  const { values } = parseArgs({
    options: {
      days: { type: 'string', default: '7' },
      dataset: { type: 'string' },
    },
  });
  const days = Number(values.days);
  if (!/^\d+$/.test(values.days) || !Number.isSafeInteger(days) || days < 1)
    throw Error('--days requires a positive integer');
  const dataset = detectDataset(values.dataset);
  const period = `FROM ${dataset} WHERE timestamp >= NOW() - INTERVAL '${days}' DAY`;
  const count = 'SUM(_sample_interval) AS events';
  const reports = [
    [
      'Events by host and kind',
      'SELECT blob1 AS host, blob2 AS kind, ' +
        count +
        ' ' +
        period +
        ' GROUP BY host, kind ORDER BY events DESC',
    ],
    [
      'Top AI bots and crawlers',
      'SELECT blob3 AS actor, ' +
        count +
        ' ' +
        period +
        " AND blob2 = 'ai_crawler' GROUP BY actor ORDER BY events DESC",
    ],
    [
      'Top search & ask queries',
      'SELECT blob2 AS kind, blob5 AS query, ' +
        count +
        ' ' +
        period +
        " AND blob2 IN ('search', 'ask') GROUP BY kind, query ORDER BY events DESC LIMIT 30",
    ],
    [
      'Edge MCP tool calls & feedback',
      'SELECT blob1 AS host, blob2 AS kind, blob3 AS actor, blob5 AS detail, ' +
        count +
        ' ' +
        period +
        " AND blob2 IN ('mcp', 'mcp_feedback') GROUP BY host, kind, actor, detail ORDER BY events DESC LIMIT 30",
    ],
    [
      '404 recovery & crawl waste (top missing paths)',
      'SELECT blob1 AS host, blob3 AS actor, blob4 AS path, ' +
        count +
        ' ' +
        period +
        " AND blob2 = 'not_found_recovery' GROUP BY host, actor, path ORDER BY events DESC LIMIT 25",
    ],
    [
      'AI engine referrals',
      'SELECT blob3 AS engine, ' +
        count +
        ' ' +
        period +
        " AND blob2 = 'ai_referral' GROUP BY engine ORDER BY events DESC",
    ],
    [
      'HTML to Markdown savings',
      'SELECT SUM(_sample_interval * double1) AS html_bytes, SUM(_sample_interval * double2) AS markdown_bytes, SUM(_sample_interval * double3) AS markdown_body_tokens ' +
        period +
        " AND blob2 = 'markdown'",
    ],
  ];
  const cell = (value) =>
    String(value ?? '')
      .replaceAll('|', '\\|')
      .replace(/[\r\n]/g, ' ');
  for (const [title, sql] of reports) {
    try {
      const raw = execFileSync('cf', ['analytics-engine', 'sql', 'query', '--body', sql + ' FORMAT JSON'], {
        encoding: 'utf8',
        maxBuffer: 20 * 1024 * 1024,
        timeout: 30_000,
      });
      const result = JSON.parse(raw);
      if (!Array.isArray(result?.data) || !Array.isArray(result.meta)) throw Error('Unexpected answer from cf');
      const rows = result.data;
      const columns = result.meta.map((col) => col.name);
      if (title === 'HTML to Markdown savings') {
        columns.push('net_bytes_saved', 'est_tokens_saved');
        for (const row of rows) {
          row.net_bytes_saved = Number(row.html_bytes) - Number(row.markdown_bytes);
          row.est_tokens_saved = Math.round(row.net_bytes_saved / 4);
        }
      }
      console.log('\n## ' + title + ' (last ' + days + ' days)\n');
      console.log('| ' + columns.join(' | ') + ' |');
      console.log('| ' + columns.map(() => '---').join(' | ') + ' |');
      for (const row of rows) console.log('| ' + columns.map((col) => cell(row[col])).join(' | ') + ' |');
    } catch (err) {
      console.error(title + ' failed: ' + (err instanceof Error ? err.message : err));
      process.exitCode = 1;
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
