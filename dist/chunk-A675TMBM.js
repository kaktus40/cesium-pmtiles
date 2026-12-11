import {
  ShardedPMTilesSource,
  decompressGzip,
  isGzipBytes
} from "./chunk-P46JUIER.js";
import {
  PanDirectionTracker,
  directionalNeighborCoords,
  scheduleTilePrefetch,
  tileGridBounds
} from "./chunk-FSSVE5WS.js";
import {
  PromiseLruCache,
  ProviderStatsCollector,
  resolveAdaptiveQualityController,
  toStandaloneArrayBuffer
} from "./chunk-KC5WRMLJ.js";

// src/cesium/imagery-provider.ts
var PMTilesImageryProvider = class _PMTilesImageryProvider {
  source;
  tilingScheme;
  tileWidth;
  tileHeight;
  minimumLevel;
  /**
   * Deepest level served. Starts at the `maximumLevel` option; the
   * adaptive-quality controller (when enabled) lowers it as slow
   * loads are observed — read it fresh rather than caching the value.
   */
  maximumLevel;
  /** Adaptive-quality controller, or `undefined` when not opted in. */
  adaptiveQuality;
  rectangle;
  credit;
  hasAlphaChannel = true;
  errorEvent;
  ready = true;
  readyPromise;
  requestYScheme;
  /** Configured `maximumLevel` ceiling the adaptive cap can never exceed. */
  configuredMaximumLevel;
  emptyTilePromise;
  prefetchNeighbors;
  /** Pan-direction tracker: favours prefetch along the movement direction. */
  panTracker = new PanDirectionTracker();
  /**
   * Decoded bitmaps by `${level}/${x}/${y}` request coordinates.
   * Absences (`undefined`) and failures self-evict; evicted bitmaps are
   * `close()`d via the cache's `onEvict` hook.
   */
  bitmapCache;
  /** Observability counters (see `core/provider-stats.ts`); read via {@link getStats}. */
  _stats = new ProviderStatsCollector();
  constructor(options) {
    const Cesium = options.cesium;
    this.source = options.source;
    this.tilingScheme = options.tilingScheme ?? new Cesium.WebMercatorTilingScheme();
    this.tileWidth = options.tileWidth ?? 256;
    this.tileHeight = options.tileHeight ?? 256;
    this.minimumLevel = options.minimumLevel ?? 0;
    this.maximumLevel = options.maximumLevel ?? 20;
    this.configuredMaximumLevel = this.maximumLevel;
    this.adaptiveQuality = resolveAdaptiveQualityController(options.adaptiveQuality, {
      initialMaximumLevel: this.maximumLevel,
      minimumLevel: this.minimumLevel
    });
    this.rectangle = options.rectangle ?? this.tilingScheme.rectangle;
    this.credit = options.credit ? new Cesium.Credit(options.credit) : void 0;
    this.errorEvent = new Cesium.Event();
    this.requestYScheme = options.requestYScheme ?? "xyz";
    this.bitmapCache = new PromiseLruCache(
      Math.max(0, options.tileCacheMaxEntries ?? 96),
      {
        isCacheable: (bitmap) => bitmap !== void 0,
        // Release the decoded buffer once settled; Cesium uploads a
        // bitmap promptly after `requestImage` resolves, so by the
        // time a later tile evicts this entry the upload is done.
        onEvict: (bitmap) => _PMTilesImageryProvider.closeBitmap(bitmap)
      }
    );
    this.prefetchNeighbors = options.prefetchNeighbors ?? false;
    const init = () => this.source.init().then(() => true);
    const aq = this.adaptiveQuality;
    this.readyPromise = aq ? (async () => {
      try {
        return await aq.measure(init);
      } finally {
        this.syncAdaptiveMaximumLevel();
      }
    })() : init();
  }
  /** Mirror the adaptive-quality cap onto the public `maximumLevel`. */
  syncAdaptiveMaximumLevel() {
    if (this.adaptiveQuality) {
      this.maximumLevel = Math.min(this.configuredMaximumLevel, this.adaptiveQuality.maximumLevel);
    }
  }
  getTileCredits() {
    return [];
  }
  /** Close a decoded bitmap when it exposes the standard `close()` release. */
  static closeBitmap(bitmap) {
    try {
      bitmap?.close?.();
    } catch {
    }
  }
  /**
   * Fetch + decode one tile through the decoded-bitmap cache.
   * Returns `undefined` when the archive has no such tile.
   */
  loadDecodedTile(x, y, level) {
    const key = `${level}/${x}/${y}`;
    if (this.bitmapCache.get(key)) this._stats.recordCacheHit();
    else this._stats.recordCacheMiss();
    const load = async () => {
      const tile = await this.source.getTile(level, x, y, this.requestYScheme);
      if (!tile) return void 0;
      const mime = tile.tileType === 4 ? "image/webp" : tile.tileType === 3 ? "image/jpeg" : "image/png";
      const blob = new Blob([tile.data], { type: mime });
      return createImageBitmap(blob);
    };
    const aq = this.adaptiveQuality;
    return this.bitmapCache.getOrLoad(key, async () => {
      if (!aq) return load();
      try {
        return await aq.measure(load);
      } finally {
        this.syncAdaptiveMaximumLevel();
      }
    });
  }
  /** Warm the four same-level neighbours of a served tile (opt-in). */
  scheduleNeighborPrefetch(x, y, level) {
    if (!this.prefetchNeighbors) return;
    if (level < this.minimumLevel || level > this.maximumLevel) return;
    this.panTracker.observe(x, y, level);
    const bounds = tileGridBounds(this.tilingScheme, level, "web-mercator");
    const coords = directionalNeighborCoords(x, y, level, bounds, this.panTracker.direction());
    scheduleTilePrefetch(coords, (px, py, plevel) => this.loadDecodedTile(px, py, plevel));
  }
  async requestImage(x, y, level) {
    this._stats.recordRequest();
    const aq = this.adaptiveQuality;
    if (aq?.isCapped(level)) {
      this._stats.recordAdaptiveCappedRequest();
      const cappedLevel = aq.maximumLevel;
      const shift = level - cappedLevel;
      x = Math.floor(x / 2 ** shift);
      y = Math.floor(y / 2 ** shift);
      level = cappedLevel;
    }
    let bitmap;
    try {
      bitmap = await this.loadDecodedTile(x, y, level);
    } catch (err) {
      this._stats.recordFailure();
      throw err;
    }
    if (!bitmap) {
      if (typeof ImageData !== "undefined" && typeof createImageBitmap === "function") {
        this.emptyTilePromise ??= createImageBitmap(new ImageData(1, 1));
        return this.emptyTilePromise;
      }
      return void 0;
    }
    this.scheduleNeighborPrefetch(x, y, level);
    return bitmap;
  }
  /**
   * Observability snapshot (see `core/provider-stats.ts`): Cesium-facing
   * request count, decoded-bitmap cache hits/misses (prefetch warmings
   * included), adaptive-cap rewrites and failures, plus the effective
   * `maximumLevel` right now. A copy — mutating it is harmless.
   */
  getStats() {
    return { ...this._stats.snapshot(), maximumLevel: this.maximumLevel };
  }
  /**
   * Drop the decoded-bitmap cache, closing every settled bitmap.
   * Pending decodes close as they settle. The provider should not be
   * used afterwards (Cesium holds no reference to it once removed).
   */
  dispose() {
    this.bitmapCache.clear();
    this.emptyTilePromise = void 0;
  }
};

