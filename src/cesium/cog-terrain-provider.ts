/**
 * @module cesium/cog-terrain-provider
 *
 * Purpose:
 *   CesiumJS TerrainProvider that streams terrain elevation directly from a
 *   single-band numeric Cloud Optimized GeoTIFF (DEM COG; Float32 is the
 *   recommended encoding) via HTTP Range requests — no backend, no
 *   quantized-mesh tile pyramid required.
 *
 * Data flow:
 *   1. Constructor receives a DEM COG URL and a RangeFetcher.
 *   2. `initialize()` reads the COG header/IFDs (`readCogMetadata`, or the
 *      worker's `readMetadata` in Phase 3+ mode), validates the COG is
 *      single-band numeric and EPSG:4326-georeferenced (tags 33550/33922),
 *      and registers tile availability over the COG extent for Cesium levels.
 *   3. `requestTileGeometry(x, y, level)` (GeographicTilingScheme):
 *      maps the Cesium tile rectangle to COG pixels, picks the matching
 *      overview level (`selectOverview`), fetches only the needed internal
 *      COG tiles via Range (`decodeCogTileFloat32`), bilinearly resamples
 *      them onto a `width`×`height` heightmap grid (default 65×65), and
 *      returns a `Cesium.HeightmapTerrainData`.
 *
 * Key design decisions / invariants:
 *   - Zero external dependency: COG decoding is pure TypeScript in
 *     `src/core/` (None/LZW/Deflate/PackBits/ZSTD/JPEG/WebP; predictors
 *     1/2/3; tiled or stripped; either byte order; BigTIFF).
 *   - Any numeric single-band DEM works (signed/unsigned integers, Float32,
 *     Float64, half-floats) — samples are converted to Float32 heights;
 *     Float32 DEMs remain the recommended input.
 *   - Heightmap buffer order matches Cesium's convention (verified against
 *     Cesium's `createVerticesFromHeightmap` worker): index 0 is the
 *     north-west corner, rows increase southward — the same order as COG
 *     pixels, so no vertical flip is needed.
 *   - No-data handling: samples equal to the GDAL_NODATA value (tag 42113)
 *     or NaN are treated as missing. Bilinear sampling averages the valid
 *     neighbours only; fully missing samples fall back to the tile minimum
 *     height (flat skirt), so partial DEM coverage degrades gracefully.
 *   - GeographicTilingScheme (not WebMercator) to match `PMTilesTerrainProvider`
 *     in this package and Cesium's default terrain grid.
 *   - The COG must be EPSG:4326 (degrees). Projected COGs (e.g. EPSG:3857)
 *     are rejected by the georeferencing check — reproject with GDAL first.
 *   - Heightmap only: generating quantized-mesh payloads on the fly from a
 *     DEM grid in the browser proved impractical (CPU-heavy mesh
 *     simplification per tile), so this provider always returns
 *     `Cesium.HeightmapTerrainData`. (Reading pre-tiled quantized-mesh
 *     PMTiles remains available via `PMTilesTerrainProvider`.)
 *   - Phase 3+: `cogWorkerDecoder`/`cogWorkerUrl` move metadata parsing
 *     and tile decompression to a Web Worker (`core/cog-worker.ts`);
 *     results return transferable. Without a worker everything runs on
 *     the main thread.
 *   - Decoded internal DEM tiles are cached (promise LRU, see
 *     `tileCacheMaxEntries`) and a Cesium tile's covering COG tiles are
 *     decoded in parallel, so panning/zooming across neighbouring Cesium
 *     tiles reuses already-decoded heights instead of re-fetching them.
 *   - Optional same-level neighbour prefetch (`prefetchNeighbors`,
 *     default off) warms that height cache for axis-aligned pans; with
 *     a worker pool (`cogWorkerPoolSize`) decodes run in parallel
 *     across workers. Both are opt-in bandwidth/CPU trade-offs.
 */

