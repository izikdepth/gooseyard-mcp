import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, '..');

function withMockIndexerFetch(packagesByPath, fn) {
  const originalFetch = globalThis.fetch;
  let httpRequests = 0;
  let httpBytes = 0;

  globalThis.fetch = async (input) => {
    httpRequests += 1;
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(url);
    if (parsed.pathname === '/api/v1/packages/context') {
      const pkg = parsed.searchParams.get('pkg');
      const includeFiles = parsed.searchParams.get('files') === 'true';
      const entry = packagesByPath[pkg];
      if (!entry) return new Response('not found', { status: 404 });
      const payload = includeFiles
        ? { package: entry }
        : {
            package: {
              ...entry,
              files: undefined,
              gnomod_toml: undefined
            }
          };
      const body = JSON.stringify(payload);
      httpBytes += Buffer.byteLength(body);
      return new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response('not found', { status: 404 });
  };

  return Promise.resolve()
    .then(() => fn({ getStats: () => ({ httpRequests, httpBytes }) }))
    .finally(() => {
      globalThis.fetch = originalFetch;
    });
}

async function main() {
  const heapStart = process.memoryUsage().heapUsed;
  const tImport0 = performance.now();
  const cfg = await import('../dist/src/config.js');
  const parser = await import('../dist/src/gno/parser.js');
  const reuse = await import('../dist/src/gno/reuse.js');
  const indexer = await import('../dist/src/gno/indexer.js');
  const tImportMs = performance.now() - tImport0;

  // 1. Cold catalog load + search
  const tCold0 = performance.now();
  const coldMatches = cfg.searchCatalogAssets({ query: 'escrow', network: 'gnoland-1', limit: 10 });
  const coldCatalogMs = performance.now() - tCold0;
  const heapAfterCatalog = process.memoryUsage().heapUsed;

  // 2. Warm catalog search (1000 iterations)
  const queries = ['escrow', 'coinio', 'budgets', 'permission', 'invoice overdue', 'grc20', 'fee', 'schedule'];
  const tSearch0 = performance.now();
  let searchHits = 0;
  for (let i = 0; i < 1000; i += 1) {
    searchHits += cfg.searchCatalogAssets({ query: queries[i % queries.length], network: 'gnoland-1', limit: 10 }).length;
  }
  const search1000Ms = performance.now() - tSearch0;

  // 3. findCatalogAsset (10,000 iterations)
  const tFind0 = performance.now();
  let foundCount = 0;
  for (let i = 0; i < 10000; i += 1) {
    if (cfg.findCatalogAsset('budgets', 'gnoland-1').asset) foundCount += 1;
  }
  const find10000Ms = performance.now() - tFind0;

  // 4. getConfig() (10,000 iterations)
  const tCfg0 = performance.now();
  for (let i = 0; i < 10000; i += 1) {
    cfg.getConfig();
  }
  const getConfig10000Ms = performance.now() - tCfg0;

  // 5. Parser throughput across all catalog .gno files (10 passes)
  const assets = cfg.loadCosmicBullCatalog();
  const gnoSamples = [];
  for (const asset of assets) {
    for (const [fn, content] of Object.entries(asset.files || {})) {
      if (fn.endsWith('.gno')) gnoSamples.push([fn, content]);
    }
  }
  const tParse0 = performance.now();
  let parsedDeclCount = 0;
  for (let pass = 0; pass < 10; pass += 1) {
    for (const [fn, content] of gnoSamples) {
      parsedDeclCount += parser.parseGnoSourceFile(fn, content).decls.length;
    }
  }
  const parseCorpus10xMs = performance.now() - tParse0;

  // 6. Integration guide + dependency tree (offline catalog, 50 iterations)
  const prevUrl = process.env.GNO_INDEXER_URL;
  process.env.GNO_INDEXER_URL = '';
  const budgetsPath = 'gno.land/r/g1qp5pt8cdq2f6kfdamn3yuxwg6quqnfpyewzz39/budgets';
  const tGuide0 = performance.now();
  for (let i = 0; i < 50; i += 1) {
    await reuse.generateIntegrationGuide(budgetsPath, 'gnoland-1');
  }
  const guide50Ms = performance.now() - tGuide0;

  // 7. Indexer-backed dependency resolution & guide bandwidth + request count
  const mockGraph = {};
  for (const asset of assets) {
    if (asset.network !== 'gnoland-1') continue;
    mockGraph[asset.import_path] = {
      pkg_path: asset.import_path,
      network: 'mainnet',
      kind: asset.kind,
      name: asset.name,
      era: 'modern_interrealm',
      domain: asset.category ?? 'general',
      package_score: 90,
      summary: asset.summary ?? asset.purpose,
      imports: asset.dependencies,
      gnomod_toml: asset.gnomod ?? '',
      files: Object.entries(asset.files).map(([filename, content]) => ({ filename, content }))
    };
  }
  // Add stdlib/nt mock nodes referenced by budgets
  mockGraph['gno.land/p/nt/avl/v0'] = {
    pkg_path: 'gno.land/p/nt/avl/v0',
    network: 'mainnet',
    kind: 'package',
    name: 'avl',
    era: 'pure_library',
    domain: 'data_structures',
    package_score: 99,
    summary: 'AVL tree',
    imports: [],
    files: [{ filename: 'avl.gno', content: 'package avl\ntype Tree struct{}\n' + '// pad\n'.repeat(400) }]
  };
  mockGraph['gno.land/p/nt/markdown/sanitize/v0'] = {
    pkg_path: 'gno.land/p/nt/markdown/sanitize/v0',
    network: 'mainnet',
    kind: 'package',
    name: 'sanitize',
    era: 'pure_library',
    domain: 'markdown',
    package_score: 95,
    summary: 'Markdown sanitizer',
    imports: [],
    files: [{ filename: 'sanitize.gno', content: 'package sanitize\nfunc Clean(s string) string { return s }\n' + '// pad\n'.repeat(400) }]
  };

  indexer.clearIndexerCache();
  process.env.GNO_INDEXER_URL = 'http://127.0.0.1:18080';
  let indexerStats = { httpRequests: 0, httpBytes: 0 };
  const tIdxGuide0 = performance.now();
  await withMockIndexerFetch(mockGraph, async ({ getStats }) => {
    await reuse.generateIntegrationGuide(budgetsPath, 'gnoland-1');
    await reuse.readPackageMeta(budgetsPath, 'gnoland-1');
    indexerStats = getStats();
  });
  const indexerGuideMs = performance.now() - tIdxGuide0;

  if (prevUrl === undefined) delete process.env.GNO_INDEXER_URL;
  else process.env.GNO_INDEXER_URL = prevUrl;

  // 8. MCP wire payload size for readSource
  process.env.GNO_INDEXER_URL = '';
  const srcRes = await reuse.readSource(budgetsPath, 'gnoland-1');
  const srcNoTests = await reuse.readSource(budgetsPath, 'gnoland-1', undefined, { includeTests: false });
  const legacyWireBytes = Buffer.byteLength(
    JSON.stringify({
      content: [{ type: 'text', text: JSON.stringify(srcRes, null, 2) }],
      structuredContent: srcRes
    })
  );
  const currentWireBytes = Buffer.byteLength(
    JSON.stringify({
      content: [{ type: 'text', text: JSON.stringify(srcRes) }]
    })
  );
  const noTestsWireBytes = Buffer.byteLength(
    JSON.stringify({
      content: [{ type: 'text', text: JSON.stringify(srcNoTests) }]
    })
  );

  // 9. Disk storage in api/
  const apiDir = path.join(repoRoot, 'api');
  const apiDiskBytes = fs
    .readdirSync(apiDir)
    .reduce((sum, name) => sum + fs.statSync(path.join(apiDir, name)).size, 0);

  console.log(
    JSON.stringify(
      {
        importMs: +tImportMs.toFixed(2),
        coldCatalogMs: +coldCatalogMs.toFixed(2),
        coldMatches: coldMatches.length,
        heapDeltaCatalogMB: +((heapAfterCatalog - heapStart) / 1048576).toFixed(2),
        search1000Ms: +search1000Ms.toFixed(2),
        searchHits,
        find10000Ms: +find10000Ms.toFixed(2),
        foundCount,
        getConfig10000Ms: +getConfig10000Ms.toFixed(2),
        parseCorpus10xMs: +parseCorpus10xMs.toFixed(2),
        parsedDeclCount,
        guide50Ms: +guide50Ms.toFixed(2),
        indexerGuideMs: +indexerGuideMs.toFixed(2),
        indexerHttpRequests: indexerStats.httpRequests,
        indexerHttpBytes: indexerStats.httpBytes,
        readSourceWireBytesLegacyShape: legacyWireBytes,
        readSourceWireBytesCompactShape: currentWireBytes,
        readSourceWireBytesNoTests: noTestsWireBytes,
        apiDiskBytes
      },
      null,
      2
    )
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
