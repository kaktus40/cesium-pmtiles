import { e as PMTilesRegistry, g as PMTilesTerrainProvider } from '../building-style-DZo1NGmm.js';
export { B as BuildingHoverState, a as BuildingStyleShaderOptions, b as BuildingStyleShaderResult, D as DecodeQuantizedMeshOptions, c as DecodedQuantizedMesh, M as MvtLayerStyle, P as PMTilesImageryProvider, d as PMTilesImageryProviderOptions, f as PMTilesRegistryEntry, h as PMTilesTerrainProviderOptions, i as PMTilesVectorImageryProvider, j as PMTilesVectorImageryProviderOptions, Q as QUANTIZED_MESH_WATER_MASK_FULL_LENGTH, k as QuantizedMeshExtensionId, l as QuantizedMeshExtensionRequest, V as VectorCanvasLike, m as createBuildingStyleShader, n as decodeOctEncodedNormals, o as decodeQuantizedMesh, p as fetchPMTilesResourceBytes, q as installPMTilesResourceHook, r as quantizedMeshAcceptHeader } from '../building-style-DZo1NGmm.js';
import { a as ElevationGridOptions, b as ElevationGridResult } from '../tile-prefetch-PWhVT9vt.js';
export { C as CreateOfflineViewerOptions, E as ElevationGridEstimate, c as ElevationSampleProvider, O as OfflineImageryProviderLike, d as OfflineTerrainProviderLike, P as PanDirectionTracker, e as PanVector, T as TileCoord, f as TileGridBounds, g as TileGridSchemeLike, h as createOfflineViewer, i as directionalNeighborCoords, j as estimateElevationGridTiles, n as neighborTileCoords, s as sampleElevationGrid, k as scheduleTilePrefetch, t as tileGridBounds } from '../tile-prefetch-PWhVT9vt.js';
import * as cesium from 'cesium';
import { Viewer, GeoJsonDataSource, ImageryLayer, Cesium3DTileset } from 'cesium';
import { FgbHeader } from '../core/index.js';
import { RangeFetcher, YScheme, TileFormat } from '../core/index.js';
export { i as ProviderStatsCollector, j as ProviderStatsReport, k as ProviderStatsSnapshot } from '../range-fetcher-DaCvvuta.js';
import { DemRenderOptions, BandMathOptions } from '../core/index.js';
export { o as CogTileLoader, p as CogTileSampleCache, J as PreparedRasterSource, R as RasterSourceSpec, Q as composeRasterTile, U as computeTileNativeCoords, Z as loadSourceTiles, _ as overlappingTileCoords, $ as prepareRasterSource, a2 as sampleBilinearHeightGrid } from '../cog-worker-CuskMItp.js';
import { TerrainRgbEncoding, ShardedPMTilesSource } from '../core/index.js';
import { CogTerrainProvider } from '../cog.js';
export { CogImageryProvider, CogImageryProviderOptions, CogTerrainProviderOptions, MultiCogImageryProvider, MultiCogImageryProviderOptions, MultiCogMode } from '../cog.js';

/** Options for {@link loadFgbViewport} and {@link createFgbViewportLoader}. */
interface FgbViewportOptions {
    /** Cesium namespace (e.g. `import * as Cesium from 'cesium'`). */
    cesium: typeof cesium;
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
    bounds?: {
        west: number;
        south: number;
        east: number;
        north: number;
    };
    /** Maximum features per viewport query (default: `500`). */
    maxFeatures?: number;
    /** Options forwarded to `GeoJsonDataSource.load(...)` (stroke, fill, clampToGround, etc.). */
    geoJsonOptions?: Record<string, unknown>;
}
/** Result of {@link loadFgbViewport}. */
interface FgbViewportResult {
    dataSource: GeoJsonDataSource;
    featureCount: number;
    header: FgbHeader;
}
/**
 * Query `.fgb` features intersecting the current Cesium camera view (or explicit
 * `bounds`) and load them into a `Cesium.GeoJsonDataSource`.
 */
declare function loadFgbViewport(options: FgbViewportOptions): Promise<FgbViewportResult>;
/**
 * Attach a debounced `camera.moveEnd` listener that keeps a `.fgb`
 * `GeoJsonDataSource` synchronized with the active Cesium viewport.
 */
declare function createFgbViewportLoader(options: FgbViewportOptions & {
    debounceMs?: number;
}): {
    dataSource: GeoJsonDataSource;
    refresh: () => Promise<FgbViewportResult>;
    destroy: () => void;
};

