<p align="left">
  <a href="https://narthex.sh">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset=".github/assets/logo-dark.svg" />
      <source media="(prefers-color-scheme: light)" srcset=".github/assets/logo-light.svg" />
      <img alt="Narthex" src=".github/assets/logo-light.svg" height="32" />
    </picture>
  </a>
</p>

<p align="left">
  <strong>The front hall for AI agents.</strong><br />
  One <strong>126 KB</strong> zero-dependency Rust/WASM Cloudflare Worker that serves clean Markdown, edge BM25 search, <code>/.well-known/*</code> discovery, and agent 404 recovery across 1 to 50+ sites for <strong>$0/zone</strong>.
</p>

<p align="left">
  <a href="https://narthex.sh"><img src="https://img.shields.io/badge/site-narthex.sh-1B1317?style=flat-square&labelColor=F7F5F6" alt="narthex.sh" /></a>
  <a href="https://narthex.sh/docs"><img src="https://img.shields.io/badge/wasm-126%20KB%20·%200%20deps-1B1317?style=flat-square&labelColor=F7F5F6" alt="126 KB WASM" /></a>
  <a href="https://narthex.sh/compare"><img src="https://img.shields.io/badge/cost-$0%2Fzone-C4006A?style=flat-square&labelColor=1B1317" alt="$0/zone" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0%20%2B%20Commercial-1B1317?style=flat-square&labelColor=F7F5F6" alt="AGPL-3.0 + Commercial" /></a>
</p>

<p align="center">
  <a href="https://narthex.sh">
    <img src=".github/assets/banner.jpg" alt="Narthex — The front hall for AI agents. 94.8% HTML stays outside, 5.2% arrives as text/markdown." width="100%" />
  </a>
</p>

<p align="center">
  <a href="https://narthex.sh">Website</a> &nbsp;·&nbsp;
  <a href="https://narthex.sh/docs">Quick start</a> &nbsp;·&nbsp;
  <a href="https://narthex.sh/compare">Compare</a> &nbsp;·&nbsp;
  <a href="COMMERCIAL-LICENSE.md">Commercial license</a>
</p>

---

## Measured on 23 live sites

Queried directly from Cloudflare Workers SQL (`events.workersInvocations`) and Analytics Engine (`agent_edge_events`):

| Metric | Measured | Notes |
| --- | ---: | --- |
| **Tokens saved** | **141.7M** | `621.3 MB` HTML → `54.6 MB` Markdown (`91.2%` fleet avg · `94.8%` flagship) |
| **Worker calls** | **86,499** | `83,198` Service Binding RPC · `3,300` Zone Route · `0` errors (24 h) |
| **Avg edge CPU** | **2.05 ms** | `0.97 ms` RPC · `2.73 ms` Zone Route · `1.3 MB` WASM heap |
| **Cost** | **$0/zone** | `~2.6M req/mo` fits inside `$5/mo` Workers Paid (`$0.34/1M` past 10M) |

---

## One door, every site behind it

<p align="center">
  <img src=".github/assets/plate-received.png" alt="Live Accept: text/markdown response with frontmatter, x-markdown-tokens, x-markdown-reduction, and Content-Signal headers." width="100%" />
</p>

| Capability | What runs at the edge |
| --- | --- |
| **Markdown negotiation** | Converts HTML → GFM on `Accept: text/markdown` or `.md` URLs with YAML frontmatter, `x-markdown-tokens`, `Vary: Accept`, weak `ETag` + `304`, and `X-Robots-Tag: noindex` on `.md` twins |
| **Edge BM25 search** | `/.well-known/search?q={query}` in Rust/WASM over `/llms-full.txt` or `/llms.txt` in `<0.2 ms` CPU, plus optional WebMCP `document.modelContext` registration |
| **Agent 404 recovery** | Missing URLs requested as Markdown return `404 text/markdown` with the top 5 BM25 matching pages |
| **Opt-in discovery** | `Content-Signal`, RFC 8288 `Link` headers, RFC 9727 `api-catalog`, OpenAPI 3.1, MCP Server Card (`SEP-2127`), Agent Skills Discovery (`SHA-256`), ARD (`ai-catalog.json`), RFC 8414 OAuth metadata, auto-`/llms.txt` |
| **AI bot telemetry** | Zero-cookie Analytics Engine logging for `ClaudeBot`, `OAI-SearchBot`, `PerplexityBot`, `ChatGPT-User`, `GPTBot`, `ShapBot` (Parallel), `ExaSearchBot`, `KeenableBot`, Meta crawlers, search queries, token savings, and AI referrals |
| **Anti-spam IndexNow** | Daily sitemap-diff cron backed by KV: silent bootstrap, bulk-rebuild guard, 24 h per-URL cooldown, `429 Retry-After` compliance |

> **Trailing slashes:** some crawlers drop the final `/` and spend a request on your `301`. If your site redirects `/page` to `/page/`, add a Cloudflare URL rewrite that appends the slash when `Accept` starts with `text/markdown`. Leave the redirect in place for HTML.

---

## Against paid alternatives

| | **Narthex** | Cloudflare Pro | Cloudflare AI Search | Firecrawl / Jina |
| --- | --- | --- | --- | --- |
| **Price** | **`$0/zone`** | `$20/zone/mo` | `$0.75/1k` | Per-page credit |
| **50 sites / mo** | **`$5/mo` account** | `$1,000/mo` | Usage-based | Usage-based |
| **Markdown negotiation** | **✓** | ✓ | – | – |
| **Edge BM25 search** | **✓** | – | ✓ | – |
| **Agent 404 recovery** | **✓** | – | – | – |
| **Well-known discovery** | **✓** | – | – | – |
| **AI bot telemetry** | **✓** | – | – | – |
| **Footprint** | **`126 KB` WASM** | Closed edge | Managed SaaS | External API |
| **License** | **`AGPL-3.0`** | Proprietary | Proprietary | SaaS / mixed |

---

## Quick start

Requires Node `22.19+` and Rust with the `wasm32-unknown-unknown` target.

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

#### 1. Service Binding (existing Cloudflare Worker — `0 ms` in-process RPC)

```ts
// cloudflare.config.ts
import { defineConfig, bindings } from 'cf/config';

export default defineConfig({
  worker: {
    env: { AGENT_EDGE: bindings.worker({ worker: 'narthex' }) },
  },
});
```

Wrap your Worker's `fetch` handler with [`client/agent-edge.ts`](client/agent-edge.ts):

```ts
import { withAgentEdge } from './agent-edge';

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    return withAgentEdge(request, env, (req) => handleSite(req, env, ctx));
  },
};
```

> Leave Cloudflare `Workers Cache` (`cache.enabled`) **off** on Static Assets Workers so static exclusions (`run_worker_first`) and Service Bindings stay free.

#### 2. Zone Route (Cloudflare Pages or proxied origin — zero repo edits)

```ts
// cloudflare.config.ts
import { defineConfig, triggers } from 'cf/config';

export default defineConfig({
  worker: {
    triggers: [triggers.fetch({ pattern: 'example.com/*', zone: 'example.com' })],
  },
});
```

Narthex normalizes upstream `Accept` to `text/html` so Tiered Caching never caches Markdown for browsers.

### Pages behind Cloudflare Access or a WAF rule

A Worker reads pages from the same zone straight from the origin, past Access and WAF rules. If you protect only some paths of a site, list them in `src/sites.ts`, or a `.md` address can return a page Access would have stopped:

```ts
'example.com': { privatePaths: ['/internal', '/staff'] },
```

Each entry is a prefix, so `/internal` also covers `/internal.md` and `/internal/reports`. `/api`, `/admin`, `/auth`, `/account` and `/app` are always left alone. Your origin should still [check the Access token](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/).

### Verify & inspect

```sh
npm run verify:fleet -- --domains example.com --scan   # direct probes + OAI-SearchBot check + isitagentready.com
npm run stats -- --days 7                              # Analytics Engine SQL report via cf CLI
npm run indexnow:dry-run                               # preview daily sitemap diff without submitting
```

---

## License

Dual-licensed under **[GNU AGPL-3.0](LICENSE)** (free for open-source and unmodified self-hosting) and a **[Commercial License](COMMERCIAL-LICENSE.md)** for proprietary modifications, white-labeling, or enterprise compliance (`hi@deeflect.com`).
