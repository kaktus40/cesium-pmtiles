// src/cesium/tile-prefetch.ts
function tileGridBounds(scheme, level, fallback) {
  const numX = typeof scheme?.getNumberOfXTilesAtLevel === "function" ? scheme.getNumberOfXTilesAtLevel(level) : void 0;
  const numY = typeof scheme?.getNumberOfYTilesAtLevel === "function" ? scheme.getNumberOfYTilesAtLevel(level) : typeof scheme?.getNumberOfYtilesAtLevel === "function" ? scheme.getNumberOfYtilesAtLevel(level) : void 0;
  const fallbackX = fallback === "geographic" ? 2 ** (level + 1) : 2 ** level;
  const fallbackY = 2 ** level;
  const countX = numX !== void 0 && Number.isFinite(numX) && numX > 0 ? numX : fallbackX;
  const countY = numY !== void 0 && Number.isFinite(numY) && numY > 0 ? numY : fallbackY;
  return { minX: 0, maxX: countX - 1, minY: 0, maxY: countY - 1 };
}
function neighborTileCoords(x, y, level, bounds) {
  const candidates = [
    { x: x - 1, y, level },
    { x: x + 1, y, level },
    { x, y: y - 1, level },
    { x, y: y + 1, level }
  ];
  return candidates.filter(
    (c) => c.x >= bounds.minX && c.x <= bounds.maxX && c.y >= bounds.minY && c.y <= bounds.maxY
  );
}
var PAN_SMOOTHING = 0.5;
var PAN_THRESHOLD = 0.5;
var PanDirectionTracker = class {
  _lastX = 0;
  _lastY = 0;
  _lastLevel = -1;
  _vx = 0;
  _vy = 0;
  /**
   * Record a genuinely served tile. Call once per served (non-prefetch)
   * tile, at the moment its neighbourhood is about to be prefetched.
   *
   * @param x — tile column index at `level`.
   * @param y — tile row index at `level` (provider's Y convention).
   * @param level — zoom level (unit: tile pyramid level, ≥ 0).
   */
  observe(x, y, level) {
    if (level !== this._lastLevel) {
      this._vx = 0;
      this._vy = 0;
    } else {
      this._vx = PAN_SMOOTHING * this._vx + (1 - PAN_SMOOTHING) * (x - this._lastX);
      this._vy = PAN_SMOOTHING * this._vy + (1 - PAN_SMOOTHING) * (y - this._lastY);
    }
    this._lastX = x;
    this._lastY = y;
    this._lastLevel = level;
  }
  /**
   * The dominant pan direction: the axis with the larger smoothed
   * speed wins, provided it reaches `PAN_THRESHOLD` (0.5 tile per
   * served tile). Returns `{ dx: 0, dy: 0 }` when no reliable
   * direction emerges (idle, jitter, or right after a zoom change).
   *
   * @returns unit step vector in tile-index space.
   */
  direction() {
    const ax = Math.abs(this._vx);
    const ay = Math.abs(this._vy);
    if (ax >= ay && ax >= PAN_THRESHOLD) return { dx: this._vx > 0 ? 1 : -1, dy: 0 };
    if (ay > ax && ay >= PAN_THRESHOLD) return { dx: 0, dy: this._vy > 0 ? 1 : -1 };
    return { dx: 0, dy: 0 };
  }
  /** Forget the observed position and velocity (e.g. dataset switch). */
  reset() {
    this._lastLevel = -1;
    this._vx = 0;
    this._vy = 0;
  }
};
function directionalNeighborCoords(x, y, level, bounds, pan) {
  const base = neighborTileCoords(x, y, level, bounds);
  if (pan.dx === 0 && pan.dy === 0) return base;
  const inBounds = (cx, cy) => cx >= bounds.minX && cx <= bounds.maxX && cy >= bounds.minY && cy <= bounds.maxY;
  const oneStep = { x: x + pan.dx, y: y + pan.dy, level };
  const twoSteps = { x: x + 2 * pan.dx, y: y + 2 * pan.dy, level };
  const ordered = [];
  if (inBounds(oneStep.x, oneStep.y)) ordered.push(oneStep);
  if (inBounds(twoSteps.x, twoSteps.y)) ordered.push(twoSteps);
  for (const c of base) {
    if (c.x === oneStep.x && c.y === oneStep.y) continue;
    ordered.push(c);
  }
  return ordered;
}
function scheduleTilePrefetch(coords, load) {
  if (coords.length === 0) return;
  const run = () => {
    for (const c of coords) {
      void Promise.resolve().then(() => load(c.x, c.y, c.level)).catch(() => {
      });
    }
  };
  if (typeof queueMicrotask === "function") {
    queueMicrotask(run);
  } else {
    void Promise.resolve().then(run);
  }
}

