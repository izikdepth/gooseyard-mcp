import test from 'node:test';
import assert from 'node:assert/strict';

import {
  findCatalogAsset,
  normalizeNetwork,
  parseGnoFunctionSignatures,
  searchCatalogAssets,
  validateAddress
} from '../dist/src/config.js';
import { buildUnsignedCallTx } from '../dist/src/gno/reuse.js';

test('malformed addresses are rejected', () => {
  assert.throws(() => validateAddress('not-an-address'), /Address 'not-an-address' must match/);
  assert.throws(() => validateAddress('g1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqZ'), /Address 'g1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqZ' must match/);
});

test('network normalization covers onyx-1 and gnoland-1', () => {
  assert.equal(normalizeNetwork('onyx'), 'onyx-1');
  assert.equal(normalizeNetwork('testnet'), 'onyx-1');
  assert.equal(normalizeNetwork('mainnet'), 'gnoland-1');
  assert.equal(normalizeNetwork('gnoland-1'), 'gnoland-1');
  assert.throws(() => normalizeNetwork('devnet'), /Unsupported network/);
});

test('Cosmic Bull catalog supports both onyx-1 and gnoland-1 with compatibility', () => {
  const onyxResults = searchCatalogAssets({ query: 'overdue invoice', network: 'onyx-1', limit: 5 });
  assert.ok(onyxResults.length > 0);
  assert.ok(onyxResults.some((a) => a.name === 'aging' || a.name === 'invoices'));

  const mainnetPerm = findCatalogAsset('permbook', 'gnoland-1');
  assert.ok(mainnetPerm.asset);
  assert.equal(mainnetPerm.asset.import_path, 'gno.land/p/g1qp5pt8cdq2f6kfdamn3yuxwg6quqnfpyewzz39/permbook');

  const onyxPerm = findCatalogAsset('permbook', 'onyx-1');
  assert.equal(onyxPerm.asset, null);
  assert.equal(onyxPerm.otherNetworks.length, 1);
  assert.equal(onyxPerm.otherNetworks[0].network, 'gnoland-1');
});

test('parseGnoFunctionSignatures distinguishes cur realm mutating functions', () => {
  const parsed = parseGnoFunctionSignatures('Issue(cur realm, amount int64)\nInvoiceInfo(issuer address, id uint64)');
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].name, 'Issue');
  assert.equal(parsed[0].mutatesState, true);
  assert.equal(parsed[1].name, 'InvoiceInfo');
  assert.equal(parsed[1].mutatesState, false);

  const structuredJson = JSON.stringify([
    {
      FuncName: 'Issue',
      Params: [
        { Name: 'cur', Type: 'interface {.seal func(); .uverse.realm}' },
        { Name: 'amount', Type: 'int64' }
      ],
      Results: [{ Name: '.res.0', Type: 'int64' }]
    },
    {
      FuncName: 'InvoiceInfo',
      Params: [
        { Name: 'issuer', Type: 'string' },
        { Name: 'id', Type: 'int64' }
      ],
      Results: [{ Name: 'status', Type: 'string' }]
    }
  ]);
  const parsedJson = parseGnoFunctionSignatures(structuredJson);
  assert.equal(parsedJson.length, 2);
  assert.equal(parsedJson[0].name, 'Issue');
  assert.equal(parsedJson[0].mutatesState, true);
  assert.equal(parsedJson[1].name, 'InvoiceInfo');
  assert.equal(parsedJson[1].mutatesState, false);
});

test('buildUnsignedCallTx rejects non-crossing read-only functions and invalid send coins', async () => {
  const prev = process.env.GNO_INDEXER_URL;
  process.env.GNO_INDEXER_URL = '';
  try {
    const budgetsPath = 'gno.land/r/g1qp5pt8cdq2f6kfdamn3yuxwg6quqnfpyewzz39/budgets';
    const validAddr = 'g1qp5pt8cdq2f6kfdamn3yuxwg6quqnfpyewzz39';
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
    await assert.rejects(
      () =>
        buildUnsignedCallTx({
          realm: budgetsPath,
          funcName: 'Draw',
          args: [1, 500],
          send: 'bad-coin',
          network: 'gnoland-1'
        }),
      /Invalid send coin format/
    );
  } finally {
    if (prev === undefined) delete process.env.GNO_INDEXER_URL;
    else process.env.GNO_INDEXER_URL = prev;
  }
});
