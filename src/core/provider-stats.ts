/**
 * @module core/provider-stats
 *
 * Purpose:
 *   Minimal, dependency-free observability counters for the Cesium
 *   providers (`src/cesium/*`). Until now the only numbers a user (or
 *   the demo HUD) could see came from the browser Resource Timing API:
 *   HTTP request counts and transferred bytes. That says nothing about
 *   *why* a tile was fast or slow — in-memory cache hit, persistent
 *   IndexedDB compose, worker job, adaptive-quality cap? This module
 *   counts exactly those events inside each provider, so the demo HUD,
 *   DevTools probes and tests can show the optimisations working.
 *
 * Data flow:
 *   provider request path -> `ProviderStatsCollector.record*()`
 *     -> `getStats()` snapshot (copy) on each provider
 *     -> demo HUD aggregation / `window.__cesiumPmtilesProviderStats()`.
 *
 * Key design decisions / invariants:
 *   - Counting is unconditional but allocation-free: a handful of
 *     integer increments on paths the providers already take. There is
 *     deliberately no per-tile object allocation, timestamp map or
 *     event emitter — this is diagnostics, not a tracing framework.
 *   - `snapshot()` returns a fresh copy; mutating it never affects the
 *     collector, and providers overlay their *current* effective
 *     `maximumLevel` (which the adaptive-quality controller may have
 *     lowered) via {@link ProviderStatsReport}.
 *   - Counter semantics are per provider family, documented on each
 *     counter below. In short: `requests` counts Cesium-facing calls
 *     (`requestImage`/`requestTileGeometry`) only, while cache/worker
 *     counters may also include internally triggered loads (neighbour
 *     prefetch goes through the same loaders). `persistentHits` counts
 *     tiles fully composed from the persistent IndexedDB sample/height
 *     caches; it is reported independently of `cacheHits` (a persistent
 *     compose is a cold final-tile miss served without network).
 *   - `failures` counts requests that ultimately failed (thrown to
 *     Cesium or answered `undefined` because metadata never loaded).
 *     Recovered fallbacks (worker compose failure → local compose,
 *     one bad internal COG tile → transparent/no-data fill) are not
 *     failures of the request.
 */

/**
 * Point-in-time copy of one provider's counters. All fields are plain
 * counts (unitless, monotonically increasing over the provider's life).
 */
export interface ProviderStatsSnapshot {
  /** Cesium-facing tile requests (`requestImage` / `requestTileGeometry` calls). */
  requests: number;
  /**
   * Loads served from a tile-level in-memory cache without a new
   * fetch/decode. For `CogTerrainProvider` this counts *internal COG
   * height-tile* cache hits instead (its final geometry is never
   * cached), so the number can exceed `requests`.
   */
  cacheHits: number;
  /** Loads that missed the tile-level cache and had to fetch/decode. */
  cacheMisses: number;
  /** Decode/compose jobs delegated to a Web Worker decoder. */
  workerJobs: number;
  /**
   * Tiles composed entirely from already-cached internal tiles with
   * zero worker jobs and zero network: for the COG terrain provider a
   * true IndexedDB hit after a memory miss; for the COG imagery
   * provider a fully cache-covered compose through the sample cache
   * (in-memory peek first, then IndexedDB — both layers only engaged
   * when `idbCache` is enabled). Providers constructed without
   * `idbCache` report zero here.
   */
  persistentHits: number;
  /**
   * Requests whose level was above the adaptive-quality cap and were
   * therefore served from the capped ancestor (imagery) or answered
   * unavailable (terrain). Zero unless `adaptiveQuality` is enabled.
   */
  adaptiveCappedRequests: number;
  /** Requests that ultimately failed (see module header). */
  failures: number;
}

/**
 * A provider's stats snapshot plus its *effective* maximum zoom level
 * at snapshot time (the value the adaptive-quality controller may have
 * lowered; read `maximumLevel` on the provider for the live value).
 */
export interface ProviderStatsReport extends ProviderStatsSnapshot {
  /** Effective deepest zoom level served right now. */
  maximumLevel: number;
}

/**
 * Mutable counter bag owned by one provider. Providers call the
 * `record*` methods on their request paths; consumers read copies via
 * {@link ProviderStatsCollector.snapshot} (usually through the
 * provider's `getStats()`).
 */
export class ProviderStatsCollector {
  private counters: ProviderStatsSnapshot = {
    requests: 0,
    cacheHits: 0,
    cacheMisses: 0,
    workerJobs: 0,
    persistentHits: 0,
    adaptiveCappedRequests: 0,
    failures: 0,
  };

  /** Copy of the current counters; safe for the caller to mutate. */
  snapshot(): ProviderStatsSnapshot {
    return { ...this.counters };
  }

  /** Zero every counter (provider lifecycle tests, HUD reset buttons). */
  reset(): void {
    this.counters = {
      requests: 0,
      cacheHits: 0,
      cacheMisses: 0,
      workerJobs: 0,
      persistentHits: 0,
      adaptiveCappedRequests: 0,
      failures: 0,
    };
  }

  /** Count one Cesium-facing tile request. */
  recordRequest(): void {
    this.counters.requests++;
  }

  /** Count one load served from a tile-level in-memory cache. */
  recordCacheHit(): void {
    this.counters.cacheHits++;
  }

  /** Count one load that missed the tile-level cache (fetch/decode). */
  recordCacheMiss(): void {
    this.counters.cacheMisses++;
  }

  /** Count one decode/compose job delegated to a Web Worker. */
  recordWorkerJob(): void {
    this.counters.workerJobs++;
  }

  /** Count one tile composed entirely from the persistent IndexedDB cache. */
  recordPersistentHit(): void {
    this.counters.persistentHits++;
  }

  /** Count one request served/turned away because of the adaptive-quality cap. */
  recordAdaptiveCappedRequest(): void {
    this.counters.adaptiveCappedRequests++;
  }

  /** Count one ultimately-failed request (see module header). */
  recordFailure(): void {
    this.counters.failures++;
  }
}