// src/cesium/elevation-grid.ts
function extractTileData(raw) {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw;
  const opts = obj.options ?? obj;
  const qv = opts._quantizedVertices ?? opts.quantizedVertices;
  const idx = opts._indices ?? opts.indices;
  const minH = opts._minimumHeight ?? opts.minimumHeight;
  const maxH = opts._maximumHeight ?? opts.maximumHeight;
  if (qv && idx && typeof minH === "number" && typeof maxH === "number") {
    return {
      kind: "quantized-mesh",
      quantizedVertices: qv,
      indices: idx,
      minimumHeight: minH,
      maximumHeight: maxH
    };
  }
  const buf = opts._buffer ?? opts.buffer;
  const w = opts._width ?? opts.width;
  const h = opts._height ?? opts.height;
  if (buf && typeof w === "number" && typeof h === "number" && w > 0 && h > 0) {
    return {
      kind: "heightmap",
      buffer: buf,
      width: w,
      height: h
    };
  }
  return null;
}
function sampleQuantizedMeshAtUv(mesh, uFrac, vFrac) {
  const u = Math.max(0, Math.min(32767, uFrac * 32767));
  const v = Math.max(0, Math.min(32767, vFrac * 32767));
  const vertexCount = mesh.quantizedVertices.length / 3;
  const qv = mesh.quantizedVertices;
  const idx = mesh.indices;
  for (let i = 0; i + 2 < idx.length; i += 3) {
    const i0 = idx[i];
    const i1 = idx[i + 1];
    const i2 = idx[i + 2];
    const x0 = qv[i0];
    const y0 = qv[vertexCount + i0];
    const x1 = qv[i1];
    const y1 = qv[vertexCount + i1];
    const x2 = qv[i2];
    const y2 = qv[vertexCount + i2];
    const denom = (y1 - y2) * (x0 - x2) + (x2 - x1) * (y0 - y2);
    if (denom === 0) continue;
    const w0 = ((y1 - y2) * (u - x2) + (x2 - x1) * (v - y2)) / denom;
    const w1 = ((y2 - y0) * (u - x2) + (x0 - x2) * (v - y2)) / denom;
    const w2 = 1 - w0 - w1;
    if (w0 >= -1e-4 && w1 >= -1e-4 && w2 >= -1e-4) {
      const q0 = qv[2 * vertexCount + i0];
      const q1 = qv[2 * vertexCount + i1];
      const q2 = qv[2 * vertexCount + i2];
      const q = w0 * q0 + w1 * q1 + w2 * q2;
      return mesh.minimumHeight + q / 32767 * (mesh.maximumHeight - mesh.minimumHeight);
    }
  }
  return Number.NaN;
}
function sampleHeightmapAtUv(hm, uFrac, vNorthFrac) {
  const gx = Math.max(0, Math.min(hm.width - 1, uFrac * (hm.width - 1)));
  const gy = Math.max(0, Math.min(hm.height - 1, vNorthFrac * (hm.height - 1)));
  const x0 = Math.floor(gx);
  const y0 = Math.floor(gy);
  const x1 = Math.min(hm.width - 1, x0 + 1);
  const y1 = Math.min(hm.height - 1, y0 + 1);
  const fx = gx - x0;
  const fy = gy - y0;
  const h00 = hm.buffer[y0 * hm.width + x0];
  const h10 = hm.buffer[y0 * hm.width + x1];
  const h01 = hm.buffer[y1 * hm.width + x0];
  const h11 = hm.buffer[y1 * hm.width + x1];
  return (1 - fy) * ((1 - fx) * h00 + fx * h10) + fy * ((1 - fx) * h01 + fx * h11);
}
async function prepareGridPlan(options) {
  const { provider, west, south, east, north, width, height } = options;
  if (width < 1 || height < 1 || !Number.isInteger(width) || !Number.isInteger(height)) {
    throw new RangeError(`Invalid grid dimensions: ${width}x${height}`);
  }
  if (provider.readyPromise) {
    await provider.readyPromise;
  }
  const maxLevel = typeof provider.maximumLevel === "number" && Number.isFinite(provider.maximumLevel) ? provider.maximumLevel : void 0;
  const ceiling = maxLevel !== void 0 && options.maxZoom !== void 0 ? Math.min(maxLevel, Math.floor(options.maxZoom)) : options.maxZoom !== void 0 ? Math.floor(options.maxZoom) : maxLevel;
  const requestedLevel = options.level ?? ceiling ?? 14;
  const level = Math.max(
    0,
    ceiling !== void 0 ? Math.min(ceiling, Math.floor(requestedLevel)) : Math.floor(requestedLevel)
  );
  const grid = tileGridBounds(provider.tilingScheme, level, "geographic");
  const numX = grid.maxX + 1;
  const numY = grid.maxY + 1;
  const cellRequests = [];
  const seen = /* @__PURE__ */ new Set();
  const uniqueCoords = [];
  for (let row = 0; row < height; row++) {
    const lat = height === 1 ? (north + south) * 0.5 : north - row / (height - 1) * (north - south);
    const vGlobal = (90 - lat) / 180;
    const fy = Math.max(0, Math.min(numY - 1e-9, vGlobal * numY));
    const ty = Math.floor(fy);
    const vNorth = fy - ty;
    for (let col = 0; col < width; col++) {
      const lon = width === 1 ? (west + east) * 0.5 : west + col / (width - 1) * (east - west);
      const uGlobal = (lon + 180) / 360;
      const fx = Math.max(0, Math.min(numX - 1e-9, uGlobal * numX));
      const tx = Math.floor(fx);
      const u = fx - tx;
      cellRequests.push({ idx: row * width + col, tx, ty, u, vNorth, lon, lat });
      const key = `${tx}/${ty}`;
      if (!seen.has(key)) {
        seen.add(key);
        uniqueCoords.push({ key, tx, ty });
      }
    }
  }
  return { level, cellRequests, uniqueCoords };
}
async function estimateElevationGridTiles(options) {
  const { level, uniqueCoords } = await prepareGridPlan(options);
  return {
    level,
    tileCount: uniqueCoords.length,
    tiles: uniqueCoords.map((c) => ({ x: c.tx, y: c.ty, level }))
  };
}
async function sampleElevationGrid(options) {
  const { provider, west, south, east, north, width, height } = options;
  const { level, cellRequests, uniqueCoords } = await prepareGridPlan(options);
  const tileCache = /* @__PURE__ */ new Map();
  const getTile = (tx, ty) => {
    const key = `${level}/${tx}/${ty}`;
    let p = tileCache.get(key);
    if (!p) {
      if (typeof provider.getTileDataAvailable === "function" && !provider.getTileDataAvailable(tx, ty, level)) {
        p = Promise.resolve(null);
      } else {
        p = provider.requestTileGeometry(tx, ty, level).then(extractTileData).catch(() => null);
      }
      tileCache.set(key, p);
    }
    return p;
  };
  const uniqueTiles = /* @__PURE__ */ new Map();
  const totalTiles = uniqueCoords.length;
  const concurrency = Math.max(1, Math.floor(options.concurrency ?? 6));
  let nextIdx = 0;
  let loadedTiles = 0;
  const worker = async () => {
    while (nextIdx < totalTiles) {
      const item = uniqueCoords[nextIdx++];
      uniqueTiles.set(item.key, await getTile(item.tx, item.ty));
      loadedTiles++;
      options.onProgress?.(loadedTiles, totalTiles);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(concurrency, totalTiles) }, () => worker())
  );
  const heights = new Float32Array(width * height);
  let minHeight = Number.POSITIVE_INFINITY;
  let maxHeight = Number.NEGATIVE_INFINITY;
  for (const c of cellRequests) {
    const tile = uniqueTiles.get(`${c.tx}/${c.ty}`);
    if (!tile) {
      heights[c.idx] = Number.NaN;
      continue;
    }
    const rawH = tile.kind === "quantized-mesh" ? sampleQuantizedMeshAtUv(tile, c.u, 1 - c.vNorth) : sampleHeightmapAtUv(tile, c.u, c.vNorth);
    const geoid = options.geoidOffsetMeters;
    const h = Number.isFinite(rawH) && geoid !== void 0 ? rawH + (typeof geoid === "function" ? geoid(c.lon, c.lat) : geoid) : rawH;
    heights[c.idx] = h;
    if (Number.isFinite(h)) {
      if (h < minHeight) minHeight = h;
      if (h > maxHeight) maxHeight = h;
    }
  }
  return {
    heights,
    width,
    height,
    west,
    south,
    east,
    north,
    level,
    minHeight: Number.isFinite(minHeight) ? minHeight : 0,
    maxHeight: Number.isFinite(maxHeight) ? maxHeight : 0
  };
}

