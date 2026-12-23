---
name: narthex-setup
description: Deploy Narthex on Cloudflare Workers and connect a domain for live Accept: text/markdown negotiation, edge BM25 search, /.well-known/mcp, NLWeb /.well-known/ask, /.well-known/poppy.json, and 404 recovery ($0/zone, no Rust required).
---

# Narthex Setup

Prebuilt `src/wasm/html2md_wasm.wasm` is bundled in `deeflect/narthex`. Skip Rust unless editing `crates/html2md-wasm`.

1. `git clone https://github.com/deeflect/narthex && cd narthex && npm ci`
2. `npm run init -- --domain <domain> --name "<Site Name>" --zone-route` (omit `--zone-route` for Service Binding via `client/agent-edge.ts`; add `--auto-llms` if the site lacks `/llms.txt`; pass paths behind Cloudflare Access or a WAF rule as `--private /internal,/staff`, because Narthex reads pages past both).
3. `npm test`
4. `cf auth login && cf deploy`
5. `npm run verify:fleet -- --domains <domain> --scan`
