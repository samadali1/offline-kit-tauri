import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryStorageAdapter, ResponseCache, type StorageAdapter } from '../src/index.js';

const HOUR = 60 * 60 * 1000;

/** A storage whose operations can be made to fail on demand. */
function brokenStorage(failing: Partial<Record<keyof StorageAdapter, boolean>>): StorageAdapter {
    const inner = new MemoryStorageAdapter();
    return {
        get: (key) => (failing.get ? Promise.reject(new Error('get failed')) : inner.get(key)),
        set: (key, value) => (failing.set ? Promise.reject(new Error('set failed')) : inner.set(key, value)),
        delete: (key) => (failing.delete ? Promise.reject(new Error('delete failed')) : inner.delete(key)),
        keys: () => (failing.keys ? Promise.reject(new Error('keys failed')) : inner.keys()),
    };
}

beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
});

afterEach(() => {
    vi.useRealTimers();
});

describe('ResponseCache get/set', () => {
    it('misses for a URL that was never stored', async () => {
        const cache = new ResponseCache(new MemoryStorageAdapter(), { version: 1 });
        expect(await cache.get('scope', 'https://api/x')).toEqual({ hit: false });
    });

    it('returns a stored payload', async () => {
        const cache = new ResponseCache(new MemoryStorageAdapter(), { version: 1 });
        await cache.set('scope', 'https://api/x', { items: [1, 2] });
        expect(await cache.get('scope', 'https://api/x')).toEqual({ hit: true, payload: { items: [1, 2] } });
    });

    it('keeps scopes isolated so one account never answers for another', async () => {
        const cache = new ResponseCache(new MemoryStorageAdapter(), { version: 1 });
        await cache.set('user:1', 'https://api/me', { name: 'a' });
        expect(await cache.get('user:2', 'https://api/me')).toEqual({ hit: false });
    });

    it('keys on the full URL including the query string', async () => {
        const cache = new ResponseCache(new MemoryStorageAdapter(), { version: 1 });
        await cache.set('s', 'https://api/list?page=1', ['a']);
        expect(await cache.get('s', 'https://api/list?page=2')).toEqual({ hit: false });
        expect(await cache.get('s', 'https://api/list?page=1')).toEqual({ hit: true, payload: ['a'] });
    });

    it('stores falsy and null payloads as real hits', async () => {
        const cache = new ResponseCache(new MemoryStorageAdapter(), { version: 1 });
        await cache.set('s', 'https://api/null', null);
        expect(await cache.get('s', 'https://api/null')).toEqual({ hit: true, payload: null });
    });
});

describe('ResponseCache TTL', () => {
    it('serves an entry inside the default 24h TTL and drops it after', async () => {
        const cache = new ResponseCache(new MemoryStorageAdapter(), { version: 1 });
        await cache.set('s', 'https://api/x', 'v');

        vi.advanceTimersByTime(23 * HOUR);
        expect((await cache.get('s', 'https://api/x')).hit).toBe(true);

        vi.advanceTimersByTime(2 * HOUR);
        expect((await cache.get('s', 'https://api/x')).hit).toBe(false);
    });

    it('honors a per-entry TTL over the default', async () => {
        const cache = new ResponseCache(new MemoryStorageAdapter(), { version: 1 });
        await cache.set('s', 'https://api/x', 'v', 60_000);

        vi.advanceTimersByTime(59_000);
        expect((await cache.get('s', 'https://api/x')).hit).toBe(true);

        vi.advanceTimersByTime(2_000);
        expect((await cache.get('s', 'https://api/x')).hit).toBe(false);
    });

    it('honors a configured defaultTtlMs', async () => {
        const cache = new ResponseCache(new MemoryStorageAdapter(), { version: 1, defaultTtlMs: 5_000 });
        await cache.set('s', 'https://api/x', 'v');
        vi.advanceTimersByTime(6_000);
        expect((await cache.get('s', 'https://api/x')).hit).toBe(false);
    });

    it('never expires an entry stored with ttlMs null', async () => {
        const cache = new ResponseCache(new MemoryStorageAdapter(), { version: 1 });
        await cache.set('s', 'https://api/x', 'v', null);
        vi.advanceTimersByTime(365 * 24 * HOUR);
        expect((await cache.get('s', 'https://api/x')).hit).toBe(true);
    });

    it('treats the TTL boundary as expired', async () => {
        const cache = new ResponseCache(new MemoryStorageAdapter(), { version: 1 });
        await cache.set('s', 'https://api/x', 'v', 1_000);
        vi.advanceTimersByTime(1_000);
        expect((await cache.get('s', 'https://api/x')).hit).toBe(false);
    });
});