import {
  AdaptiveQualityController,
  AdaptiveQualityOptions,
  resolveAdaptiveQualityController,
} from '../core/adaptive-quality';
import {
  CogIdbCache,
  CogIdbCacheOptions,
  resolveCogIdbCache,
} from '../core/cog-idb-cache';
import {
  ProviderStatsCollector,
  ProviderStatsReport,
} from '../core/provider-stats';
import { PromiseLruCache } from '../core/promise-lru-cache';
import { RangeFetcher } from '../core/range-fetcher';
import { sampleBilinearHeightGrid } from '../core/cog-rasterize';
import { readCogMetadata, decodeCogTileFloat32 } from '../core/cog-decoder';
import { cogExtentToPixels, getCogBounds, getCogCrs, selectOverview } from '../core/cog-geo';
import { TiffMetadata } from '../core/cog-types';
import { CogWorkerDecoderLike } from '../core/cog-worker';
import { createCogWorkerDecoderForUrl } from '../core/cog-worker-pool';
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
  HeightmapTerrainData,
  TileAvailability,
  TilingScheme,
} from 'cesium';

/**
 * Options for constructing a CogTerrainProvider.
 */
export interface CogTerrainProviderOptions {
  /** URL of the single-band numeric DEM COG (.tif / .cog.tif); Float32 recommended. */
  url: string;
  /** Cesium namespace (e.g. `import * as Cesium from 'cesium'`). */
  cesium: typeof import('cesium');
  /** RangeFetcher instance for HTTP Range requests. */
  rangeFetcher: RangeFetcher;
  /** Heightmap grid width in samples (default: 65). */
  width?: number;
  /** Heightmap grid height in samples (default: 65). */
  height?: number;
  /** Lowest Cesium level to serve (default: 0). */
  minimumLevel?: number;
  /**
   * Highest Cesium level to serve. Default: derived from the COG pixel size —
   * the deepest level whose tile width (degrees) is still >= one COG pixel,
   * clamped to [minimumLevel, 18].
   */
  maximumLevel?: number;
  /** Optional credit string shown in the Cesium credit widget. */
  credit?: string;
  /**
   * Phase 3: decode internal COG tiles in a Web Worker instead of the main
   * thread. Provide an existing decoder (`CogWorkerDecoder` or
   * `CogWorkerPool` — both {@link CogWorkerDecoderLike})…
   */
  cogWorkerDecoder?: CogWorkerDecoderLike;
  /**
   * …or the URL of the built worker script (`dist/cog-worker.js`), from
   * which a decoder is created and owned by this provider.
   * `dispose()` terminates internally created worker(s).
   */
  cogWorkerUrl?: string | URL;
  /**
   * Workers created for `cogWorkerUrl` (default: 1; >1 spreads decodes
   * over a worker pool, 2–4 suits typical cores). Ignored when
   * `cogWorkerDecoder` is supplied.
   */
  cogWorkerPoolSize?: number;
  /**
   * Prefetch the four same-level neighbour tiles after every served
   * tile (default: `false`), warming the height cache for pans.
   * Neighbours outside the DEM extent/availability are skipped.
   */
  prefetchNeighbors?: boolean;
  /**
   * Maximum number of decoded internal DEM tiles kept in the height cache
   * (default: 96; `0` disables caching). Neighbouring Cesium tiles usually
   * share internal COG tiles, so a warm cache turns pan/zoom requests into
   * cache hits instead of new Range fetches + decodes. Each cached tile is
   * a Float32 grid of the COG's internal tile size (512x512 ≈ 1 MiB), so
   * lower this on memory-constrained clients.
   */
  tileCacheMaxEntries?: number;
  /**
   * Persistent cross-reload cache (IMPROVEMENTS 2.2): store parsed
   * metadata and decoded Float32 height tiles in IndexedDB (with TTL
   * + ETag invalidation) so page reloads cost no Range requests for
   * already-seen DEM tiles. `true` uses the default database; an
   * options object or a {@link CogIdbCache} instance customises it.
   * Default: off. Falls back silently to in-memory-only when
   * IndexedDB is unavailable.
   */
  idbCache?: boolean | CogIdbCache | CogIdbCacheOptions;
  /**
   * Optional vertical datum / geoid undulation offset in metres added to
   * orthometric DEM heights to convert to WGS84 ellipsoidal heights
   * (`H_ellipsoidal = H_orthometric + geoidOffsetMeters`). Accepts a constant
   * number or `(lonDeg, latDeg) => offsetMeters`.
   */
  geoidOffsetMeters?: number | ((lonDeg: number, latDeg: number) => number);
  /**
   * Bandwidth-aware adaptive quality (IMPROVEMENTS 2.3, opt-in):
   * measure the first Range requests (metadata) and tile loads; when
   * loads are slow, cap the served zoom level (one level per slow
   * load, two per severe load; also clamped by the pixel-derived
   * maximum). Requests above the cap report no tile data / return
   * `undefined`, so Cesium falls back to the parent terrain instead
   * of streaming deep levels over a slow link. `true` uses the
   * defaults (slow > 1500 ms); pass an options object to tune
   * thresholds (`targetTileMs`, `severeTileMs`, `minimumLevel`,
   * `allowUpgrade`) or a shared {@link AdaptiveQualityController}.
   */
  adaptiveQuality?: boolean | AdaptiveQualityController | AdaptiveQualityOptions;
}

