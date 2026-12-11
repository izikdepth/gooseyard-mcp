import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseGnoFunctionSignatures, type ParsedGnoFunc } from './gno/parser.js';

export { parseGnoFunctionSignatures, type ParsedGnoFunc };

export const DEFAULT_CHAIN_ID = 'gnoland-1';
export const DEFAULT_INDEXER_URL = 'http://127.0.0.1:1111';
export const COSMIC_BULL_NAMESPACES: Record<string, string> = {
  'onyx-1': 'g1ut6uspuh73e02yauxpmyt8g3wwddaq8utagvm3',
  'gnoland-1': 'g1qp5pt8cdq2f6kfdamn3yuxwg6quqnfpyewzz39'
};
export const ADDRESS_RE = /^g1[a-z0-9]{38}$/;

const SIBLING_INDEXER_DIRS = ['Indexer', 'gooseyard-indexer', 'gooseyard', 'gno-indexer', 'indexer'];

function resolvePackageRoot(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i += 1) {
    if (fs.existsSync(path.join(dir, 'package.json'))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return process.cwd();
}

function isExecutableFile(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function collectAncestorBases(): string[] {
  const seen = new Set<string>();
  const bases: string[] = [];
  for (const start of [process.cwd(), resolvePackageRoot()]) {
    let dir = path.resolve(start);
    for (let i = 0; i < 4; i += 1) {
      if (!seen.has(dir)) {
        seen.add(dir);
        bases.push(dir);
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return bases;
}

/**
 * Dynamically discover the `gooseyard` indexer binary via GNO_INDEXER_BIN,
 * PATH, package-relative/sibling repo directories, or standard user bin dirs.
 */
export function resolveIndexerBin(): string {
  const configured = process.env.GNO_INDEXER_BIN?.trim();
  if (configured) return configured;

  const binNames = process.platform === 'win32' ? ['gooseyard.exe', 'gooseyard'] : ['gooseyard'];
  const pathEntries = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  for (const dir of pathEntries) {
    for (const name of binNames) {
      const candidate = path.join(dir, name);
      if (isExecutableFile(candidate)) return candidate;
    }
  }

  const candidates: string[] = [];
  for (const base of collectAncestorBases()) {
    for (const name of binNames) {
      candidates.push(path.join(base, name));
      candidates.push(path.join(base, 'bin', name));
      for (const sib of SIBLING_INDEXER_DIRS) {
        candidates.push(path.join(base, sib, name));
        candidates.push(path.join(base, sib, 'bin', name));
      }
    }
  }

  const home = os.homedir();
  for (const name of binNames) {
    candidates.push(path.join(home, '.local', 'bin', name));
    candidates.push(path.join(home, 'go', 'bin', name));
    candidates.push(path.join(home, 'bin', name));
    candidates.push(path.join('/usr/local/bin', name));
  }

  for (const candidate of candidates) {
    if (isExecutableFile(candidate)) return candidate;
  }
  return 'gooseyard';
}

/**
 * Dynamically discover the `gno-index.db` SQLite database via GNO_INDEXER_DB,
 * relative to the discovered indexer binary, sibling indexer directories, or XDG/home data dirs.
 */
export function resolveIndexerDb(binPath?: string): string {
  const configured = process.env.GNO_INDEXER_DB?.trim();
  if (configured) return configured;

  const candidates: string[] = [];
  const resolvedBin = binPath ?? resolveIndexerBin();
  if (resolvedBin.includes('/') || resolvedBin.includes('\\')) {
    const binDir = path.dirname(path.resolve(resolvedBin));
    candidates.push(path.join(binDir, 'data', 'gno-index.db'));
    candidates.push(path.join(binDir, 'gno-index.db'));
    candidates.push(path.join(binDir, '..', 'data', 'gno-index.db'));
  }

  for (const base of collectAncestorBases()) {
    candidates.push(path.join(base, 'data', 'gno-index.db'));
    candidates.push(path.join(base, 'gno-index.db'));
    for (const sib of SIBLING_INDEXER_DIRS) {
      candidates.push(path.join(base, sib, 'data', 'gno-index.db'));
      candidates.push(path.join(base, sib, 'gno-index.db'));
    }
  }

  const home = os.homedir();
  const xdgData = process.env.XDG_DATA_HOME?.trim() || path.join(home, '.local', 'share');
  candidates.push(path.join(xdgData, 'gooseyard', 'gno-index.db'));
  candidates.push(path.join(home, '.gooseyard', 'gno-index.db'));

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return path.resolve(candidate);
  }
  return './data/gno-index.db';
}

export function getConfig() {
  const rawIndexerUrl = process.env.GNO_INDEXER_URL;
  const indexerUrl = (rawIndexerUrl === undefined ? DEFAULT_INDEXER_URL : rawIndexerUrl).trim().replace(/\/+$/, '');
  const indexerBin = resolveIndexerBin();
  const indexerDb = resolveIndexerDb(indexerBin);
  return {
    chainId: process.env.GNO_CHAIN_ID ?? DEFAULT_CHAIN_ID,
    indexerUrl,
    indexerBin,
    indexerDb,
    indexerTimeoutMs: Number(process.env.GNO_INDEXER_TIMEOUT_MS ?? '15000')
  };
}

export const GNO_PKG_PATH_RE = /^gno\.land\/[pr]\/[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)*$/;

export function validateGnoPath(pkgPath: string, expectedKind?: 'package' | 'realm'): string {
  const trimmed = String(pkgPath ?? '').trim().replace(/\/+$/, '');
  if (!GNO_PKG_PATH_RE.test(trimmed) || trimmed.split('/').some((seg) => seg === '..' || seg === '.')) {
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

export function validateRelativeFilePath(file: string): string {
  const cleaned = String(file ?? '').trim().replace(/^\/+/, '');
  if (!cleaned || cleaned.includes('\\') || cleaned.split('/').some((seg) => !seg || seg === '.' || seg === '..')) {
    throw new Error(`Invalid relative file path '${file}'`);
  }
  return cleaned;
}

export function normalizeNetwork(network?: string): 'onyx-1' | 'gnoland-1' {
  const value = String(network ?? '').trim().toLowerCase();
  if (value === 'mainnet' || value === 'gno-mainnet' || value === 'gnoland-1') {
    return 'gnoland-1';
  }
  if (value === 'onyx' || value === 'onyx-1' || value === 'testnet') {
    return 'onyx-1';
  }
  if (value === '') {
    return getConfig().chainId === 'onyx-1' ? 'onyx-1' : 'gnoland-1';
  }
  throw new Error(`Unsupported network '${network}'. Use 'onyx-1' or 'gnoland-1'.`);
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

interface CatalogIndex {
  path: string;
  assets: CatalogAsset[];
  byImportPath: Map<string, CatalogAsset>;
  byLookupKey: Map<string, CatalogAsset[]>;
}

let cachedCatalogIndex: CatalogIndex | null = null;

export function resolveCatalogPath(): string | null {
  const configured = process.env.GOOSEYARD_CATALOG_PATH?.trim();
  if (configured && fs.existsSync(configured)) {
    return configured;
  }
  for (const start of [process.cwd(), resolvePackageRoot()]) {
    let dir = start;
    for (let i = 0; i < 8; i += 1) {
      const candidate = path.join(dir, 'api', 'catalog_data.json');
      if (fs.existsSync(candidate)) return candidate;
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return null;
}

function addLookupKey(map: Map<string, CatalogAsset[]>, key: string, asset: CatalogAsset): void {
  const normalized = key.trim().toLowerCase();
  if (!normalized) return;
  const list = map.get(normalized);
  if (list) {
    if (!list.includes(asset)) list.push(asset);
  } else {
    map.set(normalized, [asset]);
  }
}

function getCatalogIndex(): CatalogIndex | null {
  const catalogPath = resolveCatalogPath();
  if (!catalogPath) return null;
  if (cachedCatalogIndex && cachedCatalogIndex.path === catalogPath) {
    return cachedCatalogIndex;
  }
  try {
    const raw = fs.readFileSync(catalogPath, 'utf8');
    const parsed = JSON.parse(raw) as CatalogFile;
    const assets = Array.isArray(parsed.assets) ? parsed.assets : [];
    const byImportPath = new Map<string, CatalogAsset>();
    const byLookupKey = new Map<string, CatalogAsset[]>();
    for (const asset of assets) {
      byImportPath.set(asset.import_path, asset);
      addLookupKey(byLookupKey, asset.import_path, asset);
      addLookupKey(byLookupKey, asset.name, asset);
      addLookupKey(byLookupKey, asset.item, asset);
      addLookupKey(byLookupKey, `${asset.kind === 'package' ? 'p' : 'r'}/${asset.name}`, asset);
    }
    cachedCatalogIndex = { path: catalogPath, assets, byImportPath, byLookupKey };
    return cachedCatalogIndex;
  } catch {
    return null;
  }
}

export function loadCosmicBullCatalog(): CatalogAsset[] {
  return getCatalogIndex()?.assets ?? [];
}

export function isCosmicBullPath(pkgPath: string): boolean {
  const trimmed = pkgPath.trim();
  if (!trimmed) return false;
  return Boolean(getCatalogIndex()?.byImportPath.has(trimmed));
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
  const netFilter = options.network ?? 'gnoland-1';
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
  const matches = getCatalogIndex()?.byLookupKey.get(target) ?? [];
  if (!network) {
    return { asset: matches[0] ?? null, otherNetworks: matches.slice(1) };
  }
  const exact = matches.find((a) => a.network === network) ?? null;
  const others = matches.filter((a) => a.network !== network);
  return { asset: exact, otherNetworks: others };
}

export function validateAddress(value: string): string {
  const trimmed = value.trim();
  if (!ADDRESS_RE.test(trimmed)) {
    throw new Error(`Address '${trimmed}' must match ^g1[a-z0-9]{38}$`);
  }
  return trimmed;
}
