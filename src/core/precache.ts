/**
 * Offline bounds precaching helper for PMTiles archives (`ShardedPMTilesSource`).
 *
 * Role in the data flow: given a geographic bounding box `(west, south, east,
 * north)` in degrees and a zoom range `[minZoom, maxZoom]`, enumerates every
 * intersecting tile coordinate in either Web Mercator (`2^z × 2^z`) or
 * Geographic (`2^(z+1) × 2^z`) tiling and fetches them through
 * `source.getTile(z, x, y, 'xyz')` with bounded concurrency so `OpfsRangeCache`
 * (or any configured persistent cache) warms before going offline.
 *
 * Design invariants:
 * - Zero CesiumJS or DOM dependencies so it runs in browsers, workers, and Node.
 * - Missing (`null`) tiles are counted in `tilesMissing` without throwing.
 * - Supports cancellation via `AbortSignal` without rejecting.
 */
import type { ShardedPMTilesSource } from './sharded-source';

/** Tiling grid layout used when enumerating tiles over a bounding box. */
export type PrecacheTilingScheme = 'web-mercator' | 'geographic';

/** Options for {@link precacheBounds}. */
export interface PrecacheBoundsOptions {
  /** Target PMTiles source (typically configured with `persistentCache: true`). */
  source: ShardedPMTilesSource;
  /** Western bound in degrees (`[-180, 180]`). */
  west: number;
  /** Southern bound in degrees (`[-90, 90]`). */
  south: number;
  /** Eastern bound in degrees (`[-180, 180]`). */
  east: number;
  /** Northern bound in degrees (`[-90, 90]`). */
  north: number;
  /** Inclusive minimum zoom level (`>= 0`). */
  minZoom: number;
  /** Inclusive maximum zoom level (`>= minZoom`). */
  maxZoom: number;
  /** Tiling scheme (`'web-mercator'` default, or `'geographic'` for quantized-mesh terrain). */
  tilingScheme?: PrecacheTilingScheme;
  /** Maximum concurrent tile fetches (default: `4`). */
  concurrency?: number;
  /** Progress callback invoked after each tile completes. */
  onProgress?: (done: number, total: number) => void;
  /** Optional abort signal to cancel remaining fetches cleanly. */
  signal?: AbortSignal;
}

/** Summary returned by {@link precacheBounds}. */
export interface PrecacheBoundsResult {
  /** Total tile coordinates checked (until completion or abort). */
  tilesChecked: number;
  /** Tiles that returned non-null payloads and are now cached. */
  tilesCached: number;
  /** Tiles that returned `null` (absent in archive). */
  tilesMissing: number;
  /** `true` when aborted via `AbortSignal`. */
  aborted: boolean;
}

const MAX_MERCATOR_LAT = 85.0511287798066;

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function lonLatToTileXY(
  lonDeg: number,
  latDeg: number,
  level: number,
  scheme: PrecacheTilingScheme,
): { x: number; y: number } {
  const nx = scheme === 'geographic' ? 2 ** (level + 1) : 2 ** level;
  const ny = 2 ** level;
  const lon = clamp(lonDeg, -180, 180 - 1e-12);
  const x = clamp(Math.floor(((lon + 180) / 360) * nx), 0, nx - 1);

  if (scheme === 'geographic') {
    const lat = clamp(latDeg, -90 + 1e-12, 90);
    const y = clamp(Math.floor(((90 - lat) / 180) * ny), 0, ny - 1);
    return { x, y };
  }

  const lat = clamp(latDeg, -MAX_MERCATOR_LAT, MAX_MERCATOR_LAT);
  const sinLat = Math.sin((lat * Math.PI) / 180);
  const mercY = 0.5 - Math.log((1 + sinLat) / (1 - sinLat)) / (4 * Math.PI);
  const y = clamp(Math.floor(mercY * ny), 0, ny - 1);
  return { x, y };
}

/**
 * Pre-fetch all PMTiles tiles intersecting a geographic bounding box over
 * `[minZoom, maxZoom]` into the source's persistent/in-memory cache.
 */
export async function precacheBounds(
  options: PrecacheBoundsOptions,
): Promise<PrecacheBoundsResult> {
  const scheme: PrecacheTilingScheme = options.tilingScheme ?? 'web-mercator';
  const minZoom = Math.max(0, Math.floor(options.minZoom));
  const maxZoom = Math.max(minZoom, Math.floor(options.maxZoom));
  const concurrency = Math.max(1, Math.floor(options.concurrency ?? 4));
  const west = Math.min(options.west, options.east);
  const east = Math.max(options.west, options.east);
  const south = Math.min(options.south, options.north);
  const north = Math.max(options.south, options.north);

  const coords: Array<{ z: number; x: number; y: number }> = [];
  for (let z = minZoom; z <= maxZoom; z++) {
    const nw = lonLatToTileXY(west, north, z, scheme);
    const se = lonLatToTileXY(east, south, z, scheme);
    const minX = Math.min(nw.x, se.x);
    const maxX = Math.max(nw.x, se.x);
    const minY = Math.min(nw.y, se.y);
    const maxY = Math.max(nw.y, se.y);
    for (let y = minY; y <= maxY; y++) {
      for (let x = minX; x <= maxX; x++) {
        coords.push({ z, x, y });
      }
    }
  }

  await options.source.init();

  let cursor = 0;
  let tilesChecked = 0;
  let tilesCached = 0;
  let tilesMissing = 0;
  const total = coords.length;

  const worker = async (): Promise<void> => {
    while (true) {
      if (options.signal?.aborted) return;
      const idx = cursor++;
      if (idx >= total) return;
      const c = coords[idx]!;
      const tile = await options.source.getTile(c.z, c.x, c.y, 'xyz');
      tilesChecked++;
      if (tile) tilesCached++;
      else tilesMissing++;
      options.onProgress?.(tilesChecked, total);
    }
  };

  const workers = Array.from({ length: Math.min(concurrency, total) }, () => worker());
  await Promise.all(workers);

  return {
    tilesChecked,
    tilesCached,
    tilesMissing,
    aborted: Boolean(options.signal?.aborted),
  };
}
