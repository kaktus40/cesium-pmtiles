// src/core/array-buffer.ts
function toStandaloneArrayBuffer(view) {
  if (view.byteOffset === 0 && view.buffer.byteLength === view.byteLength && view.buffer instanceof ArrayBuffer) {
    return view.buffer;
  }
  return view.buffer.slice(
    view.byteOffset,
    view.byteOffset + view.byteLength
  );
}

// src/core/promise-lru-cache.ts
var PromiseLruCache = class {
  map = /* @__PURE__ */ new Map();
  maxEntries;
  isCacheable;
  onEvict;
  /**
   * @param maxEntries — capacity in entries (`0` disables caching).
   * @param options — absence predicate and eviction hook (see header).
   */
  constructor(maxEntries, options = {}) {
    this.maxEntries = Math.max(0, Math.floor(maxEntries) || 0);
    this.isCacheable = options.isCacheable ?? (() => true);
    this.onEvict = options.onEvict;
  }
  /** Number of entries currently held. */
  get size() {
    return this.map.size;
  }
  /** Return whether `key` is currently cached without altering LRU order. */
  has(key) {
    return this.map.has(key);
  }
  /**
   * The cached promise for `key`, if any — refreshing its recency.
   * Used by call sites that must distinguish hits from misses for
   * their own accounting before deciding to load.
   */
  get(key) {
    const existing = this.map.get(key);
    if (existing) {
      this.map.delete(key);
      this.map.set(key, existing);
    }
    return existing;
  }
  /**
   * Return the cached promise for `key`, or run `producer` once, cache
   * its promise, and return it. Synchronous producer throws are
   * normalised to rejections (and, with caching on, never stored).
   *
   * @param key — cache key (callers namespace via prefixes as needed).
   * @param producer — loads the value on a cache miss.
   */
  getOrLoad(key, producer) {
    if (this.maxEntries <= 0) {
      return invokeProducer(producer);
    }
    const existing = this.get(key);
    if (existing) return existing;
    const promise = invokeProducer(producer);
    this.map.set(key, promise);
    promise.then(
      (value) => {
        if (!this.isCacheable(value) && this.map.get(key) === promise) {
          this.map.delete(key);
        }
      },
      () => {
        if (this.map.get(key) === promise) this.map.delete(key);
      }
    );
    while (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next().value;
      if (oldest === void 0 || oldest === key) break;
      this.removeEntry(oldest, true);
    }
    return promise;
  }
  /**
   * Store a resolved value under `key`, refreshing recency and evicting
   * least-recently-used entries if over capacity. Useful when the value
   * is already known (e.g. a response body computed outside the cache).
   */
  set(key, value) {
    if (this.maxEntries <= 0) return;
    if (this.map.has(key)) {
      this.map.delete(key);
    } else if (this.map.size >= this.maxEntries) {
      const oldest = this.map.keys().next().value;
      if (oldest !== void 0 && oldest !== key) this.map.delete(oldest);
    }
    this.map.set(key, Promise.resolve(value));
  }
  /**
   * Remove `key` if present, notifying `onEvict`. Returns whether an
   * entry was present.
   */
  delete(key) {
    return this.removeEntry(key, true);
  }
  /** Remove every entry whose key starts with `prefix`; returns the count. */
  deleteByPrefix(prefix) {
    let removed = 0;
    for (const key of [...this.map.keys()]) {
      if (key.startsWith(prefix) && this.removeEntry(key, true)) removed++;
    }
    return removed;
  }
  /**
   * Remove every entry for which `shouldRemove(key)` returns `true`,
   * notifying `onEvict` for each removed entry. Returns the removed count.
   */
  prune(shouldRemove) {
    let removed = 0;
    for (const key of [...this.map.keys()]) {
      if (shouldRemove(key) && this.removeEntry(key, true)) removed++;
    }
    return removed;
  }
  /** Drop every entry, notifying `onEvict` for each. */
  clear() {
    for (const key of [...this.map.keys()]) {
      this.removeEntry(key, true);
    }
  }
  /** Remove one entry; optionally notify `onEvict` with its settled value. */
  removeEntry(key, notify) {
    const promise = this.map.get(key);
    if (!promise) return false;
    this.map.delete(key);
    if (notify && this.onEvict) {
      const onEvict = this.onEvict;
      void promise.then(
        (value) => {
          try {
            onEvict(value);
          } catch {
          }
        },
        () => void 0
      );
    }
    return true;
  }
};
function invokeProducer(producer) {
  try {
    return producer();
  } catch (err) {
    return Promise.reject(err);
  }
}

