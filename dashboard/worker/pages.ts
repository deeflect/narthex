import { limitedBytes, limitedText } from "../../client/agent-edge.ts";
import { parseSitemap } from "../../src/sitemap.ts";
import { siteFor } from "../../src/sites.ts";
import type { Check, Door, Page } from "../src/lib/api.ts";
import { Failure } from "./analytics.ts";

const agent = "Narthex/1.0 (+https://narthex.sh/)";
const html = "text/html,application/xhtml+xml,*/*;q=0.8";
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
    if (url.protocol !== "https:" || url.port || url.username || url.password || !hostname(url.hostname) || !allow(url.hostname))
      throw new Failure("no_answer", 502);
    let res: Response;
    try {
      res = await fetch(url, { redirect: "manual", headers: { Accept: accept, "User-Agent": agent }, signal: AbortSignal.timeout(10_000) });
    } catch {
      throw new Failure("no_answer", 502);
    }
    const next = res.headers.get("Location");
    if (![301, 302, 303, 307, 308].includes(res.status) || !next) return { res, url };
    void res.body?.cancel().catch(() => {});
    try {
      url = new URL(next, url);
    } catch {
      throw new Failure("no_answer", 502);
    }
  }
  throw new Failure("no_answer", 502);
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
  const [plain, asked] = await Promise.all([get(target.href, html, sameSite(host)), get(target.href, "text/markdown", sameSite(host))]);
  if (plain.res.status !== 200 || asked.res.status !== 200) throw new Failure("no_answer", 502);
  if (/^text\/(?:x-)?markdown$/.test(type(plain.res))) throw new Failure("already_markdown", 422);
  if (type(plain.res) !== "text/html") throw new Failure("not_html", 422);
  if (type(asked.res) !== "text/markdown") throw new Failure("failed", 502);
  const [page, markdown] = await Promise.all([limitedBytes(plain.res, 8 << 20), limitedBytes(asked.res)]);
  if (!page || !markdown) throw new Failure("failed", 502);
  return { url: plain.url.href, html: page.length, md: markdown.length, markdown: new TextDecoder().decode(markdown) };
}

export async function check(domain: string): Promise<Check> {
  const any = () => true;
  const page = async () => {
    const { res } = await get("https://" + domain + "/", html, any);
    return res.status === 200 && type(res) === "text/html" ? ((await limitedBytes(res, 8 << 20))?.length ?? null) : null;
  };
  const sitemap = async () => {
    const bare = domain.replace(/^www\./, "");
    const load = async (href: string) => {
      const { res } = await get(href, "*/*", any),
        text = res.status === 200 ? await limitedText(res, 4 << 20) : null;
      return text === null ? null : parseSitemap(text, bare, 50_000);
    };
    const root = await load("https://" + domain + "/sitemap.xml");
    if (!root?.index) return root ? root.entries.size : null;
    const parts = await Promise.all([...root.entries.keys()].slice(0, 10).map((href) => load(href).catch(() => null)));
    return parts.reduce((n, p) => n + (p && !p.index ? p.entries.size : 0), 0);
  };
  const [size, pages] = await Promise.all([page().catch(() => null), sitemap().catch(() => null)]);
  return { domain, sitemap: pages, html: size };
}

export async function connected(domain: string) {
  const { res } = await get("https://" + domain + "/", "text/markdown", () => true);
  void res.body?.cancel().catch(() => {});
  return res.headers.get("X-Agent-Edge") === "1";
}

/** The site's own icon. The headers keep an SVG inert even when it is opened directly. */
export async function icon(host: string) {
  const home = await get("https://" + host + "/", html, sameSite(host));
  const found: { href: string; rank: number }[] = [];
  if (type(home.res) === "text/html")
    await new HTMLRewriter()
      .on('link[rel~="icon"], link[rel="apple-touch-icon"]', {
        element(el) {
          const href = el.getAttribute("href");
          if (href) found.push({ href, rank: /\.svg\b/i.test(href) ? 0 : el.getAttribute("rel") === "apple-touch-icon" ? 1 : 2 });
        },
      })
      .transform(home.res)
      .arrayBuffer();
  else void home.res.body?.cancel().catch(() => {});
  for (const { href } of [...found.sort((a, b) => a.rank - b.rank).slice(0, 3), { href: "/favicon.ico" }]) {
    try {
      const { res } = await get(new URL(href, home.url).href, "image/*", sameSite(host));
      const body = res.status === 200 && type(res).startsWith("image/") ? await limitedBytes(res, 512 << 10) : null;
      if (body?.length)
        return new Response(body, {
          headers: {
            "Content-Type": type(res),
            "Cache-Control": "private, max-age=86400",
            "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
            "X-Content-Type-Options": "nosniff",
          },
        });
      if (!body) void res.body?.cancel().catch(() => {});
    } catch {
      /* Try the next one. */
    }
  }
  throw new Failure("not_found", 404);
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
