/**
 * @module core/cog-rasterize
 *
 * Purpose:
 *   Renders one Cesium imagery tile (256x256 RGBA) from decoded COG sample
 *   tiles by per-pixel resampling: geographic or projected (UTM) COGs,
 *   single multi-band COGs, and natural-colour composites built from three
 *   separate single-band COGs (e.g. Sentinel-2 B04/B03/B02 reflectance
 *   bands). This is the piece that makes projected COGs work in Cesium's
 *   WebMercator tile grid: every output pixel is converted lon/lat ->
 *   native CRS metres -> COG pixel coordinates and bilinearly sampled.
 *   The module is Cesium-free on purpose (it only needs decoded samples
 *   and native coordinates), so the Phase 3 COG Web Worker can run the
 *   whole decode+compose pipeline off the main thread (`rgba` jobs in
 *   `cog-worker.ts`); `src/cesium/cog-rasterizer.ts` re-exports it for
 *   backward compatibility with the Phase 2 layout.
 *
 * Data flow:
 *   provider computes native (x, y) per output pixel
 *     -> `loadSourceTiles` fetches+decodes the overlapping COG tiles (cached)
 *     -> `composeRasterTile` bilinearly samples them into RGBA bytes
 *     -> provider wraps the bytes in an ImageBitmap for Cesium.
 *
 * Key design decisions / invariants:
 *   - Only the COG internal tiles overlapping the requested tile (plus a
 *     1-pixel margin) are fetched, via HTTP Range — see CogTileSampleCache.
 *   - Bilinear corners that fall on the no-data value are replaced by the
 *     centre value, so no-data borders do not darken edges; a pixel whose
 *     nearest sample is no-data (or outside the image) is transparent.
 *   - Paletted images are sampled nearest-neighbour (palette indices are
 *     categorical, interpolation would invent colours).
 *   - Float32 imagery samples are assumed normalised to [0, 1].
 *   - The sample cache is a true promise LRU (hits refresh recency,
 *     failures self-evict), shared by the main thread and each worker,
 *     so overlapping output tiles decode each internal COG tile once.
 */

import { decodeCogTileSamples } from './cog-decoder';
import {
  CogOverview,
  DecodedSamplesTile,
  DemRenderOptions,
  BandMathOptions,
  PhotometricInterpretation,
  TiffMetadata,
} from './cog-types';
import { nativePixelSizeAtLevel } from './cog-geo';
import { CogCrs, projectLonLat } from './cog-projection';
import { CogIdbCache } from './cog-idb-cache';
import { PromiseLruCache } from './promise-lru-cache';
import { RangeFetcher } from './range-fetcher';
import { sampleToByte } from './cog-resample';

/** One COG participating in a render: a single image, or one colour band. */
export interface RasterSourceSpec {
  /** COG URL (Range fetches go here). */
  url: string;
  /** Parsed metadata of that COG. */
  metadata: TiffMetadata;
  /** Resolution level to sample (undefined = full resolution). */
  overview?: CogOverview;
  /**
   * Lon/lat bounds used to synthesise a geotransform when the COG carries
   * none (its `origin`/`pixelScale` are missing). Required then.
   */
  fallbackBounds?: { west: number; south: number; east: number; north: number };
}

/** A RasterSourceSpec resolved to concrete pixel geometry at one level. */
export interface PreparedRasterSource extends RasterSourceSpec {
  /** Image width in pixels at the chosen level. */
  effWidth: number;
  /** Image height in pixels at the chosen level. */
  effHeight: number;
  /** Internal tile width in pixels at the chosen level. */
  effTileW: number;
  /** Internal tile length in pixels at the chosen level. */
  effTileL: number;
  /** Native units per pixel (metres for UTM, degrees for EPSG:4326). */
  pixelSizeX: number;
  pixelSizeY: number;
  /** Native coordinate of the top-left pixel corner. */
  originX: number;
  originY: number;
  /** Decoded internal tiles covering the current request, keyed by tx/ty. */
  tiles: Map<number, DecodedSamplesTile>;
}

/** Numeric map key for an internal tile coordinate (tile counts are < 2^16). */
function tileKey(tx: number, ty: number): number {
  return tx * 65536 + ty;
}

/**
 * Resolve a source spec into pixel geometry at its chosen level. Falls back
 * to `fallbackBounds` when the COG has no georeferencing tags.
 *
 * @throws when neither georeferencing nor fallback bounds are available.
 */
