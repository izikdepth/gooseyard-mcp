import {
  findCatalogAsset,
  loadCosmicBullCatalog,
  resolveRpcUrl,
  searchCatalogAssets,
  type CatalogAsset
} from '../config.js';
import { qpaths, rpcStatus, type ChainStatus } from './rpc.js';

export interface DiscoveredContract {
  pkgPath: string;
  name: string;
  kind: 'package' | 'realm';
  network: 'onyx-1' | 'gnoland-1';
  source: 'live+catalog' | 'live-rpc' | 'catalog-only';
  namespace: string;
  purpose?: string;
  summary?: string;
  category?: string;
  signatures?: string[];
  dependencies?: string[];
  networkPaths?: Record<string, string>;
  score: number;
}

export interface DiscoverOptions {
  query?: string;
  prefix?: string;
  namespace?: string;
  kind?: 'package' | 'realm' | 'all';
  network?: 'onyx-1' | 'gnoland-1';
  source?: 'all' | 'live' | 'catalog';
  limit?: number;
}

function classifyKind(pkgPath: string): 'package' | 'realm' {
  return pkgPath.startsWith('gno.land/p/') ? 'package' : 'realm';
}

function extractNamespace(pkgPath: string): string {
  const parts = pkgPath.split('/');
  return parts[2] ?? '';
}

function extractName(pkgPath: string): string {
  const parts = pkgPath.split('/');
  return parts[parts.length - 1] ?? pkgPath;
}

export async function discoverContracts(options: DiscoverOptions): Promise<{
  network: 'onyx-1' | 'gnoland-1';
  rpcUrl: string;
  query: string;
  kind: 'package' | 'realm' | 'all';
  totalLiveMatches: number;
  rpcAvailable: boolean;
  rpcError?: string;
  contracts: DiscoveredContract[];
}> {
  const { network, rpcUrl } = resolveRpcUrl(options.network);
  const query = String(options.query ?? '').trim().toLowerCase();
  const tokens = query.split(/\s+/).filter(Boolean);
  const kind = options.kind ?? 'all';
  const sourceMode = options.source ?? 'all';
  const limit = Math.max(1, Math.min(options.limit ?? 20, 50));
  const namespaceFilter = String(options.namespace ?? '').trim().toLowerCase();
  const prefixFilter = String(options.prefix ?? '').trim();

  const catalogByPath = new Map<string, CatalogAsset>();
  for (const asset of loadCosmicBullCatalog()) {
    if (asset.network === network) {
      catalogByPath.set(asset.import_path, asset);
    }
  }

  let livePaths: string[] = [];
  let rpcAvailable = false;
  let rpcError: string | undefined;

  if (sourceMode !== 'catalog') {
    try {
      const prefixesToQuery: string[] = [];
      if (prefixFilter) {
        prefixesToQuery.push(prefixFilter);
      } else if (namespaceFilter) {
        if (kind !== 'realm') prefixesToQuery.push(`gno.land/p/${namespaceFilter}/`);
        if (kind !== 'package') prefixesToQuery.push(`gno.land/r/${namespaceFilter}/`);
      } else {
        if (kind !== 'realm') prefixesToQuery.push('gno.land/p/');
        if (kind !== 'package') prefixesToQuery.push('gno.land/r/');
      }

      const batches = await Promise.all(prefixesToQuery.map((pfx) => qpaths(pfx, { rpcUrl })));
      livePaths = Array.from(new Set(batches.flat()));
      rpcAvailable = true;
    } catch (error) {
      rpcError = error instanceof Error ? error.message : String(error);
    }
  }

  const resultsByPath = new Map<string, DiscoveredContract>();

  for (const pkgPath of livePaths) {
    const assetKind = classifyKind(pkgPath);
    if (kind !== 'all' && assetKind !== kind) continue;
    const ns = extractNamespace(pkgPath);
    if (namespaceFilter && ns.toLowerCase() !== namespaceFilter) continue;

    const cat = catalogByPath.get(pkgPath);
    const name = cat?.name ?? extractName(pkgPath);
    const haystack = [
      pkgPath,
      name,
      ns,
      cat?.purpose ?? '',
      cat?.summary ?? '',
      cat?.category ?? '',
      cat?.signatures.join(' ') ?? ''
    ]
      .join(' ')
      .toLowerCase();

    let score = cat ? 5 : 1;
    if (tokens.length > 0) {
      let matched = 0;
      if (name.toLowerCase() === query || pkgPath.toLowerCase() === query) {
        score += 60;
        matched += 1;
      } else if (haystack.includes(query)) {
        score += 25;
        matched += 1;
      }
      for (const token of tokens) {
        if (name.toLowerCase().includes(token)) {
          score += 18;
          matched += 1;
        } else if (pkgPath.toLowerCase().includes(token)) {
          score += 12;
          matched += 1;
        } else if (haystack.includes(token)) {
          score += 6;
          matched += 1;
        }
      }
      if (matched === 0) continue;
    } else if (pkgPath.startsWith('gno.land/p/nt/')) {
      score += 4;
    }

    resultsByPath.set(pkgPath, {
      pkgPath,
      name,
      kind: assetKind,
      network,
      source: cat ? 'live+catalog' : 'live-rpc',
      namespace: ns,
      ...(cat
        ? {
            purpose: cat.purpose,
            summary: cat.summary,
            category: cat.category,
            signatures: cat.signatures,
            dependencies: cat.dependencies,
            networkPaths: cat.network_paths
          }
        : {}),
      score
    });
  }

  if (sourceMode !== 'live') {
    const catalogMatches = searchCatalogAssets({
      query,
      network,
      kind,
      limit: 50
    });
    for (const asset of catalogMatches) {
      const ns = extractNamespace(asset.import_path);
      if (namespaceFilter && ns.toLowerCase() !== namespaceFilter) continue;
      if (prefixFilter && !asset.import_path.startsWith(prefixFilter)) continue;

      const existing = resultsByPath.get(asset.import_path);
      if (existing) {
        existing.score += asset.score;
        continue;
      }
      resultsByPath.set(asset.import_path, {
        pkgPath: asset.import_path,
        name: asset.name,
        kind: asset.kind,
        network,
        source: 'catalog-only',
        namespace: ns,
        purpose: asset.purpose,
        summary: asset.summary,
        category: asset.category,
        signatures: asset.signatures,
        dependencies: asset.dependencies,
        networkPaths: asset.network_paths,
        score: asset.score
      });
    }
  }

  const sorted = Array.from(resultsByPath.values()).sort(
    (a, b) => b.score - a.score || a.pkgPath.localeCompare(b.pkgPath)
  );

  return {
    network,
    rpcUrl,
    query: options.query ?? '',
    kind,
    totalLiveMatches: sorted.length,
    rpcAvailable,
    ...(rpcError ? { rpcError } : {}),
    contracts: sorted.slice(0, limit)
  };
}

