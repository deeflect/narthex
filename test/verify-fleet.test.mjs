import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// The script runs on import (network + argv), so pull the regex literal out of its source.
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
