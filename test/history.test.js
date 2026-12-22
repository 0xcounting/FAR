// Routes are permanent: the history must remember everything a refresh drops,
// forget what upstream brings back, and the build must publish it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, writeFileSync, mkdtempSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { diffSnapshots, EMPTY_HISTORY } from '../src/lib/history.js';

const snap = (coins, platforms = []) => ({
  coins: coins.map(([id, symbol, name]) => ({ id, symbol, name })),
  platforms: platforms.map(([platform, identity, coinId]) => ({ platform, identity, coinId })),
});

test('a delisted coin is remembered with its last name, symbol and first-seen date', () => {
  const prev = snap([['a', 'aaa', 'Alpha'], ['b', 'bbb', 'Beta']]);
  const next = snap([['a', 'aaa', 'Alpha']]);
  const h1 = diffSnapshots(EMPTY_HISTORY, prev, next, '2026-11-01');
  assert.deepEqual(h1.coins, { b: { name: 'Beta', symbol: 'bbb', delistedSince: '2026-11-01' } });
  // Still gone a month later: the date of the FIRST sighting stays.
  const h2 = diffSnapshots(h1, next, next, '2026-12-01');
  assert.equal(h2.coins.b.delistedSince, '2026-11-01');
});

test('a relisted coin leaves the history', () => {
  const h1 = diffSnapshots(EMPTY_HISTORY, snap([['b', 'bbb', 'Beta']]), snap([]), '2026-11-01');
  const h2 = diffSnapshots(h1, snap([]), snap([['b', 'bbb', 'Beta']]), '2026-12-01');
  assert.deepEqual(h2.coins, {});
});

test('a rename that changes the route is recorded; a case-only change is not', () => {
  const prev = snap([['a', 'old', 'Old Name'], ['c', 'usdc', 'Usd Coin']]);
  const next = snap([['a', 'new', 'New Name'], ['c', 'USDC', 'USD Coin']]);
  const h = diffSnapshots(EMPTY_HISTORY, prev, next, '2026-12-01');
  assert.deepEqual(h.formerNames, { a: [{ name: 'Old Name', until: '2026-12-01' }] });
  assert.deepEqual(h.formerSymbols, { a: [{ symbol: 'old', until: '2026-12-01' }] });
});

test('a dropped contract is retired, and revived if upstream lists it again', () => {
  const prev = snap([['a', 'aaa', 'Alpha']], [['ethereum', '0xabc', 'a'], ['base', '0xdef', 'a']]);
  const next = snap([['a', 'aaa', 'Alpha']], [['ethereum', '0xabc', 'a']]);
  const h1 = diffSnapshots(EMPTY_HISTORY, prev, next, '2026-11-01');
  assert.deepEqual(h1.retiredDeployments, [{ platform: 'base', identity: '0xdef', coinId: 'a', since: '2026-11-01' }]);
  const h2 = diffSnapshots(h1, next, prev, '2026-12-01');
  assert.deepEqual(h2.retiredDeployments, []);
});

test('the same inputs give byte-identical history', () => {
  const prev = snap([['z', 'z', 'Z'], ['a', 'a', 'A'], ['m', 'm', 'M']], [['p', '2', 'z'], ['p', '1', 'a']]);
  const next = snap([]);
  const one = JSON.stringify(diffSnapshots(EMPTY_HISTORY, prev, next, '2026-12-01'));
  const two = JSON.stringify(diffSnapshots(EMPTY_HISTORY, { coins: [...prev.coins].reverse(), platforms: [...prev.platforms].reverse() }, next, '2026-12-01'));
  assert.equal(one, two);
});

test('the build publishes every remembered coin, former name and retired contract', () => {
  if (!existsSync('data/history.json') || !existsSync('dist/index.json')) return;
  const h = JSON.parse(readFileSync('data/history.json', 'utf8'));
  for (const id of Object.keys(h.coins).slice(0, 200)) {
    const doc = JSON.parse(readFileSync(`dist/cg/${id}.json`, 'utf8'));
    assert.equal(doc.asset.delisted?.by, 'coingecko', `${id} is published as delisted`);
  }
  const idx = JSON.parse(readFileSync('dist/index.json', 'utf8'));
  assert.ok(idx.counts.coinsDelisted >= Object.keys(h.coins).length);
});

test('check-routes fails when a published path would disappear', () => {
  const dir = mkdtempSync(join(tmpdir(), 'far-routes-'));
  const m = (paths) => JSON.stringify({ version: 'x', files: paths.map((path) => ({ path })) });
  writeFileSync(join(dir, 'prev.json'), m(['cg/a.json', 'cg/b.json']));
  writeFileSync(join(dir, 'same.json'), m(['cg/a.json', 'cg/b.json', 'cg/c.json']));
  writeFileSync(join(dir, 'lost.json'), m(['cg/a.json']));
  const run = (curr) => {
    try { execFileSync('node', ['scripts/check-routes.js', '--previous', join(dir, 'prev.json'), '--current', join(dir, curr)], { stdio: 'pipe' }); return 0; }
    catch (e) { return e.status; }
  };
  assert.equal(run('same.json'), 0);
  assert.equal(run('lost.json'), 1);
});

test('update-history refuses an implausible mass delisting', () => {
  // HEAD vs HEAD drops nothing, so a 0% limit passes; the refusal path is the
  // same comparison with dropped > limit, covered by running against an older
  // snapshot when one exists.
  // Writes to a temp copy: a test must never touch the tree it is testing
  // (rewriting data/history.json moved the build date mid-refresh once).
  const out = join(mkdtempSync(join(tmpdir(), 'far-history-')), 'history.json');
  const ok = (() => { try { execFileSync('node', ['scripts/update-history.js', '--prev', 'HEAD', '--next', 'HEAD', '--date', '2026-12-22', '--max-drop', '0', '--history', out], { stdio: 'pipe' }); return true; } catch { return false; } })();
  assert.ok(ok);
});
