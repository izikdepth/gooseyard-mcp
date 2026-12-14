import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { TtlLruCache } from './gno/cache.js';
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
const PACK_MAGIC = 'GYPC0001';
const BLOB_CACHE_TTL_MS = 300_000;
const catalogBlobCache = new TtlLruCache<string>(128, 4 * 1024 * 1024);

let cachedPkgRoot: string | null = null;
function resolvePackageRoot(): string {
  if (cachedPkgRoot !== null) return cachedPkgRoot;
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i += 1) {
    if (fs.existsSync(path.join(dir, 'package.json'))) {
      cachedPkgRoot = dir;
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  cachedPkgRoot = process.cwd();
  return cachedPkgRoot;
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

let cachedBinEntry: { key: string; value: string } | null = null;
let cachedDbEntry: { key: string; value: string } | null = null;
let cachedCatalogPathEntry: { key: string; value: string | null } | null = null;

/**
 * Dynamically discover the `gooseyard` indexer binary via GNO_INDEXER_BIN,
 * PATH, package-relative/sibling repo directories, or standard user bin dirs.
 * Memoized by cwd + relevant environment variables to eliminate repeated stat syscalls.
 */
export function resolveIndexerBin(): string {
  const configured = process.env.GNO_INDEXER_BIN?.trim();
  if (configured) return configured;

  const cwd = process.cwd();
  const key = `${cwd}\0${process.env.PATH ?? ''}`;
  if (cachedBinEntry && cachedBinEntry.key === key) {
    return cachedBinEntry.value;
  }

  const binNames = process.platform === 'win32' ? ['gooseyard.exe', 'gooseyard'] : ['gooseyard'];
  const pathEntries = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  for (const dir of pathEntries) {
    for (const name of binNames) {
      const candidate = path.join(dir, name);
      if (isExecutableFile(candidate)) {
        cachedBinEntry = { key, value: candidate };
        return candidate;
      }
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
    if (isExecutableFile(candidate)) {
      cachedBinEntry = { key, value: candidate };
      return candidate;
    }
  }
  cachedBinEntry = { key, value: 'gooseyard' };
  return 'gooseyard';
}

/**
 * Dynamically discover the `gno-index.db` SQLite database via GNO_INDEXER_DB,
 * relative to the discovered indexer binary, sibling indexer directories, or XDG/home data dirs.
 * Memoized by cwd + resolved binary + relevant environment variables.
 */
export function resolveIndexerDb(binPath?: string): string {
  const configured = process.env.GNO_INDEXER_DB?.trim();
  if (configured) return configured;

  const cwd = process.cwd();
  const resolvedBin = binPath ?? resolveIndexerBin();
  const key = `${cwd}\0${resolvedBin}\0${process.env.XDG_DATA_HOME ?? ''}`;
  if (cachedDbEntry && cachedDbEntry.key === key) {
    return cachedDbEntry.value;
  }

  const candidates: string[] = [];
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
    if (fs.existsSync(candidate)) {
      const resolved = path.resolve(candidate);
      cachedDbEntry = { key, value: resolved };
      return resolved;
    }
  }
  cachedDbEntry = { key, value: './data/gno-index.db' };
  return './data/gno-index.db';
}

export interface RuntimeConfig {
  chainId: string;
  indexerUrl: string;
  indexerBin: string;
  indexerDb: string;
  indexerTimeoutMs: number;
}

let lastChainId: string | undefined;
let lastRawIndexerUrl: string | undefined;
let lastRawTimeout: string | undefined;
let cachedConfigValue: RuntimeConfig | null = null;

export function getConfig(): RuntimeConfig {
  const rawChainId = process.env.GNO_CHAIN_ID ?? DEFAULT_CHAIN_ID;
  const rawIndexerUrl = process.env.GNO_INDEXER_URL;
  const rawTimeout = process.env.GNO_INDEXER_TIMEOUT_MS ?? '15000';

  if (
    cachedConfigValue !== null &&
    lastChainId === rawChainId &&
    lastRawIndexerUrl === rawIndexerUrl &&
    lastRawTimeout === rawTimeout
  ) {
    return cachedConfigValue;
  }

  const effectiveUrl = rawIndexerUrl === undefined ? DEFAULT_INDEXER_URL : rawIndexerUrl;
  const indexerUrl = effectiveUrl.trim().replace(/\/+$/, '');
  const cfg: RuntimeConfig = {
    chainId: rawChainId,
    indexerUrl,
    get indexerBin(): string {
      return resolveIndexerBin();
    },
    get indexerDb(): string {
      return resolveIndexerDb(resolveIndexerBin());
    },
    indexerTimeoutMs: Number(rawTimeout)
  };

  lastChainId = rawChainId;
  lastRawIndexerUrl = rawIndexerUrl;
  lastRawTimeout = rawTimeout;
  cachedConfigValue = cfg;
  return cfg;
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

interface PackedAssetMeta extends Omit<CatalogAsset, 'files' | 'doc' | 'limitations' | 'gnomod'> {
  docSnippet?: string;
  fileBlobIds: Record<string, number>;
  docBlobId: number | null;
  limBlobId: number | null;
  gnomodBlobId: number | null;
}

interface PackedCatalogMeta {
  version: number;
  generated_at: string;
  source: string;
  networks: Record<string, string>;
  blobs: Array<[number, number, number]>;
  assets: PackedAssetMeta[];
}

interface SearchRecord {
  index: number;
  asset: CatalogAsset;
  searchHit: CatalogSearchMatch;
  nameLower: string;
  haystackLower: string;
  baseKindBoost: number;
}

interface CatalogIndex {
  path: string;
  assets: CatalogAsset[];
  byImportPath: Map<string, CatalogAsset>;
  byLookupKey: Map<string, CatalogAsset[]>;
  buckets: Map<string, SearchRecord[]>;
  searchCache: TtlLruCache<CatalogSearchMatch[]>;
  packMeta?: {
    packPath: string;
    metaEnd: number;
    blobs: Array<[number, number, number]>;
    fileBlobIdsByAsset: Map<CatalogAsset, Record<string, number>>;
  };
}

let cachedCatalogIndex: CatalogIndex | null = null;

export function resolveCatalogPath(): string | null {
  const configured = process.env.GOOSEYARD_CATALOG_PATH?.trim() ?? '';
  const cwd = process.cwd();
  const key = `${cwd}\0${configured}`;
  if (cachedCatalogPathEntry && cachedCatalogPathEntry.key === key) {
    return cachedCatalogPathEntry.value;
  }

  if (configured && fs.existsSync(configured)) {
    cachedCatalogPathEntry = { key, value: configured };
    return configured;
  }

  const candidates = ['catalog.pack', 'catalog_data.json'];
  for (const start of [cwd, resolvePackageRoot()]) {
    let dir = start;
    for (let i = 0; i < 8; i += 1) {
      for (const fileName of candidates) {
        const candidate = path.join(dir, 'api', fileName);
        if (fs.existsSync(candidate)) {
          cachedCatalogPathEntry = { key, value: candidate };
          return candidate;
        }
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  cachedCatalogPathEntry = { key, value: null };
  return null;
}

function readPackedBlob(packPath: string, metaEnd: number, blobs: Array<[number, number, number]>, blobId: number | null | undefined): string {
  if (blobId === null || blobId === undefined) return '';
  if (blobId === -1) return '';
  const cacheKey = `${packPath}:${blobId}`;
  const cached = catalogBlobCache.get(cacheKey);
  if (cached !== undefined) return cached;

  const [offset, compLen] = blobs[blobId];
  const compBuf = Buffer.allocUnsafe(compLen);
  const fd = fs.openSync(packPath, 'r');
  try {
    fs.readSync(fd, compBuf, 0, compLen, metaEnd + offset);
  } finally {
    fs.closeSync(fd);
  }
  const decoded = zlib.brotliDecompressSync(compBuf).toString('utf8');
  catalogBlobCache.set(cacheKey, decoded, BLOB_CACHE_TTL_MS, Buffer.byteLength(decoded));
  return decoded;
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

function buildSearchBuckets(records: SearchRecord[]): Map<string, SearchRecord[]> {
  const buckets = new Map<string, SearchRecord[]>();
  const add = (key: string, rec: SearchRecord) => {
    const arr = buckets.get(key);
    if (arr) arr.push(rec);
    else buckets.set(key, [rec]);
  };
  for (const rec of records) {
    add('all:all', rec);
    add(`${rec.asset.network}:all`, rec);
    add(`all:${rec.asset.kind}`, rec);
    add(`${rec.asset.network}:${rec.asset.kind}`, rec);
  }
  return buckets;
}

function buildCatalogIndex(
  catalogPath: string,
  assets: CatalogAsset[],
  docSnippets: string[],
  packMeta?: CatalogIndex['packMeta']
): CatalogIndex {
  const byImportPath = new Map<string, CatalogAsset>();
  const byLookupKey = new Map<string, CatalogAsset[]>();
  const searchRecords: SearchRecord[] = [];

  for (let i = 0; i < assets.length; i += 1) {
    const asset = assets[i];
    byImportPath.set(asset.import_path, asset);
    addLookupKey(byLookupKey, asset.import_path, asset);
    addLookupKey(byLookupKey, asset.name, asset);
    addLookupKey(byLookupKey, asset.item, asset);
    addLookupKey(byLookupKey, `${asset.kind === 'package' ? 'p' : 'r'}/${asset.name}`, asset);

    const haystackLower = [
      asset.name,
      asset.role,
      asset.category ?? '',
      asset.purpose,
      asset.summary ?? '',
      docSnippets[i],
      asset.import_path,
      asset.signatures.join(' '),
      asset.dependencies.join(' ')
    ]
      .join(' ')
      .toLowerCase();

    const searchHit: CatalogSearchMatch = {
      id: asset.id,
      name: asset.name,
      item: asset.item,
      kind: asset.kind,
      role: asset.role,
      category: asset.category,
      network: asset.network,
      import_path: asset.import_path,
      network_paths: asset.network_paths,
      purpose: asset.purpose,
      summary: asset.summary,
      source_url: asset.source_url,
      license: asset.license,
      dependencies: asset.dependencies,
      test_dependencies: asset.test_dependencies,
      signatures: asset.signatures,
      sha256: asset.sha256,
      score: 0,
      compatible_on_network: true
    };

    searchRecords.push({
      index: i,
      asset,
      searchHit,
      nameLower: asset.name.toLowerCase(),
      haystackLower,
      baseKindBoost: asset.kind === 'package' ? 4 : 0
    });
  }

  return {
    path: catalogPath,
    assets,
    byImportPath,
    byLookupKey,
    buckets: buildSearchBuckets(searchRecords),
    searchCache: new TtlLruCache<CatalogSearchMatch[]>(128, 1024 * 1024),
    packMeta
  };
}

const PACK_META_SYM = Symbol('packMeta');

interface LazyAssetHolder {
  [PACK_META_SYM]: {
    packPath: string;
    metaEnd: number;
    blobs: Array<[number, number, number]>;
    fileBlobIds: Record<string, number>;
    docBlobId: number | null;
    limBlobId: number | null;
    gnomodBlobId: number | null;
  };
}

const packedAssetProto = {
  get files(): Record<string, string> {
    const m = (this as unknown as LazyAssetHolder)[PACK_META_SYM];
    const out: Record<string, string> = {};
    for (const [fn, blobId] of Object.entries(m.fileBlobIds)) {
      out[fn] = readPackedBlob(m.packPath, m.metaEnd, m.blobs, blobId);
    }
    return out;
  },
  get doc(): string | undefined {
    const m = (this as unknown as LazyAssetHolder)[PACK_META_SYM];
    if (m.docBlobId === null || m.docBlobId === undefined) return undefined;
    return readPackedBlob(m.packPath, m.metaEnd, m.blobs, m.docBlobId);
  },
  get limitations(): string | undefined {
    const m = (this as unknown as LazyAssetHolder)[PACK_META_SYM];
    if (m.limBlobId === null || m.limBlobId === undefined) return undefined;
    return readPackedBlob(m.packPath, m.metaEnd, m.blobs, m.limBlobId);
  },
  get gnomod(): string | undefined {
    const m = (this as unknown as LazyAssetHolder)[PACK_META_SYM];
    if (m.gnomodBlobId === null || m.gnomodBlobId === undefined) return undefined;
    return readPackedBlob(m.packPath, m.metaEnd, m.blobs, m.gnomodBlobId);
  }
};

function loadPackedCatalogIndex(packPath: string): CatalogIndex | null {
  const fd = fs.openSync(packPath, 'r');
  try {
    const header = Buffer.allocUnsafe(16);
    const bytesRead = fs.readSync(fd, header, 0, 16, 0);
    if (bytesRead < 16 || header.subarray(0, 8).toString('ascii') !== PACK_MAGIC) {
      return null;
    }
    const metaLen = header.readUInt32LE(8);
    const metaEnd = 16 + metaLen;
    const metaBuf = Buffer.allocUnsafe(metaLen);
    fs.readSync(fd, metaBuf, 0, metaLen, 16);
    const meta = JSON.parse(zlib.brotliDecompressSync(metaBuf).toString('utf8')) as PackedCatalogMeta;

    const fileBlobIdsByAsset = new Map<CatalogAsset, Record<string, number>>();
    const docSnippets: string[] = [];
    const assets: CatalogAsset[] = new Array(meta.assets.length);

    for (let i = 0; i < meta.assets.length; i += 1) {
      const entry = meta.assets[i];
      docSnippets.push(entry.docSnippet ?? '');
      const fileBlobIds = entry.fileBlobIds ?? {};
      const docBlobId = entry.docBlobId ?? null;
      const limBlobId = entry.limBlobId ?? null;
      const gnomodBlobId = entry.gnomodBlobId ?? null;

      delete entry.docSnippet;
      delete (entry as Partial<PackedAssetMeta>).fileBlobIds;
      delete (entry as Partial<PackedAssetMeta>).docBlobId;
      delete (entry as Partial<PackedAssetMeta>).limBlobId;
      delete (entry as Partial<PackedAssetMeta>).gnomodBlobId;

      const asset = Object.setPrototypeOf(entry, packedAssetProto) as unknown as CatalogAsset & LazyAssetHolder;
      asset[PACK_META_SYM] = {
        packPath,
        metaEnd,
        blobs: meta.blobs,
        fileBlobIds,
        docBlobId,
        limBlobId,
        gnomodBlobId
      };
      fileBlobIdsByAsset.set(asset, fileBlobIds);
      assets[i] = asset;
    }

    return buildCatalogIndex(packPath, assets, docSnippets, {
      packPath,
      metaEnd,
      blobs: meta.blobs,
      fileBlobIdsByAsset
    });
  } finally {
    fs.closeSync(fd);
  }
}

function getCatalogIndex(): CatalogIndex | null {
  if (cachedCatalogIndex && !process.env.GOOSEYARD_CATALOG_PATH?.trim()) {
    return cachedCatalogIndex;
  }
  const catalogPath = resolveCatalogPath();
  if (!catalogPath) return null;
  if (cachedCatalogIndex && cachedCatalogIndex.path === catalogPath) {
    return cachedCatalogIndex;
  }
  try {
    if (catalogPath.endsWith('.pack')) {
      const packed = loadPackedCatalogIndex(catalogPath);
      if (packed) {
        cachedCatalogIndex = packed;
        return cachedCatalogIndex;
      }
    }
    const raw = fs.readFileSync(catalogPath, 'utf8');
    const parsed = JSON.parse(raw) as CatalogFile;
    const assets = Array.isArray(parsed.assets) ? parsed.assets : [];
    const docSnippets = assets.map((a) => (a.doc ?? '').slice(0, 600));
    cachedCatalogIndex = buildCatalogIndex(catalogPath, assets, docSnippets);
    return cachedCatalogIndex;
  } catch {
    return null;
  }
}

/** Read a single file from a catalog asset without decompressing sibling files or doc/limitations blobs. */
export function getCatalogAssetFile(asset: CatalogAsset, filename: string): string | undefined {
  const idx = getCatalogIndex();
  const packMeta = idx?.packMeta;
  if (packMeta) {
    const fileBlobIds = packMeta.fileBlobIdsByAsset.get(asset);
    if (fileBlobIds && filename in fileBlobIds) {
      return readPackedBlob(packMeta.packPath, packMeta.metaEnd, packMeta.blobs, fileBlobIds[filename]);
    }
    return undefined;
  }
  return asset.files[filename];
}

/** List file names belonging to a catalog asset without decompressing file contents. */
export function getCatalogAssetFileNames(asset: CatalogAsset): string[] {
  const idx = getCatalogIndex();
  const packMeta = idx?.packMeta;
  if (packMeta) {
    const fileBlobIds = packMeta.fileBlobIdsByAsset.get(asset);
    if (fileBlobIds) return Object.keys(fileBlobIds);
  }
  return Object.keys(asset.files ?? {});
}

export function loadCosmicBullCatalog(): CatalogAsset[] {
  return getCatalogIndex()?.assets ?? [];
}

export function isCosmicBullPath(pkgPath: string): boolean {
  const trimmed = pkgPath.trim();
  if (!trimmed) return false;
  return Boolean(getCatalogIndex()?.byImportPath.has(trimmed));
}

export type CatalogSearchMatch = Omit<CatalogAsset, 'files' | 'doc' | 'limitations' | 'gnomod'> & {
  doc?: string;
  limitations?: string;
  gnomod?: string;
  files?: Record<string, string>;
  score: number;
  compatible_on_network: boolean;
};

export function searchCatalogAssets(options: {
  query?: string;
  network?: 'onyx-1' | 'gnoland-1' | 'all';
  kind?: 'package' | 'realm' | 'all';
  limit?: number;
}): CatalogSearchMatch[] {
  const idx = getCatalogIndex();
  if (!idx) return [];

  const query = String(options.query ?? '').trim().toLowerCase();
  const netFilter = options.network ?? 'gnoland-1';
  const kindFilter = options.kind ?? 'all';
  const limit = Math.max(1, Math.min(options.limit ?? 10, 30));

  const cacheKey = `${netFilter}:${kindFilter}:${limit}:${query}`;
  const cached = idx.searchCache.get(cacheKey);
  if (cached) return cached;

  const tokens = query ? query.split(/\s+/).filter(Boolean) : [];
  const records = idx.buckets.get(`${netFilter}:${kindFilter}`) ?? [];

  const matches: Array<{ rec: SearchRecord; score: number }> = [];
  for (let i = 0; i < records.length; i += 1) {
    const rec = records[i];
    let matchScore = 0;
    if (tokens.length > 0) {
      if (rec.nameLower === query) matchScore += 50;
      if (rec.haystackLower.includes(query)) matchScore += 20;
      for (let t = 0; t < tokens.length; t += 1) {
        const token = tokens[t];
        if (rec.nameLower.includes(token)) matchScore += 15;
        else if (rec.haystackLower.includes(token)) matchScore += 6;
      }
      if (matchScore === 0) continue;
    }
    matches.push({ rec, score: matchScore + rec.baseKindBoost });
  }

  matches.sort((a, b) => b.score - a.score || a.rec.asset.name.localeCompare(b.rec.asset.name));

  const out: CatalogSearchMatch[] = [];
  const count = Math.min(limit, matches.length);
  for (let i = 0; i < count; i += 1) {
    const { rec, score } = matches[i];
    out.push({ ...rec.searchHit, score });
  }
  idx.searchCache.set(cacheKey, out, 300_000, count * 256);
  return out;
}

export function findCatalogAsset(nameOrPath: string, network?: 'onyx-1' | 'gnoland-1'): {
  asset: CatalogAsset | null;
  otherNetworks: CatalogAsset[];
} {
  const idx = getCatalogIndex();
  if (!idx) return { asset: null, otherNetworks: [] };
  const target = nameOrPath.trim().toLowerCase();
  const matches = idx.byLookupKey.get(target);
  if (!matches || matches.length === 0) {
    return { asset: null, otherNetworks: [] };
  }
  if (!network) {
    return matches.length === 1
      ? { asset: matches[0], otherNetworks: [] }
      : { asset: matches[0], otherNetworks: matches.slice(1) };
  }
  if (matches.length === 1) {
    const only = matches[0];
    return only.network === network ? { asset: only, otherNetworks: [] } : { asset: null, otherNetworks: matches };
  }
  let exact: CatalogAsset | null = null;
  const others: CatalogAsset[] = [];
  for (let i = 0; i < matches.length; i += 1) {
    const item = matches[i];
    if (!exact && item.network === network) exact = item;
    else others.push(item);
  }
  return { asset: exact, otherNetworks: others };
}

export function validateAddress(value: string): string {
  const trimmed = value.trim();
  if (!ADDRESS_RE.test(trimmed)) {
    throw new Error(`Address '${trimmed}' must match ^g1[a-z0-9]{38}$`);
  }
  return trimmed;
}
