import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { botHtmlCheck, checksPass, row, scan, wellKnown } from '../scripts/verify-fleet.mjs';

const src = readFileSync(new URL('../scripts/verify-fleet.mjs', import.meta.url), 'utf8');
const emptyRoot = new Function('return ' + src.match(/const emptyRoot = (\/.+\/i)\.test\(html\)/)[1])();

test('empty-root check matches real empty app shells', () => {
  assert.ok(emptyRoot.test('<body><div id="root"></div></body>'));
  assert.ok(emptyRoot.test('<div class="x" id=\'__next\' data-a="1">\n </div>'));
  assert.ok(!emptyRoot.test('<div id="root"><h1>hi</h1></div>'));
  assert.ok(!emptyRoot.test('<div id="other"></div>'));
});

test('empty-root check is linear on unterminated-tag floods (ReDoS)', () => {
  for (const flood of ['<div '.repeat(40000), '<div id="root"'.repeat(15000)]) {
    const t = performance.now();
    emptyRoot.test(flood);
    assert.ok(performance.now() - t < 1000, `took ${performance.now() - t}ms`);
  }
});

test('scan returns scan error on non-JSON 200 response', async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response('<html>502 bad gateway page with 200 status</html>', {
      status: 200,
      headers: { 'Content-Type': 'text/html' },
    });
  try {
    assert.equal(await scan('https://example.com'), 'scan error');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('checksPass enforces all required checks and respects disabled flags', () => {
  const base = {
    mdOk: true,
    twinDisabled: false,
    twinOk: true,
    searchDisabled: false,
    searchOk: true,
    wk: '3/3',
    botHtml: 'ok(840)',
  };
  assert.equal(checksPass(base), true);
  assert.equal(checksPass({ ...base, wk: '—' }), true);
  assert.equal(checksPass({ ...base, mdOk: false }), false);
  assert.equal(checksPass({ ...base, twinOk: false }), false);
  assert.equal(checksPass({ ...base, twinDisabled: true, twinOk: false }), true);
  assert.equal(checksPass({ ...base, searchOk: false }), false);
  assert.equal(checksPass({ ...base, searchDisabled: true, searchOk: false }), true);
  assert.equal(checksPass({ ...base, wk: '2/3' }), false);
  assert.equal(checksPass({ ...base, botHtml: 'err 502' }), false);
  assert.equal(checksPass({ ...base, botHtml: 'EMPTY(42)' }), false);
});

test('row reports ok/failure and cancels skipped response bodies', async () => {
  const origFetch = globalThis.fetch;
  let canceled = 0;
  const bodyWithCancel = () =>
    new ReadableStream({
      cancel() {
        canceled++;
      },
    });
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    const accept = init?.headers?.Accept ?? '';
    if (u.endsWith('/.well-known/poppy.json')) {
      return new Response(bodyWithCancel(), { status: 200, headers: { 'Content-Type': 'text/html' } });
    }
    if (accept === 'text/html' && init?.headers?.['User-Agent']?.includes('OAI-SearchBot')) {
      return new Response(bodyWithCancel(), { status: 503, headers: { 'Content-Type': 'text/html' } });
    }
    if (u.endsWith('/.well-known/search')) {
      return new Response('# Search results for: test\n', {
        status: 200,
        headers: { 'Content-Type': 'text/markdown', 'Accept-Query': 'q' },
      });
    }
    if (u.endsWith('/index.md')) {
      return new Response('# Home\n', {
        status: 200,
        headers: { 'Content-Type': 'text/markdown', 'X-Robots-Tag': 'noindex' },
      });
    }
    if (accept === 'text/markdown') {
      return new Response('# Home\n', {
        status: 200,
        headers: { 'Content-Type': 'text/markdown', 'x-markdown-tokens': '12' },
      });
    }
    return new Response('<html><body>' + 'hello world '.repeat(30) + '</body></html>', {
      status: 200,
      headers: { 'Content-Type': 'text/html', 'Content-Signal': 'search=yes', Link: '</index.md>; rel="alternate"' },
    });
  };
  try {
    const wkResult = await wellKnown('https://example.com', { poppy: true });
    assert.equal(wkResult, '0/1');
    const botResult = await botHtmlCheck('https://example.com');
    assert.equal(botResult, 'err 503');
    assert.equal(canceled, 2);

    const failedRow = await row('example.com', false);
    assert.equal(failedRow.ok, false);
    assert.match(failedRow.line, /\| example\.com \| yes \| yes \| 12 \|/);
  } finally {
    globalThis.fetch = origFetch;
  }
});
