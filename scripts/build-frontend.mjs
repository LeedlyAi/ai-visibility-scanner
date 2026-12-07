import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve, dirname } from 'node:path';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const source = readFileSync(resolve(root, 'src/scanner.html'), 'utf8');
const shell = readFileSync(resolve(root, 'index.html'), 'utf8');
const payload = /(<script type="__bundler\/template">\s*)([\s\S]*?)(\s*<\/script>)/;
if (!payload.test(shell)) throw new Error('Scanner bundle template was not found.');
// Escape closing tags inside the JSON string so HTML parsing cannot terminate it.
const encoded = JSON.stringify(source).replaceAll('</', '<\\u002F');
const output = shell.replace(payload, (_, before, _old, after) => before + encoded + after);
for (const relative of ['index.html', 'public/index.html']) {
  const path = resolve(root, relative);
  if (process.argv.includes('--check')) {
    if (readFileSync(path, 'utf8') !== output) throw new Error(relative + ' is stale; run node scripts/build-frontend.mjs.');
  } else writeFileSync(path, output);
}
console.log(process.argv.includes('--check') ? 'Frontend bundles match readable source.' : 'Generated index.html and public/index.html from src/scanner.html.');
