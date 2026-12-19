/**
 * @module cesium/cog-imagery-provider
 *
 * Purpose:
 *   CesiumJS ImageryProvider that streams imagery directly from Cloud
 *   Optimized GeoTIFFs (COGs) via HTTP Range requests — no backend, no
 *   pre-tiled PNG/WebP pyramid required. Two modes:
 *   1. Single COG (`url`): 8-bit or 16-bit RGB, grayscale or paletted
 *      imagery, in EPSG:4326 or a projected CRS (e.g. an 8-bit true-colour
 *      Sentinel-2 `TCI.tif` in UTM).
 *   2. Three single-band COGs (`redUrl`/`greenUrl`/`blueUrl`): natural-colour
 *      composites from separate bands — the Sentinel-2 L2A way to get real
 *      satellite colour (B04/B03/B02 uint16 reflectance, stretched with
 *      `uint16StretchMax`).
 *
 * Data flow:
 *   1. Constructor records the URL(s); `init()` reads TIFF/GeoKey metadata
 *      via Range (see `readCogMetadata`) and tightens `rectangle` to the
 *      COG's longitude/latitude bounds.
 *   2. `requestImage(x, y, level)` converts every output pixel
 *      WebMercator -> lon/lat -> native CRS (UTM metres for Sentinel-2),
 *      picks the matching COG overview, fetches only the overlapping
 *      internal COG tiles via Range, and bilinearly resamples them into an
 *      ImageBitmap (see `cog-rasterizer.ts`).
 *
 * Key design decisions / invariants:
 *   - Zero external dependency: COG decoding is pure TypeScript in
 *     `src/core/` (no GDAL-WASM/titiler backend). Compressions: None (1),
 *     LZW (5), Deflate (8), PackBits (32773); predictors 1/2/3.
 *   - Projected COGs are fully reprojected per pixel (transverse Mercator
 *     math in `cog-projection.ts`); the COG overview with the coarsest pixel
 *     size still meeting the request resolution is streamed.
 *   - All three band COGs must share grid, extent and CRS (true for
 *     Sentinel-2 band COGs of one acquisition); mismatch is a hard error.
 *   - Phase 3+: with `cogWorkerDecoder`/`cogWorkerUrl` metadata parsing
 *     and tile decode run in a Web Worker (`core/cog-worker.ts`,
 *     optionally a multi-worker pool); `composeInWorker` (default on
 *     with a worker) also moves the per-pixel resampling there (`rgba`
 *     jobs) with per-tile local fallback, and final RGBA tiles are
 *     cached (`tileCacheMaxEntries`) so Cesium revisits skip both.
 *     Optional same-level neighbour prefetch: `prefetchNeighbors`.
 */

import { readCogMetadata } from '../core/cog-decoder';
import {
  getCogCrs,
  getCogLonLatBounds,
  insetBoundsDegrees,
  selectOverviewByNativePixelSize,
} from '../core/cog-geo';
import {
  CogIdbCache,
  CogIdbCacheOptions,
  resolveCogIdbCache,
} from '../core/cog-idb-cache';
import {
  AdaptiveQualityController,
  AdaptiveQualityOptions,
  resolveAdaptiveQualityController,
} from '../core/adaptive-quality';
import { BandMathOptions, DemRenderOptions, TiffMetadata } from '../core/cog-types';
import { NativeCoordsCache } from '../core/native-coords-cache';
import {
  ProviderStatsCollector,
  ProviderStatsReport,
} from '../core/provider-stats';
import { PromiseLruCache } from '../core/promise-lru-cache';
import {
  CogComposedTileBitmap,
  CogWorkerDecoderLike,
  CogWorkerReturnedSample,
} from '../core/cog-worker';
import { createCogWorkerDecoderForUrl } from '../core/cog-worker-pool';
import { RangeFetcher } from '../core/range-fetcher';
import {
  CogTileSampleCache,
  RasterSourceSpec,
  composeRasterTile,
  computeTileNativeCoords,
  loadSourceTiles,
  prepareRasterSource,
} from './cog-rasterizer';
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
 * Options for constructing a CogImageryProvider. Provide either `url`
 * (single COG) or all of `redUrl`/`greenUrl`/`blueUrl` (band composite).
 */
