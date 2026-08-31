import type { StorageAdapter } from './storage.js';

export interface LocalStorageAdapterOptions {
    /**
      * Namespace prepended to every key this adapter writes. Keeps the cache
      * from colliding with — or listing — anything else the app stores.
      * Default `'offline-kit-tauri:'`.
      */
    prefix?: string;
    /**
     * The `Storage` to write through. Defaults to `globalThis.localStorage`,
     * resolved lazily on each call. Pass `sessionStorage` for a cache that dies
     * with the tab, or a custom implementation in tests.
     */
    storage?: Storage;
}

/** Keys dropped per shed when a write hits the quota (at least this many). */
const SHED_BATCH = 8;

/**
 * StorageAdapter over the Web Storage API — the persistence option for apps
 * that do not want to install tauri-plugin-store. Works in any webview,
 * including Tauri's. One storage key per cache entry, JSON-serialized, so a
 * single eviction or invalidation never rewrites the whole cache.
 *
 * Web Storage is synchronous and small (~5MB per origin), so keep
 * `maxEntries` modest (~100) and cache list/detail payloads rather than blobs.
 * Where the cache may grow beyond that, prefer `createTauriStoreAdapter`.
 */
export class LocalStorageAdapter implements StorageAdapter {
    private readonly prefix: string;
    private readonly injected?: Storage;

    constructor(options: LocalStorageAdapterOptions = {}) {
        this.prefix = options.prefix ?? 'offline-kit-tauri:';
        this.injected = options.storage;
    }

    // Resolved per call, never at import or construction time: SSR builds
    // evaluate this module in Node, and some browser contexts (private mode,
    // blocked cookies) throw on the property access itself.
    private storage(): Storage {
        const storage = this.injected ?? (globalThis as { localStorage?: Storage }).localStorage;
        if (!storage) throw new Error('offline-kit-tauri: localStorage is not available in this context');
        return storage;
    }

    async get(key: string): Promise<unknown> {
        const raw = this.storage().getItem(this.prefix + key);
        if (raw === null) return undefined;
        try {
            return JSON.parse(raw);
        } catch {
            // Corrupt data reads as absent; ResponseCache.prune() sweeps the key.
            return undefined;
        }
    }

    async set(key: string, value: unknown): Promise<void> {
        const storageKey = this.prefix + key;
        const raw = JSON.stringify(value);
        try {
            this.storage().setItem(storageKey, raw);
        } catch (error) {
            // A full origin would otherwise wedge the cache permanently: every
            // later write fails and nothing new is ever stored. Cached entries
            // are disposable, so shed some of ours and try once more.
            if (!isQuotaError(error)) throw error;
            this.shed(storageKey);
            this.storage().setItem(storageKey, raw);
        }
    }

    async delete(key: string): Promise<void> {
        this.storage().removeItem(this.prefix + key);
    }

    async keys(): Promise<string[]> {
        const storage = this.storage();
        const keys: string[] = [];
        for (let i = 0; i < storage.length; i++) {
            const key = storage.key(i);
            if (key !== null && key.startsWith(this.prefix)) {
                keys.push(key.slice(this.prefix.length));
            }
        }
        return keys;
    }

    /**
     * Free room by removing a batch of this adapter's own keys, oldest-written
     * first as far as iteration order reveals it. Never touches keys outside
     * the prefix — other application state is not ours to discard.
     */
    private shed(except: string): void {
        const storage = this.storage();
        const own: string[] = [];
        for (let i = 0; i < storage.length; i++) {
            const key = storage.key(i);
            if (key !== null && key !== except && key.startsWith(this.prefix)) own.push(key);
        }
        const batch = Math.max(SHED_BATCH, Math.ceil(own.length * 0.1));
        for (const key of own.slice(0, batch)) storage.removeItem(key);
    }
}

/**
 * True when `localStorage` exists *and* accepts a write — some webview
 * configurations expose the object but throw on use, so a presence check alone
 * is not enough. Use it to pick a persistent adapter with an in-memory
 * fallback:
 *
 * ```ts
 * const storage = isLocalStorageAvailable()
 *     ? new LocalStorageAdapter()
 *     : new MemoryStorageAdapter();
 * ```
 */
export function isLocalStorageAvailable(): boolean {
    try {
        const storage = (globalThis as { localStorage?: Storage }).localStorage;
        if (!storage) return false;
        const probe = '__offline_kit_probe__';
        storage.setItem(probe, '1');
        storage.removeItem(probe);
        return true;
    } catch {
        return false;
    }
}

function isQuotaError(error: unknown): boolean {
    if (typeof DOMException !== 'undefined' && error instanceof DOMException) {
        // Firefox reports code 1014 / NS_ERROR_DOM_QUOTA_REACHED.
        return error.name === 'QuotaExceededError' || error.code === 22 || error.code === 1014;
    }
    return error instanceof Error && /quota/i.test(error.name + error.message);
}
