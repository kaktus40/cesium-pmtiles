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
 */
import { decompressGzip, isGzipBytes, ShardedPMTilesSource, YScheme } from '../core';
import { DecodedQuantizedMesh, decodeQuantizedMesh } from './quantized-mesh';

/**
 * Return `bytes` as an `ArrayBuffer` without copying when it already
 * spans its whole standalone buffer (the usual case after
 * `decompressGzip`); copy only for partial views.
 */
function toStandaloneArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  if (
    bytes.byteOffset === 0 &&
    bytes.buffer.byteLength === bytes.byteLength &&
    bytes.buffer instanceof ArrayBuffer
  ) {
    return bytes.buffer;
  }
  return bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer;
}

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
  requestVertexNormals?: boolean;
  requestWaterMask?: boolean;
  credit?: string;
  /**
   * Maximum decoded quantized meshes kept in the tile cache (default: 96;
   * `0` disables). Keyed by requested `(level, x, y)`.
   */
  tileCacheMaxEntries?: number;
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
  private readonly tileCacheMaxEntries: number;
  /**
   * LRU of decoded meshes by `${level}/${x}/${y}` request coordinates.
   * Promises coalesce concurrent duplicate requests; failures evict
   * themselves so a later request retries.
   */
  private readonly meshCache = new Map<string, Promise<DecodedQuantizedMesh | null>>();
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
    this.tileCacheMaxEntries = Math.max(0, options.tileCacheMaxEntries ?? 96);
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
    if (this.tileCacheMaxEntries > 0) {
      const cached = this.meshCache.get(key);
      if (cached) {
        // Refresh recency (true LRU): re-insert at the Map tail.
        this.meshCache.delete(key);
        this.meshCache.set(key, cached);
        return cached;
      }
    }
    const promise = (async (): Promise<DecodedQuantizedMesh | null> => {
      const tile = await this.source.getTile(level, x, y, this.requestYScheme);
      if (!tile) return null;
      let bytes: Uint8Array = new Uint8Array(tile.data);
      if (tile.isGzipped || isGzipBytes(bytes)) {
        bytes = await decompressGzip(bytes, this.source.config.decompressGzip);
      }
      return decodeQuantizedMesh(toStandaloneArrayBuffer(bytes));
    })();
    if (this.tileCacheMaxEntries > 0) {
      // Evict on failure or absence so later requests retry, not replay.
      promise.then(
        (mesh) => {
          if (mesh === null && this.meshCache.get(key) === promise) this.meshCache.delete(key);
        },
        () => {
          if (this.meshCache.get(key) === promise) this.meshCache.delete(key);
        },
      );
      this.meshCache.set(key, promise);
      while (this.meshCache.size > this.tileCacheMaxEntries) {
        const oldest = this.meshCache.keys().next().value;
        if (oldest === undefined || oldest === key) break;
        this.meshCache.delete(oldest);
      }
    }
    return promise;
  }

  async requestTileGeometry(x: number, y: number, level: number): Promise<any> {
    const mesh = await this.decodeTileGeometry(x, y, level);
    if (!mesh) {
      return undefined;
    }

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
