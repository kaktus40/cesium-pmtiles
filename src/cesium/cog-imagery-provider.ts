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
 *   - Phase 3+: with `cogWorkerDecoder`/`cogWorkerUrl`, both metadata
 *     parsing and internal tile decompression run in a Web Worker
 *     (`core/cog-worker.ts`); results return transferable. Without a
 *     worker the same code paths run on the main thread.
 */

import { readCogMetadata } from '../core/cog-decoder';
import {
  getCogCrs,
  getCogLonLatBounds,
  selectOverviewByNativePixelSize,
} from '../core/cog-geo';
import { projectLonLat } from '../core/cog-projection';
import { TiffMetadata } from '../core/cog-types';
import { CogWorkerDecoder, createCogWorkerDecoder } from '../core/cog-worker';
import { RangeFetcher } from '../core/range-fetcher';
import {
  CogTileSampleCache,
  RasterSourceSpec,
  composeRasterTile,
  loadSourceTiles,
  prepareRasterSource,
} from './cog-rasterizer';

/**
 * Inward epsilon (degrees, ~1.1 cm) applied to every edge of the Cesium
 * coverage rectangle. CesiumJS crashes in
 * `ImageryLayer._createTileImagerySkeletons` when a provider edge lies
 * *exactly* on a terrain tile boundary (classic case: an EPSG:4326 COG
 * starting at latitude 0 — the equator is always a GeographicTilingScheme
 * tile boundary): for the terrain tile on the other side, Cesium clamps
 * the imagery rectangle to a degenerate line, the subsequent
 * `Rectangle.intersection` returns `undefined`, and
 * `WebMercatorTilingScheme.rectangleToNativeRectangle(undefined)` throws
 * `Cannot read properties of undefined (reading 'west')`, halting
 * rendering. Counterexample: `test_webp.tif` spans lon 0..64 / lat 0..64
 * and crashed the demo viewer exactly this way. Insetting each edge by
 * a negligible epsilon keeps every clamped intersection one tile-row /
 * one tile-column inside the provider extent, so intersections stay
 * non-degenerate. Pixel mapping still uses the exact COG bounds
 * (`_rectangleDegrees`/`fallbackBounds`), so no imagery is lost beyond
 * this ~1 cm rim.
 */
const RECTANGLE_EDGE_EPSILON_DEGREES = 1e-7;

/** Bounds in degrees (west/south/east/north), the working unit for extents before conversion to Cesium radians. */
interface BoundsDegrees {
  west: number;
  south: number;
  east: number;
  north: number;
}

/**
 * Return `bounds` shrunk inward by `RECTANGLE_EDGE_EPSILON_DEGREES` on
 * each side (less for tiny extents, capped at a quarter of the smaller
 * dimension so the rectangle never inverts).
 */
function insetBoundsDegrees(bounds: BoundsDegrees): BoundsDegrees {
  const width = bounds.east - bounds.west;
  const height = bounds.north - bounds.south;
  const epsX = width > 0 ? Math.min(RECTANGLE_EDGE_EPSILON_DEGREES, width / 4) : 0;
  const epsY = height > 0 ? Math.min(RECTANGLE_EDGE_EPSILON_DEGREES, height / 4) : 0;
  return {
    west: bounds.west + epsX,
    south: bounds.south + epsY,
    east: bounds.east - epsX,
    north: bounds.north - epsY,
  };
}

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
   * Phase 3: decode internal COG tiles in a Web Worker instead of the main
   * thread. Provide an existing decoder…
   */
  cogWorkerDecoder?: CogWorkerDecoder;
  /**
   * …or the URL of the built worker script (`dist/cog-worker.js`), from
   * which a decoder (and worker) is created and owned by this provider.
   * The worker fetches tiles itself (same CORS/Range requirements); results
   * come back transferable (zero copy). `dispose()` terminates an
   * internally created worker.
   */
  cogWorkerUrl?: string | URL;
}

