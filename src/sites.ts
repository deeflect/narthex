export interface CatalogLink {
  url: string;
  type: string;
  rel: 'item' | 'service-desc' | 'service-doc';
}
interface ServerCard {
  serverInfo: { name: string; version: string };
  description: string;
  url: string;
  transport: { type: string };
  capabilities: { tools: true };
  documentationUrl?: string;
}
export interface Skill {
  name: string;
  description: string;
  instructions: string;
}
export interface Site {
  host: string;
  name?: string;
  contentSignal: string;
  markdown: boolean;
  mdSuffix?: boolean;
  mdDirectoryIndex?: boolean;
  publicOnly?: boolean;
  /** Paths behind Cloudflare Access or a WAF rule. Narthex reads pages straight from the origin, past both. */
  privatePaths?: string[];
  /** Matched against the lowercased routed path when a plain prefix would cover too much. */
  privateRegex?: RegExp;
  /** Answer HEAD for deep Markdown twins at /.well-known/narthex-head/, for a bound client that only handles GET. */
  headBridge?: boolean;
  /** Redirect /sitemap.xml to `sitemap`. */
  redirectSitemap?: boolean;
  autoLlmsTxt?: boolean;
  entityGroup?: 'example';
  indexNowKey?: string;
  serveIndexNowKey?: boolean;
  linkHeaders: boolean;
  search: boolean;
  edgeMcp?: boolean;
  ask?: boolean;
  poppy?: boolean;
  agentsMd?: boolean;
  sitemap: string | false;
  llmsTxt: boolean;
  llmsFullTxt?: string | false;
  apiCatalog?: CatalogLink[];
  /** Example question for the service catalog's ARD entry. */
  apiCatalogQuery?: string;
  openapi?: boolean;
  mcp?: ServerCard;
  skills?: Skill[];
  ard?: boolean;
  webMcp?: boolean;
  oauthServer?: Record<string, unknown>;
  oauthResource?: Record<string, unknown>;
  extraRobotsLines?: string[];
}

export const geoTools: Record<string, string> = {};

const overrides: Record<string, Partial<Site>> = {
  'example.com': {
    name: 'Example',
    entityGroup: 'example',
    indexNowKey: 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6',
    privatePaths: ['/internal'],
    edgeMcp: true,
    ask: true,
    poppy: true,
    agentsMd: true,
    ard: true,
    apiCatalog: [
      { url: 'https://example.com/docs', rel: 'service-doc', type: 'text/html' },
      { url: 'https://example.com/.well-known/search?q={query}', rel: 'item', type: 'text/markdown' },
      { url: 'https://example.com/.well-known/ask?q={query}', rel: 'item', type: 'text/markdown' },
      { url: 'https://example.com/.well-known/mcp', rel: 'item', type: 'application/json' },
    ],
    skills: [
      {
        name: 'example-docs',
        description: 'Search and read documentation on example.com.',
        instructions:
          'Read https://example.com/llms.txt or query https://example.com/.well-known/search?q={query}. Request any page with Accept: text/markdown.',
      },
    ],
  },
  'docs.example.com': {
    entityGroup: 'example',
    llmsFullTxt: '/llms-full.txt',
  },
  'minimal.example.com': {
    autoLlmsTxt: true,
    llmsTxt: false,
    search: false,
    webMcp: false,
    sitemap: false,
  },
};

export const hosts = [
  'example.com',
  'docs.example.com',
  'minimal.example.com',
];

const sites = new Map(
  hosts.map((host) => [
    host,
    {
      host,
      contentSignal: 'ai-train=yes, search=yes, ai-input=yes',
      markdown: true,
      mdSuffix: true,
      linkHeaders: true,
      search: true,
      webMcp: true,
      llmsTxt: true,
      sitemap: '/sitemap.xml',
      ...overrides[host],
    } satisfies Site,
  ]),
);

export function siteFor(hostname: string): Site | undefined {
  return sites.get(hostname.toLowerCase().replace(/^www\./, ''));
}