export function prepareRasterSource(spec: RasterSourceSpec): PreparedRasterSource {
  const { metadata, overview } = spec;
  const effWidth = overview?.width ?? metadata.width;
  const effHeight = overview?.height ?? metadata.height;
  let originX = metadata.origin?.lon;
  let originY = metadata.origin?.lat;
  let pixelSizeX = nativePixelSizeAtLevel(metadata, overview)?.x;
  let pixelSizeY = nativePixelSizeAtLevel(metadata, overview)?.y;
  if (
    (originX === undefined || originY === undefined || !pixelSizeX || !pixelSizeY) &&
    spec.fallbackBounds
  ) {
    const b = spec.fallbackBounds;
    originX = b.west;
    originY = b.north;
    pixelSizeX = (b.east - b.west) / effWidth;
    pixelSizeY = (b.north - b.south) / effHeight;
  }
  if (
    originX === undefined ||
    originY === undefined ||
    !pixelSizeX ||
    !pixelSizeY ||
    pixelSizeX <= 0 ||
    pixelSizeY <= 0
  ) {
    throw new Error(
      `COG ${spec.url} has no usable georeferencing (ModelPixelScale/ModelTiepoint) ` +
        'and no fallback bounds were provided.',
    );
  }
  return {
    ...spec,
    effWidth,
    effHeight,
    effTileW: overview?.tileWidth ?? metadata.tileWidth,
    effTileL: overview?.tileLength ?? metadata.tileLength,
    pixelSizeX,
    pixelSizeY,
    originX,
    originY,
    tiles: new Map(),
  };
}

/**
 * Per-pixel native-CRS coordinates for one Cesium WebMercator tile: the
 * `(x, y)` every output pixel must sample, plus their bounding box (used
 * to select the overlapping internal COG tiles).
 *
 * Longitude is linear across a WebMercator tile; latitude is linear in
 * Mercator Y per row, and each lon/lat is projected into the COG's native
 * CRS (degrees for EPSG:4326, metres for UTM/EPSG:3857). Pixel centres
 * are sampled (`(col + 0.5) / width`).
 *
 * @param crs — COG coordinate reference system (from `getCogCrs`).
 * @param extent — tile lon/lat extent in degrees.
 * @param outputWidth — output tile width in pixels.
 * @param outputHeight — output tile height in pixels.
 * @returns interleaved Float32 `(x, y)` pairs (row-major, length
 *          `outputWidth * outputHeight * 2`) and their min/max bounds in
 *          native units.
 */
export function computeTileNativeCoords(options: {
  crs: CogCrs;
  extent: { west: number; south: number; east: number; north: number };
  outputWidth: number;
  outputHeight: number;
}): {
  nativeCoords: Float32Array;
  bbox: { minX: number; minY: number; maxX: number; maxY: number };
} {
  const { crs, extent, outputWidth: tw, outputHeight: th } = options;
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
  return { nativeCoords, bbox: { minX, minY, maxX, maxY } };
}

/**
 * Loads one internal tile of a prepared source. The default implementation
 * decodes on the main thread (`decodeCogTileSamples`); Phase 3 providers
 * may inject a Web-Worker-backed loader (`CogWorkerDecoder.decodeSamples`)
 * so decompression happens off the UI thread.
 */
export type CogTileLoader = (
  source: PreparedRasterSource,
  tx: number,
  ty: number,
) => Promise<DecodedSamplesTile>;

/**
 * Promise LRU of decoded COG sample tiles, shared across imagery tile
 * requests (on the main thread and inside each COG worker) so neighbouring
 * output tiles hitting the same internal COG tile cost one Range fetch,
 * not many. Hits refresh recency; a rejected decode evicts itself so a
 * transient failure is retried instead of replayed forever.
 */
export class CogTileSampleCache {
  private readonly cache: PromiseLruCache<DecodedSamplesTile>;

  /**
   * @param rangeFetcher — fetcher shared with the COG decoder.
   * @param maxEntries — maximum cached tiles before LRU eviction (`0`
   *        disables caching: every `get` decodes).
   * @param tileLoader — optional custom tile loader (e.g. a Web Worker
   *        decoder); defaults to main-thread `decodeCogTileSamples`.
   * @param persistentCache — optional cross-reload cache
   *        (`core/cog-idb-cache.ts`, IMPROVEMENTS 2.2): on an in-memory
   *        miss the persistent cache is consulted before decoding, and
   *        freshly decoded tiles are stored in it under the source
   *        metadata's ETag. Storage failures degrade to plain decoding.
   */
  constructor(
    private readonly rangeFetcher: RangeFetcher,
    maxEntries = 96,
    private readonly tileLoader?: CogTileLoader,
    private readonly persistentCache?: CogIdbCache,
  ) {
    this.cache = new PromiseLruCache<DecodedSamplesTile>(maxEntries);
  }

  /** Number of entries currently held (for tests/diagnostics). */
  get size(): number {
    return this.cache.size;
  }

  /** Drop every cached tile. In-flight promises are unaffected. */
  clear(): void {
    this.cache.clear();
  }

  /**
   * Get (decoding on first use) the internal tile `(tx, ty)` of a source.
   * Coordinates are tile indices at the source's chosen resolution level.
   * Concurrent requests for the same tile coalesce onto one decode.
   */
  /** Cache key of one internal tile of `source` (url + overview level + indices). */
  private keyOf(source: PreparedRasterSource, tx: number, ty: number): string {
    const level = source.overview?.level ?? 0;
    return `${source.url}#${level}#${tx},${ty}`;
  }

