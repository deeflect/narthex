import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectAccount, markdownAcceptWhere } from '../scripts/fingerprints.mjs';
import { detectDataset } from '../scripts/stats.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function makeInitFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'narthex-init-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'scripts'), { recursive: true });
  mkdirSync(join(dir, 'src'), { recursive: true });
  copyFileSync(join(repoRoot, 'scripts/init.mjs'), join(dir, 'scripts/init.mjs'));
  copyFileSync(join(repoRoot, 'src/sites.ts'), join(dir, 'src/sites.ts'));
  copyFileSync(join(repoRoot, 'wrangler.example.jsonc'), join(dir, 'wrangler.example.jsonc'));
  return dir;
}

function runInit(dir, args) {
  return execFileSync(process.execPath, [join(dir, 'scripts/init.mjs'), ...args], {
    cwd: dir,
    encoding: 'utf8',
  });
}

function parseJsonc(src) {
  return JSON.parse(src.replace(/\/\/[^\n]*/g, ''));
}

test('scripts/init.mjs registers normal domain, handles $& in --name, --private, --zone-route, and is idempotent', (t) => {
  const dir = makeInitFixture(t);
  const sitesPath = join(dir, 'src/sites.ts');
  const wranglerPath = join(dir, 'wrangler.jsonc');

  // 1. Normal domain without --zone-route
  const out1 = runInit(dir, ['--domain', 'alpha.example.com', '--name', 'Alpha Site']);
  assert.match(out1, /npx wrangler deploy/);
  let sites = readFileSync(sitesPath, 'utf8');
  assert.match(sites, /'alpha\.example\.com': \{\n\s+name: "Alpha Site",/);
  assert.ok(sites.includes("  'alpha.example.com',\n"));
  assert.ok(existsSync(wranglerPath));
  let wrangler = readFileSync(wranglerPath, 'utf8');
  assert.ok(wrangler.includes('"15 * * * *"'));
  assert.ok(wrangler.includes('"narthex_events"'));
  assert.deepEqual(parseJsonc(wrangler).routes, []);

  // 2. --name with $& replacement pattern must not expand regex match
  runInit(dir, ['--domain', 'dollar.example.com', '--name', 'Foo $& Bar']);
  sites = readFileSync(sitesPath, 'utf8');
  assert.ok(sites.includes('name: "Foo $& Bar",'));
  assert.equal(sites.split('const overrides: Record<string, Partial<Site>> = {').length - 1, 1);

  // 3. --private paths
  runInit(dir, ['--domain', 'priv.example.com', '--private', '/internal,/staff']);
  sites = readFileSync(sitesPath, 'utf8');
  assert.ok(sites.includes('privatePaths: ["/internal","/staff"],'));

  // 4. --zone-route against fresh fixture (wrangler.jsonc absent)
  const dir2 = makeInitFixture(t);
  runInit(dir2, ['--domain', 'routed.example.com', '--zone-route']);
  const wrangler2Path = join(dir2, 'wrangler.jsonc');
  let wrangler2 = readFileSync(wrangler2Path, 'utf8');
  assert.ok(wrangler2.includes('"15 * * * *"'));
  assert.ok(wrangler2.includes('"narthex_events"'));
  assert.deepEqual(parseJsonc(wrangler2).routes, [
    { pattern: 'routed.example.com/*', zone_name: 'example.com' },
  ]);

  // 5. Second --zone-route appends cleanly with valid JSONC
  runInit(dir2, ['--domain', 'second.example.com', '--zone-route']);
  wrangler2 = readFileSync(wrangler2Path, 'utf8');
  assert.deepEqual(parseJsonc(wrangler2).routes, [
    { pattern: 'second.example.com/*', zone_name: 'example.com' },
    { pattern: 'routed.example.com/*', zone_name: 'example.com' },
  ]);

  // 6. Idempotency: re-running same domain + --zone-route does not duplicate entries
  const sitesBefore = readFileSync(join(dir2, 'src/sites.ts'), 'utf8');
  const wranglerBefore = readFileSync(wrangler2Path, 'utf8');
  const outRepeat = runInit(dir2, ['--domain', 'routed.example.com', '--zone-route']);
  assert.match(outRepeat, /already registered/);
  assert.match(outRepeat, /already in wrangler\.jsonc/);
  assert.equal(readFileSync(join(dir2, 'src/sites.ts'), 'utf8'), sitesBefore);
  assert.equal(readFileSync(wrangler2Path, 'utf8'), wranglerBefore);
});

test('scripts/stats.mjs detects dataset from wrangler.jsonc and honors --dataset override', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'narthex-stats-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  assert.equal(detectDataset(undefined, dir), 'agent_edge_events');

  writeFileSync(
    join(dir, 'wrangler.jsonc'),
    '// "analytics_engine_datasets": [{ "binding": "AGENT_TELEMETRY", "dataset": "commented_out" }]\n{}',
  );
  assert.equal(detectDataset(undefined, dir), 'agent_edge_events');

  writeFileSync(
    join(dir, 'wrangler.jsonc'),
    '{\n  "analytics_engine_datasets": [{ "binding": "AGENT_TELEMETRY", "dataset": "narthex_events" }]\n}\n',
  );
  assert.equal(detectDataset(undefined, dir), 'narthex_events');
  assert.equal(detectDataset('custom_ds_2', dir), 'custom_ds_2');
  assert.throws(() => detectDataset('bad-name;drop', dir), /--dataset/);
  assert.throws(() => detectDataset('', dir), /--dataset/);
});

