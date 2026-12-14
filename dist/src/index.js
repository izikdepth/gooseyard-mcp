#!/usr/bin/env node
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, GetPromptRequestSchema, ListPromptsRequestSchema, ListResourcesRequestSchema, ListResourceTemplatesRequestSchema, ListToolsRequestSchema, ReadResourceRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { findCatalogAsset, getConfig, loadCosmicBullCatalog, normalizeNetwork, searchCatalogAssets } from './config.js';
import { discoverContracts, getChainOverview } from './gno/discovery.js';
import { indexerAudit, indexerDeployerDetails, indexerFunctionDetails, indexerListDeployers, indexerPackageContext, indexerSearchFunctions, indexerSearchPackages, indexerStats, indexerTestgen, indexerVerify, runIndexerAuditCli, runIndexerStatsCli, runIndexerTestgenCli } from './gno/indexer.js';
import { buildUnsignedCallTx, generateIntegrationGuide, listFunctions, readPackageMeta, readSource, resolveDependencyTree } from './gno/reuse.js';
const networkSchema = z.enum(['onyx-1', 'gnoland-1']).optional();
const argValueSchema = z.union([z.string(), z.number(), z.boolean()]);
const chainOverviewSchema = z.object({
    network: networkSchema
});
const discoverSchema = z.object({
    query: z.string().trim().default(''),
    prefix: z.string().trim().optional(),
    namespace: z.string().trim().optional(),
    kind: z.enum(['package', 'realm', 'all']).default('all'),
    network: networkSchema,
    source: z.enum(['all', 'indexer', 'catalog']).default('all'),
    limit: z.number().int().min(1).max(50).default(20)
});
const catalogSearchSchema = z.object({
    query: z.string().trim().default(''),
    network: z.enum(['onyx-1', 'gnoland-1', 'all']).default('gnoland-1'),
    kind: z.enum(['package', 'realm', 'all']).default('all'),
    limit: z.number().int().min(1).max(30).default(10)
});
const catalogAssetSchema = z.object({
    nameOrPath: z.string().trim().min(1),
    network: networkSchema,
    verifyIndexed: z.boolean().optional()
});
const pkgSchema = z.object({
    pkgPath: z.string().trim().min(1),
    network: networkSchema
});
const sourceSchema = z.object({
    pkgPath: z.string().trim().min(1),
    network: networkSchema,
    file: z.string().trim().optional(),
    includeTests: z.boolean().default(true)
});
const depTreeSchema = z.object({
    pkgPath: z.string().trim().min(1),
    network: networkSchema,
    maxDepth: z.number().int().min(1).max(8).default(4)
});
const buildTxSchema = z.object({
    realm: z.string().trim().min(1),
    funcName: z.string().trim().min(1),
    args: z.array(argValueSchema).default([]),
    caller: z.string().trim().optional(),
    send: z.string().trim().optional(),
    gasWanted: z.number().int().positive().default(2000000),
    gasFee: z.string().trim().default('1000000ugnot'),
    memo: z.string().trim().optional(),
    network: networkSchema
});
const indexerSearchPackagesSchema = z.object({
    query: z.string().trim().optional(),
    kind: z.enum(['realm', 'package']).optional(),
    domain: z.string().trim().optional(),
    era: z.enum(['modern_interrealm', 'legacy_std', 'pure_library']).optional(),
    standard: z.string().trim().optional(),
    security_model: z.string().trim().optional(),
    deployer: z.string().trim().optional(),
    min_score: z.number().min(0).max(100).optional(),
    limit: z.number().int().min(1).max(100).default(25)
});
const indexerPackageContextSchema = z.object({
    pkg: z.string().trim().min(1),
    format: z.enum(['md', 'json']).default('md'),
    files: z.boolean().default(true)
});
const indexerSearchFunctionsSchema = z.object({
    query: z.string().trim().optional(),
    role: z.string().trim().optional(),
    capability: z.string().trim().optional(),
    calling_convention: z.string().trim().optional(),
    domain: z.string().trim().optional(),
    era: z.string().trim().optional(),
    pkg: z.string().trim().optional(),
    crossing: z.boolean().optional(),
    exported: z.boolean().optional(),
    limit: z.number().int().min(1).max(100).default(25)
});
const indexerFunctionDetailsSchema = z.object({
    id: z.string().trim().min(1)
});
const indexerDeployersSchema = z.object({
    id: z.string().trim().optional(),
    tier: z.enum(['S', 'A', 'B', 'C', 'D']).optional(),
    limit: z.number().int().min(1).max(100).default(30)
});
const indexerAuditSchema = z.object({
    pkg_path: z.string().trim().optional(),
    files: z.record(z.string(), z.string()).optional(),
    dir: z.string().trim().optional(),
    format: z.enum(['md', 'json']).default('json')
});
const indexerTestgenSchema = z.object({
    pkg_path: z.string().trim().optional(),
    files: z.record(z.string(), z.string()).optional(),
    dir: z.string().trim().optional(),
    format: z.enum(['md', 'json', 'unit', 'filetest']).default('json')
});
const indexerVerifySchema = z.object({
    pkg_path: z.string().trim().optional(),
    files: z.record(z.string(), z.string()),
    run_gno_test: z.boolean().default(true)
});
const PRETTY_JSON = /^(1|true)$/i.test(process.env.MCP_PRETTY_JSON ?? '');
const INCLUDE_STRUCTURED = /^(1|true)$/i.test(process.env.MCP_STRUCTURED_CONTENT ?? '');
function buildTextResult(payload) {
    if (typeof payload === 'string') {
        return { content: [{ type: 'text', text: payload }] };
    }
    const text = PRETTY_JSON ? JSON.stringify(payload, null, 2) : JSON.stringify(payload);
    return INCLUDE_STRUCTURED ? { content: [{ type: 'text', text }], structuredContent: payload } : { content: [{ type: 'text', text }] };
}
function searchCosmicBullAssets(args) {
    const matches = searchCatalogAssets(args);
    const incompatible = args.network !== 'all' && matches.length === 0
        ? searchCatalogAssets({ ...args, network: 'all', limit: 10 })
            .filter((asset) => asset.network !== args.network && !(args.network in asset.network_paths))
            .slice(0, 3)
            .map((asset) => ({
            name: asset.name,
            kind: asset.kind,
            deployed_network: asset.network,
            import_path: asset.import_path,
            message: `${asset.name} (${asset.import_path}) is deployed ONLY on ${asset.network}, NOT on ${args.network}.`
        }))
        : [];
    return {
        query: args.query,
        network: args.network,
        kind: args.kind,
        count: matches.length,
        compatible_on_network: matches.length > 0 || incompatible.length === 0,
        ...(incompatible.length > 0 ? { incompatible_on_target_network: incompatible } : {}),
        assets: matches.map((asset) => ({
            name: asset.name,
            kind: asset.kind,
            role: asset.role,
            category: asset.category ?? '',
            network: asset.network,
            import_path: asset.import_path,
            network_paths: asset.network_paths,
            purpose: asset.purpose,
            dependencies: asset.dependencies,
            signatures: asset.signatures,
            source_url: asset.source_url,
            compatible_on_network: asset.compatible_on_network
        }))
    };
}
async function getCosmicBullAsset(args) {
    const targetNetwork = args.network ? normalizeNetwork(args.network) : undefined;
    const { asset, otherNetworks } = findCatalogAsset(args.nameOrPath, targetNetwork);
    if (!asset) {
        if (otherNetworks.length > 0) {
            return {
                found: false,
                compatible_on_network: false,
                requested_network: targetNetwork,
                message: `'${args.nameOrPath}' is NOT deployed on ${targetNetwork}. Available on: ${otherNetworks.map((o) => `${o.network} (${o.import_path})`).join(', ')}`,
                other_networks: otherNetworks.map((o) => ({
                    network: o.network,
                    import_path: o.import_path,
                    kind: o.kind
                }))
            };
        }
        throw new Error(`Cosmic Bull asset '${args.nameOrPath}' was not found in the catalog.`);
    }
    let indexedVerified = false;
    let indexError = '';
    let files = asset.files;
    if (args.verifyIndexed) {
        try {
            const indexed = await readSource(asset.import_path, asset.network);
            if (indexed.indexed && 'files' in indexed && indexed.files && Object.keys(indexed.files).length > 0) {
                files = indexed.files;
                indexedVerified = true;
            }
        }
        catch (error) {
            indexError = error instanceof Error ? error.message : String(error);
        }
    }
    return {
        found: true,
        compatible_on_network: true,
        name: asset.name,
        kind: asset.kind,
        role: asset.role,
        category: asset.category ?? '',
        network: asset.network,
        import_path: asset.import_path,
        network_paths: asset.network_paths,
        purpose: asset.purpose,
        summary: asset.summary ?? '',
        doc: asset.doc ?? '',
        limitations: asset.limitations ?? '',
        source_url: asset.source_url,
        license: asset.license,
        gnomod: asset.gnomod ?? '',
        dependencies: asset.dependencies,
        signatures: asset.signatures,
        sha256: asset.sha256,
        indexed_verified: indexedVerified,
        index_error: indexError || undefined,
        files
    };
}
const CORE_TOOLS = [
    {
        name: 'gno_chain_overview',
        description: 'Get indexed Mainnet Gno overview (package, realm, function, deployer, and MsgCall counts plus top deployers) and curated catalog counts.',
        inputSchema: {
            type: 'object',
            properties: {
                network: { type: 'string', enum: ['onyx-1', 'gnoland-1'], description: 'Target Gno network (defaults to configured chain)' }
            }
        }
    },
    {
        name: 'gno_discover_contracts',
        description: 'Discover /p/ packages and /r/ realms by querying the gooseyard indexer (gnoland-1) and merging curated catalog metadata (purpose, signatures, dependencies).',
        inputSchema: {
            type: 'object',
            properties: {
                query: { type: 'string', description: 'Keywords or package/realm name (e.g. "grc20", "avl", "escrow", "voting", "subscriptions")' },
                prefix: { type: 'string', description: 'Optional path prefix filter (e.g. "gno.land/p/nt/" or "gno.land/r/demo/")' },
                namespace: { type: 'string', description: 'Optional creator address (g1...) or named namespace (e.g. "nt", "demo", "gnoland")' },
                kind: { type: 'string', enum: ['package', 'realm', 'all'], description: 'Filter by pure /p/ package or /r/ realm' },
                network: { type: 'string', enum: ['onyx-1', 'gnoland-1'] },
                source: { type: 'string', enum: ['all', 'indexer', 'catalog'], description: 'Search Mainnet indexer, curated catalog, or both (default: all)' },
                limit: { type: 'integer', minimum: 1, maximum: 50 }
            }
        }
    },
    {
        name: 'cosmicbull_search_assets',
        description: 'Search the curated Cosmic Bull catalog of audited /p/ packages and /r/ realms across onyx-1 and gnoland-1 with cross-chain compatibility warnings.',
        inputSchema: {
            type: 'object',
            properties: {
                query: { type: 'string', description: 'Keywords describing needed functionality (e.g. "escrow payments", "permissions", "accounting")' },
                network: { type: 'string', enum: ['onyx-1', 'gnoland-1', 'all'], description: 'Target Gno network (default: gnoland-1)' },
                kind: { type: 'string', enum: ['package', 'realm', 'all'], description: 'Filter by pure /p/ package or /r/ realm' },
                limit: { type: 'integer', minimum: 1, maximum: 30 }
            }
        }
    },
    {
        name: 'cosmicbull_get_asset',
        description: 'Get full source files, gnomod.toml, exported signatures, audit limitations, and cross-chain compatibility for a curated Cosmic Bull package or realm.',
        inputSchema: {
            type: 'object',
            properties: {
                nameOrPath: { type: 'string', description: 'Asset name (e.g. "coinio", "permbook", "budgets") or full gno.land/... import path' },
                network: { type: 'string', enum: ['onyx-1', 'gnoland-1'] },
                verifyIndexed: { type: 'boolean', description: 'Optionally verify source files against the local Mainnet indexer' }
            },
            required: ['nameOrPath']
        }
    },
    {
        name: 'gno_list_functions',
        description: 'List exported functions of any Gno /r/ realm or /p/ package parsed from indexed Mainnet sources (with catalog fallback), classifying readOnlyFunctions, crossingFunctions (cur realm), and capabilityHelpers.',
        inputSchema: {
            type: 'object',
            properties: {
                pkgPath: { type: 'string', description: 'Full package or realm path (e.g. "gno.land/r/demo/profile" or "gno.land/p/nt/avl/v0")' },
                realm: { type: 'string', description: 'Alias for pkgPath (backward compatibility)' },
                network: { type: 'string', enum: ['onyx-1', 'gnoland-1'] }
            }
        }
    },
    {
        name: 'gno_read_source',
        description: 'Read full source files, gnomod.toml, and imports of any Gno package or realm from the Mainnet indexer (with vendored catalog fallback).',
        inputSchema: {
            type: 'object',
            properties: {
                pkgPath: { type: 'string', description: 'Full gno.land/p/... or gno.land/r/... path' },
                network: { type: 'string', enum: ['onyx-1', 'gnoland-1'] },
                file: { type: 'string', description: 'Optional specific file name inside the package' },
                includeTests: { type: 'boolean', description: 'Include *_test.gno and *_filetest.gno files (default: true; set false to save tokens)' }
            },
            required: ['pkgPath']
        }
    },
    {
        name: 'gno_package_meta',
        description: 'Inspect indexed deployment metadata (deployer, block height, score, security model, lineage) for any Gno package or realm.',
        inputSchema: {
            type: 'object',
            properties: {
                pkgPath: { type: 'string' },
                network: { type: 'string', enum: ['onyx-1', 'gnoland-1'] }
            },
            required: ['pkgPath']
        }
    },
    {
        name: 'gno_resolve_dependencies',
        description: 'Recursively resolve gno.land/... and stdlib imports for any package or realm against the Mainnet indexer and vendored catalog.',
        inputSchema: {
            type: 'object',
            properties: {
                pkgPath: { type: 'string', description: 'Root gno.land/p/... or gno.land/r/... path' },
                network: { type: 'string', enum: ['onyx-1', 'gnoland-1'] },
                maxDepth: { type: 'integer', minimum: 1, maximum: 8 }
            },
            required: ['pkgPath']
        }
    },
    {
        name: 'gno_integration_guide',
        description: 'Generate a complete reuse & integration guide for any indexed or cataloged /p/ package or /r/ realm: categorized API, doc comments, gnomod.toml, dependencies, and Gno import/call snippets.',
        inputSchema: {
            type: 'object',
            properties: {
                pkgPath: { type: 'string', description: 'Full gno.land/p/... or gno.land/r/... path' },
                network: { type: 'string', enum: ['onyx-1', 'gnoland-1'] }
            },
            required: ['pkgPath']
        }
    },
    {
        name: 'gno_build_call_tx',
        description: 'Validate arguments against indexed/cataloged function signatures for a state-changing crossing entrypoint (cur realm) and construct an unsigned /vm.m_call payload, Adena payload, and gnokey maketx call command for user signing.',
        inputSchema: {
            type: 'object',
            properties: {
                realm: { type: 'string', description: 'Target realm path starting with gno.land/r/...' },
                funcName: { type: 'string', description: 'Crossing entrypoint name (first parameter is cur realm, which is omitted from args)' },
                args: {
                    type: 'array',
                    items: { type: ['string', 'number', 'boolean'] },
                    description: 'Arguments after cur realm'
                },
                caller: { type: 'string', description: 'Optional caller g1... address' },
                send: { type: 'string', description: 'Optional coin attachment, e.g. "1000000ugnot"' },
                gasWanted: { type: 'integer', minimum: 1 },
                gasFee: { type: 'string', description: 'Gas fee coin, e.g. "1000000ugnot"' },
                memo: { type: 'string' },
                network: { type: 'string', enum: ['onyx-1', 'gnoland-1'] }
            },
            required: ['realm', 'funcName']
        }
    },
    {
        name: 'gno_indexer_stats',
        description: 'Return Mainnet Gno.land indexer taxonomy & counts (packages, functions, files, deployers, findings, MsgCalls) via GNO_INDEXER_URL or local SQLite CLI.',
        inputSchema: { type: 'object', properties: {} }
    },
    {
        name: 'gno_indexer_search_packages',
        description: 'Search indexed Mainnet Gno packages & realms with hybrid ranking by reliability score, domain, era, standards, security model, and deployer.',
        inputSchema: {
            type: 'object',
            properties: {
                query: { type: 'string' },
                kind: { type: 'string', enum: ['realm', 'package'] },
                domain: { type: 'string' },
                era: { type: 'string', enum: ['modern_interrealm', 'legacy_std', 'pure_library'] },
                standard: { type: 'string' },
                security_model: { type: 'string' },
                deployer: { type: 'string' },
                min_score: { type: 'number', minimum: 0, maximum: 100 },
                limit: { type: 'integer', minimum: 1, maximum: 100 }
            }
        }
    },
    {
        name: 'gno_indexer_package_context',
        description: 'Fetch an anti-hallucination blueprint for an indexed Mainnet package (dependencies, callers, tests, security warnings, and optional full files).',
        inputSchema: {
            type: 'object',
            properties: {
                pkg: { type: 'string', description: 'Exact package path, e.g. gno.land/r/gnoland/wugnot' },
                format: { type: 'string', enum: ['md', 'json'] },
                files: { type: 'boolean', description: 'Include raw .gno source files (default: true)' }
            },
            required: ['pkg']
        }
    },
    {
        name: 'gno_indexer_search_functions',
        description: 'Search indexed Gno functions by role, capability, calling convention, domain, era, or package.',
        inputSchema: {
            type: 'object',
            properties: {
                query: { type: 'string' },
                role: { type: 'string' },
                capability: { type: 'string' },
                calling_convention: { type: 'string' },
                domain: { type: 'string' },
                era: { type: 'string' },
                pkg: { type: 'string' },
                crossing: { type: 'boolean' },
                exported: { type: 'boolean' },
                limit: { type: 'integer', minimum: 1, maximum: 100 }
            }
        }
    },
    {
        name: 'gno_indexer_function_details',
        description: 'Get full function body, panic guards, security warnings, real caller snippets, and linked tests for pkg_path#Symbol.',
        inputSchema: {
            type: 'object',
            properties: {
                id: { type: 'string', description: 'Function ID, e.g. gno.land/r/gnoland/wugnot#Deposit' }
            },
            required: ['id']
        }
    },
    {
        name: 'gno_indexer_deployers',
        description: 'List Bayesian deployer leaderboard (tier S/A/B/C/D) or inspect a specific deployer profile by address/namespace.',
        inputSchema: {
            type: 'object',
            properties: {
                id: { type: 'string', description: 'Optional deployer g1... address or namespace to inspect' },
                tier: { type: 'string', enum: ['S', 'A', 'B', 'C', 'D'] },
                limit: { type: 'integer', minimum: 1, maximum: 100 }
            }
        }
    },
    {
        name: 'gno_indexer_audit',
        description: 'Run 8-rule Gno security audit + attack surface matrix on an indexed pkg_path, draft files map (via REST), or local --dir (via gooseyard CLI).',
        inputSchema: {
            type: 'object',
            properties: {
                pkg_path: { type: 'string' },
                files: { type: 'object', additionalProperties: { type: 'string' } },
                dir: { type: 'string', description: 'Local contract directory for offline CLI audit' },
                format: { type: 'string', enum: ['md', 'json'] }
            }
        }
    },
    {
        name: 'gno_indexer_testgen',
        description: 'Generate idiomatic *_test.gno and *_filetest.gno scaffolds + Mainnet reference tests for an indexed pkg_path, draft files map, or local --dir.',
        inputSchema: {
            type: 'object',
            properties: {
                pkg_path: { type: 'string' },
                files: { type: 'object', additionalProperties: { type: 'string' } },
                dir: { type: 'string', description: 'Local contract directory for offline CLI testgen' },
                format: { type: 'string', enum: ['md', 'json', 'unit', 'filetest'] }
            }
        }
    },
    {
        name: 'gno_indexer_verify',
        description: 'Verify draft .gno files against syntax, indexed Mainnet imports/symbols, security footguns, and optional hydrated `gno test` via /api/v1/verify.',
        inputSchema: {
            type: 'object',
            properties: {
                pkg_path: { type: 'string' },
                files: { type: 'object', additionalProperties: { type: 'string' } },
                run_gno_test: { type: 'boolean' }
            },
            required: ['files']
        }
    }
];
const server = new Server({
    name: 'gooseyard-mcp',
    version: '1.1.0'
}, {
    capabilities: {
        tools: {},
        resources: {},
        prompts: {}
    }
});
server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: CORE_TOOLS
}));
server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const toolName = request.params.name;
    const rawArgs = request.params.arguments ?? {};
    try {
        switch (toolName) {
            case 'gno_chain_overview': {
                const parsed = chainOverviewSchema.parse(rawArgs);
                return buildTextResult(await getChainOverview(parsed.network));
            }
            case 'gno_discover_contracts': {
                const parsed = discoverSchema.parse(rawArgs);
                return buildTextResult(await discoverContracts(parsed));
            }
            case 'cosmicbull_search_assets': {
                const parsed = catalogSearchSchema.parse(rawArgs);
                return buildTextResult(searchCosmicBullAssets(parsed));
            }
            case 'cosmicbull_get_asset': {
                const parsed = catalogAssetSchema.parse(rawArgs);
                return buildTextResult(await getCosmicBullAsset(parsed));
            }
            case 'gno_list_functions': {
                const obj = z
                    .object({
                    pkgPath: z.string().trim().min(1).optional(),
                    realm: z.string().trim().min(1).optional(),
                    network: networkSchema
                })
                    .parse(rawArgs);
                const target = obj.pkgPath ?? obj.realm;
                if (!target) {
                    throw new Error('pkgPath (or realm) is required');
                }
                return buildTextResult(await listFunctions(target, obj.network));
            }
            case 'gno_read_source': {
                const parsed = sourceSchema.parse(rawArgs);
                return buildTextResult(await readSource(parsed.pkgPath, parsed.network, parsed.file, { includeTests: parsed.includeTests }));
            }
            case 'gno_package_meta': {
                const parsed = pkgSchema.parse(rawArgs);
                return buildTextResult(await readPackageMeta(parsed.pkgPath, parsed.network));
            }
            case 'gno_resolve_dependencies': {
                const parsed = depTreeSchema.parse(rawArgs);
                return buildTextResult(await resolveDependencyTree(parsed.pkgPath, parsed.network, parsed.maxDepth));
            }
            case 'gno_integration_guide': {
                const parsed = pkgSchema.parse(rawArgs);
                return buildTextResult(await generateIntegrationGuide(parsed.pkgPath, parsed.network));
            }
            case 'gno_build_call_tx': {
                const parsed = buildTxSchema.parse(rawArgs);
                return buildTextResult(await buildUnsignedCallTx(parsed));
            }
            case 'gno_indexer_stats': {
                const cfg = getConfig();
                const stats = cfg.indexerUrl ? await indexerStats() : await runIndexerStatsCli();
                return buildTextResult(stats);
            }
            case 'gno_indexer_search_packages': {
                const parsed = indexerSearchPackagesSchema.parse(rawArgs);
                return buildTextResult(await indexerSearchPackages(parsed));
            }
            case 'gno_indexer_package_context': {
                const parsed = indexerPackageContextSchema.parse(rawArgs);
                return buildTextResult(await indexerPackageContext(parsed.pkg, { format: parsed.format, files: parsed.files }));
            }
            case 'gno_indexer_search_functions': {
                const parsed = indexerSearchFunctionsSchema.parse(rawArgs);
                return buildTextResult(await indexerSearchFunctions(parsed));
            }
            case 'gno_indexer_function_details': {
                const parsed = indexerFunctionDetailsSchema.parse(rawArgs);
                return buildTextResult(await indexerFunctionDetails(parsed.id));
            }
            case 'gno_indexer_deployers': {
                const parsed = indexerDeployersSchema.parse(rawArgs);
                if (parsed.id) {
                    return buildTextResult(await indexerDeployerDetails(parsed.id));
                }
                return buildTextResult(await indexerListDeployers({ tier: parsed.tier, limit: parsed.limit }));
            }
            case 'gno_indexer_audit': {
                const parsed = indexerAuditSchema.parse(rawArgs);
                if (parsed.dir) {
                    return buildTextResult(await runIndexerAuditCli({ dir: parsed.dir, format: parsed.format }));
                }
                if (getConfig().indexerUrl) {
                    return buildTextResult(await indexerAudit({ pkg_path: parsed.pkg_path, files: parsed.files }, parsed.format));
                }
                if (parsed.pkg_path && !parsed.files) {
                    return buildTextResult(await runIndexerAuditCli({ pkg: parsed.pkg_path, format: parsed.format }));
                }
                throw new Error('Set GNO_INDEXER_URL to audit draft `files` via REST, or pass `dir`/`pkg_path` for local CLI.');
            }
            case 'gno_indexer_testgen': {
                const parsed = indexerTestgenSchema.parse(rawArgs);
                if (parsed.dir) {
                    return buildTextResult(await runIndexerTestgenCli({ dir: parsed.dir, format: parsed.format }));
                }
                if (getConfig().indexerUrl && (parsed.files || parsed.format === 'md' || parsed.format === 'json')) {
                    const restFormat = parsed.format === 'md' ? 'md' : 'json';
                    const out = await indexerTestgen({ pkg_path: parsed.pkg_path, files: parsed.files }, restFormat);
                    if (typeof out !== 'string') {
                        if (parsed.format === 'unit')
                            return buildTextResult(out.unit_test_code);
                        if (parsed.format === 'filetest')
                            return buildTextResult(out.filetest_code ?? '');
                    }
                    return buildTextResult(out);
                }
                if (parsed.pkg_path && !parsed.files) {
                    return buildTextResult(await runIndexerTestgenCli({ pkg: parsed.pkg_path, format: parsed.format }));
                }
                throw new Error('Set GNO_INDEXER_URL to generate tests from draft `files` via REST, or pass `dir`/`pkg_path` for local CLI.');
            }
            case 'gno_indexer_verify': {
                const parsed = indexerVerifySchema.parse(rawArgs);
                return buildTextResult(await indexerVerify(parsed));
            }
            default: {
                throw new Error(`Unsupported tool: ${String(toolName)}`);
            }
        }
    }
    catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
            content: [{ type: 'text', text: `Error: ${message}` }],
            isError: true
        };
    }
});
server.setRequestHandler(ListResourcesRequestSchema, async () => ({
    resources: [
        {
            uri: 'gno://catalog/onyx-1',
            name: 'Cosmic Bull Catalog (onyx-1)',
            description: 'Curated index of reusable Gno packages and realms on onyx-1 testnet',
            mimeType: 'application/json'
        },
        {
            uri: 'gno://catalog/gnoland-1',
            name: 'Cosmic Bull Catalog (gnoland-1)',
            description: 'Curated index of reusable Gno packages and realms on gnoland-1 mainnet',
            mimeType: 'application/json'
        }
    ]
}));
server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => ({
    resourceTemplates: [
        {
            uriTemplate: 'gno://source/{network}/{pkgPath}',
            name: 'Gno Package or Realm Source',
            description: 'Read indexed or cataloged source files for any gno.land/p/... or gno.land/r/... path on onyx-1 or gnoland-1',
            mimeType: 'text/plain'
        }
    ]
}));
server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    const uri = request.params.uri;
    if (uri === 'gno://catalog/onyx-1' || uri === 'gno://catalog/gnoland-1') {
        const network = uri.endsWith('gnoland-1') ? 'gnoland-1' : 'onyx-1';
        const summary = loadCosmicBullCatalog()
            .filter((a) => a.network === network)
            .map((a) => ({
            name: a.name,
            kind: a.kind,
            category: a.category ?? '',
            import_path: a.import_path,
            purpose: a.purpose,
            signatures: a.signatures,
            dependencies: a.dependencies
        }));
        return {
            contents: [
                {
                    uri,
                    mimeType: 'application/json',
                    text: JSON.stringify(summary)
                }
            ]
        };
    }
    if (uri.startsWith('gno://source/')) {
        const rest = uri.slice('gno://source/'.length);
        const slashIdx = rest.indexOf('/');
        if (slashIdx <= 0) {
            throw new Error(`Invalid gno://source URI '${uri}'. Expected gno://source/<network>/<pkgPath>`);
        }
        const network = rest.slice(0, slashIdx);
        const pkgPath = decodeURIComponent(rest.slice(slashIdx + 1));
        const src = await readSource(pkgPath, network);
        return {
            contents: [
                {
                    uri,
                    mimeType: 'text/plain',
                    text: src.source
                }
            ]
        };
    }
    throw new Error(`Unknown resource URI: ${uri}`);
});
server.setRequestHandler(ListPromptsRequestSchema, async () => ({
    prompts: [
        {
            name: 'discover_and_reuse_contract',
            description: 'Discover an existing gno.land package or realm for a goal, verify its dependencies on the target network, and generate integration guidance.',
            arguments: [
                { name: 'goal', description: 'What functionality you need (e.g. "escrow", "grc20", "access control")', required: true },
                { name: 'network', description: 'Target network: onyx-1 or gnoland-1', required: false }
            ]
        },
        {
            name: 'interact_with_realm',
            description: 'Inspect an indexed gno.land realm, audit its entrypoints, and prepare an unsigned transaction if a write call is required.',
            arguments: [
                { name: 'realm', description: 'Realm path (e.g. gno.land/r/...)', required: true },
                { name: 'network', description: 'Target network: onyx-1 or gnoland-1', required: false }
            ]
        }
    ]
}));
server.setRequestHandler(GetPromptRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    const network = args?.network || 'gnoland-1';
    if (name === 'discover_and_reuse_contract') {
        const goal = args?.goal || 'reusable contract';
        return {
            description: 'Workflow to discover and reuse an existing gno.land package or realm',
            messages: [
                {
                    role: 'user',
                    content: {
                        type: 'text',
                        text: [
                            `Find existing gno.land smart contracts/packages for: "${goal}" on network "${network}".`,
                            'Follow these steps:',
                            '1. Call `gno_discover_contracts` (and `cosmicbull_search_assets` if needed) on the target network.',
                            '2. Pick the best candidate(s) and call `gno_resolve_dependencies` to confirm all transitive imports.',
                            '3. Call `gno_integration_guide` on the chosen path to inspect doc comments, capability contracts (`cur realm` vs secondary `realm` parameter), and limitations.',
                            '4. Present the exact import path, verified dependencies, caveats/limitations, and minimal Gno code snippet.'
                        ].join('\n')
                    }
                }
            ]
        };
    }
    if (name === 'interact_with_realm') {
        const realm = args?.realm || 'gno.land/r/...';
        return {
            description: 'Workflow to inspect, audit, and prepare transactions for an indexed gno.land realm',
            messages: [
                {
                    role: 'user',
                    content: {
                        type: 'text',
                        text: [
                            `Inspect and interact with Gno realm "${realm}" on network "${network}".`,
                            'Follow these steps:',
                            '1. Call `gno_list_functions` and `gno_indexer_package_context` to inspect read-only vs crossing (`cur realm`) functions, callers, and state schema.',
                            '2. Run `gno_indexer_audit` to check for security warnings and panic guards before interacting.',
                            '3. If a state-changing call is requested, use `gno_build_call_tx` to generate an unsigned `/vm.m_call` payload and `gnokey` command for user signing.'
                        ].join('\n')
                    }
                }
            ]
        };
    }
    throw new Error(`Unknown prompt: ${name}`);
});
const runtimeConfig = getConfig();
console.error(`Starting Gooseyard Gno MCP server with INDEXER=${runtimeConfig.indexerUrl || 'disabled'} chainId=${runtimeConfig.chainId}`);
const transport = new StdioServerTransport();
await server.connect(transport);