/**
 * Direct CesiumJS TerrainProvider backed by a numeric single-band DEM COG
 * (Float32 recommended; signed/unsigned integers, Float64 and half-floats
 * are converted to Float32 heights).
 *
 * Usage example:
 * ```ts
 * import { CogTerrainProvider } from 'cesium-pmtiles';
 * import { RangeFetcher } from 'cesium-pmtiles/core';
 *
 * const fetcher = new RangeFetcher();
 * const terrain = new CogTerrainProvider({
 *   url: './data/dem.cog.tif',
 *   cesium: Cesium,
 *   rangeFetcher: fetcher,
 * });
 * await terrain.readyPromise;
 * viewer.terrainProvider = terrain;
 * ```
 *
 * Generate a suitable COG from any DEM raster with GDAL, e.g.:
 * ```bash
 * gdal_translate -of COG -co COMPRESS=DEFLATE -co PREDICTOR=3 \
 *   -co BLOCKSIZE=256 -co OVERVIEW_RESAMPLING=AVERAGE dem.tif dem.cog.tif
 * ```
 */
export class CogTerrainProvider {
  readonly url: string;
  readonly cesium: typeof import('cesium');
  readonly rangeFetcher: RangeFetcher;
  /** Heightmap grid width in samples per tile. */
  readonly width: number;
  /** Heightmap grid height in samples per tile. */
  readonly height: number;
  readonly tilingScheme: TilingScheme;
  readonly errorEvent: CesiumEvent;
  readonly credit: Credit | undefined;
  readonly hasWaterMask = false;
  readonly hasVertexNormals = false;
  readonly availability: TileAvailability;
  ready = false;
  readonly readyPromise: Promise<boolean>;
  /** Off-main-thread tile decoder when Phase 3 worker mode is enabled. */
  readonly workerDecoder?: CogWorkerDecoderLike;
  /**
   * Persistent IndexedDB cache backing this provider (2.2), or
   * `undefined` when the `idbCache` option was not supplied. Survives
   * `dispose()` (that is its purpose); use `idbCache.clear()` /
   * `deleteByUrl()` to drop stored data explicitly.
   */
  readonly idbCache?: CogIdbCache;
  /**
   * Adaptive-quality controller (2.3), or `undefined` when not opted
   * in. Its effective maximum level also caps the pixel-derived
   * `maximumLevel` (see `initialize()` / `getTileDataAvailable`).
   */
  readonly adaptiveQuality?: AdaptiveQualityController;
  private readonly _ownsWorkerDecoder: boolean;
  private readonly _prefetchNeighbors: boolean;
  /** Pan-direction tracker: favours prefetch along the movement direction. */
  private readonly _panTracker = new PanDirectionTracker();

  private readonly minimumLevel: number;
  private maximumLevel: number;
  private readonly geoidOffsetMeters?: number | ((lonDeg: number, latDeg: number) => number);
  /**
   * Decoded internal DEM tiles keyed by `${overviewLevel}#${tx},${ty}`.
   * Concurrent requests coalesce; rejected decodes self-evict.
   */
  private readonly _heightTileCache: PromiseLruCache<{
    width: number;
    height: number;
    heights: Float32Array;
  }>;
  /** Observability counters (see `core/provider-stats.ts`); read via {@link getStats}. */
  private readonly _stats = new ProviderStatsCollector();
  private _metadata: TiffMetadata | null = null;
  private _bounds: { west: number; south: number; east: number; north: number } | undefined;

