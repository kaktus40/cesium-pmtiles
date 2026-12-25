import * as cesium from 'cesium';
import { TilingScheme, Event, Credit, TileAvailability, HeightmapTerrainData, Rectangle } from 'cesium';
import { CogWorkerDecoderLike, CogIdbCache, CogIdbCacheOptions, DemRenderOptions, BandMathOptions } from './core/index.js';
export { o as CogTileLoader, p as CogTileSampleCache, J as PreparedRasterSource, R as RasterSourceSpec, Q as composeRasterTile, U as computeTileNativeCoords, Z as loadSourceTiles, _ as overlappingTileCoords, $ as prepareRasterSource, a2 as sampleBilinearHeightGrid } from './cog-worker-CG0gHY9b.js';
import { ProviderStatsReport } from './cesium/index.js';
import { RangeFetcher, AdaptiveQualityController, AdaptiveQualityOptions } from './core/index.js';
export { C as CreateOfflineViewerOptions, E as ElevationGridEstimate, a as ElevationGridOptions, b as ElevationGridResult, c as ElevationSampleProvider, O as OfflineImageryProviderLike, d as OfflineTerrainProviderLike, P as PanDirectionTracker, e as PanVector, T as TileCoord, f as TileGridBounds, g as TileGridSchemeLike, h as createOfflineViewer, i as directionalNeighborCoords, j as estimateElevationGridTiles, n as neighborTileCoords, s as sampleElevationGrid, k as scheduleTilePrefetch, t as tileGridBounds } from './tile-prefetch-DAIXcmcG.js';

/**
 * Options for constructing a CogTerrainProvider.
 */
