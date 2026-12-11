/**
 * Direct CesiumJS imagery provider backed by PMTiles (integration Mode B).
 *
 * Unlike the Service Worker mode, Cesium calls `requestImage` on this
 * object and it fetches/decodes the exact tile through
 * `ShardedPMTilesSource`, so no SW registration or `pmtiles://` URL
 * rewriting is involved. Handles XYZ vs TMS request Y conventions.
 *
 * Performance invariants:
 *   - Raw tile bytes are cached by the archive (`tileCacheSize`), and
 *     this provider additionally caches the *decoded* `ImageBitmap` per
 *     tile (`tileCacheMaxEntries`, default 96): the archive cache alone
 *     still left Cesium re-decoding WebP/JPEG on every revisit after
 *     Cesium evicted its own texture cache. Cache values are promises
 *     (concurrent requests coalesce, failures/absences evict), hits
 *     refresh LRU recency, and evicted/disposed bitmaps are `close()`d.
 *     The same bitmap object may be handed to Cesium more than once;
 *     Cesium uploads it to a texture per use, which is safe.
 *   - Optional neighbour prefetch (`prefetchNeighbors`, default off):
 *     serving a tile also decodes its four same-level neighbours into
 *     the caches above, so axis-aligned pans hit warm entries. Off by
 *     default because speculative decodes cost bandwidth on misses.
 *   - Optional adaptive quality (`adaptiveQuality`, item 2 parity with
 *     the COG providers): the archive init and each uncached tile
 *     load are timed by the shared core controller; slow loads lower
 *     the served level cap and deeper requests are served from the
 *     capped ancestor tile (floor-division works in XYZ and TMS alike).
 *   - Observability: {@link getStats} snapshots the counters in
 *     `core/provider-stats.ts` (requests, cache hits/misses, adaptive
 *     rewrites, failures) for HUD/DevTools diagnostics.
 */
// Specific-module imports (not the `../core` barrel): keeps the
// `pmtiles` bundle entry's import graph free of the COG decoder, so
// PMTiles-only consumers never ship it (see `src/entries/pmtiles.ts`).
import {
  AdaptiveQualityController,
  AdaptiveQualityOptions,
  resolveAdaptiveQualityController,
} from '../core/adaptive-quality';
import {
  ProviderStatsCollector,
  ProviderStatsReport,
} from '../core/provider-stats';
import { PromiseLruCache } from '../core/promise-lru-cache';
import { ShardedPMTilesSource } from '../core/sharded-source';
import { YScheme } from '../core/types';
import {
  PanDirectionTracker,
  directionalNeighborCoords,
  scheduleTilePrefetch,
  tileGridBounds,
} from './tile-prefetch';
// Type-only Cesium imports (erased at build time): the namespace itself
// stays dependency-injected via the `cesium` option so consumers can
// supply any Cesium build (module, UMD global, or test fake).
import type {
  Credit,
  Event as CesiumEvent,
  Rectangle,
  TilingScheme,
} from 'cesium';

/**
 * Options for the direct (Mode B) PMTiles imagery provider.
 *
 * `tileWidth`/`tileHeight` are in pixels, `minimumLevel`/`maximumLevel`
 * are zoom levels, and `requestYScheme` states whether Cesium tile
 * requests use XYZ or TMS `y` addressing.
 */
export interface PMTilesImageryProviderOptions {
  source: ShardedPMTilesSource;
  /** Cesium namespace (e.g. `import * as Cesium from 'cesium'`). */
  cesium: typeof import('cesium');
  /** Tiling scheme override (defaults to `new cesium.WebMercatorTilingScheme()`). */
  tilingScheme?: TilingScheme;
  /** Y-axis convention of the tiling scheme requests (default: `'xyz'`). */
  requestYScheme?: YScheme;
  tileWidth?: number;
  tileHeight?: number;
  minimumLevel?: number;
  maximumLevel?: number;
  rectangle?: Rectangle;
  credit?: string;
  /**
   * Maximum decoded `ImageBitmap`s kept in the tile cache (default: 96;
   * `0` disables). Keyed by requested `(level, x, y)`. Each entry is a
   * 256×256 bitmap (~256 KiB decoded), so 96 entries bound ~24 MiB.
   * Evicted bitmaps are closed to release their decoded buffers.
   */
  tileCacheMaxEntries?: number;
  /**
   * Prefetch the four same-level neighbour tiles after every served
   * tile (default: `false`). Trades up to 4 speculative decodes per
   * tile for pan latency; enable only when bandwidth is plentiful or
   * tiles are known to be re-read (e.g. local/shared datasets).
   */
  prefetchNeighbors?: boolean;
  /**
   * Bandwidth-aware adaptive quality (opt-in, parity with the COG
   * imagery provider): time the archive init and each uncached tile
   * fetch/decode; slow loads lower the served level cap (one level
   * per slow load, two per severe load) and requests deeper than the
   * cap are served from the capped ancestor tile, upscaled by Cesium.
   * `true` uses the defaults (slow > 1500 ms); pass an options object
   * to tune thresholds (`targetTileMs`, `severeTileMs`,
   * `minimumLevel`, `allowUpgrade`, injectable `now`) or a shared
   * {@link AdaptiveQualityController}. The effective cap is mirrored
   * on the public `maximumLevel` property.
   */
  adaptiveQuality?: boolean | AdaptiveQualityController | AdaptiveQualityOptions;
}

