export { B as BuildingHoverState, a as BuildingStyleShaderOptions, b as BuildingStyleShaderResult, D as DecodeQuantizedMeshOptions, c as DecodedQuantizedMesh, M as MvtLayerStyle, P as PMTilesImageryProvider, d as PMTilesImageryProviderOptions, e as PMTilesRegistry, f as PMTilesRegistryEntry, g as PMTilesTerrainProvider, h as PMTilesTerrainProviderOptions, i as PMTilesVectorImageryProvider, j as PMTilesVectorImageryProviderOptions, Q as QUANTIZED_MESH_WATER_MASK_FULL_LENGTH, k as QuantizedMeshExtensionId, l as QuantizedMeshExtensionRequest, V as VectorCanvasLike, m as createBuildingStyleShader, n as decodeOctEncodedNormals, o as decodeQuantizedMesh, p as fetchPMTilesResourceBytes, q as installPMTilesResourceHook, r as quantizedMeshAcceptHeader } from './building-style-EGZ3JbXk.js';
export { C as CreateOfflineViewerOptions, E as ElevationGridEstimate, a as ElevationGridOptions, b as ElevationGridResult, c as ElevationSampleProvider, O as OfflineImageryProviderLike, d as OfflineTerrainProviderLike, P as PanDirectionTracker, e as PanVector, T as TileCoord, f as TileGridBounds, g as TileGridSchemeLike, h as createOfflineViewer, i as directionalNeighborCoords, j as estimateElevationGridTiles, n as neighborTileCoords, s as sampleElevationGrid, k as scheduleTilePrefetch, t as tileGridBounds } from './tile-prefetch-DAIXcmcG.js';
import { DatasetConfig, YScheme, OpfsRangeCacheOptions, PersistentRangeCache } from './core/index.js';
import 'cesium';
import './terrain-rgb-CTahzx-C.js';

/**
 * Dataset configuration registered with the Service Worker router: a
 * normal `DatasetConfig` plus `requestYScheme`, the Y convention of the
 * Cesium requests arriving at the worker (defaults: TMS for terrain,
 * XYZ otherwise).
 */
interface SwDatasetConfig extends DatasetConfig {
    /** Y-axis convention of incoming CesiumJS requests (defaults to 'tms' for terrain, 'xyz' otherwise). */
    requestYScheme?: YScheme;
}
/**
 * Options for `PMTilesSwRouter`: the intercepted URL `prefix` (default
 * `/__pmtiles__/`), the initial alias-to-dataset map, and an optional
 * custom `fetch` implementation (used in tests).
 */
interface PMTilesSwOptions {
    prefix?: string;
    datasets?: Record<string, SwDatasetConfig>;
    fetchImpl?: typeof fetch;
    /**
     * Maximum decompressed terrain/GLB tile bodies kept in the router
     * cache (default: 128; `0` disables). Keyed by dataset alias and tile
     * coordinates; concurrent duplicates coalesce, failures self-evict.
     */
    decompressedTileCacheSize?: number;
    /**
     * @deprecated Superseded by `fullResponseCacheSize`: metadata
     * responses are cached as complete responses per alias+resource.
     * Accepted for backward compatibility; setting it has no effect.
     */
    metadataCacheSize?: number;
    /**
     * Maximum complete HTTP responses kept in the router cache
     * (default: 128; `0` disables). Keyed by dataset alias and resource
     * path; avoids re-fetching, re-decompressing, and re-serialising on
     * repeated Cesium requests for the same tile or metadata resource.
     * Re-registering a dataset drops its entries.
     */
    fullResponseCacheSize?: number;
    /**
     * Maximum tile/metadata productions running concurrently inside the
     * router (default: 16; `0` disables the queue — unlimited, arrival
     * order). Excess requests wait in a priority queue (see
     * {@link classifySwRequestPriority}): metadata first, then coarse
     * tiles before deep ones, FIFO within a class. Cesium's page-side
     * `RequestScheduler` already caps in-flight requests per server, so
     * in practice the queue only reorders bursts (tileset traversal +
     * terrain + imagery combined); it exists so a metadata or parent
     * tile submitted after a burst of deep tiles is not stuck behind
     * all of them. Trade-off: queued requests wait for a slot, so on
     * very slow links a burst can take longer wall-clock to drain —
     * set `0` to restore pure arrival-order behaviour.
     */
    maxConcurrentRequests?: number;
    /** Default OPFS persistent byte-range cache applied to datasets unless overridden per-dataset. */
    persistentCache?: boolean | OpfsRangeCacheOptions | PersistentRangeCache;
}
/**
 * Priority class of one router request, used by the production queue
 * (see `maxConcurrentRequests`). Lower `tier` runs first; within a
 * tier, lower `level` (coarser zoom) runs first, then FIFO.
 */
