import type { ConnectivityMonitor } from './connectivity.js';
import type { ResponseCache } from './cache.js';
import type { SingleFlight } from './single-flight.js';
import { RequestError, isRequestError, isTransportKind } from './errors.js';

export interface GetWithCacheOptions<T> {
    cache: ResponseCache;
    connectivity: ConnectivityMonitor;
    dedupe: SingleFlight;
    /** Cache isolation scope — who this data belongs to (user, workspace…). */
    scope: string;
    /** Full request URL or path *including the query string*. */
    url: string;
    /** Overrides the cache's default TTL for this entry. `null` = no expiry. */
    ttlMs?: number | null;
    /** Performs the actual network GET. */
    fetcher: () => Promise<T>;
}

/**
 * The offline-aware GET flow, network-first:
 *
 * - Online: fetch; cache the successful payload; on a *transport* failure
 *   (offline/network/timeout — no HTTP response) fall back to the cached copy
 *   if one exists, else rethrow. HTTP errors (4xx/5xx) are real answers and
 *   never fall back to cache.
 * - Known offline: serve the cached copy, or fail as `cache-miss` — a
 *   structured "can't fetch this right now", never a raw network error when
 *   saved data could have served, never a fake success when it couldn't.
 *
 * Identical concurrent calls (same scope + url) share one execution.
 */
export function getWithCache<T>(options: GetWithCacheOptions<T>): Promise<T> {
    const { cache, connectivity, dedupe, scope, url, ttlMs, fetcher } = options;

    return dedupe.run(`${scope}::GET ${url}`, async () => {
        if (connectivity.isOffline) {
            const cached = await cache.get(scope, url);
            if (cached.hit) return cached.payload as T;
            throw RequestError.cacheMiss();
        }

        try {
            const payload = await fetcher();
            // set() swallows its own storage failures — caching is best-effort.
            await cache.set(scope, url, payload, ttlMs);
            return payload;
        } catch (error) {
            if (isRequestError(error) && isTransportKind(error.kind)) {
                const cached = await cache.get(scope, url);
                if (cached.hit) return cached.payload as T;
            }
            throw error;
        }
    });
}
