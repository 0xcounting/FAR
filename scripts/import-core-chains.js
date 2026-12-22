// Brings the 0xcounting.com production chain table into FAR, as evidence.
//
//   node scripts/import-core-chains.js --core <path to core>/data/registries/chains.json [--dry-run]
//
// Two outputs:
//
// 1. data/sources/core-chains.json.gz, the vendored slice gen-platforms.js,
//    gen-natives.js and gen-chains.js read. It is rebuilt from an explicit
//    field ALLOWLIST. The core table's free-text columns (notes, sourcing,
//    caip2Note, ...) talk about private test corpora and client books; they
//    must never reach this public repository, so nothing outside the allowlist
//    is ever copied, whatever the source file grows.
//
// 2. Targeted edits to data/platforms.json (never a regeneration, which would
//    overwrite hand edits). For a platform whose mapping core ingests in
//    production and agrees with:
//      - EVM (eip155) entries at low or medium are raised to high. Their doubt
//        was the chain mapping itself, and daily production ingest settles it;
//        that is the README's definition of high.
//      - Every other agreeing entry only gains the evidence line. A non-EVM
//        entry is low or medium because its CAIP-19 asset namespace is not
//        ratified, and production use does not ratify a namespace.
//    `proposed` entries are left alone: they await a human (GOVERNANCE.md).
//    A platform FAR has no entry for but core ingests as EVM is added as high.
//    Disagreements are printed, never "fixed": they need a person.
//
// Rows core marks "not ingested" are skipped: they are registered there for
// identity only, so they are not evidence of anything.

import { readFileSync, writeFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';

const args = process.argv.slice(2);
const corePath = args[args.indexOf('--core') + 1];
const dryRun = args.includes('--dry-run');
if (!args.includes('--core') || !corePath) {
  console.error('usage: node scripts/import-core-chains.js --core <core>/data/registries/chains.json [--dry-run]');
  process.exit(2);
}

const EVIDENCE = '0xcounting.com production ingest (chain table)';
const ALLOW = ['chainId', 'name', 'nativeSymbol', 'coingeckoPlatform', 'coingeckoNativeCoinId', 'caip2'];
const SYNTHETIC_CHAINID_FLOOR = 2_000_000_000; // core's ids for non-EVM chains; never eip155

const core = JSON.parse(readFileSync(corePath, 'utf8'));
const ingested = core.filter((r) =>
  r.chainFamily !== 'cex' && !/^not ingested/i.test(r.sourcing ?? ''));

// 1. The vendored slice.
const slice = ingested
  .map((r) => Object.fromEntries(ALLOW.filter((k) => r[k] !== undefined && r[k] !== null).map((k) => [k, r[k]])))
  .sort((a, b) => a.chainId - b.chainId);

// 2. platforms.json.
const doc = JSON.parse(readFileSync('data/platforms.json', 'utf8'));
const report = { raised: [], evidenced: [], added: [], disagree: [] };
const evmCaip2 = (r) => (r.chainId < SYNTHETIC_CHAINID_FLOOR ? `eip155:${r.chainId}` : null);

for (const r of ingested) {
  const platform = r.coingeckoPlatform;
  if (!platform) continue;
  const caip2 = r.caip2 ?? evmCaip2(r);
  if (!caip2) continue;
  const entry = doc.platforms[platform];

  if (!entry) {
    if (caip2.startsWith('eip155:') && r.chainFamily === 'evm') {
      doc.platforms[platform] = {
        caip2, assetNamespace: 'erc20', nativeAsset: null, addressFormat: 'evm-lowercase',
        confidence: 'high', evidence: [EVIDENCE], note: null,
      };
      if (doc.unmapped) delete doc.unmapped[platform];
      report.added.push(`${platform} -> ${caip2}`);
    }
    continue;
  }
  if (entry.caip2 !== caip2) { report.disagree.push(`${platform}: FAR ${entry.caip2}, core ${caip2}`); continue; }
  if (entry.confidence === 'proposed' || entry.confidence === 'high') continue;

  const hasEvidence = (entry.evidence ?? []).includes(EVIDENCE);
  if (caip2.startsWith('eip155:')) {
    const from = entry.confidence;
    entry.confidence = 'high';
    if (!hasEvidence) entry.evidence = [EVIDENCE, ...(entry.evidence ?? [])];
    // A low entry's note says "auto-matched, not human-verified"; that is no
    // longer the state of the claim.
    if (from === 'low' && /auto-matched/i.test(entry.note ?? '')) entry.note = null;
    report.raised.push(`${platform} (${caip2}) ${from} -> high`);
  } else if (!hasEvidence) {
    entry.evidence = [...(entry.evidence ?? []), EVIDENCE];
    report.evidenced.push(`${platform} (${caip2}) stays ${entry.confidence}`);
  }
}

for (const [k, v] of Object.entries(report)) {
  console.log(`${k}: ${v.length}`);
  for (const line of v) console.log(`  ${line}`);
}
console.log(`core-chains slice: ${slice.length} rows, fields ${ALLOW.join(', ')}`);

if (!dryRun) {
  writeFileSync('data/sources/core-chains.json.gz', gzipSync(Buffer.from(JSON.stringify(slice)), { level: 9 }));
  writeFileSync('data/platforms.json', JSON.stringify(doc, null, 2) + '\n');
}
