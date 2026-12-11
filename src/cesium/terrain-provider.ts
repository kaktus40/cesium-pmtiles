/**
 * Direct CesiumJS terrain provider for quantized-mesh PMTiles (Mode B).
 *
 * Cesium drives requests from its `GeographicTilingScheme`, whose tile
 * `y` is TMS-oriented (origin at the south); this provider converts to the
 * dataset's stored scheme, fetches the `.terrain` payload through
 * `ShardedPMTilesSource`, and decodes it with `decodeQuantizedMesh`.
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
 */
// Specific-module imports (not the `../core` barrel): keeps the
// `pmtiles` bundle entry's import graph free of the COG decoder, so
// PMTiles-only consumers never ship it (see `src/entries/pmtiles.ts`).
import { toStandaloneArrayBuffer } from '../core/array-buffer';
import { decompressGzip, isGzipBytes } from '../core/gzip';
import { PromiseLruCache } from '../core/promise-lru-cache';
import { ShardedPMTilesSource } from '../core/sharded-source';
import { YScheme } from '../core/types';
import { DecodedQuantizedMesh, decodeQuantizedMesh } from './quantized-mesh';
import {
  PanDirectionTracker,
  directionalNeighborCoords,
  scheduleTilePrefetch,
  tileGridBounds,
} from './tile-prefetch';

/**
 * Options for the direct (Mode B) quantized-mesh terrain provider.
 * `requestYScheme` defaults to `'tms'` because Cesium terrain requests
 * use south-origin tile rows.
 */
export interface PMTilesTerrainProviderOptions {
  source: ShardedPMTilesSource;
  /** Cesium namespace (e.g. `import * as Cesium from 'cesium'`). */
  cesium: any;
  /** Y-axis convention of CesiumTerrainProvider requests (default: `'tms'`). */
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
}

/**
 * Direct CesiumJS TerrainProvider for quantized-mesh-1.0 PMTiles archives (Mode B, no Service Worker).
 */
export class PMTilesTerrainProvider {
  readonly source: ShardedPMTilesSource;
  readonly tilingScheme: any;
  readonly errorEvent: any;
  readonly credit: any;
  readonly hasWaterMask: boolean;
  readonly hasVertexNormals: boolean;
  readonly availability: any;
  ready = false;
  readonly readyPromise: Promise<boolean>;

  private readonly Cesium: any;
  private readonly requestYScheme: YScheme;
  private readonly prefetchNeighbors: boolean;
  /** Pan-direction tracker: favours prefetch along the movement direction. */
  private readonly panTracker = new PanDirectionTracker();
  /**
   * Decoded meshes by `${level}/${x}/${y}` request coordinates.
   * Absences (`null`) and failures self-evict, so later requests retry.
   */
  private readonly meshCache: PromiseLruCache<DecodedQuantizedMesh | null>;
  private layerJson: Record<string, any> = {};

  constructor(options: PMTilesTerrainProviderOptions) {
    const Cesium = options.cesium;
    this.Cesium = Cesium;
    this.source = options.source;
    this.tilingScheme = new Cesium.GeographicTilingScheme();
    this.errorEvent = new Cesium.Event();
    this.credit = options.credit ? new Cesium.Credit(options.credit) : undefined;
    this.hasWaterMask = options.requestWaterMask ?? false;
    this.hasVertexNormals = options.requestVertexNormals ?? false;
    this.requestYScheme = options.requestYScheme ?? 'tms';
    this.meshCache = new PromiseLruCache<DecodedQuantizedMesh | null>(
      Math.max(0, options.tileCacheMaxEntries ?? 96),
      { isCacheable: (mesh) => mesh !== null },
    );
    this.prefetchNeighbors = options.prefetchNeighbors ?? false;
    this.availability = new Cesium.TileAvailability(this.tilingScheme, 22);

    this.readyPromise = this.initialize();
  }

  private async initialize(): Promise<boolean> {
    await this.source.init();
    const rawMeta = await this.source.getMetadataResource('layer.json');
    const meta =
      typeof rawMeta === 'string'
        ? (JSON.parse(rawMeta) as Record<string, any>)
        : ((rawMeta as Record<string, any>) ?? {});
    this.layerJson = meta;

    if (Array.isArray(this.layerJson.available)) {
      const levels = this.layerJson.available as Array<
        Array<{ startX: number; startY: number; endX: number; endY: number }>
      >;
      for (let level = 0; level < levels.length; level++) {
        const ranges = levels[level];
        if (!ranges) continue;
        for (const r of ranges) {
          this.availability.addAvailableTileRange(level, r.startX, r.startY, r.endX, r.endY);
        }
      }
    }

    this.ready = true;
    return true;
  }

  getLevelMaximumGeometricError(level: number): number {
    return this.Cesium.TerrainProvider.getEstimatedLevelZeroGeometricErrorForAHeightmap(
      this.tilingScheme.ellipsoid,
      65,
      this.tilingScheme.getNumberOfXTilesAtLevel(0),
    ) / (1 << level);
  }

  getTileDataAvailable(x: number, y: number, level: number): boolean {
    if (!this.ready) return false;
    if (Array.isArray(this.layerJson.available)) {
      return this.availability.isTileAvailable(level, x, y);
    }
    return true;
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
    return this.meshCache.getOrLoad(key, async (): Promise<DecodedQuantizedMesh | null> => {
      const tile = await this.source.getTile(level, x, y, this.requestYScheme);
      if (!tile) return null;
      let bytes: Uint8Array = new Uint8Array(tile.data);
      if (tile.isGzipped || isGzipBytes(bytes)) {
        bytes = await decompressGzip(bytes, this.source.config.decompressGzip);
      }
      return decodeQuantizedMesh(toStandaloneArrayBuffer(bytes));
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

  async requestTileGeometry(x: number, y: number, level: number): Promise<any> {
    const mesh = await this.decodeTileGeometry(x, y, level);
    if (!mesh) {
      return undefined;
    }
    this.scheduleNeighborPrefetch(x, y, level);

    return new this.Cesium.QuantizedMeshTerrainData({
      quantizedVertices: mesh.quantizedVertices,
      indices: mesh.indices,
      minimumHeight: mesh.minimumHeight,
      maximumHeight: mesh.maximumHeight,
      boundingSphere: new this.Cesium.BoundingSphere(
        new this.Cesium.Cartesian3(...mesh.boundingSphereCenter),
        mesh.boundingSphereRadius,
      ),
      horizonOcclusionPoint: new this.Cesium.Cartesian3(...mesh.horizonOcclusionPoint),
      westIndices: mesh.westIndices,
      southIndices: mesh.southIndices,
      eastIndices: mesh.eastIndices,
      northIndices: mesh.northIndices,
      westSkirtHeight: 0,
      southSkirtHeight: 0,
      eastSkirtHeight: 0,
      northSkirtHeight: 0,
      childTileMask: 15,
      encodedNormals: mesh.encodedNormals,
      waterMask: mesh.waterMask,
      createdByUpsampling: false,
    });
  }
}