export async function getChainOverview(network?: 'onyx-1' | 'gnoland-1'): Promise<{
  network: 'onyx-1' | 'gnoland-1';
  status: ChainStatus | null;
  rpcError?: string;
  counts: {
    packages: number;
    realms: number;
    ntPackages: number;
    catalogAssets: number;
  };
  topNamespaces: Array<{ namespace: string; packages: number; realms: number }>;
}> {
  const { network: resolvedNetwork, rpcUrl } = resolveRpcUrl(network);
  const catalogCount = loadCosmicBullCatalog().filter((a) => a.network === resolvedNetwork).length;

  let status: ChainStatus | null = null;
  let pkgPaths: string[] = [];
  let realmPaths: string[] = [];
  let rpcError: string | undefined;

  try {
    const [st, pkgs, realms] = await Promise.all([
      rpcStatus({ rpcUrl }),
      qpaths('gno.land/p/', { rpcUrl }),
      qpaths('gno.land/r/', { rpcUrl })
    ]);
    status = st;
    pkgPaths = pkgs;
    realmPaths = realms;
  } catch (error) {
    rpcError = error instanceof Error ? error.message : String(error);
  }

  const nsCounts = new Map<string, { packages: number; realms: number }>();
  for (const p of pkgPaths) {
    const ns = extractNamespace(p);
    const entry = nsCounts.get(ns) ?? { packages: 0, realms: 0 };
    entry.packages += 1;
    nsCounts.set(ns, entry);
  }
  for (const r of realmPaths) {
    const ns = extractNamespace(r);
    const entry = nsCounts.get(ns) ?? { packages: 0, realms: 0 };
    entry.realms += 1;
    nsCounts.set(ns, entry);
  }

  const topNamespaces = Array.from(nsCounts.entries())
    .map(([namespace, c]) => ({ namespace, ...c }))
    .sort((a, b) => b.packages + b.realms - (a.packages + a.realms))
    .slice(0, 15);

  return {
    network: resolvedNetwork,
    status,
    ...(rpcError ? { rpcError } : {}),
    counts: {
      packages: pkgPaths.length,
      realms: realmPaths.length,
      ntPackages: pkgPaths.filter((p) => p.startsWith('gno.land/p/nt/')).length,
      catalogAssets: catalogCount
    },
    topNamespaces
  };
}

export function lookupCatalogFallback(pkgPath: string, network?: 'onyx-1' | 'gnoland-1'): CatalogAsset | null {
  return findCatalogAsset(pkgPath, network).asset;
}
