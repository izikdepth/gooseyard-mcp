import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { promisify } from 'node:util';
import { getConfig } from '../config.js';
import {
  backoffWithJitterMs,
  estimateByteSize,
  isTransientError,
  isTransientHttpStatus,
  TtlLruCache,
  type CacheMeta
} from './cache.js';

const execFileAsync = promisify(execFile);

export interface IndexerOptions {
  baseUrl?: string;
  timeoutMs?: number;
  attempts?: number;
  bypassCache?: boolean;
}

export class IndexerHttpError extends Error {
  constructor(
    public readonly status: number,
    message: string
  ) {
    super(message);
    this.name = 'IndexerHttpError';
  }
}

const INDEXER_CACHE_TTL_MS = 30_000;
const indexerCache = new TtlLruCache<unknown>(512, 16 * 1024 * 1024);

/** Clear cached indexer REST responses (intended for tests and explicit cache resets). */
export function clearIndexerCache(): void {
  indexerCache.clear();
}

export interface IndexerStats {
  total_packages: number;
  total_functions: number;
  total_files: number;
  total_deployers: number;
  total_findings: number;
  total_msg_calls: number;
  by_kind?: Record<string, number>;
  by_era?: Record<string, number>;
  by_domain?: Record<string, number>;
  by_role?: Record<string, number>;
  by_security?: Record<string, number>;
  by_deployer_tier?: Record<string, number>;
}

export interface IndexerPackage {
  pkg_path: string;
  network: string;
  kind: 'realm' | 'package' | string;
  name: string;
  namespace?: string;
  deployer?: string;
  block_height?: number;
  doc?: string;
  imports?: string[];
  era: string;
  domain: string;
  sub_domain?: string;
  domain_confidence?: number;
  security_model?: string;
  standards?: string[];
  capabilities?: string[];
  tags?: string[];
  package_score: number;
  deployer_score?: number;
  deployer_tier?: string;
  msg_call_count?: number;
  unique_callers?: number;
  summary: string;
}

export interface IndexerFunction {
  id: string;
  pkg_path: string;
  name: string;
  receiver?: string;
  signature: string;
  primary_role?: string;
  role_confidence?: number;
  calling_convention?: string;
  is_crossing?: boolean;
  is_exported?: boolean;
  body?: string;
  signals?: {
    capabilities?: string[];
    panic_messages?: string[];
    security_warnings?: string[];
    external_calls?: string[];
  };
}

export interface IndexerDeployer {
  deployer: string;
  namespaces?: string[];
  tier: string;
  reputation_score: number;
  priority_rank: number;
  package_count: number;
  realm_count: number;
  library_count: number;
  tested_packages: number;
  total_dependents: number;
  total_msg_calls: number;
  avg_package_score: number;
  top_packages?: string[];
}

export interface IndexerAuditRequest {
  pkg_path?: string;
  files?: Record<string, string>;
}

export interface IndexerAuditReport {
  pkg_path: string;
  kind: string;
  era: string;
  security_model: string;
  risk_grade: string;
  risk_score: number;
  findings?: Array<{
    rule: string;
    severity: string;
    function?: string;
    file?: string;
    line?: number;
    message: string;
  }>;
  attack_surface?: Array<{
    function: string;
    calling_convention: string;
    caller_auth: string;
    handles_coins: boolean;
    mutates_state: boolean;
    cross_realm: boolean;
    panic_guards?: string[];
    risk_flags?: string[];
  }>;
  checklist?: string[];
}

export interface IndexerTestgenResult {
  pkg_path: string;
  domain?: string;
  era: string;
  unit_test_code: string;
  filetest_code?: string;
  cases: Array<{
    name: string;
    kind: string;
    target_func: string;
    assertion: string;
  }>;
  reference_tests?: Array<{
    pkg_path: string;
    test_file: string;
    test_func: string;
    target_symbol: string;
    snippet?: string;
  }>;
  notes?: string[];
}

export interface IndexerVerifyRequest {
  pkg_path?: string;
  files: Record<string, string>;
  run_gno_test?: boolean;
}

export interface IndexerVerifyResult {
  valid: boolean;
  pkg_path: string;
  syntax_errors?: string[];
  import_errors?: string[];
  symbol_errors?: string[];
  security_findings?: Array<{
    rule: string;
    severity: string;
    function?: string;
    file?: string;
    line?: number;
    message: string;
  }>;
  hydrated_deps?: string[];
  gno_test_ran: boolean;
  gno_test_passed?: boolean;
  gno_test_output?: string;
}

export interface SearchPackagesParams {
  query?: string;
  kind?: 'realm' | 'package' | string;
  domain?: string;
  era?: string;
  standard?: string;
  security_model?: string;
  deployer?: string;
  min_score?: number;
  limit?: number;
}