interface SwRequestPriority {
    /** 0 = metadata/subtileset (blocking), 1 = terrain/GLB tiles, 2 = imagery/vector tiles. */
    tier: number;
    /** Tile zoom level for tile paths; 0 for metadata. */
    level: number;
}
/**
 * Classify a resource path (`layer.json`, `sub/a.json`, `2/1/1.webp`, …)
 * into its {@link SwRequestPriority}. Pure and exported for tests and
 * diagnostics; the router calls it for every queued production.
 */
declare function classifySwRequestPriority(resourcePath: string): SwRequestPriority;
/**
 * Service Worker-side router for PMTiles datasets (integration Mode A).
 *
 * Register one dataset per alias, then call `handleRequest(request)` for
 * every intercepted fetch: tile requests `{z}/{x}/{y}.<ext>` and metadata
 * resources are answered from the shards with the right content types,
 * while non-matching requests return `null` for the worker to pass
 * through to the network.
 */
declare class PMTilesSwRouter {
    private prefix;
    private readonly sources;
    private readonly fetchImpl?;
    /** Decompressed terrain/GLB bodies by `${alias}:${z}/${x}/${y}.${ext}`. */
    private readonly decompressedCache;
    /** Complete HTTP responses by `${alias}:${resourcePath}` (body + content type + etag). */
    private readonly fullResponseCache;
    /** Concurrency cap for productions (`0` = unlimited); see `maxConcurrentRequests`. */
    private readonly maxConcurrentRequests;
    /** Productions currently running (never exceeds the cap when capped). */
    private activeProductions;
    /** Waiting productions, kept sorted by (tier, level, arrival). */
    private readonly productionQueue;
    /** Monotonic arrival counter making the queue tie-break stable (FIFO). */
    private productionSeq;
    private readonly defaultPersistentCache?;
    constructor(options?: PMTilesSwOptions);
    setPrefix(prefix: string): void;
    getPrefix(): string;
    isConfigured(): boolean;
    registerDatasets(datasets: Record<string, SwDatasetConfig>): void;
    matches(url: string): boolean;
    /**
     * Run one response production through the priority/concurrency queue
     * (prop. 11): with the cap reached, the task waits until a slot frees,
     * ordered by {@link classifySwRequestPriority} (metadata and coarse
     * tiles jump ahead of queued deep tiles; FIFO within a class). With
     * `maxConcurrentRequests: 0` the task runs immediately. Concurrent
     * duplicates never reach here twice — the full-response cache above
     * coalesces them onto one producer promise.
     */
    private scheduleProduction;
    /** Execute a production now, freeing its slot (and draining the queue) on settle. */
    private runProduction;
    /** Start queued productions (in priority order) while slots are free. */
    private drainProductionQueue;
    handleRequest(request: Request): Promise<Response>;
    /**
     * Produce the full response body for one `${alias}:${resourcePath}`
     * request: tile, subtileset, or metadata resource. Used by
     * `fullResponseCache` so repeated Cesium requests skip the archive
     * lookup, decompression, and serialisation entirely.
     */
    private produceFullResponse;
}

export { PMTilesSwRouter, classifySwRequestPriority };
export type { PMTilesSwOptions, SwDatasetConfig, SwRequestPriority };