  constructor(options: CogTerrainProviderOptions) {
    const Cesium = options.cesium;
    this.cesium = Cesium;
    this.url = options.url;
    this.rangeFetcher = options.rangeFetcher;
    this.width = options.width ?? 65;
    this.height = options.height ?? 65;
    this.minimumLevel = options.minimumLevel ?? 0;
    this.maximumLevel = options.maximumLevel ?? 18;
    this.geoidOffsetMeters = options.geoidOffsetMeters;
    this._heightTileCache = new PromiseLruCache(Math.max(0, options.tileCacheMaxEntries ?? 96));
    this.tilingScheme = new Cesium.GeographicTilingScheme();
    this.errorEvent = new Cesium.Event();
    this.credit = options.credit ? new Cesium.Credit(options.credit) : undefined;
    this._ownsWorkerDecoder = !options.cogWorkerDecoder && options.cogWorkerUrl !== undefined;
    this.workerDecoder =
      options.cogWorkerDecoder ??
      (options.cogWorkerUrl !== undefined
        ? createCogWorkerDecoderForUrl(options.cogWorkerUrl, options.cogWorkerPoolSize ?? 1)
        : undefined);
    this.idbCache = resolveCogIdbCache(options.idbCache);
    this.adaptiveQuality = resolveAdaptiveQualityController(options.adaptiveQuality, {
      initialMaximumLevel: this.maximumLevel,
      minimumLevel: this.minimumLevel,
    });
    this._prefetchNeighbors = options.prefetchNeighbors ?? false;
    this.availability = new Cesium.TileAvailability(this.tilingScheme, 22);

    this.readyPromise = this.initialize();
  }

  /**
   * Read DEM metadata: persistent cache first (2.2 hit = zero network),
   * else in the worker when configured, else main thread; fresh parses
   * are stored in the persistent cache when enabled.
   */
  private async readMetadata(url: string): Promise<TiffMetadata> {
    const idb = this.idbCache;
    if (idb) {
      const hit = await idb.getMetadata(url);
      if (hit) return hit;
    }
    const load = (): Promise<TiffMetadata> =>
      this.workerDecoder
        ? this.workerDecoder.readMetadata(url)
        : readCogMetadata(url, this.rangeFetcher);
    // The first Range requests of a session: time them for the
    // adaptive-quality controller (cached hits above stay unmeasured).
    const metadata = this.adaptiveQuality
      ? await this.adaptiveQuality.measure(load)
      : await load();
    if (idb) await idb.putMetadata(url, metadata);
    this.syncAdaptiveMaximumLevel();
    return metadata;
  }

  /** Lower `maximumLevel` to the adaptive-quality cap when it is deeper. */
  private syncAdaptiveMaximumLevel(): void {
    const aq = this.adaptiveQuality;
    if (aq) {
      this.maximumLevel = Math.min(this.maximumLevel, aq.maximumLevel);
    }
  }

