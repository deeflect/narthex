// Add selected entries to overrides in src/sites.ts.
// Only enable capabilities a domain genuinely provides.
import type { Site } from './sites';

export const exampleSites: Record<string, Partial<Site>> = {
  'example.com': {
    sitemap: '/sitemap.xml',
    llmsTxt: true,
    search: true,
    webMcp: true,
    markdown: true,
    mdSuffix: true,
    linkHeaders: true,
    contentSignal: 'ai-train=yes, search=yes, ai-input=yes',
    // Optional: built-in edge Streamable HTTP MCP (/.well-known/mcp + auto server-card)
    // edgeMcp: true,
    // Optional: NLWeb-compatible grounded Q&A (/.well-known/ask)
    // ask: true,
    // Optional: Personal Agent Protocol v1.0 (/.well-known/poppy.json)
    // poppy: true,
    // Optional: auto-generated /agents.md guide
    // agentsMd: true,
    // Optional: custom external MCP Server Card (/.well-known/mcp/server-card.json)
    // mcp: {
    //   serverInfo: { name: 'example-mcp', version: '1.0.0' },
    //   description: 'Query Example data over Streamable HTTP.',
    //   url: 'https://api.example.com/mcp',
    //   transport: { type: 'streamable-http' },
    //   capabilities: { tools: true },
    // },
    // Optional: RFC 9727 API Catalog (/.well-known/api-catalog)
    // apiCatalog: [{ url: 'https://api.example.com', rel: 'item', type: 'application/json' }],
    // Optional: Agent Skills Discovery Index (/.well-known/agent-skills/index.json)
    // skills: [{ name: 'example-skill', description: '...', instructions: '...' }],
    // Optional: ARD (/.well-known/ai-catalog.json)
    // ard: true,
  },
};
