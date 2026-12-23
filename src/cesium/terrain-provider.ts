/**
 * Direct CesiumJS terrain provider for quantized-mesh PMTiles (Mode B).
 *
 * Cesium drives requests from its `GeographicTilingScheme`, whose tile
 * `y` is north-origin (XYZ). `TileAvailability` also indexes ranges in
 * north-origin (XYZ) coordinates, so `layer.json` `available` ranges
 * (which default to `scheme: "tms"`, south-origin) are flipped to XYZ
 * during `initialize()`. `requestYScheme` defaults to `'xyz'` to match
 * Cesium's `GeographicTilingScheme` requests; `ShardedPMTilesSource.getTile`
 * then flips XYZ → TMS automatically when `source.yScheme` is `'tms'`.
 *
 * Decoded meshes are kept in a promise LRU (`tileCacheMaxEntries`,
 * default 96): Cesium may re-request a tile after its own cache evicts
 * it, and a hit then skips the Range fetch + gunzip + mesh decode
 * entirely. The decompressed bytes are handed to the decoder without
 * copying when they already span a standalone buffer.
 *
 * Optional neighbour prefetch (`prefetchNeighbors`, default off)
 * decodes the four same-level neighbours of every served tile into
 * that cache (availability-filtered), trading speculative decodes for
 * pan latency.
 *
 * Optional adaptive quality (`adaptiveQuality`, parity with the COG
 * terrain provider): the archive init and each uncached tile load are
 * timed by the shared core controller; slow loads lower the served
 * level cap, above-cap levels are reported unavailable (Cesium falls
 * back to the parent tile) and direct requests return `undefined`.
 */
// Specific-module imports (not the `../core` barrel): keeps the
// `pmtiles` bundle entry's import graph free of the COG decoder, so
// PMTiles-only consumers never ship it (see `src/entries/pmtiles.ts`).
import {
  AdaptiveQualityController,
  AdaptiveQualityOptions,
  resolveAdaptiveQualityController,
} from '../core/adaptive-quality';
import { toStandaloneArrayBuffer } from '../core/array-buffer';
import { decompressGzip, isGzipBytes } from '../core/gzip';
import {
  ProviderStatsCollector,
  ProviderStatsReport,
} from '../core/provider-stats';
import { PromiseLruCache } from '../core/promise-lru-cache';
import { ShardedPMTilesSource } from '../core/sharded-source';
import {
  DecodedHeightGrid,
  DecodedRgbaImage,
  decodeImageBytesToRgba,
  decodeTerrainRgbPixels,
  resampleHeightGrid,
  TerrainRgbEncoding,
} from '../core/terrain-rgb';
import { YScheme } from '../core/types';
import { DecodedQuantizedMesh, decodeQuantizedMesh } from './quantized-mesh';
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
  QuantizedMeshTerrainData,
  TileAvailability,
  TilingScheme,
} from 'cesium';

/**
 * Options for the direct (Mode B) quantized-mesh terrain provider.
 * `requestYScheme` defaults to `'xyz'` because Cesium's `GeographicTilingScheme`
 * passes north-origin tile rows to `getTileDataAvailable` and `requestTileGeometry`.
 */
