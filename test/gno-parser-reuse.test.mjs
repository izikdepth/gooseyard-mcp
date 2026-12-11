import test from 'node:test';
import assert from 'node:assert/strict';

import { searchCatalogAssets, validateGnoPath } from '../dist/src/config.js';
import {
  extractGnoDependencies,
  parseGnoEvalOutput,
  parseGnoFunctionSignatures,
  parseGnomodToml,
  parseGnoSourceFile
} from '../dist/src/gno/parser.js';
import { discoverContracts } from '../dist/src/gno/discovery.js';
import { buildUnsignedCallTx, generateIntegrationGuide, resolveDependencyTree } from '../dist/src/gno/reuse.js';

test('validateGnoPath accepts valid /p/ and /r/ paths and rejects malformed paths', () => {
  assert.equal(validateGnoPath('gno.land/p/nt/avl/v0/'), 'gno.land/p/nt/avl/v0');
  assert.equal(validateGnoPath('gno.land/r/demo/profile', 'realm'), 'gno.land/r/demo/profile');
  assert.equal(validateGnoPath('gno.land/p/nt/grc20/v0', 'package'), 'gno.land/p/nt/grc20/v0');
  assert.throws(() => validateGnoPath('gno.land/r/demo/profile', 'package'));
  assert.throws(() => validateGnoPath('https://gno.land/r/demo/profile'));
  assert.throws(() => validateGnoPath('gno.land/x/invalid'));
});

test('searchCatalogAssets no longer drops single-keyword realm matches', () => {
  const results = searchCatalogAssets({ query: 'crowdfund', network: 'gnoland-1', kind: 'realm', limit: 10 });
  assert.ok(results.some((a) => a.name === 'crowdfund'));

  const singleKeywordRealm = searchCatalogAssets({ query: 'escrow', network: 'onyx-1', kind: 'realm', limit: 20 });
  assert.ok(singleKeywordRealm.length > 0);
});

test('parseGnoFunctionSignatures separates crossing vs secondary realm vs read-only', () => {
  const sigs = parseGnoFunctionSignatures(
    [
      'Fund(cur realm) int64',
      'Receive(_ int, rlm realm, denom string) (address, int64)',
      'PoolOf(addr address) int64'
    ].join('\n')
  );
  assert.equal(sigs.length, 3);
  assert.equal(sigs[0].isCrossing, true);
  assert.equal(sigs[0].usesSecondaryRealm, false);
  assert.equal(sigs[0].mutatesState, true);

  assert.equal(sigs[1].isCrossing, false);
  assert.equal(sigs[1].usesSecondaryRealm, true);
  assert.equal(sigs[1].mutatesState, true);

  assert.equal(sigs[2].isCrossing, false);
  assert.equal(sigs[2].usesSecondaryRealm, false);
  assert.equal(sigs[2].mutatesState, false);
});

test('parseGnoSourceFile extracts imports, doc comments, and exported declarations', () => {
  const sample = `// Package demo provides widgets.
package demo

import (
\t"errors"
\t"gno.land/p/nt/avl/v0"
)

// MaxItems caps entries.
const MaxItems = 10

// Widget represents a widget.
type Widget struct {
\tID int64
}

// Create registers a widget.
func Create(cur realm, name string) int64 {
\treturn 1
}

func internalHelper() {}
`;
  const parsed = parseGnoSourceFile('demo.gno', sample);
  assert.equal(parsed.packageName, 'demo');
  assert.equal(parsed.packageDoc, 'Package demo provides widgets.');
  assert.equal(parsed.imports.length, 2);
  assert.equal(parsed.imports[0].isStdlib, true);
  assert.equal(parsed.imports[1].isStdlib, false);
  assert.deepEqual(extractGnoDependencies({ 'demo.gno': sample, 'demo_test.gno': 'import "testing"' }), [
    'gno.land/p/nt/avl/v0'
  ]);
  assert.equal(parsed.decls.length, 3);
  assert.equal(parsed.decls[2].name, 'Create');
  assert.equal(parsed.decls[2].doc, 'Create registers a widget.');
});

