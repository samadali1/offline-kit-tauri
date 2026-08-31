import type { StorageAdapter } from './storage.js';

interface CacheEntry {
    /** Cache format/payload-shape version; entries from other versions are dead. */
    v: number;
    /** Epoch ms when the payload was stored. */
    storedAt: number;
    /** Max age in ms before the entry stops being served, or null for none. */
    ttlMs: number | null;
    /** Epoch ms of the last read — the LRU eviction ordering. */
    usedAt: number;
    payload: unknown;
}

export interface ResponseCacheOptions {
    /**
     * Bump whenever cached payload shapes change incompatibly (an API
     * migration, a breaking app update). Entries written under any other
     * version read as absent and are swept by `prune()`.
     */
    version: number;
    /** TTL applied when `set` is not given one. Default 24h. */
    defaultTtlMs?: number | null;
    /** Entry cap; least-recently-used entries are evicted past it. Default 500. */
    maxEntries?: number;
    /**
     * Observes storage failures. The cache itself never throws — a broken
     * cache must degrade to "nothing cached", not break live requests.
     */
    onError?: (operation: string, error: unknown) => void;
}

export interface CacheLookup {
    hit: boolean;
    payload?: unknown;
}

/**
 * Persistent store for successful GET response payloads, used as an *offline
 * fallback* — not a freshness layer. Keys combine an isolation `scope` (who
 * the data belongs to, e.g. user+workspace) with the full URL including its
 * query string, so pagination, filters and accounts can never answer for one
 * another. TTL is checked at read time and bounds how stale a fallback may be.
 */
export class ResponseCache {
    private readonly version: number;
    private readonly defaultTtlMs: number | null;
    private readonly maxEntries: number;
    private readonly onError: (operation: string, error: unknown) => void;

    constructor(
        private readonly storage: StorageAdapter,
        options: ResponseCacheOptions,
    ) {
        this.version = options.version;
        this.defaultTtlMs = options.defaultTtlMs === undefined ? 24 * 60 * 60 * 1000 : options.defaultTtlMs;
        this.maxEntries = options.maxEntries ?? 500;
        this.onError = options.onError ?? (() => {});
    }

    async get(scope: string, url: string): Promise<CacheLookup> {
        try {
            const key = cacheKey(scope, url);
            const entry = asEntry(await this.storage.get(key));
            if (!entry || entry.v !== this.version || this.isExpired(entry)) {
                return { hit: false };
            }
            // Refresh the LRU stamp; failure to persist it must not cost a hit.
            entry.usedAt = Date.now();
            this.storage.set(key, entry).catch((e) => this.onError('touch', e));
            return { hit: true, payload: entry.payload };
        } catch (e) {
            this.onError('get', e);
            return { hit: false };
        }
    }

    async set(scope: string, url: string, payload: unknown, ttlMs?: number | null): Promise<void> {
        try {
            const now = Date.now();
            const entry: CacheEntry = {
                v: this.version,
                storedAt: now,
                ttlMs: ttlMs === undefined ? this.defaultTtlMs : ttlMs,
                usedAt: now,
                payload,
            };
            await this.storage.set(cacheKey(scope, url), entry);
            await this.evictOverflow();
        } catch (e) {
            this.onError('set', e);
        }
    }

    /** Drop every entry in `scope` whose URL starts with `urlPrefix`. */
    async invalidatePrefix(scope: string, urlPrefix: string): Promise<void> {
        await this.deleteKeys(
            (key) => key.startsWith(`${scope}${KEY_SEPARATOR}${urlPrefix}`),
            'invalidatePrefix',
        );
    }

    /** Drop every entry whose scope starts with `scopePrefix`. */
    async clearScope(scopePrefix: string): Promise<void> {
        await this.deleteKeys((key) => key.startsWith(scopePrefix), 'clearScope');
    }

    /** Sweep expired and foreign-version entries. Intended once per app start. */
    async prune(): Promise<void> {
        try {
            for (const key of await this.storage.keys()) {
                const entry = asEntry(await this.storage.get(key));
                if (!entry || entry.v !== this.version || this.isExpired(entry)) {
                    await this.storage.delete(key);
                }
            }
        } catch (e) {
            this.onError('prune', e);
        }
    }

    private isExpired(entry: CacheEntry): boolean {
        return entry.ttlMs !== null && Date.now() >= entry.storedAt + entry.ttlMs;
    }

    private async deleteKeys(matches: (key: string) => boolean, operation: string): Promise<void> {
        try {
            for (const key of await this.storage.keys()) {
                if (matches(key)) await this.storage.delete(key);
            }
        } catch (e) {
            this.onError(operation, e);
        }
    }

    /**
     * Enforce the entry cap. Reading every entry is O(n), so this only runs
     * when the cap is actually exceeded, and evicts a batch (10%) so it runs
     * rarely rather than on every write at the boundary.
     */
    private async evictOverflow(): Promise<void> {
        const keys = await this.storage.keys();
        if (keys.length <= this.maxEntries) return;

        const stamped: { key: string; usedAt: number }[] = [];
        for (const key of keys) {
            const entry = asEntry(await this.storage.get(key));
            // Unreadable/foreign entries sort first — evict them ahead of data.
            stamped.push({ key, usedAt: entry && entry.v === this.version ? entry.usedAt : 0 });
        }
        stamped.sort((a, b) => a.usedAt - b.usedAt);

        const excess = keys.length - this.maxEntries;
        const batch = Math.max(excess, Math.ceil(this.maxEntries * 0.1));
        for (const { key } of stamped.slice(0, batch)) {
            await this.storage.delete(key);
        }
    }
}

const KEY_SEPARATOR = '::';

function cacheKey(scope: string, url: string): string {
    return `${scope}${KEY_SEPARATOR}${url}`;
}

function asEntry(value: unknown): CacheEntry | null {
    if (value === null || typeof value !== 'object') return null;
    const entry = value as Partial<CacheEntry>;
    if (
        typeof entry.v !== 'number' ||
        typeof entry.storedAt !== 'number' ||
        typeof entry.usedAt !== 'number' ||
        (entry.ttlMs !== null && typeof entry.ttlMs !== 'number') ||
        !('payload' in entry)
    ) {
        return null;
    }
    return entry as CacheEntry;
}