// src/core/adaptive-quality.ts
var ADAPTIVE_QUALITY_DEFAULT_TARGET_MS = 1500;
function defaultNow() {
  const perf = globalThis.performance;
  return perf ? perf.now() : Date.now();
}
var AdaptiveQualityController = class {
  effectiveMaximumLevel;
  initialLevel;
  minimumLevel;
  targetTileMs;
  severeTileMs;
  allowUpgrade;
  now;
  observationCount = 0;
  lastDuration;
  ewmaDuration;
  fastStreak = 0;
  /**
   * @param options — see {@link AdaptiveQualityOptions}. Values are
   *        clamped so `minimumLevel <= effective <= initialMaximumLevel`
   *        holds from construction; non-positive targets fall back to
   *        the defaults.
   */
  constructor(options = {}) {
    this.minimumLevel = Math.max(0, Math.floor(options.minimumLevel ?? 0) || 0);
    this.initialLevel = Math.max(
      this.minimumLevel,
      Math.floor(options.initialMaximumLevel ?? 18) || 0
    );
    if (this.initialLevel < this.minimumLevel) this.initialLevel = this.minimumLevel;
    this.effectiveMaximumLevel = this.initialLevel;
    const target = options.targetTileMs ?? ADAPTIVE_QUALITY_DEFAULT_TARGET_MS;
    this.targetTileMs = target > 0 ? target : ADAPTIVE_QUALITY_DEFAULT_TARGET_MS;
    this.severeTileMs = options.severeTileMs !== void 0 && options.severeTileMs > 0 ? options.severeTileMs : 2 * this.targetTileMs;
    this.allowUpgrade = options.allowUpgrade ?? false;
    this.now = options.now ?? defaultNow;
  }
  /** Deepest level currently served (after all observations so far). */
  get maximumLevel() {
    return this.effectiveMaximumLevel;
  }
  /** Deepest level allowed at all (the ceiling upgrades stop at). */
  get initialMaximumLevel() {
    return this.initialLevel;
  }
  /** Shallowest level the cap may descend to. */
  get minLevel() {
    return this.minimumLevel;
  }
  /** Slow-load threshold in milliseconds. */
  get targetMs() {
    return this.targetTileMs;
  }
  /** Number of durations observed so far. */
  get observations() {
    return this.observationCount;
  }
  /** Duration of the most recent observation in milliseconds (`undefined` before the first). */
  get lastDurationMs() {
    return this.lastDuration;
  }
  /** EWMA (`alpha = 0.5`) of observed durations in milliseconds (`undefined` before the first). */
  get ewmaDurationMs() {
    return this.ewmaDuration;
  }
  /**
   * Clamp the initial maximum level (e.g. terrain derives its own limit
   * from the COG pixel size after metadata arrives, below the value
   * seen at construction). The effective level is clamped down to the
   * new ceiling without forgetting downgrades already applied.
   *
   * @param level — new initial maximum level (zoom level).
   */
  setInitialMaximumLevel(level) {
    this.initialLevel = Math.max(this.minimumLevel, Math.floor(level) || 0);
    if (this.initialLevel < this.minimumLevel) this.initialLevel = this.minimumLevel;
    if (this.effectiveMaximumLevel > this.initialLevel) {
      this.effectiveMaximumLevel = this.initialLevel;
    }
  }
  /**
   * Record one load duration and adjust the cap (see the module header
   * for the step policy). Non-finite or negative durations are ignored.
   *
   * @param durationMs — measured load duration in milliseconds.
   * @returns the effective maximum level after this observation.
   */
  observe(durationMs) {
    if (!Number.isFinite(durationMs) || durationMs < 0) return this.effectiveMaximumLevel;
    this.observationCount++;
    this.lastDuration = durationMs;
    this.ewmaDuration = this.ewmaDuration === void 0 ? durationMs : 0.5 * this.ewmaDuration + 0.5 * durationMs;
    if (durationMs > this.severeTileMs) {
      this.effectiveMaximumLevel = Math.max(
        this.minimumLevel,
        this.effectiveMaximumLevel - 2
      );
      this.fastStreak = 0;
    } else if (durationMs > this.targetTileMs) {
      this.effectiveMaximumLevel = Math.max(
        this.minimumLevel,
        this.effectiveMaximumLevel - 1
      );
      this.fastStreak = 0;
    } else if (this.allowUpgrade) {
      if (durationMs < this.targetTileMs / 3) {
        this.fastStreak++;
        if (this.fastStreak >= 3 && this.effectiveMaximumLevel < this.initialLevel) {
          this.effectiveMaximumLevel++;
          this.fastStreak = 0;
        }
      } else {
        this.fastStreak = 0;
      }
    }
    return this.effectiveMaximumLevel;
  }
  /**
   * Time an async load and observe its duration (also on failure —
   * a failed slow load is still a slow-link signal). The load's own
   * result/error propagates unchanged.
   *
   * @param fn — the load to time.
   * @returns whatever `fn` resolves to.
   */
  async measure(fn) {
    const start = this.now();
    try {
      return await fn();
    } finally {
      this.observe(this.now() - start);
    }
  }
  /** Deepest level that should be served for a request at `level`. */
  capLevel(level) {
    return Math.min(level, this.effectiveMaximumLevel);
  }
  /** Whether `level` is deeper than the current cap. */
  isCapped(level) {
    return level > this.effectiveMaximumLevel;
  }
  /** Forget all observations and restore the initial maximum level. */
  reset() {
    this.effectiveMaximumLevel = this.initialLevel;
    this.observationCount = 0;
    this.lastDuration = void 0;
    this.ewmaDuration = void 0;
    this.fastStreak = 0;
  }
};
function resolveAdaptiveQualityController(option, defaults = {}) {
  if (option === void 0 || option === false) return void 0;
  if (option instanceof AdaptiveQualityController) return option;
  const merged = option === true ? { ...defaults } : { ...defaults, ...option };
  if (merged.enabled === false) return void 0;
  return new AdaptiveQualityController(merged);
}