test('parseGnomodToml parses module, gno version, and addpkg fields', () => {
  const mod = parseGnomodToml(`module = "gno.land/p/demo/x"\ngno = "0.9"\n[addpkg]\n  creator = "g1abc"\n  height = 42\n`);
  assert.equal(mod.module, 'gno.land/p/demo/x');
  assert.equal(mod.gno, '0.9');
  assert.equal(mod.creator, 'g1abc');
  assert.equal(mod.height, 42);
});

test('parseGnoEvalOutput handles Gno typed scalars and tuples', () => {
  assert.equal(parseGnoEvalOutput('("hello, world" string)'), 'hello, world');
  assert.equal(parseGnoEvalOutput('(42 int64)'), 42);
  assert.equal(parseGnoEvalOutput('(true bool)'), true);
  assert.deepEqual(parseGnoEvalOutput('(10 int64, "open" string, false bool)'), [10, 'open', false]);
});

test('discoverContracts works in catalog mode', async () => {
  const res = await discoverContracts({ query: 'coinio', network: 'gnoland-1', source: 'catalog' });
  assert.equal(res.network, 'gnoland-1');
  assert.ok(res.contracts.some((c) => c.name === 'coinio'));
});

test('generateIntegrationGuide & resolveDependencyTree produce reuse guidance via catalog fallback', async () => {
  const prev = process.env.GNO_INDEXER_URL;
  process.env.GNO_INDEXER_URL = '';
  try {
    const coinioPath = 'gno.land/p/g1qp5pt8cdq2f6kfdamn3yuxwg6quqnfpyewzz39/coinio';
    const guide = await generateIntegrationGuide(coinioPath, 'gnoland-1');
    assert.equal(guide.kind, 'package');
    assert.equal(guide.packageName, 'coinio');
    assert.ok(guide.api.capabilityHelpers.some((f) => f.name === 'Receive'));
    assert.ok(guide.api.readOnlyApi.some((f) => f.name === 'HeldAt'));
    assert.ok(guide.reuseSnippet.includes(`import "${coinioPath}"`));

    const deps = await resolveDependencyTree(coinioPath, 'gnoland-1', 2);
    assert.equal(deps.root, coinioPath);
    assert.ok(deps.stdlibImports.includes('chain/banker'));
  } finally {
    if (prev === undefined) delete process.env.GNO_INDEXER_URL;
    else process.env.GNO_INDEXER_URL = prev;
  }
});

test('buildUnsignedCallTx validates crossing entrypoints and arg count', async () => {
  const prev = process.env.GNO_INDEXER_URL;
  process.env.GNO_INDEXER_URL = '';
  try {
    const budgetsPath = 'gno.land/r/g1qp5pt8cdq2f6kfdamn3yuxwg6quqnfpyewzz39/budgets';
    const validAddr = 'g1qp5pt8cdq2f6kfdamn3yuxwg6quqnfpyewzz39';
    const tx = await buildUnsignedCallTx({
      realm: budgetsPath,
      funcName: 'Draw',
      args: [1, 500000],
      caller: validAddr,
      network: 'gnoland-1'
    });
    assert.equal(tx.signed, false);
    assert.equal(tx.requiresUserSignature, true);
    assert.deepEqual(tx.unsignedMsgCall.args, ['1', '500000']);
    assert.ok(tx.gnokeyCommand.includes('gnokey maketx call'));

    // Rejects read-only function
    await assert.rejects(
      () =>
        buildUnsignedCallTx({
          realm: budgetsPath,
          funcName: 'PoolOf',
          args: [validAddr],
          network: 'gnoland-1'
        }),
      /NOT a crossing entrypoint/
    );

    // Rejects wrong argument count (Draw expects 2 args after cur realm)
    await assert.rejects(
      () =>
        buildUnsignedCallTx({
          realm: budgetsPath,
          funcName: 'Draw',
          args: [1],
          network: 'gnoland-1'
        }),
      /Argument count mismatch/
    );
  } finally {
    if (prev === undefined) delete process.env.GNO_INDEXER_URL;
    else process.env.GNO_INDEXER_URL = prev;
  }
});
