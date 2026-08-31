import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    ConnectivityMonitor,
    attachBrowserConnectivityHints,
    type ConnectivityStatus,
} from '../src/index.js';

beforeEach(() => {
    vi.useFakeTimers();
});

afterEach(() => {
    vi.useRealTimers();
});

describe('ConnectivityMonitor status', () => {
    it('assumes online before the first probe resolves', () => {
        const monitor = new ConnectivityMonitor({ probe: async () => false });
        expect(monitor.current).toBe('online');
        expect(monitor.isOffline).toBe(false);
    });

    it('goes offline when the first probe fails', async () => {
        const monitor = new ConnectivityMonitor({ probe: async () => false });
        monitor.start();
        await vi.advanceTimersByTimeAsync(0);
        expect(monitor.current).toBe('offline');
        expect(monitor.isOffline).toBe(true);
        monitor.stop();
    });

    it('treats a probe that throws as offline', async () => {
        const monitor = new ConnectivityMonitor({
            probe: async () => {
                throw new Error('DNS failure');
            },
        });
        monitor.start();
        await vi.advanceTimersByTimeAsync(0);
        expect(monitor.current).toBe('offline');
        monitor.stop();
    });

    it('start() is idempotent — a second call does not re-probe', async () => {
        const probe = vi.fn(async () => true);
        const monitor = new ConnectivityMonitor({ probe });
        monitor.start();
        monitor.start();
        await vi.advanceTimersByTimeAsync(0);
        expect(probe).toHaveBeenCalledTimes(1);
        monitor.stop();
    });
});

describe('ConnectivityMonitor subscribers', () => {
    it('notifies on change only, and not on a repeated status', async () => {
        let reachable = true;
        const monitor = new ConnectivityMonitor({ probe: async () => reachable });
        const seen: ConnectivityStatus[] = [];
        monitor.subscribe((status) => seen.push(status));

        monitor.start();
        await vi.advanceTimersByTimeAsync(0); // online → no change, no event
        reachable = false;
        await monitor.checkNow();
        await monitor.checkNow();
        reachable = true;
        await monitor.checkNow();

        expect(seen).toEqual(['offline', 'online']);
        monitor.stop();
    });

    it('calls back immediately with the current status when asked', () => {
        const monitor = new ConnectivityMonitor({ probe: async () => true });
        const listener = vi.fn();
        monitor.subscribe(listener, { immediate: true });
        expect(listener).toHaveBeenCalledWith('online');
    });

    it('stops notifying after unsubscribe', async () => {
        let reachable = true;
        const monitor = new ConnectivityMonitor({ probe: async () => reachable });
        const listener = vi.fn();
        const unsubscribe = monitor.subscribe(listener);

        unsubscribe();
        reachable = false;
        await monitor.checkNow();

        expect(listener).not.toHaveBeenCalled();
        monitor.stop();
    });

    it('notifies every subscriber', async () => {
        const monitor = new ConnectivityMonitor({ probe: async () => false });
        const first = vi.fn();
        const second = vi.fn();
        monitor.subscribe(first);
        monitor.subscribe(second);

        await monitor.checkNow();

        expect(first).toHaveBeenCalledWith('offline');
        expect(second).toHaveBeenCalledWith('offline');
        monitor.stop();
    });
});

describe('ConnectivityMonitor probing', () => {
    it('shares one in-flight probe between concurrent callers', async () => {
        const probe = vi.fn(
            () => new Promise<boolean>((resolve) => setTimeout(() => resolve(true), 100)),
        );
        const monitor = new ConnectivityMonitor({ probe });

        const results = Promise.all([monitor.checkNow(), monitor.checkNow(), monitor.checkNow()]);
        await vi.advanceTimersByTimeAsync(100);

        expect(await results).toEqual(['online', 'online', 'online']);
        expect(probe).toHaveBeenCalledTimes(1);
    });

    it('probes again once the previous probe has settled', async () => {
        const probe = vi.fn(async () => true);
        const monitor = new ConnectivityMonitor({ probe });
        await monitor.checkNow();
        await monitor.checkNow();
        expect(probe).toHaveBeenCalledTimes(2);
    });
});

describe('ConnectivityMonitor reports from real traffic', () => {
    it('reportSuccess flips online without probing', async () => {
        const probe = vi.fn(async () => false);
        const monitor = new ConnectivityMonitor({ probe });
        monitor.reportOffline();
        expect(monitor.current).toBe('offline');

        monitor.reportSuccess();

        expect(monitor.current).toBe('online');
        expect(probe).not.toHaveBeenCalled();
    });

    it('reportFailure only triggers a probe — one flaky endpoint cannot flip the app', async () => {
        const probe = vi.fn(async () => true);
        const monitor = new ConnectivityMonitor({ probe });

        monitor.reportFailure();
        await vi.advanceTimersByTimeAsync(0);

        expect(probe).toHaveBeenCalledTimes(1);
        expect(monitor.current).toBe('online');
    });

    it('reportOffline is trusted immediately', () => {
        const monitor = new ConnectivityMonitor({ probe: async () => true });
        monitor.reportOffline();
        expect(monitor.current).toBe('offline');
    });
});

