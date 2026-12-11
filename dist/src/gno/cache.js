/**
 * Bounded LRU+TTL cache with in-flight request coalescing (singleflight)
 * and bounded-concurrency async mapping.
 */
export class TtlLruCache {
    maxEntries;
    store = new Map();
    inFlight = new Map();
    constructor(maxEntries = 512) {
        this.maxEntries = maxEntries;
    }
    get(key) {
        const entry = this.store.get(key);
        if (!entry)
            return undefined;
        if (Date.now() > entry.expiresAt) {
            this.store.delete(key);
            return undefined;
        }
        // Refresh recency for LRU ordering
        this.store.delete(key);
        this.store.set(key, entry);
        return entry.value;
    }
    set(key, value, ttlMs) {
        if (ttlMs <= 0 || this.maxEntries <= 0)
            return;
        if (this.store.has(key)) {
            this.store.delete(key);
        }
        else if (this.store.size >= this.maxEntries) {
            const oldestKey = this.store.keys().next().value;
            if (oldestKey !== undefined) {
                this.store.delete(oldestKey);
            }
        }
        this.store.set(key, { value, expiresAt: Date.now() + ttlMs });
    }
    clear() {
        this.store.clear();
        this.inFlight.clear();
    }
    get size() {
        return this.store.size;
    }
    /**
     * Return a cached value if fresh, otherwise coalesce concurrent callers
     * for the same key into a single loader execution.
     */
    async getOrLoad(key, ttlMs, loader, bypassCache = false) {
        if (!bypassCache && ttlMs > 0) {
            const cached = this.get(key);
            if (cached !== undefined)
                return cached;
        }
        const existing = this.inFlight.get(key);
        if (existing)
            return existing;
        const promise = (async () => {
            try {
                const value = await loader();
                if (ttlMs > 0) {
                    this.set(key, value, ttlMs);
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