  /**
   * Read COG metadata, validate suitability, and register availability.
   * Rejects (via `readyPromise`) when the COG is not a georeferenced,
   * single-band Float32 DEM.
   */
  private async initialize(): Promise<boolean> {
    const metadata = await this.readMetadata(this.url);
    const bits = metadata.bitsPerSample[0] ?? 0;
    const numericDepths = [1, 2, 4, 8, 16, 32, 64];
    if (!numericDepths.includes(bits)) {
      throw new Error(
        `CogTerrainProvider requires a numeric single-band DEM COG. ` +
          `Got ${bits}-bit samples with SampleFormat ${metadata.sampleFormat[0]}. ` +
          'Convert with: gdal_translate -ot Float32 -of COG ...',
      );
    }
    if (metadata.samplesPerPixel !== 1) {
      throw new Error(
        `CogTerrainProvider requires a single-band DEM COG. Got ${metadata.samplesPerPixel} bands.`,
      );
    }
    // Projected DEMs (origin/pixelScale in metres) would be misread as
    // degrees below: reject them explicitly (reproject to EPSG:4326 first).
    const crs = getCogCrs(metadata);
    if (crs.kind !== 'geographic') {
      throw new Error(
        `CogTerrainProvider requires an EPSG:4326 (degrees) DEM COG. Got CRS kind ` +
          `'${crs.kind}'${crs.epsg !== undefined ? ` (EPSG:${crs.epsg})` : ''}: ` +
          'reproject the DEM to EPSG:4326 first (gdalwarp -t_srs EPSG:4326 -of COG ...).',
      );
    }
    const bounds = getCogBounds(metadata);
    if (!bounds || !metadata.pixelScale || metadata.pixelScale.x <= 0) {
      throw new Error(
        'CogTerrainProvider requires a georeferenced COG in EPSG:4326 ' +
          '(ModelPixelScale tag 33550 + ModelTiepoint tag 33922).',
      );
    }
    this._metadata = metadata;
    this._bounds = bounds;

    // Deepest useful level: tile width (degrees) still >= ~1 COG pixel.
    // 360 / 2^level >= pixelScale.x  =>  level <= log2(360 / pixelScale.x).
    const derivedMax = Math.floor(Math.log2(360 / metadata.pixelScale.x));
    this.maximumLevel = Math.max(
      this.minimumLevel,
      Math.min(18, Math.min(this.maximumLevel, Number.isFinite(derivedMax) ? derivedMax : 18)),
    );
    // Adaptive quality (2.3): the pixel-derived limit becomes the
    // controller's ceiling — slow first loads may already cap below
    // it, and later tile loads lower `maximumLevel` via
    // `syncAdaptiveMaximumLevel` (availability below registers only
    // up to the capped level).
    if (this.adaptiveQuality) {
      this.adaptiveQuality.setInitialMaximumLevel(this.maximumLevel);
      this.syncAdaptiveMaximumLevel();
    }

    // Register availability: every tiling-scheme tile intersecting the COG
    // extent, for each served level.
    const Cesium = this.cesium;
    for (let level = this.minimumLevel; level <= this.maximumLevel; level++) {
      const nw = this.tilingScheme.positionToTileXY(
        new Cesium.Cartographic(
          (bounds.west * Math.PI) / 180,
          (bounds.north * Math.PI) / 180,
        ),
        level,
      );
      const se = this.tilingScheme.positionToTileXY(
        new Cesium.Cartographic(
          (bounds.east * Math.PI) / 180,
          (bounds.south * Math.PI) / 180,
        ),
        level,
      );
      const minX = Math.min(nw.x, se.x);
      const maxX = Math.max(nw.x, se.x);
      const minY = Math.min(nw.y, se.y);
      const maxY = Math.max(nw.y, se.y);
      this.availability.addAvailableTileRange(level, minX, minY, maxX, maxY);
    }

    this.ready = true;
    return true;
  }

  /**
   * Cesium calls this to decide whether a tile exists before requesting it.
   */
  getTileDataAvailable(x: number, y: number, level: number): boolean {
    if (!this.ready) return false;
    if (level < this.minimumLevel || level > this.maximumLevel) return false;
    return this.availability.isTileAvailable(level, x, y);
  }

  /**
   * Maximum geometric error for a level, estimated from the heightmap grid
   * size (same formula as Cesium's built-in providers).
   */
  getLevelMaximumGeometricError(level: number): number {
    return this.cesium.TerrainProvider.getEstimatedLevelZeroGeometricErrorForAHeightmap(
      this.tilingScheme.ellipsoid,
      this.width,
      this.tilingScheme.getNumberOfXTilesAtLevel(0),
    ) / (1 << level);
  }

  /**
   * Request terrain geometry for one Cesium tile: fetch the overlapping COG
   * internal tiles (at the overview level matching `level`) and resample
   * them into a `width`×`height` heightmap.
   *
   * @returns `HeightmapTerrainData`, or `undefined` when the tile does not
   *          intersect the COG extent (Cesium then falls back gracefully).
   */
  async requestTileGeometry(
    x: number,
    y: number,
    level: number,
  ): Promise<HeightmapTerrainData | undefined> {
    this._stats.recordRequest();
    if (this.adaptiveQuality?.isCapped(level)) {
      this._stats.recordAdaptiveCappedRequest();
    }
    let result: HeightmapTerrainData | undefined;
    try {
      result = await this.loadTileGeometry(x, y, level);
    } catch (err) {
      this._stats.recordFailure();
      throw err;
    }
    this.scheduleNeighborPrefetch(x, y, level);
    return result;
  }

