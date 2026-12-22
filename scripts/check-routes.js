// Fails if a build would stop serving a route the registry has published.
//
//   node scripts/check-routes.js --previous <manifest.json path or URL> [--current dist/manifest.json]
//
// GOVERNANCE.md promises "Routes are permanent" and "A build that would break
// one of these fails CI". This is that check. It compares the file list of the
// published manifest (normally https://0xcounting.github.io/FAR/manifest.json)
// with the new build's, and lists every path that would disappear.
//
// Proof files are not in the manifest; each manifest path has one, so checking
// the manifest covers them. A route that has to go away on purpose is a
// breaking change (GOVERNANCE.md, Stability) and is not something this script
// can be told to allow.
import { readFileSync } from 'node:fs';

const arg = (name, fallback) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : fallback; };
const previous = arg('--previous');
const current = arg('--current', 'dist/manifest.json');
if (!previous) {
  console.error('usage: node scripts/check-routes.js --previous <manifest.json path or URL> [--current dist/manifest.json]');
  process.exit(2);
}

async function load(src) {
  if (!/^https?:\/\//.test(src)) return JSON.parse(readFileSync(src, 'utf8'));
  let last;
  for (let i = 0; i < 3; i++) {
    try {
      const res = await fetch(src, { headers: { 'user-agent': 'far-check-routes (+https://github.com/0xcounting/FAR)' } });
      if (res.ok) return res.json();
      last = new Error(`${src}: HTTP ${res.status}`);
    } catch (e) { last = e; }
    await new Promise((r) => setTimeout(r, 5000 * (i + 1)));
  }
  throw last;
}

const [prev, curr] = await Promise.all([load(previous), load(current)]);
const now = new Set(curr.files.map((f) => f.path));
const gone = prev.files.map((f) => f.path).filter((p) => !now.has(p)).sort();

const byKind = {};
for (const p of gone) { const k = p.includes('/') ? p.slice(0, p.indexOf('/')) : '(root)'; byKind[k] = (byKind[k] ?? 0) + 1; }

console.log(`routes: published ${prev.files.length} (${prev.version}), built ${curr.files.length} (${curr.version}), missing ${gone.length}`);
if (gone.length) {
  console.log(`missing by kind: ${JSON.stringify(byKind)}`);
  for (const p of gone.slice(0, 50)) console.log(`  - ${p}`);
  if (gone.length > 50) console.log(`  ... and ${gone.length - 50} more`);
  console.log('A published route must keep resolving (GOVERNANCE.md, Stability). If upstream dropped it,');
  console.log('run scripts/update-history.js so the build keeps it as a delisted record.');
  process.exit(1);
}
