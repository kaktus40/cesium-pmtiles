/**
 * @module core/promise-lru-cache
 *
 * Purpose:
 *   The one promise-LRU implementation shared by every cache in the
 *   library (archive tile/leaf directories, COG sample and height tiles,
 *   PMTiles decoded bitmaps/meshes, Service Worker decompressed and
 *   metadata bodies, subtileset resolutions, external metadata texts).
 *   Before this module each of those sites hand-rolled the same
 *   Map-plus-recency-refresh-plus-eviction loop, with subtle drift
 *   (some forgot failure eviction, some forgot recency refresh).
 *
 * Data flow:
 *   caller -> `getOrLoad(key, producer)` -> cached promise or one
 *   producer invocation shared by every concurrent caller for `key`.
 *
 * Key design decisions / invariants:
 *   - Values are *promises*, stored before the producer settles, so
 *     concurrent requests for one key coalesce onto a single fetch /
 *     decode / decompression.
 *   - True LRU: a hit re-inserts the entry at the Map tail (most
 *     recent); inserting beyond `maxEntries` evicts least-recently-used
 *     entries first.
 *   - A rejected promise always evicts itself (failures are retried by
 *     the next caller, never replayed from cache).
 *   - {@link PromiseLruCacheOptions.isCacheable} additionally evicts
 *     resolved "absence" sentinels (`null`/`undefined` tiles) when the
 *     caller supplies it; by default every resolved value stays cached.
 *   - `maxEntries: 0` disables caching — `getOrLoad` then simply runs
 *     the producer. Negative values clamp to `0`.
 *   - `onEvict` fires when an entry leaves the cache for capacity or
 *     explicit-removal reasons (with the resolved value, or once a
 *     still-pending entry settles); it does not fire for the silent
 *     self-eviction of rejections/absences above. Use it to release
 *     native resources such as decoded `ImageBitmap`s. Callback errors
 *     are swallowed: eviction must never break a request path.
 */

/** Options for {@link PromiseLruCache}. See the module header for semantics. */
export interface PromiseLruCacheOptions<V> {
  /**
   * Whether a resolved value may stay in the cache. Return `false` for
   * absence sentinels (`null`, `undefined`) so later calls retry.
   * Defaults to caching every resolved value.
   */
  isCacheable?: (value: V) => boolean;
  /**
   * Called with the resolved value when an entry is evicted for
   * capacity or explicitly removed (`delete`/`clear`/`deleteByPrefix`).
   * For a still-pending entry the call happens once it settles.
   */
  onEvict?: (value: V) => void;
}

/**
 * Bounded LRU cache of promises keyed by string. See the module header
 * for the invariants every previous hand-rolled cache now inherits.
 */
export class PromiseLruCache<V> {
  private readonly map = new Map<string, Promise<V>>();
  private readonly maxEntries: number;
  private readonly isCacheable: (value: V) => boolean;
  private readonly onEvict?: (value: V) => void;

  /**
   * @param maxEntries — capacity in entries (`0` disables caching).
   * @param options — absence predicate and eviction hook (see header).
   */
  constructor(maxEntries: number, options: PromiseLruCacheOptions<V> = {}) {
    this.maxEntries = Math.max(0, Math.floor(maxEntries) || 0);
    this.isCacheable = options.isCacheable ?? (() => true);
    this.onEvict = options.onEvict;
  }

  /** Number of entries currently held. */
  get size(): number {
    return this.map.size;
  }

  /** Return whether `key` is currently cached without altering LRU order. */
  has(key: string): boolean {
    return this.map.has(key);
  }

  /**
   * The cached promise for `key`, if any — refreshing its recency.
   * Used by call sites that must distinguish hits from misses for
   * their own accounting before deciding to load.
   */
  get(key: string): Promise<V> | undefined {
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
  getOrLoad(key: string, producer: () => Promise<V>): Promise<V> {
    if (this.maxEntries <= 0) {
      return invokeProducer(producer);
    }
    const existing = this.get(key);
    if (existing) return existing;

    const promise = invokeProducer(producer);
    this.map.set(key, promise);
    // Self-evict failures and (when configured) absence sentinels so
    // the next caller retries instead of replaying them. Silent: no
    // `onEvict` — there is no releasable value.
    promise.then(
      (value) => {
        if (!this.isCacheable(value) && this.map.get(key) === promise) {
          this.map.delete(key);
        }
      },
      () => {
        if (this.map.get(key) === promise) this.map.delete(key);
      },
    );
    // Trim least-recently-used entries (the just-inserted key is most
    // recent, so the loop always terminates on others first).
    while (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined || oldest === key) break;
      this.removeEntry(oldest, true);
    }
    return promise;
  }

  /**
   * Store a resolved value under `key`, refreshing recency and evicting
   * least-recently-used entries if over capacity. Useful when the value
   * is already known (e.g. a response body computed outside the cache).
   */
  set(key: string, value: V): void {
    if (this.maxEntries <= 0) return;
    if (this.map.has(key)) {
      this.map.delete(key);
    } else if (this.map.size >= this.maxEntries) {
      const oldest = this.map.keys().next().value;
      if (oldest !== undefined && oldest !== key) this.map.delete(oldest);
    }
    this.map.set(key, Promise.resolve(value));
  }

  /**
   * Remove `key` if present, notifying `onEvict`. Returns whether an
   * entry was present.
   */
  delete(key: string): boolean {
    return this.removeEntry(key, true);
  }

  /** Remove every entry whose key starts with `prefix`; returns the count. */
  deleteByPrefix(prefix: string): number {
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
  prune(shouldRemove: (key: string) => boolean): number {
    let removed = 0;
    for (const key of [...this.map.keys()]) {
      if (shouldRemove(key) && this.removeEntry(key, true)) removed++;
    }
    return removed;
  }

  /** Drop every entry, notifying `onEvict` for each. */
  clear(): void {
    for (const key of [...this.map.keys()]) {
      this.removeEntry(key, true);
    }
  }

  /** Remove one entry; optionally notify `onEvict` with its settled value. */
  private removeEntry(key: string, notify: boolean): boolean {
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
            // Eviction hooks must never break the request path.
          }
        },
        () => undefined,
      );
    }
    return true;
  }
}

/** Run `producer`, converting a synchronous throw into a rejected promise. */
function invokeProducer<V>(producer: () => Promise<V>): Promise<V> {
  try {
    return producer();
  } catch (err) {
    return Promise.reject(err);
  }
}