export interface CogImageryProviderOptions {
  /** URL of a single imagery COG (.tif/.cog.tif): 8/16-bit RGB, gray or palette. */
  url?: string;
  /** Red band COG URL (single-band COGs; use with greenUrl/blueUrl). */
  redUrl?: string;
  /** Green band COG URL (single-band COGs; use with redUrl/blueUrl). */
  greenUrl?: string;
  /** Blue band COG URL (single-band COGs; use with redUrl/greenUrl). */
  blueUrl?: string;
  /**
   * Stretch ceiling for 16-bit samples: the sample value mapped to 255
   * (default 65535 = full range). For Sentinel-2 reflectance bands (values
   * up to ~10000 for reflectance 1.0) use ~2000-3000 for natural colours.
   */
  uint16StretchMax?: number;
  /** Cesium namespace (e.g. `import * as Cesium from 'cesium'`). */
  cesium: typeof import('cesium');
  /** RangeFetcher instance for HTTP Range requests. */
  rangeFetcher: RangeFetcher;
  /** Minimum zoom level (default: 0). */
  minimumLevel?: number;
  /** Maximum zoom level (default: 18). */
  maximumLevel?: number;
  /** Tile width in pixels (default: 256). */
  tileWidth?: number;
  /** Tile height in pixels (default: 256). */
  tileHeight?: number;
  /** Optional rectangle to clamp imagery (west, south, east, north in degrees). */
  rectangle?: { west: number; south: number; east: number; north: number };
  /**
   * Phase 3: existing worker decoder (`CogWorkerDecoder` or
   * `CogWorkerPool` — both {@link CogWorkerDecoderLike}).
   */
  cogWorkerDecoder?: CogWorkerDecoderLike;
  /**
   * …or the built worker script URL (`dist/cog-worker.js`); the provider
   * owns the created worker(s) (same CORS/Range needs; zero-copy results).
   */
  cogWorkerUrl?: string | URL;
  /**
   * Workers created for `cogWorkerUrl` (default: 1; >1 spreads jobs over
   * a `CogWorkerPool`, 2–4 suits typical cores). Ignored with `cogWorkerDecoder`.
   */
  cogWorkerPoolSize?: number;
  /**
   * Decode+resample fully in the worker (`rgba` jobs; default: on when a
   * worker is configured), with per-tile local fallback on failure.
   */
  composeInWorker?: boolean;
  /**
   * Final RGBA tile cache size (default: 96; `0` disables), keyed by
   * `(level, x, y)` — repeats skip decode+resample entirely.
   */
  tileCacheMaxEntries?: number;
  /**
   * Maximum native-coordinate computations cached per provider
   * (default: 256; `0` disables). Keyed by `${level}/${x}/${y}`: revisiting
   * a Cesium tile skips the O(width × height) lon/lat → native CRS
   * projection loop entirely. Each entry holds `2 * width * height`
   * Float32 values, so lower this on memory-constrained clients.
   */
  nativeCoordsCacheMaxEntries?: number;
  /**
   * Prefetch the 4 same-level neighbours after each tile (default:
   * `false`); neighbours outside the coverage rectangle are skipped.
   */
  prefetchNeighbors?: boolean;
  /**
   * Persistent cross-reload cache (IMPROVEMENTS 2.2): store parsed
   * metadata and decoded internal sample tiles in IndexedDB (with TTL
   * + ETag invalidation) so page reloads cost no Range requests for
   * already-seen COGs/tiles. `true` uses the default database;
   * an options object or a {@link CogIdbCache} instance customises it.
   * Default: off. Falls back silently to in-memory-only when IndexedDB
   * is unavailable. Worker `rgba` compose jobs participate too
   * (item 3): when this cache is enabled the provider asks the worker
   * to also return copies of the internal tiles it decoded, stores
   * them here (and in memory), and — on later tiles fully covered by
   * the cache — composes locally without any worker job or network.
   */
  idbCache?: boolean | CogIdbCache | CogIdbCacheOptions;
  /**
   * Bandwidth-aware adaptive quality (IMPROVEMENTS 2.3, opt-in):
   * measure the first Range requests (metadata) and tile loads; when
   * loads are slow, cap the served zoom level (one level per slow
   * load, two per severe load) and serve deeper requests from the
   * capped ancestor tile (upscaled by Cesium) instead of streaming
   * deep levels over a slow link. `true` uses the defaults
   * (slow > 1500 ms); pass an options object to tune thresholds
   * (`targetTileMs`, `severeTileMs`, `minimumLevel`, `allowUpgrade`)
   * or a shared {@link AdaptiveQualityController}. The effective cap
   * is mirrored on the public `maximumLevel` property.
   */
  adaptiveQuality?: boolean | AdaptiveQualityController | AdaptiveQualityOptions;
  /** Optional single-band DEM visualization (`colormap` / `hillshade`) in `'single'` mode. */
  demRender?: DemRenderOptions;
  /** Two-band spectral index inputs (`(bandA - bandB) / (bandA + bandB)`, e.g. NIR + Red for NDVI). */
  bandAUrl?: string;
  bandBUrl?: string;
  /** Optional two-band normalized spectral index rendering (`NDVI`, `NDWI`, `NDBI`). */
  bandMath?: BandMathOptions;
}

/**
 * Direct CesiumJS ImageryProvider backed by one COG, or by three
 * single-band COGs composed as natural colour.
 *
 * Usage: `new CogImageryProvider({ url, cesium, rangeFetcher })` for a
 * single COG, or `{ redUrl, greenUrl, blueUrl, uint16StretchMax: 3000 }`
 * for Sentinel-2 natural colour from separate reflectance bands
 * (reflectance ×10000, 0.3 renders white). Full examples: User Guide §6.
 */
export class CogImageryProvider {
  /** Primary COG URL (the single COG, or the red band in bands mode). */
  readonly url: string;
  /** Band COG URLs in bands mode; `undefined` in single mode. */
  readonly redUrl?: string;
  readonly greenUrl?: string;
  readonly blueUrl?: string;
  /** 'single' = one COG; 'bands' = red/green/blue single-band COGs. */
  readonly mode: 'single' | 'bands';
  /** Stretch ceiling for 16-bit samples (see options). */
  readonly uint16StretchMax: number;
  /** Optional single-band DEM visualization mode. */
  readonly demRender?: DemRenderOptions;
  /** Optional two-band spectral index rendering mode. */
  readonly bandMath?: BandMathOptions;
  readonly cesium: typeof import('cesium');
  readonly rangeFetcher: RangeFetcher;
  readonly minimumLevel: number;
  /**
   * Deepest level served. Starts at the `maximumLevel` option;
   * the adaptive-quality controller (2.3) lowers it as slow loads
   * are observed, so read it fresh rather than caching the value.
   */
  maximumLevel: number;
  /** Adaptive-quality controller (2.3), or `undefined` when not opted in. */
  readonly adaptiveQuality?: AdaptiveQualityController;
  readonly tileWidth: number;
  readonly tileHeight: number;
  /**
   * Coverage rectangle (`Cesium.Rectangle`, radians) — **required by
   * Cesium**. Tightens to the COG bounds after metadata load (unless a
   * `rectangle` option was supplied) and is always inset by ~1e-7°
   * per edge — see `RECTANGLE_EDGE_EPSILON_DEGREES` in `core/cog-geo.ts`.
   */
  rectangle: Rectangle;
  /** User-supplied fallback extent in degrees, for pixel mapping only. */
  private readonly _rectangleDegrees: { west: number; south: number; east: number; north: number } | undefined;
  /** WebMercator tiling scheme — **required by Cesium** (`tileXYToRectangle`). */
  readonly tilingScheme: TilingScheme;
  readonly hasAlphaChannel = true;
  readonly errorEvent: CesiumEvent;
  ready = false; // becomes true after init()
  readonly readyPromise: Promise<boolean>;

