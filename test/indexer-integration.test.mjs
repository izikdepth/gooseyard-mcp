import test from 'node:test';
import assert from 'node:assert/strict';

import {
  indexerAudit,
  indexerDeployerDetails,
  indexerFunctionDetails,
  indexerListDeployers,
  indexerPackageContext,
  indexerSearchFunctions,
  indexerSearchPackages,
  indexerStats,
  indexerTestgen,
  indexerVerify,
  resolveIndexerBaseUrl
} from '../dist/src/gno/indexer.js';
import { discoverContracts } from '../dist/src/gno/discovery.js';

function withMockFetch(handler, fn) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    return handler(url, init);
  };
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      globalThis.fetch = originalFetch;
    });
}

test('resolveIndexerBaseUrl defaults cleanly and rejects empty string when disabled', () => {
  const prev = process.env.GNO_INDEXER_URL;
  delete process.env.GNO_INDEXER_URL;
  try {
    assert.equal(resolveIndexerBaseUrl(), 'http://127.0.0.1:1111');
    process.env.GNO_INDEXER_URL = '';
    assert.throws(() => resolveIndexerBaseUrl(), /GNO_INDEXER_URL is not configured/);
    assert.equal(resolveIndexerBaseUrl('http://127.0.0.1:1111/'), 'http://127.0.0.1:1111');
  } finally {
    if (prev === undefined) delete process.env.GNO_INDEXER_URL;
    else process.env.GNO_INDEXER_URL = prev;
  }
});

test('indexer REST helpers hit expected endpoints and parse responses', async () => {
  const prev = process.env.GNO_INDEXER_URL;
  process.env.GNO_INDEXER_URL = 'http://127.0.0.1:1111';
  const calls = [];

  try {
    await withMockFetch(
      async (url, init) => {
        calls.push({ url, method: init?.method ?? 'GET', body: init?.body });
        const parsedUrl = new URL(url);

        if (parsedUrl.pathname === '/api/v1/stats') {
          return new Response(JSON.stringify({ total_packages: 751, total_functions: 22713 }));
        }
        if (parsedUrl.pathname === '/api/v1/packages') {
          return new Response(
            JSON.stringify({
              count: 1,
              packages: [
                {
                  pkg_path: 'gno.land/r/gnoland/wugnot',
                  network: 'mainnet',
                  kind: 'realm',
                  name: 'wugnot',
                  era: 'modern_interrealm',
                  domain: 'token_fungible',
                  package_score: 92.5,
                  deployer_tier: 'S',
                  msg_call_count: 1200,
                  summary: 'Wrapped GNOT realm'
                }
              ]
            })
          );
        }
        if (parsedUrl.pathname === '/api/v1/packages/context') {
          if (parsedUrl.searchParams.get('format') === 'md') {
            return new Response('# wugnot blueprint\n', { headers: { 'Content-Type': 'text/markdown' } });
          }
          return new Response(JSON.stringify({ package: { pkg_path: 'gno.land/r/gnoland/wugnot' } }));
        }
        if (parsedUrl.pathname === '/api/v1/functions') {
          return new Response(
            JSON.stringify({
              count: 1,
              functions: [{ id: 'gno.land/r/gnoland/wugnot#Deposit', pkg_path: 'gno.land/r/gnoland/wugnot', name: 'Deposit', signature: 'Deposit(cur realm)' }]
            })
          );
        }
        if (parsedUrl.pathname === '/api/v1/functions/details') {
          return new Response(
            JSON.stringify({ function: { id: 'gno.land/r/gnoland/wugnot#Deposit', name: 'Deposit' }, test_links: [], caller_examples: [] })
          );
        }
        if (parsedUrl.pathname === '/api/v1/deployers') {
          return new Response(JSON.stringify({ count: 1, deployers: [{ deployer: 'moul', tier: 'S', reputation_score: 95 }] }));
        }
        if (parsedUrl.pathname === '/api/v1/deployers/details') {
          return new Response(JSON.stringify({ deployer: { deployer: 'moul', tier: 'S' }, packages: [] }));
        }
        if (parsedUrl.pathname === '/api/v1/audit') {
          return new Response(JSON.stringify({ pkg_path: 'gno.land/r/draft/demo', risk_grade: 'LOW', risk_score: 10, findings: [] }));
        }
        if (parsedUrl.pathname === '/api/v1/testgen') {
          return new Response(
            JSON.stringify({ pkg_path: 'gno.land/r/draft/demo', era: 'modern_interrealm', unit_test_code: 'package demo', cases: [] })
          );
        }
        if (parsedUrl.pathname === '/api/v1/verify') {
          return new Response(JSON.stringify({ valid: true, pkg_path: 'gno.land/r/draft/demo', gno_test_ran: true, gno_test_passed: true }));
        }
        return new Response('not found', { status: 404 });
      },
      async () => {
        const stats = await indexerStats();
        assert.equal(stats.total_packages, 751);

        const pkgs = await indexerSearchPackages({ query: 'wugnot', era: 'modern_interrealm', min_score: 80 });
        assert.equal(pkgs.count, 1);
        assert.equal(pkgs.packages[0].pkg_path, 'gno.land/r/gnoland/wugnot');

        const mdCtx = await indexerPackageContext('gno.land/r/gnoland/wugnot', { format: 'md', files: true });
        assert.match(String(mdCtx), /wugnot blueprint/);

        const fns = await indexerSearchFunctions({ query: 'Deposit', crossing: true });
        assert.equal(fns.functions[0].name, 'Deposit');

        const fnDet = await indexerFunctionDetails('gno.land/r/gnoland/wugnot#Deposit');
        assert.equal(fnDet.function.name, 'Deposit');

        const deps = await indexerListDeployers({ tier: 'S' });
        assert.equal(deps.deployers[0].deployer, 'moul');

        const depDet = await indexerDeployerDetails('moul');
        assert.equal(depDet.deployer.tier, 'S');

        const auditGet = await indexerAudit({ pkg_path: 'gno.land/r/gnoland/wugnot' }, 'json');
        assert.equal(typeof auditGet, 'object');

        const auditPost = await indexerAudit({ pkg_path: 'gno.land/r/draft/demo', files: { 'demo.gno': 'package demo' } }, 'json');
        assert.equal(auditPost.risk_grade, 'LOW');

        const testgenPost = await indexerTestgen({ pkg_path: 'gno.land/r/draft/demo', files: { 'demo.gno': 'package demo' } }, 'json');
        assert.equal(testgenPost.unit_test_code, 'package demo');

        const verified = await indexerVerify({ pkg_path: 'gno.land/r/draft/demo', files: { 'demo.gno': 'package demo' }, run_gno_test: true });
        assert.equal(verified.valid, true);
        assert.equal(verified.gno_test_passed, true);

        const discovered = await discoverContracts({ query: 'wugnot', network: 'gnoland-1', source: 'indexer' });
        assert.equal(discovered.indexerAvailable, true);
        assert.equal(discovered.contracts[0].pkgPath, 'gno.land/r/gnoland/wugnot');
        assert.equal(discovered.contracts[0].source, 'indexer');
      }
    );

    assert.ok(calls.some((c) => c.url.includes('/api/v1/audit') && c.method === 'GET'));
    assert.ok(calls.some((c) => c.url.includes('/api/v1/audit') && c.method === 'POST'));
    assert.ok(calls.some((c) => c.url.includes('/api/v1/verify') && c.method === 'POST'));
  } finally {
    if (prev === undefined) delete process.env.GNO_INDEXER_URL;
    else process.env.GNO_INDEXER_URL = prev;
  }
});
