/**
 * @module cesium/sensor-bridge
 *
 * Purpose:
 *   Zero-boilerplate integration helpers between `cesium-pmtiles` and
 *   `cesiumjs-open-sensor` (`cesium-sensors`):
 *   - `sampleSensorClipmapGrid`: converts a sensor `(lonDeg, latDeg, rangeMeters)`
 *     into a WGS84 bounding box and samples `sampleElevationGrid` for
 *     `SensorManager.attachHeightGrid(grid)`.
 *   - `createTiles3dByteResolver`: wraps `fetchPMTilesResourceBytes` into a
 *     `(uri) => Promise<ArrayBuffer | null>` callback for `Tiles3dWorkerPool`.
 *   - `query3dTilesInBounds`: traverses `tileset.json` and external subtilesets
 *     to list `.glb`/`.b3dm`/`.cmpt` tile URIs intersecting a sensor's bounds
 *     even when those tiles are outside the Cesium camera frustum.
 */
import { ShardedPMTilesSource } from '../core/sharded-source';
import {
  ElevationGridOptions,
  ElevationGridResult,
  sampleElevationGrid,
} from './elevation-grid';
import { fetchPMTilesResourceBytes, PMTilesRegistry } from './resource-hook';

const METERS_PER_DEG_LAT = 111_320;
const RAD_TO_DEG = 180 / Math.PI;

/** Options for {@link sampleSensorClipmapGrid}. */
export interface SensorClipmapGridOptions {
  /** Terrain provider (`PMTilesTerrainProvider`, `CogTerrainProvider`, etc.). */
  provider: ElevationGridOptions['provider'];
  /** Sensor longitude in degrees (`-180..180`). */
  lonDeg: number;
  /** Sensor latitude in degrees (`-90..90`). */
  latDeg: number;
  /** Sensor maximum range / clipmap half-width in metres. */
  rangeMeters: number;
  /** Grid width & height in samples (default: `128`). */
  resolution?: number;
  /** Terrain zoom level passed to `sampleElevationGrid` (default: `14`). */
  level?: number;
  /** Optional hard zoom ceiling forwarded to `sampleElevationGrid`. */
  maxZoom?: number;
  /** Optional vertical geoid offset in metres or `(lonDeg, latDeg) => offsetMeters`. */
  geoidOffsetMeters?: number | ((lonDeg: number, latDeg: number) => number);
  /** Maximum concurrent terrain tile fetches/decodes (default: `6`). */
  concurrency?: number;
  /** Optional progress callback invoked after each unique terrain tile resolves. */
  onProgress?: (loadedTiles: number, totalTiles: number) => void;
}

/**
 * Sample a sensor-centered elevation grid ready for `SensorManager.attachHeightGrid(grid)`.
 */
export async function sampleSensorClipmapGrid(
  options: SensorClipmapGridOptions,
): Promise<ElevationGridResult> {
  const halfLatDeg = options.rangeMeters / METERS_PER_DEG_LAT;
  const cosLat = Math.max(0.05, Math.cos((options.latDeg * Math.PI) / 180));
  const halfLonDeg = options.rangeMeters / (METERS_PER_DEG_LAT * cosLat);
  const size = Math.max(2, Math.floor(options.resolution ?? 128));

  return sampleElevationGrid({
    provider: options.provider,
    west: Math.max(-180, options.lonDeg - halfLonDeg),
    south: Math.max(-90, options.latDeg - halfLatDeg),
    east: Math.min(180, options.lonDeg + halfLonDeg),
    north: Math.min(90, options.latDeg + halfLatDeg),
    width: size,
    height: size,
    level: options.level ?? 14,
    maxZoom: options.maxZoom,
    geoidOffsetMeters: options.geoidOffsetMeters,
    concurrency: options.concurrency,
    onProgress: options.onProgress,
  });
}

/**
 * Build a `resolveTileBytes(uri)` callback compatible with `cesium-sensors`
 * `Tiles3dWorkerPool` using `fetchPMTilesResourceBytes` (reads directly from
 * `ShardedPMTilesSource` / OPFS cache without XHR).
 */
export function createTiles3dByteResolver(
  sourceOrRegistry: ShardedPMTilesSource | PMTilesRegistry,
  alias = 'tiles3d',
): (uri: string) => Promise<ArrayBuffer | null> {
  const registry: PMTilesRegistry =
    sourceOrRegistry instanceof ShardedPMTilesSource
      ? new Map([[alias, sourceOrRegistry]])
      : sourceOrRegistry;

  return (uri: string) => {
    const normalized = uri.startsWith('pmtiles://')
      ? uri
      : `pmtiles://${alias}/${uri.replace(/^\/+/, '')}`;
    return fetchPMTilesResourceBytes(normalized, registry);
  };
}

