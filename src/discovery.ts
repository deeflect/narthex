import { geoTools, type Site, type Skill } from './sites';
import webScript from './webmcp.txt';

const known = '/.well-known/';
const skillRoot = known + 'agent-skills/';
const markdown = 'text/markdown; charset=utf-8';
export const searchPath = known + 'search';
export function searchMeta(host: string) {
  return {
    instructions:
      'Use this search API to find relevant content across this site with keywords or natural-language queries, instead of crawling individual pages. Results are returned in Markdown.',
    endpoint: 'https://' + host + searchPath + '?q={query}',
    method: 'GET',
    documentation: 'https://developers.cloudflare.com/ai-search/how-to/search-for-agents/',
  };
}
export function links(site: Site): string[] {
  if (!site.linkHeaders) return [];
  const items: string[][] = [];
  if (site.sitemap) items.push([site.sitemap, 'sitemap', 'application/xml']);
  if (site.llmsTxt) items.push(['/llms.txt', 'describedby', 'text/markdown']);
  if (site.apiCatalog) items.push([known + 'api-catalog', 'api-catalog', 'application/linkset+json']);
  if (site.mcp) items.push([known + 'mcp/server-card.json', 'service-desc', 'application/json']);
  if (site.skills) items.push([skillRoot + 'index.json', 'describedby', 'application/json']);
  return items.map(([href, rel, type]) => '<' + href + '>; rel="' + rel + '"; type="' + type + '"');
}
function skillText(skill: Skill) {
  return (
    '---\nname: ' +
    skill.name +
    '\ndescription: ' +
    JSON.stringify(skill.description) +
    '\n---\n\n# ' +
    skill.name +
    '\n\n' +
    skill.instructions +
    '\n'
  );
}
const digests = new WeakMap<Skill, Promise<string>>();
export async function sha256(bytes: Uint8Array<ArrayBuffer>) {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return [...hash].map((v) => v.toString(16).padStart(2, '0')).join('');
}
function digest(skill: Skill) {
  let result = digests.get(skill);
  if (!result) {
    result = sha256(new TextEncoder().encode(skillText(skill))).then((hex) => 'sha256:' + hex);
    digests.set(skill, result);
  }
  return result;
}
function openapi(site: Site, origin: string) {
  const urlParam = {
    name: 'url',
    in: 'query',
    required: true,
    schema: { type: 'string', format: 'uri' },
    description: 'Public HTTP(S) page URL.',
  };
  const uaParam = {
    name: 'ua',
    in: 'query',
    required: true,
    style: 'form',
    explode: true,
    schema: { type: 'array', minItems: 1, maxItems: 30, items: { type: 'string' } },
    description: 'Crawler user-agent tokens, one per ua parameter.',
  };
  const text = { type: ['string', 'null'] },
    status = { type: 'integer' },
    bool = { type: 'boolean' };
  const fetched = { finalUrl: text, status, contentType: text, xRobotsTag: text };
  const file = { type: 'object', properties: { ok: bool, url: text, ...fetched, text } };
  const fields = {
    discovery: { origin: text, robots: file, llms: file, sitemap: file, sitemapIndex: file },
    'fetch-text': { ...fetched, text },
    'fetch-headers': { ...fetched, redirected: bool, cacheControl: text },
    'bot-fetch': {
      results: { type: 'array', items: { type: 'object', properties: { ua: text, status } } },
    },
  };
  const response = (description: string, properties: object) => ({
    description,
    content: {
      'application/json': {
        schema: { type: 'object', required: ['ok'], properties: { ok: bool, ...properties } },
      },
    },
  });
  const paths = Object.fromEntries(
    Object.entries(geoTools).map(([name, summary]) => [
      '/api/tools/' + name,
      {
        get: {
          operationId: name.replaceAll('-', '_'),
          summary,
          parameters: name === 'bot-fetch' ? [urlParam, uaParam] : [urlParam],
          responses: {
            '200': response('Tool result', fields[name as keyof typeof fields]),
            '400': response('Invalid input', { error: text }),
          },
        },
      },
    ]),
  );
  return {
    openapi: '3.1.0',
    info: { title: site.host + ' public tools', version: '1.0.0' },
    servers: [{ url: origin }],
    paths,
  };
}
function json(data: unknown, type = 'application/json', cors = false) {
  const headers = new Headers({
    'Content-Type': type,
    'Cache-Control': 'public, max-age=300',
    'X-Content-Type-Options': 'nosniff',
  });
  if (cors) headers.set('Access-Control-Allow-Origin', '*');
  return new Response(JSON.stringify(data), { headers });
}
function ard(site: Site) {
  const origin = 'https://' + site.host;
  const entry = (id: string, displayName: string, type: string, url: string, query: string) => ({
    identifier: 'urn:air:' + site.host + ':' + id,
    displayName,
    type,
    url,
    representativeQueries: [query],
  });
  const entries = [];
  if (site.mcp)
    entries.push(
      entry(
        'server:mcp',
        site.mcp.serverInfo.name,
        'application/mcp-server-card+json',
        origin + known + 'mcp/server-card.json',
        site.mcp.description,
      ),
    );
  for (const skill of site.skills ?? [])
    entries.push(
      entry(
        'skills:' + skill.name,
        skill.name,
        'application/agent-skills+md',
        origin + skillRoot + skill.name + '/SKILL.md',
        skill.description,
      ),
    );
  if (site.openapi)
    entries.push(
      entry(
        'api:tools',
        site.host + ' public tools',
        'application/vnd.oai.openapi+json',
        origin + known + 'openapi.json',
        'What public tools are available on ' + site.host + '?',
      ),
    );
  if (site.apiCatalog)
    entries.push(
      entry(
        'catalog:services',
        site.host + ' service catalog',
        'application/linkset+json',
        origin + known + 'api-catalog',
        'Where can I find the services available at ' + site.host + '?',
      ),
    );
  return {
    specVersion: '1.0',
    host: { displayName: site.host, identifier: 'did:web:' + site.host },
    entries,
  };
}
export async function discover(site: Site, path: string): Promise<Response | null> {
  const origin = 'https://' + site.host;
  if (path === known + 'api-catalog' && site.apiCatalog) {
    const set: Record<string, { href: string; type: string }[]> = {};
    for (const { rel, url, type } of site.apiCatalog) (set[rel] ??= []).push({ href: url, type });
    return json(
      { linkset: [{ anchor: origin + known + 'api-catalog', ...set }] },
      'application/linkset+json',
    );
  }
  if (path === known + 'openapi.json' && site.openapi) return json(openapi(site, origin));
  if (path === known + 'mcp/server-card.json' && site.mcp) return json(site.mcp);
  if (path === known + 'oauth-authorization-server' && site.oauthServer)
    return json(site.oauthServer, 'application/json', true);
  if (path === known + 'oauth-protected-resource' && site.oauthResource)
    return json(site.oauthResource, 'application/json', true);
  if (path === known + 'ai-catalog.json' && site.ard) return json(ard(site), 'application/json', true);
  if (path === known + 'webmcp.js' && site.webMcp)
    return new Response(webScript, {
      headers: {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'public, max-age=300',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  if (!site.skills || !path.startsWith(skillRoot)) return null;
  if (path === skillRoot + 'index.json')
    return json({
      $schema: 'https://schemas.agentskills.io/discovery/0.2.0/schema.json',
      skills: await Promise.all(
        site.skills.map(async (skill) => ({
          name: skill.name,
          description: skill.description,
          type: 'skill-md',
          url: skillRoot + skill.name + '/SKILL.md',
          digest: await digest(skill),
        })),
      ),
    });
  const skill = site.skills.find((s) => path === skillRoot + s.name + '/SKILL.md');
  return skill
    ? new Response(skillText(skill), {
        headers: { 'Content-Type': markdown, 'X-Content-Type-Options': 'nosniff' },
      })
    : null;
}
