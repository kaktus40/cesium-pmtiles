/**
 * @module cesium/fgb-layer
 *
 * Purpose:
 *   CesiumJS viewport adapter for FlatGeobuf (`.fgb`) files streamed via HTTP
 *   `Range` requests (`queryFgbBounds` in `core/fgb-decoder.ts`).
 *
 * Data flow:
 *   Cesium camera rectangle (or explicit bounds)
 *     -> `queryFgbBounds({ url, fetcher, header, west, south, east, north })`
 *     -> `{ type: 'FeatureCollection', features }`
 *     -> `Cesium.GeoJsonDataSource.load(...)`
 *
 * Design invariants:
 *   - Dependency-injects `cesium` so it works with any Cesium build or test fake.
 *   - Caches the parsed `FgbHeader` across viewport pans so only intersecting
 *     R-tree nodes and matching features are fetched on `camera.moveEnd`.
 */
import type { GeoJsonDataSource, Viewer } from 'cesium';
import {
  FgbHeader,
  queryFgbBounds,
  readFgbHeader,
} from '../core/fgb-decoder';
import type { RangeFetcher } from '../core/range-fetcher';

/** Options for {@link loadFgbViewport} and {@link createFgbViewportLoader}. */
export interface FgbViewportOptions {
  /** Cesium namespace (e.g. `import * as Cesium from 'cesium'`). */
  cesium: typeof import('cesium');
  /** Target Cesium `Viewer` instance. */
  viewer: Viewer;
  /** URL of the static `.fgb` file. */
  url: string;
  /** `RangeFetcher` instance (can carry `OpfsRangeCache` and auth options). */
  fetcher: RangeFetcher;
  /** Optional pre-parsed header. */
  header?: FgbHeader;
  /** Optional existing `GeoJsonDataSource` to reuse/update in place. */
  dataSource?: GeoJsonDataSource;
  /** Explicit geographic bounds in degrees (defaults to `camera.computeViewRectangle()`). */
  bounds?: { west: number; south: number; east: number; north: number };
  /** Maximum features per viewport query (default: `500`). */
  maxFeatures?: number;
  /** Options forwarded to `GeoJsonDataSource.load(...)` (stroke, fill, clampToGround, etc.). */
  geoJsonOptions?: Record<string, unknown>;
}

/** Result of {@link loadFgbViewport}. */
export interface FgbViewportResult {
  dataSource: GeoJsonDataSource;
  featureCount: number;
  header: FgbHeader;
}

const RAD_TO_DEG = 180 / Math.PI;

/**
 * Query `.fgb` features intersecting the current Cesium camera view (or explicit
 * `bounds`) and load them into a `Cesium.GeoJsonDataSource`.
 */
export async function loadFgbViewport(options: FgbViewportOptions): Promise<FgbViewportResult> {
  const Cesium = options.cesium;
  const header = options.header ?? (await readFgbHeader(options.url, options.fetcher));

  let bounds = options.bounds;
  if (!bounds) {
    const rect = options.viewer.camera.computeViewRectangle?.();
    bounds = rect
      ? {
          west: rect.west * RAD_TO_DEG,
          south: rect.south * RAD_TO_DEG,
          east: rect.east * RAD_TO_DEG,
          north: rect.north * RAD_TO_DEG,
        }
      : { west: -180, south: -90, east: 180, north: 90 };
  }

  const features = await queryFgbBounds({
    url: options.url,
    fetcher: options.fetcher,
    header,
    west: bounds.west,
    south: bounds.south,
    east: bounds.east,
    north: bounds.north,
    maxFeatures: options.maxFeatures ?? 500,
  });

  const ds = options.dataSource ?? new Cesium.GeoJsonDataSource(header.name ?? options.url);
  await ds.load(
    { type: 'FeatureCollection', features },
    options.geoJsonOptions as Parameters<GeoJsonDataSource['load']>[1],
  );
  if (!options.dataSource && !options.viewer.dataSources.contains(ds)) {
    await options.viewer.dataSources.add(ds);
  }

  return { dataSource: ds, featureCount: features.length, header };
}

/**
 * Attach a debounced `camera.moveEnd` listener that keeps a `.fgb`
 * `GeoJsonDataSource` synchronized with the active Cesium viewport.
 */
export function createFgbViewportLoader(
  options: FgbViewportOptions & { debounceMs?: number },
): {
  dataSource: GeoJsonDataSource;
  refresh: () => Promise<FgbViewportResult>;
  destroy: () => void;
} {
  const ds = options.dataSource ?? new options.cesium.GeoJsonDataSource(options.url);
  if (!options.viewer.dataSources.contains(ds)) {
    void options.viewer.dataSources.add(ds);
  }

  let cachedHeader = options.header;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let destroyed = false;

  const refresh = async (): Promise<FgbViewportResult> => {
    const res = await loadFgbViewport({
      ...options,
      header: cachedHeader,
      dataSource: ds,
    });
    cachedHeader = res.header;
    return res;
  };

  const onMoveEnd = () => {
    if (destroyed) return;
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(() => {
      if (!destroyed) void refresh();
    }, options.debounceMs ?? 250);
  };

  const removeListener = options.viewer.camera.moveEnd.addEventListener(onMoveEnd);

  return {
    dataSource: ds,
    refresh,
    destroy: () => {
      destroyed = true;
      if (timer !== undefined) clearTimeout(timer);
      if (typeof removeListener === 'function') removeListener();
    },
  };
}
