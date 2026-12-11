import { findCatalogAsset, getConfig, loadCosmicBullCatalog, normalizeNetwork, searchCatalogAssets } from '../config.js';
import { indexerListDeployers, indexerSearchPackages, indexerStats } from './indexer.js';
function classifyKind(pkgPath) {
    return pkgPath.startsWith('gno.land/p/') ? 'package' : 'realm';
}
function extractNamespace(pkgPath) {
    const parts = pkgPath.split('/');
    return parts[2] ?? '';
}
function extractName(pkgPath) {
    const parts = pkgPath.split('/');
    return parts[parts.length - 1] ?? pkgPath;
}
export async function discoverContracts(options) {
    const network = normalizeNetwork(options.network);
    const query = String(options.query ?? '').trim().toLowerCase();
    const kind = options.kind ?? 'all';
    const sourceMode = options.source ?? 'all';
    const limit = Math.max(1, Math.min(options.limit ?? 20, 50));
    const namespaceFilter = String(options.namespace ?? '').trim().toLowerCase();
    const prefixFilter = String(options.prefix ?? '').trim();
    const catalogByPath = new Map();
    for (const asset of loadCosmicBullCatalog()) {
        if (asset.network === network) {
            catalogByPath.set(asset.import_path, asset);
        }
    }
    const resultsByPath = new Map();
    let indexerAvailable;
    let indexerError;
    const shouldQueryIndexer = network === 'gnoland-1' && (sourceMode === 'indexer' || (sourceMode === 'all' && Boolean(getConfig().indexerUrl)));
    if (shouldQueryIndexer) {
        try {
            const res = await indexerSearchPackages({
                query: options.query?.trim() || undefined,
                kind: kind === 'all' ? undefined : kind,
                deployer: namespaceFilter || undefined,
                limit
            });
            indexerAvailable = true;
            for (const pkg of res.packages) {
                if (prefixFilter && !pkg.pkg_path.startsWith(prefixFilter))
                    continue;
                const ns = pkg.namespace || extractNamespace(pkg.pkg_path);
                const cat = catalogByPath.get(pkg.pkg_path);
                const indexerBoost = Math.round((pkg.package_score ?? 0) / 5);
                resultsByPath.set(pkg.pkg_path, {
                    pkgPath: pkg.pkg_path,
                    name: cat?.name || pkg.name || extractName(pkg.pkg_path),
                    kind: classifyKind(pkg.pkg_path),
                    network: 'gnoland-1',
                    source: cat ? 'indexer+catalog' : 'indexer',
                    namespace: ns,
                    ...(cat
                        ? {
                            purpose: cat.purpose,
                            category: cat.category,
                            signatures: cat.signatures,
                            networkPaths: cat.network_paths
                        }
                        : {}),
                    summary: cat?.summary || pkg.summary,
                    era: pkg.era,
                    domain: pkg.domain,
                    securityModel: pkg.security_model,
                    deployerTier: pkg.deployer_tier,
                    packageScore: pkg.package_score,
                    msgCallCount: pkg.msg_call_count,
                    dependencies: cat?.dependencies ?? pkg.imports,
                    score: 10 + indexerBoost + (cat ? 5 : 0)
                });
            }
        }
        catch (error) {
            indexerAvailable = false;
            indexerError = error instanceof Error ? error.message : String(error);
            if (sourceMode === 'indexer') {
                throw error;
            }
        }
    }
    else if (sourceMode === 'indexer' && network !== 'gnoland-1') {
        throw new Error(`Indexer source only holds 'gnoland-1' packages, requested '${network}'.`);
    }
    if (sourceMode !== 'indexer') {
        const catalogMatches = searchCatalogAssets({
            query,
            network,
            kind,
            limit: 50
        });
        for (const asset of catalogMatches) {
            const ns = extractNamespace(asset.import_path);
            if (namespaceFilter && ns.toLowerCase() !== namespaceFilter)
                continue;
            if (prefixFilter && !asset.import_path.startsWith(prefixFilter))
                continue;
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
    const sorted = Array.from(resultsByPath.values()).sort((a, b) => b.score - a.score || a.pkgPath.localeCompare(b.pkgPath));
    return {
        network,
        query: options.query ?? '',
        kind,
        totalMatches: sorted.length,
        ...(indexerAvailable !== undefined ? { indexerAvailable } : {}),
        ...(indexerError ? { indexerError } : {}),
        contracts: sorted.slice(0, limit)
    };
}
export async function getChainOverview(network) {
    const resolvedNetwork = normalizeNetwork(network);
    const catalogCount = loadCosmicBullCatalog().filter((a) => a.network === resolvedNetwork).length;
    let indexerAvailable = false;
    let indexerError;
    let packages = 0;
    let realms = 0;
    let functions = 0;
    let files = 0;
    let deployers = 0;
    let findings = 0;
    let msgCalls = 0;
    let byEra = {};
    let byDomain = {};
    let bySecurity = {};
    let topDeployers = [];
    if (resolvedNetwork === 'gnoland-1' && getConfig().indexerUrl) {
        try {
            const [stats, depRes] = await Promise.all([
                indexerStats(),
                indexerListDeployers({ limit: 15 })
            ]);
            indexerAvailable = true;
            packages = stats.by_kind?.package ?? 0;
            realms = stats.by_kind?.realm ?? 0;
            functions = stats.total_functions;
            files = stats.total_files;
            deployers = stats.total_deployers;
            findings = stats.total_findings;
            msgCalls = stats.total_msg_calls;
            byEra = stats.by_era ?? {};
            byDomain = stats.by_domain ?? {};
            bySecurity = stats.by_security ?? {};
            topDeployers = depRes.deployers.map((d) => ({
                deployer: d.deployer,
                tier: d.tier,
                reputationScore: d.reputation_score,
                packageCount: d.package_count,
                msgCalls: d.total_msg_calls
            }));
        }
        catch (error) {
            indexerError = error instanceof Error ? error.message : String(error);
        }
    }
    return {
        network: resolvedNetwork,
        indexerAvailable,
        ...(indexerError ? { indexerError } : {}),
        counts: {
            packages,
            realms,
            functions,
            files,
            deployers,
            findings,
            msgCalls,
            catalogAssets: catalogCount
        },
        byEra,
        byDomain,
        bySecurity,
        topDeployers
    };
}
export function lookupCatalogFallback(pkgPath, network) {
    return findCatalogAsset(pkgPath, network).asset;
}