/** Terrain entry in a `layers.json` manifest. */
interface LayersManifestTerrain {
    url: string;
    type?: 'pmtiles' | 'cog';
    encoding?: 'quantized-mesh' | TerrainRgbEncoding;
    yScheme?: YScheme;
    geoidOffsetMeters?: number;
    requestVertexNormals?: boolean;
    requestWaterMask?: boolean;
}
/** Imagery or vector overlay entry in a `layers.json` manifest. */
interface LayersManifestImagery {
    id?: string;
    url: string;
    type?: 'pmtiles' | 'mvt' | 'cog';
    yScheme?: YScheme;
    tileFormat?: TileFormat;
    alpha?: number;
    demRender?: DemRenderOptions;
    bandAUrl?: string;
    bandBUrl?: string;
    bandMath?: BandMathOptions;
}
/** 3D Tiles entry in a `layers.json` manifest (buildings, mesh, lidar, splats). */
interface LayersManifest3dTiles {
    id: string;
    url: string;
    maximumScreenSpaceError?: number;
}
/** Root `layers.json` manifest emitted by `cesium-gpuTiler` / `cesium-export`. */
interface LayersManifest {
    terrain?: LayersManifestTerrain;
    imagery?: LayersManifestImagery[];
    tiles3d?: LayersManifest3dTiles[];
}
/** Options for {@link loadLayersManifest}. */
interface LoadLayersManifestOptions {
    /** Cesium namespace (`import * as Cesium from 'cesium'`). */
    cesium: typeof cesium;
    /** Target Cesium `Viewer`. */
    viewer: Viewer;
    /** Optional shared `RangeFetcher` instance. */
    rangeFetcher?: RangeFetcher;
    /** Enable persistent OPFS byte-range caching on created sources (default: `false`). */
    persistentCache?: boolean;
    /** Custom `fetch` implementation for fetching a `layers.json` URL. */
    fetchImpl?: typeof fetch;
}
/** Loaded scene handles returned by {@link loadLayersManifest}. */
interface LoadedLayersManifest {
    manifest: LayersManifest;
    sources: PMTilesRegistry;
    terrainProvider?: PMTilesTerrainProvider | CogTerrainProvider;
    imageryLayers: ImageryLayer[];
    tilesets: Cesium3DTileset[];
    destroy: () => void;
}
/**
 * Fetch (or accept in-memory) a `cesium-gpuTiler` `layers.json` manifest and
 * mount its terrain, imagery/MVT/COG, and 3D Tiles layers onto `viewer`.
 */
declare function loadLayersManifest(urlOrManifest: string | LayersManifest, options: LoadLayersManifestOptions): Promise<LoadedLayersManifest>;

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

/** Options for {@link sampleSensorClipmapGrid}. */
interface SensorClipmapGridOptions {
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
declare function sampleSensorClipmapGrid(options: SensorClipmapGridOptions): Promise<ElevationGridResult>;
/**
 * Build a `resolveTileBytes(uri)` callback compatible with `cesium-sensors`
 * `Tiles3dWorkerPool` using `fetchPMTilesResourceBytes` (reads directly from
 * `ShardedPMTilesSource` / OPFS cache without XHR).
 */
declare function createTiles3dByteResolver(sourceOrRegistry: ShardedPMTilesSource | PMTilesRegistry, alias?: string): (uri: string) => Promise<ArrayBuffer | null>;
/** Geographic bounds in degrees for {@link query3dTilesInBounds}. */
interface GeoBoundsDeg {
    west: number;
    south: number;
    east: number;
    north: number;
}
/**
 * Traverse a 3D Tiles `tileset.json` (and any intersecting external `*.json`
 * subtilesets) inside a `ShardedPMTilesSource` and return all `.glb`/`.b3dm`/`.cmpt`
 * tile URIs intersecting `bounds` (in degrees), enabling 360° out-of-frustum
 * occlusion in `cesium-sensors`.
 */
declare function query3dTilesInBounds(source: ShardedPMTilesSource, bounds: GeoBoundsDeg, options?: {
    maxTiles?: number;
    prefix?: string;
}): Promise<string[]>;

export { CogTerrainProvider, ElevationGridOptions, ElevationGridResult, PMTilesRegistry, PMTilesTerrainProvider, createFgbViewportLoader, createTiles3dByteResolver, loadFgbViewport, loadLayersManifest, query3dTilesInBounds, sampleSensorClipmapGrid };
export type { FgbViewportOptions, FgbViewportResult, GeoBoundsDeg, LayersManifest, LayersManifest3dTiles, LayersManifestImagery, LayersManifestTerrain, LoadLayersManifestOptions, LoadedLayersManifest, SensorClipmapGridOptions };
