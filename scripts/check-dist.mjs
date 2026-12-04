import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join, extname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const REQUIRED = [
  'index.html',
  'cv/index.html',
  'blog/index.html',
  'tutorials/index.html',
  'rss.xml',
  '404.html',
];
const BINARY = new Set(['.woff', '.woff2', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico']);
const TEXT = new Set(['.html', '.xml', '.js', '.mjs', '.css', '.txt', '.json', '.svg']);
const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;

export function findEmails(text) {
  return text.match(EMAIL) ?? [];
}

export function findBadLinks(html, base = '/') {
  const prefix = base.endsWith('/') ? base : base + '/';
  const bare = prefix.slice(0, -1);
  const bad = [];
  for (const m of html.matchAll(/\b(?:href|src)="(\/[^"]*)"/g)) {
    const v = m[1];
    if (v.startsWith('//')) continue;
    if (v.startsWith(prefix) || v === bare) continue;
    bad.push(m[0]);
  }
  return bad;
}

export function findMissing(files, required = REQUIRED) {
  const have = new Set(files);
  return required.filter((f) => !have.has(f));
}

function walk(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)],
  );
}

function main() {
  const dist = resolve('dist');
  const base = process.env.BASE_PATH || '/';
  if (!existsSync(dist)) {
    console.error('check-dist: dist/ not found; run the build first');
    process.exit(1);
  }
  const files = walk(dist);
  const rels = files.map((f) => relative(dist, f).split('\\').join('/'));
  const problems = [];
  for (const r of findMissing(rels)) problems.push(`missing required file: ${r}`);
  files.forEach((f, i) => {
    const ext = extname(f).toLowerCase();
    if (BINARY.has(ext) || !TEXT.has(ext)) return;
    const text = readFileSync(f, 'utf8');
    for (const e of findEmails(text)) problems.push(`${rels[i]}: email found: ${e}`);
    if (ext === '.html') for (const b of findBadLinks(text, base)) problems.push(`${rels[i]}: link outside base ${base}: ${b}`);
  });
  if (problems.length) {
    console.error(problems.join('\n'));
    console.error(`check-dist: FAILED (${problems.length} problems)`);
    process.exit(1);
  }
  console.log(`check-dist: OK (${files.length} files)`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) main();