// src/core/provider-stats.ts
var ProviderStatsCollector = class {
  counters = {
    requests: 0,
    cacheHits: 0,
    cacheMisses: 0,
    workerJobs: 0,
    persistentHits: 0,
    adaptiveCappedRequests: 0,
    failures: 0
  };
  /** Copy of the current counters; safe for the caller to mutate. */
  snapshot() {
    return { ...this.counters };
  }
  /** Zero every counter (provider lifecycle tests, HUD reset buttons). */
  reset() {
    this.counters = {
      requests: 0,
      cacheHits: 0,
      cacheMisses: 0,
      workerJobs: 0,
      persistentHits: 0,
      adaptiveCappedRequests: 0,
      failures: 0
    };
  }
  /** Count one Cesium-facing tile request. */
  recordRequest() {
    this.counters.requests++;
  }
  /** Count one load served from a tile-level in-memory cache. */
  recordCacheHit() {
    this.counters.cacheHits++;
  }
  /** Count one load that missed the tile-level cache (fetch/decode). */
  recordCacheMiss() {
    this.counters.cacheMisses++;
  }
  /** Count one decode/compose job delegated to a Web Worker. */
  recordWorkerJob() {
    this.counters.workerJobs++;
  }
  /** Count one tile composed entirely from the persistent IndexedDB cache. */
  recordPersistentHit() {
    this.counters.persistentHits++;
  }
  /** Count one request served/turned away because of the adaptive-quality cap. */
  recordAdaptiveCappedRequest() {
    this.counters.adaptiveCappedRequests++;
  }
  /** Count one ultimately-failed request (see module header). */
  recordFailure() {
    this.counters.failures++;
  }
};

export {
  toStandaloneArrayBuffer,
  PromiseLruCache,
  ADAPTIVE_QUALITY_DEFAULT_TARGET_MS,
  AdaptiveQualityController,
  resolveAdaptiveQualityController,
  ProviderStatsCollector
};
//# sourceMappingURL=chunk-NDOOAZE6.js.map