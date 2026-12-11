import { defineConfig, bindings, triggers } from 'cf/config';

export default defineConfig({
  worker: {
    name: 'narthex',
    entrypoint: './src/index.ts',
    compatibilityDate: '2026-12-01',
    workersDev: false,
    previewUrls: false,
    observability: { enabled: true, headSamplingRate: 0.1 },
    env: {
      // Optional: Cloudflare Analytics Engine dataset for AI bot & token telemetry
      // AGENT_TELEMETRY: bindings.analyticsEngine({ dataset: 'agent_edge_events' }),
      // Optional: KV namespace for daily sitemap-diff IndexNow state
      // INDEXNOW_STATE: bindings.kv({ id: '<your-kv-namespace-id>' }),
    },
    triggers: [
      // Optional: daily sitemap-diff IndexNow cron
      // triggers.scheduled({ schedule: '0 7 * * *' }),
      // Optional: Zone Routes for Cloudflare Pages or proxied origins
      // triggers.fetch({ pattern: 'example.com/*', zone: 'example.com' }),
    ],
  },
});
