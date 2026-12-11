/**
 * @module cesium/tile-prefetch
 *
 * Purpose:
 *   Shared neighbour-prefetch helpers for the direct Cesium providers
 *   (PMTiles imagery/terrain, COG imagery/terrain). When a provider's
 *   `prefetchNeighbors` option is enabled, serving one tile also warms
 *   the caches for its four orthogonal neighbours at the same zoom
 *   level, so an imminent pan lands on already-decoded tiles.
 *
 * Data flow:
 *   provider serves tile (x, y, level)
 *     -> `neighborTileCoords` lists in-bounds N/S/E/W neighbours
 *     -> `scheduleTilePrefetch` fires the provider's own (cached) loader
 *        for each neighbour without awaiting it; failures are swallowed
 *        because a prefetch miss only costs the later real request.
 *
 * Key design decisions / invariants:
 *   - Prefetch is strictly opt-in (default off in every provider): it
 *     trades up to 4 extra tile decodes per served tile for pan latency.
 *     On metered/slow links the wasted bandwidth normally outweighs the
 *     gain, hence the default.
 *   - Diagonal neighbours are deliberately skipped: pans are usually
 *     axis-aligned, and 8 neighbours would double the speculative cost.
 *   - Only same-level neighbours are prefetched (zoom changes pick
 *     different COG overviews / PMTiles leaves, so cross-level hits are
 *     unlikely); level bounds are the provider's own min/max levels.
 *   - Scheduling uses a microtask so the tile Cesium is waiting for is
 *     never delayed by speculative work.
 *
 * Pan-direction prediction (opt-in beyond the neighbour set):
 *   - `PanDirectionTracker` observes the sequence of genuinely served
 *     tiles and smooths their per-step delta into a dominant unit-step
 *     vector (tiles per request). A level change resets it: deltas
 *     across zoom levels are meaningless because tile indices rescale.
 *   - `directionalNeighborCoords` keeps the plain neighbour set but
 *     orders it so the predicted next tile (one step along the pan
 *     vector) is warmed first, followed by the tile two steps ahead
 *     (the likely next viewport centre), then the remaining
 *     neighbours. The cost is at most one extra speculative tile,
 *     and only while the user is actually moving.
 *   - Vectors are expressed in tile-index space (`dx` = column delta,
 *     `dy` = row delta, following the provider's own Y convention), so
 *     the heuristic is scheme-agnostic (XYZ, TMS, Geographic).
 */

/** One tile coordinate in a provider's request space (level = zoom). */
export interface TileCoord {
  /** Tile column index at `level`. */
  x: number;
  /** Tile row index at `level` (provider's own Y convention). */
  y: number;
  /** Zoom level. */
  level: number;
}

/**
 * Structural minimum of a Cesium tiling scheme for grid-bounds purposes:
 * only the tile-count accessors are consulted, and both Y spellings are
 * accepted because Cesium versions differ (`getNumberOfYTilesAtLevel` vs
 * the older `getNumberOfYtilesAtLevel`). Real Cesium schemes
 * (`WebMercatorTilingScheme`, `GeographicTilingScheme`) satisfy this
 * structurally; all members are optional so `undefined` schemes and
 * partial test fakes are accepted too.
 */
export interface TileGridSchemeLike {
  /** Number of tile columns at `level` (zoom level, ≥ 0). */
  getNumberOfXTilesAtLevel?: (level: number) => number;
  /** Number of tile rows at `level` (current Cesium spelling). */
  getNumberOfYTilesAtLevel?: (level: number) => number;
  /** Number of tile rows at `level` (legacy Cesium spelling). */
  getNumberOfYtilesAtLevel?: (level: number) => number;
}

