export type ConnectivityStatus = 'online' | 'offline';

export interface ConnectivityMonitorOptions {
    /**
     * Resolves true when the backend is reachable. The probe defines what
     * "online" means — typically one cheap request to the API origin, where any
     * HTTP response (error statuses included) counts as reachable.
     */
    probe: () => Promise<boolean>;
    /** First re-probe delay after going offline. Default 3s. */
    initialRetryMs?: number;
    /** Re-probe delay ceiling while offline. Default 30s. */
    maxRetryMs?: number;
}

/**
 * Event-driven reachability state. Never polls while online: real request
 * traffic keeps the state honest via reportSuccess/reportFailure, and hints
 * (browser online/offline events, a realtime socket dropping) trigger explicit
 * probes. Only while offline does it re-probe on its own, backing off from
 * `initialRetryMs` to `maxRetryMs`, so recovery is noticed promptly without
 * hammering a network that is down.
 */
export class ConnectivityMonitor {
    private status: ConnectivityStatus = 'online';
    private listeners = new Set<(status: ConnectivityStatus) => void>();
    private probing: Promise<ConnectivityStatus> | null = null;
    private retryTimer: ReturnType<typeof setTimeout> | null = null;
    private retryDelayMs: number;
    private running = false;

    private readonly probe: () => Promise<boolean>;
    private readonly initialRetryMs: number;
    private readonly maxRetryMs: number;

    constructor(options: ConnectivityMonitorOptions) {
        this.probe = options.probe;
        this.initialRetryMs = options.initialRetryMs ?? 3_000;
        this.maxRetryMs = options.maxRetryMs ?? 30_000;
        this.retryDelayMs = this.initialRetryMs;
    }

    get current(): ConnectivityStatus {
        return this.status;
    }

    get isOffline(): boolean {
        return this.status === 'offline';
    }

    /** Begin monitoring with one immediate probe. Idempotent. */
    start(): void {
        if (this.running) return;
        this.running = true;
        void this.checkNow();
    }

    /** Stop re-probing. In-flight probe results are still applied. */
    stop(): void {
        this.running = false;
        this.cancelRetry();
    }

    /**
     * Notified on every status *change*. Pass `{ immediate: true }` to also be
     * called right away with the current status — handy for mirroring into UI
     * state in one line. Reaction handlers (refetch on reconnect, etc.) should
     * leave it off so they don't run at startup. Returns an unsubscribe function.
     */
    subscribe(
        listener: (status: ConnectivityStatus) => void,
        options: { immediate?: boolean } = {},
    ): () => void {
        this.listeners.add(listener);
        if (options.immediate) listener(this.status);
        return () => this.listeners.delete(listener);
    }

    /** Probe immediately. Concurrent callers share one in-flight probe. */
    checkNow(): Promise<ConnectivityStatus> {
        if (this.probing) return this.probing;
        this.probing = this.runProbe().finally(() => {
            this.probing = null;
        });
        return this.probing;
    }

    /** A real request got an HTTP response — proof of reachability for free. */
    reportSuccess(): void {
        this.setStatus('online');
    }

    /**
     * A real request failed at the transport level. One failure is a hint, not
     * a verdict — the probe decides, so a single flaky endpoint can't flip the
     * whole app offline.
     */
    reportFailure(): void {
        void this.checkNow();
    }

    /**
     * A trusted external signal says the device just lost its network (e.g.
     * the browser's `offline` event, which unlike its `online` counterpart is
     * rarely wrong). Flips state immediately; the offline retry loop takes it
     * from there.
     */
    reportOffline(): void {
        this.setStatus('offline');
    }

    private async runProbe(): Promise<ConnectivityStatus> {
        const reachable = await this.probe().catch(() => false);
        this.setStatus(reachable ? 'online' : 'offline');
        return this.status;
    }

    private setStatus(next: ConnectivityStatus): void {
        if (next === 'online') {
            this.cancelRetry();
            this.retryDelayMs = this.initialRetryMs;
        } else {
            this.scheduleRetry();
        }
        if (next === this.status) return;
        this.status = next;
        for (const listener of this.listeners) listener(next);
    }

    private scheduleRetry(): void {
        if (!this.running || this.retryTimer !== null) return;
        this.retryTimer = setTimeout(() => {
            this.retryTimer = null;
            this.retryDelayMs = Math.min(this.retryDelayMs * 2, this.maxRetryMs);
            void this.checkNow();
        }, this.retryDelayMs);
    }

    private cancelRetry(): void {
        if (this.retryTimer !== null) {
            clearTimeout(this.retryTimer);
            this.retryTimer = null;
        }
    }
}

/**
 * Wire the browser's connectivity events into a monitor as *hints*:
 * `navigator.onLine` routinely reports an interface as online with no internet
 * behind it (especially in webviews), so `online` only triggers a probe, while
 * `offline` — which fires when the interface actually drops — is trusted
 * directly. Returns a detach function; no-op outside a browser context.
 */
export function attachBrowserConnectivityHints(monitor: ConnectivityMonitor): () => void {
    if (typeof window === 'undefined') return () => {};
    const onOnline = () => void monitor.checkNow();
    const onOffline = () => monitor.reportOffline();
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
        window.removeEventListener('online', onOnline);
        window.removeEventListener('offline', onOffline);
    };
}
