import { describe, expect, it } from 'vitest';
import {
    RequestError,
    isRequestError,
    isTransportKind,
    isUnavailableKind,
    kindFromStatus,
    type RequestErrorKind,
} from '../src/index.js';

describe('kindFromStatus', () => {
    it.each([
        [401, 'unauthorized'],
        [403, 'forbidden'],
        [400, 'validation'],
        [422, 'validation'],
        [404, 'http'],
        [409, 'http'],
        [500, 'server'],
        [503, 'server'],
        [200, 'unknown'],
    ] as [number, RequestErrorKind][])('maps %i to %s', (status, kind) => {
        expect(kindFromStatus(status)).toBe(kind);
    });
});

describe('kind predicates', () => {
    it('treats only response-less failures as transport kinds', () => {
        expect(['offline', 'network', 'timeout'].every((k) => isTransportKind(k as RequestErrorKind))).toBe(true);
        expect(['cache-miss', 'unauthorized', 'server', 'http', 'validation', 'forbidden', 'unknown']
            .some((k) => isTransportKind(k as RequestErrorKind))).toBe(false);
    });

    it('counts an offline cache miss as unavailable but not as transport', () => {
        expect(isUnavailableKind('cache-miss')).toBe(true);
        expect(isTransportKind('cache-miss')).toBe(false);
    });

    it('does not mark a reachable-but-failing backend as unavailable', () => {
        expect(isUnavailableKind('server')).toBe(false);
        expect(isUnavailableKind('unauthorized')).toBe(false);
    });
});

describe('RequestError', () => {
    it('defaults status to 0 and body to null', () => {
        const error = new RequestError('network', 'boom');
        expect(error).toBeInstanceOf(Error);
        expect(error.name).toBe('RequestError');
        expect(error.status).toBe(0);
        expect(error.body).toBeNull();
    });

    it('carries status, body and cause', () => {
        const cause = new Error('root');
        const error = new RequestError('validation', 'bad input', {
            status: 422,
            body: { errors: ['name'] },
            cause,
        });
        expect(error.status).toBe(422);
        expect(error.body).toEqual({ errors: ['name'] });
        expect(error.cause).toBe(cause);
    });

    it('exposes offline and cache-miss factories with default messages', () => {
        expect(RequestError.offline().kind).toBe('offline');
        expect(RequestError.offline().message).toMatch(/offline/i);
        expect(RequestError.cacheMiss().kind).toBe('cache-miss');
        expect(RequestError.cacheMiss('custom').message).toBe('custom');
    });

    it('is narrowed by isRequestError', () => {
        expect(isRequestError(RequestError.offline())).toBe(true);
        expect(isRequestError(new Error('plain'))).toBe(false);
        expect(isRequestError(null)).toBe(false);
        expect(isRequestError({ kind: 'offline' })).toBe(false);
    });
});
