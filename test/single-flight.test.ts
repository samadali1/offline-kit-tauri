import { describe, expect, it, vi } from 'vitest';
import { SingleFlight } from '../src/index.js';

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

describe('SingleFlight', () => {
    it('shares one execution between concurrent callers on the same key', async () => {
        const flight = new SingleFlight();
        const gate = deferred<string>();
        const work = vi.fn(() => gate.promise);

        const calls = [flight.run('k', work), flight.run('k', work), flight.run('k', work)];
        gate.resolve('value');

        expect(await Promise.all(calls)).toEqual(['value', 'value', 'value']);
        expect(work).toHaveBeenCalledTimes(1);
    });

    it('runs different keys independently', async () => {
        const flight = new SingleFlight();
        const work = vi.fn(async (value: number) => value);

        const [a, b] = await Promise.all([
            flight.run('a', () => work(1)),
            flight.run('b', () => work(2)),
        ]);

        expect([a, b]).toEqual([1, 2]);
        expect(work).toHaveBeenCalledTimes(2);
    });

    it('releases the key once settled so later calls run again', async () => {
        const flight = new SingleFlight();
        const work = vi.fn(async () => 'v');

        await flight.run('k', work);
        await flight.run('k', work);

        expect(work).toHaveBeenCalledTimes(2);
    });

    it('propagates a rejection to every caller and releases the key', async () => {
        const flight = new SingleFlight();
        const gate = deferred<string>();
        const failing = vi.fn(() => gate.promise);

        const first = flight.run('k', failing);
        const second = flight.run('k', failing);
        gate.reject(new Error('boom'));

        await expect(first).rejects.toThrow('boom');
        await expect(second).rejects.toThrow('boom');
        expect(failing).toHaveBeenCalledTimes(1);

        await expect(flight.run('k', async () => 'recovered')).resolves.toBe('recovered');
    });

    it('does not leak entries across many sequential runs', async () => {
        const flight = new SingleFlight();
        for (let i = 0; i < 50; i++) await flight.run(`k${i}`, async () => i);
        // The map is private; a fresh run on a used key proves it was cleared.
        const work = vi.fn(async () => 'again');
        expect(await flight.run('k0', work)).toBe('again');
        expect(work).toHaveBeenCalledTimes(1);
    });
});
