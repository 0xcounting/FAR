// Folds the change between two upstream snapshots into data/history.json, so
// every route the registry has published keeps resolving. See src/lib/history.js.
//
//   node scripts/update-history.js --prev <git-rev> [--next <git-rev>] --date YYYY-MM-DD
//
// --prev is the snapshot that was published (normally HEAD, before a refresh
// commits new files). --next defaults to the files in the working tree, which
// is how the refresh job calls it: fetch, replace data/sources/*, then fold.
// --date is the day the newer snapshot was taken.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { gunzipSync } from 'node:zlib';
import { diffSnapshots, EMPTY_HISTORY } from '../src/lib/history.js';

const arg = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; };
const prevRev = arg('--prev');
const nextRev = arg('--next');
const date = arg('--date');
if (!prevRev || !/^\d{4}-\d{2}-\d{2}$/.test(date ?? '')) {
  console.error('usage: node scripts/update-history.js --prev <git-rev> [--next <git-rev>] --date YYYY-MM-DD');
  process.exit(2);
}

const FILES = { coins: 'data/sources/coingecko-coins.json.gz', platforms: 'data/sources/coingecko-platforms.json.gz' };
const read = (rev, path) => JSON.parse(gunzipSync(rev
  ? execFileSync('git', ['show', `${rev}:${path}`], { maxBuffer: 1 << 30 })
  : readFileSync(path)));
const snapshot = (rev) => ({ coins: read(rev, FILES.coins), platforms: read(rev, FILES.platforms) });

const path = 'data/history.json';
const before = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : EMPTY_HISTORY;
const after = diffSnapshots(before, snapshot(prevRev), snapshot(nextRev), date);
writeFileSync(path, JSON.stringify(after, null, 1) + '\n');

const n = (h) => ({
  delisted: Object.keys(h.coins).length,
  renamed: Object.keys(h.formerNames).length,
  resymboled: Object.keys(h.formerSymbols).length,
  retiredDeployments: h.retiredDeployments.length,
});
console.log(`history ${prevRev} -> ${nextRev ?? 'working tree'} (${date}):`, JSON.stringify(n(before)), '->', JSON.stringify(n(after)));
