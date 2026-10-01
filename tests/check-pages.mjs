#!/usr/bin/env node
// Before you deploy: every {{PLACEHOLDER}} in the policy pages must be filled in. Meta reads these pages.
//   npm run check:pages
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pages = ['index.html', 'privacy/index.html', 'data-deletion/index.html', 'terms/index.html'];
let left = 0;
for (const p of pages) {
  const found = [...new Set(readFileSync(join(root, p), 'utf8').match(/\{\{[A-Z_]+\}\}/g) || [])];
  if (found.length) {
    left += found.length;
    console.log(`${p}: still has ${found.join(', ')}`);
  }
}
if (left) {
  console.log('\nFill them in (docs/PRIVACY-PAGES.md), then run this again.');
  process.exit(1);
}
console.log('pages: no placeholders left');
