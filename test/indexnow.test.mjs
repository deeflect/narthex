import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runIndexNow } from '../src/indexnow.ts';
import { siteFor } from '../src/sites.ts';
import { parseSitemap } from '../src/sitemap.ts';

const host = 'example.com',
  base = 'https://' + host,
  key = siteFor(host).indexNowKey;
const day = 86400000;
function xml(pages) {
  return (
    '<urlset>' +
    pages
      .map(
        ([path, stamp]) => '<url><loc>' + base + path + '</loc><lastmod>' + stamp + '</lastmod></url>',
      )
      .join('') +
    '</urlset>'
  );
}
function harness(t) {
  const fixture = { pages: [], posts: [], urls: [], key, reply: 202, retryAfter: '60', files: {} };
  let snapshot = null;
  fixture.state = () => structuredClone(snapshot);
  fixture.now = 1_900_000_000_000;
  t.mock.method(Date, 'now', () => fixture.now);
  t.mock.method(globalThis, 'fetch', async (href, options) => {
    fixture.urls.push(href);
    if (href === 'https://api.indexnow.org/indexnow') {
      assert.equal(options.method, 'POST');
      fixture.posts.push(JSON.parse(options.body));
      return new Response(null, {
        status: fixture.reply,
        headers: { 'Retry-After': fixture.retryAfter },
      });
    }
    if (fixture.files[href]) return new Response(...fixture.files[href]);
    if (href === base + '/sitemap.xml') return new Response(xml(fixture.pages));
    if (href === base + '/' + key + '.txt') return new Response(fixture.key);
    throw Error('Unexpected URL: ' + href);
  });
  fixture.run = async (dryRun = false) =>
    (
      await runIndexNow(
        {
          INDEXNOW_STATE: {
            async get(k) {
              assert.equal(k, 'v1:' + host);
              return structuredClone(snapshot);
            },
            async put(k, value) {
              assert.equal(k, 'v1:' + host);
              snapshot = JSON.parse(value);
            },
          },
        },
        { hosts: [host], dryRun },
      )
    )[0];
  return fixture;
}
const rows = (n) => Array.from({ length: n }, (_, i) => ['/p' + i, '2025-01-01']);
test('baseline posts nothing and subsequent changes verify the key and submit one canonical batch', async (t) => {
  const f = harness(t);
  f.pages = rows(10);
  assert.equal((await f.run()).status, 'baseline');
  assert.deepEqual(f.urls, [base + '/sitemap.xml']);
  f.pages.pop();
  f.pages[1][1] = '2026-04-02';
  f.pages.push(['/added', '']);
  const before = f.state();
  assert.equal((await f.run(true)).eligible.length, 3);
  assert.deepEqual(f.state(), before);
  assert.equal(f.posts.length, 0);
  assert.equal((await f.run()).submitted, 3);
  assert.deepEqual(f.posts[0], {
    host,
    key,
    keyLocation: base + '/' + key + '.txt',
    urlList: [base + '/added', base + '/p1', base + '/p9'],
  });
  f.pages[0][1] = '2026-04-03';
  f.now += day;
  assert.equal((await f.run()).submitted, 1);
  assert.equal(f.urls.filter((u) => u.endsWith(key + '.txt')).length, 1);
});
for (const [count, commonStamp] of [
  [26, true],
  [41, false],
]) {
  test(
    'rebuild guard at ' + count + ' of 100 preserves added/removed and absorbs rebuild timestamps',
    async (t) => {
      const f = harness(t);
      f.pages = rows(101);
      await f.run();
      f.pages.pop();
      f.pages.push(['/new', '']);
      for (let i = 0; i < count; i++) f.pages[i][1] = commonStamp ? 'same' : String(i);
      assert.deepEqual((await f.run()).eligible, [base + '/new', base + '/p100']);
      f.now += day;
      assert.deepEqual((await f.run()).eligible, []);
    },
  );
}
test('cooldown keeps a second change pending until the full 24 hours elapse', async (t) => {
  const f = harness(t);
  f.pages = rows(8);
  await f.run();
  f.pages[0][1] = 'next';
  await f.run();
  f.now += day - 1;
  f.pages[0][1] = 'again';
  assert.deepEqual((await f.run()).eligible, []);
  f.now++;
  assert.deepEqual((await f.run()).eligible, [base + '/p0']);
  assert.equal(f.posts.length, 2);
});
test('rejected key and failed POST preserve outstanding changes', async (t) => {
  const f = harness(t);
  await f.run();
  f.pages = rows(2);
  f.key = 'wrong';
  assert.equal((await f.run()).status, 'key mismatch');
  assert.deepEqual(f.posts, []);
  f.key = key;
  f.reply = 503;
  assert.match((await f.run()).status, /503/);
  f.now += day;
  f.reply = 200;
  assert.equal((await f.run()).submitted, 2);
});
for (const [header, expected] of [
  ['10', day],
  ['259200', 3 * day],
  [new Date(1_900_000_000_000 + 2 * day).toUTCString(), 2 * day],
]) {
  test('429 honors Retry-After ' + header + ' and retains the batch', async (t) => {
    const f = harness(t);
    await f.run();
    f.pages = rows(1);
    f.reply = 429;
    f.retryAfter = header;
    assert.equal((await f.run()).status, 'backoff');
    assert.equal(f.state().backoffUntil, f.now + expected);
    const calls = f.urls.length;
    f.now += expected - 1;
    assert.equal((await f.run()).status, 'backoff');
    assert.equal(f.urls.length, calls);
    f.now++;
    f.reply = 202;
    assert.equal((await f.run()).submitted, 1);
  });
}
test('200 per run and 50 removals per day drain the backlog over successive runs', async (t) => {
  const f = harness(t);
  f.pages = rows(100);
  await f.run();
  f.pages = rows(210).map(([p, s]) => ['/new' + p, s]);
  for (const n of [200, 60, 50]) {
    assert.equal((await f.run()).submitted, n);
    assert.ok(f.posts.at(-1).urlList.filter((u) => !u.includes('/new')).length <= 50);
    f.now += day;
  }
  assert.equal(new Set(f.posts.flatMap((p) => p.urlList)).size, 310);
});
test('parse XML entities, reject malformed documents, cap children and never infer removals from partial coverage', async (t) => {
  const f = harness(t);
  f.pages = rows(1);
  await f.run();
  const root =
    '<sitemapindex>' +
    Array.from(
      { length: 11 },
      (_, i) => '<sitemap><loc>' + base + '/s' + i + '.xml</loc></sitemap>',
    ).join('') +
    '</sitemapindex>';
  f.files[base + '/sitemap.xml'] = [root];
  for (let i = 0; i < 10; i++) f.files[base + '/s' + i + '.xml'] = [xml([['/new?a=1&amp;b=' + i, '']])];
  const prev = f.state();
  f.files[base + '/s1.xml'] = ['<urlset>'];
  assert.match((await f.run()).status, /unclosed/i);
  assert.deepEqual(f.state(), prev);
  f.files[base + '/s1.xml'] = [xml([['/new?a=1&amp;b=1', '']])];
  assert.equal((await f.run()).submitted, 10);
  assert.ok(!f.posts[0].urlList.includes(base + '/p0'));
  assert.ok(!f.urls.includes(base + '/s10.xml'));
  assert.ok(f.posts[0].urlList.includes(base + '/new?a=1&b=1'));
  assert.throws(() => parseSitemap(xml([['/', '']]).replace(base, 'https://foreign.example'), host));
  const capped = parseSitemap(xml(rows(5001)), host);
  assert.equal(capped.entries.size, 5000);
  assert.equal(capped.truncated, true);
});
test('same-site www sitemap uses the exact canonical host for key and submitted URLs', async (t) => {
  const f = harness(t);
  const url = 'https://www.' + host;
  f.files[base + '/sitemap.xml'] = [xml(rows(2)).replaceAll(base, url)];
  await f.run();
  f.files[base + '/sitemap.xml'] = [xml(rows(3)).replaceAll(base, url)];
  f.files[url + '/' + key + '.txt'] = [key];
  await f.run();
  assert.deepEqual(f.posts[0], {
    host: 'www.' + host,
    key,
    keyLocation: url + '/' + key + '.txt',
    urlList: [url + '/p2'],
  });
});
