/**
 * Shared error vocabulary for every request-related failure.
 *
 * The kinds keep four situations that look identical at a call site from being
 * handled identically: being offline, a network failure while apparently
 * online, a backend that answered with an error, and a session that genuinely
 * ended. Collapsing any two of those is how an app ends up signing users out
 * over a Wi-Fi blip or hiding cached data behind a generic failure screen.
 */
export type RequestErrorKind =
    /** The device is known to be offline; the request was never sent. */
    | 'offline'
    /** Offline and the requested data has never been cached. */
    | 'cache-miss'
    /** The request was sent but no HTTP response came back (DNS, TLS, reset). */
    | 'network'
    /** The request was sent but timed out before a response arrived. */
    | 'timeout'
    /** HTTP 401 — the server rejected the credentials. */
    | 'unauthorized'
    /** HTTP 403 — authenticated, but not allowed. */
    | 'forbidden'
    /** HTTP 400/422 — the server rejected the request payload. */
    | 'validation'
    /** HTTP 5xx — the backend is reachable but failing. */
    | 'server'
    /** Any other non-2xx HTTP response (404, 409, …). */
    | 'http'
    | 'unknown';

/** Map an HTTP status to its error kind. Only meaningful for non-2xx codes. */
export function kindFromStatus(status: number): RequestErrorKind {
    if (status === 401) return 'unauthorized';
    if (status === 403) return 'forbidden';
    if (status === 400 || status === 422) return 'validation';
    if (status >= 500) return 'server';
    if (status >= 400) return 'http';
    return 'unknown';
}

/**
 * Kinds where no HTTP response was received. The failure says nothing about
 * the request's validity, the session, or the data — these are the only kinds
 * where serving a cached copy instead is sound.
 */
export function isTransportKind(kind: RequestErrorKind): boolean {
    return kind === 'offline' || kind === 'network' || kind === 'timeout';
}

/**
 * Kinds meaning "unavailable right now, try again later" — the transport kinds
 * plus an offline cache miss. UIs use this to pick the "you're offline"
 * presentation with a Retry action over a generic error screen.
 */
export function isUnavailableKind(kind: RequestErrorKind): boolean {
    return isTransportKind(kind) || kind === 'cache-miss';
}

export class RequestError extends Error {
    /** HTTP status of the response, or 0 when no response was received. */
    readonly status: number;
    /** Parsed response body when one existed, else null. */
    readonly body: unknown;

    constructor(
        readonly kind: RequestErrorKind,
        message: string,
        options: { status?: number; body?: unknown; cause?: unknown } = {},
    ) {
        super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
        this.name = 'RequestError';
        this.status = options.status ?? 0;
        this.body = options.body ?? null;
    }

    static offline(
        message = 'You are offline. Check your internet connection and try again.',
    ): RequestError {
        return new RequestError('offline', message);
    }

    static cacheMiss(
        message = "You're offline. This data hasn't been loaded yet and can't be fetched right now.",
    ): RequestError {
        return new RequestError('cache-miss', message);
    }
}

export function isRequestError(value: unknown): value is RequestError {
    return value instanceof RequestError;
}