/** Inclusive min/max tile indices at one zoom level. */
export interface TileGridBounds {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

/**
 * Resolve the inclusive tile-index bounds at `level` for a tiling scheme.
 *
 * Prefers the scheme's own `getNumberOfXTilesAtLevel` /
 * `getNumberOfYTilesAtLevel` (Cesium spells the Y method both ways
 * across versions), then falls back to closed-form counts: WebMercator
 * has `2^level` tiles per axis, Geographic has `2^(level+1)` columns
 * and `2^level` rows (level 0 is the 2×1 half-turn split).
 *
 * @param scheme — Cesium tiling scheme (or `undefined`).
 * @param level — zoom level (unit: tile pyramid level, ≥ 0).
 * @param fallback — scheme family used when the scheme reports nothing.
 * @returns inclusive bounds; `maxX`/`maxY` are the largest valid indices.
 */
export function tileGridBounds(
  scheme: TileGridSchemeLike | undefined,
  level: number,
  fallback: 'web-mercator' | 'geographic',
): TileGridBounds {
  const numX =
    typeof scheme?.getNumberOfXTilesAtLevel === 'function'
      ? scheme.getNumberOfXTilesAtLevel(level)
      : undefined;
  const numY =
    typeof scheme?.getNumberOfYTilesAtLevel === 'function'
      ? scheme.getNumberOfYTilesAtLevel(level)
      : typeof scheme?.getNumberOfYtilesAtLevel === 'function'
        ? scheme.getNumberOfYtilesAtLevel(level)
        : undefined;
  const fallbackX = fallback === 'geographic' ? 2 ** (level + 1) : 2 ** level;
  const fallbackY = 2 ** level;
  const countX = numX !== undefined && Number.isFinite(numX) && numX > 0 ? numX : fallbackX;
  const countY = numY !== undefined && Number.isFinite(numY) && numY > 0 ? numY : fallbackY;
  return { minX: 0, maxX: countX - 1, minY: 0, maxY: countY - 1 };
}

/**
 * The four orthogonal neighbours of `(x, y, level)` inside `bounds`.
 * Out-of-grid neighbours (world edges) are dropped.
 */
export function neighborTileCoords(
  x: number,
  y: number,
  level: number,
  bounds: TileGridBounds,
): TileCoord[] {
  const candidates: TileCoord[] = [
    { x: x - 1, y, level },
    { x: x + 1, y, level },
    { x, y: y - 1, level },
    { x, y: y + 1, level },
  ];
  return candidates.filter(
    (c) => c.x >= bounds.minX && c.x <= bounds.maxX && c.y >= bounds.minY && c.y <= bounds.maxY,
  );
}

/**
 * Dominant pan direction as a unit step in tile-index space.
 * `dx` is the column delta per served tile, `dy` the row delta
 * (following the provider's Y convention: `dy > 0` means increasing
 * row index). Both zero means "no reliable direction yet".
 */
export interface PanVector {
  dx: number;
  dy: number;
}

/** Smoothing weight of the newest step in [`PanDirectionTracker`]. */
const PAN_SMOOTHING = 0.5;

/** Minimum smoothed speed (tiles per served tile) that counts as a pan. */
const PAN_THRESHOLD = 0.5;

/**
 * Tracks the pan direction from the sequence of genuinely served
 * tiles so neighbour prefetch can favour the movement direction.
 *
 * Each `observe` call folds the step from the previously observed
 * tile into an exponentially-smoothed velocity (`0.5 * old + 0.5 *
 * step`), which reacts to a single one-tile step yet ignores
 * jitter (alternating ±1 steps cancel out). Observing a different
 * zoom level resets the velocity — tile indices rescale across
 * levels, so cross-level deltas would be nonsense.
 *
 * @example
 * ```ts
 * const tracker = new PanDirectionTracker();
 * tracker.observe(10, 10, 5);
 * tracker.observe(11, 10, 5); // stepped east
 * tracker.direction(); // { dx: 1, dy: 0 }
 * ```
 */
export class PanDirectionTracker {
  private _lastX = 0;
  private _lastY = 0;
  private _lastLevel = -1;
  private _vx = 0;
  private _vy = 0;

