import module from './html2md_wasm.wasm';
interface Abi {
  memory: WebAssembly.Memory;
  alloc(n: number): number;
  dealloc(p: number, n: number): void;
  last_len(): number;
  html_to_markdown(a: number, b: number, c: number, d: number): number;
  search_markdown(a: number, b: number, c: number, d: number, max: number): number;
}
const load = () => new WebAssembly.Instance(module).exports as unknown as Abi;
let wasm = load();
const encoder = new TextEncoder();
const decoder = new TextDecoder();
function run(a: string | Uint8Array, b: string, limit?: number): string {
  const first = typeof a === 'string' ? encoder.encode(a) : a,
    second = encoder.encode(b);
  try {
    const x = wasm.alloc(first.length);
    const y = wasm.alloc(second.length);
    const memory = new Uint8Array(wasm.memory.buffer);
    memory.set(first, x);
    memory.set(second, y);
    const p =
      limit === undefined
        ? wasm.html_to_markdown(x, first.length, y, second.length)
        : wasm.search_markdown(x, first.length, y, second.length, limit);
    const n = wasm.last_len();
    const text = decoder.decode(new Uint8Array(wasm.memory.buffer, p, n));
    wasm.dealloc(p, n);
    wasm.dealloc(y, second.length);
    wasm.dealloc(x, first.length);
    return text;
  } catch (error) {
    // Rust aborts on panic without unwinding. Freeing into that instance could trap again and hide this error, so drop it whole.
    wasm = load();
    throw error;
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
export function rank(corpus: string | Uint8Array, query: string, limit = 8): string {
  return run(corpus, query, limit);
}