  get(source: PreparedRasterSource, tx: number, ty: number): Promise<DecodedSamplesTile> {
    const level = source.overview?.level ?? 0;
    const key = this.keyOf(source, tx, ty);
    return this.cache.getOrLoad(key, async () => {
      const persistent = this.persistentCache;
      if (persistent) {
        // Cross-reload hit (2.2): the ETag check inside also guards
        // against the file having been replaced since the tile stored.
        const hit = await persistent.getSamples(
          source.url, level, tx, ty, source.metadata.etag,
        );
        if (hit) return hit;
      }
      const tile = this.tileLoader
        ? await this.tileLoader(source, tx, ty)
        : await decodeCogTileSamples(
            source.url,
            this.rangeFetcher,
            source.metadata,
            tx * source.effTileW,
            ty * source.effTileL,
            source.overview,
          );
      if (persistent) {
        await persistent.putSamples(
          source.url, level, tx, ty, tile, source.metadata.etag,
        );
      }
      return tile;
    });
  }

  /**
   * Look up one internal tile WITHOUT decoding: in-memory hit first,
   * then the persistent cache (a hit also warms the in-memory cache).
   * Returns `undefined` on any miss/failure — the caller decides how
   * to load it (e.g. a worker `rgba` job). Used by the imagery
   * provider's worker fast-path to serve tiles entirely from cache.
   */
  async peek(
    source: PreparedRasterSource,
    tx: number,
    ty: number,
  ): Promise<DecodedSamplesTile | undefined> {
    const key = this.keyOf(source, tx, ty);
    const memory = this.cache.get(key);
    if (memory) {
      try {
        return await memory;
      } catch {
        return undefined; // rejected entries self-evict; treat as a miss
      }
    }
    const persistent = this.persistentCache;
    if (!persistent) return undefined;
    const level = source.overview?.level ?? 0;
    const hit = await persistent.getSamples(source.url, level, tx, ty, source.metadata.etag);
    if (hit) this.cache.set(key, hit);
    return hit;
  }

  /**
   * Store an externally decoded tile (e.g. one returned by a worker
   * `rgba` job) in the in-memory cache and, when configured, the
   * persistent cache under the source metadata's ETag. Persistent
   * failures are swallowed (best-effort, like every cache write here).
   */
  async put(
    source: PreparedRasterSource,
    tx: number,
    ty: number,
    tile: DecodedSamplesTile,
  ): Promise<void> {
    this.cache.set(this.keyOf(source, tx, ty), tile);
    const persistent = this.persistentCache;
    if (!persistent) return;
    const level = source.overview?.level ?? 0;
    try {
      await persistent.putSamples(source.url, level, tx, ty, tile, source.metadata.etag);
    } catch {
      // Persistence is best-effort: the memory cache above already
      // holds the tile, and `CogIdbCache` reports via its `onError`.
    }
  }

  /**
   * Populate `source.tiles` from the caches alone (no decoding) for
   * every internal tile overlapping `bbox`.
   *
   * @returns `true` when every needed tile was found (the source is
   *          then ready for `composeRasterTile`); `false` on the
   *          first miss — any tiles already placed stay harmless
   *          because the prepared source is per-request.
   */
  async tryLoadSourceTiles(
    source: PreparedRasterSource,
    bbox: { minX: number; minY: number; maxX: number; maxY: number },
  ): Promise<boolean> {
    for (const { tx, ty } of overlappingTileCoords(source, bbox)) {
      const tile = await this.peek(source, tx, ty);
      if (!tile) return false;
      source.tiles.set(tileKey(tx, ty), tile);
    }
    return true;
  }
}

/**
 * Internal tile indices of `source` overlapping the native-coordinate
 * bounding box `bbox`, plus the 1-pixel margin bilinear sampling
 * needs (the same selection {@link loadSourceTiles} fetches).
 *
 * @param bbox — native CRS bounds [minX, minY, maxX, maxY] to cover.
 * @returns tile indices in row-major order (empty when disjoint).
 */