// src/cesium/quantized-mesh.ts
var QuantizedMeshExtensionId = {
  /** Oct-encoded per-vertex normals (`vertexCount * 2` bytes). */
  OctEncodedVertexNormals: 1,
  /** Water mask (1 or 65536 bytes). */
  WaterMask: 2,
  /** Per-tile metadata: uint32 JSON length + UTF-8 JSON text. */
  Metadata: 4
};
var QUANTIZED_MESH_WATER_MASK_FULL_LENGTH = 256 * 256;
function decodeOctEncodedNormals(encodedNormals, vertexCount) {
  const expected = vertexCount === void 0 ? void 0 : vertexCount * 2;
  if (expected !== void 0 && encodedNormals.length !== expected) {
    throw new RangeError(
      `Oct-encoded normals need ${expected} bytes for ${vertexCount} vertices, got ${encodedNormals.length}`
    );
  }
  if (encodedNormals.length % 2 !== 0) {
    throw new RangeError(
      `Oct-encoded normals need an even byte length (x,y pairs), got ${encodedNormals.length}`
    );
  }
  const count = encodedNormals.length / 2;
  const out = new Float32Array(count * 3);
  const signNotZero = (v) => v < 0 ? -1 : 1;
  for (let i = 0; i < count; i++) {
    let x = encodedNormals[2 * i] / 255 * 2 - 1;
    let y = encodedNormals[2 * i + 1] / 255 * 2 - 1;
    const z = 1 - Math.abs(x) - Math.abs(y);
    if (z < 0) {
      const fx = x;
      const fy = y;
      x = (1 - Math.abs(fy)) * signNotZero(fx);
      y = (1 - Math.abs(fx)) * signNotZero(fy);
    }
    const len = Math.hypot(x, y, z);
    if (len === 0) {
      out[3 * i] = 0;
      out[3 * i + 1] = 0;
      out[3 * i + 2] = 1;
    } else {
      out[3 * i] = x / len;
      out[3 * i + 1] = y / len;
      out[3 * i + 2] = z / len;
    }
  }
  return out;
}
function quantizedMeshAcceptHeader(request = {}) {
  const names = [];
  if (request.vertexNormals) names.push("octvertexnormals");
  if (request.waterMask) names.push("watermask");
  if (request.metadata) names.push("metadata");
  return names.length === 0 ? "application/vnd.quantized-mesh" : `application/vnd.quantized-mesh;extensions=${names.join("-")}`;
}
function zigZagDecode(value) {
  return value >> 1 ^ -(value & 1);
}
function decodeIndices(view, offset, count, use32Bit) {
  const out = use32Bit ? new Uint32Array(count) : new Uint16Array(count);
  let highest = 0;
  let cursor = offset;
  for (let i = 0; i < count; i++) {
    const code = use32Bit ? view.getUint32(cursor, true) : view.getUint16(cursor, true);
    cursor += use32Bit ? 4 : 2;
    out[i] = highest - code;
    if (code === 0) {
      highest++;
    }
  }
  return { indices: out, nextOffset: cursor };
}
function readEdgeIndices(view, offset, use32Bit) {
  const count = view.getUint32(offset, true);
  let cursor = offset + 4;
  const edge = use32Bit ? new Uint32Array(count) : new Uint16Array(count);
  for (let i = 0; i < count; i++) {
    edge[i] = use32Bit ? view.getUint32(cursor, true) : view.getUint16(cursor, true);
    cursor += use32Bit ? 4 : 2;
  }
  return { edge, nextOffset: cursor };
}
function decodeQuantizedMesh(buffer, options = {}) {
  if (buffer.byteLength < 92) {
    throw new RangeError(`QuantizedMesh buffer too short: ${buffer.byteLength} bytes`);
  }
  const view = new DataView(buffer);
  const center = [
    view.getFloat64(0, true),
    view.getFloat64(8, true),
    view.getFloat64(16, true)
  ];
  const minimumHeight = view.getFloat32(24, true);
  const maximumHeight = view.getFloat32(28, true);
  const boundingSphereCenter = [
    view.getFloat64(32, true),
    view.getFloat64(40, true),
    view.getFloat64(48, true)
  ];
  const boundingSphereRadius = view.getFloat64(56, true);
  const horizonOcclusionPoint = [
    view.getFloat64(64, true),
    view.getFloat64(72, true),
    view.getFloat64(80, true)
  ];
  const vertexCount = view.getUint32(88, true);
  let cursor = 92;
  const quantizedVertices = new Uint16Array(vertexCount * 3);
  let u = 0;
  let v = 0;
  let h = 0;
  for (let i = 0; i < vertexCount; i++) {
    u += zigZagDecode(view.getUint16(cursor, true));
    cursor += 2;
    quantizedVertices[i] = u;
  }
  for (let i = 0; i < vertexCount; i++) {
    v += zigZagDecode(view.getUint16(cursor, true));
    cursor += 2;
    quantizedVertices[vertexCount + i] = v;
  }
  for (let i = 0; i < vertexCount; i++) {
    h += zigZagDecode(view.getUint16(cursor, true));
    cursor += 2;
    quantizedVertices[vertexCount * 2 + i] = h;
  }
  const use32Bit = vertexCount > 65536;
  const alignment = use32Bit ? 4 : 2;
  if (cursor % alignment !== 0) {
    cursor += alignment - cursor % alignment;
  }
  const triangleCount = view.getUint32(cursor, true);
  cursor += 4;
  const indexCount = triangleCount * 3;
  const idxRes = decodeIndices(view, cursor, indexCount, use32Bit);
  cursor = idxRes.nextOffset;
  const westRes = readEdgeIndices(view, cursor, use32Bit);
  cursor = westRes.nextOffset;
  const southRes = readEdgeIndices(view, cursor, use32Bit);
  cursor = southRes.nextOffset;
  const eastRes = readEdgeIndices(view, cursor, use32Bit);
  cursor = eastRes.nextOffset;
  const northRes = readEdgeIndices(view, cursor, use32Bit);
  cursor = northRes.nextOffset;
  let encodedNormals;
  let vertexNormals;
  let waterMask;
  let metadata;
  let metadataText;
  const extensions = /* @__PURE__ */ new Map();
  while (cursor < buffer.byteLength) {
    if (buffer.byteLength - cursor < 5) {
      throw new RangeError(
        `Quantized-mesh extension header truncated at byte ${cursor}: ${buffer.byteLength - cursor} trailing byte(s), need 5`
      );
    }
    const extensionId = view.getUint8(cursor);
    const extensionLength = view.getUint32(cursor + 1, true);
    const payloadStart = cursor + 5;
    if (payloadStart + extensionLength > buffer.byteLength) {
      throw new RangeError(
        `Quantized-mesh extension ${extensionId} at byte ${cursor} declares ${extensionLength} payload bytes but only ${buffer.byteLength - payloadStart} remain`
      );
    }
    const payload = new Uint8Array(buffer, payloadStart, extensionLength);
    extensions.set(extensionId, payload);
    if (extensionId === QuantizedMeshExtensionId.OctEncodedVertexNormals) {
      if (extensionLength !== vertexCount * 2) {
        throw new RangeError(
          `Oct-encoded vertex normals extension must be vertexCount * 2 = ${vertexCount * 2} bytes, got ${extensionLength}`
        );
      }
      encodedNormals = payload;
      vertexNormals = options.decodeVertexNormals === false ? void 0 : decodeOctEncodedNormals(payload, vertexCount);
    } else if (extensionId === QuantizedMeshExtensionId.WaterMask) {
      if (extensionLength !== 1 && extensionLength !== QUANTIZED_MESH_WATER_MASK_FULL_LENGTH) {
        throw new RangeError(
          `Water mask extension must be 1 or ${QUANTIZED_MESH_WATER_MASK_FULL_LENGTH} bytes, got ${extensionLength}`
        );
      }
      waterMask = payload;
    } else if (extensionId === QuantizedMeshExtensionId.Metadata) {
      if (extensionLength < 4) {
        throw new RangeError(
          `Metadata extension must start with a uint32 JSON length, got ${extensionLength} byte(s)`
        );
      }
      const jsonLength = view.getUint32(payloadStart, true);
      if (jsonLength > extensionLength - 4) {
        throw new RangeError(
          `Metadata extension declares ${jsonLength} JSON bytes but only ${extensionLength - 4} payload bytes remain`
        );
      }
      metadataText = new TextDecoder("utf-8").decode(
        new Uint8Array(buffer, payloadStart + 4, jsonLength)
      );
      try {
        metadata = JSON.parse(metadataText);
      } catch (err) {
        throw new SyntaxError(
          `Invalid JSON in quantized-mesh metadata extension: ${err instanceof Error ? err.message : String(err)}`,
          { cause: err }
        );
      }
    }
    cursor = payloadStart + extensionLength;
  }
  return {
    center,
    minimumHeight,
    maximumHeight,
    boundingSphereCenter,
    boundingSphereRadius,
    horizonOcclusionPoint,
    quantizedVertices,
    indices: idxRes.indices,
    westIndices: westRes.edge,
    southIndices: southRes.edge,
    eastIndices: eastRes.edge,
    northIndices: northRes.edge,
    encodedNormals,
    vertexNormals,
    waterMask,
    metadata,
    metadataText,
    extensions
  };
}

