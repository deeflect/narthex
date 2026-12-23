// RFC 9110 lists can contain quoted strings with commas and escaped quotes.
function split(value: string, separator: string): string[] {
  const parts = [];
  let start = 0,
    quoted = false;
  for (let i = 0; i < value.length; i++) {
    const c = value[i];
    if (quoted && c === '\\') i++;
    else if (c === '"') quoted = !quoted;
    else if (!quoted && c === separator) {
      parts.push(value.slice(start, i));
      start = i + 1;
    }
  }
  if (!quoted) parts.push(value.slice(start));
  return parts;
}
const token = /^[!#$%&'*+\-.^_\x60|~0-9A-Za-z]+$/;
const quotedValue = /^"(?:[\t !#-\[\]-~\x80-\xff]|\\[\t !-~\x80-\xff])*"$/;
function quality(params: string[]): number | undefined {
  let weight: number | undefined;
  for (const param of params) {
    if (!param.trim()) continue;
    const match = /^([^\s=]+)=(.+)$/.exec(param.trim());
    if (!match || !token.test(match[1])) return undefined;
    const [, name, val] = match;
    if (name.toLowerCase() === 'q') {
      if (weight !== undefined || !/^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.test(val)) return undefined;
      weight = Number(val);
    } else if (!token.test(val) && !quotedValue.test(val)) return undefined;
  }
  return weight ?? 1;
}

export function mediaWeights(value: string | null, targets: readonly string[]): Map<string, number> {
  const weights = new Map<string, number>();
  if (!value) return weights;
  const set = new Set(targets);
  for (const range of split(value, ',')) {
    const [media, ...params] = split(range, ';');
    const type = media?.trim().toLowerCase();
    if (!type || !set.has(type)) continue;
    const q = quality(params);
    if (q !== undefined) weights.set(type, Math.max(weights.get(type) ?? 0, q));
  }
  return weights;
}

export function acceptsMarkdown(value: string | null): boolean {
  if (!value) return false;
  const weights = mediaWeights(value, ['text/markdown', 'text/html', 'text/*', '*/*']);
  const markdown = weights.get('text/markdown') ?? 0;
  const html = weights.get('text/html') ?? weights.get('text/*') ?? weights.get('*/*') ?? 0;
  return markdown > 0 && markdown >= html;
}
