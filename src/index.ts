/**
 * Offline/network core for Tauri apps: error taxonomy, connectivity
 * monitoring, response caching and the cached-GET flow.
 *
 * This root export is dependency-free — the tauri-plugin-store adapter ships
 * separately as `offline-kit-tauri/store`, so an app that persists its cache
 * through `LocalStorageAdapter` instead never pulls the plugin in. App wiring
 * (probes, cache instances, UI state) stays in the consuming app.
 */
export {
    RequestError,
    isRequestError,
    kindFromStatus,
    isTransportKind,
    isUnavailableKind,
    type RequestErrorKind,
} from './errors.js';
export {
    ConnectivityMonitor,
    attachBrowserConnectivityHints,
    type ConnectivityStatus,
    type ConnectivityMonitorOptions,
} from './connectivity.js';
export { ResponseCache, type ResponseCacheOptions, type CacheLookup } from './cache.js';
export { MemoryStorageAdapter, type StorageAdapter } from './storage.js';
export {
    LocalStorageAdapter,
    isLocalStorageAvailable,
    type LocalStorageAdapterOptions,
} from './local-storage-adapter.js';
export { SingleFlight } from './single-flight.js';
export { getWithCache, type GetWithCacheOptions } from './get-with-cache.js';
