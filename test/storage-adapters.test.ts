import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    LocalStorageAdapter,
    MemoryStorageAdapter,
    ResponseCache,
    isLocalStorageAvailable,
} from '../src/index.js';

/** Minimal in-process Storage stand-in with the real iteration semantics. */
function createStorageStub() {
    const map = new Map<string, string>();
    const storage: Storage = {
        get length() {
            return map.size;
        },
        key: (index: number) => [...map.keys()][index] ?? null,
        getItem: (key: string) => map.get(key) ?? null,
        setItem: (key: string, value: string) => {
            map.set(key, value);
        },
        removeItem: (key: string) => {
            map.delete(key);
        },
        clear: () => map.clear(),
    };
    return { map, storage };
}

function installLocalStorage() {
    const stub = createStorageStub();
    (globalThis as { localStorage?: Storage }).localStorage = stub.storage;
    return stub;
}

afterEach(() => {
    delete (globalThis as { localStorage?: Storage }).localStorage;
});

describe('MemoryStorageAdapter', () => {
    it('round-trips, lists and deletes keys', async () => {
        const adapter = new MemoryStorageAdapter();
        expect(await adapter.get('missing')).toBeUndefined();

        await adapter.set('a', { n: 1 });
        await adapter.set('b', 'two');
        expect(await adapter.get('a')).toEqual({ n: 1 });
        expect((await adapter.keys()).sort()).toEqual(['a', 'b']);

        await adapter.delete('a');
        expect(await adapter.get('a')).toBeUndefined();
        expect(await adapter.keys()).toEqual(['b']);
    });

    it('keeps instances isolated from one another', async () => {
        const first = new MemoryStorageAdapter();
        const second = new MemoryStorageAdapter();
        await first.set('k', 1);
        expect(await second.get('k')).toBeUndefined();
    });

    it('stores values by reference without serializing', async () => {
        const adapter = new MemoryStorageAdapter();
        const value = { nested: { fn: () => 1 } };
        await adapter.set('k', value);
        expect(await adapter.get('k')).toBe(value);
    });
});

