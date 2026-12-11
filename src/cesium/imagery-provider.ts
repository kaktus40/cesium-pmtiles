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
 */
// Specific-module imports (not the `../core` barrel): keeps the
// `pmtiles` bundle entry's import graph free of the COG decoder, so
// PMTiles-only consumers never ship it (see `src/entries/pmtiles.ts`).
import { PromiseLruCache } from '../core/promise-lru-cache';
import { ShardedPMTilesSource } from '../core/sharded-source';
import { YScheme } from '../core/types';
import {
  PanDirectionTracker,
  directionalNeighborCoords,
  scheduleTilePrefetch,
  tileGridBounds,
} from './tile-prefetch';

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
  cesium: any;
  /** Tiling scheme override (defaults to `new cesium.WebMercatorTilingScheme()`). */
  tilingScheme?: any;
  /** Y-axis convention of the tiling scheme requests (default: `'xyz'`). */
  requestYScheme?: YScheme;
  tileWidth?: number;
  tileHeight?: number;
  minimumLevel?: number;
  maximumLevel?: number;
  rectangle?: any;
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
}

/**
 * Direct CesiumJS ImageryProvider backed by `ShardedPMTilesSource` (Mode B, no Service Worker).
 */
export class PMTilesImageryProvider {
  readonly source: ShardedPMTilesSource;
  readonly tilingScheme: any;
  readonly tileWidth: number;
  readonly tileHeight: number;
  readonly minimumLevel: number;
  readonly maximumLevel: number;
  readonly rectangle: any;
  readonly credit: any;
  readonly hasAlphaChannel = true;
  readonly errorEvent: any;
  readonly ready = true;
  readonly readyPromise: Promise<boolean>;

  private readonly requestYScheme: YScheme;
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

  constructor(options: PMTilesImageryProviderOptions) {
    const Cesium = options.cesium;
    this.source = options.source;
    this.tilingScheme = options.tilingScheme ?? new Cesium.WebMercatorTilingScheme();
    this.tileWidth = options.tileWidth ?? 256;
    this.tileHeight = options.tileHeight ?? 256;
    this.minimumLevel = options.minimumLevel ?? 0;
    this.maximumLevel = options.maximumLevel ?? 20;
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

    this.readyPromise = this.source.init().then(() => true);
  }

  getTileCredits(): any[] {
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
    return this.bitmapCache.getOrLoad(
      key,
      async (): Promise<ImageBitmap | undefined> => {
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
      },
    );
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
    const bitmap = await this.loadDecodedTile(x, y, level);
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
