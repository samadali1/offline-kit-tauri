# Changelog

## 0.1.0

Initial release.

- `RequestError` and its kind taxonomy, with `kindFromStatus`,
  `isTransportKind`, `isUnavailableKind` and `isRequestError`.
- `ConnectivityMonitor` — event-driven reachability with exponential backoff
  while offline — plus `attachBrowserConnectivityHints`.
- `ResponseCache` — scoped, versioned, TTL'd GET payload cache with LRU
  eviction and failure-tolerant storage access.
- `SingleFlight` request deduplication.
- `getWithCache` — the network-first, offline-aware read flow.
- Storage adapters: `createTauriStoreAdapter` (tauri-plugin-store),
  `LocalStorageAdapter` (Web Storage, no plugin required) and
  `MemoryStorageAdapter` (non-persistent fallback).
