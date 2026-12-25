import {
  ShardedPMTilesSource,
  decodeImageBytesToRgba,
  decodeMvtTile,
  decodeTerrainRgbPixels,
  decompressGzip,
  isGzipBytes,
  resampleHeightGrid
} from "./chunk-XZ2TKVSW.js";
import {
  PanDirectionTracker,
  directionalNeighborCoords,
  scheduleTilePrefetch,
  tileGridBounds
} from "./chunk-CYX7LJ67.js";
import {
  PromiseLruCache,
  ProviderStatsCollector,
  resolveAdaptiveQualityController,
  toStandaloneArrayBuffer
} from "./chunk-KC5WRMLJ.js";

// src/cesium/imagery-provider.ts
var PMTilesImageryProvider = class {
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
  prefetchNeighbors;
  /** Pan-direction tracker: favours prefetch along the movement direction. */
  panTracker = new PanDirectionTracker();
  /**
   * Encoded tile payloads (`data` + `mime`) by `${level}/${x}/${y}` request
   * coordinates. Caching encoded bytes instead of single-use `ImageBitmap`s
   * ensures each `requestImage` caller (e.g. both Globe and `ModelPrimitiveImagery`
   * draping) receives a fresh, un-detached `ImageBitmap` — CesiumJS closes/detaches
   * `ImageBitmap` instances after `texImage2D`.
   */
  bitmapCache;
  /** Shared 1×1 transparent ImageData returned synchronously on missing tiles. */
  emptyTileImageData = typeof ImageData !== "undefined" ? new ImageData(1, 1) : void 0;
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
        isCacheable: (entry) => entry !== void 0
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
  /**
   * Fetch one tile's encoded bytes through the LRU cache.
   * Returns `undefined` when the archive has no such tile.
   */
  loadEncodedTile(x, y, level) {
    const key = `${level}/${x}/${y}`;
    if (this.bitmapCache.get(key)) this._stats.recordCacheHit();
    else this._stats.recordCacheMiss();
    const load = async () => {
      const tile = await this.source.getTile(level, x, y, this.requestYScheme);
      if (!tile) return void 0;
      const mime = tile.tileType === 4 ? "image/webp" : tile.tileType === 3 ? "image/jpeg" : "image/png";
      return { data: tile.data, mime };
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
  /**
   * Fetch + decode one tile into a fresh `ImageBitmap`.
   * Returns `undefined` when the archive has no such tile.
   */
  async loadDecodedTile(x, y, level) {
    const entry = await this.loadEncodedTile(x, y, level);
    if (!entry) return void 0;
    const blob = new Blob([entry.data], { type: entry.mime });
    return createImageBitmap(blob, {
      imageOrientation: "flipY",
      premultiplyAlpha: "none"
    });
  }
  /** Warm the four same-level neighbours of a served tile (opt-in). */
  scheduleNeighborPrefetch(x, y, level) {
    if (!this.prefetchNeighbors) return;
    if (level < this.minimumLevel || level > this.maximumLevel) return;
    this.panTracker.observe(x, y, level);
    const bounds = tileGridBounds(this.tilingScheme, level, "web-mercator");
    const coords = directionalNeighborCoords(x, y, level, bounds, this.panTracker.direction());
    scheduleTilePrefetch(coords, (px, py, plevel) => this.loadEncodedTile(px, py, plevel));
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
      return this.emptyTileImageData;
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
  }
};

// src/cesium/vector-imagery-provider.ts
var DEFAULT_LAYER_STYLE = {
  visible: true,
  fillStyle: "rgba(56, 189, 248, 0.35)",
  strokeStyle: "#38bdf8",
  lineWidth: 1.5,
  pointRadius: 3,
  font: "11px system-ui, sans-serif",
  textColor: "#ffffff",
  textHaloColor: "rgba(15, 23, 42, 0.85)"
};
function defaultCreateCanvas(width, height) {
  if (typeof OffscreenCanvas !== "undefined") {
    return new OffscreenCanvas(width, height);
  }
  if (typeof document !== "undefined") {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    return canvas;
  }
  throw new Error("No Canvas implementation available (OffscreenCanvas or document.createElement)");
}
function drawMvtLayers(ctx, layers, width, height, backgroundColor, defaultStyle, layerStyles) {
  ctx.clearRect(0, 0, width, height);
  if (backgroundColor) {
    ctx.fillStyle = backgroundColor;
    ctx.fillRect(0, 0, width, height);
  }
  for (const layer of layers) {
    const override = layerStyles[layer.name];
    const style = {
      ...DEFAULT_LAYER_STYLE,
      ...defaultStyle,
      ...override
    };
    if (!style.visible) continue;
    const scaleX = width / (layer.extent || 4096);
    const scaleY = height / (layer.extent || 4096);
    ctx.fillStyle = style.fillStyle;
    ctx.strokeStyle = style.strokeStyle;
    ctx.lineWidth = style.lineWidth;
    for (const feature of layer.features) {
      if (feature.type === "Point") {
        for (const ring of feature.geometry) {
          for (const pt of ring) {
            const px = pt.x * scaleX;
            const py = pt.y * scaleY;
            ctx.beginPath();
            ctx.arc(px, py, style.pointRadius, 0, Math.PI * 2);
            ctx.fill();
          }
        }
      } else if (feature.type === "LineString") {
        ctx.beginPath();
        for (const line of feature.geometry) {
          for (let i = 0; i < line.length; i++) {
            const px = line[i].x * scaleX;
            const py = line[i].y * scaleY;
            if (i === 0) ctx.moveTo(px, py);
            else ctx.lineTo(px, py);
          }
        }
        ctx.stroke();
      } else if (feature.type === "Polygon") {
        ctx.beginPath();
        for (const ring of feature.geometry) {
          for (let i = 0; i < ring.length; i++) {
            const px = ring[i].x * scaleX;
            const py = ring[i].y * scaleY;
            if (i === 0) ctx.moveTo(px, py);
            else ctx.lineTo(px, py);
          }
          ctx.closePath();
        }
        ctx.fill("evenodd");
        if (style.lineWidth > 0) {
          ctx.stroke();
        }
      }
      if (style.textField && feature.properties[style.textField] !== void 0) {
        const anchor = feature.geometry[0]?.[0];
        if (anchor) {
          const text = String(feature.properties[style.textField]);
          const px = anchor.x * scaleX;
          const py = anchor.y * scaleY;
          ctx.font = style.font;
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          ctx.lineWidth = 2.5;
          ctx.strokeStyle = style.textHaloColor;
          ctx.strokeText(text, px, py);
          ctx.fillStyle = style.textColor;
          ctx.fillText(text, px, py);
          ctx.fillStyle = style.fillStyle;
          ctx.strokeStyle = style.strokeStyle;
          ctx.lineWidth = style.lineWidth;
        }
      }
    }
  }
}
var PMTilesVectorImageryProvider = class {
  source;
  tilingScheme;
  tileWidth;
  tileHeight;
  minimumLevel;
  maximumLevel;
  rectangle;
  credit;
  hasAlphaChannel = true;
  errorEvent;
  ready = true;
  readyPromise;
  requestYScheme;
  backgroundColor;
  defaultStyle;
  layerStyles;
  createCanvas;
  Cesium;
  layerCache;
  stats = new ProviderStatsCollector();
  constructor(options) {
    const Cesium = options.cesium;
    this.Cesium = Cesium;
    this.source = options.source;
    this.tilingScheme = options.tilingScheme ?? new Cesium.WebMercatorTilingScheme();
    this.tileWidth = options.tileWidth ?? 256;
    this.tileHeight = options.tileHeight ?? 256;
    this.minimumLevel = options.minimumLevel ?? 0;
    this.maximumLevel = options.maximumLevel ?? 16;
    this.rectangle = options.rectangle ?? this.tilingScheme.rectangle;
    this.credit = options.credit ? new Cesium.Credit(options.credit) : void 0;
    this.errorEvent = new Cesium.Event();
    this.requestYScheme = options.requestYScheme ?? "xyz";
    this.backgroundColor = options.backgroundColor;
    this.defaultStyle = options.defaultStyle ?? {};
    this.layerStyles = options.layerStyles ?? {};
    this.createCanvas = options.canvasFactory ?? defaultCreateCanvas;
    this.layerCache = new PromiseLruCache(
      Math.max(0, options.tileCacheMaxEntries ?? 96),
      { isCacheable: (layers) => layers !== null }
    );
    this.readyPromise = this.source.init().then(() => true);
  }
  getTileCredits() {
    return [];
  }
  /** Return cumulative provider request/failure counters. */
  getStats() {
    return {
      ...this.stats.snapshot(),
      maximumLevel: this.maximumLevel
    };
  }
  /** Fetch, decompress, and decode MVT layers for `(x, y, level)` through the LRU cache. */
  loadDecodedLayers(x, y, level) {
    const key = `${level}/${x}/${y}`;
    if (this.layerCache.get(key)) this.stats.recordCacheHit();
    else this.stats.recordCacheMiss();
    return this.layerCache.getOrLoad(key, async () => {
      const tile = await this.source.getTile(level, x, y, this.requestYScheme);
      if (!tile) return null;
      let bytes = new Uint8Array(tile.data);
      if (tile.isGzipped || isGzipBytes(bytes)) {
        bytes = new Uint8Array(
          await decompressGzip(bytes, this.source.config.decompressGzip)
        );
      }
      return decodeMvtTile(bytes);
    });
  }
  /**
   * Fetch, decode, and rasterize one MVT tile into a 2D canvas.
   */
  async requestImage(x, y, level) {
    this.stats.recordRequest();
    try {
      const layers = await this.loadDecodedLayers(x, y, level);
      const canvas = this.createCanvas(this.tileWidth, this.tileHeight);
      const ctx = canvas.getContext("2d");
      if (!layers) {
        if (ctx) {
          ctx.clearRect(0, 0, this.tileWidth, this.tileHeight);
        }
        return canvas;
      }
      if (ctx) {
        drawMvtLayers(
          ctx,
          layers,
          this.tileWidth,
          this.tileHeight,
          this.backgroundColor,
          this.defaultStyle,
          this.layerStyles
        );
      }
      return canvas;
    } catch (err) {
      this.stats.recordFailure();
      throw err;
    }
  }
  /**
   * Pick vector features at `(longitude, latitude)` (radians) inside tile `(x, y, level)`.
   */
  async pickFeatures(x, y, level, longitude, latitude) {
    const layers = await this.loadDecodedLayers(x, y, level);
    if (!layers || layers.length === 0) return void 0;
    const uv = this.lonLatToTileUv(x, y, level, longitude, latitude);
    if (!uv) return void 0;
    const matches = [];
    for (let li = layers.length - 1; li >= 0; li--) {
      const layer = layers[li];
      const style = { ...DEFAULT_LAYER_STYLE, ...this.defaultStyle, ...this.layerStyles[layer.name] };
      if (!style.visible) continue;
      const extent = layer.extent || 4096;
      const px = uv.u * extent;
      const py = uv.v * extent;
      const tolerance = Math.max(6, style.pointRadius + 2, style.lineWidth + 2) / this.tileWidth * extent;
      for (const feature of layer.features) {
        if (!hitTestMvtFeature(feature, px, py, tolerance)) continue;
        matches.push(this.buildFeatureInfo(layer.name, feature));
      }
    }
    return matches.length > 0 ? matches : void 0;
  }
  lonLatToTileUv(x, y, level, longitude, latitude) {
    const scheme = this.tilingScheme;
    if (typeof scheme.tileXYToNativeRectangle === "function" && typeof scheme.projection?.project === "function" && typeof this.Cesium.Cartographic === "function") {
      const nativeRect = scheme.tileXYToNativeRectangle(x, y, level);
      const projected = scheme.projection.project(new this.Cesium.Cartographic(longitude, latitude));
      const w2 = nativeRect.east - nativeRect.west;
      const h2 = nativeRect.north - nativeRect.south;
      if (w2 <= 0 || h2 <= 0) return null;
      return {
        u: (projected.x - nativeRect.west) / w2,
        v: (nativeRect.north - projected.y) / h2
      };
    }
    const rect = this.tilingScheme.tileXYToRectangle(x, y, level);
    const w = rect.east - rect.west;
    const h = rect.north - rect.south;
    if (w <= 0 || h <= 0) return null;
    return {
      u: (longitude - rect.west) / w,
      v: (rect.north - latitude) / h
    };
  }
  buildFeatureInfo(layerName, feature) {
    const FeatureInfoCtor = this.Cesium.ImageryLayerFeatureInfo;
    const info = typeof FeatureInfoCtor === "function" ? new FeatureInfoCtor() : {};
    const props = feature.properties;
    const rawName = props.name ?? props.label ?? props.id ?? feature.id ?? layerName;
    info.name = String(rawName);
    info.data = { layer: layerName, ...feature.id !== void 0 ? { id: feature.id } : {}, ...props };
    if (typeof info.configureDescriptionFromProperties === "function") {
      info.configureDescriptionFromProperties(props);
    } else {
      const entries = Object.entries(props);
      info.description = entries.length > 0 ? entries.map(([k, v]) => `${k}: ${String(v)}`).join("<br/>") : layerName;
    }
    return info;
  }
};
function pointToSegmentDistSq(px, py, a, b) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return (px - a.x) ** 2 + (py - a.y) ** 2;
  const t = Math.max(0, Math.min(1, ((px - a.x) * dx + (py - a.y) * dy) / lenSq));
  const projX = a.x + t * dx;
  const projY = a.y + t * dy;
  return (px - projX) ** 2 + (py - projY) ** 2;
}
function pointInMvtRings(px, py, rings) {
  let inside = false;
  for (const ring of rings) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const xi = ring[i].x;
      const yi = ring[i].y;
      const xj = ring[j].x;
      const yj = ring[j].y;
      const intersect = yi > py !== yj > py && px < (xj - xi) * (py - yi) / (yj - yi) + xi;
      if (intersect) inside = !inside;
    }
  }
  return inside;
}
function hitTestMvtFeature(feature, px, py, tolerance) {
  const tolSq = tolerance * tolerance;
  if (feature.type === "Point") {
    for (const ring of feature.geometry) {
      for (const pt of ring) {
        if ((pt.x - px) ** 2 + (pt.y - py) ** 2 <= tolSq) return true;
      }
    }
    return false;
  }
  if (feature.type === "LineString") {
    for (const ring of feature.geometry) {
      for (let i = 1; i < ring.length; i++) {
        if (pointToSegmentDistSq(px, py, ring[i - 1], ring[i]) <= tolSq) return true;
      }
    }
    return false;
  }
  if (feature.type === "Polygon") {
    return pointInMvtRings(px, py, feature.geometry);
  }
  return false;
}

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
  encoding;
  schemeKind;
  geoidOffsetMeters;
  heightmapSize;
  decodeRgba;
  requestYScheme;
  prefetchNeighbors;
  /** Pan-direction tracker: favours prefetch along the movement direction. */
  panTracker = new PanDirectionTracker();
  /**
   * Decoded meshes by `${level}/${x}/${y}` request coordinates.
   * Absences (`null`) and failures self-evict, so later requests retry.
   */
  meshCache;
  heightCache;
  /** Observability counters (see `core/provider-stats.ts`); read via {@link getStats}. */
  _stats = new ProviderStatsCollector();
  layerJson = {};
  constructor(options) {
    const Cesium = options.cesium;
    this.Cesium = Cesium;
    this.source = options.source;
    this.encoding = options.encoding ?? "quantized-mesh";
    this.schemeKind = options.tilingScheme ?? (this.encoding === "quantized-mesh" ? "geographic" : "web-mercator");
    this.tilingScheme = this.schemeKind === "web-mercator" ? new Cesium.WebMercatorTilingScheme() : new Cesium.GeographicTilingScheme();
    this.geoidOffsetMeters = options.geoidOffsetMeters ?? 0;
    this.heightmapSize = Math.max(2, Math.floor(options.heightmapSize ?? 65));
    this.decodeRgba = options.decodeRgba ?? decodeImageBytesToRgba;
    this.errorEvent = new Cesium.Event();
    this.credit = options.credit ? new Cesium.Credit(options.credit) : void 0;
    this.hasWaterMask = options.requestWaterMask ?? false;
    this.hasVertexNormals = options.requestVertexNormals ?? false;
    this.requestYScheme = options.requestYScheme ?? "xyz";
    this.meshCache = new PromiseLruCache(
      Math.max(0, options.tileCacheMaxEntries ?? 96),
      { isCacheable: (mesh) => mesh !== null }
    );
    this.heightCache = new PromiseLruCache(
      Math.max(0, options.tileCacheMaxEntries ?? 96),
      { isCacheable: (grid) => grid !== null }
    );
    this.prefetchNeighbors = options.prefetchNeighbors ?? false;
    this.maximumLevel = Math.max(0, Math.floor(options.maximumLevel ?? 22) || 0);
    this.adaptiveQuality = resolveAdaptiveQualityController(options.adaptiveQuality, {
      initialMaximumLevel: this.maximumLevel,
      minimumLevel: 0
    });
    this.availability = new Cesium.TileAvailability(this.tilingScheme, this.maximumLevel);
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
    let rawMeta;
    try {
      rawMeta = await this.source.getMetadataResource("layer.json");
    } catch {
      rawMeta = void 0;
    }
    const archiveMeta = !rawMeta && this.encoding !== "quantized-mesh" ? await this.source.getMetadata().catch(() => ({})) : {};
    const meta = typeof rawMeta === "string" ? JSON.parse(rawMeta) : rawMeta ?? archiveMeta ?? {};
    this.layerJson = meta;
    if (this.geoidOffsetMeters === 0 && typeof meta.geoidOffsetMeters === "number" && Number.isFinite(meta.geoidOffsetMeters)) {
      this.geoidOffsetMeters = meta.geoidOffsetMeters;
    }
    let derivedMaximumLevel = this.maximumLevel;
    if (typeof this.layerJson.maxzoom === "number" && Number.isFinite(this.layerJson.maxzoom)) {
      derivedMaximumLevel = Math.min(
        derivedMaximumLevel,
        Math.max(0, Math.floor(this.layerJson.maxzoom))
      );
    }
    if (Array.isArray(this.layerJson.available)) {
      const levels = this.layerJson.available;
      const scheme = typeof this.layerJson.scheme === "string" ? this.layerJson.scheme.toLowerCase() : "tms";
      const isTms = scheme !== "xyz" && scheme !== "slippymap";
      let deepestPublishedLevel = -1;
      for (let level = 0; level < levels.length; level++) {
        const ranges = levels[level];
        if (!ranges) continue;
        if (ranges.length > 0) deepestPublishedLevel = level;
        const ny = isTms ? tileGridBounds(this.tilingScheme, level, "geographic").maxY + 1 : 0;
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
    this.maximumLevel = derivedMaximumLevel;
    if (this.adaptiveQuality) {
      this.adaptiveQuality.setInitialMaximumLevel(this.maximumLevel);
      this.syncAdaptiveMaximumLevel();
    }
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
  registerFallbackAvailability(maxLevel) {
    const rawBounds = this.layerJson.bounds;
    const hasBounds = Array.isArray(rawBounds) && rawBounds.length >= 4 && rawBounds.slice(0, 4).every((v) => typeof v === "number" && Number.isFinite(v));
    const canProjectBounds = hasBounds && typeof this.tilingScheme.positionToTileXY === "function" && typeof this.Cesium.Cartographic === "function";
    for (let level = 0; level <= maxLevel; level++) {
      if (canProjectBounds) {
        const [west, south, east, north] = rawBounds;
        const degToRad = Math.PI / 180;
        const nw = this.tilingScheme.positionToTileXY(
          new this.Cesium.Cartographic(
            Math.max(-180, Math.min(180, west)) * degToRad,
            Math.max(-90, Math.min(90, north)) * degToRad
          ),
          level
        );
        const se = this.tilingScheme.positionToTileXY(
          new this.Cesium.Cartographic(
            Math.max(-180, Math.min(180, east)) * degToRad,
            Math.max(-90, Math.min(90, south)) * degToRad
          ),
          level
        );
        if (nw && se) {
          this.availability.addAvailableTileRange(
            level,
            Math.min(nw.x, se.x),
            Math.min(nw.y, se.y),
            Math.max(nw.x, se.x),
            Math.max(nw.y, se.y)
          );
          continue;
        }
      }
      const grid = tileGridBounds(this.tilingScheme, level, this.schemeKind);
      this.availability.addAvailableTileRange(level, grid.minX, grid.minY, grid.maxX, grid.maxY);
    }
  }
  getLevelMaximumGeometricError(level) {
    const numX0 = typeof this.tilingScheme.getNumberOfXTilesAtLevel === "function" ? this.tilingScheme.getNumberOfXTilesAtLevel(0) : 2;
    return this.Cesium.TerrainProvider.getEstimatedLevelZeroGeometricErrorForAHeightmap(
      this.tilingScheme.ellipsoid,
      65,
      numX0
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
   * Fetch + decode one RGB-encoded elevation tile (`terrain-rgb` / `terrarium`)
   * into a resampled `DecodedHeightGrid`.
   */
  decodeHeightTile(x, y, level) {
    const key = `${level}/${x}/${y}`;
    if (this.heightCache.get(key)) this._stats.recordCacheHit();
    else this._stats.recordCacheMiss();
    const load = async () => {
      const tile = await this.source.getTile(level, x, y, this.requestYScheme);
      if (!tile) return null;
      const rgba = await this.decodeRgba(new Uint8Array(tile.data));
      const decoded = decodeTerrainRgbPixels(rgba.data, rgba.width, rgba.height, {
        encoding: this.encoding,
        geoidOffsetMeters: this.geoidOffsetMeters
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
      return decodeQuantizedMesh(toStandaloneArrayBuffer(bytes), {
        decodeVertexNormals: false
      });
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
    const avail = this.availability;
    const childTileMask = typeof avail.computeChildMaskForTile === "function" ? avail.computeChildMaskForTile(level, x, y) : 15;
    if (this.encoding !== "quantized-mesh") {
      let heightGrid;
      try {
        heightGrid = await this.decodeHeightTile(x, y, level);
      } catch (err) {
        this._stats.recordFailure();
        throw err;
      }
      if (!heightGrid) return void 0;
      const heightmapOptions = {
        buffer: heightGrid.heights,
        width: heightGrid.width,
        height: heightGrid.height,
        minimumHeight: heightGrid.minHeight,
        maximumHeight: heightGrid.maxHeight,
        childTileMask,
        createdByUpsampling: false
      };
      return new this.Cesium.HeightmapTerrainData(heightmapOptions);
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
    const skirtHeight = this.getLevelMaximumGeometricError(level) * 5;
    const orientedBoundingBox = typeof this.Cesium.OrientedBoundingBox?.fromRectangle === "function" && typeof this.tilingScheme.tileXYToRectangle === "function" ? this.Cesium.OrientedBoundingBox.fromRectangle(
      this.tilingScheme.tileXYToRectangle(x, y, level),
      mesh.minimumHeight,
      mesh.maximumHeight,
      this.tilingScheme.ellipsoid
    ) : void 0;
    return new this.Cesium.QuantizedMeshTerrainData({
      quantizedVertices: mesh.quantizedVertices,
      indices: mesh.indices,
      minimumHeight: mesh.minimumHeight,
      maximumHeight: mesh.maximumHeight,
      boundingSphere: new this.Cesium.BoundingSphere(
        new this.Cesium.Cartesian3(...mesh.boundingSphereCenter),
        mesh.boundingSphereRadius
      ),
      ...orientedBoundingBox ? { orientedBoundingBox } : {},
      horizonOcclusionPoint: new this.Cesium.Cartesian3(...mesh.horizonOcclusionPoint),
      westIndices: mesh.westIndices,
      southIndices: mesh.southIndices,
      eastIndices: mesh.eastIndices,
      northIndices: mesh.northIndices,
      westSkirtHeight: skirtHeight,
      southSkirtHeight: skirtHeight,
      eastSkirtHeight: skirtHeight,
      northSkirtHeight: skirtHeight,
      childTileMask,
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
var TILE_REGEX = /^(\d+)\/(\d+)\/(\d+)\.(terrain|webp|png|jpe?g|glb|gltf|ktx2|spz|bin|pbf|mvt)$/i;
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
async function fetchPMTilesResourceBytes(url, registry) {
  const parsed = parsePMTilesUrl(url);
  if (!parsed) return null;
  const regEntry = registry.get(parsed.alias);
  if (!regEntry) return null;
  const source = regEntry instanceof ShardedPMTilesSource ? regEntry : regEntry.source;
  const requestYScheme = regEntry instanceof ShardedPMTilesSource ? void 0 : regEntry.requestYScheme;
  try {
    const res = await resolveResource(
      source,
      parsed.alias,
      parsed.path,
      requestYScheme,
      { responseType: "arraybuffer" }
    );
    return res instanceof ArrayBuffer ? res : null;
  } catch {
    return null;
  }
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
    if ((ext === "terrain" || ext === "glb" || ext === "gltf" || ext === "bin") && (tile.isGzipped || isGzipBytes(bytes))) {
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
  if (resourcePath.startsWith("sub/") && resourcePath.endsWith(".json") || resourcePath.endsWith(".subtree")) {
    const sub = await source.getSubtileset(resourcePath);
    if (!sub) {
      throw new Error(`PMTiles subtileset not found: ${resourcePath}`);
    }
    if (responseType === "arraybuffer" || resourcePath.endsWith(".subtree")) {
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
    ...options.showExpression ? { show: options.showExpression } : {},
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
  PMTilesVectorImageryProvider,
  QuantizedMeshExtensionId,
  QUANTIZED_MESH_WATER_MASK_FULL_LENGTH,
  decodeOctEncodedNormals,
  quantizedMeshAcceptHeader,
  decodeQuantizedMesh,
  PMTilesTerrainProvider,
  fetchPMTilesResourceBytes,
  installPMTilesResourceHook,
  createBuildingStyleShader
};
//# sourceMappingURL=chunk-FO2R5IQU.js.map