  private _metadata: TiffMetadata | null = null;
  private _bandMetadatas: TiffMetadata[] | null = null;
  private _initialized = false;
  private readonly _tileCache: CogTileSampleCache;
  /** Off-main-thread tile decoder when Phase 3 worker mode is enabled. */
  readonly workerDecoder?: CogWorkerDecoderLike;
  /**
   * Persistent IndexedDB cache backing this provider (2.2), or
   * `undefined` when the `idbCache` option was not supplied. Survives
   * `dispose()` (that is its purpose); use `idbCache.clear()` /
   * `deleteByUrl()` to drop stored data explicitly.
   */
  readonly idbCache?: CogIdbCache;
  private readonly _ownsWorkerDecoder: boolean;
  /** Run decode+resample in the worker (`rgba` jobs) when true. */
  private readonly _composeInWorker: boolean;
  private readonly _prefetchNeighbors: boolean;
  /** Pan-direction tracker: favours prefetch along the movement direction. */
  private readonly _panTracker = new PanDirectionTracker();
  /** Final RGBA tiles by `${level}/${x}/${y}`; failures self-evict. */
  private readonly _rgbaCache: PromiseLruCache<Uint8ClampedArray<ArrayBuffer>>;
  /**
   * In-flight worker bitmap composes by `${level}/${x}/${y}` (2.1):
   * concurrent cold requests for one tile share a single worker job;
   * only the creator returns the single-use bitmap directly, sharers
   * wrap the accompanying bytes instead. Entries live only until the
   * compose settles (the bytes then move into `_rgbaCache`).
   */
  private readonly _pendingBitmapComposes = new Map<
    string,
    Promise<CogComposedTileBitmap>
  >();
  /** Native-coordinate computations by `${level}/${x}/${y}` (skips reprojection on revisits). */
  private readonly _nativeCoordsCache: NativeCoordsCache;
  /** Observability counters (see `core/provider-stats.ts`); read via {@link getStats}. */
  private readonly _stats = new ProviderStatsCollector();

  constructor(options: CogImageryProviderOptions) {
    const hasTwoBandMath = options.bandAUrl !== undefined || options.bandBUrl !== undefined;
    const hasBands =
      options.redUrl !== undefined || options.greenUrl !== undefined || options.blueUrl !== undefined;
    if (hasTwoBandMath) {
      if (!options.bandAUrl || !options.bandBUrl) {
        throw new Error('CogImageryProvider: two-band mode requires both bandAUrl and bandBUrl.');
      }
      if (options.url || hasBands) {
        throw new Error('CogImageryProvider: provide either bandAUrl/bandBUrl, url, or RGB band URLs.');
      }
      this.mode = 'bands';
      this.redUrl = options.bandAUrl;
      this.greenUrl = options.bandBUrl;
      this.blueUrl = undefined;
      this.url = options.bandAUrl;
    } else if (hasBands) {
      if (!options.redUrl || !options.greenUrl || !options.blueUrl) {
        throw new Error(
          'CogImageryProvider: bands mode requires all of redUrl, greenUrl and blueUrl.',
        );
      }
      if (options.url) {
        throw new Error(
          'CogImageryProvider: provide either `url` (single COG) or the three band URLs, not both.',
        );
      }
      this.mode = 'bands';
      this.redUrl = options.redUrl;
      this.greenUrl = options.greenUrl;
      this.blueUrl = options.blueUrl;
      this.url = options.redUrl;
    } else {
      if (!options.url) {
        throw new Error(
          'CogImageryProvider: provide `url` (single COG) or redUrl/greenUrl/blueUrl (bands mode).',
        );
      }
      this.mode = 'single';
      this.url = options.url;
    }
    this.uint16StretchMax = options.uint16StretchMax ?? 65535;
    this.demRender = options.demRender;
    this.bandMath = options.bandMath ?? (hasTwoBandMath ? { preset: 'ndvi' } : undefined);
    this.cesium = options.cesium;
    this.rangeFetcher = options.rangeFetcher;
    this.minimumLevel = options.minimumLevel ?? 0;
    this.maximumLevel = options.maximumLevel ?? 18;
    this.tileWidth = options.tileWidth ?? 256;
    this.tileHeight = options.tileHeight ?? 256;
    this.tilingScheme = new this.cesium.WebMercatorTilingScheme();
    this._rectangleDegrees = options.rectangle;
    if (options.rectangle) {
      const inset = insetBoundsDegrees(options.rectangle);
      this.rectangle = this.cesium.Rectangle.fromDegrees(
        inset.west,
        inset.south,
        inset.east,
        inset.north,
      );
    } else {
      this.rectangle = this.tilingScheme.rectangle;
    }
    this.errorEvent = new this.cesium.Event();
    this._ownsWorkerDecoder = !options.cogWorkerDecoder && options.cogWorkerUrl !== undefined;
    this.workerDecoder =
      options.cogWorkerDecoder ??
      (options.cogWorkerUrl !== undefined
        ? createCogWorkerDecoderForUrl(options.cogWorkerUrl, options.cogWorkerPoolSize ?? 1)
        : undefined);
    this._composeInWorker =
      options.composeInWorker ?? this.workerDecoder !== undefined;
    this._prefetchNeighbors = options.prefetchNeighbors ?? false;
    this._rgbaCache = new PromiseLruCache(Math.max(0, options.tileCacheMaxEntries ?? 96));
    this._nativeCoordsCache = new NativeCoordsCache({
      maxEntries: options.nativeCoordsCacheMaxEntries ?? 256,
    });
    this.idbCache = resolveCogIdbCache(options.idbCache);
    this.adaptiveQuality = resolveAdaptiveQualityController(options.adaptiveQuality, {
      initialMaximumLevel: this.maximumLevel,
      minimumLevel: this.minimumLevel,
    });
    const decoder = this.workerDecoder;
    this._tileCache = new CogTileSampleCache(
      this.rangeFetcher,
      96,
      decoder
        ? (source, tx, ty) => {
            this._stats.recordWorkerJob();
            return decoder.decodeSamples(
              source.url,
              source.metadata,
              tx * source.effTileW,
              ty * source.effTileL,
              source.overview,
            );
          }
        : undefined,
      this.idbCache,
    );

    this.readyPromise = this.init().then(() => true);
  }