// src/cesium/offline-viewer.ts
function createOfflineViewer(options) {
  const Cesium = options.cesium;
  if (!Cesium) {
    throw new Error("createOfflineViewer requires a Cesium namespace/object (`options.cesium`).");
  }
  if (Cesium.Ion && "defaultAccessToken" in Cesium.Ion) {
    Cesium.Ion.defaultAccessToken = "";
  }
  const baseLayer = options.imageryProvider ? Cesium.ImageryLayer ? new Cesium.ImageryLayer(options.imageryProvider) : options.imageryProvider : false;
  const terrainProvider = options.terrainProvider ?? new Cesium.EllipsoidTerrainProvider();
  const viewer = new Cesium.Viewer(options.container, {
    animation: false,
    timeline: false,
    baseLayerPicker: false,
    geocoder: false,
    homeButton: false,
    sceneModePicker: false,
    navigationHelpButton: false,
    infoBox: false,
    selectionIndicator: false,
    shouldAnimate: false,
    // Critical: disable default ion-backed imagery/terrain selection.
    baseLayer,
    terrainProvider,
    // Avoid runtime queries to ion services.
    requestRenderMode: true,
    maximumRenderTimeChange: Infinity,
    ...options.viewerOptions ?? {}
  });
  if (options.showCreditDisplay === false && viewer.creditDisplay?.container) {
    viewer.creditDisplay.container.style.display = "none";
  }
  return viewer;
}

export {
  tileGridBounds,
  neighborTileCoords,
  PanDirectionTracker,
  directionalNeighborCoords,
  scheduleTilePrefetch,
  estimateElevationGridTiles,
  sampleElevationGrid,
  createOfflineViewer
};
//# sourceMappingURL=chunk-LFRHIW3Y.js.map