  /** Warm same-level neighbours (opt-in) through the height cache. */
  private scheduleNeighborPrefetch(x: number, y: number, level: number): void {
    if (!this._prefetchNeighbors) return;
    if (level < this.minimumLevel || level > this.maximumLevel) return;
    this._panTracker.observe(x, y, level);
    const bounds = tileGridBounds(this.tilingScheme, level, 'geographic');
    const coords = directionalNeighborCoords(
      x,
      y,
      level,
      bounds,
      this._panTracker.direction(),
    ).filter((c) =>
      this.getTileDataAvailable(c.x, c.y, c.level),
    );
    scheduleTilePrefetch(coords, (px, py, plevel) => this.loadTileGeometry(px, py, plevel));
  }

  /**
   * Timed front-end of {@link loadTileGeometryNow}: with adaptive
   * quality enabled (2.3) each geometry load is measured and slow
   * loads lower the served level cap for subsequent requests.
   */
  private async loadTileGeometry(
    x: number,
    y: number,
    level: number,
  ): Promise<HeightmapTerrainData | undefined> {
    const aq = this.adaptiveQuality;
    if (!aq) return this.loadTileGeometryNow(x, y, level);
    try {
      return await aq.measure(() => this.loadTileGeometryNow(x, y, level));
    } finally {
      this.syncAdaptiveMaximumLevel();
    }
  }

