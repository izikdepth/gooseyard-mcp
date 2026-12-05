import fs from 'node:fs';
import path from 'node:path';
import { parseGnoFunctionSignatures, type ParsedGnoFunc } from './gno/parser.js';

export { parseGnoFunctionSignatures, type ParsedGnoFunc };

export const DEFAULT_RPC_URL = 'https://rpc.onyx.testnets.gno.land:443';
export const DEFAULT_CHAIN_ID = 'onyx-1';
export const NETWORK_RPC_URLS: Record<string, string> = {
  'onyx-1': 'https://rpc.onyx.testnets.gno.land:443',
  'gnoland-1': 'https://rpc.gno.land:443'
};
export const COSMIC_BULL_NAMESPACES: Record<string, string> = {
  'onyx-1': 'g1ut6uspuh73e02yauxpmyt8g3wwddaq8utagvm3',
  'gnoland-1': 'g1qp5pt8cdq2f6kfdamn3yuxwg6quqnfpyewzz39'
};
export const DEFAULT_ALLOWED_REALMS = 'gno.land/r/g1ut6uspuh73e02yauxpmyt8g3wwddaq8utagvm3/invoices';
export const DEFAULT_ALLOWED_FUNCS = [
  'IsOverdue',
  'OutstandingFrom',
  'OverdueFrom',
  'HasOverdueFrom',
  'InvoiceInfo',
  'Outstanding',
  'Memo',
  'StatusOf',
  'HasInvoice',
  'OpenOf',
  'RecordsOf',
  'IssuedOf',
  'BalanceOf',
  'Address',
  'Height',
  'Render',
  'Records',
  'Issuers',
  'NextID',
  'SettledTotal',
  'FeesAccrued',
  'Liabilities',
  'Held',
  'Surplus'
];
export const DEFAULT_ALLOWED_FUNCS_CSV = DEFAULT_ALLOWED_FUNCS.join(',');
export const DISALLOWED_WRITE_FUNCS = [
  'Issue',
  'Pay',
  'Void',
  'Release',
  'Claim',
  'WithdrawFees',
  'SweepSurplus'
];
export const ADDRESS_RE = /^g1[a-z0-9]{38}$/;

