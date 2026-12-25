import { limitedBytes, limitedText } from "../../client/agent-edge.ts";
import { parseSitemap } from "../../src/sitemap.ts";
import { siteFor } from "../../src/sites.ts";
import type { Check, Door, Page } from "../src/lib/api.ts";
import { Failure, Refused } from "./analytics.ts";

const agent = "Narthex/1.0 (+https://narthex.sh/)";
const html = "text/html,application/xhtml+xml,*/*;q=0.8";
const drop = (res: Response) => void res.body?.cancel().catch(() => {});
const type = (res: Response) => (res.headers.get("Content-Type") ?? "").split(";")[0].trim().toLowerCase();

/** A public DNS name: no ports, no addresses, nothing that ends in a number. */
export function hostname(value: string | null) {
  const host = (value ?? "")
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/[/?#].*$/, "")
    .replace(/\.$/, "");
  return host.length < 254 && /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/.test(host) ? host : null;
}
/** Follows redirects by hand, https only, and only to hosts `allow` accepts. */
async function get(href: string, accept: string, allow: (host: string) => boolean) {
  let url = new URL(href);
  for (let hop = 0; hop < 5; hop++) {
    if (url.protocol !== "https:" || url.port || url.username || url.password || !hostname(url.hostname) || !allow(url.hostname)) throw new Refused();
    let res: Response;
    try {
      res = await fetch(url, { redirect: "manual", headers: { Accept: accept, "User-Agent": agent }, signal: AbortSignal.timeout(10_000) });
    } catch {
      throw new Failure("no_answer", 502);
    }
    const next = res.headers.get("Location");
    if (![301, 302, 303, 307, 308].includes(res.status) || !next) return { res, url };
    drop(res);
    try {
      url = new URL(next, url);
    } catch {
      throw new Refused();
    }
  }
  throw new Refused();
}
const sameSite = (host: string) => (other: string) => siteFor(other) !== undefined && siteFor(other) === siteFor(host);

export async function readPage(host: string, path: string): Promise<Page> {
  let target: URL;
  try {
    target = new URL("https://" + host + (path.startsWith("/") ? path : "/" + path));
  } catch {
    throw new Failure("bad_request", 400);
  }
  if (target.hostname !== host || path.length > 1000) throw new Failure("bad_request", 400);
  const both = [get(target.href, html, sameSite(host)), get(target.href, "text/markdown", sameSite(host))];
  try {
    const [plain, asked] = await Promise.all(both);
    if (plain.res.status !== 200 || asked.res.status !== 200) throw new Failure("no_answer", 502);
    if (/^text\/(?:x-)?markdown$/.test(type(plain.res))) throw new Failure("already_markdown", 422);
    if (type(plain.res) !== "text/html") throw new Failure("not_html", 422);
    if (type(asked.res) !== "text/markdown") throw new Failure("failed", 502);
    const [page, markdown] = await Promise.all([limitedBytes(plain.res, 8 << 20), limitedBytes(asked.res)]);
    if (!page || !markdown) throw new Failure("failed", 502);
    return { url: plain.url.href, html: page.length, md: markdown.length, markdown: new TextDecoder().decode(markdown) };
  } catch (err) {
    // One may still be on its way when the other fails.
    for (const one of both)
      void one.then(
        ({ res }) => drop(res),
        () => {},
      );
    throw err;
  }
}

/** The most pages counted for one site. */
const most = 50_000;
export async function check(domain: string): Promise<Check> {
  const any = () => true;
  const page = async () => {
    const { res } = await get("https://" + domain + "/", html, any);
    const body = res.status === 200 && type(res) === "text/html" ? await limitedBytes(res, 8 << 20) : null;
    if (!body) drop(res);
    return body?.length ?? null;
  };
  const sitemap = async () => {
    const bare = domain.replace(/^www\./, "");
    let gone = false;
    const load = async (href: string) => {
      let text: string | null;
      try {
        const { res } = await get(href, "*/*", any);
        text = res.status === 200 ? await limitedText(res, 4 << 20) : null;
        if (text === null) drop(res);
      } catch (err) {
        gone ||= !(err instanceof Refused);
        return null;
      }
      try {
        return text === null ? null : parseSitemap(text, bare, most);
      } catch {
        return null;
      }
    };
    let root: Awaited<ReturnType<typeof load>> = null;
    for (const path of new Set(["/sitemap.xml", siteFor(domain)?.sitemap, "/sitemap-index.xml"]))
      if (path && !root && !gone) root = await load(new URL(path, "https://" + domain).href);
    if (!root?.index) return root ? root.entries.size : null;
    // Two at a time, and only the addresses are kept: each part can be 4 MB.
    const parts = [...root.entries.keys()].slice(0, 10);
    const pages = new Set<string>();
    let read = false;
    const next = async () => {
      for (let href = parts.shift(); href; href = parts.shift()) {
        const part = await load(href);
        if (!part || part.index) continue;
        read = true;
        for (const page of part.entries.keys()) {
          if (pages.size >= most) return;
          pages.add(page);
        }
      }
    };
    await Promise.all([next(), next()]);
    return read ? pages.size : null;
  };
  const [size, pages] = await Promise.all([page().catch(() => null), sitemap()]);
  return { domain, sitemap: pages, html: size };
}

export async function connected(domain: string) {
  const { res } = await get("https://" + domain + "/", "text/markdown", () => true);
  drop(res);
  return res.headers.get("X-Agent-Edge") === "1";
}

const iconResponse = (body: Uint8Array, mime: string) =>
  new Response(body as BodyInit, {
    headers: {
      "Content-Type": mime,
      "Cache-Control": "private, max-age=86400",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
      "X-Content-Type-Options": "nosniff",
    },
  });

/** Decodes an inline `data:image/*` icon, bounded to the same 512 KB cap as fetched ones. */
function dataIcon(href: string) {
  const comma = href.indexOf(",");
  if (comma < 0 || href.length > 700 << 10) return null;
  const parts = href
    .slice(5, comma)
    .split(";")
    .map((p) => p.trim().toLowerCase());
  const mime = parts[0];
  if (!/^image\/[a-z0-9.+-]+$/.test(mime)) return null;
  const raw = href.slice(comma + 1);
  let body: Uint8Array;
  try {
    const decoded = raw.includes("%") ? decodeURIComponent(raw.replace(/%(?![0-9a-fA-F]{2})/g, "%25")) : raw;
    if (parts.slice(1).includes("base64")) {
      const text = atob(decoded.replace(/\s+/g, ""));
      body = Uint8Array.from(text, (c) => c.charCodeAt(0));
    } else {
      body = new TextEncoder().encode(decoded);
    }
  } catch {
    return null;
  }
  return body.length > 0 && body.length <= 512 << 10 ? iconResponse(body, mime) : null;
}

/** The site's own icon. The headers keep an SVG inert even when it is opened directly. */
export async function icon(host: string) {
  const home = await get("https://" + host + "/", html, sameSite(host));
  const found: { href: string; rank: number }[] = [];
  const page = type(home.res) === "text/html" ? await limitedBytes(home.res, 2 << 20) : null;
  if (page)
    await new HTMLRewriter()
      .on('link[rel~="icon"], link[rel="apple-touch-icon"]', {
        element(el) {
          const href = el.getAttribute("href");
          if (href)
            found.push({ href, rank: /\.svg\b|^data:image\/svg\+xml\b/i.test(href.trim()) ? 0 : el.getAttribute("rel") === "apple-touch-icon" ? 1 : 2 });
        },
      })
      .transform(new Response(page))
      .arrayBuffer();
  else drop(home.res);
  const busy = (res: Response) => res.status >= 500 || res.status === 429;
  let down = busy(home.res);
  for (const { href } of [...found.sort((a, b) => a.rank - b.rank).slice(0, 3), { href: "/favicon.ico" }]) {
    const url = URL.parse(href, home.url);
    if (!url) continue;
    if (url.protocol === "data:") {
      const inline = dataIcon(url.href);
      if (inline) return inline;
      continue;
    }
    if (!sameSite(host)(url.hostname)) continue;
    try {
      const { res } = await get(url.href, "image/*", sameSite(host));
      const body = res.status === 200 && type(res).startsWith("image/") ? await limitedBytes(res, 512 << 10) : null;
      if (body?.length) return iconResponse(body, type(res));
      if (!body) drop(res);
      down ||= busy(res);
    } catch (err) {
      // Try the next one.
      down ||= !(err instanceof Refused);
    }
  }
  throw down ? new Failure("no_answer", 502) : new Failure("not_found", 404);
}

export function doors(host: string): Door[] {
  const site = siteFor(host)!;
  return [
    { name: "Markdown pages", path: "Accept: text/markdown", on: site.markdown },
    { name: "Site search", path: "/.well-known/search", on: site.search },
    { name: "llms.txt", path: "/llms.txt", on: site.llmsTxt || !!site.autoLlmsTxt },
    { name: "MCP server card", path: "/.well-known/mcp/server-card.json", on: !!(site.mcp || site.edgeMcp) },
    { name: "Agent skills", path: "/.well-known/agent-skills", on: !!site.skills?.length },
    { name: "API catalog", path: "/.well-known/api-catalog", on: !!site.apiCatalog },
    { name: "Search engine pings", path: "IndexNow", on: !!(site.indexNowKey && site.sitemap) },
    { name: "Questions and answers", path: "/.well-known/ask", on: !!(site.ask || site.edgeMcp) },
    { name: "Agent guide", path: "/agents.md", on: !!site.agentsMd },
  ];
}
