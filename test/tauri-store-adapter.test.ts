import { beforeEach, describe, expect, it, vi } from 'vitest';

// The adapter is the one Tauri-coupled module, so the plugin is mocked with a
// stand-in that mirrors LazyStore's contract — including delete() returning a
// boolean, which the adapter must not leak to StorageAdapter callers.
const constructed = vi.hoisted(() => [] as { filename: string; options: unknown }[]);

vi.mock('@tauri-apps/plugin-store', () => {
    class LazyStore {
        private entries = new Map<string, unknown>();

        constructor(filename: string, options?: unknown) {
            constructed.push({ filename, options });
        }

        async get(key: string): Promise<unknown> {
            return this.entries.get(key);
        }

        async set(key: string, value: unknown): Promise<void> {
            this.entries.set(key, value);
        }

        async delete(key: string): Promise<boolean> {
            return this.entries.delete(key);
        }

        async keys(): Promise<string[]> {
            return [...this.entries.keys()];
        }
    }
    return { LazyStore };
});

const { createTauriStoreAdapter } = await import('../src/tauri-store-adapter.js');
const { ResponseCache } = await import('../src/index.js');

beforeEach(() => {
    constructed.length = 0;
});

describe('createTauriStoreAdapter', () => {
    it('opens the named store lazily with auto-save enabled', () => {
        createTauriStoreAdapter('offline-cache.json');
        expect(constructed).toEqual([{ filename: 'offline-cache.json', options: { autoSave: true } }]);
    });

    it('round-trips values through the store', async () => {
        const adapter = createTauriStoreAdapter('cache.json');

        expect(await adapter.get('missing')).toBeUndefined();
        await adapter.set('user:1::https://api/x', { n: 1 });
        expect(await adapter.get('user:1::https://api/x')).toEqual({ n: 1 });
        expect(await adapter.keys()).toEqual(['user:1::https://api/x']);
    });

    it('resolves delete to void rather than the plugin\'s boolean', async () => {
        const adapter = createTauriStoreAdapter('cache.json');
        await adapter.set('k', 1);

        expect(await adapter.delete('k')).toBeUndefined();
        expect(await adapter.delete('already-gone')).toBeUndefined();
        expect(await adapter.get('k')).toBeUndefined();
    });

    it('backs a ResponseCache end to end', async () => {
        const cache = new ResponseCache(createTauriStoreAdapter('cache.json'), { version: 1 });
        await cache.set('u:1|w:none', 'https://api/sessions', [{ id: 's1' }]);
        expect(await cache.get('u:1|w:none', 'https://api/sessions')).toEqual({
            hit: true,
            payload: [{ id: 's1' }],
        });
    });

    it('gives each call its own store file', () => {
        createTauriStoreAdapter('a.json');
        createTauriStoreAdapter('b.json');
        expect(constructed.map((c) => c.filename)).toEqual(['a.json', 'b.json']);
    });
});
