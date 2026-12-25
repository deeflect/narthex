import type { Site } from './sites';

const entities = {
  example: {
    '@type': 'Organization',
    '@id': 'https://example.com/#org',
    name: 'Example',
    url: 'https://example.com/',
    sameAs: ['https://github.com/example'],
  },
};

const scripts = Object.fromEntries(
  Object.entries(entities).map(([group, entity]) => [
    group,
    '<script type="application/ld+json" data-agent-edge="entity">' +
      JSON.stringify({ '@context': 'https://schema.org', ...entity }).replaceAll('<', '\\u003c') +
      '</script>',
  ]),
);
const entityIds: Record<keyof typeof entities, string> = {
  example: 'https://example.com/#org',
};
export function entityId(group: Site['entityGroup']) {
  return group ? entityIds[group] : '';
}
export function entityScript(group: Site['entityGroup']) {
  return group ? scripts[group] : '';
}
