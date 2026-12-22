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
    'PerplexityBot',
    'Perplexity-User',
    'Google-Extended',
    'Applebot-Extended',
    'Googlebot',
    'Bingbot',
    'ClaudeCode',
    'Cursor',
    'ShapBot',
    'Shap-User',
    'KeenableBot',
    'ExaSearchBot',
    'meta-webindexer',
    'meta-externalagent',
  ]) {
    assert.equal(botFamily('Mozilla/5.0 (' + family.toUpperCase() + '/1.2)'), family);
  }
  assert.equal(botFamily('claude-code/2'), 'ClaudeCode');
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
