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
 */

import { RangeFetcher } from '../core/range-fetcher';
import { readCogMetadata, decodeCogTileFloat32 } from '../core/cog-decoder';
import { cogExtentToPixels, getCogBounds, getCogCrs, selectOverview } from '../core/cog-geo';
import { SampleFormat, TiffMetadata } from '../core/cog-types';
import { CogWorkerDecoder, createCogWorkerDecoder } from '../core/cog-worker';

/**
 * Options for constructing a CogTerrainProvider.
 */
export interface CogTerrainProviderOptions {
  /** URL of the single-band numeric DEM COG (.tif / .cog.tif); Float32 recommended. */
  url: string;
  /** Cesium namespace (e.g. `import * as Cesium from 'cesium'`). */
  cesium: any;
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
   * thread. Provide an existing decoder…
   */
  cogWorkerDecoder?: CogWorkerDecoder;
  /**
   * …or the URL of the built worker script (`dist/cog-worker.js`), from
   * which a decoder (and worker) is created and owned by this provider.
   * `dispose()` terminates an internally created worker.
   */
  cogWorkerUrl?: string | URL;
  /**
   * Maximum number of decoded internal DEM tiles kept in the height cache
   * (default: 96; `0` disables caching). Neighbouring Cesium tiles usually
   * share internal COG tiles, so a warm cache turns pan/zoom requests into
   * cache hits instead of new Range fetches + decodes. Each cached tile is
   * a Float32 grid of the COG's internal tile size (512x512 ≈ 1 MiB), so
   * lower this on memory-constrained clients.
   */
  tileCacheMaxEntries?: number;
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
  readonly cesium: any;
  readonly rangeFetcher: RangeFetcher;
  /** Heightmap grid width in samples per tile. */
  readonly width: number;
  /** Heightmap grid height in samples per tile. */
  readonly height: number;
  readonly tilingScheme: any;
  readonly errorEvent: any;
  readonly credit: any;
  readonly hasWaterMask = false;
  readonly hasVertexNormals = false;
  readonly availability: any;
  ready = false;
  readonly readyPromise: Promise<boolean>;
  /** Off-main-thread tile decoder when Phase 3 worker mode is enabled. */
  readonly workerDecoder?: CogWorkerDecoder;
  private readonly _ownsWorkerDecoder: boolean;

  private readonly minimumLevel: number;
  private maximumLevel: number;
  /** Maximum decoded-tile cache entries (`0` = disabled). */
  private readonly tileCacheMaxEntries: number;
  /**
   * LRU cache of decoded internal DEM tiles, keyed by
   * `${overviewLevel}#${tx},${ty}` (tile indices at that level). Values are
   * promises so concurrent requests for the same tile coalesce into one
   * decode; rejected promises evict themselves so a transient failure does
   * not poison the tile forever.
   */
  private readonly _heightTileCache = new Map<
    string,
    Promise<{ width: number; height: number; heights: Float32Array }>
  >();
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
    this.tileCacheMaxEntries = Math.max(0, options.tileCacheMaxEntries ?? 96);
    this.tilingScheme = new Cesium.GeographicTilingScheme();
    this.errorEvent = new Cesium.Event();
    this.credit = options.credit ? new Cesium.Credit(options.credit) : undefined;
    this._ownsWorkerDecoder = !options.cogWorkerDecoder && options.cogWorkerUrl !== undefined;
    this.workerDecoder =
      options.cogWorkerDecoder ??
      (options.cogWorkerUrl !== undefined
        ? createCogWorkerDecoder(options.cogWorkerUrl)
        : undefined);
    this.availability = new Cesium.TileAvailability(this.tilingScheme, 22);