export interface PMTilesTerrainProviderOptions {
  source: ShardedPMTilesSource;
  /** Cesium namespace (e.g. `import * as Cesium from 'cesium'`). */
  cesium: typeof import('cesium');
  /** Y-axis convention of incoming Cesium requests (default: `'xyz'`). */
  requestYScheme?: YScheme;
  /**
   * Report vertex-normal lighting capability to Cesium (default `false`).
   * Unlike an HTTP terrain origin there is nothing to negotiate: tile
   * payloads are pre-baked into the PMTiles archive, so whatever
   * extensions the archive tiles carry (oct normals id 1, water mask
   * id 2 — see `quantized-mesh.ts`) are decoded and forwarded to
   * `QuantizedMeshTerrainData` as-is; this flag only declares the
   * capability. Set it `true` when your tiles carry normals and you
   * want Cesium's terrain lighting to use them.
   */
  requestVertexNormals?: boolean;
  /** Same capability reporting for the water-mask extension (default `false`). */
  requestWaterMask?: boolean;
  credit?: string;
  /**
   * Maximum decoded quantized meshes kept in the tile cache (default: 96;
   * `0` disables). Keyed by requested `(level, x, y)`.
   */
  tileCacheMaxEntries?: number;
  /**
   * Prefetch the four same-level neighbour tiles after every served
   * tile (default: `false`), limited to tiles the availability ranges
   * (or, without ranges, the pyramid bounds) allow.
   */
  prefetchNeighbors?: boolean;
  /**
   * Highest zoom level served (default 22, further limited by
   * `layer.json.maxzoom` and by the deepest level present in
   * `layer.json.available` when ranges are published). The
   * adaptive-quality controller mirrors its effective cap here.
   */
  maximumLevel?: number;
  /**
   * Terrain tile payload encoding (default: `'quantized-mesh'`).
   * `'terrain-rgb'` (Mapbox) and `'terrarium'` (Mapzen/AWS) decode PNG/WebP
   * RGB tiles exclusively into `Cesium.HeightmapTerrainData` (never generating
   * `quantized-mesh` on the fly).
   */
  encoding?: 'quantized-mesh' | TerrainRgbEncoding;
  /**
   * Tiling scheme override (`'geographic'` or `'web-mercator'`). Defaults to
   * `'geographic'` for `'quantized-mesh'` and `'web-mercator'` for
   * `'terrain-rgb'` / `'terrarium'`.
   */
  tilingScheme?: 'geographic' | 'web-mercator';
  /**
   * Constant vertical geoid offset in metres added to decoded elevations in
   * `'terrain-rgb'` / `'terrarium'` mode (`H_ellipsoidal = H_orthometric + N`).
   * Defaults to `layer.json.geoidOffsetMeters` when present.
   */
  geoidOffsetMeters?: number;
  /** Output heightmap grid size per tile in `'terrain-rgb'` / `'terrarium'` mode (default: `65`). */
  heightmapSize?: number;
  /** Optional custom image decoder callback for `'terrain-rgb'` / `'terrarium'` mode (useful in Node/tests). */
  decodeRgba?: (bytes: Uint8Array) => Promise<DecodedRgbaImage>;
  /**
   * Bandwidth-aware adaptive quality (opt-in, parity with the COG
   * terrain provider): time the archive init and each uncached tile
   * load; slow loads lower the served level cap (one level per slow
   * load, two per severe load), above-cap levels report unavailable
   * via `getTileDataAvailable` so Cesium falls back to the parent,
   * and direct above-cap requests return `undefined`. `true` uses
   * the defaults (slow > 1500 ms); pass an options object to tune
   * thresholds or a shared {@link AdaptiveQualityController}.
   */
  adaptiveQuality?: boolean | AdaptiveQualityController | AdaptiveQualityOptions;
}

/**
 * Direct CesiumJS TerrainProvider for quantized-mesh-1.0 PMTiles archives (Mode B, no Service Worker).
 */
export class PMTilesTerrainProvider {
  readonly source: ShardedPMTilesSource;
  readonly tilingScheme: TilingScheme;
  readonly errorEvent: CesiumEvent;
  readonly credit: Credit | undefined;
  readonly hasWaterMask: boolean;
  readonly hasVertexNormals: boolean;
  readonly availability: TileAvailability;
  /**
   * Deepest level served: starts at the `maximumLevel` option
   * (default 22), is clamped to the deepest `layer.json` availability
   * level during init, and is lowered further by the adaptive-quality
   * controller (when enabled) as slow loads are observed.
   */
  maximumLevel: number;
  /** Adaptive-quality controller, or `undefined` when not opted in. */
  readonly adaptiveQuality?: AdaptiveQualityController;
  ready = false;
  readonly readyPromise: Promise<boolean>;

  private readonly Cesium: typeof import('cesium');
  private readonly encoding: 'quantized-mesh' | TerrainRgbEncoding;
  private readonly schemeKind: 'geographic' | 'web-mercator';
  private geoidOffsetMeters: number;
  private readonly heightmapSize: number;
  private readonly decodeRgba: (bytes: Uint8Array) => Promise<DecodedRgbaImage>;
  private readonly requestYScheme: YScheme;
  private readonly prefetchNeighbors: boolean;
  /** Pan-direction tracker: favours prefetch along the movement direction. */
  private readonly panTracker = new PanDirectionTracker();
  /**
   * Decoded meshes by `${level}/${x}/${y}` request coordinates.
   * Absences (`null`) and failures self-evict, so later requests retry.
   */
  private readonly meshCache: PromiseLruCache<DecodedQuantizedMesh | null>;
  private readonly heightCache: PromiseLruCache<DecodedHeightGrid | null>;
  /** Observability counters (see `core/provider-stats.ts`); read via {@link getStats}. */
  private readonly _stats = new ProviderStatsCollector();
  private layerJson: Record<string, unknown> = {};