  /**
   * Asynchronously reads COG header(s) + GeoKeys to discover layout, CRS and
   * extent. Must complete (await `readyPromise`) before requesting images.
   * In bands mode this also validates that all three COGs share one grid.
   */
  /**
   * Read one COG's metadata: persistent cache first (2.2 hit = zero
   * network), else in the worker when configured, else main thread;
   * fresh parses are stored in the persistent cache when enabled.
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

  /** Mirror an adaptive-quality downgrade onto the public `maximumLevel`. */
  private syncAdaptiveMaximumLevel(): void {
    if (this.adaptiveQuality) {
      this.maximumLevel = this.adaptiveQuality.maximumLevel;
    }
  }

  private async init(): Promise<void> {
    if (this._initialized) return;

    let primary: TiffMetadata;
    if (this.mode === 'bands') {
      const urls = this.blueUrl
        ? [this.redUrl as string, this.greenUrl as string, this.blueUrl]
        : [this.redUrl as string, this.greenUrl as string];
      this._bandMetadatas = await Promise.all(urls.map((u) => this.readMetadata(u)));
      const [first, ...rest] = this._bandMetadatas as TiffMetadata[];
      primary = first as TiffMetadata;
      for (let i = 0; i < rest.length; i++) {
        const m = rest[i] as TiffMetadata;
        const label = i === 0 ? 'B03/bandB' : 'B02/blue';
        if (m.samplesPerPixel !== 1) {
          throw new Error(
            `CogImageryProvider: band COG (${label}) must be single-band, got ${m.samplesPerPixel} samples per pixel.`,
          );
        }
        if (
          m.width !== primary.width ||
          m.height !== primary.height ||
          !m.origin ||
          !m.pixelScale ||
          Math.abs((m.origin.lon ?? 0) - (primary.origin?.lon ?? 0)) > 1e-6 ||
          Math.abs((m.origin.lat ?? 0) - (primary.origin?.lat ?? 0)) > 1e-6 ||
          Math.abs((m.pixelScale.x ?? 0) - (primary.pixelScale?.x ?? 0)) > 1e-9 ||
          Math.abs((m.pixelScale.y ?? 0) - (primary.pixelScale?.y ?? 0)) > 1e-9
        ) {
          throw new Error(
            `CogImageryProvider: band COGs must share dimensions, origin and pixel size ` +
              `(Sentinel-2 bands of one acquisition do); the ${label} COG differs from the red band.`,
          );
        }
        const a = getCogCrs(primary);
        const b = getCogCrs(m);
        if (a.kind !== b.kind || a.epsg !== b.epsg) {
          throw new Error(
            `CogImageryProvider: band COGs must share one CRS (red: EPSG:${a.epsg ?? '?'}, ${label}: EPSG:${b.epsg ?? '?'}).`,
          );
        }
      }
    } else {
      primary = await this.readMetadata(this.url);
    }
    this._metadata = primary;

    if (getCogCrs(primary).kind === 'unsupported') {
      const epsg = getCogCrs(primary).epsg;
      throw new Error(
        `CogImageryProvider: unsupported COG coordinate reference system` +
          (epsg !== undefined ? ` (EPSG:${epsg})` : '') +
          '. Supported: EPSG:4326, UTM (EPSG:326xx/327xx), EPSG:3857, explicit transverse Mercator GeoKeys.',
      );
    }

    this._initialized = true;
    this.ready = true;
    // Tighten the coverage rectangle to the COG bounds (unless the user
    // supplied an explicit rectangle), so Cesium only builds tile skeletons
    // where the COG actually has data. Latitudes are clamped to the
    // WebMercator limit (±85.0511°) of the tiling scheme.
    if (!this._rectangleDegrees) {
      const bounds = getCogLonLatBounds(primary);
      if (bounds) {
        const maxLat = 85.05112878;
        // Inset ~1e-7° so no edge lies exactly on a terrain tile boundary
        // (see RECTANGLE_EDGE_EPSILON_DEGREES); exact bounds still drive
        // pixel mapping in requestImage via the metadata itself.
        const inset = insetBoundsDegrees({
          west: bounds.west,
          south: Math.max(bounds.south, -maxLat),
          east: bounds.east,
          north: Math.min(bounds.north, maxLat),
        });
        this.rectangle = this.cesium.Rectangle.fromDegrees(
          inset.west,
          inset.south,
          inset.east,
          inset.north,
        );
      }
    }
  }