export function overlappingTileCoords(
  source: PreparedRasterSource,
  bbox: { minX: number; minY: number; maxX: number; maxY: number },
): Array<{ tx: number; ty: number }> {
  const gx0 = (bbox.minX - source.originX) / source.pixelSizeX;
  const gx1 = (bbox.maxX - source.originX) / source.pixelSizeX;
  const gy0 = (source.originY - bbox.maxY) / source.pixelSizeY;
  const gy1 = (source.originY - bbox.minY) / source.pixelSizeY;
  const pxMin = Math.max(0, Math.floor(Math.min(gx0, gx1)) - 1);
  const pxMax = Math.min(source.effWidth - 1, Math.ceil(Math.max(gx0, gx1)) + 1);
  const pyMin = Math.max(0, Math.floor(Math.min(gy0, gy1)) - 1);
  const pyMax = Math.min(source.effHeight - 1, Math.ceil(Math.max(gy0, gy1)) + 1);
  const coords: Array<{ tx: number; ty: number }> = [];
  if (pxMax < pxMin || pyMax < pyMin) return coords;
  for (let ty = Math.floor(pyMin / source.effTileL); ty <= Math.floor(pyMax / source.effTileL); ty++) {
    for (let tx = Math.floor(pxMin / source.effTileW); tx <= Math.floor(pxMax / source.effTileW); tx++) {
      coords.push({ tx, ty });
    }
  }
  return coords;
}

/**
 * Fetch (through the cache) every internal tile of `source` overlapping the
 * given native-coordinate bounding box, plus a 1-pixel margin for bilinear
 * sampling, and store them on the prepared source.
 *
 * @param bbox — native CRS bounds [minX, minY, maxX, maxY] to cover.
 */
export async function loadSourceTiles(
  cache: CogTileSampleCache,
  source: PreparedRasterSource,
  bbox: { minX: number; minY: number; maxX: number; maxY: number },
): Promise<void> {
  const jobs = overlappingTileCoords(source, bbox).map(({ tx, ty }) =>
    cache.get(source, tx, ty).then((tile) => {
      source.tiles.set(tileKey(tx, ty), tile);
    }),
  );
  await Promise.all(jobs);
}

/** Raw sample value at a global pixel index of a prepared source. */
function valueAt(
  source: PreparedRasterSource,
  tile: DecodedSamplesTile,
  localX: number,
  localY: number,
  channel: number,
): number {
  void source;
  const idx = (localY * tile.width + localX) * tile.samplesPerPixel + channel;
  return tile.data[idx] ?? 0;
}

/**
 * Sample one source at continuous pixel-index coordinates `(px, py)`
 * (pixel centres at integers). Returns per-channel values, or `undefined`
 * when the nearest sample is outside the image or equals the no-data value.
 */
function sampleSource(
  source: PreparedRasterSource,
  px: number,
  py: number,
): number[] | undefined {
  if (px < -0.5 || py < -0.5 || px > source.effWidth - 0.5 || py > source.effHeight - 0.5) {
    return undefined;
  }
  const cx = Math.max(0, Math.min(source.effWidth - 1, Math.round(px)));
  const cy = Math.max(0, Math.min(source.effHeight - 1, Math.round(py)));
  const centreTile = source.tiles.get(tileKey(Math.floor(cx / source.effTileW), Math.floor(cy / source.effTileL)));
  if (!centreTile) return undefined;
  const spp = centreTile.samplesPerPixel;
  const centre: number[] = [];
  for (let c = 0; c < spp; c++) {
    centre.push(
      valueAt(source, centreTile, cx - Math.floor(cx / source.effTileW) * source.effTileW, cy - Math.floor(cy / source.effTileL) * source.effTileL, c),
    );
  }
  const nodata = source.metadata.noDataValue;
  if (nodata !== undefined && centre.some((v) => v === nodata)) return undefined;

  const x0 = Math.floor(px);
  const y0 = Math.floor(py);
  const fx = px - x0;
  const fy = py - y0;
  const corners: [number, number][] = [
    [x0, y0],
    [x0 + 1, y0],
    [x0, y0 + 1],
    [x0 + 1, y0 + 1],
  ];
  const result: number[] = new Array(spp).fill(0);
  for (const [gxRaw, gyRaw] of corners) {
    const gx = Math.max(0, Math.min(source.effWidth - 1, gxRaw));
    const gy = Math.max(0, Math.min(source.effHeight - 1, gyRaw));
    const tx = Math.floor(gx / source.effTileW);
    const ty = Math.floor(gy / source.effTileL);
    const tile = source.tiles.get(tileKey(tx, ty));
    if (!tile) return undefined;
    const lx = gx - tx * source.effTileW;
    const ly = gy - ty * source.effTileL;
    const w =
      (gxRaw === x0 ? 1 - fx : fx) * (gyRaw === y0 ? 1 - fy : fy);
    for (let c = 0; c < spp; c++) {
      let v = valueAt(source, tile, lx, ly, c);
      if (nodata !== undefined && v === nodata) v = centre[c] ?? v;
      result[c] = (result[c] ?? 0) + v * w;
    }
  }
  return result;
}