export interface SearchFunctionsParams {
  query?: string;
  role?: string;
  capability?: string;
  calling_convention?: string;
  domain?: string;
  era?: string;
  pkg?: string;
  crossing?: boolean;
  exported?: boolean;
  body?: boolean;
  limit?: number;
}

export interface IndexerContextBundle {
  package: IndexerPackage & {
    gnomod_toml?: string;
    files?: Array<{
      filename: string;
      is_test?: boolean;
      content: string;
      sha256?: string;
    }>;
  };
  deployer_profile?: IndexerDeployer;
  dependencies?: unknown[];
  used_by?: string[];
  caller_examples?: unknown[];
  version_lineage?: unknown;
}

/** Resolve and validate the configured indexer REST base URL or throw an actionable setup error. */
export function resolveIndexerBaseUrl(overrideUrl?: string): string {
  const baseUrl = (overrideUrl ?? getConfig().indexerUrl).trim().replace(/\/+$/, '');
  if (!baseUrl) {
    throw new Error(
      'GNO_INDEXER_URL is not configured. Start `gooseyard serve --addr 127.0.0.1:1111` and set GNO_INDEXER_URL=http://127.0.0.1:1111.'
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new Error(`Invalid GNO_INDEXER_URL '${baseUrl}': must be an http:// or https:// URL.`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported GNO_INDEXER_URL protocol '${parsed.protocol}': expected http: or https:.`);
  }
  return baseUrl;
}

function buildQueryString(params: Record<string, string | number | boolean | undefined>): string {
  const sp = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === '') continue;
    sp.set(key, String(value));
  }
  const qs = sp.toString();
  return qs ? `?${qs}` : '';
}

function shouldRetryIndexerError(method: string, error: unknown): boolean {
  if (method !== 'GET') return false;
  if (error instanceof IndexerHttpError) return isTransientHttpStatus(error.status);
  return isTransientError(error);
}

async function fetchIndexerRaw<T>(
  baseUrl: string,
  path: string,
  init: RequestInit = {},
  options: IndexerOptions & { responseType?: 'json' | 'text' } = {},
  stale?: { value: T; meta?: CacheMeta }
): Promise<{ value: T; bytes: number; meta?: CacheMeta }> {
  const method = (init.method ?? 'GET').toUpperCase();
  const timeoutMs = options.timeoutMs ?? getConfig().indexerTimeoutMs;
  const maxAttempts = Math.max(1, options.attempts ?? (method === 'GET' ? 3 : 1));

  const conditionalHeaders: Record<string, string> = {};
  if (method === 'GET' && stale?.meta) {
    if (stale.meta.etag) conditionalHeaders['If-None-Match'] = stale.meta.etag;
    if (stale.meta.lastModified) conditionalHeaders['If-Modified-Since'] = stale.meta.lastModified;
  }

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const response = await fetch(`${baseUrl}${path}`, {
        ...init,
        method,
        headers: {
          Accept: options.responseType === 'text' ? 'text/markdown, text/plain' : 'application/json',
          'Accept-Encoding': 'br, gzip, deflate',
          ...conditionalHeaders,
          ...(init.body ? { 'Content-Type': 'application/json' } : {}),
          ...(init.headers ?? {})
        },
        signal: AbortSignal.timeout(timeoutMs)
      });

      if (response.status === 304 && stale) {
        return {
          value: stale.value,
          bytes: estimateByteSize(stale.value),
          meta: {
            etag: response.headers.get('etag') ?? stale.meta?.etag,
            lastModified: response.headers.get('last-modified') ?? stale.meta?.lastModified
          }
        };
      }

      const bodyText = await response.text();
      if (!response.ok) {
        let detail = bodyText.slice(0, 400);
        try {
          const parsed = JSON.parse(bodyText) as { error?: string };
          if (parsed.error) detail = parsed.error;
        } catch {
          // keep raw text snippet
        }
        throw new IndexerHttpError(response.status, `Indexer API ${response.status} on ${path}: ${detail}`);
      }

      const meta: CacheMeta | undefined =
        response.headers.get('etag') || response.headers.get('last-modified')
          ? {
              etag: response.headers.get('etag') ?? undefined,
              lastModified: response.headers.get('last-modified') ?? undefined
            }
          : undefined;

      const value = options.responseType === 'text' ? (bodyText as T) : (JSON.parse(bodyText) as T);
      return {
        value,
        bytes: Buffer.byteLength(bodyText, 'utf8'),
        meta
      };
    } catch (error) {
      if (attempt >= maxAttempts || !shouldRetryIndexerError(method, error)) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, backoffWithJitterMs(attempt)));
    }
  }

  throw new Error(`Indexer API call failed on ${path}: no response`);
}

async function requestIndexer<T>(
  path: string,
  init: RequestInit = {},
  options: IndexerOptions & { responseType?: 'json' | 'text'; cacheTtlMs?: number } = {}
): Promise<T> {
  const baseUrl = resolveIndexerBaseUrl(options.baseUrl);
  const method = (init.method ?? 'GET').toUpperCase();
  const ttlMs = method === 'GET' ? (options.cacheTtlMs ?? 0) : 0;

  if (ttlMs > 0) {
    const key = `${baseUrl}${path}:${options.responseType ?? 'json'}`;
    return (await indexerCache.getOrLoad(
      key,
      ttlMs,
      (stale) =>
        fetchIndexerRaw<T>(baseUrl, path, init, options, stale as { value: T; meta?: CacheMeta } | undefined),
      Boolean(options.bypassCache)
    )) as T;
  }

  const res = await fetchIndexerRaw<T>(baseUrl, path, init, options);
  return res.value;
}

export async function indexerHealth(options?: IndexerOptions) {
  return requestIndexer<{ status: string; scheduler?: unknown; mcp_path?: string }>('/api/v1/health', {}, options);
}

export async function indexerStats(options?: IndexerOptions): Promise<IndexerStats> {
  return requestIndexer<IndexerStats>('/api/v1/stats', {}, { ...options, cacheTtlMs: INDEXER_CACHE_TTL_MS });
}

export async function indexerScheduler(options?: IndexerOptions) {
  return requestIndexer<Record<string, unknown>>('/api/v1/scheduler', {}, options);
}

export async function indexerSearchPackages(
  params: SearchPackagesParams = {},
  options?: IndexerOptions
): Promise<{ packages: IndexerPackage[]; count: number }> {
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
  return requestIndexer<{ packages: IndexerPackage[]; count: number }>(
    `/api/v1/packages${qs}`,
    {},
    { ...options, cacheTtlMs: INDEXER_CACHE_TTL_MS }
  );
}

export async function indexerPackageContext(
  pkg: string,
  opts: { format?: 'json' | 'md'; files?: boolean } = {},
  options?: IndexerOptions
): Promise<IndexerContextBundle | string> {
  const format = opts.format ?? 'json';
  const baseUrl = resolveIndexerBaseUrl(options?.baseUrl);

  // Superset cache reuse: if a fresh `files=true` JSON bundle is already cached,
  // satisfy `files=false` JSON requests immediately with zero network traffic.
  if (format === 'json' && !opts.files && !options?.bypassCache) {
    const supersetQs = buildQueryString({ pkg, format: 'json', files: 'true' });
    const supersetKey = `${baseUrl}/api/v1/packages/context${supersetQs}:json`;
    const cachedSuperset = indexerCache.get(supersetKey) as IndexerContextBundle | undefined;
    if (cachedSuperset) {
      return cachedSuperset;
    }
  }

  const qs = buildQueryString({
    pkg,
    format,
    files: opts.files ? 'true' : undefined
  });
  return requestIndexer<IndexerContextBundle | string>(`/api/v1/packages/context${qs}`, {}, {
    ...options,
    responseType: format === 'md' ? 'text' : 'json',
    cacheTtlMs: INDEXER_CACHE_TTL_MS
  });
}

export async function indexerSearchFunctions(
  params: SearchFunctionsParams = {},
  options?: IndexerOptions
): Promise<{ functions: IndexerFunction[]; count: number }> {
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
  return requestIndexer<{ functions: IndexerFunction[]; count: number }>(
    `/api/v1/functions${qs}`,
    {},
    { ...options, cacheTtlMs: INDEXER_CACHE_TTL_MS }
  );
}

export async function indexerFunctionDetails(id: string, options?: IndexerOptions) {
  const qs = buildQueryString({ id });
  return requestIndexer<{
    function: IndexerFunction;
    test_links?: unknown[];
    caller_examples?: unknown[];
  }>(`/api/v1/functions/details${qs}`, {}, { ...options, cacheTtlMs: INDEXER_CACHE_TTL_MS });
}

export async function indexerListDeployers(
  params: { tier?: string; limit?: number } = {},
  options?: IndexerOptions
): Promise<{ deployers: IndexerDeployer[]; count: number }> {
  const qs = buildQueryString({
    tier: params.tier,
    limit: params.limit ?? 30
  });
  return requestIndexer<{ deployers: IndexerDeployer[]; count: number }>(
    `/api/v1/deployers${qs}`,
    {},
    { ...options, cacheTtlMs: INDEXER_CACHE_TTL_MS }
  );
}

export async function indexerDeployerDetails(id: string, options?: IndexerOptions) {
  const qs = buildQueryString({ id });
  return requestIndexer<{ deployer: IndexerDeployer; packages: IndexerPackage[] }>(
    `/api/v1/deployers/details${qs}`,
    {},
    { ...options, cacheTtlMs: INDEXER_CACHE_TTL_MS }
  );
}

async function requestPackageOrDraft<T>(
  endpoint: '/api/v1/audit' | '/api/v1/testgen',
  req: IndexerAuditRequest,
  format: 'json' | 'md' = 'json',
  options?: IndexerOptions
): Promise<T | string> {
  const hasFiles = Boolean(req.files && Object.keys(req.files).length > 0);
  if (!hasFiles) {
    if (!req.pkg_path?.trim()) {
      throw new Error(`Either pkg_path or files is required for ${endpoint}.`);
    }
    const qs = buildQueryString({ pkg: req.pkg_path, format });
    return requestIndexer(`${endpoint}${qs}`, {}, {
      ...options,
      responseType: format === 'md' ? 'text' : 'json',
      cacheTtlMs: INDEXER_CACHE_TTL_MS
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

export async function indexerAudit(
  req: IndexerAuditRequest,
  format: 'json' | 'md' = 'json',
  options?: IndexerOptions
): Promise<IndexerAuditReport | string> {
  return requestPackageOrDraft<IndexerAuditReport>('/api/v1/audit', req, format, options);
}

export async function indexerTestgen(
  req: IndexerAuditRequest,
  format: 'json' | 'md' = 'json',
  options?: IndexerOptions
): Promise<IndexerTestgenResult | string> {
  return requestPackageOrDraft<IndexerTestgenResult>('/api/v1/testgen', req, format, options);
}

export async function indexerVerify(
  req: IndexerVerifyRequest,
  options?: IndexerOptions
): Promise<IndexerVerifyResult> {
  return requestIndexer<IndexerVerifyResult>(
    '/api/v1/verify',
    {
      method: 'POST',
      body: JSON.stringify(req)
    },
    options
  );
}

export async function indexerCrawl(
  req: {
    source?: string;
    endpoint?: string;
    network?: string;
    refresh?: boolean;
    limit?: number;
    sync?: boolean;
  } = {},
  options?: IndexerOptions
) {
  return requestIndexer<Record<string, unknown>>(
    '/api/v1/crawl',
    {
      method: 'POST',
      body: JSON.stringify(req)
    },
    options
  );
}

export async function indexerScore(options?: IndexerOptions) {
  return requestIndexer<Record<string, unknown>>(
    '/api/v1/score',
    {
      method: 'POST'
    },
    options
  );
}

function resolveCliPaths(override?: { bin?: string; db?: string }) {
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
export async function runIndexerStatsCli(cliOpts?: { bin?: string; db?: string }): Promise<IndexerStats> {
  const { bin, db } = resolveCliPaths(cliOpts);
  const { stdout } = await execFileAsync(bin, ['stats', '--db', db], { timeout: getConfig().indexerTimeoutMs });
  return JSON.parse(stdout) as IndexerStats;
}

async function runCliTargetCommand<T>(
  subcommand: 'audit' | 'testgen',
  target: { dir?: string; pkg?: string; format?: string },
  cliOpts?: { bin?: string; db?: string }
): Promise<T | string> {
  const { bin, db } = resolveCliPaths(cliOpts);
  const format = target.format ?? 'json';
  const args = [subcommand, '--db', db, '--format', format];
  if (target.dir) {
    args.push('--dir', target.dir);
  } else if (target.pkg) {
    args.push('--pkg', target.pkg);
  } else {
    throw new Error(`Either dir or pkg is required for CLI ${subcommand}.`);
  }
  const { stdout } = await execFileAsync(bin, args, { timeout: getConfig().indexerTimeoutMs });
  return format === 'json' ? (JSON.parse(stdout) as T) : stdout;
}

/** Run `gooseyard audit` directly against a local `.gno` directory or indexed package path. */
export async function runIndexerAuditCli(
  target: { dir?: string; pkg?: string; format?: 'md' | 'json' },
  cliOpts?: { bin?: string; db?: string }
): Promise<IndexerAuditReport | string> {
  return runCliTargetCommand<IndexerAuditReport>('audit', target, cliOpts);
}

/** Run `gooseyard testgen` directly against a local `.gno` directory or indexed package path. */
export async function runIndexerTestgenCli(
  target: { dir?: string; pkg?: string; format?: 'md' | 'json' | 'unit' | 'filetest' },
  cliOpts?: { bin?: string; db?: string }
): Promise<IndexerTestgenResult | string> {
  return runCliTargetCommand<IndexerTestgenResult>('testgen', target, cliOpts);
}
