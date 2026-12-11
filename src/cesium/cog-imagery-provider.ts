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
import { TiffMetadata } from '../core/cog-types';
import { NativeCoordsCache } from '../core/native-coords-cache';
import { PromiseLruCache } from '../core/promise-lru-cache';
import { CogWorkerDecoderLike } from '../core/cog-worker';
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
  cesium: any;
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
  readonly cesium: any;
  readonly rangeFetcher: RangeFetcher;
  readonly minimumLevel: number;
  readonly maximumLevel: number;
  readonly tileWidth: number;
  readonly tileHeight: number;
  /**
   * Coverage rectangle (`Cesium.Rectangle`, radians) — **required by
   * Cesium**. Tightens to the COG bounds after metadata load (unless a
   * `rectangle` option was supplied) and is always inset by ~1e-7°
   * per edge — see `RECTANGLE_EDGE_EPSILON_DEGREES` in `core/cog-geo.ts`.
   */
  rectangle: any;
  /** User-supplied fallback extent in degrees, for pixel mapping only. */
  private readonly _rectangleDegrees: { west: number; south: number; east: number; north: number } | undefined;
  /** WebMercator tiling scheme — **required by Cesium** (`tileXYToRectangle`). */
  readonly tilingScheme: any;
  readonly hasAlphaChannel = true;
  readonly errorEvent: any;
  ready = false; // becomes true after init()
  readonly readyPromise: Promise<boolean>;

  private _metadata: TiffMetadata | null = null;
  private _bandMetadatas: TiffMetadata[] | null = null;
  private _initialized = false;
  private readonly _tileCache: CogTileSampleCache;
  /** Off-main-thread tile decoder when Phase 3 worker mode is enabled. */
  readonly workerDecoder?: CogWorkerDecoderLike;
  private readonly _ownsWorkerDecoder: boolean;
  /** Run decode+resample in the worker (`rgba` jobs) when true. */
  private readonly _composeInWorker: boolean;
  private readonly _prefetchNeighbors: boolean;
  /** Pan-direction tracker: favours prefetch along the movement direction. */
  private readonly _panTracker = new PanDirectionTracker();
  /** Final RGBA tiles by `${level}/${x}/${y}`; failures self-evict. */
  private readonly _rgbaCache: PromiseLruCache<Uint8ClampedArray<ArrayBuffer>>;
  /** Native-coordinate computations by `${level}/${x}/${y}` (skips reprojection on revisits). */
  private readonly _nativeCoordsCache: NativeCoordsCache;

  constructor(options: CogImageryProviderOptions) {
    const hasBands =
      options.redUrl !== undefined || options.greenUrl !== undefined || options.blueUrl !== undefined;
    if (hasBands) {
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
    const decoder = this.workerDecoder;
    this._tileCache = new CogTileSampleCache(
      this.rangeFetcher,
      96,
      decoder
        ? (source, tx, ty) =>
            decoder.decodeSamples(
              source.url,
              source.metadata,
              tx * source.effTileW,
              ty * source.effTileL,
              source.overview,
            )
        : undefined,
    );

    this.readyPromise = this.init().then(() => true);
  }

  /**
   * Asynchronously reads COG header(s) + GeoKeys to discover layout, CRS and
   * extent. Must complete (await `readyPromise`) before requesting images.
   * In bands mode this also validates that all three COGs share one grid.
   */
  /** Read one COG's metadata in the worker when configured, else main thread. */
  private readMetadata(url: string): Promise<TiffMetadata> {
    return this.workerDecoder
      ? this.workerDecoder.readMetadata(url)
      : readCogMetadata(url, this.rangeFetcher);
  }

  private async init(): Promise<void> {
    if (this._initialized) return;

    let primary: TiffMetadata;
    if (this.mode === 'bands') {
      const urls = [this.redUrl as string, this.greenUrl as string, this.blueUrl as string];
      this._bandMetadatas = await Promise.all(urls.map((u) => this.readMetadata(u)));
      const [red, green, blue] = this._bandMetadatas as TiffMetadata[];
      primary = red as TiffMetadata;
      for (const [label, meta] of [['B03/green', green], ['B02/blue', blue]] as const) {
        const m = meta as TiffMetadata;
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
    if (this._ownsWorkerDecoder) {
      this.workerDecoder?.dispose();
    }
  }

  /** Returns tile credits (none). */
  getTileCredits(): any[] {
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
   * Produce one tile's final RGBA bytes (uncached core of
   * `requestImage`): reproject the tile's pixels into the COG's native
   * CRS, stream the overlapping COG overview tiles via Range, and
   * resample them — in the worker when configured (`rgba` job), else
   * locally. Metadata must be loaded (`_initialized`) by the caller.
   *
   * @returns RGBA bytes, `tileWidth * tileHeight * 4` long.
   */
  private async loadRgbaTile(
    x: number,
    y: number,
    level: number,
  ): Promise<Uint8ClampedArray<ArrayBuffer>> {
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

    // Phase 3 fast path: worker decodes + resamples, returns final
    // RGBA. Any failure (stale worker script, decode error) falls back
    // to the local path below for this tile only.
    if (this.workerDecoder && this._composeInWorker) {
      try {
        return await this.workerDecoder.composeRgba({
          sources: specs,
          mode: this.mode,
          nativeCoords,
          outputWidth: tw,
          outputHeight: th,
          uint16StretchMax: this.uint16StretchMax,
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
   * Request one Cesium imagery tile: serve its final RGBA bytes from
   * the tile cache when warm (or decode+resample them, possibly in a
   * worker), wrap a copy in an `ImageBitmap`, and return it. The copy
   * keeps the cached bytes immutable whatever Cesium does with the
   * bitmap.
   */
  async requestImage(
    x: number,
    y: number,
    level: number,
  ): Promise<ImageBitmap | undefined> {
    if (!this._initialized) {
      await this.readyPromise;
    }
    if (!this._metadata) {
      console.warn('CogImageryProvider: COG metadata not yet loaded');
      return undefined;
    }
    const rgba = await this.getRgbaTile(x, y, level);
    const copy = new Uint8ClampedArray(rgba.length);
    copy.set(rgba);
    const bitmap = await createImageBitmap(new ImageData(copy, this.tileWidth, this.tileHeight));
    this.scheduleNeighborPrefetch(x, y, level);
    return bitmap;
  }
}