/** Convert a sampled value of a source to a colour byte (see sampleToByte). */
function sourceToByte(source: PreparedRasterSource, value: number, stretchMax: number): number {
  const metaBits = source.metadata.bitsPerSample[0] ?? 8;
  const format = source.metadata.sampleFormat[0] ?? 1;
  // Half-floats arrive converted to Float32 values; float imagery in
  // general is assumed normalised to [0, 1].
  if (format === 3) {
    return Math.max(0, Math.min(255, Math.round(value * 255)));
  }
  if (format === 2) {
    // Signed integers: map the full signed range onto [0, 255].
    if (metaBits >= 64) return Math.max(0, Math.min(255, Math.round(((value + 2 ** 63) / 2 ** 64) * 255)));
    const max = 2 ** (metaBits - 1);
    return Math.max(0, Math.min(255, Math.round(((value + max) / (2 * max - 1)) * 255)));
  }
  if (metaBits < 8) {
    // Sub-byte unsigned samples are unpacked to raw values 0..2^bits-1.
    return Math.round((value / (2 ** metaBits - 1)) * 255);
  }
  return sampleToByte(value, metaBits, stretchMax);
}

/**
 * Compose one output tile's RGBA bytes from prepared, tile-loaded sources.
 *
 * @param sources — 1 source (`mode: 'single'`) or 3 sources in R,G,B order
 *        (`mode: 'bands'`), each single-band.
 * @param mode — 'single' for one multi-band/grayscale/palette COG, 'bands'
 *        for a three-band composite from separate COGs.
 * @param nativeCoords — interleaved native (x, y) per output pixel,
 *        length `outputWidth * outputHeight * 2`, row-major.
 * @param uint16StretchMax — stretch ceiling for 16-bit samples (see
 *        `sampleToByte`); ignored for 8-bit sources.
 * @returns RGBA bytes, length `outputWidth * outputHeight * 4`.
 */
