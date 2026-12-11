# Narthex

**The front hall for AI agents.**

One **126 KB** zero-dependency pure Rust/WASM Cloudflare Worker you deploy once in front of 1 or 50+ websites to make them AI- and agent-native on Cloudflare's **Free zone plan** (`$0/zone/mo` vs `$20/zone/mo` Cloudflare Pro and `$0.75/1k` Cloudflare AI Search).

[Website](https://narthex.sh) · [Quick start](https://narthex.sh/docs) · [Compare](https://narthex.sh/compare) · [AGPL-3.0](LICENSE) + [Commercial License](COMMERCIAL-LICENSE.md)

---

## Measured on 23 live sites

- **141.7M** tokens saved (`621.3 MB` HTML → `54.6 MB` Markdown · `91.2%` fleet avg · `94.8%` flagship)
- **86,499** live Worker calls · **0** errors
- **2.05 ms** average edge CPU (`0.97 ms` Service Binding RPC) · **1.3 MB** WASM heap
- **$0/zone**: ~2.6M req/mo fits inside Workers Paid's included 10M requests + 30M CPU-ms (`$5/mo` account total); past 10M requests/mo marginal cost is **`$0.34/1M`**

## What Narthex does at the edge

- **Live HTML → clean GFM Markdown (`Accept: text/markdown`)**: Strips `<script>`, `<style>`, `<svg>`, nav, footer, and hidden elements; emits YAML frontmatter (`title`, `description`, `image`, `url`, `agent` search block), `x-markdown-tokens`, `X-Markdown-Reduction`, `Vary: Accept`, weak `ETag` + **`304 Not Modified`**, and a bounded per-isolate LRU cache keyed by `url + ETag`.
- **SEO-safe `.md` twins + per-page discovery**: Emits `<link rel="alternate" type="text/markdown" href="/...md">` + HTTP `Link:` on HTML pages, serves real static `.md` files first, converts missing `.md` suffixes on the fly, and adds **`X-Robots-Tag: noindex`** so `.md` twins never compete with canonical HTML in search engines.
- **Free Rust BM25 Search (`/.well-known/search?q={query}`) + WebMCP**: Indexes each site's `/llms-full.txt` or `/llms.txt` in `<0.2 ms` CPU (5-min isolate cache) and optionally registers `search_site` via `document.modelContext`.
- **Smart Agent `404` Recovery**: When an agent hits a hallucinated or moved URL (`Accept: text/markdown`), returns `404 text/markdown` with top-5 BM25 matching pages.
- **Declarative `/.well-known/*` opt-ins per domain**: `Content-Signal` (`robots.txt` + header), RFC 8288 `Link` headers, RFC 9727 `api-catalog`, OpenAPI 3.1, MCP Server Card (SEP-2127), Agent Skills Discovery (`index.json` with SHA-256 digests), ARD (`ai-catalog.json`), RFC 8414 OAuth metadata, and opt-in auto-`/llms.txt` fallback.
- **Zero-cost AI Telemetry (Cloudflare Analytics Engine)**: Logs AI crawlers (`ClaudeBot`, `OAI-SearchBot`, `PerplexityBot`, `ChatGPT-User`, `GPTBot`), search queries, HTML→MD token savings, and AI engine referrals — no cookies, no PII.
- **Anti-spam Daily Auto-IndexNow (Cron + KV)**: Diffs sitemaps once daily, bootstraps silently, ignores bulk rebuild `<lastmod>` bumps, enforces 24h per-URL cooldowns, and honors `429 Retry-After`.

---

## Quick start

Requires Node 22.19+ and Rust with `wasm32-unknown-unknown` installed.

```sh
git clone https://github.com/deeflect/narthex
cd narthex
npm ci
cargo test --manifest-path crates/html2md-wasm/Cargo.toml
npm run build:wasm
npm test
cp cloudflare.config.example.ts cloudflare.config.ts   # or cp wrangler.example.jsonc wrangler.jsonc
cf auth login
cf deploy
```

### Connect a site

1. **Existing Cloudflare Worker (Service Binding — 0 ms in-process RPC, free static assets):**
   Bind `AGENT_EDGE` in `cloudflare.config.ts` (`AGENT_EDGE: bindings.worker({ worker: "narthex" })`) and wrap `fetch` with [`client/agent-edge.ts`](client/agent-edge.ts):
   ```ts
   import { withAgentEdge } from './agent-edge';
   export default {
     fetch(request: Request, env: Env, ctx: ExecutionContext) {
       return withAgentEdge(request, env, (req) => handleSite(req, env, ctx));
     },
   };
   ```
   Leave Cloudflare `Workers Cache` (`cache.enabled`) **off** on Static Assets Workers so static exclusions (`run_worker_first`) and Service Bindings stay free.
2. **Cloudflare Pages or proxied origin (zero repo edits):**
   Add `triggers.fetch({ pattern: "example.com/*", zone: "example.com" })` in `cloudflare.config.ts` (or `routes` in `wrangler.jsonc`). Narthex normalizes upstream `Accept` to `text/html` so Tiered Caching never caches Markdown for browsers.

### Verify & inspect

```sh
npm run verify:fleet -- --domains example.com --scan   # direct probes + OAI-SearchBot check + isitagentready.com
npm run stats -- --days 7                              # Analytics Engine SQL report via cf CLI
npm run indexnow:dry-run                               # preview daily sitemap diff without submitting
```

## License

Dual-licensed under **[GNU AGPL-3.0](LICENSE)** (free for open-source and unmodified self-hosting) and a **[Commercial License](COMMERCIAL-LICENSE.md)** for proprietary modifications, white-labeling, or enterprise compliance (`hi@deeflect.com`).