// src/cesium/terrain-provider.ts
var PMTilesTerrainProvider = class {
  source;
  tilingScheme;
  errorEvent;
  credit;
  hasWaterMask;
  hasVertexNormals;
  availability;
  /**
   * Deepest level served: starts at the `maximumLevel` option
   * (default 22), is clamped to the deepest `layer.json` availability
   * level during init, and is lowered further by the adaptive-quality
   * controller (when enabled) as slow loads are observed.
   */
  maximumLevel;
  /** Adaptive-quality controller, or `undefined` when not opted in. */
  adaptiveQuality;
  ready = false;
  readyPromise;
  Cesium;
  requestYScheme;
  prefetchNeighbors;
  /** Pan-direction tracker: favours prefetch along the movement direction. */
  panTracker = new PanDirectionTracker();
  /**
   * Decoded meshes by `${level}/${x}/${y}` request coordinates.
   * Absences (`null`) and failures self-evict, so later requests retry.
   */
  meshCache;
  /** Observability counters (see `core/provider-stats.ts`); read via {@link getStats}. */
  _stats = new ProviderStatsCollector();
  layerJson = {};
  constructor(options) {
    const Cesium = options.cesium;
    this.Cesium = Cesium;
    this.source = options.source;
    this.tilingScheme = new Cesium.GeographicTilingScheme();
    this.errorEvent = new Cesium.Event();
    this.credit = options.credit ? new Cesium.Credit(options.credit) : void 0;
    this.hasWaterMask = options.requestWaterMask ?? false;
    this.hasVertexNormals = options.requestVertexNormals ?? false;
    this.requestYScheme = options.requestYScheme ?? "tms";
    this.meshCache = new PromiseLruCache(
      Math.max(0, options.tileCacheMaxEntries ?? 96),
      { isCacheable: (mesh) => mesh !== null }
    );
    this.prefetchNeighbors = options.prefetchNeighbors ?? false;
    this.maximumLevel = Math.max(0, Math.floor(options.maximumLevel ?? 22) || 0);
    this.adaptiveQuality = resolveAdaptiveQualityController(options.adaptiveQuality, {
      initialMaximumLevel: this.maximumLevel,
      minimumLevel: 0
    });
    this.availability = new Cesium.TileAvailability(this.tilingScheme, 22);
    const aq = this.adaptiveQuality;
    this.readyPromise = aq ? (async () => {
      try {
        return await aq.measure(() => this.initialize());
      } finally {
        this.syncAdaptiveMaximumLevel();
      }
    })() : this.initialize();
  }
  /** Mirror the adaptive-quality cap onto the public `maximumLevel`. */
  syncAdaptiveMaximumLevel() {
    const aq = this.adaptiveQuality;
    if (aq) {
      this.maximumLevel = Math.min(this.maximumLevel, aq.maximumLevel);
    }
  }
  async initialize() {
    await this.source.init();
    const rawMeta = await this.source.getMetadataResource("layer.json");
    const meta = typeof rawMeta === "string" ? JSON.parse(rawMeta) : rawMeta ?? {};
    this.layerJson = meta;
    let derivedMaximumLevel = this.maximumLevel;
    if (Array.isArray(this.layerJson.available)) {
      const levels = this.layerJson.available;
      let deepestPublishedLevel = -1;
      for (let level = 0; level < levels.length; level++) {
        const ranges = levels[level];
        if (!ranges) continue;
        if (ranges.length > 0) deepestPublishedLevel = level;
        for (const r of ranges) {
          this.availability.addAvailableTileRange(level, r.startX, r.startY, r.endX, r.endY);
        }
      }
      if (deepestPublishedLevel >= 0) {
        derivedMaximumLevel = Math.min(this.maximumLevel, deepestPublishedLevel);
      }
    }
    this.maximumLevel = derivedMaximumLevel;
    if (this.adaptiveQuality) {
      this.adaptiveQuality.setInitialMaximumLevel(this.maximumLevel);
      this.syncAdaptiveMaximumLevel();
    }
    this.ready = true;
    return true;
  }
  getLevelMaximumGeometricError(level) {
    return this.Cesium.TerrainProvider.getEstimatedLevelZeroGeometricErrorForAHeightmap(
      this.tilingScheme.ellipsoid,
      65,
      this.tilingScheme.getNumberOfXTilesAtLevel(0)
    ) / (1 << level);
  }
  getTileDataAvailable(x, y, level) {
    if (!this.ready) return false;
    if (level > this.maximumLevel || this.adaptiveQuality?.isCapped(level)) return false;
    if (Array.isArray(this.layerJson.available)) {
      return this.availability.isTileAvailable(level, x, y);
    }
    return true;
  }
  /**
   * Fetch + gunzip + decode one tile, through the decoded-mesh cache.
   * Returns `null` when the archive has no such tile.
   */
  decodeTileGeometry(x, y, level) {
    const key = `${level}/${x}/${y}`;
    if (this.meshCache.get(key)) this._stats.recordCacheHit();
    else this._stats.recordCacheMiss();
    const load = async () => {
      const tile = await this.source.getTile(level, x, y, this.requestYScheme);
      if (!tile) return null;
      let bytes = new Uint8Array(tile.data);
      if (tile.isGzipped || isGzipBytes(bytes)) {
        bytes = await decompressGzip(bytes, this.source.config.decompressGzip);
      }
      return decodeQuantizedMesh(toStandaloneArrayBuffer(bytes));
    };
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
  scheduleNeighborPrefetch(x, y, level) {
    if (!this.prefetchNeighbors) return;
    this.panTracker.observe(x, y, level);
    const bounds = tileGridBounds(this.tilingScheme, level, "geographic");
    const coords = directionalNeighborCoords(
      x,
      y,
      level,
      bounds,
      this.panTracker.direction()
    ).filter(
      (c) => this.getTileDataAvailable(c.x, c.y, c.level)
    );
    scheduleTilePrefetch(coords, (px, py, plevel) => this.decodeTileGeometry(px, py, plevel));
  }
  async requestTileGeometry(x, y, level) {
    this._stats.recordRequest();
    if (level > this.maximumLevel || this.adaptiveQuality?.isCapped(level)) {
      this._stats.recordAdaptiveCappedRequest();
      return void 0;
    }
    let mesh;
    try {
      mesh = await this.decodeTileGeometry(x, y, level);
    } catch (err) {
      this._stats.recordFailure();
      throw err;
    }
    if (!mesh) {
      return void 0;
    }
    this.scheduleNeighborPrefetch(x, y, level);
    return new this.Cesium.QuantizedMeshTerrainData({
      quantizedVertices: mesh.quantizedVertices,
      indices: mesh.indices,
      minimumHeight: mesh.minimumHeight,
      maximumHeight: mesh.maximumHeight,
      boundingSphere: new this.Cesium.BoundingSphere(
        new this.Cesium.Cartesian3(...mesh.boundingSphereCenter),
        mesh.boundingSphereRadius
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
      createdByUpsampling: false
    });
  }
  /**
   * Observability snapshot (see `core/provider-stats.ts`): Cesium-facing
   * request count, decoded-mesh cache hits/misses (prefetch warmings
   * included), above-cap turn-aways and failures, plus the effective
   * `maximumLevel` right now. A copy — mutating it is harmless.
   */
  getStats() {
    return { ...this._stats.snapshot(), maximumLevel: this.maximumLevel };
  }
};

// src/cesium/resource-hook.ts
var TILE_REGEX = /^(\d+)\/(\d+)\/(\d+)\.(terrain|webp|png|jpe?g|glb|pbf|mvt)$/i;
var DECOMPRESSED_CACHE_SIZE = 128;
function parsePMTilesUrl(url) {
  if (!url.startsWith("pmtiles://")) return null;
  const cleanUrl = url.split(/[?#]/)[0];
  const rest = cleanUrl.slice("pmtiles://".length);
  const slashIdx = rest.indexOf("/");
  if (slashIdx <= 0) {
    return { alias: decodeURIComponent(rest), path: "tileset.json" };
  }
  return {
    alias: decodeURIComponent(rest.slice(0, slashIdx)),
    path: rest.slice(slashIdx + 1) || "tileset.json"
  };
}
function installPMTilesResourceHook(cesiumResource, registry) {
  const proto = cesiumResource.prototype;
  const originalFetch = proto.fetch;
  const decompressedCache = new PromiseLruCache(DECOMPRESSED_CACHE_SIZE);
  proto.fetch = function patchedFetch(options) {
    const parsed = parsePMTilesUrl(this.url);
    if (!parsed) {
      return originalFetch.call(this, options);
    }
    const regEntry = registry.get(parsed.alias);
    if (!regEntry) {
      return Promise.reject(new Error(`Unknown pmtiles:// dataset alias: ${parsed.alias}`));
    }
    const source = regEntry instanceof ShardedPMTilesSource ? regEntry : regEntry.source;
    const requestYScheme = regEntry instanceof ShardedPMTilesSource ? void 0 : regEntry.requestYScheme;
    return resolveResource(source, parsed.alias, parsed.path, requestYScheme, options, decompressedCache);
  };
  return () => {
    proto.fetch = originalFetch;
  };
}
async function resolveResource(source, alias, resourcePath, requestYScheme, options, decompressedCache) {
  const responseType = options?.responseType;
  const tileMatch = TILE_REGEX.exec(resourcePath);
  if (tileMatch) {
    const z = Number(tileMatch[1]);
    const x = Number(tileMatch[2]);
    const y = Number(tileMatch[3]);
    const ext = tileMatch[4].toLowerCase();
    const scheme = requestYScheme ?? (ext === "terrain" ? "tms" : "xyz");
    const tile = await source.getTile(z, x, y, scheme);
    if (!tile) {
      throw new Error(`PMTiles tile not found: ${resourcePath}`);
    }
    let bytes = new Uint8Array(tile.data);
    if ((ext === "terrain" || ext === "glb") && (tile.isGzipped || isGzipBytes(bytes))) {
      if (decompressedCache) {
        const decompressed = await decompressedCache.getOrLoad(
          `${alias}:${resourcePath}`,
          async () => toStandaloneArrayBuffer(
            await decompressGzip(bytes, source.config.decompressGzip)
          )
        );
        return decompressed.slice(0);
      }
      bytes = await decompressGzip(bytes, source.config.decompressGzip);
    }
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  }
  if (resourcePath.startsWith("sub/") && resourcePath.endsWith(".json")) {
    const sub = await source.getSubtileset(resourcePath);
    if (!sub) {
      throw new Error(`PMTiles subtileset not found: ${resourcePath}`);
    }
    if (responseType === "arraybuffer") {
      return sub.data.buffer.slice(sub.data.byteOffset, sub.data.byteOffset + sub.data.byteLength);
    }
    const text = new TextDecoder().decode(sub.data);
    return responseType === "json" ? JSON.parse(text) : text;
  }
  const meta = await source.getMetadataResource(resourcePath);
  if (meta === void 0 || meta === null) {
    throw new Error(`PMTiles metadata resource not found: ${resourcePath}`);
  }
  if (responseType === "arraybuffer") {
    const text = typeof meta === "string" ? meta : JSON.stringify(meta);
    return new TextEncoder().encode(text).buffer;
  }
  if (responseType === "json") {
    return typeof meta === "string" ? JSON.parse(meta) : meta;
  }
  return typeof meta === "string" ? meta : JSON.stringify(meta);
}

// src/cesium/building-style.ts
function clamp01(value) {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}
function createBuildingStyleShader(options) {
  const Cesium = options.cesium;
  if (!Cesium) {
    throw new Error("createBuildingStyleShader requires a Cesium namespace/object (`options.cesium`).");
  }
  const heightProperty = options.heightProperty ?? "height";
  const levelsProperty = options.levelsProperty ?? "levels";
  const usageProperty = options.usageProperty ?? "usage";
  const wallMaterialProperty = options.wallMaterialProperty ?? "wall_material";
  const roofMaterialProperty = options.roofMaterialProperty ?? "roof_material";
  const initialAlpha = clamp01(options.enableDraping === false ? 0 : options.drapeAlpha ?? 1);
  const highlightColor = options.highlightColor ?? Cesium.Color?.fromCssColorString?.("#ffc740");
  const style = new Cesium.Cesium3DTileStyle({
    color: "rgba(204, 210, 205, 1.0)",
    meta: {
      buildingHeightMeters: "${" + heightProperty + "}",
      buildingLevels: "${" + levelsProperty + "}",
      buildingUsage: "${" + usageProperty + "}",
      wallMaterial: "${" + wallMaterialProperty + "}",
      roofMaterial: "${" + roofMaterialProperty + "}",
      featureId: "${_FEATURE_ID_0}"
    }
  });
  const customShader = new Cesium.CustomShader({
    uniforms: {
      u_drapeAlpha: { type: Cesium.UniformType.FLOAT, value: initialAlpha }
    },
    fragmentShaderText: (
      /* glsl */
      `
      void fragmentMain(FragmentInput fsInput, inout czm_modelMaterial material) {
        #ifdef HAS_COLOR_0
        vec3 vc = max(fsInput.attributes.color_0.rgb, vec3(0.01));
        vec3 denom = mix(vec3(1.0), vc, clamp(u_drapeAlpha, 0.0, 1.0));
        material.diffuse = clamp(material.diffuse / denom, 0.0, 1.0);
        #endif
      }
    `
    )
  });
  function applyHoverHighlight(feature, previous = null) {
    clearHoverHighlight(previous);
    if (!feature || !Cesium.Color || !highlightColor) return null;
    let original;
    try {
      original = Cesium.Color.clone(feature.color);
    } catch {
      return null;
    }
    try {
      feature.color = Cesium.Color.clone(highlightColor, feature.color);
    } catch {
      return null;
    }
    return { feature, color: original };
  }
  function clearHoverHighlight(state) {
    const content = state?.feature?.content;
    if (state?.feature && state.feature.tileset && !state.feature.tileset.isDestroyed?.() && content && !content.isDestroyed?.()) {
      try {
        state.feature.color = Cesium.Color.clone(state.color, state.feature.color);
      } catch {
      }
    }
    return null;
  }
  return {
    style,
    customShader,
    setDrapeAlpha(alpha) {
      customShader.setUniform("u_drapeAlpha", clamp01(alpha));
    },
    setDrapingEnabled(enabled) {
      customShader.setUniform("u_drapeAlpha", enabled ? clamp01(options.drapeAlpha ?? 1) : 0);
    },
    applyHoverHighlight,
    clearHoverHighlight,
    properties: {
      heightProperty,
      levelsProperty,
      usageProperty,
      wallMaterialProperty,
      roofMaterialProperty
    }
  };
}

export {
  PMTilesImageryProvider,
  QuantizedMeshExtensionId,
  QUANTIZED_MESH_WATER_MASK_FULL_LENGTH,
  decodeOctEncodedNormals,
  quantizedMeshAcceptHeader,
  decodeQuantizedMesh,
  PMTilesTerrainProvider,
  installPMTilesResourceHook,
  createBuildingStyleShader
};
//# sourceMappingURL=chunk-A675TMBM.js.map