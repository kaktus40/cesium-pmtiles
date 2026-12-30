/**
 * @module cesium/elevation-grid
 *
 * Purpose:
 *   Sample a regular row-major WGS84 elevation grid (`Float32Array` in metres,
 *   north row first) from any `PMTilesTerrainProvider` or `CogTerrainProvider`
 *   without requiring a WebGL globe depth readback.
 *
 * Data flow:
 *   geographic bounding box `(west, south, east, north)` + `(width, height)`
 *     -> map each grid cell to `(x, y, level)` via `provider.tilingScheme`
 *     -> fetch/cache each intersecting tile once via `requestTileGeometry`
 *     -> barycentric triangle interpolation (quantized-mesh) or bilinear
 *        interpolation (heightmap) -> `{ heights, width, height, ... }`.
 *
 * Key design decisions / invariants:
 *   - Zero external dependencies (no dependency on `cesiumjs-open-sensor`);
 *     returns a plain typed-array grid directly compatible with local terrain
 *     clipmaps (e.g. `attachLocalTerrainClipmap`) and line-of-sight tools.
 *   - Reads both real Cesium `QuantizedMeshTerrainData` / `HeightmapTerrainData`
 *     instances and lightweight test mocks.
 */

import type { TilingScheme } from 'cesium';
import { tileGridBounds } from './tile-prefetch';

/** Minimal terrain-provider interface accepted by {@link sampleElevationGrid}. */
export interface ElevationSampleProvider {
  readonly readyPromise?: Promise<boolean>;
  readonly tilingScheme: TilingScheme;
  readonly maximumLevel?: number;
  getTileDataAvailable?(x: number, y: number, level: number): boolean;
  requestTileGeometry(x: number, y: number, level: number): Promise<unknown>;
}

/** Input options for {@link sampleElevationGrid}. */
export interface ElevationGridOptions {
  /** `PMTilesTerrainProvider`, `CogTerrainProvider`, or compatible provider. */
  provider: ElevationSampleProvider;
  /** Western longitude bound in degrees. */
  west: number;
  /** Southern latitude bound in degrees. */
  south: number;
  /** Eastern longitude bound in degrees. */
  east: number;
  /** Northern latitude bound in degrees. */
  north: number;
  /** Output grid width in samples (columns, >= 1). */
  width: number;
  /** Output grid height in samples (rows, >= 1). */
  height: number;
  /** Optional pyramid zoom level (defaults to `provider.maximumLevel`). */
  level?: number;
  /**
   * Optional hard zoom ceiling (e.g. `maxZoom: 11`) so wide RF queries
   * (e.g. 80 km) stay on lightweight intermediate tiles and never read 1 m tiles.
   */
  maxZoom?: number;
  /**
   * Optional vertical datum / geoid undulation offset in metres added to
   * sampled heights (`H_ellipsoidal = H_orthometric + geoidOffsetMeters`).
   */
  geoidOffsetMeters?: number | ((lonDeg: number, latDeg: number) => number);
  /**
   * Maximum number of terrain tiles fetched/decoded concurrently (default: `6`).
   * Keeps memory and main-thread GC bounded on wide RF grids (5–20 km).
   */
  concurrency?: number;
  /** Optional progress callback invoked after each unique terrain tile resolves. */
  onProgress?: (loadedTiles: number, totalTiles: number) => void;
}

/** Tile count estimation returned by {@link estimateElevationGridTiles}. */
export interface ElevationGridEstimate {
  level: number;
  tileCount: number;
  tiles: Array<{ x: number; y: number; level: number }>;
}

/** Row-major elevation grid (north-to-south, west-to-east) in metres. */
export interface ElevationGridResult {
  /** Elevation samples in metres (`NaN` where no tile data exists), length `width * height`. */
  heights: Float32Array;
  width: number;
  height: number;
  west: number;
  south: number;
  east: number;
  north: number;
  level: number;
  minHeight: number;
  maxHeight: number;
}

interface ExtractedQuantizedMesh {
  kind: 'quantized-mesh';
  quantizedVertices: Uint16Array;
  indices: Uint16Array | Uint32Array;
  minimumHeight: number;
  maximumHeight: number;
}

interface ExtractedHeightmap {
  kind: 'heightmap';
  buffer: Float32Array | Int16Array | Uint16Array | Uint8Array;
  width: number;
  height: number;
}

type ExtractedTile = ExtractedQuantizedMesh | ExtractedHeightmap;

