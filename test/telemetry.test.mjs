import assert from 'node:assert/strict';
import { test } from 'node:test';
import { botFamily, referral, safeQuery, visit } from '../src/telemetry.ts';

test('classifies all requested agents independently of UA casing', () => {
  for (const family of [
    'OAI-SearchBot',
    'GPTBot',
    'ChatGPT-User',
    'ClaudeBot',
    'Claude-SearchBot',
    'Claude-User',
    'Claude-Agent',
    'PerplexityBot',
    'Perplexity-User',
    'Google-Extended',
    'GoogleOther',
    'Applebot-Extended',
    'Applebot',
    'Googlebot',
    'Bingbot',
    'ClaudeCode',
    'Cursor',
    'ShapBot',
    'Shap-User',
    'KeenableBot',
    'ExaSearchBot',
    'ExaUser',
    'meta-webindexer',
    'meta-externalagent',
    'Amazonbot',
    'Amzn-SearchBot',
    'Amzn-User',
    'RiverBot',
    'ElevenlabsCrawler',
    'DuckAssistBot',
    'Bravebot',
    'YouBot',
    'LinkupBot',
    'Andi-SearchBot',
    'GrokBot',
    'PetalBot',
  ]) {
    assert.equal(botFamily('Mozilla/5.0 (' + family.toUpperCase() + '/1.2)'), family);
  }
  assert.equal(botFamily('claude-code/2'), 'ClaudeCode');
  assert.equal(botFamily('codex-mcp-client/0.179.0'), 'Codex');
  assert.equal(botFamily('codex_cli_rs/0.87.0'), 'Codex');
  assert.equal(botFamily('opencode/latest/1.19.5/cli'), 'OpenCode');
  assert.equal(botFamily('grok-pulse/1.0'), 'GrokBot');
  assert.equal(botFamily('xAI-SearchBot/1.0'), 'GrokBot');
  assert.equal(
    botFamily('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Version/17.4 Safari/605.1.15 (Applebot/0.1)'),
    'Applebot',
  );
  assert.equal(
    botFamily('Mozilla/5.0 (compatible; NewAgent/1.0)', {
      verifiedBot: 'AI Assistant',
      sigAgent: '"https://agent.acme.ai"',
    }),
    'sig:agent.acme.ai',
  );
  assert.equal(
    botFamily('Mozilla/5.0 HeadlessChrome/159', { verifiedBot: 'AI Crawler', sigAgent: null }),
    'Verified:AI Crawler',
  );
  assert.equal(
    botFamily('Mozilla/5.0 (compatible; SpoofBot/1.0)', {
      verifiedBot: null,
      sigAgent: '"https://spoofed.example"',
    }),
    'OtherBot',
  );
  assert.equal(
    botFamily('Mozilla/5.0 (compatible; AhrefsBot/7.0)', {
      verifiedBot: 'Search Engine Optimization',
      sigAgent: '"https://ahrefs.com"',
    }),
    'OtherBot',
  );
  assert.equal(botFamily('unknown-crawler/1'), 'OtherBot');
  assert.equal(botFamily('Mozilla/5.0 Safari/537'), 'Browser/Unknown');
});
test('recognizes seven referral domains from referrer or UTM, and rejects misleading hosts', () => {
  for (const host of [
    'chatgpt.com',
    'perplexity.ai',
    'claude.ai',
    'gemini.google.com',
    'copilot.microsoft.com',
    'you.com',
    'phind.com',
  ]) {
    const url = new URL('https://example.com/');
    assert.equal(referral(url, 'https://www.' + host + '/conversation/secret'), host);
    url.searchParams.set('utm_source', host);
    assert.equal(referral(url, 'https://other.example'), host);
  }
  const url = new URL('https://example.com/?utm_source=notchatgpt.com');
  for (const ref of [
    'https://chatgpt.com.evil.example',
    'https://chatgpt.com@evil.example',
    'file://chatgpt.com',
    '::::',
  ])
    assert.equal(referral(url, ref), undefined);
});
test('search telemetry is bounded and default browsing produces no writes', () => {
  const url = new URL('https://example.com/users/secret?email=private');
  const points = [],
    dataset = {
      writeDataPoint(p) {
        points.push(p);
      },
    };
  visit(dataset, url, {}, true);
  assert.deepEqual(points, []);
  assert.equal(safeQuery('pricing '.repeat(40)).length, 120);
  assert.equal(
    safeQuery('docs Jane Person 192.0.2.42 alice@example.com 202-555-0101'),
    'docs [redacted] [redacted] [redacted] [redacted] [redacted]',
  );
  visit(dataset, url, { ua: 'GPTBot', referer: 'https://chatgpt.com' }, true);
  assert.equal(points.length, 1);
  assert.equal(points[0].blobs[1], 'ai_crawler');
  assert.doesNotThrow(() =>
    visit(
      {
        writeDataPoint() {
          throw Error('unavailable');
        },
      },
      url,
      { ua: 'GPTBot' },
      true,
    ),
  );
});

test('names a page only when its own sitemap already lists it', async () => {
  const points = [], work = [];
  let reads = 0;
  const dataset = { writeDataPoint: (p) => points.push(p.blobs[3]) };
  const sitemaps = (host, get) => ({ host, store: { get }, waitUntil: (w) => work.push(w) });
  const state = { pages: { 'https://example.com/posts/quiet-harbor/': '', 'https://example.com/caf%C3%A9': '' } };
  const live = sitemaps('example.com', async (key) => (reads++, key === 'v1:example.com' ? state : null));
  const go = async (path, from) => {
    visit(dataset, new URL('https://example.com' + path), { ua: 'GPTBot' }, true, from);
    await Promise.all(work.splice(0));
    return points.pop();
  };
  assert.equal(await go('/posts/quiet-harbor?token=secret', live), '/posts/quiet-harbor/');
  assert.equal(await go('/café/', live), '/caf%C3%A9');
  assert.equal(await go('/users/jane-person', live), '/[redacted]/[redacted]');
  assert.equal(await go('/posts/quiet-harbor/edit', live), '/[redacted]/[redacted]/[redacted]');
  assert.equal(await go('/pricing', live), '/pricing');
  assert.equal(reads, 1);
  // No snapshot, a broken store or no store at all: still counted, never named.
  assert.equal(await go('/posts/quiet-harbor', sitemaps('none.example', async () => null)), '/[redacted]/[redacted]');
  assert.equal(await go('/posts/quiet-harbor', sitemaps('down.example', async () => { throw Error('down'); })), '/[redacted]/[redacted]');
  assert.equal(await go('/posts/quiet-harbor'), '/[redacted]/[redacted]');
  assert.deepEqual(points, []);
});