export function composeRasterTile(options: {
  sources: PreparedRasterSource[];
  mode: 'single' | 'bands';
  nativeCoords: Float32Array;
  outputWidth: number;
  outputHeight: number;
  uint16StretchMax: number;
  demRender?: DemRenderOptions;
  bandMath?: BandMathOptions;
}): Uint8ClampedArray<ArrayBuffer> {
  const {
    sources,
    mode,
    nativeCoords,
    outputWidth,
    outputHeight,
    uint16StretchMax,
    demRender,
    bandMath,
  } = options;
  const totalPixels = outputWidth * outputHeight;
  const rgba = new Uint8ClampedArray(totalPixels * 4);
  const preparedDem =
    demRender && mode === 'single' && sources[0]
      ? prepareDemRender(sources[0], demRender)
      : undefined;
  const bmMin = bandMath?.minValue ?? -1;
  const bmMax = bandMath?.maxValue ?? 1;
  const bmInvSpan = bmMax > bmMin ? 1 / (bmMax - bmMin) : 0;
  const bmPalette = bandMath?.palette ?? 'ndvi';
  const bmStops = bmPalette === 'viridis' ? VIRIDIS_STOPS : NDVI_STOPS;
  const src0 = sources[0];
  const src1 = sources[1];
  const src2 = sources[2];

  for (let i = 0; i < totalPixels; i++) {
    const nativeX = nativeCoords[i * 2] ?? 0;
    const nativeY = nativeCoords[i * 2 + 1] ?? 0;
    const out = i * 4;

    if (mode === 'bands') {
      if (!src0 || !src1) continue;
      const s0 = sampleSource(
        src0,
        (nativeX - src0.originX) / src0.pixelSizeX - 0.5,
        (src0.originY - nativeY) / src0.pixelSizeY - 0.5,
      );
      if (s0 === undefined) continue;
      const s1 = sampleSource(
        src1,
        (nativeX - src1.originX) / src1.pixelSizeX - 0.5,
        (src1.originY - nativeY) / src1.pixelSizeY - 0.5,
      );
      if (s1 === undefined) continue;

      if (bandMath) {
        const a = s0[0] ?? 0;
        const b = s1[0] ?? 0;
        const denom = a + b;
        const idx = denom !== 0 ? (a - b) / denom : 0;
        const t = bmInvSpan > 0 ? Math.max(0, Math.min(1, (idx - bmMin) * bmInvSpan)) : 0;
        if (bmPalette === 'grayscale') {
          const v = Math.round(t * 255);
          rgba[out] = v;
          rgba[out + 1] = v;
          rgba[out + 2] = v;
          rgba[out + 3] = 255;
        } else {
          const [r, g, bl] = interpolatePalette(t, bmStops);
          rgba[out] = r;
          rgba[out + 1] = g;
          rgba[out + 2] = bl;
          rgba[out + 3] = 255;
        }
        continue;
      }

      if (!src2) continue;
      const s2 = sampleSource(
        src2,
        (nativeX - src2.originX) / src2.pixelSizeX - 0.5,
        (src2.originY - nativeY) / src2.pixelSizeY - 0.5,
      );
      if (s2 === undefined) continue;

      rgba[out] = sourceToByte(src0, s0[0] ?? 0, uint16StretchMax);
      rgba[out + 1] = sourceToByte(src1, s1[0] ?? 0, uint16StretchMax);
      rgba[out + 2] = sourceToByte(src2, s2[0] ?? 0, uint16StretchMax);
      rgba[out + 3] = 255;
      continue;
    }

    const source = sources[0] as PreparedRasterSource;
    const px = (nativeX - source.originX) / source.pixelSizeX - 0.5;
    const py = (source.originY - nativeY) / source.pixelSizeY - 0.5;
    const meta = source.metadata;

    if (preparedDem) {
      renderDemPixel(rgba, out, source, px, py, preparedDem);
      continue;
    }

    if (meta.photometric === PhotometricInterpretation.Palette) {
      // Categorical indices: nearest neighbour only.
      if (px < -0.5 || py < -0.5 || px > source.effWidth - 0.5 || py > source.effHeight - 0.5) {
        continue;
      }
      const gx = Math.max(0, Math.min(source.effWidth - 1, Math.round(px)));
      const gy = Math.max(0, Math.min(source.effHeight - 1, Math.round(py)));
      const tx = Math.floor(gx / source.effTileW);
      const ty = Math.floor(gy / source.effTileL);
      const tile = source.tiles.get(tileKey(tx, ty));
      const colorMap = source.overview?.colorMap ?? meta.colorMap;
      if (!tile || !colorMap) continue;
      const idx = tile.data[(gy - ty * source.effTileL) * tile.width + (gx - tx * source.effTileW)] ?? 0;
      if (meta.noDataValue !== undefined && idx === meta.noDataValue) continue;
      const entries = Math.max(1, Math.floor(colorMap.length / 3));
      const ci = Math.min(Math.max(Math.round(idx), 0), entries - 1);
      rgba[out] = (colorMap[ci] ?? 0) >> 8;
      rgba[out + 1] = (colorMap[entries + ci] ?? 0) >> 8;
      rgba[out + 2] = (colorMap[2 * entries + ci] ?? 0) >> 8;
      rgba[out + 3] = 255;
      continue;
    }

    const sampled = sampleSource(source, px, py);
    if (!sampled) continue; // transparent (outside image or no-data)
    const hasAlphaSample =
      meta.extraSamples?.some((e) => e === 1 || e === 2) ?? sampled.length >= 4;
    if (meta.photometric === PhotometricInterpretation.Separated && sampled.length >= 4) {
      // CMYK (subtractive): R = (1-C)(1-K), etc.
      const c = sourceToByte(source, sampled[0] ?? 0, uint16StretchMax);
      const m = sourceToByte(source, sampled[1] ?? 0, uint16StretchMax);
      const yy = sourceToByte(source, sampled[2] ?? 0, uint16StretchMax);
      const k = sourceToByte(source, sampled[3] ?? 0, uint16StretchMax);
      rgba[out] = Math.round(((255 - c) * (255 - k)) / 255);
      rgba[out + 1] = Math.round(((255 - m) * (255 - k)) / 255);
      rgba[out + 2] = Math.round(((255 - yy) * (255 - k)) / 255);
      rgba[out + 3] = 255;
    } else if ((sampled.length ?? 0) >= 3) {
      rgba[out] = sourceToByte(source, sampled[0] ?? 0, uint16StretchMax);
      rgba[out + 1] = sourceToByte(source, sampled[1] ?? 0, uint16StretchMax);
      rgba[out + 2] = sourceToByte(source, sampled[2] ?? 0, uint16StretchMax);
      rgba[out + 3] =
        sampled.length >= 4 && hasAlphaSample
          ? sourceToByte(source, sampled[3] ?? 0, uint16StretchMax)
          : 255;
    } else {
      let v = sourceToByte(source, sampled[0] ?? 0, uint16StretchMax);
      if (meta.photometric === PhotometricInterpretation.WhiteIsZero) v = 255 - v;
      rgba[out] = v;
      rgba[out + 1] = v;
      rgba[out + 2] = v;
      // Gray+alpha: the second sample is alpha.
      rgba[out + 3] =
        sampled.length === 2 ? sourceToByte(source, sampled[1] ?? 0, uint16StretchMax) : 255;
    }
  }
  return rgba;
}

const TERRAIN_STOPS: ReadonlyArray<readonly [number, number, number, number]> = [
  [0.0, 29, 78, 56],
  [0.2, 69, 137, 74],
  [0.45, 196, 189, 108],
  [0.7, 152, 104, 64],
  [0.88, 175, 168, 162],
  [1.0, 250, 250, 252],
];

const VIRIDIS_STOPS: ReadonlyArray<readonly [number, number, number, number]> = [
  [0.0, 68, 1, 84],
  [0.25, 59, 82, 139],
  [0.5, 33, 145, 140],
  [0.75, 94, 201, 98],
  [1.0, 253, 231, 37],
];

const NDVI_STOPS: ReadonlyArray<readonly [number, number, number, number]> = [
  [0.0, 140, 45, 25],
  [0.35, 215, 135, 60],
  [0.5, 245, 235, 130],
  [0.75, 110, 195, 75],
  [1.0, 15, 105, 40],
];

