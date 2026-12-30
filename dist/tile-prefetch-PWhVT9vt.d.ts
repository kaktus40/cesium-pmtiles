import * as cesium from 'cesium';
import { TilingScheme, Event, Credit, TerrainData, HeightmapTerrainData, QuantizedMeshTerrainData, Rectangle, ImageryTypes, Viewer } from 'cesium';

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

/** Minimal terrain-provider interface accepted by {@link sampleElevationGrid}. */
interface ElevationSampleProvider {
    readonly readyPromise?: Promise<boolean>;
    readonly tilingScheme: TilingScheme;
    readonly maximumLevel?: number;
    getTileDataAvailable?(x: number, y: number, level: number): boolean;
    requestTileGeometry(x: number, y: number, level: number): Promise<unknown>;
}
/** Input options for {@link sampleElevationGrid}. */
interface ElevationGridOptions {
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
interface ElevationGridEstimate {
    level: number;
    tileCount: number;
    tiles: Array<{
        x: number;
        y: number;
        level: number;
    }>;
}
/** Row-major elevation grid (north-to-south, west-to-east) in metres. */
interface ElevationGridResult {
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
/**
 * Estimate the unique terrain tiles required for {@link sampleElevationGrid}
 * without performing any network or tile-decoding requests.
 */
declare function estimateElevationGridTiles(options: ElevationGridOptions): Promise<ElevationGridEstimate>;
/**
 * Sample a regular WGS84 elevation grid from `PMTilesTerrainProvider` or `CogTerrainProvider`.
 *
 * @param options — provider, geographic bounds (degrees), and grid dimensions.
 * @returns row-major `Float32Array` heights in metres (north row first), plus min/max stats.
 */
declare function sampleElevationGrid(options: ElevationGridOptions): Promise<ElevationGridResult>;

/**
 * Structural terrain-provider contract accepted by
 * {@link createOfflineViewer}. Cesium duck-types terrain providers at
 * runtime, so this describes exactly the members Cesium calls, without
 * inheriting Cesium's `TerrainProvider` base class (whose declared
 * surface includes members these providers intentionally omit). The
 * library's own `PMTilesTerrainProvider` and `CogTerrainProvider`
 * satisfy this shape.
 */
interface OfflineTerrainProviderLike {
    /** Tiling scheme the provider serves (radians-based rectangle + tile counts). */
    readonly tilingScheme: TilingScheme;
    /** Error event raised on tile-load failures. */
    readonly errorEvent: Event;
    /** Optional attribution credit. */
    readonly credit?: Credit | undefined;
    /** Whether the provider can report a water mask. */
    readonly hasWaterMask: boolean;
    /** Whether vertex normals are available for lighting. */
    readonly hasVertexNormals: boolean;
    /** Whether metadata loading finished. */
    readonly ready: boolean;
    /** Resolves `true` once metadata loading finished. */
    readonly readyPromise: Promise<boolean>;
    /** Request one tile's geometry (terrain data or `undefined` for "use parent"). */
    requestTileGeometry(x: number, y: number, level: number): Promise<TerrainData | HeightmapTerrainData | QuantizedMeshTerrainData | undefined> | undefined;
    /** Maximum geometric error allowed at `level` (Cesium zoom levels). */
    getLevelMaximumGeometricError(level: number): number;
    /** Whether tile data exists at `(x, y, level)`; `undefined` = unknown/try anyway. */
    getTileDataAvailable?(x: number, y: number, level: number): boolean | undefined;
}
/**
 * Structural imagery-provider contract accepted by
 * {@link createOfflineViewer} (same duck-typing rationale as
 * {@link OfflineTerrainProviderLike}). The library's own
 * `PMTilesImageryProvider` and `CogImageryProvider` satisfy this shape.
 */
interface OfflineImageryProviderLike {
    /** Coverage rectangle in radians. */
    readonly rectangle: Rectangle;
    /** Served tile width in pixels. */
    readonly tileWidth: number;
    /** Served tile height in pixels. */
    readonly tileHeight: number;
    /** Shallowest zoom level served. */
    readonly minimumLevel: number;
    /** Deepest zoom level served (`undefined` = unbounded). */
    readonly maximumLevel: number | undefined;
    /** Tiling scheme the provider serves. */
    readonly tilingScheme: TilingScheme;
    /** Error event raised on tile-load failures. */
    readonly errorEvent: Event;
    /** Optional attribution credit. */
    readonly credit?: Credit | undefined;
    /** Whether served images carry an alpha channel. */
    readonly hasAlphaChannel: boolean;
    /** Per-tile attribution credits (usually empty). */
    getTileCredits(x: number, y: number, level: number): Credit[];
    /** Request one tile image (`undefined` = retry later). */
    requestImage(x: number, y: number, level: number): Promise<ImageryTypes> | undefined;
}
interface CreateOfflineViewerOptions {
    /** Cesium namespace/object (for example `import * as Cesium from 'cesium'`). */
    cesium: typeof cesium;
    /** Target container element or element id passed to `new Cesium.Viewer(...)`. */
    container: string | Element;
    /** Optional terrain provider (for example `PMTilesTerrainProvider`). Defaults to EllipsoidTerrainProvider. */
    terrainProvider?: OfflineTerrainProviderLike;
    /** Optional imagery provider/layer. Defaults to no base imagery (`baseLayer: false`). */
    imageryProvider?: OfflineImageryProviderLike;
    /** If true, keeps Cesium credit display container behavior (credits may still render). Default: true. */
    showCreditDisplay?: boolean;
    /** Additional Cesium.Viewer options; safe offline defaults are applied first. */
    viewerOptions?: Record<string, unknown>;
}
/**
 * Creates a Cesium Viewer with defaults suitable for air-gapped environments.
 *
 * It intentionally avoids Cesium ion defaults and external imagery. For a fully
 * offline deployment, also host CesiumJS assets locally (Workers/Widgets/Assets)
 * and set `CESIUM_BASE_URL` before creating the viewer.
 */
declare function createOfflineViewer(options: CreateOfflineViewerOptions): Viewer;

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
interface TileCoord {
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
interface TileGridSchemeLike {
    /** Number of tile columns at `level` (zoom level, ≥ 0). */
    getNumberOfXTilesAtLevel?: (level: number) => number;
    /** Number of tile rows at `level` (current Cesium spelling). */
    getNumberOfYTilesAtLevel?: (level: number) => number;
    /** Number of tile rows at `level` (legacy Cesium spelling). */
    getNumberOfYtilesAtLevel?: (level: number) => number;
}
/** Inclusive min/max tile indices at one zoom level. */
interface TileGridBounds {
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
declare function tileGridBounds(scheme: TileGridSchemeLike | undefined, level: number, fallback: 'web-mercator' | 'geographic'): TileGridBounds;
/**
 * The four orthogonal neighbours of `(x, y, level)` inside `bounds`.
 * Out-of-grid neighbours (world edges) are dropped.
 */
declare function neighborTileCoords(x: number, y: number, level: number, bounds: TileGridBounds): TileCoord[];
/**
 * Dominant pan direction as a unit step in tile-index space.
 * `dx` is the column delta per served tile, `dy` the row delta
 * (following the provider's Y convention: `dy > 0` means increasing
 * row index). Both zero means "no reliable direction yet".
 */
interface PanVector {
    dx: number;
    dy: number;
}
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
declare class PanDirectionTracker {
    private _lastX;
    private _lastY;
    private _lastLevel;
    private _vx;
    private _vy;
    /**
     * Record a genuinely served tile. Call once per served (non-prefetch)
     * tile, at the moment its neighbourhood is about to be prefetched.
     *
     * @param x — tile column index at `level`.
     * @param y — tile row index at `level` (provider's Y convention).
     * @param level — zoom level (unit: tile pyramid level, ≥ 0).
     */
    observe(x: number, y: number, level: number): void;
    /**
     * The dominant pan direction: the axis with the larger smoothed
     * speed wins, provided it reaches `PAN_THRESHOLD` (0.5 tile per
     * served tile). Returns `{ dx: 0, dy: 0 }` when no reliable
     * direction emerges (idle, jitter, or right after a zoom change).
     *
     * @returns unit step vector in tile-index space.
     */
    direction(): PanVector;
    /** Forget the observed position and velocity (e.g. dataset switch). */
    reset(): void;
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
declare function directionalNeighborCoords(x: number, y: number, level: number, bounds: TileGridBounds, pan: PanVector): TileCoord[];
/**
 * Fire-and-forget prefetch: run `load` for every coordinate on a
 * microtask, swallowing all failures (the real request, if it ever
 * comes, retries through the same cache). Never throws, never delays
 * the tile that triggered it.
 *
 * @param coords — neighbour tiles to warm.
 * @param load — provider loader (should go through its caches).
 */
declare function scheduleTilePrefetch(coords: TileCoord[], load: (x: number, y: number, level: number) => Promise<unknown>): void;

export { PanDirectionTracker as P, createOfflineViewer as h, directionalNeighborCoords as i, estimateElevationGridTiles as j, scheduleTilePrefetch as k, neighborTileCoords as n, sampleElevationGrid as s, tileGridBounds as t };
export type { CreateOfflineViewerOptions as C, ElevationGridEstimate as E, OfflineImageryProviderLike as O, TileCoord as T, ElevationGridOptions as a, ElevationGridResult as b, ElevationSampleProvider as c, OfflineTerrainProviderLike as d, PanVector as e, TileGridBounds as f, TileGridSchemeLike as g };
