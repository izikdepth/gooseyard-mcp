import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { promisify } from 'node:util';
import { getConfig } from '../config.js';
import { backoffWithJitterMs, isTransientError, isTransientHttpStatus, TtlLruCache } from './cache.js';
const execFileAsync = promisify(execFile);
export class IndexerHttpError extends Error {
    status;
    constructor(status, message) {
        super(message);
        this.status = status;
        this.name = 'IndexerHttpError';
    }
}
const INDEXER_CACHE_TTL_MS = 30_000;
const indexerCache = new TtlLruCache(512);
/** Clear cached indexer REST responses (intended for tests and explicit cache resets). */
export function clearIndexerCache() {
    indexerCache.clear();
}
/** Resolve and validate the configured indexer REST base URL or throw an actionable setup error. */
export function resolveIndexerBaseUrl(overrideUrl) {
    const baseUrl = (overrideUrl ?? getConfig().indexerUrl).trim().replace(/\/+$/, '');
    if (!baseUrl) {
        throw new Error('GNO_INDEXER_URL is not configured. Start `gooseyard serve --addr 127.0.0.1:1111` and set GNO_INDEXER_URL=http://127.0.0.1:1111.');
    }
    let parsed;
    try {
        parsed = new URL(baseUrl);
    }
    catch {
        throw new Error(`Invalid GNO_INDEXER_URL '${baseUrl}': must be an http:// or https:// URL.`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error(`Unsupported GNO_INDEXER_URL protocol '${parsed.protocol}': expected http: or https:.`);
    }
    return baseUrl;
}
function buildQueryString(params) {
    const sp = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
        if (value === undefined || value === '')
            continue;
        sp.set(key, String(value));
    }
    const qs = sp.toString();
    return qs ? `?${qs}` : '';
}
function shouldRetryIndexerError(method, error) {
    // Only retry idempotent GET requests
    if (method !== 'GET')
        return false;
    if (error instanceof IndexerHttpError)
        return isTransientHttpStatus(error.status);
    return isTransientError(error);
}
async function fetchIndexerRaw(baseUrl, path, init = {}, options = {}) {
    const method = (init.method ?? 'GET').toUpperCase();
    const timeoutMs = options.timeoutMs ?? getConfig().indexerTimeoutMs;
    const maxAttempts = Math.max(1, options.attempts ?? (method === 'GET' ? 3 : 1));
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        try {
            const response = await fetch(`${baseUrl}${path}`, {
                ...init,
                method,
                headers: {
                    Accept: options.responseType === 'text' ? 'text/markdown, text/plain' : 'application/json',
                    ...(init.body ? { 'Content-Type': 'application/json' } : {}),
                    ...(init.headers ?? {})
                },
                signal: AbortSignal.timeout(timeoutMs)
            });
            const bodyText = await response.text();
            if (!response.ok) {
                let detail = bodyText.slice(0, 400);
                try {
                    const parsed = JSON.parse(bodyText);
                    if (parsed.error)
                        detail = parsed.error;
                }
                catch {
                    // keep raw text snippet
                }
                throw new IndexerHttpError(response.status, `Indexer API ${response.status} on ${path}: ${detail}`);
            }
            if (options.responseType === 'text') {
                return bodyText;
            }
            return JSON.parse(bodyText);
        }
        catch (error) {
            if (attempt >= maxAttempts || !shouldRetryIndexerError(method, error)) {
                throw error;
            }
            await new Promise((resolve) => setTimeout(resolve, backoffWithJitterMs(attempt)));
        }
    }
    throw new Error(`Indexer API call failed on ${path}: no response`);
}
async function requestIndexer(path, init = {}, options = {}) {
    const baseUrl = resolveIndexerBaseUrl(options.baseUrl);
    const method = (init.method ?? 'GET').toUpperCase();
    const ttlMs = method === 'GET' ? (options.cacheTtlMs ?? 0) : 0;
    if (ttlMs > 0) {
        const key = `${baseUrl}${path}:${options.responseType ?? 'json'}`;
        return indexerCache.getOrLoad(key, ttlMs, () => fetchIndexerRaw(baseUrl, path, init, options), Boolean(options.bypassCache));
    }
    return fetchIndexerRaw(baseUrl, path, init, options);
}
export async function indexerHealth(options) {
    return requestIndexer('/api/v1/health', {}, options);
}
export async function indexerStats(options) {
    return requestIndexer('/api/v1/stats', {}, { ...options, cacheTtlMs: INDEXER_CACHE_TTL_MS });
}
export async function indexerScheduler(options) {
    return requestIndexer('/api/v1/scheduler', {}, options);
}
export async function indexerSearchPackages(params = {}, options) {
    const qs = buildQueryString({
        query: params.query,
        kind: params.kind,
        domain: params.domain,
        era: params.era,
        standard: params.standard,
        security_model: params.security_model,
        deployer: params.deployer,
        min_score: params.min_score,
        limit: params.limit ?? 25
    });
    return requestIndexer(`/api/v1/packages${qs}`, {}, { ...options, cacheTtlMs: INDEXER_CACHE_TTL_MS });
}
export async function indexerPackageContext(pkg, opts = {}, options) {
    const format = opts.format ?? 'json';
    const qs = buildQueryString({
        pkg,
        format,
        files: opts.files ? 'true' : undefined
    });
    return requestIndexer(`/api/v1/packages/context${qs}`, {}, {
        ...options,
        responseType: format === 'md' ? 'text' : 'json',
        cacheTtlMs: INDEXER_CACHE_TTL_MS
    });
}
export async function indexerSearchFunctions(params = {}, options) {
    const qs = buildQueryString({
        query: params.query,
        role: params.role,
        capability: params.capability,
        calling_convention: params.calling_convention,
        domain: params.domain,
        era: params.era,
        pkg: params.pkg,
        crossing: params.crossing ? 'true' : undefined,
        exported: params.exported ? 'true' : undefined,
        body: params.body ? 'true' : undefined,
        limit: params.limit ?? 25
    });
    return requestIndexer(`/api/v1/functions${qs}`, {}, { ...options, cacheTtlMs: INDEXER_CACHE_TTL_MS });
}
export async function indexerFunctionDetails(id, options) {
    const qs = buildQueryString({ id });
    return requestIndexer(`/api/v1/functions/details${qs}`, {}, { ...options, cacheTtlMs: INDEXER_CACHE_TTL_MS });
}
export async function indexerListDeployers(params = {}, options) {
    const qs = buildQueryString({
        tier: params.tier,
        limit: params.limit ?? 30
    });
    return requestIndexer(`/api/v1/deployers${qs}`, {}, { ...options, cacheTtlMs: INDEXER_CACHE_TTL_MS });
}
export async function indexerDeployerDetails(id, options) {
    const qs = buildQueryString({ id });
    return requestIndexer(`/api/v1/deployers/details${qs}`, {}, { ...options, cacheTtlMs: INDEXER_CACHE_TTL_MS });
}
async function requestPackageOrDraft(endpoint, req, format = 'json', options) {
    const hasFiles = Boolean(req.files && Object.keys(req.files).length > 0);
    if (!hasFiles) {
        if (!req.pkg_path?.trim()) {
            throw new Error(`Either pkg_path or files is required for ${endpoint}.`);
        }
        const qs = buildQueryString({ pkg: req.pkg_path, format });
        return requestIndexer(`${endpoint}${qs}`, {}, {
            ...options,
            responseType: format === 'md' ? 'text' : 'json'
        });
    }
    return requestIndexer(`${endpoint}${format === 'md' ? '?format=md' : ''}`, {
        method: 'POST',
        body: JSON.stringify(req)
    }, {
        ...options,
        responseType: format === 'md' ? 'text' : 'json'
    });
}
export async function indexerAudit(req, format = 'json', options) {
    return requestPackageOrDraft('/api/v1/audit', req, format, options);
}
export async function indexerTestgen(req, format = 'json', options) {
    return requestPackageOrDraft('/api/v1/testgen', req, format, options);
}
export async function indexerVerify(req, options) {
    return requestIndexer('/api/v1/verify', {
        method: 'POST',
        body: JSON.stringify(req)
    }, options);
}
export async function indexerCrawl(req = {}, options) {
    return requestIndexer('/api/v1/crawl', {
        method: 'POST',
        body: JSON.stringify(req)
    }, options);
}
export async function indexerScore(options) {
    return requestIndexer('/api/v1/score', {
        method: 'POST'
    }, options);
}
function resolveCliPaths(override) {
    const cfg = getConfig();
    const bin = (override?.bin ?? cfg.indexerBin).trim();
    const db = (override?.db ?? cfg.indexerDb).trim();
    if (!bin) {
        throw new Error('Gooseyard indexer binary is not configured. Set GNO_INDEXER_BIN or add `gooseyard` to PATH.');
    }
    if ((bin.includes('/') || bin.includes('\\')) && !fs.existsSync(bin)) {
        throw new Error(`Gooseyard indexer binary not found at '${bin}'. Set GNO_INDEXER_BIN.`);
    }
    if (!db || !fs.existsSync(db)) {
        throw new Error(`Gooseyard indexer SQLite database not found at '${db}'. Set GNO_INDEXER_DB.`);
    }
    return { bin, db };
}
/** Run `gooseyard stats --db ...` directly via the local binary. */
export async function runIndexerStatsCli(cliOpts) {
    const { bin, db } = resolveCliPaths(cliOpts);
    const { stdout } = await execFileAsync(bin, ['stats', '--db', db], { timeout: getConfig().indexerTimeoutMs });
    return JSON.parse(stdout);
}
async function runCliTargetCommand(subcommand, target, cliOpts) {
    const { bin, db } = resolveCliPaths(cliOpts);
    const format = target.format ?? 'json';
    const args = [subcommand, '--db', db, '--format', format];
    if (target.dir) {
        args.push('--dir', target.dir);
    }
    else if (target.pkg) {
        args.push('--pkg', target.pkg);
    }
    else {
        throw new Error(`Either dir or pkg is required for CLI ${subcommand}.`);
    }
    const { stdout } = await execFileAsync(bin, args, { timeout: getConfig().indexerTimeoutMs });
    return format === 'json' ? JSON.parse(stdout) : stdout;
}
/** Run `gooseyard audit` directly against a local `.gno` directory or indexed package path. */
export async function runIndexerAuditCli(target, cliOpts) {
    return runCliTargetCommand('audit', target, cliOpts);
}
/** Run `gooseyard testgen` directly against a local `.gno` directory or indexed package path. */
export async function runIndexerTestgenCli(target, cliOpts) {
    return runCliTargetCommand('testgen', target, cliOpts);
}
