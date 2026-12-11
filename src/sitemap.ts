import { SaxesParser } from 'saxes';

export function siteUrl(raw: string, host: string) {
  if (raw.length > 2048) return null;
  try {
    const url = new URL(raw);
    if (
      url.protocol === 'https:' &&
      !url.port &&
      !url.username &&
      !url.password &&
      !url.hash &&
      (url.hostname === host || url.hostname === 'www.' + host)
    )
      return url;
  } catch {
    /* Invalid or relative URLs cannot be submitted. */
  }
  return null;
}

export function parseSitemap(xml: string, host: string, limit = 5000) {
  const parser = new SaxesParser({ xmlns: true });
  const stack: string[] = [];
  const entries = new Map<string, string>();
  let root = '',
    loc = '',
    lastmod = '',
    value = '',
    truncated = false;
  parser.on('doctype', () => {
    throw Error('Sitemap DTD unsupported');
  });
  parser.on('opentag', (tag) => {
    stack.push(tag.local);
    if (stack.length === 1) {
      root = tag.local;
      if (root !== 'sitemapindex' && root !== 'urlset') throw Error('Expected sitemap XML');
    }
    if (stack.length === 2) {
      loc = '';
      lastmod = '';
    }
    if (stack.length === 3) value = '';
  });
  function append(text: string) {
    if (stack.length === 3) value += text;
  }
  parser.on('text', append);
  parser.on('cdata', append);
  parser.on('closetag', () => {
    const name = stack.pop();
    if (stack.length === 2) {
      if (name === 'loc') loc = value.trim();
      if (name === 'lastmod') lastmod = value.trim();
    }
    if (stack.length === 1 && name === (root === 'urlset' ? 'url' : 'sitemap')) {
      const url = siteUrl(loc, host);
      if (!url) throw Error('Invalid or foreign sitemap location');
      if (entries.size < limit || entries.has(url.href)) entries.set(url.href, lastmod);
      else truncated = true;
    }
  });
  parser.write(xml).close();
  return { index: root === 'sitemapindex', entries, truncated };
}