    this.readyPromise = this.initialize();
  }

  /**
   * Read COG metadata, validate suitability, and register availability.
   * Rejects (via `readyPromise`) when the COG is not a georeferenced,
   * single-band Float32 DEM.
   */
  private async initialize(): Promise<boolean> {
    const metadata = this.workerDecoder
      ? await this.workerDecoder.readMetadata(this.url)
      : await readCogMetadata(this.url, this.rangeFetcher);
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
  async requestTileGeometry(x: number, y: number, level: number): Promise<any> {
    if (!this.ready) {
      await this.readyPromise;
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
        const value = sampleBilinear(grid, gridW, gridH, gx, gy);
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

    return new Cesium.HeightmapTerrainData({
      buffer,
      width: this.width,
      height: this.height,
      minimumHeight: minHeight,
      maximumHeight: maxHeight,
      childTileMask: 15,
      createdByUpsampling: false,
    });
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
    const key = `${overview?.level ?? 0}#${tx},${ty}`;
    if (this.tileCacheMaxEntries > 0) {
      const cached = this._heightTileCache.get(key);
      if (cached) {
        // Refresh recency: re-insert at the Map's tail (most-recent end).
        this._heightTileCache.delete(key);
        this._heightTileCache.set(key, cached);
        return cached;
      }
    }
    const promise = (async () => {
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
      return { width: decoded.width, height: decoded.height, heights: decoded.heights };
    })();
    if (this.tileCacheMaxEntries > 0) {
      // Evict on failure (a later request must retry, not replay), and
      // bound the cache by evicting least-recently-used entries.
      promise.catch(() => {
        if (this._heightTileCache.get(key) === promise) this._heightTileCache.delete(key);
      });
      this._heightTileCache.set(key, promise);
      while (this._heightTileCache.size > this.tileCacheMaxEntries) {
        const oldest = this._heightTileCache.keys().next().value;
        if (oldest === undefined || oldest === key) break;
        this._heightTileCache.delete(oldest);
      }
    }
    return promise;
  }

  /**
   * Terminate the internally created decode worker (`cogWorkerUrl` mode).
   * A caller-supplied `cogWorkerDecoder` is left running — its lifecycle
   * belongs to the caller (e.g. one decoder shared by imagery + terrain).
   * Safe to call when no worker is configured.
   */
  dispose(): void {
    this._heightTileCache.clear();
    if (this._ownsWorkerDecoder) {
      this.workerDecoder?.dispose();
    }
  }
}

/**
 * Bilinearly sample a row-major height grid at fractional pixel-centre
 * coordinates `(gx, gy)`. Neighbours that are missing (NaN) are excluded and
 * the weights renormalised; returns NaN when no valid neighbour exists.
 *
 * @param grid — row-major samples (NaN = missing).
 * @param gridWidth — grid width in pixels.
 * @param gridHeight — grid height in pixels.
 * @param gx — X in pixel-centre coordinates (0 = centre of leftmost pixel).
 * @param gy — Y in pixel-centre coordinates (0 = centre of topmost pixel).
 */
function sampleBilinear(
  grid: Float32Array,
  gridWidth: number,
  gridHeight: number,
  gx: number,
  gy: number,
): number {
  const x0 = Math.max(0, Math.min(gridWidth - 1, Math.floor(gx)));
  const y0 = Math.max(0, Math.min(gridHeight - 1, Math.floor(gy)));
  const x1 = Math.min(gridWidth - 1, x0 + 1);
  const y1 = Math.min(gridHeight - 1, y0 + 1);
  const fx = Math.max(0, Math.min(1, gx - x0));
  const fy = Math.max(0, Math.min(1, gy - y0));

  let sum = 0;
  let weightSum = 0;
  const corners: Array<[number, number, number]> = [
    [x0, y0, (1 - fx) * (1 - fy)],
    [x1, y0, fx * (1 - fy)],
    [x0, y1, (1 - fx) * fy],
    [x1, y1, fx * fy],
  ];
  for (const [cx, cy, weight] of corners) {
    if (weight === 0) continue;
    const value = grid[cy * gridWidth + cx] ?? Number.NaN;
    if (Number.isFinite(value)) {
      sum += value * weight;
      weightSum += weight;
    }
  }
  return weightSum > 0 ? sum / weightSum : Number.NaN;
}