function interpolatePalette(
  t: number,
  stops: ReadonlyArray<readonly [number, number, number, number]>,
): [number, number, number] {
  const clamped = Math.max(0, Math.min(1, t));
  for (let i = 1; i < stops.length; i++) {
    const a = stops[i - 1]!;
    const b = stops[i]!;
    if (clamped <= b[0]) {
      const f = b[0] > a[0] ? (clamped - a[0]) / (b[0] - a[0]) : 0;
      return [
        Math.round(a[1] + f * (b[1] - a[1])),
        Math.round(a[2] + f * (b[2] - a[2])),
        Math.round(a[3] + f * (b[3] - a[3])),
      ];
    }
  }
  const last = stops[stops.length - 1]!;
  return [last[1], last[2], last[3]];
}

const SLOPE_STOPS: ReadonlyArray<readonly [number, number, number, number]> = [
  [0.0, 44, 162, 95],
  [0.33, 254, 224, 139],
  [0.66, 252, 141, 89],
  [1.0, 215, 48, 39],
];

const ASPECT_WHEEL: ReadonlyArray<readonly [number, number, number, number]> = [
  [0.0, 59, 130, 246],   // North
  [0.25, 34, 197, 94],   // East
  [0.5, 245, 158, 11],   // South
  [0.75, 217, 70, 239],  // West
  [1.0, 59, 130, 246],   // North wrap
];

interface PreparedDemRender {
  mode: 'colormap' | 'hillshade' | 'slope' | 'aspect' | 'contour';
  minElev: number;
  invSpan: number;
  palette: 'terrain' | 'viridis' | 'grayscale';
  paletteStops: readonly (readonly [number, number, number, number])[];
  invTwoCellX: number;
  invTwoCellY: number;
  lx: number;
  ly: number;
  lz: number;
  minSlopeDeg: number;
  invSlopeSpan: number;
  intervalMeters: number;
  majorIntervalMeters: number;
  lineColor: [number, number, number, number];
}

/** Precompute per-tile DEM rendering constants outside the per-pixel loop. */
function prepareDemRender(
  source: PreparedRasterSource,
  demRender: DemRenderOptions,
): PreparedDemRender {
  const minElev = demRender.minElevation ?? source.metadata.statisticsMin ?? 0;
  const maxElev = demRender.maxElevation ?? source.metadata.statisticsMax ?? 3000;
  const span = maxElev - minElev;
  const palette = demRender.palette ?? 'terrain';
  const crsKind = source.metadata.crs?.kind;
  const isProjected =
    crsKind === 'transverse-mercator' ||
    crsKind === 'web-mercator' ||
    Math.abs(source.pixelSizeX) > 1;
  const cellX = Math.max(1e-6, Math.abs(source.pixelSizeX) * (isProjected ? 1 : 111320));
  const cellY = Math.max(1e-6, Math.abs(source.pixelSizeY) * (isProjected ? 1 : 110540));
  const zFactor = demRender.zFactor ?? 1;
  const zenithRad = ((90 - (demRender.altitudeDeg ?? 45)) * Math.PI) / 180;
  const azimuthRad = ((demRender.azimuthDeg ?? 315) * Math.PI) / 180;
  const minSlopeDeg = demRender.minSlopeDeg ?? 0;
  const maxSlopeDeg = demRender.maxSlopeDeg ?? 60;
  const slopeSpan = maxSlopeDeg - minSlopeDeg;
  const intervalMeters = Math.max(0.1, demRender.intervalMeters ?? 50);
  const majorEvery = Math.max(1, Math.round(demRender.majorEvery ?? 5));
  const paletteStops =
    demRender.mode === 'slope' && !demRender.palette
      ? SLOPE_STOPS
      : palette === 'viridis'
        ? VIRIDIS_STOPS
        : TERRAIN_STOPS;

  return {
    mode: demRender.mode,
    minElev,
    invSpan: span > 0 ? 1 / span : 0,
    palette,
    paletteStops,
    invTwoCellX: zFactor / (2 * cellX),
    invTwoCellY: zFactor / (2 * cellY),
    lx: Math.sin(zenithRad) * Math.sin(azimuthRad),
    ly: Math.sin(zenithRad) * Math.cos(azimuthRad),
    lz: Math.cos(zenithRad),
    minSlopeDeg,
    invSlopeSpan: slopeSpan > 0 ? 1 / slopeSpan : 0,
    intervalMeters,
    majorIntervalMeters: intervalMeters * majorEvery,
    lineColor: demRender.lineColor ?? [40, 35, 30, 180],
  };
}

