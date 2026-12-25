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
    if (href === 'https://www.bing.com/indexnow') {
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
  assert.equal(f.urls.filter((u) => u.endsWith(key + '.txt')).length, 2);
  f.now += day;
  f.pages.push(['/after-deploy', '']);
  f.key = 'removed';
  assert.equal((await f.run()).status, 'key mismatch');
  assert.equal(f.posts.length, 2);
  assert.equal(f.state().pending[base + '/after-deploy'], 'add');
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

test('each IndexNow site has one separate daily slot, independent of delivery delays', async () => {
  const { scheduledHost } = await import('../src/indexnow.ts');
  const { hosts } = await import('../src/sites.ts');
  const due = hosts.filter((h) => siteFor(h).indexNowKey && siteFor(h).sitemap);
  const slots = Array.from({ length: 24 }, (_, h) => Date.UTC(2026, 11, 20, h, 15));
  const actual = slots.map(scheduledHost).filter(Boolean);
  assert.deepEqual(actual.sort(), due.sort());
  assert.deepEqual(slots.map(scheduledHost), slots.map((t) => scheduledHost(t + day)));
});
test('a submission throttle pauses other scheduled posts but a sitemap 429 stays local', async (t) => {
  const { scheduledHost, runScheduled } = await import('../src/indexnow.ts');
  const f = harness(t);
  const data = new Map();
  const env = { INDEXNOW_STATE: {
    async get(k) { return structuredClone(data.get(k) ?? null); },
    async put(k, value) { data.set(k, JSON.parse(value)); },
  } };
  const slot = Array.from({ length: 24 }, (_, h) => Date.UTC(2026, 11, 20, h, 15)).find((v) => scheduledHost(v) === host);
  f.now = slot;
  f.files[base + '/sitemap.xml'] = [null, { status: 429 }];
  assert.equal((await runScheduled(env, slot))[0].status, 'backoff');
  assert.equal(data.size, 1);
  delete f.files[base + '/sitemap.xml'];
  f.now += day;
  await runScheduled(env, f.now);
  f.pages = rows(2);
  f.now += day;
  f.reply = 429;
  f.retryAfter = '172800';
  const [report] = await runScheduled(env, f.now);
  assert.equal(report.httpStatus, 429);
  assert.equal(report.retryAt, f.now + 2 * day);
  assert.equal(Object.keys(data.get('v1:' + host).pending).length, 2);
  const other = Array.from({ length: 23 }, (_, h) => f.now + (h + 1) * 3600000).find((v) => scheduledHost(v)) ?? f.now + day;
  assert.equal((await runScheduled(env, other))[0].status, 'endpoint backoff');
  assert.equal(f.posts.length, 1);
  f.now += 2 * day;
  f.reply = 202;
  assert.equal((await runScheduled(env, f.now))[0].submitted, 2);
  assert.deepEqual(data.get('v1:' + host).pending, {});
});

test('sites without a key keep their page list and never submit', async (t) => {
  const { savePages } = await import('../src/indexnow.ts');
  const { hosts } = await import('../src/sites.ts');
  const f = harness(t);
  const quiet = hosts.filter((h) => siteFor(h).sitemap && !siteFor(h).indexNowKey);
  assert.ok(quiet.length <= 24);
  const [first] = quiet, saved = new Map();
  const at = 'https://' + first;
  f.files[at + siteFor(first).sitemap] = [`<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${at}/quiet/</loc></url></urlset>`, {}];
  const env = { INDEXNOW_STATE: { get: async () => null, put: async (k, v) => saved.set(k, JSON.parse(v)) } };
  await savePages(env, Date.UTC(2026, 11, 20, 0, 15));
  assert.deepEqual([...saved.keys()], ['v1:' + first]);
  assert.deepEqual(Object.keys(saved.get('v1:' + first).pages), [at + '/quiet/']);
  await savePages(env, Date.UTC(2026, 11, 20, 23, 15));
  assert.equal(saved.size, 1);
  assert.equal(f.posts.length, 0);
});

test('an empty sitemap keeps the last page list and announces nothing', async (t) => {
  const f = harness(t);
  f.pages = rows(3);
  await f.run();
  const before = f.state();
  f.pages = [];
  assert.deepEqual(await f.run(), { host, status: 'empty sitemap', pages: 0 });
  assert.deepEqual(f.state(), before);
  assert.equal(f.posts.length, 0);
});
test('a refused submission can be retried the same day', async (t) => {
  const f = harness(t);
  await f.run();
  f.pages = rows(2);
  f.reply = 503;
  assert.match((await f.run()).status, /503/);
  f.reply = 202;
  assert.equal((await f.run()).submitted, 2);
});
test('sitemaps over 4 MiB are refused', async (t) => {
  const f = harness(t);
  f.files[base + '/sitemap.xml'] = [' '.repeat((4 << 20) + 1)];
  assert.match((await f.run()).status, /exceeds limit/);
});
test('unchanged snapshots are not written again', async (t) => {
  const f = harness(t);
  f.pages = rows(2);
  let state = null, writes = 0;
  const env = { INDEXNOW_STATE: { get: async () => structuredClone(state), put: async (_, v) => (writes++, (state = JSON.parse(v))) } };
  for (let i = 0; i < 2; i++) await runIndexNow(env, { hosts: [host] });
  assert.equal(writes, 1);
});
test('page lists survive empty, truncated and broken sitemaps', async (t) => {
  const { savePages } = await import('../src/indexnow.ts');
  const { hosts } = await import('../src/sites.ts');
  const f = harness(t);
  const [first] = hosts.filter((h) => siteFor(h).sitemap && !siteFor(h).indexNowKey);
  const at = 'https://' + first, file = at + siteFor(first).sitemap;
  const list = (n) => xml(rows(n)).replaceAll(base, at);
  let state = null, writes = 0;
  const env = { INDEXNOW_STATE: { get: async () => structuredClone(state), put: async (_, v) => (writes++, (state = JSON.parse(v))) } };
  const errors = t.mock.method(console, 'error', () => {});
  const save = async (body) => ((f.files[file] = [body]), await savePages(env, Date.UTC(2026, 11, 20)), writes);
  assert.equal(await save(list(2)), 1);
  assert.equal(await save(list(2)), 1);
  assert.equal(await save('<urlset></urlset>'), 1);
  state.pages = Object.fromEntries(rows(5001).map(([p]) => [at + p, '']));
  assert.equal(await save(list(5001)), 1);
  assert.equal(await save(list(3)), 2);
  assert.equal(errors.mock.callCount(), 0);
  assert.equal(await save('<broken'), 2);
  const [label, name, stack] = errors.mock.calls[0].arguments;
  assert.deepEqual([label, name], ['Page list', first]);
  assert.match(stack, /\n\s+at /);
});
test('an overlapping run keeps a newer endpoint backoff', async (t) => {
  const { scheduledHost, runScheduled } = await import('../src/indexnow.ts');
  const f = harness(t);
  const slot = Array.from({ length: 24 }, (_, h) => Date.UTC(2026, 11, 20, h, 15)).find((v) => scheduledHost(v) === host);
  f.now = slot;
  const run = async (reply, first, newer) => {
    const data = new Map([['indexnow:throttle', first], ['v1:' + host, { pages: { [base + '/old']: '' }, pending: {}, sent: {}, canonical: host }]]);
    let reads = 0;
    f.pages = [['/old', ''], ['/new', '']];
    f.reply = reply;
    await runScheduled({ INDEXNOW_STATE: {
      async get(k) {
        if (k === 'indexnow:throttle' && ++reads === 2) data.set(k, newer);
        return structuredClone(data.get(k) ?? null);
      },
      async put(k, v) { data.set(k, JSON.parse(v)); },
    } }, slot);
    return data.get('indexnow:throttle');
  };
  const newer = { until: slot + 9 * day, failures: 2 };
  assert.deepEqual(await run(202, { until: 0, failures: 1 }, newer), newer);
  assert.deepEqual(await run(429, { until: 0, failures: 1 }, newer), { until: newer.until, failures: 3 });
  assert.deepEqual(await run(202, { until: 0, failures: 1 }, { until: 0, failures: 1 }), { until: 0, failures: 0 });
});
test('overlapping child sitemaps are only truncated when their union is too large', async (t) => {
  const f = harness(t);
  const child = (name, from, to) => (f.files[base + name] = [xml(rows(to).slice(from))]);
  f.files[base + '/sitemap.xml'] = [
    '<sitemapindex>' + ['/a.xml', '/b.xml', '/c.xml'].map((p) => '<sitemap><loc>' + base + p + '</loc></sitemap>').join('') + '</sitemapindex>',
  ];
  // A page that left the sitemap is announced as removed only when the crawl saw everything.
  const removals = async (union) => {
    child('/a.xml', 0, 4000);
    child('/b.xml', 1000, union);
    child('/c.xml', 0, 10);
    const { preview } = await f.run(true);
    return [Object.keys(preview.pages).length, preview.pending[base + '/gone']];
  };
  child('/a.xml', 0, 3999);
  f.files[base + '/b.xml'] = [xml([['/gone', '2025-01-01']])];
  child('/c.xml', 0, 10);
  assert.equal((await f.run()).status, 'baseline');
  assert.deepEqual(await removals(4500), [4500, 'remove']);
  assert.deepEqual(await removals(5000), [5000, 'remove']);
  assert.deepEqual(await removals(5001), [5000, undefined]);
});
