import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    ConnectivityMonitor,
    MemoryStorageAdapter,
    RequestError,
    ResponseCache,
    SingleFlight,
    getWithCache,
    isRequestError,
} from '../src/index.js';

interface Harness {
    cache: ResponseCache;
    connectivity: ConnectivityMonitor;
    dedupe: SingleFlight;
}

function harness(): Harness {
    return {
        cache: new ResponseCache(new MemoryStorageAdapter(), { version: 1 }),
        connectivity: new ConnectivityMonitor({ probe: async () => true }),
        dedupe: new SingleFlight(),
    };
}

function get<T>(h: Harness, url: string, fetcher: () => Promise<T>, extra: { scope?: string; ttlMs?: number | null } = {}) {
    return getWithCache<T>({
        ...h,
        scope: extra.scope ?? 'user:1',
        url,
        ttlMs: extra.ttlMs,
        fetcher,
    });
}

describe('getWithCache while online', () => {
    it('fetches, returns and caches the payload', async () => {
        const h = harness();
        const payload = { items: [1, 2, 3] };

        expect(await get(h, 'https://api/list', async () => payload)).toBe(payload);
        expect(await h.cache.get('user:1', 'https://api/list')).toEqual({ hit: true, payload });
    });

    it('is network-first: a cached copy never short-circuits a live fetch', async () => {
        const h = harness();
        await h.cache.set('user:1', 'https://api/list', 'stale');
        const fetcher = vi.fn(async () => 'fresh');

        expect(await get(h, 'https://api/list', fetcher)).toBe('fresh');
        expect(fetcher).toHaveBeenCalledTimes(1);
        expect((await h.cache.get('user:1', 'https://api/list')).payload).toBe('fresh');
    });

    it('falls back to the cached copy on a transport failure', async () => {
        const h = harness();
        await h.cache.set('user:1', 'https://api/list', 'saved');

        const result = await get(h, 'https://api/list', async () => {
            throw new RequestError('network', 'connection reset');
        });

        expect(result).toBe('saved');
    });

    it.each(['network', 'timeout', 'offline'] as const)('falls back on a %s failure', async (kind) => {
        const h = harness();
        await h.cache.set('user:1', 'https://api/x', 'saved');
        expect(
            await get(h, 'https://api/x', async () => {
                throw new RequestError(kind, kind);
            }),
        ).toBe('saved');
    });

    it('rethrows a transport failure when nothing is cached', async () => {
        const h = harness();
        await expect(
            get(h, 'https://api/list', async () => {
                throw new RequestError('network', 'connection reset');
            }),
        ).rejects.toMatchObject({ kind: 'network' });
    });

    it('never serves cache for an HTTP error — a 5xx is a real answer', async () => {
        const h = harness();
        await h.cache.set('user:1', 'https://api/list', 'saved');

        await expect(
            get(h, 'https://api/list', async () => {
                throw new RequestError('server', 'boom', { status: 503 });
            }),
        ).rejects.toMatchObject({ kind: 'server', status: 503 });
    });

    it('never serves cache for a 401 — a dead session must surface', async () => {
        const h = harness();
        await h.cache.set('user:1', 'https://api/me', 'saved');

        await expect(
            get(h, 'https://api/me', async () => {
                throw new RequestError('unauthorized', 'expired', { status: 401 });
            }),
        ).rejects.toMatchObject({ kind: 'unauthorized' });
    });

    it('rethrows non-RequestError failures untouched', async () => {
        const h = harness();
        await h.cache.set('user:1', 'https://api/list', 'saved');
        const bug = new TypeError('payload.map is not a function');

        await expect(get(h, 'https://api/list', async () => Promise.reject(bug))).rejects.toBe(bug);
    });

    it('does not cache a failed fetch', async () => {
        const h = harness();
        await expect(
            get(h, 'https://api/x', async () => {
                throw new RequestError('server', 'boom', { status: 500 });
            }),
        ).rejects.toThrow();
        expect((await h.cache.get('user:1', 'https://api/x')).hit).toBe(false);
    });
});

describe('getWithCache while offline', () => {
    it('serves the cached copy without touching the network', async () => {
        const h = harness();
        h.connectivity.reportOffline();
        await h.cache.set('user:1', 'https://api/list', 'saved');
        const fetcher = vi.fn(async () => 'fresh');

        expect(await get(h, 'https://api/list', fetcher)).toBe('saved');
        expect(fetcher).not.toHaveBeenCalled();
    });

    it('fails with a cache-miss when the data was never cached', async () => {
        const h = harness();
        h.connectivity.reportOffline();
        const fetcher = vi.fn(async () => 'fresh');

        const error = await get(h, 'https://api/list', fetcher).catch((e) => e);

        expect(isRequestError(error) && error.kind).toBe('cache-miss');
        expect(fetcher).not.toHaveBeenCalled();
    });

    it('treats an expired entry as a miss rather than serving stale data forever', async () => {
        vi.useFakeTimers();
        try {
            const h = harness();
            await h.cache.set('user:1', 'https://api/list', 'saved', 1_000);
            h.connectivity.reportOffline();
            vi.advanceTimersByTime(2_000);

            await expect(get(h, 'https://api/list', async () => 'fresh')).rejects.toMatchObject({
                kind: 'cache-miss',
            });
        } finally {
            vi.useRealTimers();
        }
    });
});

describe('getWithCache deduplication and scoping', () => {
    it('collapses identical concurrent calls into one fetch', async () => {
        const h = harness();
        let resolveFetch!: (value: string) => void;
        const fetcher = vi.fn(() => new Promise<string>((resolve) => (resolveFetch = resolve)));

        const calls = [
            get(h, 'https://api/list', fetcher),
            get(h, 'https://api/list', fetcher),
            get(h, 'https://api/list', fetcher),
        ];
        resolveFetch('value');

        expect(await Promise.all(calls)).toEqual(['value', 'value', 'value']);
        expect(fetcher).toHaveBeenCalledTimes(1);
    });

    it('does not collapse the same URL across different scopes', async () => {
        const h = harness();
        const fetcher = vi.fn(async () => 'v');

        await Promise.all([
            get(h, 'https://api/me', fetcher, { scope: 'user:1' }),
            get(h, 'https://api/me', fetcher, { scope: 'user:2' }),
        ]);

        expect(fetcher).toHaveBeenCalledTimes(2);
    });

    it('caches per scope, so one account cannot read another\'s data', async () => {
        const h = harness();
        await get(h, 'https://api/me', async () => 'one', { scope: 'user:1' });
        h.connectivity.reportOffline();

        await expect(
            get(h, 'https://api/me', async () => 'two', { scope: 'user:2' }),
        ).rejects.toMatchObject({ kind: 'cache-miss' });
    });

    it('passes ttlMs through to the cache entry', async () => {
        vi.useFakeTimers();
        try {
            const h = harness();
            await get(h, 'https://api/list', async () => 'v', { ttlMs: 1_000 });
            vi.advanceTimersByTime(1_500);
            expect((await h.cache.get('user:1', 'https://api/list')).hit).toBe(false);
        } finally {
            vi.useRealTimers();
        }
    });

    it('accepts ttlMs null for an entry that never expires', async () => {
        vi.useFakeTimers();
        try {
            const h = harness();
            await get(h, 'https://api/config', async () => 'v', { ttlMs: null });
            vi.advanceTimersByTime(90 * 24 * 60 * 60 * 1000);
            expect((await h.cache.get('user:1', 'https://api/config')).hit).toBe(true);
        } finally {
            vi.useRealTimers();
        }
    });
});
