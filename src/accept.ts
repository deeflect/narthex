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
export function acceptsMarkdown(value: string | null): boolean {
  if (!value) return false;
  return split(value, ',').some((range) => {
    const [type, ...params] = split(range, ';');
    if (type?.trim().toLowerCase() !== 'text/markdown') return false;
    let weight: number | undefined;
    for (const param of params) {
      if (!param.trim()) continue;
      const match = /^([^\s=]+)=(.+)$/.exec(param.trim());
      if (!match || !token.test(match[1])) return false;
      const [, name, val] = match;
      if (name.toLowerCase() === 'q') {
        if (weight !== undefined || !/^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.test(val)) return false;
        weight = Number(val);
      } else if (!token.test(val) && !quotedValue.test(val)) return false;
    }
    return (weight ?? 1) > 0;
  });
}
