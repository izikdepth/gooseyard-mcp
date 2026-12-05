import test from 'node:test';
import assert from 'node:assert/strict';

import {
  findCatalogAsset,
  normalizeNetwork,
  parseGnoFunctionSignatures,
  resolveRpcUrl,
  searchCatalogAssets,
  validateAddress,
  validateEvalExpression
} from '../dist/src/config.js';

const writeFuncs = [
  'Issue',
  'Pay',
  'Void',
  'Release',
  'Claim',
  'WithdrawFees',
  'SweepSurplus'
];

for (const fn of writeFuncs) {
  test(`${fn} is rejected before any RPC call`, () => {
    assert.throws(() => validateEvalExpression(`${fn}("g1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq", 1)`), {
      message: new RegExp(`Function '${fn}' is not allowlisted`)
    });
  });
}

test('unknown names are rejected before any RPC call', () => {
  assert.throws(() => validateEvalExpression('BogusFunction("g1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq")'), {
    message: /Function 'BogusFunction' is not allowlisted/
  });
});

test('malformed addresses are rejected', () => {
  assert.throws(() => validateAddress('not-an-address'), /Address 'not-an-address' must match/);
  assert.throws(() => validateAddress('g1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqZ'), /Address 'g1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqZ' must match/);
});

test('negative ids are rejected by zod validation', () => {
  assert.throws(() => validateEvalExpression('IsOverdue("g1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq", -1)'), /Negative numeric argument '-1' is not allowed/);
});

test('confirmed read-only functions remain allowed', () => {
  const readOnlyAllowed = [
    'IsOverdue("g1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq", 1)',
    'OutstandingFrom("g1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq", "g1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq")',
    'OverdueFrom("g1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq", "g1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq")',
    'HasOverdueFrom("g1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq", "g1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq")',
    'InvoiceInfo("g1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq", 1)',
    'Outstanding("g1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq", 1)',
    'Memo("g1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq", 1)',
    'StatusOf("g1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq", 1)',
    'HasInvoice("g1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq", 1)',
    'OpenOf("g1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq")',
    'RecordsOf("g1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq")',
    'IssuedOf("g1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq")',
    'BalanceOf("g1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq")',
    'Address()',
    'Height()',
    'Records()',
    'Issuers()',
    'NextID()',
    'SettledTotal()',
    'FeesAccrued()',
    'Liabilities()',
    'Held()',
    'Surplus()'
  ];

  for (const expression of readOnlyAllowed) {
    assert.doesNotThrow(() => validateEvalExpression(expression));
  }
});

test('network normalization and RPC resolution cover onyx-1 and gnoland-1', () => {
  assert.equal(normalizeNetwork('onyx'), 'onyx-1');
  assert.equal(normalizeNetwork('mainnet'), 'gnoland-1');
  assert.equal(normalizeNetwork('gnoland-1'), 'gnoland-1');
  assert.throws(() => normalizeNetwork('devnet'), /Unsupported network/);
  assert.equal(resolveRpcUrl('gnoland-1').rpcUrl, 'https://rpc.gno.land:443');
  assert.equal(resolveRpcUrl('onyx-1').rpcUrl, 'https://rpc.onyx.testnets.gno.land:443');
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
