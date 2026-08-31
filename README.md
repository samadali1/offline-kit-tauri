# offline-kit-tauri

[![npm](https://img.shields.io/npm/v/offline-kit-tauri.svg)](https://www.npmjs.com/package/offline-kit-tauri)
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

Offline support for [Tauri](https://tauri.app) desktop apps: keep showing real
data when the network is gone, and tell the user the truth about why.

Zero runtime dependencies. TypeScript-first. MIT licensed.

```bash
npm install offline-kit-tauri
```

### Why this is for Tauri apps

A response cache only pays off if the app itself can start without a network.
A Tauri app's frontend is bundled into the binary, so it **always boots** —
the only thing missing offline is data, which is exactly what this package
keeps around. A browser tab has the opposite problem: without a service worker,
navigating to a site while offline never loads the app at all, so caching its
API responses buys you very little. If you are building for the browser, reach
for a service worker or a PWA setup first.

Everything here is plain TypeScript with no Tauri imports in the root export,
so it will *run* in any webview — but the design, the defaults and the docs
target Tauri desktop apps, and that is where it is supported.

---

## Contents

- [What this is](#what-this-is)
- [What this is not](#what-this-is-not)
- [Quick start](#quick-start)
- [Storage options](#storage-options)
- [Mental model](#mental-model)
- [Integration guide](#integration-guide) — the full walkthrough, step by step
- [Framework recipes](#framework-recipes) — SvelteKit, React
- [API reference](#api-reference)
- [Behavior reference](#behavior-reference)
- [Testing your integration](#testing-your-integration)
- [Troubleshooting](#troubleshooting)
- [Limitations](#limitations)
- [Development](#development)

---

## What this is

Four small, independent pieces that compose into offline-tolerant data loading:

| Piece | Responsibility |
| --- | --- |
| `RequestError` + kinds | One vocabulary for every request failure, so "offline" is never confused with "logged out" |
| `ConnectivityMonitor` | Event-driven "is the backend reachable?" state, with backoff while down |
| `ResponseCache` | A scoped, versioned, TTL'd, LRU-evicting store for GET payloads |
| `getWithCache` | The network-first read flow that ties the three together |

Storage is pluggable through a four-method `StorageAdapter` interface, with
three implementations included — see [Storage options](#storage-options).

### The problem it solves

Without a shared vocabulary and a cache, four very different situations all
arrive at a call site as "the request threw":

1. The device is offline.
2. The network dropped a request mid-flight while apparently online.
3. The backend answered with an error.
4. The session genuinely ended.

Collapsing any two of those is how an app signs users out over a Wi-Fi blip, or
hides perfectly good cached data behind a generic error screen. This package
keeps them apart and gives you a cached fallback for exactly the cases where
serving one is sound.

## What this is not

- **Not for browser-only web apps.** See [above](#why-this-is-for-tauri-apps) —
  without a service worker the app cannot start offline, so a data cache alone
  does not give you an offline app.
- **Not a mutation queue.** Writes are not replayed when connectivity returns;
  the package deliberately blocks or surfaces them instead of pretending they
  succeeded. Queueing writes safely needs conflict rules only your domain knows.
- **Not a freshness layer.** The cache is an *offline fallback*, not a
  stale-while-revalidate store: when online, the network always wins.
- **Not a state manager.** It never touches your UI framework. You decide how
  connectivity and errors are rendered.
- **Not an HTTP client.** It never calls `fetch` itself — you pass the fetcher,
  which matters in Tauri, where requests often go through
  `@tauri-apps/plugin-http` to bypass CORS.

---

## Quick start

Install the store plugin (the default persistence layer — see
[Storage options](#storage-options) if you would rather not):

```bash
npm install offline-kit-tauri @tauri-apps/plugin-store
cargo add tauri-plugin-store --manifest-path src-tauri/Cargo.toml
```

Register the Rust side in `src-tauri/src/lib.rs`:

```rust
tauri::Builder::default()
    .plugin(tauri_plugin_store::Builder::new().build())
```

Then wire the pieces up once, in one module:

```ts
import {
    ConnectivityMonitor,
    ResponseCache,
    SingleFlight,
    attachBrowserConnectivityHints,
    getWithCache,
} from 'offline-kit-tauri';
import { createTauriStoreAdapter } from 'offline-kit-tauri/store';

// 1. Storage: one JSON file in the OS app-data directory.
const storage = createTauriStoreAdapter('offline-cache.json');

// 2. The cache. Bump `version` whenever cached payload shapes change.
export const cache = new ResponseCache(storage, {
    version: 1,
    maxEntries: 500,
    onError: (operation, error) => console.warn(`[cache] ${operation}`, error),
});

// 3. Reachability. The probe defines what "online" means for your app.
export const connectivity = new ConnectivityMonitor({
    probe: async () => {
        try {
            // Any HTTP answer proves reachability — even a 401 or a 500.
            await fetch('https://api.example.com/health', { method: 'HEAD' });
            return true;
        } catch {
            return false;
        }
    },
});
connectivity.start();
attachBrowserConnectivityHints(connectivity);
void cache.prune();               // sweep expired entries once per launch

// 4. One dedupe registry shared by every cached read.
const dedupe = new SingleFlight();

// 5. Route reads through the flow.
export function loadSessions(userId: string) {
    const url = 'https://api.example.com/sessions?page=1';
    return getWithCache<Session[]>({
        cache,
        connectivity,
        dedupe,
        scope: `user:${userId}`,
        url,
        fetcher: () => apiGet<Session[]>(url), // your client — see step 4 below
    });
}
```

`loadSessions` now returns live data when online, the last good copy when the
network is gone, and throws a `RequestError` with kind `cache-miss` when it is
offline with nothing saved.

> **Using `@tauri-apps/plugin-http`?** Use that `fetch` inside both your
> `fetcher` and your `probe`. This package never calls `fetch` itself.

---

## Storage options

`ResponseCache` writes through a `StorageAdapter` — four async methods:

```ts
interface StorageAdapter {
    get(key: string): Promise<unknown>;   // undefined when absent
    set(key: string, value: unknown): Promise<void>;
    delete(key: string): Promise<void>;
    keys(): Promise<string[]>;            // every key this adapter owns
}
```

Adapters may throw freely — `ResponseCache` treats any storage failure as a
cache miss and reports it through `onError`, so a broken cache degrades to "no
cache" rather than breaking live requests.

| Adapter | Import from | Persists | Capacity | Needs the plugin |
| --- | --- | --- | --- | --- |
| `createTauriStoreAdapter` | `offline-kit-tauri/store` | Yes, app-data file | Disk | Yes |
| `LocalStorageAdapter` | `offline-kit-tauri` | Yes, per origin | ~5 MB | No |
| `MemoryStorageAdapter` | `offline-kit-tauri` | No | RAM | No |

### `createTauriStoreAdapter` — the default

```ts
import { createTauriStoreAdapter } from 'offline-kit-tauri/store';

const storage = createTauriStoreAdapter('offline-cache.json');
```

Backed by [`tauri-plugin-store`](https://v2.tauri.app/plugin/store/): one JSON
file in the app-data directory, opened lazily on first use and persisted with
the plugin's debounced auto-save. Disk-sized, so it comfortably holds a real
cache. `@tauri-apps/plugin-store` is an **optional peer dependency** — required
only if you import this subpath.

### `LocalStorageAdapter` — persistence without the plugin

If you would rather not add the store plugin (and the Rust dependency and
capability that come with it), the webview's own storage persists across app
restarts just as well at smaller sizes:

```ts
import { LocalStorageAdapter } from 'offline-kit-tauri';

const storage = new LocalStorageAdapter({
    prefix: 'my-app:',     // default 'offline-kit-tauri:' — namespaces every key
    // storage: sessionStorage,  // optional: any Storage implementation
});
```

- **One storage key per cache entry**, JSON-serialized, so evicting or
  invalidating one entry never rewrites the whole cache.
- **Namespaced.** It reads, lists and deletes only keys under its prefix — your
  auth token and UI preferences are never touched.
- **Lazily resolved.** `localStorage` is read on each call, never at import or
  construction time, so the module survives being evaluated during SSR or
  prerendering of a Tauri frontend.
- **Quota-tolerant.** When a write hits the ~5 MB quota, the adapter sheds a
  batch of *its own* entries and retries once. Without that, a full origin would
  wedge the cache permanently: every later write would fail and nothing new
  would ever be stored.
- **Corruption-tolerant.** Unparseable values read as absent and are swept by
  `cache.prune()`.

Keep `maxEntries` around 100 with this adapter, and cache list/detail JSON — not
images or large blobs. If the cache needs to be bigger than that, use the store
adapter instead.

### `MemoryStorageAdapter` — the fallback

Contents die with the process. Use it in tests, and as the fallback when Web
Storage is unavailable — `isLocalStorageAvailable()` write-probes it, because
some webview configurations expose `localStorage` but throw on use:

```ts
import { LocalStorageAdapter, MemoryStorageAdapter, isLocalStorageAvailable } from 'offline-kit-tauri';

const storage = isLocalStorageAvailable()
    ? new LocalStorageAdapter()
    : new MemoryStorageAdapter();   // cache still works, just for this session
```

Values are stored by reference and never serialized, which makes it the fastest
choice in tests.

### Writing your own adapter

Anything satisfying the four methods works — SQLite through a Tauri command,
IndexedDB, an encrypted vault:

```ts
import type { StorageAdapter } from 'offline-kit-tauri';
import { invoke } from '@tauri-apps/api/core';

const sqliteAdapter: StorageAdapter = {
    get: (key) => invoke('cache_get', { key }),
    set: (key, value) => invoke('cache_set', { key, value }),
    delete: (key) => invoke('cache_delete', { key }),
    keys: () => invoke('cache_keys'),
};
```

Two rules: `get` resolves `undefined` for absent keys, and `keys()` returns only
keys this adapter owns (namespace them if the store is shared) — `prune`,
`clearScope`, `invalidatePrefix` and eviction all iterate that list.

---

## Mental model

```text
                      your UI
                         │  loadSessions()
                         ▼
                   getWithCache()
                         │
        ┌────────────────┼────────────────┐
        ▼                ▼                ▼
  SingleFlight    ConnectivityMonitor   ResponseCache
  (one call per   (online? offline?)    (last good copy)
   key in flight)                            │
                                             ▼
                                       StorageAdapter
                                             │
                     ┌───────────────────────┼───────────────────────┐
                     ▼                       ▼                       ▼
          createTauriStoreAdapter   LocalStorageAdapter    MemoryStorageAdapter
            (plugin, disk-sized)     (no plugin, ~5MB)      (fallback, volatile)
```

Each piece is usable on its own: you can cache without a monitor, monitor
without a cache, or reuse `SingleFlight` for any deduplicated async work. The
only thing that assumes all three is `getWithCache`.

---

## Integration guide

The walkthrough below is the whole integration, in the order you should do it.
Steps 1–3 are setup; steps 4–8 are where your app actually changes.

### Step 1 — Pick a storage adapter

See [Storage options](#storage-options). Create exactly one per app.

### Step 2 — Create the cache

```ts
export const cache = new ResponseCache(storage, {
    version: 1,               // required — see "Cache versioning"
    defaultTtlMs: 24 * 60 * 60 * 1000,  // default: 24h. `null` = no expiry
    maxEntries: 500,          // default: 500. LRU eviction past this
    onError: (operation, error) => reportToLogger(operation, error),
});

// Once per app launch: drop expired and foreign-version entries.
void cache.prune();
```

`onError` is your only window into storage trouble, because the cache never
throws. Log it — silently degrading to "nothing cached" is correct behavior, but
you still want to know it happened.

### Step 3 — Create the connectivity monitor

The probe is the one piece only you can write: it defines what "online" means
for your app. Probe *your* backend, not a public URL, and count **any HTTP
response as reachable** — a 401 or a 500 still proves the network works.

```ts
export const connectivity = new ConnectivityMonitor({
    probe: async () => {
        try {
            await fetch(`${API_ORIGIN}/health`, {
                method: 'HEAD',
                cache: 'no-store',
                signal: AbortSignal.timeout(5_000),  // never hang the loop
            });
            return true;
        } catch {
            return false;   // transport failure or timeout: not reachable
        }
    },
    initialRetryMs: 3_000,  // first re-probe after going offline
    maxRetryMs: 30_000,     // backoff ceiling
});

connectivity.start();                              // one immediate probe
const detach = attachBrowserConnectivityHints(connectivity);
```

The monitor **never polls while online**. Real request traffic keeps it honest
(step 4), and the webview's `online`/`offline` events trigger explicit probes.
Only while offline does it re-probe on its own, doubling the delay from
`initialRetryMs` up to `maxRetryMs`.

Call `connectivity.stop()` and `detach()` when tearing the app down (HMR, tests,
a closing window) — both are idempotent.

### Step 4 — Throw `RequestError` from your API client

This is the step that makes everything else work: `getWithCache` decides whether
a cached fallback is sound by looking at the error's `kind`, so your client must
distinguish "no HTTP response came back" from "the server answered with an
error".

```ts
import { RequestError, kindFromStatus } from 'offline-kit-tauri';

export async function apiGet<T>(url: string): Promise<T> {
    let response: Response;
    try {
        response = await fetch(url, {
            headers: { accept: 'application/json', ...authHeaders() },
            signal: AbortSignal.timeout(15_000),
        });
    } catch (cause) {
        // No response at all: DNS, TLS, connection reset, offline, or timeout.
        connectivity.reportFailure();
        const timedOut = cause instanceof DOMException && cause.name === 'TimeoutError';
        throw new RequestError(
            timedOut ? 'timeout' : 'network',
            'The network request failed.',
            { cause },
        );
    }

    // We got an answer, so the network is up — free proof, no probe needed.
    connectivity.reportSuccess();

    if (!response.ok) {
        const body = await response.json().catch(() => null);
        throw new RequestError(
            kindFromStatus(response.status),          // 401 → 'unauthorized', 5xx → 'server', …
            `Request failed with status ${response.status}`,
            { status: response.status, body },
        );
    }

    return (await response.json()) as T;
}
```

Two habits worth keeping:

- **`reportSuccess()` on every answered request, `reportFailure()` on every
  transport failure.** That is what keeps the monitor accurate without polling.
  `reportFailure()` only *triggers a probe* — one flaky endpoint can never flip
  the whole app offline.
- **Never map a transport failure to `unauthorized`.** That is the bug that signs
  users out over a Wi-Fi blip.

### Step 5 — Route reads through `getWithCache`

```ts
const dedupe = new SingleFlight();   // one shared instance

export function loadSession(id: string, userId: string) {
    const url = `${API_ORIGIN}/sessions/${id}`;
    return getWithCache<Session>({
        cache,
        connectivity,
        dedupe,
        scope: `user:${userId}`,
        url,                                  // must include the query string
        ttlMs: 15 * 60 * 1000,                // optional per-endpoint override
        fetcher: () => apiGet<Session>(url),
    });
}
```

Only cache reads that are worth showing when offline. Skip it for endpoints that
are pointless stale — analytics, tracking beacons, one-shot tokens.

### Step 6 — Invalidate after every successful write

The cache cannot know that a `POST` changed a list. Tell it:

```ts
export async function renameSession(id: string, name: string, userId: string) {
    if (connectivity.isOffline) throw RequestError.offline();   // guard mutations

    const updated = await apiPatch<Session>(`${API_ORIGIN}/sessions/${id}`, { name });

    const scope = `user:${userId}`;
    await cache.invalidatePrefix(scope, `${API_ORIGIN}/sessions`);  // list + detail
    return updated;
}
```

`invalidatePrefix` matches on the URL prefix inside one scope, so
`.../sessions` clears `.../sessions?page=1`, `.../sessions?page=2` and
`.../sessions/abc` in one call while leaving `.../profile` alone.

Guarding mutations with `RequestError.offline()` is the deliberate alternative to
a write queue: the user gets a clear "you're offline" instead of an action that
appears to succeed and silently vanishes.

### Step 7 — Scope the cache, and clear it on logout

The `scope` string is a hard isolation boundary: entries are keyed
`scope::url`, so data cached for one user or workspace can never be served to
another. Build it from every identity that changes what the API returns:

```ts
const scope = `u:${user.id}|w:${workspace?.id ?? 'none'}`;
```

Then clear on the way out. `clearScope` matches a **scope prefix**, so the
layout above lets you drop one workspace or an entire user in one call:

```ts
await cache.clearScope(`u:${user.id}`);          // sign-out: everything for this user
await cache.clearScope(`u:${user.id}|w:${id}`);  // leaving one workspace
```

This matters more on desktop than on the web: the cache file outlives the
process, so cached API payloads sit on disk until something removes them. On a
shared machine, clear on sign-out.

### Step 8 — Render the offline state

Mirror the monitor into your UI, and treat "unavailable" errors differently from
real failures:

```ts
import { isRequestError, isUnavailableKind } from 'offline-kit-tauri';

function describe(error: unknown) {
    if (isRequestError(error) && isUnavailableKind(error.kind)) {
        // 'offline' | 'network' | 'timeout' | 'cache-miss'
        return { message: error.message, retry: true };   // offline screen + Retry
    }
    return { message: 'Something went wrong.', retry: false };
}
```

`isUnavailableKind` is the whole point of the taxonomy: an unreachable backend
gets a Retry affordance, while a 403 or a 422 gets a real error — never the
other way around.

---

## Framework recipes

### SvelteKit (Svelte 5 runes)

Own the wiring in one module, so nothing else in the app constructs these:

```ts
// src/lib/net/index.ts
import { ConnectivityMonitor, ResponseCache, SingleFlight } from 'offline-kit-tauri';
import { createTauriStoreAdapter } from 'offline-kit-tauri/store';

const storage = createTauriStoreAdapter('offline-cache.json');

export const cache = new ResponseCache(storage, { version: 1, maxEntries: 500 });
export const connectivity = new ConnectivityMonitor({ probe });
export const dedupe = new SingleFlight();
```

Start it once, before any loader runs:

```ts
// src/hooks.client.ts
import { attachBrowserConnectivityHints } from 'offline-kit-tauri';
import { cache, connectivity } from '$lib/net';

export function init() {
    connectivity.start();
    attachBrowserConnectivityHints(connectivity);
    void cache.prune();
}
```

Expose status as reactive state:

```ts
// src/lib/net/status.svelte.ts
import { connectivity } from './index';

export function createConnectivityState() {
    let status = $state(connectivity.current);
    $effect(() => connectivity.subscribe((next) => (status = next), { immediate: true }));
    return { get status() { return status; },
             get isOffline() { return status === 'offline'; } };
}
```

`subscribe` returns its unsubscribe function, so returning it straight from
`$effect` gives you correct cleanup in one line.

```svelte
<!-- src/routes/+layout.svelte -->
<script lang="ts">
    import { createConnectivityState } from '$lib/net/status.svelte';
    const net = createConnectivityState();
</script>

{#if net.isOffline}
    <div class="bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-200">
        You're offline — showing saved data.
    </div>
{/if}
```

### React

```tsx
import { useEffect, useState } from 'react';
import { connectivity } from './net';

export function useConnectivity() {
    const [status, setStatus] = useState(connectivity.current);
    // subscribe() returns its own unsubscribe — hand it straight back to React.
    useEffect(() => connectivity.subscribe(setStatus, { immediate: true }), []);
    return { status, isOffline: status === 'offline' };
}
```

Start the monitor once at the app root:

```tsx
useEffect(() => {
    connectivity.start();
    const detach = attachBrowserConnectivityHints(connectivity);
    void cache.prune();
    return () => { detach(); connectivity.stop(); };
}, []);
```

---

## API reference

### `getWithCache<T>(options): Promise<T>`

| Option | Type | Notes |
| --- | --- | --- |
| `cache` | `ResponseCache` | Required |
| `connectivity` | `ConnectivityMonitor` | Required |
| `dedupe` | `SingleFlight` | Required; share one instance app-wide |
| `scope` | `string` | Isolation boundary — who the data belongs to |
| `url` | `string` | Full URL **including the query string** |
| `ttlMs` | `number \| null \| undefined` | Overrides the cache default; `null` = no expiry |
| `fetcher` | `() => Promise<T>` | Performs the actual network GET |

Network-first. Identical concurrent calls (same `scope` + `url`) share one
execution. See [Behavior reference](#behavior-reference) for the full decision
table.

### `ResponseCache`

`new ResponseCache(storage: StorageAdapter, options: ResponseCacheOptions)`

| Option | Default | Notes |
| --- | --- | --- |
| `version` | — (required) | Entries from any other version read as absent |
| `defaultTtlMs` | `86_400_000` (24h) | `null` disables expiry |
| `maxEntries` | `500` | LRU eviction past the cap |
| `onError` | no-op | `(operation, error)` — the cache never throws |

| Method | Notes |
| --- | --- |
| `get(scope, url)` | `Promise<{ hit: boolean; payload?: unknown }>`. Refreshes the LRU stamp |
| `set(scope, url, payload, ttlMs?)` | Best-effort; swallows storage failures |
| `invalidatePrefix(scope, urlPrefix)` | Drops matching URLs within one scope |
| `clearScope(scopePrefix)` | Drops every entry whose scope starts with the prefix |
| `prune()` | Sweeps expired, foreign-version and unreadable entries |

Payloads must survive the adapter's serialization — plain JSON for the Tauri
store and `LocalStorageAdapter` (no `Date`, `Map`, `undefined` or class
instances).

### `ConnectivityMonitor`

`new ConnectivityMonitor({ probe, initialRetryMs?, maxRetryMs? })`

| Member | Notes |
| --- | --- |
| `current` | `'online' \| 'offline'`. Starts optimistic (`'online'`) |
| `isOffline` | Convenience boolean |
| `start()` / `stop()` | Idempotent. `start()` probes once immediately |
| `subscribe(fn, { immediate? })` | Fires on *change*; returns unsubscribe. `immediate` also calls with the current status |
| `checkNow()` | `Promise<ConnectivityStatus>`. Concurrent callers share one probe |
| `reportSuccess()` | A request got an HTTP answer → online, no probe |
| `reportFailure()` | A transport failure → triggers a probe (never flips state directly) |
| `reportOffline()` | A trusted signal → offline immediately |

`attachBrowserConnectivityHints(monitor)` wires the webview's `window` events as
*hints* and returns a detach function: `offline` is trusted directly, while
`online` only triggers a probe, because `navigator.onLine` routinely reports an
interface as up with no internet behind it — especially in a webview. It is a
no-op where `window` is undefined.

### Errors

`new RequestError(kind, message, { status?, body?, cause? })` — `status`
defaults to `0` (no response) and `body` to `null`. Factories:
`RequestError.offline()`, `RequestError.cacheMiss()`.

| Kind | Meaning |
| --- | --- |
| `offline` | Known offline; the request was never sent |
| `cache-miss` | Offline and this data has never been cached |
| `network` | Sent, but no HTTP response (DNS, TLS, reset) |
| `timeout` | Sent, but timed out |
| `unauthorized` | HTTP 401 |
| `forbidden` | HTTP 403 |
| `validation` | HTTP 400 / 422 |
| `server` | HTTP 5xx |
| `http` | Any other non-2xx (404, 409, …) |
| `unknown` | Anything else |

| Helper | Kinds |
| --- | --- |
| `kindFromStatus(status)` | Maps an HTTP status to its kind |
| `isTransportKind(kind)` | `offline`, `network`, `timeout` — the only kinds where a cached copy is sound |
| `isUnavailableKind(kind)` | The transport kinds **plus** `cache-miss` — "try again later" |
| `isRequestError(value)` | Type guard |

### `SingleFlight`

`run<T>(key: string, work: () => Promise<T>): Promise<T>` — callers arriving
while `key` is in flight get the existing promise. The key is released once the
work settles (on rejection too), and every caller sees the same rejection.
Useful on its own for any deduplicated async work.

---

## Behavior reference

What `getWithCache` does in every situation:

| Connectivity | Cache | Fetch result | Outcome |
| --- | --- | --- | --- |
| Online | — | success | Payload returned **and cached** |
| Online | hit | success | Fresh payload wins; cache overwritten |
| Online | hit | transport failure (`network`/`timeout`/`offline`) | **Cached payload returned** |
| Online | miss | transport failure | Throws the original error |
| Online | hit | HTTP error (401/404/5xx) | **Throws** — an answer is not a network problem |
| Online | — | non-`RequestError` thrown | Rethrown untouched (it's a bug, not a network state) |
| Offline | hit (unexpired) | not attempted | Cached payload returned |
| Offline | miss or expired | not attempted | Throws `RequestError` kind `cache-miss` |

### Cache keys and scopes

Keys are `` `${scope}::${url}` ``. Because the full URL including its query
string is part of the key, pagination, filters and sort orders can never answer
for one another. Because the scope is part of the key, accounts and workspaces
cannot either.

Keep scope strings stable and prefix-friendly (`u:1|w:7`) so `clearScope` can
target a whole user or a single workspace.

### TTL guidance

TTL is checked at read time and bounds how stale an offline fallback may be. It
does **not** trigger revalidation — when online, the network is always used.

| Data | Suggested TTL |
| --- | --- |
| Reference data, settings, feature flags | `null` (no expiry) or days |
| Lists and detail views | 15 minutes – 24 hours |
| Prices, availability, anything safety-relevant | short, or don't cache |
| Analytics, tracking, one-shot tokens | don't cache |

### Cache versioning

`version` is the escape hatch for shape changes. Bump it when a payload shape
changes incompatibly (an API migration, a renamed field, a breaking app
release). Every entry written under another version reads as absent immediately
and is swept by the next `prune()` — no migration code, and no crashes from
JSON written by last month's build, which on desktop can easily still be on
disk.

### Eviction and quotas

`maxEntries` caps entry *count*, evicting least-recently-used entries when
exceeded (in a batch, so the sweep runs rarely rather than on every write at the
boundary). Unreadable and foreign-version entries are evicted before real data.

`maxEntries` does not cap *bytes*. With `LocalStorageAdapter` the ~5 MB origin
quota is the real limit; the adapter sheds its own entries and retries when it
is hit, but sizing `maxEntries` for your payloads is the primary defense. The
Tauri store adapter is disk-backed and has no such ceiling.

---

## Testing your integration

`MemoryStorageAdapter` plus a fake probe is usually the whole setup — no Tauri
runtime, no network, no timers:

```ts
import {
    ConnectivityMonitor, MemoryStorageAdapter, ResponseCache,
    SingleFlight, getWithCache,
} from 'offline-kit-tauri';

let reachable = true;
const connectivity = new ConnectivityMonitor({ probe: async () => reachable });
const cache = new ResponseCache(new MemoryStorageAdapter(), { version: 1 });
const dedupe = new SingleFlight();

it('serves the cached copy when offline', async () => {
    const read = () => getWithCache({
        cache, connectivity, dedupe,
        scope: 'test', url: 'https://api/x',
        fetcher: async () => 'live',
    });

    expect(await read()).toBe('live');       // populates the cache

    connectivity.reportOffline();            // flip offline without a probe
    expect(await read()).toBe('live');       // same value, now served from cache
});
```

Tips:

- `reportOffline()` / `reportSuccess()` flip state synchronously — no probing,
  no waiting.
- With fake timers, drive the offline retry loop using
  `await vi.advanceTimersByTimeAsync(ms)` so probe microtasks flush.
- To exercise storage failures, wrap `MemoryStorageAdapter` in an object whose
  methods reject, then assert `onError` fired and the app still worked.
- Never share a `ResponseCache` across tests without `clearScope`, or one test's
  entries will answer another's reads.

---

## Troubleshooting

**The cache never hits.** In order of likelihood: the `scope` string differs
between the write and the read (a re-rendered `undefined` in the template); the
`url` differs by a query parameter; the TTL expired; `version` was bumped. Log
`` `${scope}::${url}` `` at both sites and compare them.

**Nothing persists between app launches.** With the store adapter: the Rust
plugin is not registered (`tauri_plugin_store::Builder`), or the store filename
differs between runs. With `LocalStorageAdapter`: the webview is running with a
non-persistent data directory.

**`Error: offline-kit-tauri: localStorage is not available in this context`.**
The adapter was used where Web Storage does not exist — SSR/prerendering, or a
worker. Guard construction with `isLocalStorageAvailable()` and fall back to
`MemoryStorageAdapter`.

**Users get signed out when the Wi-Fi drops.** Your client is mapping transport
failures to `unauthorized`, or a 401 handler is running on a `network` error.
Only `response.status === 401` should ever mean "signed out".

**The monitor is stuck offline.** The probe is throwing, timing out, or treating
a non-2xx answer as failure. Any HTTP response means reachable — return `true`
unless `fetch` itself rejects. In a Tauri app, also check that the probe URL is
allowed by your HTTP capability.

**The monitor is stuck online while requests fail.** Nothing is calling
`reportFailure()`, so the monitor has no reason to re-probe. Wire it into your
client's transport-failure path (step 4).

**Cached data from the previous user appears.** The `scope` is missing the user
id, or sign-out does not `clearScope`. Both are required.

**`QuotaExceededError` in the logs.** `maxEntries` is too high for your payload
sizes under `LocalStorageAdapter`. Lower it (~100), stop caching large
responses, or move to the store adapter; the shed-and-retry keeps the cache
alive but is a last resort, not a strategy.

**Jest can't parse the package.** It is ESM-only. Use Vitest, or Jest with
`extensionsToTreatAsEsm` and a Node ESM setup. The published `dist/` uses fully
extensioned relative imports, so it loads under plain Node ESM as well as under
Vite, webpack and Rollup.

---

## Limitations

- **GET reads only.** Mutations are yours to guard (step 6); there is no write
  queue or background sync.
- **JSON-serializable payloads** for the persistent adapters.
- **ESM only.** No CommonJS build. Node 22.12+ can still `require()` it (Node's
  `require(esm)` support); older CJS toolchains need dynamic `import()`.
- **`SingleFlight` is per instance** — dedupe works only among callers sharing
  the instance.
- **One window at a time.** Two Tauri windows sharing a cache file share its
  entries, which is usually what you want, but their LRU stamps and eviction
  races are not synchronized.

---

## Development

```bash
npm install
npm test              # vitest run — 109 tests
npm run test:watch
npm run test:coverage
npm run typecheck     # tsc over src + test
npm run build         # rm -rf dist && tsc
```

`src/` compiles to ESM + `.d.ts` in `dist/`. Tests live in `test/` and are
type-checked by `tsconfig.test.json` but never emitted. `prepack` builds and
`prepublishOnly` runs tests and the typecheck, so a broken build cannot ship.

Releases are published to npm by GitHub Actions on a pushed `v*` tag — see
[`.github/workflows/publish.yml`](.github/workflows/publish.yml).

## License

MIT © Samad Ali