  constructor(options: PMTilesTerrainProviderOptions) {
    const Cesium = options.cesium;
    this.Cesium = Cesium;
    this.source = options.source;
    this.encoding = options.encoding ?? 'quantized-mesh';
    this.schemeKind =
      options.tilingScheme ??
      (this.encoding === 'quantized-mesh' ? 'geographic' : 'web-mercator');
    this.tilingScheme =
      this.schemeKind === 'web-mercator'
        ? new Cesium.WebMercatorTilingScheme()
        : new Cesium.GeographicTilingScheme();
    this.geoidOffsetMeters = options.geoidOffsetMeters ?? 0;
    this.heightmapSize = Math.max(2, Math.floor(options.heightmapSize ?? 65));
    this.decodeRgba = options.decodeRgba ?? decodeImageBytesToRgba;
    this.errorEvent = new Cesium.Event();
    this.credit = options.credit ? new Cesium.Credit(options.credit) : undefined;
    this.hasWaterMask = options.requestWaterMask ?? false;
    this.hasVertexNormals = options.requestVertexNormals ?? false;
    this.requestYScheme = options.requestYScheme ?? 'xyz';
    this.meshCache = new PromiseLruCache<DecodedQuantizedMesh | null>(
      Math.max(0, options.tileCacheMaxEntries ?? 96),
      { isCacheable: (mesh) => mesh !== null },
    );
    this.heightCache = new PromiseLruCache<DecodedHeightGrid | null>(
      Math.max(0, options.tileCacheMaxEntries ?? 96),
      { isCacheable: (grid) => grid !== null },
    );
    this.prefetchNeighbors = options.prefetchNeighbors ?? false;
    this.maximumLevel = Math.max(0, Math.floor(options.maximumLevel ?? 22) || 0);
    this.adaptiveQuality = resolveAdaptiveQualityController(options.adaptiveQuality, {
      initialMaximumLevel: this.maximumLevel,
      minimumLevel: 0,
    });
    this.availability = new Cesium.TileAvailability(this.tilingScheme, this.maximumLevel);

    // The archive init (first Range requests of the session) is the
    // controller's first timing signal, like the COG metadata read.
    const aq = this.adaptiveQuality;
    this.readyPromise = aq
      ? (async () => {
          try {
            return await aq.measure(() => this.initialize());
          } finally {
            this.syncAdaptiveMaximumLevel();
          }
        })()
      : this.initialize();
  }

  /** Mirror the adaptive-quality cap onto the public `maximumLevel`. */
  private syncAdaptiveMaximumLevel(): void {
    const aq = this.adaptiveQuality;
    if (aq) {
      this.maximumLevel = Math.min(this.maximumLevel, aq.maximumLevel);
    }
  }

