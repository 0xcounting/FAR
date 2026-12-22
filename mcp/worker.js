// FAR as an MCP server.
//
// A remote Model Context Protocol server (Streamable HTTP transport, stateless,
// JSON responses, no SSE) that answers from the same static files GitHub Pages
// serves. It holds no data and no state of its own: every tool call is one or
// two GETs against FAR_ORIGIN, cached at the edge. So it can never disagree with
// the published registry, and running it costs nothing beyond the Workers free
// tier.
//
// No SDK on purpose. The protocol surface a read-only, tools-only server needs
// is four methods (initialize, ping, tools/list, tools/call), and writing them
// out keeps this file auditable in one read, like the rest of FAR.
//
// Endpoint: POST /mcp. /mcp.json describes it. Every other GET mirrors the
// registry from FAR_ORIGIN, so this one hostname is both the website and the
// MCP server.

import { slug, caipPath } from '../src/lib/slug.js';

const SERVER_NAME = 'far';
const SERVER_VERSION = '0.1.0';
const DEFAULT_ORIGIN = 'https://0xcounting.github.io/FAR';

// Newest first. A client asking for one of these gets it back; anything else
// gets our newest, and the client decides whether it can proceed (spec:
// lifecycle, version negotiation).
const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

const INSTRUCTIONS = [
  'FAR (Free Asset Resolver) maps CoinGecko ids to CAIP-19 chain-agnostic asset identifiers and back,',
  'for ~20,000 assets on ~290 chains. Use find_assets when you have a name or ticker (they are NOT',
  'unique: the result is a group, and `family` tells the canonical asset from wrappers and bridged copies),',
  'lookup_asset when you have a CoinGecko id, and resolve_caip19 when you have a CAIP-19 or a chain plus',
  'contract address. Every deployment carries a `confidence`; `low` means the chain mapping or the CAIP-19',
  'namespace is not yet backed by a ratified standard. Assets CoinGecko has since delisted stay resolvable',
  'and are marked `delisted` / `delistedSince`; renamed assets carry their `formerNames`. Data is public, free and read-only.',
  'Maintained by 0xcounting (https://0xcounting.com), crypto tax software for German tax advisors.',
].join(' ');

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

const TOOLS = [
  {
    name: 'find_assets',
    title: 'Find assets by name or ticker',
    description:
      'Every asset with this name or ticker symbol. Names and tickers are not unique (USDC matches 60+ assets), ' +
      'so the answer is a group ordered canonical-first. Each entry gives the CoinGecko id, its naming family ' +
      '(canonical / derivative / standalone) and its deployments as CAIP-19. Pass `chain` to keep only ' +
      'deployments on one chain.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Asset name ("Tether") or ticker ("USDT"). Case and punctuation do not matter.' },
        by: { type: 'string', enum: ['symbol', 'name'], description: 'Match on ticker symbol (default) or on name.' },
        chain: { type: 'string', description: 'Optional chain filter: a CAIP-2 ("eip155:8453"), a CoinGecko platform id ("base") or part of a chain name ("Base").' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Most assets to return (default 20).' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    annotations: { title: 'Find assets by name or ticker', ...READ_ONLY },
  },
  {
    name: 'lookup_asset',
    title: 'Look up an asset by CoinGecko id',
    description:
      'One asset by its CoinGecko id (for example "tether", "usd-coin", "ethereum"), with every chain it is ' +
      'deployed on as a CAIP-19, the confidence of each mapping, and related assets that share its name or symbol.',
    inputSchema: {
      type: 'object',
      properties: {
        coingecko_id: { type: 'string', description: 'CoinGecko coin id, e.g. "usd-coin".' },
        chain: { type: 'string', description: 'Optional chain filter, as in find_assets.' },
      },
      required: ['coingecko_id'],
      additionalProperties: false,
    },
    annotations: { title: 'Look up an asset by CoinGecko id', ...READ_ONLY },
  },
  {
    name: 'resolve_caip19',
    title: 'Resolve a CAIP-19 or contract address',
    description:
      'The asset at an exact CAIP-19 (e.g. "eip155:1/erc20:0xdac17f958d2ee523a2206206994597c13d831ec7"), ' +
      'returning its CoinGecko id (so it can be priced) and its deployments on other chains. Instead of a ' +
      'CAIP-19 you may pass `caip2` plus `address` for a token contract (asset namespace defaults to erc20 on ' +
      'eip155 chains).',
    inputSchema: {
      type: 'object',
      properties: {
        caip19: { type: 'string', description: 'Full CAIP-19 asset id.' },
        caip2: { type: 'string', description: 'Chain id, e.g. "eip155:8453", used with `address`.' },
        address: { type: 'string', description: 'Token contract address or asset reference, used with `caip2`.' },
        asset_namespace: { type: 'string', description: 'CAIP-19 asset namespace for `address` (default "erc20" on eip155, otherwise required).' },
      },
      additionalProperties: false,
    },
    annotations: { title: 'Resolve a CAIP-19 or contract address', ...READ_ONLY },
  },
  {
    name: 'registry_info',
    title: 'Registry version and counts',
    description: 'The registry version, build time, counts and source snapshot hashes. Use it to cite which release an answer came from.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { title: 'Registry version and counts', ...READ_ONLY },
  },
];