/**
 * Direct CesiumJS ImageryProvider backed by `ShardedPMTilesSource` (Mode B, no Service Worker).
 */
export class PMTilesImageryProvider {
  readonly source: ShardedPMTilesSource;
  readonly tilingScheme: TilingScheme;
  readonly tileWidth: number;
  readonly tileHeight: number;
  readonly minimumLevel: number;
  /**
   * Deepest level served. Starts at the `maximumLevel` option; the
   * adaptive-quality controller (when enabled) lowers it as slow
   * loads are observed — read it fresh rather than caching the value.
   */
  maximumLevel: number;
  /** Adaptive-quality controller, or `undefined` when not opted in. */
  readonly adaptiveQuality?: AdaptiveQualityController;
  readonly rectangle: Rectangle;
  readonly credit: Credit | undefined;
  readonly hasAlphaChannel = true;
  readonly errorEvent: CesiumEvent;
  readonly ready = true;
  readonly readyPromise: Promise<boolean>;

  private readonly requestYScheme: YScheme;
  /** Configured `maximumLevel` ceiling the adaptive cap can never exceed. */
  private readonly configuredMaximumLevel: number;
  private emptyTilePromise?: Promise<ImageBitmap>;
  private readonly prefetchNeighbors: boolean;
  /** Pan-direction tracker: favours prefetch along the movement direction. */
  private readonly panTracker = new PanDirectionTracker();
  /**
   * Decoded bitmaps by `${level}/${x}/${y}` request coordinates.
   * Absences (`undefined`) and failures self-evict; evicted bitmaps are
   * `close()`d via the cache's `onEvict` hook.
   */
  private readonly bitmapCache: PromiseLruCache<ImageBitmap | undefined>;
  /** Observability counters (see `core/provider-stats.ts`); read via {@link getStats}. */
  private readonly _stats = new ProviderStatsCollector();

  constructor(options: PMTilesImageryProviderOptions) {
    const Cesium = options.cesium;
    this.source = options.source;
    this.tilingScheme = options.tilingScheme ?? new Cesium.WebMercatorTilingScheme();
    this.tileWidth = options.tileWidth ?? 256;
    this.tileHeight = options.tileHeight ?? 256;
    this.minimumLevel = options.minimumLevel ?? 0;
    this.maximumLevel = options.maximumLevel ?? 20;
    this.configuredMaximumLevel = this.maximumLevel;
    this.adaptiveQuality = resolveAdaptiveQualityController(options.adaptiveQuality, {
      initialMaximumLevel: this.maximumLevel,
      minimumLevel: this.minimumLevel,
    });
    this.rectangle = options.rectangle ?? this.tilingScheme.rectangle;
    this.credit = options.credit ? new Cesium.Credit(options.credit) : undefined;
    this.errorEvent = new Cesium.Event();
    this.requestYScheme = options.requestYScheme ?? 'xyz';
    this.bitmapCache = new PromiseLruCache<ImageBitmap | undefined>(
      Math.max(0, options.tileCacheMaxEntries ?? 96),
      {
        isCacheable: (bitmap) => bitmap !== undefined,
        // Release the decoded buffer once settled; Cesium uploads a
        // bitmap promptly after `requestImage` resolves, so by the
        // time a later tile evicts this entry the upload is done.
        onEvict: (bitmap) => PMTilesImageryProvider.closeBitmap(bitmap),
      },
    );
    this.prefetchNeighbors = options.prefetchNeighbors ?? false;

    // The archive init (first Range requests of the session) is the
    // adaptive-quality controller's first timing signal, exactly like
    // the COG metadata read; cached tile revisits stay unmeasured.
    const init = (): Promise<boolean> => this.source.init().then(() => true);
    const aq = this.adaptiveQuality;
    this.readyPromise = aq
      ? (async () => {
          try {
            return await aq.measure(init);
          } finally {
            this.syncAdaptiveMaximumLevel();
          }
        })()
      : init();
  }

  /** Mirror the adaptive-quality cap onto the public `maximumLevel`. */
  private syncAdaptiveMaximumLevel(): void {
    if (this.adaptiveQuality) {
      this.maximumLevel = Math.min(this.configuredMaximumLevel, this.adaptiveQuality.maximumLevel);
    }
  }

