// Folds the change between two upstream snapshots into data/history.json, so
// every route the registry has published keeps resolving. See src/lib/history.js.
//
//   node scripts/update-history.js --prev <git-rev> [--next <git-rev>] --date YYYY-MM-DD [--history <path>]
//
// --prev is the snapshot that was published (normally HEAD, before a refresh
// commits new files). --next defaults to the files in the working tree, which
// is how the refresh job calls it: fetch, replace data/sources/*, then fold.
// --date is the day the newer snapshot was taken.
// --max-drop <fraction> refuses (exit 1, nothing written) when more than that
// share of the previous coins vanished in one step: a truncated upstream
// response must not be recorded as thousands of delistings. The daily refresh
// passes 0.02; seeding from months-apart snapshots does not.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { gunzipSync } from 'node:zlib';
import { diffSnapshots, EMPTY_HISTORY } from '../src/lib/history.js';

const arg = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; };
const prevRev = arg('--prev');
const nextRev = arg('--next');
const date = arg('--date');
const maxDrop = arg('--max-drop') === undefined ? null : Number(arg('--max-drop'));
if (!prevRev || !/^\d{4}-\d{2}-\d{2}$/.test(date ?? '')) {
  console.error('usage: node scripts/update-history.js --prev <git-rev> [--next <git-rev>] --date YYYY-MM-DD');
  process.exit(2);
}

const FILES = { coins: 'data/sources/coingecko-coins.json.gz', platforms: 'data/sources/coingecko-platforms.json.gz' };
const read = (rev, path) => JSON.parse(gunzipSync(rev
  ? execFileSync('git', ['show', `${rev}:${path}`], { maxBuffer: 1 << 30 })
  : readFileSync(path)));
const snapshot = (rev) => ({ coins: read(rev, FILES.coins), platforms: read(rev, FILES.platforms) });

const path = arg('--history') ?? 'data/history.json';
const before = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : EMPTY_HISTORY;
const prev = snapshot(prevRev);
const next = snapshot(nextRev);
if (maxDrop !== null) {
  const nextIds = new Set(next.coins.map((c) => c.id));
  const dropped = prev.coins.filter((c) => !nextIds.has(c.id)).length;
  if (dropped > prev.coins.length * maxDrop) {
    console.error(`refusing: ${dropped} of ${prev.coins.length} coins vanished in one refresh (limit ${maxDrop * 100}%). `
      + 'Upstream may have answered with a truncated list; a maintainer should look before this is recorded.');
    process.exit(1);
  }
}
const after = diffSnapshots(before, prev, next, date);
writeFileSync(path, JSON.stringify(after, null, 1) + '\n');

const n = (h) => ({
  delisted: Object.keys(h.coins).length,
  renamed: Object.keys(h.formerNames).length,
  resymboled: Object.keys(h.formerSymbols).length,
  retiredDeployments: h.retiredDeployments.length,
});
console.log(`history ${prevRev} -> ${nextRev ?? 'working tree'} (${date}):`, JSON.stringify(n(before)), '->', JSON.stringify(n(after)));