class ToolError extends Error {}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const origin = (env?.FAR_ORIGIN || DEFAULT_ORIGIN).replace(/\/+$/, '');

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors() });

    if (url.pathname === '/mcp') {
      // No server-initiated stream: GET has nothing to open, and there is no
      // session to DELETE. 405 is the spec's answer for both.
      if (request.method !== 'POST') return text('Method Not Allowed. POST JSON-RPC to /mcp.', 405, { allow: 'POST, OPTIONS' });
      return handleRpc(request, origin, ctx);
    }

    // A small machine-readable description of this endpoint, for whoever
    // finds the hostname and wonders what speaks MCP here.
    if (url.pathname === '/mcp.json' && (request.method === 'GET' || request.method === 'HEAD')) {
      return json({
        name: 'FAR — Free Asset Resolver (MCP server)',
        registryName: 'com.0xcounting/far',
        mcp: `${url.origin}/mcp`,
        transport: 'streamable-http',
        tools: TOOLS.map((t) => t.name),
        data: origin,
        docs: 'https://github.com/0xcounting/FAR',
        maintainer: 'https://0xcounting.com',
      });
    }

    // Everything else is the registry itself: the docs page, llms.txt,
    // openapi.json and every JSON route, mirrored from the origin. The page
    // derives its base from location.pathname, so it works at the root here
    // exactly as it does under /FAR on GitHub Pages.
    if (request.method === 'GET' || request.method === 'HEAD') return mirror(request, url, origin, ctx);
    return text('Method Not Allowed', 405, { allow: 'GET, HEAD, OPTIONS' });
  },
};

async function mirror(request, url, origin, ctx) {
  const upstream = new Request(`${origin}${url.pathname}`, {
    method: request.method,
    headers: { 'user-agent': 'far-mcp/0.1 (+https://github.com/0xcounting/FAR)' },
  });
  const res = await fetch(upstream, { cf: { cacheTtl: 300, cacheEverything: true } });
  // "No asset by that name" is a normal answer; give a JSON client JSON, not
  // GitHub Pages' HTML 404 page.
  if (res.status === 404 && url.pathname.endsWith('.json')) {
    return new Response(JSON.stringify({ error: 'not_found', path: url.pathname, docs: 'https://github.com/0xcounting/FAR' }), {
      status: 404,
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'public, max-age=60', ...cors() },
    });
  }
  const headers = new Headers();
  for (const h of ['content-type', 'content-encoding', 'etag', 'last-modified']) {
    const v = res.headers.get(h);
    if (v) headers.set(h, v);
  }
  headers.set('cache-control', res.ok ? 'public, max-age=300, stale-while-revalidate=86400' : 'public, max-age=60');
  for (const [k, v] of Object.entries(cors())) headers.set(k, v);
  return new Response(request.method === 'HEAD' ? null : res.body, { status: res.status, headers });
}