  private async initialize(): Promise<boolean> {
    await this.source.init();
    let rawMeta: unknown;
    try {
      rawMeta = await this.source.getMetadataResource('layer.json');
    } catch {
      rawMeta = undefined;
    }
    const archiveMeta =
      !rawMeta && this.encoding !== 'quantized-mesh'
        ? ((await this.source.getMetadata().catch(() => ({}))) as Record<string, unknown>)
        : {};
    const meta =
      typeof rawMeta === 'string'
        ? (JSON.parse(rawMeta) as Record<string, unknown>)
        : ((rawMeta as Record<string, unknown>) ?? archiveMeta ?? {});
    this.layerJson = meta;
    if (
      this.geoidOffsetMeters === 0 &&
      typeof meta.geoidOffsetMeters === 'number' &&
      Number.isFinite(meta.geoidOffsetMeters)
    ) {
      this.geoidOffsetMeters = meta.geoidOffsetMeters;
    }

    let derivedMaximumLevel = this.maximumLevel;
    if (typeof this.layerJson.maxzoom === 'number' && Number.isFinite(this.layerJson.maxzoom)) {
      derivedMaximumLevel = Math.min(
        derivedMaximumLevel,
        Math.max(0, Math.floor(this.layerJson.maxzoom)),
      );
    }
    if (Array.isArray(this.layerJson.available)) {
      const levels = this.layerJson.available as Array<
        Array<{ startX: number; startY: number; endX: number; endY: number }>
      >;
      const scheme =
        typeof this.layerJson.scheme === 'string' ? this.layerJson.scheme.toLowerCase() : 'tms';
      const isTms = scheme !== 'xyz' && scheme !== 'slippymap';
      let deepestPublishedLevel = -1;
      for (let level = 0; level < levels.length; level++) {
        const ranges = levels[level];
        if (!ranges) continue;
        if (ranges.length > 0) deepestPublishedLevel = level;
        const ny = isTms ? tileGridBounds(this.tilingScheme, level, 'geographic').maxY + 1 : 0;
        for (const r of ranges) {
          const startY = isTms ? ny - 1 - r.endY : r.startY;
          const endY = isTms ? ny - 1 - r.startY : r.endY;
          this.availability.addAvailableTileRange(level, r.startX, startY, r.endX, endY);
        }
      }
      if (deepestPublishedLevel >= 0) {
        derivedMaximumLevel = Math.min(derivedMaximumLevel, deepestPublishedLevel);
      }
    }
    // The deepest published availability level becomes the served
    // ceiling (without ranges the configured maximumLevel stands);
    // adaptive quality then caps below it from observed durations.
    // (The init measurement observes afterwards, in `measure`'s
    // finally, so a slow init downgrades from this ceiling.)
    this.maximumLevel = derivedMaximumLevel;
    if (this.adaptiveQuality) {
      this.adaptiveQuality.setInitialMaximumLevel(this.maximumLevel);
      this.syncAdaptiveMaximumLevel();
    }

    // When `layer.json.available` is omitted, Cesium's `sampleTerrainMostDetailed`
    // still expects `this.availability` to carry ranges up to the served ceiling.
    if (!Array.isArray(this.layerJson.available)) {
      this.registerFallbackAvailability(derivedMaximumLevel);
    }

    this.ready = true;
    return true;
  }

  /**
   * Populate `this.availability` for levels `0..maxLevel` when `layer.json.available`
   * is omitted, using `layer.json.bounds` when available or the full geographic grid.
   */
  private registerFallbackAvailability(maxLevel: number): void {
    const rawBounds = this.layerJson.bounds;
    const hasBounds =
      Array.isArray(rawBounds) &&
      rawBounds.length >= 4 &&
      rawBounds.slice(0, 4).every((v) => typeof v === 'number' && Number.isFinite(v));
    const canProjectBounds =
      hasBounds &&
      typeof this.tilingScheme.positionToTileXY === 'function' &&
      typeof this.Cesium.Cartographic === 'function';

    for (let level = 0; level <= maxLevel; level++) {
      if (canProjectBounds) {
        const [west, south, east, north] = rawBounds as [number, number, number, number];
        const degToRad = Math.PI / 180;
        const nw = this.tilingScheme.positionToTileXY(
          new this.Cesium.Cartographic(
            Math.max(-180, Math.min(180, west)) * degToRad,
            Math.max(-90, Math.min(90, north)) * degToRad,
          ),
          level,
        );
        const se = this.tilingScheme.positionToTileXY(
          new this.Cesium.Cartographic(
            Math.max(-180, Math.min(180, east)) * degToRad,
            Math.max(-90, Math.min(90, south)) * degToRad,
          ),
          level,
        );
        if (nw && se) {
          this.availability.addAvailableTileRange(
            level,
            Math.min(nw.x, se.x),
            Math.min(nw.y, se.y),
            Math.max(nw.x, se.x),
            Math.max(nw.y, se.y),
          );
          continue;
        }
      }
      const grid = tileGridBounds(this.tilingScheme, level, this.schemeKind);
      this.availability.addAvailableTileRange(level, grid.minX, grid.minY, grid.maxX, grid.maxY);
    }
  }

  getLevelMaximumGeometricError(level: number): number {
    const numX0 =
      typeof this.tilingScheme.getNumberOfXTilesAtLevel === 'function'
        ? this.tilingScheme.getNumberOfXTilesAtLevel(0)
        : 2;
    return this.Cesium.TerrainProvider.getEstimatedLevelZeroGeometricErrorForAHeightmap(
      this.tilingScheme.ellipsoid,
      65,
      numX0,
    ) / (1 << level);
  }