  /** Uncached-on-entry geometry load (internal tiles still use the height cache). */
  private async loadTileGeometryNow(
    x: number,
    y: number,
    level: number,
  ): Promise<HeightmapTerrainData | undefined> {
    if (!this.ready) {
      await this.readyPromise;
    }
    // Adaptive cap (2.3) + configured range: above the cap Cesium
    // should already have been told "no data" (getTileDataAvailable);
    // direct callers get the same fallback (`undefined`).
    if (level < this.minimumLevel || level > this.maximumLevel) {
      return undefined;
    }
    const metadata = this._metadata;
    const bounds = this._bounds;
    if (!metadata || !bounds) return undefined;

    const Cesium = this.cesium;
    const rectangle = this.tilingScheme.tileXYToRectangle(x, y, level);
    const extent = {
      west: (rectangle.west * 180) / Math.PI,
      south: (rectangle.south * 180) / Math.PI,
      east: (rectangle.east * 180) / Math.PI,
      north: (rectangle.north * 180) / Math.PI,
    };

    // No overlap with the COG -> nothing to serve.
    if (
      extent.east < bounds.west ||
      extent.west > bounds.east ||
      extent.north < bounds.south ||
      extent.south > bounds.north
    ) {
      return undefined;
    }

    // Pick the overview level whose pixels best match this zoom: compare
    // COG pixels spanned by this Cesium tile with the output grid width.
    const pixelScaleX = metadata.pixelScale?.x ?? 0;
    const cogPixelsAcrossTile = pixelScaleX > 0 ? (extent.east - extent.west) / pixelScaleX : metadata.width;
    const neededDecimation = cogPixelsAcrossTile / this.width;
    const desiredWidth =
      neededDecimation > 1 ? metadata.width / neededDecimation : metadata.width;
    const overview = selectOverview(metadata, Math.max(1, desiredWidth));

    const effWidth = overview?.width ?? metadata.width;
    const effHeight = overview?.height ?? metadata.height;
    const effTileW = overview?.tileWidth ?? metadata.tileWidth;
    const effTileL = overview?.tileLength ?? metadata.tileLength;

    // COG pixel box covered by this Cesium tile (+1px margin for bilinear).
    const pixels = cogExtentToPixels(metadata, extent, effWidth, effHeight);
    const gridMinX = Math.max(0, Math.floor(pixels.minX) - 1);
    const gridMaxX = Math.min(effWidth - 1, Math.ceil(pixels.maxX) + 1);
    const gridMinY = Math.max(0, Math.floor(pixels.minY) - 1);
    const gridMaxY = Math.min(effHeight - 1, Math.ceil(pixels.maxY) + 1);
    const gridW = gridMaxX - gridMinX + 1;
    const gridH = gridMaxY - gridMinY + 1;

    // Stitch the covering internal COG tiles into a local height grid.
    // Missing samples stay NaN and are handled during resampling. The
    // covering tiles decode in parallel (through the height cache, so
    // neighbouring Cesium tiles reuse them) and stitch in a fixed order.
    const grid = new Float32Array(gridW * gridH).fill(Number.NaN);
    const noData = metadata.noDataValue;
    const firstTileCol = Math.floor(gridMinX / effTileW);
    const lastTileCol = Math.floor(gridMaxX / effTileW);
    const firstTileRow = Math.floor(gridMinY / effTileL);
    const lastTileRow = Math.floor(gridMaxY / effTileL);
    const tileCoords: Array<{ tx: number; ty: number }> = [];
    for (let ty = firstTileRow; ty <= lastTileRow; ty++) {
      for (let tx = firstTileCol; tx <= lastTileCol; tx++) {
        tileCoords.push({ tx, ty });
      }
    }
    const decodedTiles = await Promise.all(
      tileCoords.map(async ({ tx, ty }) => {
        try {
          const decoded = await this.decodeHeightTile(tx, ty, overview, effTileW, effTileL);
          return { tx, ty, decoded };
        } catch (err) {
          this._stats.recordFailure();
          console.warn(
            `CogTerrainProvider: failed to decode COG tile (${tx},${ty}):`,
            err,
          );
          return { tx, ty, decoded: null };
        }
      }),
    );
    for (const { tx, ty, decoded } of decodedTiles) {
      if (!decoded) continue;
      const tileOriginX = tx * effTileW;
      const tileOriginY = ty * effTileL;
      for (let row = 0; row < decoded.height; row++) {
        const imgY = tileOriginY + row;
        if (imgY < gridMinY || imgY > gridMaxY || imgY >= effHeight) continue;
        for (let col = 0; col < decoded.width; col++) {
          const imgX = tileOriginX + col;
          if (imgX < gridMinX || imgX > gridMaxX || imgX >= effWidth) continue;
          const value = decoded.heights[row * decoded.width + col] ?? Number.NaN;
          grid[(imgY - gridMinY) * gridW + (imgX - gridMinX)] =
            value === noData ? Number.NaN : value;
        }
      }
    }

    // Resample onto the Cesium heightmap grid. Output node (col,row) maps to
    // lon/lat across the Cesium tile rectangle (row 0 = north edge), then to
    // COG pixel-corner coordinates; bilinear sampling works in pixel-centre
    // coordinates (subtract 0.5, and the stitched-grid offset).
    // Georeferencing presence is guaranteed by `initialize()`.
    const origin = metadata.origin!;
    const pixelScale = metadata.pixelScale!;
    const degreesPerPixelX = pixelScale.x * (metadata.width / effWidth);
    const degreesPerPixelY = pixelScale.y * (metadata.height / effHeight);
    const buffer = new Float32Array(this.width * this.height);
    let minHeight = Number.POSITIVE_INFINITY;
    let maxHeight = Number.NEGATIVE_INFINITY;
    for (let row = 0; row < this.height; row++) {
      const lat = extent.north - ((extent.north - extent.south) * row) / (this.height - 1);
      const gy = (origin.lat - lat) / degreesPerPixelY - 0.5 - gridMinY;
      for (let col = 0; col < this.width; col++) {
        const lon = extent.west + ((extent.east - extent.west) * col) / (this.width - 1);
        const gx = (lon - origin.lon) / degreesPerPixelX - 0.5 - gridMinX;
        const rawValue = sampleBilinearHeightGrid(grid, gridW, gridH, gx, gy);
        const value =
          Number.isFinite(rawValue) && this.geoidOffsetMeters !== undefined
            ? rawValue +
              (typeof this.geoidOffsetMeters === 'function'
                ? this.geoidOffsetMeters(lon, lat)
                : this.geoidOffsetMeters)
            : rawValue;
        buffer[row * this.width + col] = value;
        if (Number.isFinite(value)) {
          if (value < minHeight) minHeight = value;
          if (value > maxHeight) maxHeight = value;
        }
      }
    }

    // Fill missing samples with the tile minimum (flat skirt) so partial
    // coverage never produces spikes; a fully empty tile becomes flat sea level.
    const fill = Number.isFinite(minHeight) ? minHeight : 0;
    if (!Number.isFinite(minHeight)) {
      minHeight = 0;
      maxHeight = 0;
    }
    for (let i = 0; i < buffer.length; i++) {
      if (!Number.isFinite(buffer[i])) buffer[i] = fill;
    }

    // Cesium ≥ 1.148 types dropped `minimumHeight`/`maximumHeight`
    // from HeightmapTerrainData options (its runtime ignores them
    // for Float32 buffers, whose values carry the heights directly);
    // older runtimes still accept them as height-range metadata, so
    // keep passing them through an explicitly extended options type.
    const heightmapOptions: ConstructorParameters<
      typeof Cesium.HeightmapTerrainData
    >[0] & { minimumHeight: number; maximumHeight: number } = {
      buffer,
      width: this.width,
      height: this.height,
      minimumHeight: minHeight,
      maximumHeight: maxHeight,
      childTileMask: 15,
      createdByUpsampling: false,
    };
    return new Cesium.HeightmapTerrainData(heightmapOptions);
  }

