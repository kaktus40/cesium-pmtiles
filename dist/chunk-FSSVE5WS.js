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
  createOfflineViewer
};
//# sourceMappingURL=chunk-FSSVE5WS.js.map