describe('ConnectivityMonitor offline retry loop', () => {
    it('re-probes with exponential backoff capped at maxRetryMs', async () => {
        const probe = vi.fn(async () => false);
        const monitor = new ConnectivityMonitor({
            probe,
            initialRetryMs: 1_000,
            maxRetryMs: 4_000,
        });

        monitor.start();
        await vi.advanceTimersByTimeAsync(0);
        expect(probe).toHaveBeenCalledTimes(1);

        // 1s → 2s → 4s → 4s (capped).
        for (const [delay, expected] of [
            [1_000, 2],
            [2_000, 3],
            [4_000, 4],
            [4_000, 5],
        ]) {
            await vi.advanceTimersByTimeAsync(delay);
            expect(probe).toHaveBeenCalledTimes(expected);
        }

        monitor.stop();
    });

    it('never polls while online', async () => {
        const probe = vi.fn(async () => true);
        const monitor = new ConnectivityMonitor({ probe, initialRetryMs: 1_000 });
        monitor.start();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(probe).toHaveBeenCalledTimes(1);
        monitor.stop();
    });

    it('stops re-probing after recovery and resets the backoff', async () => {
        let reachable = false;
        const probe = vi.fn(async () => reachable);
        const monitor = new ConnectivityMonitor({ probe, initialRetryMs: 1_000, maxRetryMs: 8_000 });

        monitor.start();
        await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersByTimeAsync(1_000); // 2 probes, delay now 2s
        reachable = true;
        await vi.advanceTimersByTimeAsync(2_000); // 3rd probe → online
        expect(monitor.current).toBe('online');

        const afterRecovery = probe.mock.calls.length;
        await vi.advanceTimersByTimeAsync(60_000);
        expect(probe).toHaveBeenCalledTimes(afterRecovery); // no polling while online

        // Backoff restarted from initialRetryMs, not from where it left off.
        reachable = false;
        await monitor.checkNow();
        await vi.advanceTimersByTimeAsync(1_000);
        expect(probe.mock.calls.length).toBe(afterRecovery + 2);

        monitor.stop();
    });

    it('stop() cancels the retry loop', async () => {
        const probe = vi.fn(async () => false);
        const monitor = new ConnectivityMonitor({ probe, initialRetryMs: 1_000 });

        monitor.start();
        await vi.advanceTimersByTimeAsync(0);
        monitor.stop();
        await vi.advanceTimersByTimeAsync(60_000);

        expect(probe).toHaveBeenCalledTimes(1);
    });

    it('does not schedule retries before start()', async () => {
        const probe = vi.fn(async () => false);
        const monitor = new ConnectivityMonitor({ probe, initialRetryMs: 1_000 });

        monitor.reportOffline();
        await vi.advanceTimersByTimeAsync(60_000);

        expect(probe).not.toHaveBeenCalled();
    });
});

describe('attachBrowserConnectivityHints', () => {
    function stubWindow() {
        const handlers = new Map<string, Set<EventListener>>();
        (globalThis as { window?: unknown }).window = {
            addEventListener: (type: string, fn: EventListener) => {
                if (!handlers.has(type)) handlers.set(type, new Set());
                handlers.get(type)!.add(fn);
            },
            removeEventListener: (type: string, fn: EventListener) => {
                handlers.get(type)?.delete(fn);
            },
        };
        return {
            handlers,
            emit: (type: string) => {
                for (const fn of handlers.get(type) ?? []) fn(new Event(type));
            },
        };
    }

    afterEach(() => {
        delete (globalThis as { window?: unknown }).window;
    });

    it('trusts the offline event immediately and only probes on online', async () => {
        const { emit } = stubWindow();
        const probe = vi.fn(async () => true);
        const monitor = new ConnectivityMonitor({ probe });
        const detach = attachBrowserConnectivityHints(monitor);

        emit('offline');
        expect(monitor.current).toBe('offline');
        expect(probe).not.toHaveBeenCalled();

        emit('online');
        await vi.advanceTimersByTimeAsync(0);
        expect(probe).toHaveBeenCalledTimes(1);
        expect(monitor.current).toBe('online');

        detach();
        monitor.stop();
    });

    it('an online event with no real connectivity does not flip the app online', async () => {
        const { emit } = stubWindow();
        const monitor = new ConnectivityMonitor({ probe: async () => false });
        const detach = attachBrowserConnectivityHints(monitor);

        emit('online');
        await vi.advanceTimersByTimeAsync(0);

        expect(monitor.current).toBe('offline');
        detach();
        monitor.stop();
    });

    it('detach removes both listeners', () => {
        const { handlers } = stubWindow();
        const monitor = new ConnectivityMonitor({ probe: async () => true });

        const detach = attachBrowserConnectivityHints(monitor);
        expect(handlers.get('online')?.size).toBe(1);
        expect(handlers.get('offline')?.size).toBe(1);

        detach();
        expect(handlers.get('online')?.size).toBe(0);
        expect(handlers.get('offline')?.size).toBe(0);
    });

    it('is a no-op outside a browser context', () => {
        const monitor = new ConnectivityMonitor({ probe: async () => true });
        expect(() => attachBrowserConnectivityHints(monitor)()).not.toThrow();
    });
});
