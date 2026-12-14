/**
 * Bounded LRU+TTL+byte-budget cache with in-flight request coalescing (singleflight),
 * conditional-revalidation metadata, and bounded-concurrency async mapping.
 */

export interface CacheMeta {
  etag?: string;
  lastModified?: string;
}

interface CacheEntry<V> {
  value: V;
  expiresAt: number;
  bytes: number;
  meta?: CacheMeta;
}

export function estimateByteSize(value: unknown): number {
  if (typeof value === 'string') return Buffer.byteLength(value, 'utf8');
  if (Buffer.isBuffer(value)) return value.length;
  if (value === null || value === undefined) return 8;
  try {
    return Buffer.byteLength(JSON.stringify(value), 'utf8');
  } catch {
    return 1024;
  }
}

export class TtlLruCache<V = unknown> {
  private readonly store = new Map<string, CacheEntry<V>>();
  private readonly inFlight = new Map<string, Promise<V>>();
  private totalBytes = 0;

  constructor(
    private readonly maxEntries = 512,
    private readonly maxBytes = 16 * 1024 * 1024
  ) {}

  private evictKey(key: string, entry: CacheEntry<V>): void {
    this.store.delete(key);
    this.totalBytes = Math.max(0, this.totalBytes - entry.bytes);
  }

  get(key: string): V | undefined {
    const entry = this.store.get(key);
    if (!entry) return undefined;
    if (Date.now() > entry.expiresAt) {
      return undefined;
    }
    // Refresh recency for LRU ordering
    this.store.delete(key);
    this.store.set(key, entry);
    return entry.value;
  }

  /**
   * Return entry regardless of TTL expiration so callers can perform conditional
   * HTTP revalidation (If-None-Match / If-Modified-Since) when expired.
   */
  getWithMeta(key: string): { value: V; fresh: boolean; meta?: CacheMeta } | undefined {
    const entry = this.store.get(key);
    if (!entry) return undefined;
    const fresh = Date.now() <= entry.expiresAt;
    if (fresh) {
      this.store.delete(key);
      this.store.set(key, entry);
    }
    return { value: entry.value, fresh, meta: entry.meta };
  }

  touch(key: string, ttlMs: number): void {
    const entry = this.store.get(key);
    if (!entry || ttlMs <= 0) return;
    entry.expiresAt = Date.now() + ttlMs;
    this.store.delete(key);
    this.store.set(key, entry);
  }

  set(key: string, value: V, ttlMs: number, bytes = 0, meta?: CacheMeta): void {
    if (ttlMs <= 0 || this.maxEntries <= 0) return;
    const entryBytes = Math.max(0, bytes);
    if (this.maxBytes > 0 && entryBytes > this.maxBytes) {
      return;
    }

    const existing = this.store.get(key);
    if (existing) {
      this.evictKey(key, existing);
    }

    while (
      this.store.size >= this.maxEntries ||
      (this.maxBytes > 0 && this.totalBytes + entryBytes > this.maxBytes && this.store.size > 0)
    ) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.store.get(oldestKey)!;
      this.evictKey(oldestKey, oldest);
    }

    this.store.set(key, { value, expiresAt: Date.now() + ttlMs, bytes: entryBytes, meta });
    this.totalBytes += entryBytes;
  }

  clear(): void {
    this.store.clear();
    this.inFlight.clear();
    this.totalBytes = 0;
  }

  get size(): number {
    return this.store.size;
  }

  get bytes(): number {
    return this.totalBytes;
  }

  /**
   * Return a cached value if fresh, otherwise coalesce concurrent callers
   * for the same key into a single loader execution.
   */
  async getOrLoad(
    key: string,
    ttlMs: number,
    loader: (stale?: { value: V; meta?: CacheMeta }) => Promise<V | { value: V; bytes?: number; meta?: CacheMeta }>,
    bypassCache = false
  ): Promise<V> {
    const inspected = !bypassCache && ttlMs > 0 ? this.getWithMeta(key) : undefined;
    if (inspected?.fresh) {
      return inspected.value;
    }

    const existing = this.inFlight.get(key);
    if (existing) return existing;

    const promise = (async () => {
      try {
        const loaded = await loader(inspected ? { value: inspected.value, meta: inspected.meta } : undefined);
        const isWrapped =
          loaded !== null &&
          typeof loaded === 'object' &&
          'value' in loaded &&
          ('bytes' in loaded || 'meta' in loaded);
        const value = isWrapped ? (loaded as { value: V }).value : (loaded as V);
        const bytes = isWrapped ? ((loaded as { bytes?: number }).bytes ?? 0) : 0;
        const meta = isWrapped ? (loaded as { meta?: CacheMeta }).meta : undefined;
        if (ttlMs > 0) {
          this.set(key, value, ttlMs, bytes, meta);
        }
        return value;
      } finally {
        this.inFlight.delete(key);
      }
    })();

    this.inFlight.set(key, promise);
    return promise;
  }
}

/**
 * Map items concurrently with an upper bound on in-flight workers,
 * preserving input order.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.min(concurrency, items.length));
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  async function runWorker() {
    while (true) {
      const current = nextIndex;
      nextIndex += 1;
      if (current >= items.length) return;
      results[current] = await worker(items[current], current);
    }
  }

  await Promise.all(Array.from({ length: limit }, () => runWorker()));
  return results;
}

/**
 * Compute exponential backoff delay with +/- 25% jitter.
 */
export function backoffWithJitterMs(attempt: number, baseMs = 250, maxMs = 4000): number {
  const exp = Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt - 1));
  const jitter = exp * 0.25 * (Math.random() * 2 - 1);
  return Math.max(25, Math.round(exp + jitter));
}

export function isTransientHttpStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

export function isTransientError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === 'AbortError' || error.name === 'TimeoutError') return true;
  const msg = error.message.toLowerCase();
  return (
    msg.includes('fetch failed') ||
    msg.includes('econnreset') ||
    msg.includes('econnrefused') ||
    msg.includes('etimedout') ||
    msg.includes('ehostunreach') ||
    msg.includes('socket hang up') ||
    msg.includes('network') ||
    msg.includes('timed out')
  );
}