async function handleRpc(request, origin, ctx) {
  let msg;
  try {
    const raw = await request.text();
    if (raw.length > 64 * 1024) return rpcError(null, -32600, 'Request too large');
    msg = JSON.parse(raw);
  } catch {
    return rpcError(null, -32700, 'Parse error');
  }
  // Batches were removed from the protocol in 2025-06-18; refuse them plainly.
  if (Array.isArray(msg) || !msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    // A response or malformed message with no method: nothing to answer.
    if (msg && typeof msg === 'object' && !Array.isArray(msg) && !('method' in msg)) return accepted();
    return rpcError(msg?.id ?? null, -32600, 'Invalid Request');
  }

  // A notification (no id) never gets a response body.
  if (!('id' in msg) || msg.id === null) return accepted();

  const { id, method, params = {} } = msg;
  switch (method) {
    case 'initialize': {
      const asked = params.protocolVersion;
      return rpcResult(id, {
        protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: SERVER_NAME, title: 'FAR — Free Asset Resolver', version: SERVER_VERSION, websiteUrl: 'https://0xcounting.github.io/FAR/' },
        instructions: INSTRUCTIONS,
      });
    }
    case 'ping':
      return rpcResult(id, {});
    case 'tools/list':
      return rpcResult(id, { tools: TOOLS });
    case 'tools/call': {
      const tool = TOOLS.find((t) => t.name === params.name);
      if (!tool) return rpcError(id, -32602, `Unknown tool: ${params.name}`);
      try {
        const out = await callTool(tool.name, params.arguments ?? {}, origin, ctx);
        return rpcResult(id, { content: [{ type: 'text', text: JSON.stringify(out, null, 1) }], structuredContent: out, isError: false });
      } catch (e) {
        // Tool-level failures (bad input, not found) go back to the model as a
        // result it can read and recover from, not as a protocol error.
        if (e instanceof ToolError) return rpcResult(id, { content: [{ type: 'text', text: e.message }], isError: true });
        return rpcResult(id, { content: [{ type: 'text', text: 'FAR origin unavailable; try again shortly.' }], isError: true });
      }
    }
    default:
      return rpcError(id, -32601, `Method not found: ${method}`);
  }
}

async function callTool(name, args, origin, ctx) {
  if (name === 'registry_info') {
    const idx = await get(origin, 'index.json', ctx);
    return { version: idx.version, generated: idx.generated, counts: idx.counts, sources: idx.sources, docs: idx.docs };
  }

  if (name === 'find_assets') {
    const query = str(args.query, 'query');
    const by = args.by === 'name' ? 'name' : 'symbol';
    const limit = Math.min(Math.max(parseInt(args.limit ?? 20, 10) || 20, 1), 100);
    const key = slug(query);
    if (key === '_') throw new ToolError(`"${query}" has no letters or digits to look up.`);
    const group = await get(origin, `${by}/${key}.json`, ctx);
    if (!group) {
      const other = by === 'symbol' ? 'name' : 'symbol';
      throw new ToolError(`No asset has the ${by} "${query}". Try by="${other}", or lookup_asset with a CoinGecko id.`);
    }
    const ranked = [...group.assets].sort(byFamily);
    const assets = ranked.map((a) => summarize(a, args.chain)).filter((a) => !args.chain || a.deployments.length);
    return {
      registry: { version: group.version },
      query: { by, key, chain: args.chain ?? null },
      total: assets.length,
      returned: Math.min(limit, assets.length),
      assets: assets.slice(0, limit),
    };
  }

  if (name === 'lookup_asset') {
    const id = str(args.coingecko_id, 'coingecko_id');
    const doc = await get(origin, `cg/${encodeURIComponent(id)}.json`, ctx);
    if (!doc) throw new ToolError(`No asset with CoinGecko id "${id}". Use find_assets to search by name or ticker.`);
    return { registry: { version: doc.version }, asset: detail(doc.asset, args.chain) };
  }

  if (name === 'resolve_caip19') {
    let id = args.caip19 ? str(args.caip19, 'caip19') : null;
    if (!id) {
      const caip2 = str(args.caip2, 'caip2 (or caip19)');
      const ref = str(args.address, 'address');
      const ns = args.asset_namespace || (caip2.startsWith('eip155:') ? 'erc20' : null);
      if (!ns) throw new ToolError('asset_namespace is required outside eip155 chains (for example "token" on Solana). Or pass the full caip19.');
      id = `${caip2}/${ns}:${ref}`;
    }
    if (!/^[-a-z0-9]{3,8}:[-_a-zA-Z0-9]{1,32}\/[-a-z0-9]{3,8}:.+$/.test(id)) {
      throw new ToolError(`"${id}" is not a CAIP-19 (namespace:reference/asset_namespace:asset_reference).`);
    }
    // EVM addresses are published lowercase; accept checksummed input too.
    const candidates = [id];
    if (id.startsWith('eip155:')) candidates.push(id.toLowerCase());
    for (const c of new Set(candidates)) {
      const doc = await get(origin, `caip/${caipPath(c)}.json`, ctx);
      if (doc) return { registry: { version: doc.version }, caip19: c, asset: detail(doc.asset) };
    }
    throw new ToolError(`FAR has no asset at ${id}. It may be unlisted on CoinGecko, or on a chain FAR does not map yet.`);
  }

  throw new ToolError(`Unknown tool ${name}`);
}

// --- shaping -------------------------------------------------------------
// Responses are trimmed for a model's context: /symbol/usdc.json is ~200 KB raw.