  /**
   * Terminate the internally created decode worker (`cogWorkerUrl` mode).
   * A caller-supplied `cogWorkerDecoder` is left running — its lifecycle
   * belongs to the caller. Safe to call when no worker is configured.
   */
  dispose(): void {
    this._rgbaCache.clear();
    this._pendingBitmapComposes.clear();
    if (this._ownsWorkerDecoder) {
      this.workerDecoder?.dispose();
    }
  }

  /** Returns tile credits (none). */
  getTileCredits(): Credit[] {
    return [];
  }

  /** Cesium tile extent in degrees, via the WebMercator tiling scheme. */
  private tileExtent(x: number, y: number, level: number): {
    west: number;
    south: number;
    east: number;
    north: number;
  } {
    const rectangle = this.tilingScheme.tileXYToRectangle(x, y, level);
    const rad2deg = 180 / Math.PI;
    return {
      west: rectangle.west * rad2deg,
      south: rectangle.south * rad2deg,
      east: rectangle.east * rad2deg,
      north: rectangle.north * rad2deg,
    };
  }

  /**
   * Target native pixel size (native units per pixel) for a Cesium zoom
   * level, used to pick the COG overview: WebMercator ground resolution is
   * 156543.03392 / 2^level metres per pixel at the equator.
   */
  private targetPixelSize(
    crsKind: string,
    level: number,
    centerLatRad: number,
  ): number {
    const equatorMeters = 156543.03392 / 2 ** level;
    if (crsKind === 'geographic') return equatorMeters / 111320;
    if (crsKind === 'web-mercator') return equatorMeters;
    return equatorMeters * Math.cos(centerLatRad); // projected metres (UTM)
  }

  /**
   * Shared compose inputs for one output tile: per-source specs (URL +
   * metadata + chosen overview), the interleaved native coordinates of
   * every output pixel (served from the native-coords cache when warm),
   * the output size, and the native bounding box the local path uses to
   * stream overlapping internal tiles. Shared by the bytes path
   * ({@link loadRgbaTile}) and the worker bitmap fast-path in
   * `requestImage` (IMPROVEMENTS 2.1) so both compose identical inputs.
   * Metadata must be loaded (`_initialized`) by the caller.
   *
   * @param x — tile column index at `level`.
   * @param y — tile row index at `level`.
   * @param level — zoom level.
   * @returns specs, native coordinates, output size, and bbox (native CRS units).
   */
  private prepareCompose(
    x: number,
    y: number,
    level: number,
  ): {
    specs: RasterSourceSpec[];
    nativeCoords: Float32Array;
    outputWidth: number;
    outputHeight: number;
    bbox: { minX: number; minY: number; maxX: number; maxY: number };
  } {
    const primary = this._metadata as TiffMetadata;
    const crs = getCogCrs(primary);
    const extent = this.tileExtent(x, y, level);
    const tw = this.tileWidth;
    const th = this.tileHeight;

    const nativeCoordKey = `${level}/${x}/${y}`;
    let nativeCoords: Float32Array;
    let minX: number;
    let minY: number;
    let maxX: number;
    let maxY: number;
    const cachedNativeCoords = this._nativeCoordsCache.get(nativeCoordKey);
    if (cachedNativeCoords) {
      nativeCoords = cachedNativeCoords.nativeCoords;
      minX = cachedNativeCoords.bbox.minX;
      minY = cachedNativeCoords.bbox.minY;
      maxX = cachedNativeCoords.bbox.maxX;
      maxY = cachedNativeCoords.bbox.maxY;
    } else {
      const { nativeCoords: computedCoords, bbox } = computeTileNativeCoords({
        crs,
        extent,
        outputWidth: tw,
        outputHeight: th,
      });
      nativeCoords = computedCoords;
      minX = bbox.minX;
      minY = bbox.minY;
      maxX = bbox.maxX;
      maxY = bbox.maxY;
      this._nativeCoordsCache.set(nativeCoordKey, {
        nativeCoords,
        bbox: { minX, minY, maxX, maxY },
      });
    }

    const centerLatRad = (((extent.south + extent.north) / 2) * Math.PI) / 180;
    const target = this.targetPixelSize(crs.kind, level, centerLatRad);
    const schemeRect = this.tilingScheme.rectangle;
    const fallbackBounds =
      crs.kind === 'geographic'
        ? (this._rectangleDegrees ?? {
            west: (schemeRect.west * 180) / Math.PI,
            south: (schemeRect.south * 180) / Math.PI,
            east: (schemeRect.east * 180) / Math.PI,
            north: (schemeRect.north * 180) / Math.PI,
          })
        : undefined;

    const specs: RasterSourceSpec[] =
      this.mode === 'bands' && this._bandMetadatas
        ? (this._bandMetadatas.map((metadata, i) => ({
            url: [this.redUrl, this.greenUrl, this.blueUrl][i] as string,
            metadata,
            overview: selectOverviewByNativePixelSize(metadata, target),
          })) as RasterSourceSpec[])
        : [
            {
              url: this.url,
              metadata: primary,
              overview: selectOverviewByNativePixelSize(primary, target),
              fallbackBounds,
            },
          ];

    return {
      specs,
      nativeCoords,
      outputWidth: tw,
      outputHeight: th,
      bbox: { minX, minY, maxX, maxY },
    };
  }