  /**
   * Decode (or fetch from the height cache) the internal COG tile at tile
   * indices `(tx, ty)` of the chosen overview level. Cache hits refresh
   * recency (true LRU); a rejected decode evicts itself so the next
   * request retries instead of replaying the failure.
   *
   * @param overview — resolved overview level (undefined = full resolution).
   * @returns the decoded tile's dimensions and Float32 heights.
   */
  private decodeHeightTile(
    tx: number,
    ty: number,
    overview: ReturnType<typeof selectOverview>,
    effTileW: number,
    effTileL: number,
  ): Promise<{ width: number; height: number; heights: Float32Array }> {
    const metadata = this._metadata;
    if (!metadata) {
      return Promise.reject(new Error('CogTerrainProvider: metadata not initialized.'));
    }
    const level = overview?.level ?? 0;
    const key = `${level}#${tx},${ty}`;
    // Stats: this provider's "tile cache" is the internal height-tile
    // cache (final Cesium geometry is resampled per request), so hits/
    // misses are counted per internal tile — see `core/provider-stats.ts`.
    if (this._heightTileCache.get(key)) this._stats.recordCacheHit();
    else this._stats.recordCacheMiss();
    return this._heightTileCache.getOrLoad(key, async () => {
      const idb = this.idbCache;
      if (idb) {
        // Cross-reload hit (2.2); the ETag check inside guards against
        // the DEM file having been replaced since the tile stored.
        const hit = await idb.getHeights(this.url, level, tx, ty, metadata.etag);
        if (hit) {
          this._stats.recordPersistentHit();
          return hit;
        }
      }
      if (this.workerDecoder) this._stats.recordWorkerJob();
      const decoded = this.workerDecoder
        ? await this.workerDecoder.decodeFloat32(
            this.url,
            metadata,
            tx * effTileW,
            ty * effTileL,
            overview,
          )
        : await decodeCogTileFloat32(
            this.url,
            this.rangeFetcher,
            metadata,
            tx * effTileW,
            ty * effTileL,
            overview,
          );
      const tile = { width: decoded.width, height: decoded.height, heights: decoded.heights };
      if (idb) await idb.putHeights(this.url, level, tx, ty, tile, metadata.etag);
      return tile;
    });
  }

  /**
   * Terminate the internally created decode worker (`cogWorkerUrl` mode).
   * A caller-supplied `cogWorkerDecoder` is left running — its lifecycle
   * belongs to the caller (e.g. one decoder shared by imagery + terrain).
   * Safe to call when no worker is configured.
   */
  /**
   * Observability snapshot (see `core/provider-stats.ts`): Cesium-facing
   * request count, internal height-tile cache hits/misses (prefetch
   * warmings included), worker decode jobs, persistent IndexedDB hits,
   * above-cap requests and failures, plus the effective `maximumLevel`
   * right now. A copy — mutating it is harmless.
   */
  getStats(): ProviderStatsReport {
    return { ...this._stats.snapshot(), maximumLevel: this.maximumLevel };
  }

  dispose(): void {
    this._heightTileCache.clear();
    if (this._ownsWorkerDecoder) {
      this.workerDecoder?.dispose();
    }
  }
}

