import { bindings, defineConfig, triggers } from 'cf/config';

export default defineConfig({
  worker: {
    name: 'narthex',
    entrypoint: './src/index.ts',
    compatibilityDate: '2026-12-01',
    workersDev: false,
    previewUrls: false,
    observability: { enabled: true, headSamplingRate: 0.1 },
    env: {
      // Analytics Engine dataset for AI bot, search, and dashboard telemetry
      AGENT_TELEMETRY: bindings.analyticsEngineDataset({ name: 'agent_edge_events' }),
      // KV namespace for daily sitemap page lists and IndexNow state (auto-provisioned on cf deploy)
      INDEXNOW_STATE: bindings.kv(),
    },
    triggers: [
      // Daily sitemap page-list refresh and optional IndexNow submission
      triggers.scheduled({ schedule: '0 7 * * *' }),
      // Optional: Zone Routes for Cloudflare Pages or proxied origins
      // triggers.fetch({ pattern: 'example.com/*', zone: 'example.com' }),
    ],
  },
});