  /**
   * Produce one tile's final RGBA bytes (uncached core of
   * `requestImage`): reproject the tile's pixels into the COG's native
   * CRS, stream the overlapping COG overview tiles via Range, and
   * resample them — in the worker when configured (`rgba` job), else
   * locally. Metadata must be loaded (`_initialized`) by the caller.
   *
   * @returns RGBA bytes, `tileWidth * tileHeight * 4` long.
   */
  /**
   * Timed front-end of {@link loadRgbaTileNow}: with adaptive quality
   * enabled (2.3) each uncached tile load is measured and slow loads
   * lower the served level cap for subsequent requests.
   */
  private async loadRgbaTile(
    x: number,
    y: number,
    level: number,
  ): Promise<Uint8ClampedArray<ArrayBuffer>> {
    const aq = this.adaptiveQuality;
    if (!aq) return this.loadRgbaTileNow(x, y, level);
    try {
      return await aq.measure(() => this.loadRgbaTileNow(x, y, level));
    } finally {
      this.syncAdaptiveMaximumLevel();
    }
  }

  /**
   * Compose a tile purely from the sample caches (memory + persistent
   * IndexedDB, item 3) — no decoding, no worker job, no network.
   *
   * @returns composed RGBA bytes when every overlapping internal tile
   *          of every source was cached, else `undefined` (caller takes
   *          the normal worker/local path). Always `undefined` when no
   *          persistent cache is configured, so the worker fast-path
   *          stays the default without `idbCache`.
   */
  private async tryComposeFromCache(
    specs: RasterSourceSpec[],
    nativeCoords: Float32Array,
    outputWidth: number,
    outputHeight: number,
    bbox: { minX: number; minY: number; maxX: number; maxY: number },
  ): Promise<Uint8ClampedArray<ArrayBuffer> | undefined> {
    if (!this.idbCache) return undefined;
    try {
      const prepared = specs.map((s) => prepareRasterSource(s));
      const hits = await Promise.all(
        prepared.map((s) => this._tileCache.tryLoadSourceTiles(s, bbox)),
      );
      if (!hits.every(Boolean)) return undefined;
      return composeRasterTile({
        sources: prepared,
        mode: this.mode,
        nativeCoords,
        outputWidth,
        outputHeight,
        uint16StretchMax: this.uint16StretchMax,
        ...(this.demRender ? { demRender: this.demRender } : {}),
        ...(this.bandMath ? { bandMath: this.bandMath } : {}),
      });
    } catch {
      return undefined; // any cache/prepare failure: normal path decides
    }
  }

  /**
   * Store internal tiles returned by a worker `rgba` job (item 3) in
   * the sample cache (memory + persistent IndexedDB under each
   * source's ETag), closing the 2.2 gap where worker-composed tiles
   * bypassed persistence. Best-effort: failures never fail the tile
   * that was already composed successfully in the worker.
   *
   * @param specs — compose source specs, indexed by `sourceIndex`.
   * @param samples — returned tiles (absent for older workers).
   */
  private async storeReturnedSamples(
    specs: RasterSourceSpec[],
    samples?: CogWorkerReturnedSample[],
  ): Promise<void> {
    if (!samples || samples.length === 0) return;
    try {
      await Promise.all(
        samples.map(async (sample) => {
          const spec = specs[sample.sourceIndex];
          if (!spec) return;
          await this._tileCache.put(
            prepareRasterSource(spec),
            sample.tileX,
            sample.tileY,
            sample.tile,
          );
        }),
      );
    } catch (err) {
      console.warn(
        'CogImageryProvider: storing worker-returned sample tiles failed (continuing without persistence):',
        err,
      );
    }
  }

