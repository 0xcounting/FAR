// The MCP worker, exercised against the built dist/ instead of the network:
// fetch is replaced with a reader over dist/, so these run offline in CI right
// after the build step.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import worker from '../mcp/worker.js';

const DIST = fileURLToPath(new URL('../dist/', import.meta.url));
const ORIGIN = 'https://far.test';
const realFetch = globalThis.fetch;

before(() => {
  globalThis.fetch = async (req) => {
    let path = decodeURIComponent(new URL(req.url ?? req).pathname).replace(/^\//, '');
    if (path === '' || path.endsWith('/')) path += 'index.html';
    try {
      return new Response(await readFile(DIST + path), { headers: { 'content-type': 'application/json' } });
    } catch {
      return new Response('{}', { status: 404 });
    }
  };
});
after(() => { globalThis.fetch = realFetch; });

const env = { FAR_ORIGIN: ORIGIN };
let n = 0;
async function rpc(method, params, { notify = false } = {}) {
  const body = { jsonrpc: '2.0', method, ...(params ? { params } : {}), ...(notify ? {} : { id: ++n }) };
  const res = await worker.fetch(new Request('https://mcp.test/mcp', { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }), env, {});
  return { status: res.status, body: res.status === 202 ? null : await res.json() };
}
const call = async (name, args) => (await rpc('tools/call', { name, arguments: args })).body.result;

test('initialize negotiates a supported protocol version and falls back to the newest', async () => {
  const ok = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } });
  assert.equal(ok.body.result.protocolVersion, '2025-06-18');
  assert.ok(ok.body.result.capabilities.tools);
  assert.match(ok.body.result.instructions, /CAIP-19/);
  const unknown = await rpc('initialize', { protocolVersion: '1999-01-01' });
  assert.equal(unknown.body.result.protocolVersion, '2025-11-25');
});

test('notifications get 202 with no body; GET /mcp is 405', async () => {
  assert.equal((await rpc('notifications/initialized', undefined, { notify: true })).status, 202);
  const get = await worker.fetch(new Request('https://mcp.test/mcp'), env, {});
  assert.equal(get.status, 405);
});

test('tools/list exposes read-only tools with schemas', async () => {
  const { tools } = (await rpc('tools/list')).body.result;
  assert.deepEqual(tools.map((t) => t.name).sort(), ['find_assets', 'lookup_asset', 'registry_info', 'resolve_caip19']);
  for (const t of tools) {
    assert.equal(t.inputSchema.type, 'object');
    assert.equal(t.annotations.readOnlyHint, true);
  }
});

test('find_assets puts the canonical asset first and trims to the limit', async () => {
  const r = await call('find_assets', { query: 'USDC', limit: 5 });
  assert.equal(r.isError, false);
  const s = r.structuredContent;
  assert.ok(s.total > 5);
  assert.equal(s.returned, 5);
  assert.equal(s.assets[0].family, 'canonical');
  assert.equal(s.assets[0].coingeckoId, 'usd-coin');
  // Bridged copies of USDC outrank unrelated coins that only share the ticker,
  // and nothing with zero deployments sits above something deployed.
  assert.equal(s.assets[1].family, 'derivative');
  for (const a of s.assets.slice(1)) assert.ok(a.deploymentCount > 0, `${a.coingeckoId} has no deployments`);
  assert.ok(JSON.stringify(s).length < 40_000, 'response stays small enough for a model context');
});

test('find_assets chain filter keeps only matching deployments', async () => {
  const s = (await call('find_assets', { query: 'usdc', chain: 'eip155:1' })).structuredContent;
  assert.ok(s.assets.length > 0);
  for (const a of s.assets) for (const d of a.deployments) assert.equal(d.caip2, 'eip155:1');
});

test('lookup_asset and resolve_caip19 round-trip USDT on Ethereum, checksummed input included', async () => {
  const t = (await call('lookup_asset', { coingecko_id: 'tether' })).structuredContent.asset;
  const eth = t.deployments.find((d) => d.caip2 === 'eip155:1');
  assert.equal(eth.caip19, 'eip155:1/erc20:0xdac17f958d2ee523a2206206994597c13d831ec7');
  const back = (await call('resolve_caip19', { caip2: 'eip155:1', address: '0xdAC17F958D2ee523a2206206994597C13D831ec7' })).structuredContent;
  assert.equal(back.asset.coingeckoId, 'tether');
});

test('misses and bad input come back as tool errors the model can read', async () => {
  const miss = await call('lookup_asset', { coingecko_id: 'no-such-coin-xyz' });
  assert.equal(miss.isError, true);
  assert.match(miss.content[0].text, /find_assets/);
  const bad = await call('resolve_caip19', { caip19: 'not a caip' });
  assert.equal(bad.isError, true);
  const unknown = await rpc('tools/call', { name: 'nope', arguments: {} });
  assert.equal(unknown.body.error.code, -32602);
});

test('registry_info reports the release version', async () => {
  const s = (await call('registry_info', {})).structuredContent;
  assert.match(s.version, /^\d{4}-\d{2}-\d{2}/);
  assert.ok(s.counts.coins > 0);
});

test('every other GET mirrors the registry, so the hostname is also the website', async () => {
  const page = await worker.fetch(new Request('https://far.test/'), env, {});
  assert.equal(page.status, 200);
  assert.match(await page.text(), /<title>FAR/);
  const cg = await worker.fetch(new Request('https://far.test/cg/tether.json'), env, {});
  assert.equal(cg.status, 200);
  assert.equal((await cg.json()).asset.coingeckoId, 'tether');
  assert.equal(cg.headers.get('access-control-allow-origin'), '*');
  const miss = await worker.fetch(new Request('https://far.test/cg/no-such-coin.json'), env, {});
  assert.equal(miss.status, 404);
  assert.equal((await miss.json()).error, 'not_found');
  const info = await (await worker.fetch(new Request('https://far.test/mcp.json'), env, {})).json();
  assert.equal(info.registryName, 'com.0xcounting/far');
});

test('delisted coins resolve, are marked, and rank last', async () => {
  const { readFileSync, existsSync } = await import('node:fs');
  if (!existsSync('data/history.json')) return;
  const h = JSON.parse(readFileSync('data/history.json', 'utf8'));
  const [id, last] = Object.entries(h.coins)[0];
  const r = await call('lookup_asset', { coingecko_id: id });
  assert.equal(r.isError, false);
  assert.equal(r.structuredContent.asset.delisted.since, last.delistedSince);
  const g = (await call('find_assets', { query: last.symbol, limit: 100 })).structuredContent.assets;
  const firstDelisted = g.findIndex((a) => a.delistedSince);
  if (firstDelisted >= 0) assert.ok(g.slice(firstDelisted).every((a) => a.delistedSince), 'delisted entries come after listed ones');
});
