#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: {
    domain: { type: 'string' },
    name: { type: 'string' },
    mcp: { type: 'boolean', default: true },
    ask: { type: 'boolean', default: true },
    poppy: { type: 'boolean', default: true },
    'agents-md': { type: 'boolean', default: true },
    'auto-llms': { type: 'boolean', default: false },
    'zone-route': { type: 'boolean', default: false },
    help: { type: 'boolean', default: false },
  },
  allowNegative: true,
});

if (values.help || !values.domain) {
  console.log(
    [
      'Usage: npm run init -- --domain example.com [options]',
      '',
      'Options:',
      '  --domain <host>      Public hostname to register (required)',
      '  --name <label>       Display name for poppy.json and /agents.md',
      '  --no-mcp             Disable built-in edge /.well-known/mcp server',
      '  --no-ask             Disable NLWeb /.well-known/ask endpoint',
      '  --no-poppy           Disable /.well-known/poppy.json manifest',
      '  --no-agents-md       Disable auto /agents.md guide',
      '  --auto-llms          Enable auto /llms.txt synthesis from homepage + sitemap',
      '  --zone-route         Add a Cloudflare Zone Route trigger to cloudflare.config.ts',
    ].join('\n'),
  );
  process.exit(values.help ? 0 : 1);
}

const host = values.domain
  .trim()
  .toLowerCase()
  .replace(/^https?:\/\//, '')
  .replace(/\/.*$/, '')
  .replace(/^www\./, '');
if (!/^(?:[a-z0-9-]+\.)+[a-z0-9-]+$/.test(host)) {
  throw new Error('Invalid domain: ' + values.domain);
}

const root = process.cwd();
const sitesPath = resolve(root, 'src/sites.ts');
let sitesSrc = readFileSync(sitesPath, 'utf8');

if (!sitesSrc.includes(`'${host}'`)) {
  const opts = [];
  if (values.name) opts.push(`    name: ${JSON.stringify(values.name)},`);
  if (values.mcp) opts.push('    edgeMcp: true,');
  if (values.ask) opts.push('    ask: true,');
  if (values.poppy) opts.push('    poppy: true,');
  if (values['agents-md']) opts.push('    agentsMd: true,');
  if (values['auto-llms']) opts.push('    autoLlmsTxt: true,');
  opts.push('    ard: true,');

  const overrideEntry = `  '${host}': {\n${opts.join('\n')}\n  },\n`;
  if (/const overrides: Record<string, Partial<Site>> = \{\n/.test(sitesSrc)) {
    sitesSrc = sitesSrc.replace(
      'const overrides: Record<string, Partial<Site>> = {\n',
      'const overrides: Record<string, Partial<Site>> = {\n' + overrideEntry,
    );
  }
  if (/export const hosts = \[\n/.test(sitesSrc)) {
    sitesSrc = sitesSrc.replace(
      'export const hosts = [\n',
      `export const hosts = [\n  '${host}',\n`,
    );
  }
  writeFileSync(sitesPath, sitesSrc);
  console.log('Registered ' + host + ' in src/sites.ts');
} else {
  console.log(host + ' is already registered in src/sites.ts');
}

const configPath = resolve(root, 'cloudflare.config.ts');
if (!existsSync(configPath)) {
  const triggersLine = values['zone-route']
    ? `    triggers: [triggers.fetch({ pattern: '${host}/*', zone: '${host}' })],\n`
    : '    triggers: [],\n';
  const cfg = [
    "import { defineConfig, triggers } from 'cf/config';",
    '',
    'export default defineConfig({',
    '  worker: {',
    "    name: 'narthex',",
    "    main: 'src/index.ts',",
    "    compatibilityDate: '2026-04-01',",
    triggersLine.trimEnd(),
    '  },',
    '});',
    '',
  ].join('\n');
  writeFileSync(configPath, cfg);
  console.log('Wrote cloudflare.config.ts (prebuilt WASM included — no Rust required).');
} else {
  console.log('Kept existing cloudflare.config.ts');
}

console.log('\nNext steps (no Rust toolchain needed):');
console.log('  1. npm test');
console.log('  2. cf auth login && cf deploy');
console.log('  3. npm run verify:fleet -- --domains ' + host + ' --scan');