  private async loadRgbaTileNow(
    x: number,
    y: number,
    level: number,
  ): Promise<Uint8ClampedArray<ArrayBuffer>> {
    const { specs, nativeCoords, outputWidth: tw, outputHeight: th, bbox } =
      this.prepareCompose(x, y, level);
    const { minX, minY, maxX, maxY } = bbox;

    // Item 3: fully cache-covered tile (persistent sample cache) —
    // compose locally with zero worker jobs and zero network. This is
    // what makes a reload with `idbCache` warm: every internal tile
    // is already in IndexedDB.
    const fromCache = await this.tryComposeFromCache(specs, nativeCoords, tw, th, bbox);
    if (fromCache) {
      this._stats.recordPersistentHit();
      return fromCache;
    }

    // Phase 3 fast path: worker decodes + resamples, returns final
    // RGBA. Any failure (stale worker script, decode error) falls back
    // to the local path below for this tile only.
    if (this.workerDecoder && this._composeInWorker) {
      try {
        // With a persistent cache, also collect the decoded internal
        // tiles (item 3) so later tiles/reloads can reuse them.
        if (this.idbCache && typeof this.workerDecoder.composeRgbaWithSamples === 'function') {
          this._stats.recordWorkerJob();
          const { rgba, samples } = await this.workerDecoder.composeRgbaWithSamples({
            sources: specs,
            mode: this.mode,
            nativeCoords,
            outputWidth: tw,
            outputHeight: th,
            uint16StretchMax: this.uint16StretchMax,
            ...(this.demRender ? { demRender: this.demRender } : {}),
            ...(this.bandMath ? { bandMath: this.bandMath } : {}),
            returnSamples: true,
          });
          await this.storeReturnedSamples(specs, samples);
          return rgba;
        }
        this._stats.recordWorkerJob();
        return await this.workerDecoder.composeRgba({
          sources: specs,
          mode: this.mode,
          nativeCoords,
          outputWidth: tw,
          outputHeight: th,
          uint16StretchMax: this.uint16StretchMax,
          ...(this.demRender ? { demRender: this.demRender } : {}),
          ...(this.bandMath ? { bandMath: this.bandMath } : {}),
        });
      } catch (err) {
        console.warn(
          'CogImageryProvider: worker RGBA compose failed, falling back to main-thread compose:',
          err,
        );
      }
    }

    const sources = specs.map((s) => prepareRasterSource(s));
    try {
      await Promise.all(
        sources.map((s) => loadSourceTiles(this._tileCache, s, { minX, minY, maxX, maxY })),
      );
    } catch (err) {
      // Partial tiles render transparent where missing (previous behaviour:
      // warn per tile, keep going). Log once per request instead of per tile.
      console.warn('CogImageryProvider: some COG tiles failed to load:', err);
    }

    return composeRasterTile({
      sources,
      mode: this.mode,
      nativeCoords,
      outputWidth: tw,
      outputHeight: th,
      uint16StretchMax: this.uint16StretchMax,
      ...(this.demRender ? { demRender: this.demRender } : {}),
      ...(this.bandMath ? { bandMath: this.bandMath } : {}),
    });
  }

  /**
   * Final-RGBA cache front-end: repeat requests for `(x, y, level)`
   * resolve to the same byte promise (hits refresh LRU recency,
   * failures self-evict). With `tileCacheMaxEntries: 0` every call
   * loads directly.
   */
  private getRgbaTile(
    x: number,
    y: number,
    level: number,
  ): Promise<Uint8ClampedArray<ArrayBuffer>> {
    return this._rgbaCache.getOrLoad(`${level}/${x}/${y}`, () =>
      this.loadRgbaTile(x, y, level),
    );
  }

  /**
   * Warm same-level neighbours of a served tile (opt-in). Neighbours
   * whose extent does not intersect the coverage rectangle are skipped
   * — they would only compose transparent pixels.
   */
  private scheduleNeighborPrefetch(x: number, y: number, level: number): void {
    if (!this._prefetchNeighbors) return;
    if (level < this.minimumLevel || level > this.maximumLevel) return;
    const rad2deg = 180 / Math.PI;
    const rect = this.rectangle;
    const coverage = {
      west: rect.west * rad2deg,
      south: rect.south * rad2deg,
      east: rect.east * rad2deg,
      north: rect.north * rad2deg,
    };
    this._panTracker.observe(x, y, level);
    const bounds = tileGridBounds(this.tilingScheme, level, 'web-mercator');
    const coords = directionalNeighborCoords(
      x,
      y,
      level,
      bounds,
      this._panTracker.direction(),
    ).filter((c) => {
      const e = this.tileExtent(c.x, c.y, c.level);
      return (
        e.west < coverage.east &&
        e.east > coverage.west &&
        e.south < coverage.north &&
        e.north > coverage.south
      );
    });
    scheduleTilePrefetch(coords, (px, py, plevel) => this.getRgbaTile(px, py, plevel));
  }

  /**
   * Wrap final RGBA bytes in an `ImageBitmap`. A copy is made first so
   * the cached bytes stay immutable whatever Cesium does with the bitmap.
   *
   * @param rgba — interleaved RGBA bytes, `tileWidth * tileHeight * 4` long.
   * @returns bitmap of `tileWidth` × `tileHeight` pixels.
   */
  private async rgbaToBitmap(rgba: Uint8ClampedArray): Promise<ImageBitmap> {
    const copy = new Uint8ClampedArray(rgba.length);
    copy.set(rgba);
    // CesiumJS WebGL textures expect flipY=true on imagery uploads, and
    // WebGL texImage2D ignores UNPACK_FLIP_Y_WEBGL for ImageBitmap sources.
    return createImageBitmap(new ImageData(copy, this.tileWidth, this.tileHeight), {
      imageOrientation: 'flipY',
      premultiplyAlpha: 'none',
    });
  }