  getTileDataAvailable(x: number, y: number, level: number): boolean {
    if (!this.ready) return false;
    // Adaptive-quality cap (and the configured/derived ceiling it
    // mirrors): above-cap levels report unavailable so Cesium falls
    // back to the parent tile instead of streaming deep levels.
    if (level > this.maximumLevel || this.adaptiveQuality?.isCapped(level)) return false;
    if (Array.isArray(this.layerJson.available)) {
      return this.availability.isTileAvailable(level, x, y);
    }
    return true;
  }

  /**
   * Fetch + decode one RGB-encoded elevation tile (`terrain-rgb` / `terrarium`)
   * into a resampled `DecodedHeightGrid`.
   */
  private decodeHeightTile(
    x: number,
    y: number,
    level: number,
  ): Promise<DecodedHeightGrid | null> {
    const key = `${level}/${x}/${y}`;
    if (this.heightCache.get(key)) this._stats.recordCacheHit();
    else this._stats.recordCacheMiss();
    const load = async (): Promise<DecodedHeightGrid | null> => {
      const tile = await this.source.getTile(level, x, y, this.requestYScheme);
      if (!tile) return null;
      const rgba = await this.decodeRgba(new Uint8Array(tile.data));
      const decoded = decodeTerrainRgbPixels(rgba.data, rgba.width, rgba.height, {
        encoding: this.encoding as TerrainRgbEncoding,
        geoidOffsetMeters: this.geoidOffsetMeters,
      });
      return resampleHeightGrid(decoded, this.heightmapSize, this.heightmapSize);
    };
    const aq = this.adaptiveQuality;
    return this.heightCache.getOrLoad(key, async () => {
      if (!aq) return load();
      try {
        return await aq.measure(load);
      } finally {
        this.syncAdaptiveMaximumLevel();
      }
    });
  }

  /**
   * Fetch + gunzip + decode one tile, through the decoded-mesh cache.
   * Returns `null` when the archive has no such tile.
   */
  private decodeTileGeometry(
    x: number,
    y: number,
    level: number,
  ): Promise<DecodedQuantizedMesh | null> {
    const key = `${level}/${x}/${y}`;
    // Stats: an existing mesh-cache entry (settled or in-flight) is a
    // hit, a new fetch/gunzip/decode a miss. Prefetch warmings flow
    // through here too; `requests` counts Cesium calls only.
    if (this.meshCache.get(key)) this._stats.recordCacheHit();
    else this._stats.recordCacheMiss();
    const load = async (): Promise<DecodedQuantizedMesh | null> => {
      const tile = await this.source.getTile(level, x, y, this.requestYScheme);
      if (!tile) return null;
      let bytes: Uint8Array = new Uint8Array(tile.data);
      if (tile.isGzipped || isGzipBytes(bytes)) {
        bytes = await decompressGzip(bytes, this.source.config.decompressGzip);
      }
      // QuantizedMeshTerrainData consumes raw oct-encoded bytes (`encodedNormals`),
      // so skip decoding Float32Array vertexNormals per vertex.
      return decodeQuantizedMesh(toStandaloneArrayBuffer(bytes), {
        decodeVertexNormals: false,
      });
    };
    // Only the actual fetch+gunzip+decode is timed (cache hits reuse
    // the loader's settled promise and are never re-observed).
    const aq = this.adaptiveQuality;
    return this.meshCache.getOrLoad(key, async () => {
      if (!aq) return load();
      try {
        return await aq.measure(load);
      } finally {
        this.syncAdaptiveMaximumLevel();
      }
    });
  }

  /** Warm same-level neighbours (opt-in) through the decoded-mesh cache. */
  private scheduleNeighborPrefetch(x: number, y: number, level: number): void {
    if (!this.prefetchNeighbors) return;
    this.panTracker.observe(x, y, level);
    const bounds = tileGridBounds(this.tilingScheme, level, 'geographic');
    const coords = directionalNeighborCoords(
      x,
      y,
      level,
      bounds,
      this.panTracker.direction(),
    ).filter((c) =>
      this.getTileDataAvailable(c.x, c.y, c.level),
    );
    scheduleTilePrefetch(coords, (px, py, plevel) => this.decodeTileGeometry(px, py, plevel));
  }