describe('ResponseCache versioning', () => {
    it('reads entries written under another version as absent', async () => {
        const storage = new MemoryStorageAdapter();
        await new ResponseCache(storage, { version: 1 }).set('s', 'https://api/x', 'old');
        expect(await new ResponseCache(storage, { version: 2 }).get('s', 'https://api/x')).toEqual({ hit: false });
    });

    it('ignores unrecognizable stored values', async () => {
        const storage = new MemoryStorageAdapter();
        await storage.set('s::https://api/x', 'not-an-entry');
        const cache = new ResponseCache(storage, { version: 1 });
        expect(await cache.get('s', 'https://api/x')).toEqual({ hit: false });
    });
});

describe('ResponseCache invalidation', () => {
    it('drops entries matching a URL prefix within one scope only', async () => {
        const cache = new ResponseCache(new MemoryStorageAdapter(), { version: 1 });
        await cache.set('user:1', 'https://api/sessions?page=1', 'a');
        await cache.set('user:1', 'https://api/sessions?page=2', 'b');
        await cache.set('user:1', 'https://api/profile', 'c');
        await cache.set('user:2', 'https://api/sessions?page=1', 'd');

        await cache.invalidatePrefix('user:1', 'https://api/sessions');

        expect((await cache.get('user:1', 'https://api/sessions?page=1')).hit).toBe(false);
        expect((await cache.get('user:1', 'https://api/sessions?page=2')).hit).toBe(false);
        expect((await cache.get('user:1', 'https://api/profile')).hit).toBe(true);
        expect((await cache.get('user:2', 'https://api/sessions?page=1')).hit).toBe(true);
    });

    it('clears every entry under a scope prefix (logout, account switch)', async () => {
        const cache = new ResponseCache(new MemoryStorageAdapter(), { version: 1 });
        await cache.set('u:1|w:a', 'https://api/x', 'a');
        await cache.set('u:1|w:b', 'https://api/x', 'b');
        await cache.set('u:2|w:a', 'https://api/x', 'c');

        await cache.clearScope('u:1');

        expect((await cache.get('u:1|w:a', 'https://api/x')).hit).toBe(false);
        expect((await cache.get('u:1|w:b', 'https://api/x')).hit).toBe(false);
        expect((await cache.get('u:2|w:a', 'https://api/x')).hit).toBe(true);
    });
});

describe('ResponseCache prune', () => {
    it('sweeps expired and foreign-version entries, keeping the rest', async () => {
        const storage = new MemoryStorageAdapter();
        await new ResponseCache(storage, { version: 0 }).set('s', 'https://api/foreign', 'x');
        const cache = new ResponseCache(storage, { version: 1 });
        await cache.set('s', 'https://api/short', 'x', 1_000);
        await cache.set('s', 'https://api/long', 'x', HOUR);
        await storage.set('s::https://api/garbage', { junk: true });

        vi.advanceTimersByTime(2_000);
        await cache.prune();

        expect((await storage.keys()).sort()).toEqual(['s::https://api/long']);
    });
});