  /**
   * Request one Cesium imagery tile.
   *
   * Serving order:
   *   1. Warm RGBA byte cache (`_rgbaCache`) — copy + wrap (unchanged).
   *   2. Cold tile + worker bitmap fast-path (IMPROVEMENTS 2.1): the
   *      worker draws the composed pixels into an `OffscreenCanvas`,
   *      converts it with `transferToImageBitmap()`, and transfers the
   *      bitmap — returned directly, skipping the byte copy +
   *      `ImageData` wrap. The accompanying bytes populate the byte
   *      cache (when the decoder returns them), so revisits keep
   *      skipping the worker; concurrent cold requests for one tile
   *      share one compose, and sharers wrap the bytes (a bitmap is
   *      single-use — Cesium may close it). Any failure falls back to
   *      step 3 for this tile.
   *   3. Bytes path via {@link getRgbaTile} (worker `rgba` bytes or
   *      local compose), copy + wrap.
   */
  async requestImage(
    x: number,
    y: number,
    level: number,
  ): Promise<ImageBitmap | undefined> {
    this._stats.recordRequest();
    if (!this._initialized) {
      await this.readyPromise;
    }
    if (!this._metadata) {
      this._stats.recordFailure();
      console.warn('CogImageryProvider: COG metadata not yet loaded');
      return undefined;
    }
    // Adaptive quality (2.3): requests deeper than the current cap are
    // served from the capped ancestor tile; Cesium upscales the bitmap
    // over the requested footprint. All downstream caches/keys then
    // consistently use the ancestor coordinates.
    const aq = this.adaptiveQuality;
    if (aq?.isCapped(level)) {
      this._stats.recordAdaptiveCappedRequest();
      const cappedLevel = aq.maximumLevel;
      const shift = level - cappedLevel;
      const ancestorX = Math.floor(x / 2 ** shift);
      const ancestorY = Math.floor(y / 2 ** shift);
      level = cappedLevel;
      x = ancestorX;
      y = ancestorY;
    }
    // 1. Warm byte cache.
    const warm = this._rgbaCache.get(`${level}/${x}/${y}`);
    if (warm) {
      try {
        const rgba = await warm;
        const bitmap = await this.rgbaToBitmap(rgba);
        this._stats.recordCacheHit();
        this.scheduleNeighborPrefetch(x, y, level);
        return bitmap;
      } catch {
        // Failed entry (pending eviction): fall through to cold paths.
      }
    }
    this._stats.recordCacheMiss();
    // 2. Cold tile: worker bitmap fast-path when available. The bitmap
    // arrives ready to hand to Cesium — no main-thread copy or wrap.
    // Concurrent callers for the same tile share one in-flight compose
    // (only its creator returns the bitmap; sharers wrap its bytes).
    const decoder = this.workerDecoder;
    if (decoder && this._composeInWorker && typeof decoder.composeBitmap === 'function') {
      const key = `${level}/${x}/${y}`;
      let pending = this._pendingBitmapComposes.get(key);
      let shared = pending !== undefined;
      if (!pending) {
        const { specs, nativeCoords, outputWidth, outputHeight, bbox } = this.prepareCompose(
          x,
          y,
          level,
        );
        // Item 3: fully cache-covered cold tile — compose locally
        // from the persistent sample cache instead of a worker job.
        const fromCache = await this.tryComposeFromCache(
          specs,
          nativeCoords,
          outputWidth,
          outputHeight,
          bbox,
        );
        if (fromCache) {
          this._stats.recordPersistentHit();
          this.scheduleNeighborPrefetch(x, y, level);
          return this.rgbaToBitmap(fromCache);
        }
        const compose = async (): Promise<CogComposedTileBitmap> => {
          // Existence checked by the `typeof` guard on this branch.
          const result = await decoder.composeBitmap!({
            sources: specs,
            mode: this.mode,
            nativeCoords,
            outputWidth,
            outputHeight,
            uint16StretchMax: this.uint16StretchMax,
            ...(this.demRender ? { demRender: this.demRender } : {}),
            ...(this.bandMath ? { bandMath: this.bandMath } : {}),
            // Item 3: collect decoded internal tiles for persistence.
            ...(this.idbCache ? { returnSamples: true } : {}),
          });
          await this.storeReturnedSamples(specs, result.samples);
          return result;
        };
        // The cache peek above awaited, so a concurrent caller may
        // have become the creator meanwhile: share its job instead of
        // starting a duplicate compose.
        const raced = this._pendingBitmapComposes.get(key);
        if (raced) {
          pending = raced;
          shared = true;
        } else {
          // Only the creator's compose is timed (sharers await the same
          // job; timing them too would over-count one slow load).
          pending = this.adaptiveQuality ? this.adaptiveQuality.measure(compose) : compose();
          this._stats.recordWorkerJob();
          this._pendingBitmapComposes.set(key, pending);
        }
      }
      try {
        const { bitmap, rgba } = await pending;
        // Keep the byte-cache contract: revisits wrap cached bytes
        // instead of composing again (no-op when caching is disabled).
        if (rgba) this._rgbaCache.set(key, rgba);
        this.scheduleNeighborPrefetch(x, y, level);
        if (shared && rgba) return this.rgbaToBitmap(rgba);
        return bitmap;
      } catch (err) {
        console.warn(
          'CogImageryProvider: worker bitmap compose failed, falling back to RGBA bytes path:',
          err,
        );
      } finally {
        if (!shared) this.syncAdaptiveMaximumLevel();
        if (this._pendingBitmapComposes.get(key) === pending) {
          this._pendingBitmapComposes.delete(key);
        }
      }
    }
    // 3. Bytes path (cached).
    try {
      const rgba = await this.getRgbaTile(x, y, level);
      const bitmap = await this.rgbaToBitmap(rgba);
      this.scheduleNeighborPrefetch(x, y, level);
      return bitmap;
    } catch (err) {
      this._stats.recordFailure();
      throw err;
    }
  }

  /**
   * Observability snapshot (see `core/provider-stats.ts`): Cesium-facing
   * request count, final-RGBA cache hits/misses (Cesium-facing requests
   * only; neighbour-prefetch warmings are not counted here), worker
   * compose/decode jobs, persistent-cache composes, adaptive-cap
   * rewrites and ultimate failures, plus the effective `maximumLevel`
   * right now. A copy — mutating it is harmless.
   */
  getStats(): ProviderStatsReport {
    return { ...this._stats.snapshot(), maximumLevel: this.maximumLevel };
  }
}