function renderDemPixel(
  rgba: Uint8ClampedArray,
  out: number,
  source: PreparedRasterSource,
  px: number,
  py: number,
  dem: PreparedDemRender,
): void {
  const center = sampleSource(source, px, py)?.[0];
  if (center === undefined || !Number.isFinite(center)) return;

  if (dem.mode === 'colormap') {
    const t = dem.invSpan > 0 ? Math.max(0, Math.min(1, (center - dem.minElev) * dem.invSpan)) : 0;
    if (dem.palette === 'grayscale') {
      const v = Math.round(t * 255);
      rgba[out] = v;
      rgba[out + 1] = v;
      rgba[out + 2] = v;
      rgba[out + 3] = 255;
      return;
    }
    const [r, g, b] = interpolatePalette(t, dem.paletteStops);
    rgba[out] = r;
    rgba[out + 1] = g;
    rgba[out + 2] = b;
    rgba[out + 3] = 255;
    return;
  }

  // Neighbour elevation samples shared by contour, slope, aspect, and hillshade.
  const hW = sampleSource(source, px - 1, py)?.[0] ?? center;
  const hE = sampleSource(source, px + 1, py)?.[0] ?? center;
  const hN = sampleSource(source, px, py - 1)?.[0] ?? center;
  const hS = sampleSource(source, px, py + 1)?.[0] ?? center;

  if (dem.mode === 'contour') {
    const binC = Math.floor(center / dem.intervalMeters);
    const crossesMinor =
      Math.floor(hE / dem.intervalMeters) !== binC ||
      Math.floor(hS / dem.intervalMeters) !== binC;
    if (!crossesMinor) return; // transparent outside contour lines

    const majorC = Math.floor(center / dem.majorIntervalMeters);
    const crossesMajor =
      Math.floor(hE / dem.majorIntervalMeters) !== majorC ||
      Math.floor(hS / dem.majorIntervalMeters) !== majorC;
    rgba[out] = dem.lineColor[0];
    rgba[out + 1] = dem.lineColor[1];
    rgba[out + 2] = dem.lineColor[2];
    rgba[out + 3] = crossesMajor ? 255 : dem.lineColor[3];
    return;
  }

  const dzdx = (hE - hW) * dem.invTwoCellX;
  const dzdy = (hS - hN) * dem.invTwoCellY;

  if (dem.mode === 'slope') {
    const slopeDeg = (Math.atan(Math.hypot(dzdx, dzdy)) * 180) / Math.PI;
    const t =
      dem.invSlopeSpan > 0
        ? Math.max(0, Math.min(1, (slopeDeg - dem.minSlopeDeg) * dem.invSlopeSpan))
        : 0;
    if (dem.palette === 'grayscale') {
      const v = Math.round(t * 255);
      rgba[out] = v;
      rgba[out + 1] = v;
      rgba[out + 2] = v;
      rgba[out + 3] = 255;
      return;
    }
    const [r, g, b] = interpolatePalette(t, dem.paletteStops);
    rgba[out] = r;
    rgba[out + 1] = g;
    rgba[out + 2] = b;
    rgba[out + 3] = 255;
    return;
  }

  if (dem.mode === 'aspect') {
    if (Math.abs(dzdx) < 1e-7 && Math.abs(dzdy) < 1e-7) {
      rgba[out] = 128;
      rgba[out + 1] = 128;
      rgba[out + 2] = 128;
      rgba[out + 3] = 255;
      return;
    }
    // Compass azimuth clockwise from North (0 = North, 90 = East, 180 = South, 270 = West).
    const deg = ((Math.atan2(dzdx, -dzdy) * 180) / Math.PI + 360) % 360;
    const [r, g, b] = interpolatePalette(deg / 360, ASPECT_WHEEL);
    rgba[out] = r;
    rgba[out + 1] = g;
    rgba[out + 2] = b;
    rgba[out + 3] = 255;
    return;
  }

  // Hillshade mode: central-difference gradient in metres + Lambertian dot product.
  const norm = Math.sqrt(dzdx * dzdx + dzdy * dzdy + 1);
  const dot = Math.max(0, (-dzdx * dem.lx + dzdy * dem.ly + dem.lz) / norm);
  const shade = Math.max(0, Math.min(255, Math.round(dot * 255)));
  rgba[out] = shade;
  rgba[out + 1] = shade;
  rgba[out + 2] = shade;
  rgba[out + 3] = 255;
}
/**
 * Bilinearly sample a row-major height grid at fractional pixel-centre
 * coordinates `(gx, gy)` — the DEM resampling kernel used by
 * `CogTerrainProvider`. Neighbours that are missing (NaN) are excluded
 * and the weights renormalised; returns NaN when no valid neighbour exists.
 *
 * @param grid — row-major samples (NaN = missing).
 * @param gridWidth — grid width in pixels.
 * @param gridHeight — grid height in pixels.
 * @param gx — X in pixel-centre coordinates (0 = centre of leftmost pixel).
 * @param gy — Y in pixel-centre coordinates (0 = centre of topmost pixel).
 */
export function sampleBilinearHeightGrid(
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