  getTileCredits(): Credit[] {
    return [];
  }

  /** Close a decoded bitmap when it exposes the standard `close()` release. */
  private static closeBitmap(bitmap: ImageBitmap | undefined): void {
    try {
      (bitmap as ImageBitmap | undefined)?.close?.();
    } catch {
      // Already closed / foreign bitmap: releasing is best-effort.
    }
  }

  /**
   * Fetch + decode one tile through the decoded-bitmap cache.
   * Returns `undefined` when the archive has no such tile.
   */
  private loadDecodedTile(
    x: number,
    y: number,
    level: number,
  ): Promise<ImageBitmap | undefined> {
    const key = `${level}/${x}/${y}`;
    // Stats: an existing entry (settled or in-flight — concurrent
    // callers coalesce onto it) is a hit, a new fetch/decode a miss.
    // Prefetch warmings flow through here too and are counted alike;
    // `requests` (in `requestImage`) counts Cesium calls only.
    if (this.bitmapCache.get(key)) this._stats.recordCacheHit();
    else this._stats.recordCacheMiss();
    const load = async (): Promise<ImageBitmap | undefined> => {
      const tile = await this.source.getTile(level, x, y, this.requestYScheme);
      if (!tile) return undefined;
      const mime =
        tile.tileType === 4
          ? 'image/webp'
          : tile.tileType === 3
            ? 'image/jpeg'
            : 'image/png';
      const blob = new Blob([tile.data], { type: mime });
      return createImageBitmap(blob);
    };
    // Only the actual fetch+decode is timed (cache hits reuse the
    // loader's promise, so revisits are never re-observed).
    const aq = this.adaptiveQuality;
    return this.bitmapCache.getOrLoad(key, async () => {
      if (!aq) return load();
      try {
        return await aq.measure(load);
      } finally {
        this.syncAdaptiveMaximumLevel();
      }
    });
  }

  /** Warm the four same-level neighbours of a served tile (opt-in). */
  private scheduleNeighborPrefetch(x: number, y: number, level: number): void {
    if (!this.prefetchNeighbors) return;
    if (level < this.minimumLevel || level > this.maximumLevel) return;
    this.panTracker.observe(x, y, level);
    const bounds = tileGridBounds(this.tilingScheme, level, 'web-mercator');
    const coords = directionalNeighborCoords(x, y, level, bounds, this.panTracker.direction());
    scheduleTilePrefetch(coords, (px, py, plevel) => this.loadDecodedTile(px, py, plevel));
  }

  async requestImage(x: number, y: number, level: number): Promise<ImageBitmap | undefined> {
    this._stats.recordRequest();
    // Adaptive quality: requests deeper than the current cap are
    // served from the capped ancestor tile (Cesium upscales it over
    // the requested footprint). Floor-division by 2^shift is the
    // quadtree parent in both XYZ and TMS row conventions, so the
    // rewrite is safe for either `requestYScheme`.
    const aq = this.adaptiveQuality;
    if (aq?.isCapped(level)) {
      this._stats.recordAdaptiveCappedRequest();
      const cappedLevel = aq.maximumLevel;
      const shift = level - cappedLevel;
      x = Math.floor(x / 2 ** shift);
      y = Math.floor(y / 2 ** shift);
      level = cappedLevel;
    }
    let bitmap: ImageBitmap | undefined;
    try {
      bitmap = await this.loadDecodedTile(x, y, level);
    } catch (err) {
      this._stats.recordFailure();
      throw err;
    }
    if (!bitmap) {
      if (typeof ImageData !== 'undefined' && typeof createImageBitmap === 'function') {
        this.emptyTilePromise ??= createImageBitmap(new ImageData(1, 1));
        return this.emptyTilePromise;
      }
      return undefined;
    }
    this.scheduleNeighborPrefetch(x, y, level);
    return bitmap;
  }

  /**
   * Observability snapshot (see `core/provider-stats.ts`): Cesium-facing
   * request count, decoded-bitmap cache hits/misses (prefetch warmings
   * included), adaptive-cap rewrites and failures, plus the effective
   * `maximumLevel` right now. A copy — mutating it is harmless.
   */
  getStats(): ProviderStatsReport {
    return { ...this._stats.snapshot(), maximumLevel: this.maximumLevel };
  }

  /**
   * Drop the decoded-bitmap cache, closing every settled bitmap.
   * Pending decodes close as they settle. The provider should not be
   * used afterwards (Cesium holds no reference to it once removed).
   */
  dispose(): void {
    // `clear()` notifies `onEvict`, closing every bitmap as it settles.
    this.bitmapCache.clear();
    this.emptyTilePromise = undefined;
  }
}
