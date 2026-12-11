/**
 * @module core/native-coords-cache
 *
 * Purpose:
 *   Cache of per-pixel native-CRS coordinates computed by
 *   `computeTileNativeCoords` (core/cog-rasterize.ts). Computing those
 *   coordinates is a O(width × height) trigonometric loop (lon/lat →
 *   Mercator → native CRS metres) that runs on every Cesium imagery tile
 *   request. Neighbouring pan/zoom often re-request the same tile, so
 *   keeping the `(nativeCoords, bbox)` pair in a small LRU avoids
 *   recomputing it entirely.
 *
 * Data flow:
 *   provider -> `get(key)` -> cached `{nativeCoords, bbox}` or a fresh
 *   `computeTileNativeCoords` result stored via `set(key, value)`.
 *
 * Key design decisions / invariants:
 *   - Values are plain objects (not promises): no async coalescing needed,
 *     the computation is synchronous and cheap enough to run once.
 *   - True LRU: hits refresh recency; inserting beyond `maxEntries`
 *     evicts least-recently-used entries first.
 *   - `maxEntries: 0` disables caching.
 *   - Entries hold `Float32Array`s (2 × width × height floats). Default
 *     capacity 256 bounds memory to roughly 256 × 256 × 256 × 2 × 4 ≈
 *     134 MiB in the worst case; lower on memory-constrained clients.
 */

/** One cached native-coordinate computation result. */
export interface NativeCoordsCacheEntry {
  /** Interleaved Float32 `(x, y)` pairs, row-major, length `w * h * 2`. */
  readonly nativeCoords: Float32Array;
  /** Native-CRS bounding box of the pairs. */
  readonly bbox: { minX: number; minY: number; maxX: number; maxY: number };
}

/** Options for {@link NativeCoordsCache}. */
export interface NativeCoordsCacheOptions {
  /** Maximum cached entries (default: 256; `0` disables). */
  maxEntries?: number;
}

/**
 * Bounded LRU cache of native-coordinate computations keyed by tile
 * coordinates (`${level}/${x}/${y}`). See the module header for the
 * invariants.
 */
export class NativeCoordsCache {
  private readonly cache = new Map<string, NativeCoordsCacheEntry>();
  private readonly maxEntries: number;

  constructor(options: NativeCoordsCacheOptions = {}) {
    this.maxEntries = Math.max(0, Math.floor(options.maxEntries ?? 256) || 0);
  }

  /** Number of entries currently held (for tests/diagnostics). */
  get size(): number {
    return this.cache.size;
  }

  /**
   * Return the cached entry for `key`, refreshing its recency
   * (true LRU), or `undefined` on a miss.
   */
  get(key: string): NativeCoordsCacheEntry | undefined {
    const existing = this.cache.get(key);
    if (existing) {
      this.cache.delete(key);
      this.cache.set(key, existing);
    }
    return existing;
  }

  /** Store `value` under `key`, evicting least-recently-used entries if over capacity. */
  set(key: string, value: NativeCoordsCacheEntry): void {
    if (this.maxEntries <= 0) return;
    if (this.cache.has(key)) {
      this.cache.delete(key);
    } else if (this.cache.size >= this.maxEntries) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined && oldest !== key) this.cache.delete(oldest);
    }
    this.cache.set(key, value);
  }

  /** Remove `key` if present. Returns whether an entry was present. */
  delete(key: string): boolean {
    return this.cache.delete(key);
  }

  /** Drop every entry. */
  clear(): void {
    this.cache.clear();
  }
}