export function parseCsv(value: string | undefined, fallback: string): string[] {
  const source = (value ?? fallback).trim();
  if (!source) return [];
  return source
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

export function getConfig() {
  return {
    rpcUrl: process.env.GNO_RPC_URL ?? DEFAULT_RPC_URL,
    chainId: process.env.GNO_CHAIN_ID ?? DEFAULT_CHAIN_ID,
    rpcTimeoutMs: Number(process.env.GNO_RPC_TIMEOUT_MS ?? '10000'),
    allowedRealms: parseCsv(process.env.GNO_ALLOWED_REALMS, DEFAULT_ALLOWED_REALMS),
    allowedFuncs: parseCsv(process.env.GNO_ALLOWED_FUNCS, DEFAULT_ALLOWED_FUNCS_CSV),
    strictRealmsConfigured: Boolean(process.env.GNO_ALLOWED_REALMS?.trim()),
    strictFuncsConfigured: Boolean(process.env.GNO_ALLOWED_FUNCS?.trim()),
    enableInvoiceTools: /^(1|true|yes)$/i.test(process.env.GNO_ENABLE_INVOICE_TOOLS ?? ''),
    indexerUrl: process.env.GNO_INDEXER_URL?.trim() || ''
  };
}

export const GNO_PKG_PATH_RE = /^gno\.land\/[pr]\/[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)*$/;

export function validateGnoPath(pkgPath: string, expectedKind?: 'package' | 'realm'): string {
  const trimmed = String(pkgPath ?? '').trim().replace(/\/+$/, '');
  if (!GNO_PKG_PATH_RE.test(trimmed)) {
    throw new Error(`Invalid Gno package/realm path '${trimmed}'. Expected gno.land/p/... or gno.land/r/...`);
  }
  if (expectedKind === 'package' && !trimmed.startsWith('gno.land/p/')) {
    throw new Error(`Expected a pure package path starting with gno.land/p/, got '${trimmed}'`);
  }
  if (expectedKind === 'realm' && !trimmed.startsWith('gno.land/r/')) {
    throw new Error(`Expected a realm path starting with gno.land/r/, got '${trimmed}'`);
  }
  return trimmed;
}

export function validateGenericReadExpression(expression: string): { funcName: string; expression: string } {
  const trimmed = expression.trim();
  if (!trimmed) {
    throw new Error('expression is required');
  }
  if (/;|--|\$\{|`/.test(trimmed)) {
    throw new Error('Unsafe expression rejected');
  }
  const match = /^([A-Za-z_][A-Za-z0-9_]*)\s*\((.*)\)\s*$/.exec(trimmed);
  if (!match) {
    throw new Error('expression must look like FunctionName(args)');
  }
  return { funcName: match[1], expression: trimmed };
}

export function normalizeNetwork(network?: string): 'onyx-1' | 'gnoland-1' {
  const value = String(network ?? '').trim().toLowerCase();
  if (value === 'mainnet' || value === 'gno-mainnet' || value === 'gnoland-1') {
    return 'gnoland-1';
  }
  if (value === '' || value === 'onyx' || value === 'onyx-1' || value === 'testnet') {
    return value === '' ? (getConfig().chainId === 'gnoland-1' ? 'gnoland-1' : 'onyx-1') : 'onyx-1';
  }
  throw new Error(`Unsupported network '${network}'. Use 'onyx-1' or 'gnoland-1'.`);
}

export function resolveRpcUrl(network?: string): { network: 'onyx-1' | 'gnoland-1'; rpcUrl: string } {
  if (!network || !network.trim()) {
    const cfg = getConfig();
    const net = cfg.chainId === 'gnoland-1' ? 'gnoland-1' : 'onyx-1';
    return { network: net, rpcUrl: cfg.rpcUrl };
  }
  const normalized = normalizeNetwork(network);
  return { network: normalized, rpcUrl: NETWORK_RPC_URLS[normalized] };
}

export interface CatalogAsset {
  id: string;
  name: string;
  item: string;
  kind: 'package' | 'realm';
  role: string;
  category?: string;
  network: 'onyx-1' | 'gnoland-1';
  import_path: string;
  network_paths: Record<string, string>;
  purpose: string;
  summary?: string;
  doc?: string;
  limitations?: string;
  source_url: string;
  license: string;
  gnomod?: string;
  dependencies: string[];
  test_dependencies?: string[];
  signatures: string[];
  files: Record<string, string>;
  sha256: string;
}

interface CatalogFile {
  version: number;
  generated_at: string;
  source: string;
  networks: Record<string, string>;
  assets: CatalogAsset[];
}

let cachedCatalog: CatalogFile | null = null;

export function resolveCatalogPath(): string | null {
  const configured = process.env.GOOSEYARD_CATALOG_PATH?.trim();
  if (configured && fs.existsSync(configured)) {
    return configured;
  }
  let dir = process.cwd();
  for (let i = 0; i < 8; i += 1) {
    const candidate = path.join(dir, 'api', 'catalog_data.json');
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

export function loadCosmicBullCatalog(): CatalogAsset[] {
  if (cachedCatalog) return cachedCatalog.assets;
  const catalogPath = resolveCatalogPath();
  if (!catalogPath) return [];
  try {
    const raw = fs.readFileSync(catalogPath, 'utf8');
    cachedCatalog = JSON.parse(raw) as CatalogFile;
    return Array.isArray(cachedCatalog.assets) ? cachedCatalog.assets : [];
  } catch {
    return [];
  }
}

export function isCosmicBullPath(pkgPath: string): boolean {
  const trimmed = pkgPath.trim();
  if (!trimmed) return false;
  return loadCosmicBullCatalog().some((asset) => asset.import_path === trimmed);
}

export function searchCatalogAssets(options: {
  query?: string;
  network?: 'onyx-1' | 'gnoland-1' | 'all';
  kind?: 'package' | 'realm' | 'all';
  limit?: number;
}): Array<CatalogAsset & { score: number; compatible_on_network: boolean }> {
  const assets = loadCosmicBullCatalog();
  const query = String(options.query ?? '').trim().toLowerCase();
  const tokens = query.split(/\s+/).filter(Boolean);
  const netFilter = options.network ?? 'onyx-1';
  const kindFilter = options.kind ?? 'all';
  const limit = Math.max(1, Math.min(options.limit ?? 10, 30));

  const scored = assets
    .filter((asset) => netFilter === 'all' || asset.network === netFilter)
    .filter((asset) => kindFilter === 'all' || asset.kind === kindFilter)
    .map((asset) => {
      const baseKindBoost = asset.kind === 'package' ? 4 : 0;
      let matchScore = 0;
      const haystack = [
        asset.name,
        asset.role,
        asset.category ?? '',
        asset.purpose,
        asset.summary ?? '',
        (asset.doc ?? '').slice(0, 600),
        asset.import_path,
        asset.signatures.join(' '),
        asset.dependencies.join(' ')
      ]
        .join(' ')
        .toLowerCase();
      if (query && asset.name.toLowerCase() === query) matchScore += 50;
      if (query && haystack.includes(query)) matchScore += 20;
      for (const token of tokens) {
        if (asset.name.toLowerCase().includes(token)) matchScore += 15;
        else if (haystack.includes(token)) matchScore += 6;
      }
      return {
        ...asset,
        matchScore,
        score: matchScore + baseKindBoost,
        compatible_on_network: true
      };
    })
    .filter((item) => tokens.length === 0 || item.matchScore > 0)
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));

  return scored.slice(0, limit).map(({ matchScore: _ignored, ...rest }) => rest);
}

export function findCatalogAsset(nameOrPath: string, network?: 'onyx-1' | 'gnoland-1'): {
  asset: CatalogAsset | null;
  otherNetworks: CatalogAsset[];
} {
  const target = nameOrPath.trim().toLowerCase();
  const assets = loadCosmicBullCatalog();
  const matches = assets.filter(
    (a) =>
      a.import_path.toLowerCase() === target ||
      a.name.toLowerCase() === target ||
      a.item.toLowerCase() === target ||
      `${a.kind === 'package' ? 'p' : 'r'}/${a.name}`.toLowerCase() === target
  );
  if (!network) {
    return { asset: matches[0] ?? null, otherNetworks: matches.slice(1) };
  }
  const exact = matches.find((a) => a.network === network) ?? null;
  const others = matches.filter((a) => a.network !== network);
  return { asset: exact, otherNetworks: others };
}

export function ensureRealmAllowed(realm: string): string {
  const normalized = realm.trim();
  if (!normalized) {
    throw new Error('realm is required');
  }
  const { allowedRealms } = getConfig();
  if (!allowedRealms.includes(normalized)) {
    throw new Error(`Realm '${normalized}' is not on the allowlist. Allowed: ${allowedRealms.join(', ') || 'none'}`);
  }
  return normalized;
}

export function validateAddress(value: string): string {
  const trimmed = value.trim();
  if (!ADDRESS_RE.test(trimmed)) {
    throw new Error(`Address '${trimmed}' must match ^g1[a-z0-9]{38}$`);
  }
  return trimmed;
}

export function parseFunctionSignature(signature: string): { name: string | null; firstParam: string | null } {
  const trimmed = signature.trim();
  const match = /^([A-Za-z_][A-Za-z0-9_]*)\s*\((.*)\)\s*$/.exec(trimmed);
  if (!match) {
    return { name: null, firstParam: null };
  }
  const [, name, params] = match;
  const firstParam = params
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean)[0] ?? null;
  return { name, firstParam };
}

export function validateEvalExpression(expression: string): string {
  const trimmed = expression.trim();
  if (!trimmed) {
    throw new Error('expression is required');
  }
  if (/;|--|\$\{|`/.test(trimmed)) {
    throw new Error('Unsafe expression rejected');
  }

  const match = /^([A-Za-z_][A-Za-z0-9_]*)\s*\((.*)\)\s*$/.exec(trimmed);
  if (!match) {
    throw new Error('expression must look like FunctionName(args)');
  }

  const [, funcName, argsText] = match;
  const args = argsText
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);

  for (const arg of args) {
    if (/^-\d+(?:\.\d+)?$/.test(arg)) {
      throw new Error(`Negative numeric argument '${arg}' is not allowed in read-only calls.`);
    }
  }

  const { allowedFuncs } = getConfig();
  if (!allowedFuncs.includes(funcName)) {
    throw new Error(`Function '${funcName}' is not allowlisted. Allowed: ${allowedFuncs.join(', ') || 'none'}`);
  }
  return trimmed;
}

export function guardAllowlistAgainstCurRealm(functionSignatures: string[], allowlist: string[] = getConfig().allowedFuncs) {
  const allowSet = new Set(allowlist);
  for (const signature of functionSignatures) {
    const parsed = parseFunctionSignature(signature);
    if (!parsed.name || !parsed.firstParam) continue;
    if (parsed.firstParam === 'cur realm' && allowSet.has(parsed.name)) {
      throw new Error(`Allowlisted function '${parsed.name}' has a 'cur realm' first parameter and is forbidden.`);
    }
  }

  for (const signature of functionSignatures) {
    const parsed = parseFunctionSignature(signature);
    if (!parsed.name || !parsed.firstParam) continue;
    if (parsed.firstParam === 'cur realm' && allowSet.has(parsed.name)) {
      throw new Error(`Function '${parsed.name}' with 'cur realm' is not allowed on the read-only allowlist.`);
    }
  }
}

export function parseGnoFunctionNames(raw: string): string[] {
  const sigs = parseGnoFunctionSignatures(raw);
  if (sigs.length > 0) {
    return sigs.map((entry) => entry.name);
  }
  const text = String(raw ?? '').trim();
  if (!text) return [];
  const matches = [...text.matchAll(/([A-Za-z_][A-Za-z0-9_]*)\s*\(/g)];
  return matches.map((match) => match[1]);
}
