import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
const crate = fileURLToPath(new URL('../crates/html2md-wasm/', import.meta.url));
const target = crate + 'target';
execFileSync(
  'cargo',
  ['build', '--locked', '--release', '--target', 'wasm32-unknown-unknown', '--target-dir', target],
  { cwd: crate, stdio: 'inherit' },
);
const artifact = target + '/wasm32-unknown-unknown/release/html2md_wasm.wasm';
const size = statSync(artifact).size;
if (size >= 150000) throw new Error('WASM exceeds size budget: ' + size);
const out = new URL('../src/wasm/', import.meta.url);
mkdirSync(out, { recursive: true });
copyFileSync(artifact, new URL('html2md_wasm.wasm', out));
console.log('src/wasm/html2md_wasm.wasm — ' + size + ' bytes');