function extractTileData(raw: unknown): ExtractedTile | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const opts = (obj.options as Record<string, unknown> | undefined) ?? obj;

  const qv = (opts._quantizedVertices ?? opts.quantizedVertices) as Uint16Array | undefined;
  const idx = (opts._indices ?? opts.indices) as Uint16Array | Uint32Array | undefined;
  const minH = (opts._minimumHeight ?? opts.minimumHeight) as number | undefined;
  const maxH = (opts._maximumHeight ?? opts.maximumHeight) as number | undefined;
  if (qv && idx && typeof minH === 'number' && typeof maxH === 'number') {
    return {
      kind: 'quantized-mesh',
      quantizedVertices: qv,
      indices: idx,
      minimumHeight: minH,
      maximumHeight: maxH,
    };
  }

  const buf = (opts._buffer ?? opts.buffer) as
    | Float32Array
    | Int16Array
    | Uint16Array
    | Uint8Array
    | undefined;
  const w = (opts._width ?? opts.width) as number | undefined;
  const h = (opts._height ?? opts.height) as number | undefined;
  if (buf && typeof w === 'number' && typeof h === 'number' && w > 0 && h > 0) {
    return {
      kind: 'heightmap',
      buffer: buf,
      width: w,
      height: h,
    };
  }

  return null;
}

function sampleQuantizedMeshAtUv(mesh: ExtractedQuantizedMesh, uFrac: number, vFrac: number): number {
  const u = Math.max(0, Math.min(32767, uFrac * 32767));
  const v = Math.max(0, Math.min(32767, vFrac * 32767));
  const vertexCount = mesh.quantizedVertices.length / 3;
  const qv = mesh.quantizedVertices;
  const idx = mesh.indices;

  for (let i = 0; i + 2 < idx.length; i += 3) {
    const i0 = idx[i]!;
    const i1 = idx[i + 1]!;
    const i2 = idx[i + 2]!;
    const x0 = qv[i0]!;
    const y0 = qv[vertexCount + i0]!;
    const x1 = qv[i1]!;
    const y1 = qv[vertexCount + i1]!;
    const x2 = qv[i2]!;
    const y2 = qv[vertexCount + i2]!;

    const denom = (y1 - y2) * (x0 - x2) + (x2 - x1) * (y0 - y2);
    if (denom === 0) continue;
    const w0 = ((y1 - y2) * (u - x2) + (x2 - x1) * (v - y2)) / denom;
    const w1 = ((y2 - y0) * (u - x2) + (x0 - x2) * (v - y2)) / denom;
    const w2 = 1 - w0 - w1;
    if (w0 >= -1e-4 && w1 >= -1e-4 && w2 >= -1e-4) {
      const q0 = qv[2 * vertexCount + i0]!;
      const q1 = qv[2 * vertexCount + i1]!;
      const q2 = qv[2 * vertexCount + i2]!;
      const q = w0 * q0 + w1 * q1 + w2 * q2;
      return mesh.minimumHeight + (q / 32767) * (mesh.maximumHeight - mesh.minimumHeight);
    }
  }
  return Number.NaN;
}

function sampleHeightmapAtUv(hm: ExtractedHeightmap, uFrac: number, vNorthFrac: number): number {
  const gx = Math.max(0, Math.min(hm.width - 1, uFrac * (hm.width - 1)));
  const gy = Math.max(0, Math.min(hm.height - 1, vNorthFrac * (hm.height - 1)));
  const x0 = Math.floor(gx);
  const y0 = Math.floor(gy);
  const x1 = Math.min(hm.width - 1, x0 + 1);
  const y1 = Math.min(hm.height - 1, y0 + 1);
  const fx = gx - x0;
  const fy = gy - y0;

  const h00 = hm.buffer[y0 * hm.width + x0]!;
  const h10 = hm.buffer[y0 * hm.width + x1]!;
  const h01 = hm.buffer[y1 * hm.width + x0]!;
  const h11 = hm.buffer[y1 * hm.width + x1]!;
  return (1 - fy) * ((1 - fx) * h00 + fx * h10) + fy * ((1 - fx) * h01 + fx * h11);
}

interface CellRequest {
  idx: number;
  tx: number;
  ty: number;
  u: number;
  vNorth: number;
  lon: number;
  lat: number;
}