/** Geographic bounds in degrees for {@link query3dTilesInBounds}. */
export interface GeoBoundsDeg {
  west: number;
  south: number;
  east: number;
  north: number;
}

interface TilesetNode {
  boundingVolume?: { region?: number[] };
  content?: { uri?: string; url?: string };
  contents?: Array<{ uri?: string; url?: string }>;
  children?: TilesetNode[];
}

function regionIntersectsBounds(region: number[] | undefined, bounds: GeoBoundsDeg): boolean {
  if (!Array.isArray(region) || region.length < 4) return true;
  const w = region[0]! * RAD_TO_DEG;
  const s = region[1]! * RAD_TO_DEG;
  const e = region[2]! * RAD_TO_DEG;
  const n = region[3]! * RAD_TO_DEG;
  return e >= bounds.west && w <= bounds.east && n >= bounds.south && s <= bounds.north;
}

function resolveRelativeUri(baseDir: string, uri: string): string {
  const clean = uri.split('?')[0] ?? uri;
  if (clean.startsWith('pmtiles://')) return clean;
  const raw =
    !baseDir || clean.startsWith('/')
      ? clean.replace(/^\/+/, '')
      : `${baseDir.replace(/\/+$/, '')}/${clean.replace(/^\.\//, '')}`;
  const parts: string[] = [];
  for (const seg of raw.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      parts.pop();
    } else {
      parts.push(seg);
    }
  }
  return parts.join('/');
}

/**
 * Traverse a 3D Tiles `tileset.json` (and any intersecting external `*.json`
 * subtilesets) inside a `ShardedPMTilesSource` and return all `.glb`/`.b3dm`/`.cmpt`
 * tile URIs intersecting `bounds` (in degrees), enabling 360° out-of-frustum
 * occlusion in `cesium-sensors`.
 */
export async function query3dTilesInBounds(
  source: ShardedPMTilesSource,
  bounds: GeoBoundsDeg,
  options: { maxTiles?: number; prefix?: string } = {},
): Promise<string[]> {
  await source.init();
  const rootRaw = await source.getMetadataResource('tileset.json');
  if (!rootRaw) return [];
  const rootJson =
    typeof rootRaw === 'string'
      ? (JSON.parse(rootRaw) as { root?: TilesetNode })
      : (rootRaw as { root?: TilesetNode });
  if (!rootJson.root) return [];

  const maxTiles = Math.max(1, options.maxTiles ?? 256);
  const prefix = options.prefix ?? '';
  const results: string[] = [];
  const visitedJson = new Set<string>(['tileset.json']);

  const visitNode = async (node: TilesetNode, baseDir: string): Promise<void> => {
    if (results.length >= maxTiles) return;
    if (!regionIntersectsBounds(node.boundingVolume?.region, bounds)) return;

    const contents: Array<{ uri?: string; url?: string }> = [];
    if (node.content) contents.push(node.content);
    if (Array.isArray(node.contents)) contents.push(...node.contents);

    for (const c of contents) {
      const rawUri = c.uri ?? c.url;
      if (!rawUri) continue;
      const resolved = resolveRelativeUri(baseDir, rawUri);
      if (resolved.endsWith('.json')) {
        if (!visitedJson.has(resolved)) {
          visitedJson.add(resolved);
          const sub = await source.getSubtileset(resolved);
          if (sub && sub.data) {
            const subObj = (
              sub.data instanceof Uint8Array
                ? JSON.parse(new TextDecoder().decode(sub.data))
                : typeof sub.data === 'string'
                  ? JSON.parse(sub.data)
                  : sub.data
            ) as { root?: TilesetNode };
            if (subObj.root) {
              const idx = resolved.lastIndexOf('/');
              const subDir = idx >= 0 ? resolved.slice(0, idx) : '';
              await visitNode(subObj.root, subDir);
            }
          }
        }
      } else {
        results.push(prefix ? `${prefix.replace(/\/+$/, '')}/${resolved}` : resolved);
        if (results.length >= maxTiles) return;
      }
    }

    if (Array.isArray(node.children)) {
      for (const child of node.children) {
        await visitNode(child, baseDir);
        if (results.length >= maxTiles) return;
      }
    }
  };

  await visitNode(rootJson.root, '');
  return results;
}
