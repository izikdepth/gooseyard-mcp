import { findCatalogAsset, getCatalogAssetFile, getCatalogAssetFileNames, getConfig, normalizeNetwork, validateAddress, validateGnoPath, validateRelativeFilePath } from '../config.js';
import { mapWithConcurrency } from './cache.js';
import { indexerPackageContext } from './indexer.js';
import { extractGnoDependencies, parseGnoFunctionSignatures, parseGnomodToml, parseGnoSourceFile } from './parser.js';
const DEP_FETCH_CONCURRENCY = 6;
const REMOTE_RPC_HINT = {
    'onyx-1': 'https://rpc.onyx.testnets.gno.land:443',
    'gnoland-1': 'https://rpc.gno.land:443'
};
function buildCombinedSource(files) {
    return Object.keys(files)
        .sort()
        .map((name) => `// === ${name} ===\n${files[name]}`)
        .join('\n\n');
}
function isTestFileName(name) {
    return name.endsWith('_test.gno') || name.endsWith('_filetest.gno');
}
function attachLazySource(obj, files) {
    let cached;
    Object.defineProperty(obj, 'source', {
        enumerable: false,
        configurable: true,
        get() {
            if (cached === undefined) {
                cached = buildCombinedSource(files);
            }
            return cached;
        }
    });
}
export async function readSource(pkgPath, network, file, options = {}) {
    const normalized = validateGnoPath(pkgPath);
    const safeFile = file ? validateRelativeFilePath(file) : undefined;
    const includeTests = options.includeTests ?? true;
    const resolvedNetwork = normalizeNetwork(network);
    const target = safeFile ? `${normalized}/${safeFile}` : normalized;
    const { asset } = findCatalogAsset(normalized, resolvedNetwork);
    let indexerError;
    if (resolvedNetwork === 'gnoland-1' && getConfig().indexerUrl) {
        try {
            const bundle = await indexerPackageContext(normalized, { format: 'json', files: true });
            if (typeof bundle !== 'string') {
                const allFiles = {};
                for (const f of bundle.package?.files ?? []) {
                    if (!safeFile && !includeTests && isTestFileName(f.filename))
                        continue;
                    allFiles[f.filename] = f.content;
                }
                if (bundle.package?.gnomod_toml && !allFiles['gnomod.toml']) {
                    allFiles['gnomod.toml'] = bundle.package.gnomod_toml;
                }
                const deps = bundle.package?.imports?.filter((d) => d.startsWith('gno.land/')) ?? extractGnoDependencies(allFiles);
                if (safeFile) {
                    if (!(safeFile in allFiles)) {
                        throw new Error(`File '${safeFile}' not found in indexed package '${normalized}'`);
                    }
                    const files = { [safeFile]: allFiles[safeFile] };
                    return {
                        pkgPath: target,
                        network: resolvedNetwork,
                        indexed: true,
                        files,
                        source: allFiles[safeFile],
                        dependencies: deps,
                        signatures: asset?.signatures ?? []
                    };
                }
                const fileList = Object.keys(allFiles).sort();
                const res = {
                    pkgPath: target,
                    network: resolvedNetwork,
                    indexed: true,
                    fileList,
                    files: allFiles,
                    dependencies: deps,
                    signatures: asset?.signatures ?? []
                };
                attachLazySource(res, allFiles);
                return res;
            }
        }
        catch (error) {
            indexerError = error instanceof Error ? error.message : String(error);
        }
    }
    if (asset) {
        if (safeFile) {
            const single = getCatalogAssetFile(asset, safeFile);
            if (single === undefined) {
                throw new Error(`File '${safeFile}' not found in catalog package '${normalized}'`);
            }
            return {
                pkgPath: target,
                network: resolvedNetwork,
                indexed: false,
                fallback: 'vendored-catalog',
                ...(indexerError ? { indexerError } : {}),
                files: { [safeFile]: single },
                source: single,
                dependencies: asset.dependencies,
                signatures: asset.signatures
            };
        }
        let files;
        if (includeTests) {
            files = asset.files;
        }
        else {
            files = {};
            for (const fn of getCatalogAssetFileNames(asset)) {
                if (isTestFileName(fn))
                    continue;
                const content = getCatalogAssetFile(asset, fn);
                if (content !== undefined)
                    files[fn] = content;
            }
        }
        const res = {
            pkgPath: target,
            network: resolvedNetwork,
            indexed: false,
            fallback: 'vendored-catalog',
            ...(indexerError ? { indexerError } : {}),
            fileList: Object.keys(files).sort(),
            files,
            dependencies: asset.dependencies,
            signatures: asset.signatures
        };
        attachLazySource(res, files);
        return res;
    }
    throw new Error(indexerError ??
        `Package '${normalized}' was not found in the ${resolvedNetwork} indexer or vendored catalog.`);
}
export async function readPackageMeta(pkgPath, network) {
    const normalized = validateGnoPath(pkgPath);
    const resolvedNetwork = normalizeNetwork(network);
    const { asset } = findCatalogAsset(normalized, resolvedNetwork);
    let indexerError;
    if (resolvedNetwork === 'gnoland-1' && getConfig().indexerUrl) {
        try {
            const bundle = await indexerPackageContext(normalized, { format: 'json', files: false });
            if (typeof bundle !== 'string' && bundle.package) {
                return {
                    pkgPath: normalized,
                    network: resolvedNetwork,
                    indexed: true,
                    meta: {
                        ...bundle.package,
                        deployer_profile: bundle.deployer_profile,
                        used_by: bundle.used_by,
                        version_lineage: bundle.version_lineage
                    },
                    ...(asset
                        ? {
                            catalog: {
                                name: asset.name,
                                kind: asset.kind,
                                dependencies: asset.dependencies,
                                signatures: asset.signatures
                            }
                        }
                        : {})
                };
            }
        }
        catch (error) {
            indexerError = error instanceof Error ? error.message : String(error);
        }
    }
    if (asset) {
        return {
            pkgPath: normalized,
            network: resolvedNetwork,
            indexed: false,
            fallback: 'vendored-catalog',
            ...(indexerError ? { indexerError } : {}),
            meta: {
                name: asset.name,
                kind: asset.kind,
                import_path: asset.import_path,
                network: asset.network,
                gnomod: asset.gnomod ?? '',
                dependencies: asset.dependencies,
                signatures: asset.signatures,
                sha256: asset.sha256,
                purpose: asset.purpose,
                limitations: asset.limitations ?? ''
            }
        };
    }
    throw new Error(indexerError ??
        `Package metadata for '${normalized}' was not found in the ${resolvedNetwork} indexer or vendored catalog.`);
}
export async function listFunctions(pkgPath, network) {
    const normalized = validateGnoPath(pkgPath);
    const kind = normalized.startsWith('gno.land/p/') ? 'package' : 'realm';
    const resolvedNetwork = normalizeNetwork(network);
    const { asset } = findCatalogAsset(normalized, resolvedNetwork);
    try {
        const src = await readSource(normalized, resolvedNetwork, undefined, { includeTests: false });
        const files = (src.files ?? {});
        const sigLines = [];
        for (const [fn, content] of Object.entries(files)) {
            if (!fn.endsWith('.gno') || isTestFileName(fn))
                continue;
            const parsed = parseGnoSourceFile(fn, content);
            for (const decl of parsed.decls) {
                if (decl.kind === 'func' || decl.kind === 'method') {
                    sigLines.push(decl.signature);
                }
            }
        }
        const functions = parseGnoFunctionSignatures(sigLines.join('\n'));
        return {
            pkgPath: normalized,
            kind,
            network: resolvedNetwork,
            source: src.indexed ? 'indexer-source-parsed' : 'vendored-catalog-fallback',
            ...(src.indexerError ? { indexerError: src.indexerError } : {}),
            functions,
            readOnlyFunctions: functions.filter((f) => !f.mutatesState).map((f) => f.name),
            crossingFunctions: functions.filter((f) => f.isCrossing).map((f) => f.name),
            capabilityHelpers: functions.filter((f) => f.usesSecondaryRealm).map((f) => f.name)
        };
    }
    catch (error) {
        if (asset) {
            const functions = parseGnoFunctionSignatures(asset.signatures.join('\n'));
            return {
                pkgPath: normalized,
                kind,
                network: resolvedNetwork,
                source: 'vendored-catalog-fallback',
                indexerError: error instanceof Error ? error.message : String(error),
                functions,
                readOnlyFunctions: functions.filter((f) => !f.mutatesState).map((f) => f.name),
                crossingFunctions: functions.filter((f) => f.isCrossing).map((f) => f.name),
                capabilityHelpers: functions.filter((f) => f.usesSecondaryRealm).map((f) => f.name)
            };
        }
        throw error;
    }
}
export async function resolveDependencyTree(pkgPath, network, maxDepth = 4, seedRoot) {
    const root = validateGnoPath(pkgPath);
    const resolvedNetwork = normalizeNetwork(network);
    const nodes = {};
    const stdlibSet = new Set();
    const visited = new Set([root]);
    const indexerEnabled = resolvedNetwork === 'gnoland-1' && Boolean(getConfig().indexerUrl);
    let frontier = [];
    if (seedRoot) {
        const rootKind = root.startsWith('gno.land/p/') ? 'package' : 'realm';
        nodes[root] = {
            pkgPath: root,
            kind: rootKind,
            existsOnNetwork: seedRoot.existsOnNetwork,
            source: seedRoot.source,
            gnoDependencies: seedRoot.gnoDependencies,
            stdlibDependencies: seedRoot.stdlibDependencies
        };
        for (const s of seedRoot.stdlibDependencies)
            stdlibSet.add(s);
        if (maxDepth > 0) {
            for (const dep of seedRoot.gnoDependencies) {
                if (!visited.has(dep)) {
                    visited.add(dep);
                    frontier.push({ path: dep, depth: 1 });
                }
            }
        }
    }
    else {
        frontier = [{ path: root, depth: 0 }];
    }
    const inspectNode = async (current) => {
        const kind = current.path.startsWith('gno.land/p/') ? 'package' : 'realm';
        let existsOnNetwork = false;
        let source = 'missing';
        const gnoDepSet = new Set();
        const stdDepSet = new Set();
        let nodeError;
        try {
            let resolvedViaFastPath = false;
            // For indexer-backed lookups, fetch lightweight metadata (files: false) first
            // so transitive dependency traversal skips transferring full source files.
            if (indexerEnabled) {
                try {
                    const bundle = await indexerPackageContext(current.path, { format: 'json', files: false });
                    if (typeof bundle !== 'string' && bundle.package && Array.isArray(bundle.package.imports)) {
                        existsOnNetwork = true;
                        source = 'mainnet-indexer';
                        for (const dep of bundle.package.imports) {
                            if (dep.startsWith('gno.land/'))
                                gnoDepSet.add(dep);
                            else
                                stdDepSet.add(dep);
                        }
                        resolvedViaFastPath = true;
                    }
                }
                catch {
                    // Fall through to readSource (which handles catalog fallback and detailed error reporting)
                }
            }
            if (!resolvedViaFastPath) {
                const cat = findCatalogAsset(current.path, resolvedNetwork).asset;
                if (!indexerEnabled && cat && Array.isArray(cat.dependencies)) {
                    // Catalog metadata already carries all non-test dependencies without decompressing files
                    existsOnNetwork = true;
                    source = 'catalog-fallback';
                    for (const dep of cat.dependencies) {
                        if (dep.startsWith('gno.land/'))
                            gnoDepSet.add(dep);
                        else
                            stdDepSet.add(dep);
                    }
                }
                else {
                    const srcRes = await readSource(current.path, resolvedNetwork, undefined, { includeTests: false });
                    existsOnNetwork = Boolean(srcRes.indexed || cat);
                    source = srcRes.indexed ? 'mainnet-indexer' : 'catalog-fallback';
                    const files = (srcRes.files ?? {});
                    for (const [fn, content] of Object.entries(files)) {
                        if (!fn.endsWith('.gno') || isTestFileName(fn))
                            continue;
                        const parsed = parseGnoSourceFile(fn, content);
                        for (const imp of parsed.imports) {
                            if (imp.isStdlib)
                                stdDepSet.add(imp.path);
                            else
                                gnoDepSet.add(imp.path);
                        }
                    }
                    if (gnoDepSet.size === 0 && Array.isArray(srcRes.dependencies)) {
                        for (const dep of srcRes.dependencies) {
                            if (dep.startsWith('gno.land/'))
                                gnoDepSet.add(dep);
                            else
                                stdDepSet.add(dep);
                        }
                    }
                }
            }
        }
        catch (error) {
            nodeError = error instanceof Error ? error.message : String(error);
        }
        const gnoDependencies = Array.from(gnoDepSet).sort();
        const stdlibDependencies = Array.from(stdDepSet).sort();
        return {
            node: {
                pkgPath: current.path,
                kind,
                existsOnNetwork,
                source,
                gnoDependencies,
                stdlibDependencies,
                ...(nodeError ? { error: nodeError } : {})
            },
            nextDeps: current.depth < maxDepth ? gnoDependencies : []
        };
    };
    while (frontier.length > 0) {
        const layer = await mapWithConcurrency(frontier, DEP_FETCH_CONCURRENCY, inspectNode);
        const nextFrontier = [];
        for (let i = 0; i < layer.length; i += 1) {
            const current = frontier[i];
            const { node, nextDeps } = layer[i];
            nodes[current.path] = node;
            for (const stdImp of node.stdlibDependencies) {
                stdlibSet.add(stdImp);
            }
            for (const dep of nextDeps) {
                if (!visited.has(dep)) {
                    visited.add(dep);
                    nextFrontier.push({ path: dep, depth: current.depth + 1 });
                }
            }
        }
        frontier = nextFrontier;
    }
    const missingDependencies = Object.values(nodes)
        .filter((n) => !n.existsOnNetwork)
        .map((n) => n.pkgPath);
    return {
        root,
        network: resolvedNetwork,
        allDependenciesAvailable: missingDependencies.length === 0,
        missingDependencies,
        nodes,
        stdlibImports: Array.from(stdlibSet).sort()
    };
}
export async function generateIntegrationGuide(pkgPath, network) {
    const normalized = validateGnoPath(pkgPath);
    const kind = normalized.startsWith('gno.land/p/') ? 'package' : 'realm';
    const resolvedNetwork = normalizeNetwork(network);
    const { asset, otherNetworks } = findCatalogAsset(normalized, resolvedNetwork);
    // Single root fetch + single parse pass (instead of 3 fetches and 4 parses)
    const srcRes = await readSource(normalized, resolvedNetwork, undefined, { includeTests: false });
    const files = (srcRes.files ?? {});
    let packageName = normalized.split('/').pop() ?? 'pkg';
    let packageDoc = '';
    const allDecls = [];
    const sigLines = [];
    const gnoDepSet = new Set();
    const stdDepSet = new Set();
    let gnomod;
    for (const [fn, content] of Object.entries(files)) {
        if (fn === 'gnomod.toml' || fn === 'gno.mod') {
            gnomod = parseGnomodToml(content);
            continue;
        }
        if (!fn.endsWith('.gno') || isTestFileName(fn))
            continue;
        const parsed = parseGnoSourceFile(fn, content);
        if (parsed.packageName)
            packageName = parsed.packageName;
        if (parsed.packageDoc && !packageDoc)
            packageDoc = parsed.packageDoc;
        for (const imp of parsed.imports) {
            if (imp.isStdlib)
                stdDepSet.add(imp.path);
            else
                gnoDepSet.add(imp.path);
        }
        for (const decl of parsed.decls) {
            allDecls.push(decl);
            if (decl.kind === 'func' || decl.kind === 'method') {
                sigLines.push(decl.signature);
            }
        }
    }
    if (gnoDepSet.size === 0 && Array.isArray(srcRes.dependencies)) {
        for (const dep of srcRes.dependencies) {
            if (dep.startsWith('gno.land/'))
                gnoDepSet.add(dep);
            else
                stdDepSet.add(dep);
        }
    }
    const rootGnoDeps = Array.from(gnoDepSet).sort();
    const rootStdDeps = Array.from(stdDepSet).sort();
    const parsedFuncs = parseGnoFunctionSignatures(sigLines.join('\n'));
    const depRes = await resolveDependencyTree(normalized, resolvedNetwork, 2, {
        existsOnNetwork: Boolean(srcRes.indexed || asset),
        source: srcRes.indexed ? 'mainnet-indexer' : 'catalog-fallback',
        gnoDependencies: rootGnoDeps,
        stdlibDependencies: rootStdDeps
    });
    const docByFunc = new Map();
    for (const d of allDecls) {
        if ((d.kind === 'func' || d.kind === 'method') && d.doc && !docByFunc.has(d.name)) {
            docByFunc.set(d.name, d.doc);
        }
    }
    const enrichedFuncs = parsedFuncs.map((f) => ({
        ...f,
        doc: docByFunc.get(f.name) ?? ''
    }));
    const readOnlyApi = enrichedFuncs.filter((f) => !f.mutatesState);
    const crossingEntrypoints = enrichedFuncs.filter((f) => f.isCrossing);
    const capabilityHelpers = enrichedFuncs.filter((f) => f.usesSecondaryRealm);
    const typesAndConstants = allDecls.filter((d) => d.kind === 'type' || d.kind === 'const' || d.kind === 'var');
    const sampleAlias = packageName.replace(/[^A-Za-z0-9_]/g, '');
    let reuseSnippet = '';
    if (kind === 'package') {
        const sampleCap = capabilityHelpers[0];
        const samplePure = readOnlyApi[0];
        const callLines = [];
        if (sampleCap) {
            callLines.push(`\t// Inside your realm's crossing entrypoint func MyAction(cur realm, ...):`);
            callLines.push(`\t// ${sampleAlias}.${sampleCap.name}(0, cur, ...) // ${sampleCap.signature}`);
        }
        if (samplePure) {
            callLines.push(`\t// Pure helper: ${sampleAlias}.${samplePure.name}(...) // ${samplePure.signature}`);
        }
        reuseSnippet = [
            `import "${normalized}"`,
            '',
            ...(callLines.length > 0 ? callLines : [`// See exported API for ${sampleAlias}`])
        ].join('\n');
    }
    else {
        const sampleCross = crossingEntrypoints[0];
        const sampleRead = readOnlyApi[0];
        reuseSnippet = [
            `// Option 1: Cross-realm call from another Gno realm`,
            `import "${normalized}"`,
            ...(sampleCross
                ? [`// ${sampleAlias}.${sampleCross.name}(cross, ...) // ${sampleCross.signature}`]
                : []),
            ...(sampleRead
                ? [`// Read-only call: ${sampleAlias}.${sampleRead.name}(...) // ${sampleRead.signature}`]
                : []),
            '',
            `// Option 2: Direct EOA transaction via MsgCall / gnokey`,
            ...(sampleCross
                ? [`// Use gno_build_call_tx with realm="${normalized}" and funcName="${sampleCross.name}"`]
                : [])
        ].join('\n');
    }
    return {
        pkgPath: normalized,
        packageName,
        kind,
        network: resolvedNetwork,
        indexed: srcRes.indexed,
        ...(asset
            ? {
                catalog: {
                    purpose: asset.purpose,
                    summary: asset.summary ?? '',
                    limitations: asset.limitations ?? '',
                    networkPaths: asset.network_paths,
                    sourceUrl: asset.source_url
                }
            }
            : {}),
        ...(otherNetworks.length > 0
            ? {
                otherNetworks: otherNetworks.map((o) => ({ network: o.network, importPath: o.import_path }))
            }
            : {}),
        packageDoc,
        gnomod,
        dependencies: {
            allAvailableOnTargetNetwork: depRes.allDependenciesAvailable,
            missingDependencies: depRes.missingDependencies,
            gnoImports: rootGnoDeps,
            stdlibImports: rootStdDeps
        },
        api: {
            readOnlyApi,
            crossingEntrypoints,
            capabilityHelpers,
            typesAndConstants
        },
        reuseSnippet
    };
}
export async function buildUnsignedCallTx(options) {
    const normalizedRealm = validateGnoPath(options.realm, 'realm');
    const resolvedNetwork = normalizeNetwork(options.network);
    const caller = options.caller ? validateAddress(options.caller) : '<CALLER_G1_ADDRESS>';
    const send = options.send?.trim() ?? '';
    if (send && !/^\d+[a-zA-Z0-9/]+(?:,\d+[a-zA-Z0-9/]+)*$/.test(send)) {
        throw new Error(`Invalid send coin format '${send}'. Expected e.g. "1000000ugnot".`);
    }
    const gasWanted = options.gasWanted ?? 2000000;
    const gasFee = options.gasFee?.trim() || '1000000ugnot';
    const rawArgs = options.args ?? [];
    const stringArgs = rawArgs.map((a) => String(a));
    const fnList = await listFunctions(normalizedRealm, resolvedNetwork);
    const fn = fnList.functions.find((f) => f.name === options.funcName);
    if (!fn) {
        throw new Error(`Function '${options.funcName}' not found on ${normalizedRealm}. Crossing entrypoints: ${fnList.crossingFunctions.join(', ') || 'none'}`);
    }
    if (!fn.isCrossing) {
        throw new Error(`Function '${options.funcName}' (${fn.signature}) is NOT a crossing entrypoint (no leading 'cur realm' parameter).`);
    }
    // In Gno MsgCall, the leading `cur realm` parameter is injected by the VM and NOT passed in args.
    const expectedCallParams = fn.params.slice(1);
    if (stringArgs.length !== expectedCallParams.length) {
        throw new Error(`Argument count mismatch for ${fn.signature}: expected ${expectedCallParams.length} argument(s) after 'cur realm' (${expectedCallParams.map((p) => `${p.name || '_'} ${p.type}`).join(', ') || 'none'}), got ${stringArgs.length}.`);
    }
    expectedCallParams.forEach((param, idx) => {
        const val = rawArgs[idx];
        const pType = param.type.toLowerCase();
        if (pType === 'address') {
            validateAddress(String(val));
        }
        else if (pType.startsWith('uint') && typeof val === 'number' && val < 0) {
            throw new Error(`Argument ${idx} (${param.name || pType}) must be non-negative.`);
        }
    });
    const chainId = resolvedNetwork;
    const remoteUrl = REMOTE_RPC_HINT[resolvedNetwork];
    const unsignedMsgCall = {
        '@type': '/vm.m_call',
        caller,
        send,
        pkg_path: normalizedRealm,
        func: options.funcName,
        args: stringArgs
    };
    const argFlags = stringArgs.map((a) => `-args ${JSON.stringify(a)}`).join(' ');
    const sendFlag = send ? `-send ${JSON.stringify(send)} ` : '';
    const memoFlag = options.memo ? `-memo ${JSON.stringify(options.memo)} ` : '';
    const gnokeyCommand = [
        'gnokey maketx call',
        `-pkgpath ${JSON.stringify(normalizedRealm)}`,
        `-func ${JSON.stringify(options.funcName)}`,
        argFlags,
        `${sendFlag}-gas-fee ${JSON.stringify(gasFee)}`,
        `-gas-wanted ${gasWanted}`,
        `-chainid ${JSON.stringify(chainId)}`,
        `-remote ${JSON.stringify(remoteUrl)}`,
        `${memoFlag}<YOUR_KEY_NAME>`
    ]
        .filter(Boolean)
        .join(' ');
    return {
        signed: false,
        requiresUserSignature: true,
        network: resolvedNetwork,
        chainId,
        signature: fn.signature,
        unsignedMsgCall,
        adenaPayload: {
            messages: [{ type: '/vm.m_call', value: unsignedMsgCall }],
            gasFee: 1,
            gasWanted,
            memo: options.memo ?? ''
        },
        gnokeyCommand
    };
}