async function prepareGridPlan(options: ElevationGridOptions): Promise<{
  level: number;
  cellRequests: CellRequest[];
  uniqueCoords: Array<{ key: string; tx: number; ty: number }>;
}> {
  const { provider, west, south, east, north, width, height } = options;
  if (width < 1 || height < 1 || !Number.isInteger(width) || !Number.isInteger(height)) {
    throw new RangeError(`Invalid grid dimensions: ${width}x${height}`);
  }
  if (provider.readyPromise) {
    await provider.readyPromise;
  }

  const maxLevel =
    typeof provider.maximumLevel === 'number' && Number.isFinite(provider.maximumLevel)
      ? provider.maximumLevel
      : undefined;
  const ceiling =
    maxLevel !== undefined && options.maxZoom !== undefined
      ? Math.min(maxLevel, Math.floor(options.maxZoom))
      : options.maxZoom !== undefined
        ? Math.floor(options.maxZoom)
        : maxLevel;
  const requestedLevel = options.level ?? ceiling ?? 14;
  const level = Math.max(
    0,
    ceiling !== undefined
      ? Math.min(ceiling, Math.floor(requestedLevel))
      : Math.floor(requestedLevel),
  );
  const grid = tileGridBounds(provider.tilingScheme, level, 'geographic');
  const numX = grid.maxX + 1;
  const numY = grid.maxY + 1;

  const cellRequests: CellRequest[] = [];
  const seen = new Set<string>();
  const uniqueCoords: Array<{ key: string; tx: number; ty: number }> = [];

  for (let row = 0; row < height; row++) {
    const lat =
      height === 1 ? (north + south) * 0.5 : north - (row / (height - 1)) * (north - south);
    const vGlobal = (90 - lat) / 180;
    const fy = Math.max(0, Math.min(numY - 1e-9, vGlobal * numY));
    const ty = Math.floor(fy);
    const vNorth = fy - ty;

    for (let col = 0; col < width; col++) {
      const lon =
        width === 1 ? (west + east) * 0.5 : west + (col / (width - 1)) * (east - west);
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

/**
 * Estimate the unique terrain tiles required for {@link sampleElevationGrid}
 * without performing any network or tile-decoding requests.
 */
export async function estimateElevationGridTiles(
  options: ElevationGridOptions,
): Promise<ElevationGridEstimate> {
  const { level, uniqueCoords } = await prepareGridPlan(options);
  return {
    level,
    tileCount: uniqueCoords.length,
    tiles: uniqueCoords.map((c) => ({ x: c.tx, y: c.ty, level })),
  };
}

/**
 * Sample a regular WGS84 elevation grid from `PMTilesTerrainProvider` or `CogTerrainProvider`.
 *
 * @param options — provider, geographic bounds (degrees), and grid dimensions.
 * @returns row-major `Float32Array` heights in metres (north row first), plus min/max stats.
 */
export async function sampleElevationGrid(
  options: ElevationGridOptions,
): Promise<ElevationGridResult> {
  const { provider, west, south, east, north, width, height } = options;
  const { level, cellRequests, uniqueCoords } = await prepareGridPlan(options);

  const tileCache = new Map<string, Promise<ExtractedTile | null>>();
  const getTile = (tx: number, ty: number): Promise<ExtractedTile | null> => {
    const key = `${level}/${tx}/${ty}`;
    let p = tileCache.get(key);
    if (!p) {
      if (
        typeof provider.getTileDataAvailable === 'function' &&
        !provider.getTileDataAvailable(tx, ty, level)
      ) {
        p = Promise.resolve(null);
      } else {
        p = provider.requestTileGeometry(tx, ty, level).then(extractTileData).catch(() => null);
      }
      tileCache.set(key, p);
    }
    return p;
  };

  const uniqueTiles = new Map<string, ExtractedTile | null>();
  const totalTiles = uniqueCoords.length;
  const concurrency = Math.max(1, Math.floor(options.concurrency ?? 6));
  let nextIdx = 0;
  let loadedTiles = 0;

  const worker = async (): Promise<void> => {
    while (nextIdx < totalTiles) {
      const item = uniqueCoords[nextIdx++]!;
      uniqueTiles.set(item.key, await getTile(item.tx, item.ty));
      loadedTiles++;
      options.onProgress?.(loadedTiles, totalTiles);
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(concurrency, totalTiles) }, () => worker()),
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
    const rawH =
      tile.kind === 'quantized-mesh'
        ? sampleQuantizedMeshAtUv(tile, c.u, 1 - c.vNorth)
        : sampleHeightmapAtUv(tile, c.u, c.vNorth);
    const geoid = options.geoidOffsetMeters;
    const h =
      Number.isFinite(rawH) && geoid !== undefined
        ? rawH + (typeof geoid === 'function' ? geoid(c.lon, c.lat) : geoid)
        : rawH;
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
    maxHeight: Number.isFinite(maxHeight) ? maxHeight : 0,
  };
}
