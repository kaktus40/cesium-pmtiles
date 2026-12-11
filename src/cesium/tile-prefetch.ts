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
  scheme: any,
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
