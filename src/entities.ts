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

export function entityScript(group: Site['entityGroup']) {
  if (!group) return '';
  const json = JSON.stringify({ '@context': 'https://schema.org', ...entities[group] });
  return (
    '<script type="application/ld+json" data-agent-edge="entity">' +
    json.replaceAll('<', '\\u003c') +
    '</script>'
  );
}
