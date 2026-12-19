import module from './html2md_wasm.wasm';
interface Abi {
  memory: WebAssembly.Memory;
  alloc(n: number): number;
  dealloc(p: number, n: number): void;
  last_len(): number;
  html_to_markdown(a: number, b: number, c: number, d: number): number;
  search_markdown(a: number, b: number, c: number, d: number, max: number): number;
}
const wasm = new WebAssembly.Instance(module).exports as unknown as Abi;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
function run(a: string | Uint8Array, b: string, limit?: number): string {
  const first = typeof a === 'string' ? encoder.encode(a) : a,
    second = encoder.encode(b);
  const x = wasm.alloc(first.length),
    y = wasm.alloc(second.length);
  try {
    const memory = new Uint8Array(wasm.memory.buffer);
    memory.set(first, x);
    memory.set(second, y);
    const p =
      limit === undefined
        ? wasm.html_to_markdown(x, first.length, y, second.length)
        : wasm.search_markdown(x, first.length, y, second.length, limit);
    const n = wasm.last_len();
    try {
      return decoder.decode(new Uint8Array(wasm.memory.buffer, p, n));
    } finally {
      wasm.dealloc(p, n);
    }
  } finally {
    wasm.dealloc(x, first.length);
    wasm.dealloc(y, second.length);
  }
}
export interface Page {
  limited?: true;
  title: string;
  description: string;
  image: string;
  canonical: string;
  markdown: string;
  tokens: number;
}
export function convert(html: string | Uint8Array, url: string): Page {
  return JSON.parse(run(html, url));
}
export function rank(corpus: string, query: string, limit = 8): string {
  return run(corpus, query, limit);
}
