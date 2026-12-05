import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, GetPromptRequestSchema, ListPromptsRequestSchema, ListResourcesRequestSchema, ListResourceTemplatesRequestSchema, ListToolsRequestSchema, ReadResourceRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { findCatalogAsset, getConfig, loadCosmicBullCatalog, resolveRpcUrl, searchCatalogAssets } from './config.js';
import { discoverContracts, getChainOverview } from './gno/discovery.js';
import { buildUnsignedCallTx, evalRealmReadOnly, generateIntegrationGuide, listFunctions, readPackageMeta, readSource, renderRealm, resolveDependencyTree } from './gno/reuse.js';
import { ensureStartupAllowlist, handleInvoiceTool, INVOICE_TOOL_DEFINITIONS } from './legacy/invoices.js';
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
    source: z.enum(['all', 'live', 'catalog']).default('all'),
    limit: z.number().int().min(1).max(50).default(20)
});
const catalogSearchSchema = z.object({
    query: z.string().trim().default(''),
    network: z.enum(['onyx-1', 'gnoland-1', 'all']).default('onyx-1'),
    kind: z.enum(['package', 'realm', 'all']).default('all'),
    limit: z.number().int().min(1).max(30).default(10)
});
const catalogAssetSchema = z.object({
    nameOrPath: z.string().trim().min(1),
    network: networkSchema,
    verifyLive: z.boolean().optional()
});
const pkgSchema = z.object({
    pkgPath: z.string().trim().min(1),
    network: networkSchema
});
const sourceSchema = z.object({
    pkgPath: z.string().trim().min(1),
    network: networkSchema,
    file: z.string().trim().optional()
});
const depTreeSchema = z.object({
    pkgPath: z.string().trim().min(1),
    network: networkSchema,
    maxDepth: z.number().int().min(1).max(8).default(4)
});
const renderSchema = z.object({
    realm: z.string().trim().min(1),
    path: z.string().trim().default(''),
    network: networkSchema
});
const evalSchema = z.object({
    realm: z.string().trim().min(1),
    funcName: z.string().trim().min(1),
    args: z.array(argValueSchema).default([]),
    network: networkSchema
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
function buildTextResult(payload) {
    const text = typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2);
    return {
        content: [{ type: 'text', text }],
        structuredContent: payload
    };
}
function searchCosmicBullAssets(args) {
    const matches = searchCatalogAssets(args);
    const incompatible = args.network !== 'all'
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
            limitations: asset.limitations,
            source_url: asset.source_url,
            compatible_on_network: asset.compatible_on_network
        }))
    };
}
async function getCosmicBullAsset(args) {
    const targetNetwork = args.network ? resolveRpcUrl(args.network).network : undefined;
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
    let liveVerified = false;
    let liveError = '';
    let files = asset.files;
    if (args.verifyLive) {
        try {
            const live = await readSource(asset.import_path, asset.network);
            if ('files' in live && live.files && Object.keys(live.files).length > 0) {
                files = live.files;
                liveVerified = true;
            }
        }
        catch (error) {
            liveError = error instanceof Error ? error.message : String(error);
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
        live_verified: liveVerified,
        live_error: liveError || undefined,
        files
    };
}
const CORE_TOOLS = [
    {
        name: 'gno_chain_overview',
        description: 'Get live chain status (chainId, latestHeight) and counts/top namespaces of all deployed /p/ packages and /r/ realms via vm/qpaths on onyx-1 or gnoland-1.',
        inputSchema: {
            type: 'object',
            properties: {
                network: { type: 'string', enum: ['onyx-1', 'gnoland-1'], description: 'Target Gno network (defaults to configured chain)' }
            }
        }
    },
    {
        name: 'gno_discover_contracts',
        description: 'Discover any deployed /p/ packages or /r/ realms on gno.land by querying live vm/qpaths and merging curated catalog metadata (purpose, signatures, dependencies).',
        inputSchema: {
            type: 'object',
            properties: {
                query: { type: 'string', description: 'Keywords or package/realm name (e.g. "grc20", "avl", "escrow", "voting", "subscriptions")' },
                prefix: { type: 'string', description: 'Optional path prefix filter (e.g. "gno.land/p/nt/" or "gno.land/r/demo/")' },
                namespace: { type: 'string', description: 'Optional creator address (g1...) or named namespace (e.g. "nt", "demo", "gnoland")' },
                kind: { type: 'string', enum: ['package', 'realm', 'all'], description: 'Filter by pure /p/ package or /r/ realm' },
                network: { type: 'string', enum: ['onyx-1', 'gnoland-1'] },
                source: { type: 'string', enum: ['all', 'live', 'catalog'], description: 'Search live RPC, curated catalog, or both (default: all)' },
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
                network: { type: 'string', enum: ['onyx-1', 'gnoland-1', 'all'], description: 'Target Gno network (default: onyx-1)' },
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
                verifyLive: { type: 'boolean', description: 'Optionally verify live on-chain source via vm/qfile' }
            },
            required: ['nameOrPath']
        }
    },
    {
        name: 'gno_list_functions',
        description: 'List exported functions of any Gno /r/ realm (via vm/qfuncs) or /p/ package (via source parsing), classifying readOnlyFunctions, crossingFunctions (cur realm), and capabilityHelpers.',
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
        description: 'Read full source files, gnomod.toml, and imports of any Gno package or realm via vm/qfile (with vendored catalog fallback).',
        inputSchema: {
            type: 'object',
            properties: {
                pkgPath: { type: 'string', description: 'Full gno.land/p/... or gno.land/r/... path' },
                network: { type: 'string', enum: ['onyx-1', 'gnoland-1'] },
                file: { type: 'string', description: 'Optional specific file name inside the package' }
            },
            required: ['pkgPath']
        }
    },
    {
        name: 'gno_package_meta',
        description: 'Check live deployment metadata (status, creator) for any Gno package or realm via vm/qpkgmeta_json.',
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
        description: 'Recursively resolve gno.land/... and stdlib imports for any package or realm and verify every transitive dependency is deployed on the target network.',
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
        description: 'Generate a complete reuse & integration guide for any deployed /p/ package or /r/ realm: categorized API, doc comments, gnomod.toml, verified dependencies, and Gno import/call snippets.',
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
        name: 'gno_render',
        description: 'Render any deployed realm UI/state view using vm/qrender (wrapped in untrusted on-chain delimiters).',
        inputSchema: {
            type: 'object',
            properties: {
                realm: { type: 'string', description: 'Realm path starting with gno.land/r/...' },
                path: { type: 'string', description: 'Optional sub-path passed to Render(path)' },
                network: { type: 'string', enum: ['onyx-1', 'gnoland-1'] }
            },
            required: ['realm']
        }
    },
    {
        name: 'gno_eval',
        description: 'Execute any read-only (non-crossing) function on any deployed Gno realm via vm/qeval, after verifying against vm/qfuncs that it has no realm capability parameter.',
        inputSchema: {
            type: 'object',
            properties: {
                realm: { type: 'string', description: 'Realm path starting with gno.land/r/...' },
                funcName: { type: 'string', description: 'Exported read-only function name' },
                args: {
                    type: 'array',
                    items: { type: ['string', 'number', 'boolean'] },
                    description: 'Arguments passed to the Gno function'
                },
                network: { type: 'string', enum: ['onyx-1', 'gnoland-1'] }
            },
            required: ['realm', 'funcName']
        }
    },
    {
        name: 'gno_build_call_tx',
        description: 'Validate arguments against live vm/qfuncs for a state-changing crossing entrypoint (cur realm) and construct an unsigned /vm.m_call payload, Adena payload, and gnokey maketx call command for user signing.',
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
server.setRequestHandler(ListToolsRequestSchema, async () => {
    const cfg = getConfig();
    return {
        tools: cfg.enableInvoiceTools ? [...CORE_TOOLS, ...INVOICE_TOOL_DEFINITIONS] : CORE_TOOLS
    };
});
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
                return buildTextResult(await readSource(parsed.pkgPath, parsed.network, parsed.file));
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
            case 'gno_render': {
                const parsed = renderSchema.parse(rawArgs);
                return buildTextResult(await renderRealm(parsed.realm, parsed.path, parsed.network));
            }
            case 'gno_eval': {
                const parsed = evalSchema.parse(rawArgs);
                return buildTextResult(await evalRealmReadOnly(parsed.realm, parsed.funcName, parsed.args, parsed.network));
            }
            case 'gno_build_call_tx': {
                const parsed = buildTxSchema.parse(rawArgs);
                return buildTextResult(await buildUnsignedCallTx(parsed));
            }
            default: {
                if (getConfig().enableInvoiceTools) {
                    const legacyResult = await handleInvoiceTool(toolName, rawArgs);
                    if (legacyResult !== null) {
                        return buildTextResult(legacyResult);
                    }
                }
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
            description: 'Read live on-chain source files for any gno.land/p/... or gno.land/r/... path on onyx-1 or gnoland-1',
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
                    text: JSON.stringify(summary, null, 2)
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
            description: 'Inspect a deployed gno.land realm, read its state safely, and prepare an unsigned transaction if a write call is required.',
            arguments: [
                { name: 'realm', description: 'Realm path (e.g. gno.land/r/...)', required: true },
                { name: 'network', description: 'Target network: onyx-1 or gnoland-1', required: false }
            ]
        }
    ]
}));
server.setRequestHandler(GetPromptRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    const network = args?.network || 'onyx-1';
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
                            '2. Pick the best candidate(s) and call `gno_resolve_dependencies` to confirm all transitive imports exist on that network.',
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
            description: 'Workflow to inspect, read, and prepare transactions for a deployed gno.land realm',
            messages: [
                {
                    role: 'user',
                    content: {
                        type: 'text',
                        text: [
                            `Inspect and interact with Gno realm "${realm}" on network "${network}".`,
                            'Follow these steps:',
                            '1. Call `gno_list_functions` to inspect read-only vs crossing (`cur realm`) functions.',
                            '2. Use `gno_render` and `gno_eval` to read current on-chain state.',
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
console.error(`Starting Gooseyard Gno MCP server with RPC=${runtimeConfig.rpcUrl} chainId=${runtimeConfig.chainId}`);
await ensureStartupAllowlist();
const transport = new StdioServerTransport();
await server.connect(transport);
