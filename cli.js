#!/usr/bin/env node
// node cli.js <address> [--pages 10] [--shots folder]
// Prints short last lines. Exit code: 0 none found, 1 some found, 2 the scan or a page failed.
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { scan } from './scan.js';

const usage = 'Usage: node cli.js <address> [--pages 10] [--shots folder]';
let input, values;
try {
  ({ positionals: [input], values } = parseArgs({ allowPositionals: true, options: { pages: { type: 'string', default: '10' }, shots: { type: 'string' } } }));
} catch (err) { console.error(`${err.message}\n${usage}`); process.exit(2); }
const limit = Number(values.pages);
if (!input || !(Number.isInteger(limit) && limit > 0)) { console.error(usage); process.exit(2); }

// localhost and IP addresses are your own machine or network: no guard, http by default.
const local = /^(https?:\/\/)?(localhost|\d+\.\d+\.\d+\.\d+|\[[\da-f:.]+\])(:\d+)?(\/|$)/i.test(input);
if (local && !/^https?:/i.test(input)) input = 'http://' + input;
if (values.shots) fs.mkdirSync(values.shots, { recursive: true });

const found = new Map(); // "width|text" -> first hit and how many pages show it
let n = 0, failed = 0;
try {
  await scan(input, (ev, d) => {
    if (ev === 'pages') console.log(`Scanning ${d.pages.length} of ${d.total} pages`);
    if (ev === 'page' && !d.ok) { failed++; console.log(`Did not load: ${d.url} (${d.error})`); }
    if (ev !== 'finding') return;
    const f = found.get(d.id) || { ...d, pages: new Set() };
    f.pages.add(d.url);
    found.set(d.id, f);
  }, undefined, {
    local, limit,
    maxShots: values.shots ? Infinity : -1,
    shot: async (buf) => { const file = path.join(values.shots, `${++n}.jpg`); fs.writeFileSync(file, buf); return file; },
  });
} catch (err) { console.error(err.message); process.exit(2); }

for (const f of found.values()) {
  console.log(`\n${f.viewport}  "${f.lastLine}"${f.pages.size > 1 ? `  on ${f.pages.size} pages` : ''}\n  ${f.text.slice(0, 120)}\n  ${f.url}  ${f.selector}${f.img ? `\n  ${f.img}` : ''}`);
}
console.log(`\n${found.size} short last lines`);
process.exitCode = failed ? 2 : found.size ? 1 : 0;
