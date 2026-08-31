import { LazyStore } from '@tauri-apps/plugin-store';
import type { StorageAdapter } from './storage.js';

/**
 * StorageAdapter over tauri-plugin-store: one JSON file in the app data
 * directory, loaded lazily on first use, persisted with the plugin's debounced
 * auto-save. The only Tauri-coupled module in the package — published as the
 * `offline-kit-tauri/store` subpath so the root export stays dependency-free.
 *
 * Requires `@tauri-apps/plugin-store` (an optional peer dependency) and the
 * matching Rust plugin registered in the Tauri app.
 */
export function createTauriStoreAdapter(filename: string): StorageAdapter {
    const store = new LazyStore(filename, { autoSave: true });
    return {
        get: (key) => store.get(key),
        set: (key, value) => store.set(key, value),
        delete: async (key) => {
            await store.delete(key);
        },
        keys: () => store.keys(),
    };
}