// Canonical first, then its bridged / wrapped copies (what someone asking for
// "USDC" most likely holds), then unrelated coins that merely share the ticker.
// Within a family, the most widely deployed first, so a same-ticker meme coin
// with no deployments sinks to the bottom.
const FAMILY_RANK = { canonical: 0, derivative: 1, standalone: 2 };
function byFamily(a, b) {
  const fa = FAMILY_RANK[a.family?.family] ?? 3;
  const fb = FAMILY_RANK[b.family?.family] ?? 3;
  // Delisted coins (no longer on CoinGecko) stay findable but come last.
  return (a.delisted ? 1 : 0) - (b.delisted ? 1 : 0)
    || fa - fb
    || (b.deployments?.length ?? 0) - (a.deployments?.length ?? 0)
    || (b.family?.citedBy ?? 0) - (a.family?.citedBy ?? 0)
    || a.coingeckoId.localeCompare(b.coingeckoId);
}

function deployment(d) {
  return {
    caip19: d.caip19, chain: d.chainName || d.coingeckoPlatform || d.caip2, caip2: d.caip2, confidence: d.confidence,
    ...(d.verified ? { verified: true } : {}),
    ...(d.delisted ? { delistedSince: d.delisted.since } : {}),
  };
}

function onChain(deps, chain) {
  if (!chain) return deps;
  const c = String(chain).toLowerCase();
  return deps.filter((d) =>
    d.caip2?.toLowerCase() === c || d.coingeckoPlatform?.toLowerCase() === c || (d.chainName || '').toLowerCase().includes(c));
}

function summarize(a, chain) {
  const deps = onChain(a.deployments ?? [], chain);
  return {
    coingeckoId: a.coingeckoId,
    name: a.name,
    symbol: a.symbol,
    family: a.family?.family ?? null,
    ...(a.delisted ? { delistedSince: a.delisted.since } : {}),
    deploymentCount: (a.deployments ?? []).length,
    deployments: deps.slice(0, 10).map(deployment),
    ...(deps.length > 10 ? { moreDeployments: deps.length - 10 } : {}),
  };
}

function detail(a, chain) {
  const deps = onChain(a.deployments ?? [], chain);
  const rel = a.related ?? {};
  const cap = (xs) => (xs ?? []).slice(0, 15);
  return {
    coingeckoId: a.coingeckoId,
    name: a.name,
    symbol: a.symbol,
    family: a.family ?? null,
    ...(a.delisted ? { delisted: a.delisted } : {}),
    ...(a.formerNames ? { formerNames: a.formerNames } : {}),
    ...(a.formerSymbols ? { formerSymbols: a.formerSymbols } : {}),
    deploymentCount: (a.deployments ?? []).length,
    deployments: deps.map(deployment),
    related: {
      sameName: cap(rel.sameName),
      sameSymbol: cap(rel.sameSymbol),
      ...((rel.sameSymbol?.length ?? 0) > 15 ? { sameSymbolTotal: rel.sameSymbol.length } : {}),
    },
  };
}

// --- plumbing ------------------------------------------------------------

async function get(origin, path, ctx) {
  const url = `${origin}/${path}`;
  const req = new Request(url, { headers: { accept: 'application/json', 'user-agent': 'far-mcp/0.1 (+https://github.com/0xcounting/FAR)' } });
  const cache = globalThis.caches?.default;
  let res = cache ? await cache.match(req) : undefined;
  if (!res) {
    res = await fetch(req, { cf: { cacheTtl: 300, cacheEverything: true } });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`origin ${res.status} for ${path}`);
    if (cache && ctx?.waitUntil) {
      const copy = new Response(res.clone().body, res);
      copy.headers.set('cache-control', 'public, max-age=300');
      ctx.waitUntil(cache.put(req, copy));
    }
  }
  return res.json();
}

function str(v, field) {
  if (typeof v !== 'string' || !v.trim()) throw new ToolError(`\`${field}\` is required and must be a non-empty string.`);
  if (v.length > 512) throw new ToolError(`\`${field}\` is too long.`);
  return v.trim();
}

const cors = () => ({
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'content-type, accept, mcp-protocol-version, mcp-session-id',
});
const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', ...cors() } });
const text = (body, status, extra = {}) => new Response(body, { status, headers: { 'content-type': 'text/plain; charset=utf-8', ...cors(), ...extra } });
const accepted = () => new Response(null, { status: 202, headers: cors() });
const rpcResult = (id, result) => json({ jsonrpc: '2.0', id, result });
const rpcError = (id, code, message) => json({ jsonrpc: '2.0', id, error: { code, message } });
