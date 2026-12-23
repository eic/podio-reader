// Downloads the test files that podio and EDM4hep themselves test against
// (their CMake ExternalData inputs, addressed by MD5) into
// test-data/official/ (gitignored); the list is test-data/official-files.json.
// The specs that use them skip when they are absent.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const { server, files } = JSON.parse(readFileSync(resolve(here, '..', 'test-data', 'official-files.json'), 'utf8'));

const dir = resolve(here, '..', 'test-data', 'official');
const md5 = bytes => createHash('md5').update(bytes).digest('hex');

mkdirSync(dir, { recursive: true });
for (const { project, name, md5: hash } of files) {
  const path = resolve(dir, name);
  if (existsSync(path) && md5(readFileSync(path)) === hash) {
    console.log(`${name}: present`);
    continue;
  }
  const response = await fetch(`${server}/${project}/${hash}`);
  if (!response.ok) throw new Error(`${name}: HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (md5(bytes) !== hash) throw new Error(`${name}: MD5 mismatch`);
  writeFileSync(path, bytes);
  console.log(`${name}: ${bytes.length} bytes`);
}