  async requestTileGeometry(
    x: number,
    y: number,
    level: number,
  ): Promise<QuantizedMeshTerrainData | HeightmapTerrainData | undefined> {
    this._stats.recordRequest();
    // Above the adaptive cap (or the configured ceiling) Cesium
    // should already have been told "no data"; direct callers get
    // the same fallback (`undefined` = use the parent tile).
    if (level > this.maximumLevel || this.adaptiveQuality?.isCapped(level)) {
      this._stats.recordAdaptiveCappedRequest();
      return undefined;
    }
    const avail = this.availability as unknown as {
      computeChildMaskForTile?: (level: number, x: number, y: number) => number;
    };
    const childTileMask =
      typeof avail.computeChildMaskForTile === 'function'
        ? avail.computeChildMaskForTile(level, x, y)
        : 15;

    if (this.encoding !== 'quantized-mesh') {
      let heightGrid: DecodedHeightGrid | null;
      try {
        heightGrid = await this.decodeHeightTile(x, y, level);
      } catch (err) {
        this._stats.recordFailure();
        throw err;
      }
      if (!heightGrid) return undefined;
      const heightmapOptions: ConstructorParameters<
        typeof this.Cesium.HeightmapTerrainData
      >[0] & { minimumHeight: number; maximumHeight: number } = {
        buffer: heightGrid.heights,
        width: heightGrid.width,
        height: heightGrid.height,
        minimumHeight: heightGrid.minHeight,
        maximumHeight: heightGrid.maxHeight,
        childTileMask,
        createdByUpsampling: false,
      };
      return new this.Cesium.HeightmapTerrainData(heightmapOptions);
    }

    let mesh: DecodedQuantizedMesh | null;
    try {
      mesh = await this.decodeTileGeometry(x, y, level);
    } catch (err) {
      this._stats.recordFailure();
      throw err;
    }
    if (!mesh) {
      return undefined;
    }
    this.scheduleNeighborPrefetch(x, y, level);

    // Cesium's types declare the skirt index lists as `number[]`, but
    // its runtime indexes typed arrays directly — passing the decoded
    // Uint16/32Arrays avoids copying large index buffers per tile.
    const skirtHeight = this.getLevelMaximumGeometricError(level) * 5.0;
    const orientedBoundingBox =
      typeof this.Cesium.OrientedBoundingBox?.fromRectangle === 'function' &&
      typeof this.tilingScheme.tileXYToRectangle === 'function'
        ? this.Cesium.OrientedBoundingBox.fromRectangle(
            this.tilingScheme.tileXYToRectangle(x, y, level),
            mesh.minimumHeight,
            mesh.maximumHeight,
            this.tilingScheme.ellipsoid,
          )
        : undefined;
    return new this.Cesium.QuantizedMeshTerrainData({
      quantizedVertices: mesh.quantizedVertices,
      indices: mesh.indices,
      minimumHeight: mesh.minimumHeight,
      maximumHeight: mesh.maximumHeight,
      boundingSphere: new this.Cesium.BoundingSphere(
        new this.Cesium.Cartesian3(...mesh.boundingSphereCenter),
        mesh.boundingSphereRadius,
      ),
      ...(orientedBoundingBox ? { orientedBoundingBox } : {}),
      horizonOcclusionPoint: new this.Cesium.Cartesian3(...mesh.horizonOcclusionPoint),
      westIndices: mesh.westIndices as unknown as number[],
      southIndices: mesh.southIndices as unknown as number[],
      eastIndices: mesh.eastIndices as unknown as number[],
      northIndices: mesh.northIndices as unknown as number[],
      westSkirtHeight: skirtHeight,
      southSkirtHeight: skirtHeight,
      eastSkirtHeight: skirtHeight,
      northSkirtHeight: skirtHeight,
      childTileMask,
      encodedNormals: mesh.encodedNormals,
      waterMask: mesh.waterMask,
      createdByUpsampling: false,
    });
  }

  /**
   * Observability snapshot (see `core/provider-stats.ts`): Cesium-facing
   * request count, decoded-mesh cache hits/misses (prefetch warmings
   * included), above-cap turn-aways and failures, plus the effective
   * `maximumLevel` right now. A copy — mutating it is harmless.
   */
  getStats(): ProviderStatsReport {
    return { ...this._stats.snapshot(), maximumLevel: this.maximumLevel };
  }
}
