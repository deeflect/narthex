import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { runIndexNow } from '../src/indexnow.ts';

const { values } = parseArgs({ options: { hosts: { type: 'string' } } });
const dir = fileURLToPath(new URL('../.local/indexnow-dry-run/', import.meta.url));
await mkdir(dir, { recursive: true });
const store = {
  async get(key) {
    try {
      return JSON.parse(await readFile(dir + key + '.json', 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  },
  put() {
    throw Error('Dry run attempted to write KV');
  },
};
const reports = await runIndexNow(
  { INDEXNOW_STATE: store },
  { dryRun: true, hosts: values.hosts?.split(',') },
);
if (!reports.length) throw Error('No configured IndexNow hosts matched');
for (const { host, status, eligible = [], pages, preview } of reports) {
  if (status === 'baseline') await writeFile(dir + 'v1:' + host + '.json', JSON.stringify(preview));
  console.log(
    host +
      ': ' +
      status +
      (pages === undefined ? '' : ', ' + pages + ' sitemap URLs, ' + eligible.length + ' would submit'),
  );
  for (const url of eligible) console.log('  ' + url);
  if (!preview) process.exitCode = 1;
}