interface CogTerrainProviderOptions {
    /** URL of the single-band numeric DEM COG (.tif / .cog.tif); Float32 recommended. */
    url: string;
    /** Cesium namespace (e.g. `import * as Cesium from 'cesium'`). */
    cesium: typeof cesium;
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
declare class CogTerrainProvider {
    readonly url: string;
    readonly cesium: typeof cesium;
    readonly rangeFetcher: RangeFetcher;
    /** Heightmap grid width in samples per tile. */
    readonly width: number;
    /** Heightmap grid height in samples per tile. */
    readonly height: number;
    readonly tilingScheme: TilingScheme;
    readonly errorEvent: Event;
    readonly credit: Credit | undefined;
    readonly hasWaterMask = false;
    readonly hasVertexNormals = false;
    readonly availability: TileAvailability;
    ready: boolean;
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
    private readonly _ownsWorkerDecoder;
    private readonly _prefetchNeighbors;
    /** Pan-direction tracker: favours prefetch along the movement direction. */
    private readonly _panTracker;
    private readonly minimumLevel;
    private maximumLevel;
    private readonly geoidOffsetMeters?;
    /**
     * Decoded internal DEM tiles keyed by `${overviewLevel}#${tx},${ty}`.
     * Concurrent requests coalesce; rejected decodes self-evict.
     */
    private readonly _heightTileCache;
    /** Observability counters (see `core/provider-stats.ts`); read via {@link getStats}. */
    private readonly _stats;
    private _metadata;
    private _bounds;
    constructor(options: CogTerrainProviderOptions);
    /**
     * Read DEM metadata: persistent cache first (2.2 hit = zero network),
     * else in the worker when configured, else main thread; fresh parses
     * are stored in the persistent cache when enabled.
     */
    private readMetadata;
    /** Lower `maximumLevel` to the adaptive-quality cap when it is deeper. */
    private syncAdaptiveMaximumLevel;
    /**
     * Read COG metadata, validate suitability, and register availability.
     * Rejects (via `readyPromise`) when the COG is not a georeferenced,
     * single-band Float32 DEM.
     */
    private initialize;
    /**
     * Cesium calls this to decide whether a tile exists before requesting it.
     */
    getTileDataAvailable(x: number, y: number, level: number): boolean;
    /**
     * Maximum geometric error for a level, estimated from the heightmap grid
     * size (same formula as Cesium's built-in providers).
     */
    getLevelMaximumGeometricError(level: number): number;
    /**
     * Request terrain geometry for one Cesium tile: fetch the overlapping COG
     * internal tiles (at the overview level matching `level`) and resample
     * them into a `width`×`height` heightmap.
     *
     * @returns `HeightmapTerrainData`, or `undefined` when the tile does not
     *          intersect the COG extent (Cesium then falls back gracefully).
     */
    requestTileGeometry(x: number, y: number, level: number): Promise<HeightmapTerrainData | undefined>;
    /** Warm same-level neighbours (opt-in) through the height cache. */
    private scheduleNeighborPrefetch;
    /**
     * Timed front-end of {@link loadTileGeometryNow}: with adaptive
     * quality enabled (2.3) each geometry load is measured and slow
     * loads lower the served level cap for subsequent requests.
     */
    private loadTileGeometry;
    /** Uncached-on-entry geometry load (internal tiles still use the height cache). */
    private loadTileGeometryNow;
    /**
     * Decode (or fetch from the height cache) the internal COG tile at tile
     * indices `(tx, ty)` of the chosen overview level. Cache hits refresh
     * recency (true LRU); a rejected decode evicts itself so the next
     * request retries instead of replaying the failure.
     *
     * @param overview — resolved overview level (undefined = full resolution).
     * @returns the decoded tile's dimensions and Float32 heights.
     */
    private decodeHeightTile;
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
    getStats(): ProviderStatsReport;
    dispose(): void;
}

/**
 * Options for constructing a CogImageryProvider. Provide either `url`
 * (single COG) or all of `redUrl`/`greenUrl`/`blueUrl` (band composite).
 */
interface CogImageryProviderOptions {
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
    cesium: typeof cesium;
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
    rectangle?: {
        west: number;
        south: number;
        east: number;
        north: number;
    };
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
declare class CogImageryProvider {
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
    readonly cesium: typeof cesium;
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
    private readonly _rectangleDegrees;
    /** WebMercator tiling scheme — **required by Cesium** (`tileXYToRectangle`). */
    readonly tilingScheme: TilingScheme;
    readonly hasAlphaChannel = true;
    readonly errorEvent: Event;
    ready: boolean;
    readonly readyPromise: Promise<boolean>;
    private _metadata;
    private _bandMetadatas;
    private _initialized;
    private readonly _tileCache;
    /** Off-main-thread tile decoder when Phase 3 worker mode is enabled. */
    readonly workerDecoder?: CogWorkerDecoderLike;
    /**
     * Persistent IndexedDB cache backing this provider (2.2), or
     * `undefined` when the `idbCache` option was not supplied. Survives
     * `dispose()` (that is its purpose); use `idbCache.clear()` /
     * `deleteByUrl()` to drop stored data explicitly.
     */
    readonly idbCache?: CogIdbCache;
    private readonly _ownsWorkerDecoder;
    /** Run decode+resample in the worker (`rgba` jobs) when true. */
    private readonly _composeInWorker;
    private readonly _prefetchNeighbors;
    /** Pan-direction tracker: favours prefetch along the movement direction. */
    private readonly _panTracker;
    /** Final RGBA tiles by `${level}/${x}/${y}`; failures self-evict. */
    private readonly _rgbaCache;
    /**
     * In-flight worker bitmap composes by `${level}/${x}/${y}` (2.1):
     * concurrent cold requests for one tile share a single worker job;
     * only the creator returns the single-use bitmap directly, sharers
     * wrap the accompanying bytes instead. Entries live only until the
     * compose settles (the bytes then move into `_rgbaCache`).
     */
    private readonly _pendingBitmapComposes;
    /** Native-coordinate computations by `${level}/${x}/${y}` (skips reprojection on revisits). */
    private readonly _nativeCoordsCache;
    /** Observability counters (see `core/provider-stats.ts`); read via {@link getStats}. */
    private readonly _stats;
    constructor(options: CogImageryProviderOptions);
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
    private readMetadata;
    /** Mirror an adaptive-quality downgrade onto the public `maximumLevel`. */
    private syncAdaptiveMaximumLevel;
    private init;
    /**
     * Terminate the internally created decode worker (`cogWorkerUrl` mode).
     * A caller-supplied `cogWorkerDecoder` is left running — its lifecycle
     * belongs to the caller. Safe to call when no worker is configured.
     */
    dispose(): void;
    /** Returns tile credits (none). */
    getTileCredits(): Credit[];
    /** Cesium tile extent in degrees, via the WebMercator tiling scheme. */
    private tileExtent;
    /**
     * Target native pixel size (native units per pixel) for a Cesium zoom
     * level, used to pick the COG overview: WebMercator ground resolution is
     * 156543.03392 / 2^level metres per pixel at the equator.
     */
    private targetPixelSize;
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
    private prepareCompose;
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
    private loadRgbaTile;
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
    private tryComposeFromCache;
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
    private storeReturnedSamples;
    private loadRgbaTileNow;
    /**
     * Final-RGBA cache front-end: repeat requests for `(x, y, level)`
     * resolve to the same byte promise (hits refresh LRU recency,
     * failures self-evict). With `tileCacheMaxEntries: 0` every call
     * loads directly.
     */
    private getRgbaTile;
    /**
     * Warm same-level neighbours of a served tile (opt-in). Neighbours
     * whose extent does not intersect the coverage rectangle are skipped
     * — they would only compose transparent pixels.
     */
    private scheduleNeighborPrefetch;
    /**
     * Wrap final RGBA bytes in an `ImageBitmap`. A copy is made first so
     * the cached bytes stay immutable whatever Cesium does with the bitmap.
     *
     * @param rgba — interleaved RGBA bytes, `tileWidth * tileHeight * 4` long.
     * @returns bitmap of `tileWidth` × `tileHeight` pixels.
     */
    private rgbaToBitmap;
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
    requestImage(x: number, y: number, level: number): Promise<ImageBitmap | undefined>;
    /**
     * Observability snapshot (see `core/provider-stats.ts`): Cesium-facing
     * request count, final-RGBA cache hits/misses (Cesium-facing requests
     * only; neighbour-prefetch warmings are not counted here), worker
     * compose/decode jobs, persistent-cache composes, adaptive-cap
     * rewrites and ultimate failures, plus the effective `maximumLevel`
     * right now. A copy — mutating it is harmless.
     */
    getStats(): ProviderStatsReport;
}

/** Routing mode for {@link MultiCogImageryProvider}. */
type MultiCogMode = 'mosaic' | 'temporal';
/** Configuration options for {@link MultiCogImageryProvider}. */
interface MultiCogImageryProviderOptions {
    /** Ordered list of child `CogImageryProvider` instances (at least 1). */
    layers: CogImageryProvider[];
    /** Cesium namespace (e.g. `import * as Cesium from 'cesium'`). */
    cesium: typeof cesium;
    /** `'mosaic'` (default: spatial routing) or `'temporal'` (active date index). */
    mode?: MultiCogMode;
    /** Initial active layer index when `mode === 'temporal'` (default: `0`). */
    activeIndex?: number;
    /** Minimum zoom level override (default: `0`). */
    minimumLevel?: number;
    /** Maximum zoom level override (default: `18`). */
    maximumLevel?: number;
    /** Optional credit string. */
    credit?: string;
}
/**
 * Spatial mosaic or temporal switcher over multiple {@link CogImageryProvider} instances.
 */
declare class MultiCogImageryProvider {
    readonly layers: readonly CogImageryProvider[];
    readonly tilingScheme: TilingScheme;
    readonly tileWidth: number;
    readonly tileHeight: number;
    readonly minimumLevel: number;
    readonly maximumLevel: number;
    readonly hasAlphaChannel = true;
    readonly errorEvent: Event;
    readonly credit: Credit | undefined;
    readonly mode: MultiCogMode;
    rectangle: Rectangle;
    ready: boolean;
    readonly readyPromise: Promise<boolean>;
    private readonly Cesium;
    private _activeIndex;
    constructor(options: MultiCogImageryProviderOptions);
    /** Current active layer index in `'temporal'` mode. */
    get activeIndex(): number;
    /** Switch the active layer index in `'temporal'` mode (clamped to valid range). */
    setActiveIndex(index: number): void;
    getTileCredits(): Credit[];
    requestImage(x: number, y: number, level: number): Promise<ImageBitmap | ImageData | undefined>;
    /** Aggregate observability counters across all child COG layers. */
    getStats(): ProviderStatsReport;
    dispose(): void;
}

export { CogImageryProvider, CogTerrainProvider, MultiCogImageryProvider };
export type { CogImageryProviderOptions, CogTerrainProviderOptions, MultiCogImageryProviderOptions, MultiCogMode };
