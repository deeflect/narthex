#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: {
    domain: { type: 'string' },
    name: { type: 'string' },
    zone: { type: 'string' },
    private: { type: 'string', default: '' },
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
      '  --zone <apex>        Cloudflare apex zone for --zone-route (defaults to last 2 labels)',
      '  --private <paths>    Paths behind Cloudflare Access or a WAF rule, such as /internal,/staff',
      '  --no-mcp             Disable built-in edge /.well-known/mcp server',
      '  --no-ask             Disable NLWeb /.well-known/ask endpoint',
      '  --no-poppy           Disable /.well-known/poppy.json manifest',
      '  --no-agents-md       Disable auto /agents.md guide',
      '  --auto-llms          Enable auto /llms.txt synthesis from homepage + sitemap',
      '  --zone-route         Add a Cloudflare Zone Route to wrangler.jsonc',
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
const zone = (values.zone ?? host.split('.').slice(-2).join('.')).trim().toLowerCase();
if (!/^(?:[a-z0-9-]+\.)+[a-z0-9-]+$/.test(zone)) {
  throw new Error('Invalid zone: ' + zone);
}

const privatePaths = values.private.split(',').map((path) => path.trim()).filter(Boolean);
if (privatePaths.some((path) => !path.startsWith('/'))) {
  throw new Error('Private paths must start with /: ' + values.private);
}

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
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
  if (privatePaths.length) opts.push(`    privatePaths: ${JSON.stringify(privatePaths)},`);
  opts.push('    ard: true,');

  const overrideEntry = `  '${host}': {\n${opts.join('\n')}\n  },\n`;
  const overridesAnchor = 'const overrides: Record<string, Partial<Site>> = {\n';
  if (!sitesSrc.includes(overridesAnchor)) {
    throw new Error('Could not find overrides table in src/sites.ts');
  }
  sitesSrc = sitesSrc.replace(overridesAnchor, () => overridesAnchor + overrideEntry);
  const hostsAnchor = 'export const hosts = [\n';
  if (sitesSrc.includes(hostsAnchor)) {
    sitesSrc = sitesSrc.replace(hostsAnchor, () => `${hostsAnchor}  '${host}',\n`);
  }
  writeFileSync(sitesPath, sitesSrc);
  console.log('Registered ' + host + ' in src/sites.ts');
} else {
  console.log(host + ' is already registered in src/sites.ts');
}

const exampleWrangler = resolve(root, 'wrangler.example.jsonc');
const wranglerPath = resolve(root, 'wrangler.jsonc');
const routePattern = `${host}/*`;
const addZoneRoute = (src) => {
  const match = /("routes"\s*:\s*\[\r?\n?)([\s\S]*?)(\])/.exec(src);
  if (!match) throw new Error('Could not find routes array in wrangler.jsonc');
  const active = match[2].replace(/\/\/[^\n]*/g, '');
  if (active.includes(JSON.stringify(routePattern))) return { src, added: false };
  const hasRoutes = active.trim().length > 0;
  const prefix = match[1].endsWith('\n') ? '' : '\n';
  const suffix = match[1].endsWith('\n') ? '' : '  ';
  const entry = `    { "pattern": ${JSON.stringify(routePattern)}, "zone_name": ${JSON.stringify(zone)} }${hasRoutes ? ',' : ''}\n`;
  return {
    src: src.replace(match[0], () => `${match[1]}${prefix}${entry}${match[2]}${suffix}${match[3]}`),
    added: true,
  };
};

if (!existsSync(wranglerPath) && existsSync(exampleWrangler)) {
  let src = readFileSync(exampleWrangler, 'utf8');
  if (values['zone-route']) src = addZoneRoute(src).src;
  writeFileSync(wranglerPath, src);
  console.log(
    values['zone-route']
      ? `Wrote wrangler.jsonc with route ${routePattern} (prebuilt WASM included — no Rust required).`
      : 'Copied wrangler.example.jsonc to wrangler.jsonc (prebuilt WASM included — no Rust required).',
  );
} else if (existsSync(wranglerPath)) {
  if (values['zone-route']) {
    const { src, added } = addZoneRoute(readFileSync(wranglerPath, 'utf8'));
    if (added) {
      writeFileSync(wranglerPath, src);
      console.log(`Added route ${routePattern} to wrangler.jsonc`);
    } else {
      console.log(`Route ${routePattern} is already in wrangler.jsonc`);
    }
  } else {
    console.log('Kept existing wrangler.jsonc');
  }
} else {
  console.log('Edit wrangler.jsonc (or wrangler.example.jsonc) to add routes for ' + host + '.');
}

if (!privatePaths.length) {
  console.log('\nIs any path behind Cloudflare Access or a WAF rule? Add it to privatePaths in src/sites.ts before you deploy.');
}
console.log('\nNext steps (no Rust toolchain needed):');
console.log('  1. npm test');
console.log('  2. npx wrangler deploy');
console.log('  3. npm run verify:fleet -- --domains ' + host + ' --scan');
