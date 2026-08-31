/**
 * Deduplicates concurrent async work by key: callers arriving while a call
 * with the same key is in flight get that call's promise instead of starting
 * their own. Used so identical simultaneous GETs hit the network (and the
 * cache) once.
 */
export class SingleFlight {
    private inflight = new Map<string, Promise<unknown>>();

    run<T>(key: string, work: () => Promise<T>): Promise<T> {
        const existing = this.inflight.get(key);
        if (existing) return existing as Promise<T>;

        const promise = work().finally(() => {
            this.inflight.delete(key);
        });
        this.inflight.set(key, promise);
        return promise;
    }
}