describe('ResponseCache LRU eviction', () => {
    it('evicts the least recently used entries past maxEntries', async () => {
        const storage = new MemoryStorageAdapter();
        const cache = new ResponseCache(storage, { version: 1, maxEntries: 4 });

        for (const n of [1, 2, 3, 4]) {
            await cache.set('s', `https://api/${n}`, n);
            vi.advanceTimersByTime(1_000);
        }
        // Touch #1 so #2 becomes the coldest entry.
        await cache.get('s', 'https://api/1');
        vi.advanceTimersByTime(1_000);

        await cache.set('s', 'https://api/5', 5);

        expect((await cache.get('s', 'https://api/2')).hit).toBe(false);
        for (const n of [1, 3, 4, 5]) {
            expect((await cache.get('s', `https://api/${n}`)).hit).toBe(true);
        }
    });

    it('evicts unreadable entries before real data', async () => {
        const storage = new MemoryStorageAdapter();
        await storage.set('s::https://api/garbage', 'junk');
        const cache = new ResponseCache(storage, { version: 1, maxEntries: 2 });
        await cache.set('s', 'https://api/a', 'a');
        vi.advanceTimersByTime(1_000);

        await cache.set('s', 'https://api/b', 'b');

        expect(await storage.get('s::https://api/garbage')).toBeUndefined();
        expect((await cache.get('s', 'https://api/a')).hit).toBe(true);
        expect((await cache.get('s', 'https://api/b')).hit).toBe(true);
    });

    it('does not evict while at the cap', async () => {
        const storage = new MemoryStorageAdapter();
        const cache = new ResponseCache(storage, { version: 1, maxEntries: 3 });
        for (const n of [1, 2, 3]) await cache.set('s', `https://api/${n}`, n);
        expect((await storage.keys()).length).toBe(3);
    });
});

describe('ResponseCache failure handling', () => {
    it('degrades a failing read to a miss and reports it', async () => {
        const onError = vi.fn();
        const cache = new ResponseCache(brokenStorage({ get: true }), { version: 1, onError });
        expect(await cache.get('s', 'https://api/x')).toEqual({ hit: false });
        expect(onError).toHaveBeenCalledWith('get', expect.any(Error));
    });

    it('swallows a failing write so live requests still succeed', async () => {
        const onError = vi.fn();
        const cache = new ResponseCache(brokenStorage({ set: true }), { version: 1, onError });
        await expect(cache.set('s', 'https://api/x', 'v')).resolves.toBeUndefined();
        expect(onError).toHaveBeenCalledWith('set', expect.any(Error));
    });

    it('reports failures from invalidatePrefix, clearScope and prune without throwing', async () => {
        const onError = vi.fn();
        const cache = new ResponseCache(brokenStorage({ keys: true }), { version: 1, onError });

        await cache.invalidatePrefix('s', 'https://api/');
        await cache.clearScope('s');
        await cache.prune();

        expect(onError.mock.calls.map(([op]) => op)).toEqual(['invalidatePrefix', 'clearScope', 'prune']);
    });

    it('still returns a hit when refreshing the LRU stamp fails', async () => {
        const inner = new MemoryStorageAdapter();
        const onError = vi.fn();
        let writes = 0;
        const storage: StorageAdapter = {
            get: (key) => inner.get(key),
            set: (key, value) => (++writes > 1 ? Promise.reject(new Error('touch failed')) : inner.set(key, value)),
            delete: (key) => inner.delete(key),
            keys: () => inner.keys(),
        };
        const cache = new ResponseCache(storage, { version: 1, onError });
        await cache.set('s', 'https://api/x', 'v');

        expect(await cache.get('s', 'https://api/x')).toEqual({ hit: true, payload: 'v' });
        await vi.waitFor(() => expect(onError).toHaveBeenCalledWith('touch', expect.any(Error)));
    });

    it('works without an onError callback', async () => {
        const cache = new ResponseCache(brokenStorage({ get: true, set: true }), { version: 1 });
        await expect(cache.set('s', 'https://api/x', 'v')).resolves.toBeUndefined();
        expect(await cache.get('s', 'https://api/x')).toEqual({ hit: false });
    });
});