  /**
   * Record a genuinely served tile. Call once per served (non-prefetch)
   * tile, at the moment its neighbourhood is about to be prefetched.
   *
   * @param x — tile column index at `level`.
   * @param y — tile row index at `level` (provider's Y convention).
   * @param level — zoom level (unit: tile pyramid level, ≥ 0).
   */
  observe(x: number, y: number, level: number): void {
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
  direction(): PanVector {
    const ax = Math.abs(this._vx);
    const ay = Math.abs(this._vy);
    if (ax >= ay && ax >= PAN_THRESHOLD) return { dx: this._vx > 0 ? 1 : -1, dy: 0 };
    if (ay > ax && ay >= PAN_THRESHOLD) return { dx: 0, dy: this._vy > 0 ? 1 : -1 };
    return { dx: 0, dy: 0 };
  }

  /** Forget the observed position and velocity (e.g. dataset switch). */
  reset(): void {
    this._lastLevel = -1;
    this._vx = 0;
    this._vy = 0;
  }
}

/**
 * Neighbours of `(x, y, level)` ordered by pan prediction.
 *
 * With a zero `pan` vector this is exactly
 * [`neighborTileCoords`] (W/E/N/S order). With a direction, the
 * neighbour one step along the vector comes first (the most likely
 * next tile), then the tile two steps ahead (the likely next
 * viewport centre), then the remaining neighbours in their usual
 * order. The one-step neighbour is never duplicated, and anything
 * outside `bounds` is dropped — at a world edge the result degrades
 * to the plain neighbour set.
 *
 * @param x — tile column index at `level`.
 * @param y — tile row index at `level` (provider's Y convention).
 * @param level — zoom level.
 * @param bounds — inclusive tile-index bounds at `level`.
 * @param pan — dominant pan direction from [`PanDirectionTracker.direction`].
 * @returns in-bounds neighbours, prediction-first.
 */
export function directionalNeighborCoords(
  x: number,
  y: number,
  level: number,
  bounds: TileGridBounds,
  pan: PanVector,
): TileCoord[] {
  const base = neighborTileCoords(x, y, level, bounds);
  if (pan.dx === 0 && pan.dy === 0) return base;
  const inBounds = (cx: number, cy: number): boolean =>
    cx >= bounds.minX && cx <= bounds.maxX && cy >= bounds.minY && cy <= bounds.maxY;
  const oneStep = { x: x + pan.dx, y: y + pan.dy, level };
  const twoSteps = { x: x + 2 * pan.dx, y: y + 2 * pan.dy, level };
  const ordered: TileCoord[] = [];
  if (inBounds(oneStep.x, oneStep.y)) ordered.push(oneStep);
  if (inBounds(twoSteps.x, twoSteps.y)) ordered.push(twoSteps);
  for (const c of base) {
    if (c.x === oneStep.x && c.y === oneStep.y) continue;
    ordered.push(c);
  }
  return ordered;
}

/**
 * Fire-and-forget prefetch: run `load` for every coordinate on a
 * microtask, swallowing all failures (the real request, if it ever
 * comes, retries through the same cache). Never throws, never delays
 * the tile that triggered it.
 *
 * @param coords — neighbour tiles to warm.
 * @param load — provider loader (should go through its caches).
 */
export function scheduleTilePrefetch(
  coords: TileCoord[],
  load: (x: number, y: number, level: number) => Promise<unknown>,
): void {
  if (coords.length === 0) return;
  const run = (): void => {
    for (const c of coords) {
      void Promise.resolve()
        .then(() => load(c.x, c.y, c.level))
        .catch(() => {
          // Speculative by design: a failed prefetch is invisible; the
          // genuine Cesium request will retry and surface real errors.
        });
    }
  };
  if (typeof queueMicrotask === 'function') {
    queueMicrotask(run);
  } else {
    void Promise.resolve().then(run);
  }
}