test('scripts/stats.mjs logs a failed report and goes on with the rest', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'narthex-cf-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // A fake cf: one report is not JSON, one has no rows, the rest work.
  writeFileSync(
    join(dir, 'cf'),
    `#!/bin/sh
case "$*" in
  *"blob2 = 'ai_crawler'"*) echo 'not json' ;;
  *"blob2 = 'ai_referral'"*) echo '{"errors":[]}' ;;
  *) echo '{"meta":[{"name":"host"}],"data":[{"host":"a.example"}]}' ;;
esac
`,
    { mode: 0o755 },
  );
  const { status, stdout, stderr } = spawnSync(process.execPath, [join(repoRoot, 'scripts/stats.mjs')], {
    encoding: 'utf8',
    env: { ...process.env, PATH: dir + delimiter + process.env.PATH },
  });
  assert.equal(status, 1);
  assert.match(stderr, /Top AI bots and crawlers failed/);
  assert.match(stderr, /AI engine referrals failed: Unexpected answer/);
  assert.equal(stdout.match(/^## /gm).length, 5);
  assert.match(stdout, /## HTML to Markdown savings/);
});

test('scripts/fingerprints.mjs detects the account from wrangler.jsonc, then the dashboard config', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'narthex-account-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const saved = process.env.CLOUDFLARE_ACCOUNT_ID;
  delete process.env.CLOUDFLARE_ACCOUNT_ID;
  t.after(() => {
    if (saved !== undefined) process.env.CLOUDFLARE_ACCOUNT_ID = saved;
  });
  const [a, b, c] = ['a', 'b', 'c'].map((x) => x.repeat(32));

  assert.throws(() => detectAccount(undefined, dir), /--account/);
  writeFileSync(join(dir, 'cloudflare.config.ts'), `const account = "${c}";`);
  assert.throws(() => detectAccount(undefined, dir), /--account/);
  mkdirSync(join(dir, 'dashboard'));
  writeFileSync(join(dir, 'dashboard/cloudflare.config.ts'), `const account = "${a}";\nexport default { accountId: account };`);
  assert.equal(detectAccount(undefined, dir), a);
  writeFileSync(join(dir, 'wrangler.jsonc'), `{ "account_id": "${b}" }`);
  assert.equal(detectAccount(undefined, dir), b);
  assert.equal(detectAccount(c, dir), c);
  assert.throws(() => detectAccount('nope', dir), /32-character/);
});

test('scripts/fingerprints.mjs builds direct-equality Accept filters for Cloudflare SQL', () => {
  assert.equal(markdownAcceptWhere(['text/html', null, '*/*']), null);
  assert.equal(
    markdownAcceptWhere(['text/html', 'text/markdown', 'text/markdown', "text/x-markdown; q='1'"]),
    "(attributes['$workers.event.request.headers.accept'] = 'text/markdown' OR attributes['$workers.event.request.headers.accept'] = 'text/x-markdown; q=\\'1\\'')",
  );
});

test('narthex-setup SKILL.md files reference real root scripts and files', () => {
  const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
  const skillPaths = [
    'plugins/claude-code/skills/narthex-setup/SKILL.md',
    'plugins/codex/skills/narthex-setup/SKILL.md',
  ];

  for (const rel of skillPaths) {
    const content = readFileSync(join(repoRoot, rel), 'utf8');
    assert.ok(!content.includes('cloudflare.config.ts'), `${rel} still mentions cloudflare.config.ts`);
    assert.ok(!content.includes('cf deploy'), `${rel} still mentions cf deploy`);
    assert.ok(content.includes('wrangler.example.jsonc'), `${rel} should mention wrangler.example.jsonc`);
    assert.ok(content.includes('wrangler.jsonc'), `${rel} should mention wrangler.jsonc`);
    assert.ok(content.includes('npx wrangler deploy'), `${rel} should mention npx wrangler deploy`);

    for (const [, scriptName] of content.matchAll(/npm run ([a-z0-9:_-]+)/gi)) {
      assert.ok(pkg.scripts[scriptName], `${rel} references missing npm script "${scriptName}"`);
    }

    for (const expectedPath of [
      'src/wasm/html2md_wasm.wasm',
      'crates/html2md-wasm',
      'wrangler.example.jsonc',
      'client/agent-edge.ts',
    ]) {
      assert.ok(content.includes(expectedPath), `${rel} missing expected path ${expectedPath}`);
      assert.ok(existsSync(join(repoRoot, expectedPath)), `${expectedPath} missing on disk`);
    }
  }
});
