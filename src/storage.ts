/**
 * Minimal async key-value contract the cache persists through. Implementations
 * may throw freely — the cache layer treats every storage failure as a miss.
 */
export interface StorageAdapter {
    get(key: string): Promise<unknown>;
    set(key: string, value: unknown): Promise<void>;
    delete(key: string): Promise<void>;
    keys(): Promise<string[]>;
}

/**
 * Non-persistent store for contexts without real storage: tests, SSR, and as
 * the fallback when `isLocalStorageAvailable()` is false. Contents die with
 * the page or process — for persistence use `LocalStorageAdapter` on the web
 * or `createTauriStoreAdapter` in a Tauri app.
 */
export class MemoryStorageAdapter implements StorageAdapter {
    private entries = new Map<string, unknown>();

    async get(key: string): Promise<unknown> {
        return this.entries.get(key);
    }

    async set(key: string, value: unknown): Promise<void> {
        this.entries.set(key, value);
    }

    async delete(key: string): Promise<void> {
        this.entries.delete(key);
    }

    async keys(): Promise<string[]> {
        return [...this.entries.keys()];
    }
}