describe('LocalStorageAdapter', () => {
    it('round-trips values and lists only its own prefixed keys', async () => {
        const { map } = installLocalStorage();
        map.set('unrelated-app-key', 'x');
        const adapter = new LocalStorageAdapter();

        await adapter.set('user:1::https://api/x?page=2', { n: 1 });
        expect(await adapter.get('user:1::https://api/x?page=2')).toEqual({ n: 1 });
        expect(await adapter.keys()).toEqual(['user:1::https://api/x?page=2']);

        await adapter.delete('user:1::https://api/x?page=2');
        expect(await adapter.get('user:1::https://api/x?page=2')).toBeUndefined();
        expect(map.has('unrelated-app-key')).toBe(true);
    });

    it('namespaces keys with the default prefix', async () => {
        const { map } = installLocalStorage();
        await new LocalStorageAdapter().set('k', 1);
        expect(map.has('offline-kit-tauri:k')).toBe(true);
    });

    it('honors a custom prefix', async () => {
        const { map } = installLocalStorage();
        const adapter = new LocalStorageAdapter({ prefix: 'app-cache:' });
        await adapter.set('k', 1);
        expect(map.has('app-cache:k')).toBe(true);
        expect(await adapter.keys()).toEqual(['k']);
    });

    it('writes through an injected Storage (e.g. sessionStorage)', async () => {
        const { map, storage } = createStorageStub();
        const adapter = new LocalStorageAdapter({ storage });
        await adapter.set('k', { n: 2 });
        expect(map.has('offline-kit-tauri:k')).toBe(true);
        expect(await adapter.get('k')).toEqual({ n: 2 });
    });

    it('reads corrupt JSON as a miss instead of throwing', async () => {
        const { map } = installLocalStorage();
        map.set('offline-kit-tauri:bad', '{not json');
        expect(await new LocalStorageAdapter().get('bad')).toBeUndefined();
    });

    it('rejects when localStorage is unavailable', async () => {
        const adapter = new LocalStorageAdapter();
        await expect(adapter.get('k')).rejects.toThrow(/localStorage is not available/);
    });

    it('resolves storage lazily, so construction is SSR-safe', async () => {
        const adapter = new LocalStorageAdapter(); // no localStorage present yet
        installLocalStorage();
        await adapter.set('k', 1);
        expect(await adapter.get('k')).toBe(1);
    });

    it('sheds its own entries and retries once when a write hits the quota', async () => {
        const { map, storage } = createStorageStub();
        let full = true;
        storage.setItem = (key: string, value: string) => {
            if (full && map.size >= 10) throw new DOMException('quota', 'QuotaExceededError');
            map.set(key, value);
        };
        const adapter = new LocalStorageAdapter({ storage });
        for (let i = 0; i < 10; i++) map.set(`offline-kit-tauri:e${i}`, '1');
        full = true;

        await adapter.set('fresh', { n: 1 });

        expect(await adapter.get('fresh')).toEqual({ n: 1 });
        // A batch of 8 older entries was dropped to make room for the write.
        expect(map.size).toBe(3);
        expect(map.has('offline-kit-tauri:e0')).toBe(false);
        expect(map.has('offline-kit-tauri:e9')).toBe(true);
    });

    it('never sheds keys outside its own prefix', async () => {
        const { map, storage } = createStorageStub();
        map.set('auth-token', 'secret');
        for (let i = 0; i < 10; i++) map.set(`offline-kit-tauri:e${i}`, '1');
        storage.setItem = (key: string, value: string) => {
            if (map.size >= 11) throw new DOMException('quota', 'QuotaExceededError');
            map.set(key, value);
        };

        await new LocalStorageAdapter({ storage }).set('fresh', 1);

        expect(map.get('auth-token')).toBe('secret');
    });

    it('recognizes a quota failure reported as a plain Error', async () => {
        const { map, storage } = createStorageStub();
        for (let i = 0; i < 10; i++) map.set(`offline-kit-tauri:e${i}`, '1');
        storage.setItem = (key: string, value: string) => {
            if (map.size >= 11) throw new Error('QuotaExceededError: storage is full');
            map.set(key, value);
        };

        await expect(new LocalStorageAdapter({ storage }).set('fresh', 1)).resolves.toBeUndefined();
        expect(map.has('offline-kit-tauri:fresh')).toBe(true);
    });

    it('rethrows non-quota write failures', async () => {
        const { storage } = createStorageStub();
        storage.setItem = () => {
            throw new Error('security error');
        };
        await expect(new LocalStorageAdapter({ storage }).set('k', 1)).rejects.toThrow('security error');
    });

    it('lets the cache degrade a persistent write failure to onError', async () => {
        const { storage } = createStorageStub();
        storage.setItem = () => {
            throw new DOMException('quota', 'QuotaExceededError');
        };
        const onError = vi.fn();
        const cache = new ResponseCache(new LocalStorageAdapter({ storage }), { version: 1, onError });

        await cache.set('scope', 'https://api/x', { n: 1 }); // must not throw

        expect(onError).toHaveBeenCalledWith('set', expect.anything());
    });

    it('survives a full round-trip through ResponseCache', async () => {
        installLocalStorage();
        const cache = new ResponseCache(new LocalStorageAdapter(), { version: 1 });
        await cache.set('user:1', 'https://api/sessions', [{ id: 's1' }]);
        expect(await cache.get('user:1', 'https://api/sessions')).toEqual({
            hit: true,
            payload: [{ id: 's1' }],
        });
    });
});

describe('isLocalStorageAvailable', () => {
    it('is false when localStorage is absent', () => {
        expect(isLocalStorageAvailable()).toBe(false);
    });

    it('is true when a write succeeds, and leaves no probe key behind', () => {
        const { map } = installLocalStorage();
        expect(isLocalStorageAvailable()).toBe(true);
        expect(map.size).toBe(0);
    });

    it('is false when access throws (private mode, blocked storage)', () => {
        const { storage } = createStorageStub();
        storage.setItem = () => {
            throw new DOMException('denied', 'SecurityError');
        };
        (globalThis as { localStorage?: Storage }).localStorage = storage;
        expect(isLocalStorageAvailable()).toBe(false);
    });
});