/**
 * Direct CesiumJS ImageryProvider backed by one COG, or by three
 * single-band COGs composed as natural colour.
 *
 * Usage examples:
 * ```ts
 * import { CogImageryProvider } from 'cesium-pmtiles';
 * import { RangeFetcher } from 'cesium-pmtiles/core';
 *
 * // Single imagery COG (any supported CRS, e.g. Sentinel-2 TCI in UTM):
 * const fetcher = new RangeFetcher();
 * const provider = new CogImageryProvider({
 *   url: './data/ortho.cog.tif',
 *   cesium: Cesium,
 *   rangeFetcher: fetcher,
 * });
 *
 * // Sentinel-2 natural colour from separate bands (reflectance x10000,
 * // stretched so reflectance 0.3 renders as white):
 * const s2 = new CogImageryProvider({
 *   redUrl: 'https://…/S2B_…/B04.tif',
 *   greenUrl: 'https://…/S2B_…/B03.tif',
 *   blueUrl: 'https://…/S2B_…/B02.tif',
 *   uint16StretchMax: 3000,
 *   cesium: Cesium,
 *   rangeFetcher: fetcher,
 * });
 * viewer.imageryLayers.addImageryProvider(s2);
 * ```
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
   * Coverage rectangle as a `Cesium.Rectangle` (radians) — **required by
   * Cesium** (ImageryLayer intersects it with tile rectangles). Defaults to
   * the full WebMercator scheme rectangle, then tightens to the COG's
   * lon/lat bounds once metadata is loaded (unless the user supplied an
   * explicit `rectangle` option, in degrees). Either way the exposed
   * rectangle is inset by ~1e-7 degrees per edge: an edge exactly on a
   * terrain tile boundary (e.g. south = 0) makes Cesium compute a
   * degenerate (zero-area) intersection for the neighbouring terrain
   * tile and crash while rendering — see `RECTANGLE_EDGE_EPSILON_DEGREES`.
   */
  rectangle: any;
  /** User-supplied fallback extent in degrees, for pixel mapping only. */
  private readonly _rectangleDegrees:
    | { west: number; south: number; east: number; north: number }
    | undefined;
  /**
   * WebMercator tiling scheme — **required by Cesium**: `ImageryLayer`
   * creation calls `provider.tilingScheme.tileXYToRectangle(...)`.
   */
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
  readonly workerDecoder?: CogWorkerDecoder;
  private readonly _ownsWorkerDecoder: boolean;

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
        ? createCogWorkerDecoder(options.cogWorkerUrl)
        : undefined);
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
   * Request one Cesium imagery tile: reproject its pixels into the COG's
   * native CRS, stream the overlapping COG overview tiles via Range
   * (cached), and return the resampled ImageBitmap.
   */
  async requestImage(
    x: number,
    y: number,
    level: number,
  ): Promise<ImageBitmap | undefined> {
    if (!this._initialized) {
      await this.readyPromise;
    }
    const primary = this._metadata;
    if (!primary) {
      console.warn('CogImageryProvider: COG metadata not yet loaded');
      return undefined;
    }
    const crs = getCogCrs(primary);
    const extent = this.tileExtent(x, y, level);
    const tw = this.tileWidth;
    const th = this.tileHeight;

    // Per-pixel native coordinates: longitude is linear across a
    // WebMercator tile; latitude is linear in Mercator Y per row.
    const mercY = (latDeg: number) =>
      Math.log(Math.tan(Math.PI / 4 + (latDeg * Math.PI) / 360));
    const mercNorth = mercY(extent.north);
    const mercSouth = mercY(extent.south);
    const nativeCoords = new Float32Array(tw * th * 2);
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (let row = 0; row < th; row++) {
      const my = mercNorth + ((row + 0.5) / th) * (mercSouth - mercNorth);
      const lat = ((2 * Math.atan(Math.exp(my)) - Math.PI / 2) * 180) / Math.PI;
      for (let col = 0; col < tw; col++) {
        const lon = extent.west + ((col + 0.5) / tw) * (extent.east - extent.west);
        const native = projectLonLat(crs, lon, lat);
        const i = (row * tw + col) * 2;
        nativeCoords[i] = native.x;
        nativeCoords[i + 1] = native.y;
        if (native.x < minX) minX = native.x;
        if (native.x > maxX) maxX = native.x;
        if (native.y < minY) minY = native.y;
        if (native.y > maxY) maxY = native.y;
      }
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

    const rgba = composeRasterTile({
      sources,
      mode: this.mode,
      nativeCoords,
      outputWidth: tw,
      outputHeight: th,
      uint16StretchMax: this.uint16StretchMax,
    });
    return createImageBitmap(new ImageData(rgba, tw, th));
  }
}
