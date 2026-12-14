/**
 * Bounded LRU+TTL+byte-budget cache with in-flight request coalescing (singleflight),
 * conditional-revalidation metadata, and bounded-concurrency async mapping.
 */
export function estimateByteSize(value) {
    if (typeof value === 'string')
        return Buffer.byteLength(value, 'utf8');
    if (Buffer.isBuffer(value))
        return value.length;
    if (value === null || value === undefined)
        return 8;
    try {
        return Buffer.byteLength(JSON.stringify(value), 'utf8');
    }
    catch {
        return 1024;
    }
}
export class TtlLruCache {
    maxEntries;
    maxBytes;
    store = new Map();
    inFlight = new Map();
    totalBytes = 0;
    constructor(maxEntries = 512, maxBytes = 16 * 1024 * 1024) {
        this.maxEntries = maxEntries;
        this.maxBytes = maxBytes;
    }
    evictKey(key, entry) {
        this.store.delete(key);
        this.totalBytes = Math.max(0, this.totalBytes - entry.bytes);
    }
    get(key) {
        const entry = this.store.get(key);
        if (!entry)
            return undefined;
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
    getWithMeta(key) {
        const entry = this.store.get(key);
        if (!entry)
            return undefined;
        const fresh = Date.now() <= entry.expiresAt;
        if (fresh) {
            this.store.delete(key);
            this.store.set(key, entry);
        }
        return { value: entry.value, fresh, meta: entry.meta };
    }
    touch(key, ttlMs) {
        const entry = this.store.get(key);
        if (!entry || ttlMs <= 0)
            return;
        entry.expiresAt = Date.now() + ttlMs;
        this.store.delete(key);
        this.store.set(key, entry);
    }
    set(key, value, ttlMs, bytes = 0, meta) {
        if (ttlMs <= 0 || this.maxEntries <= 0)
            return;
        const entryBytes = Math.max(0, bytes);
        if (this.maxBytes > 0 && entryBytes > this.maxBytes) {
            return;
        }
        const existing = this.store.get(key);
        if (existing) {
            this.evictKey(key, existing);
        }
        while (this.store.size >= this.maxEntries ||
            (this.maxBytes > 0 && this.totalBytes + entryBytes > this.maxBytes && this.store.size > 0)) {
            const oldestKey = this.store.keys().next().value;
            if (oldestKey === undefined)
                break;
            const oldest = this.store.get(oldestKey);
            this.evictKey(oldestKey, oldest);
        }
        this.store.set(key, { value, expiresAt: Date.now() + ttlMs, bytes: entryBytes, meta });
        this.totalBytes += entryBytes;
    }
    clear() {
        this.store.clear();
        this.inFlight.clear();
        this.totalBytes = 0;
    }
    get size() {
        return this.store.size;
    }
    get bytes() {
        return this.totalBytes;
    }
    /**
     * Return a cached value if fresh, otherwise coalesce concurrent callers
     * for the same key into a single loader execution.
     */
    async getOrLoad(key, ttlMs, loader, bypassCache = false) {
        const inspected = !bypassCache && ttlMs > 0 ? this.getWithMeta(key) : undefined;
        if (inspected?.fresh) {
            return inspected.value;
        }
        const existing = this.inFlight.get(key);
        if (existing)
            return existing;
        const promise = (async () => {
            try {
                const loaded = await loader(inspected ? { value: inspected.value, meta: inspected.meta } : undefined);
                const isWrapped = loaded !== null &&
                    typeof loaded === 'object' &&
                    'value' in loaded &&
                    ('bytes' in loaded || 'meta' in loaded);
                const value = isWrapped ? loaded.value : loaded;
                const bytes = isWrapped ? (loaded.bytes ?? 0) : 0;
                const meta = isWrapped ? loaded.meta : undefined;
                if (ttlMs > 0) {
                    this.set(key, value, ttlMs, bytes, meta);
                }
                return value;
            }
            finally {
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
export async function mapWithConcurrency(items, concurrency, worker) {
    if (items.length === 0)
        return [];
    const limit = Math.max(1, Math.min(concurrency, items.length));
    const results = new Array(items.length);
    let nextIndex = 0;
    async function runWorker() {
        while (true) {
            const current = nextIndex;
            nextIndex += 1;
            if (current >= items.length)
                return;
            results[current] = await worker(items[current], current);
        }
    }
    await Promise.all(Array.from({ length: limit }, () => runWorker()));
    return results;
}
/**
 * Compute exponential backoff delay with +/- 25% jitter.
 */
export function backoffWithJitterMs(attempt, baseMs = 250, maxMs = 4000) {
    const exp = Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt - 1));
    const jitter = exp * 0.25 * (Math.random() * 2 - 1);
    return Math.max(25, Math.round(exp + jitter));
}
export function isTransientHttpStatus(status) {
    return status === 408 || status === 425 || status === 429 || status >= 500;
}
export function isTransientError(error) {
    if (!(error instanceof Error))
        return false;
    if (error.name === 'AbortError' || error.name === 'TimeoutError')
        return true;
    const msg = error.message.toLowerCase();
    return (msg.includes('fetch failed') ||
        msg.includes('econnreset') ||
        msg.includes('econnrefused') ||
        msg.includes('etimedout') ||
        msg.includes('ehostunreach') ||
        msg.includes('socket hang up') ||
        msg.includes('network') ||
        msg.includes('timed out'));
}
