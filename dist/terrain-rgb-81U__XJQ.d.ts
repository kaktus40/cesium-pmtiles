import { r as SqliteRangeAdapter, c as DecompressFn, D as DatasetConfig, n as RangeFetcher, p as ShardsManifest, Y as YScheme, P as PMTilesHeader, s as TileResponse, q as SourceStats } from './range-fetcher-DaCvvuta.js';

/**
 * A resolved subtileset payload (raw bytes, already UTF-8/gzip-decoded by
 * the resolver) tagged with its provenance: `inline`, `static`, or
 * `sqlite`.
 */
interface SubtilesetResolution {
    data: Uint8Array;
    source: 'inline' | 'static' | 'sqlite';
}
/**
 * Options for `SubtilesetResolver`. Field-level docs are on each member;
 * `strategyOrder` defaults to `['sqlite', 'static']` after inline lookup.
 */
interface SubtilesetResolverOptions {
    /** Base URL for pre-extracted static `sub/*.json` files. */
    staticBaseUrl?: string;
    /** URL to the `meta_sqlite` file for HTTP Range SQLite queries. */
    sqliteUrl?: string;
    /** Adapter implementing HTTP Range queries against `meta_sqlite` (e.g. sql.js-httpvfs). */
    sqliteAdapter?: SqliteRangeAdapter;
    /** Lookup order between 'static' and 'sqlite' after 'inline' metadata (default: ['sqlite', 'static']). */
    strategyOrder?: Array<'sqlite' | 'static'>;
    /** Custom fetch implementation for static files. */
    fetchImpl?: typeof fetch;
    /** Optional custom gzip decompressor fallback. */
    decompressGzip?: DecompressFn;
    /**
     * Maximum cached subtileset resolutions (default: 128; `0` disables).
     * Keyed by normalized subtileset URI within this resolver instance.
     */
    cacheSize?: number;
}
/**
 * Dual 3D Tiles 1.1 subtileset resolver supporting:
 * 1. Inline `subtilesets` map inside PMTiles `json_metadata`
 * 2. HTTP Range SQLite (`meta_sqlite` via `SqliteRangeAdapter`, e.g. `sql.js-httpvfs`)
 * 3. Pre-extracted static `sub/*.json` files served alongside the archive
 */
declare class SubtilesetResolver {
    private readonly options;
    private readonly fetchImpl;
    private readonly strategyOrder;
    /**
     * External (sqlite/static) resolutions keyed by normalized subtileset
     * URI. Resolved `null` (absent in every source) stays cached — the
     * default `PromiseLruCache` policy; only rejections self-evict.
     */
    private readonly cache;
    constructor(options?: SubtilesetResolverOptions);
    /** Drop every cached resolution (call after the underlying sqlite/static metadata changed). */
    clearCache(): void;
    resolve(uri: string, inlineSubtilesets?: Record<string, unknown>): Promise<SubtilesetResolution | null>;
    /** Uncached external lookup: SQLite Range and/or static `sub/*.json`, in configured order. */
    private resolveExternal;
    private fetchStatic;
}
/**
 * Minimal structural type of a sql.js-httpvfs database worker: only the
 * `db.query(sql, params)` surface used by `createSqlJsHttpvfsAdapter` is
 * required. Rows are plain objects keyed by column name.
 */
interface SqlJsHttpvfsWorkerLike {
    db: {
        query(sql: string, params?: unknown[]): Promise<Array<Record<string, unknown>>>;
    };
}
/**
 * Options for `createSqlJsHttpvfsAdapter`: a `createWorker(sqliteUrl)`
 * factory plus an optional parameterized SQL query whose `?` placeholder
 * receives the subtileset URI.
 */
interface SqlJsHttpvfsAdapterOptions {
    /**
     * Factory creating a `sql.js-httpvfs` worker for a given `meta_sqlite` URL.
     * Example:
     * ```ts
     * createWorker: (url) => createDbWorker([{ from: 'inline', config: { serverMode: 'full', url, requestChunkSize: 4096 } }], workerUrl, wasmUrl)
     * ```
     */
    createWorker: (sqliteUrl: string) => Promise<SqlJsHttpvfsWorkerLike>;
    /** SQL query returning a row with a `data` column (default: `SELECT data FROM subtilesets WHERE uri = ? LIMIT 1`). */
    sql?: string;
}
/**
 * Helper adapter connecting `sql.js-httpvfs` (HTTP Range SQLite in the browser)
 * to `SubtilesetResolver` for large `meta_sqlite` 3D Tiles 1.1 datasets.
 */
declare function createSqlJsHttpvfsAdapter(options: SqlJsHttpvfsAdapterOptions): SqliteRangeAdapter;
/**
 * Minimal structural signature of `sql.js-httpvfs`'s `createDbWorker`.
 */
type CreateDbWorkerFn = (filesystem: Array<{
    from: 'inline';
    config: {
        serverMode: 'full';
        url: string;
        requestChunkSize: number;
    };
}>, workerUrl: string, wasmUrl: string) => Promise<SqlJsHttpvfsWorkerLike>;
/** Options for {@link createStaticSqlJsHttpvfsAdapter}. */
interface StaticSqlJsHttpvfsOptions {
    /** URL to `sqlite.worker.js` from `sql.js-httpvfs`. */
    workerUrl: string;
    /** URL to `sql-wasm.wasm` from `sql.js-httpvfs`. */
    wasmUrl: string;
    /**
     * `createDbWorker` function imported from `sql.js-httpvfs` (optional when
     * `sql.js-httpvfs` is resolvable by the caller's bundler/importmap).
     */
    createDbWorker?: CreateDbWorkerFn;
    /** HTTP Range chunk size in bytes (default: `4096`). */
    requestChunkSize?: number;
    /** Optional SQL query returning a `data` column (default: `SELECT data FROM subtilesets WHERE uri = ? LIMIT 1`). */
    sql?: string;
}
/**
 * Turnkey `meta_sqlite` adapter for static HTML hosting (no backend PHP/Node
 * required): configures `sql.js-httpvfs` in `serverMode: 'full'` with a single
 * call and delegates to {@link createSqlJsHttpvfsAdapter}.
 */
declare function createStaticSqlJsHttpvfsAdapter(options: StaticSqlJsHttpvfsOptions): SqliteRangeAdapter;

/**
 * Options for `ShardedPMTilesSource`: inject a shared `RangeFetcher`
 * and/or a custom `fetch` implementation (used by tests and workers).
 */
interface ShardedSourceOptions {
    fetcher?: RangeFetcher;
    fetchImpl?: typeof fetch;
}
/**
 * Unified PMTiles v3 source supporting both single `.pmtiles` archives
 * and multi-shard `<stem>.shards.json` manifests routed by `x % shard_count`.
 */
/** Geographic bounding box in WGS84 degrees for cache pruning. */
interface GeoBounds {
    west: number;
    south: number;
    east: number;
    north: number;
}
/** Options for {@link ShardedPMTilesSource.pruneCacheOutsideBounds}. */
interface PruneCacheOptions {
    /** Keep all overview tiles at `z <= minZoom` even outside `bounds` (default: `-1`, none). */
    minZoom?: number;
    /** Keep persistent OPFS/IDB cache untouched and prune in-memory caches only (default: `true`). */
    keepMemoryOnly?: boolean;
    /** Tile grid projection used to map `(z, x, y)` to degrees (auto-detected from `tileFormat` if omitted). */
    tilingScheme?: 'web-mercator' | 'geographic';
}
/** Summary returned by {@link ShardedPMTilesSource.pruneCacheOutsideBounds}. */
interface PruneCacheResult {
    removedMemoryEntries: number;
    keptMemoryEntries: number;
    clearedPersistent: boolean;
}
/** Cache scope accepted by {@link ShardedPMTilesSource.clearCache}. */
type CacheScope = 'memory' | 'persistent' | 'all';
/** Memory and persistent cache statistics returned by {@link ShardedPMTilesSource.getCacheStats}. */
interface CacheStats {
    memoryEntries: number;
    memoryBytes: number;
    persistentEntries?: number;
    hits: number;
    misses: number;
}
declare class ShardedPMTilesSource {
    readonly config: DatasetConfig;
    private readonly fetcher;
    private readonly fetchImpl;
    private readonly yScheme;
    /**
     * Externally fetched metadata resources (`tileset.json` via
     * `manifest.tileset_json`, or static `meta_dir` files), keyed by
     * absolute URL in a bounded promise LRU (64 entries — previously
     * unbounded). Cesium re-requests `tileset.json` on every tileset
     * (re)load — notably through the Service Worker — and without this
     * cache each request repeats the HTTP fetch. Only texts are cached
     * (success or `null` for non-OK); the caller parses per branch as
     * before. Rejections self-evict. Cleared by `invalidate()`.
     */
    private readonly metadataResourceCache;
    private manifest;
    private archives;
    private metadataShardIndex;
    private subtilesetResolver;
    private initPromise;
    constructor(config: DatasetConfig, options?: ShardedSourceOptions);
    /** Fetch a manifest or metadata URL with configured auth headers / URL signing and 1-shot 401/403 retry. */
    private fetchWithAuth;
    getManifest(): ShardsManifest | null;
    getArchiveYScheme(): YScheme;
    init(): Promise<void>;
    getHeader(shardIndex?: number): Promise<PMTilesHeader>;
    getMetadata<T = Record<string, unknown>>(): Promise<T>;
    /**
     * Retrieve a named metadata resource (`layer.json`, `tileset.json`, `tilemapresource.xml`).
     * If `json_metadata` stores resources keyed by filename, returns `metadata[resourceName]`;
     * otherwise returns the root metadata object itself.
     */
    getMetadataResource(resourceName: string): Promise<unknown>;
    /**
     * Fetch a metadata resource URL as text through the promise cache:
     * concurrent and repeat requests share one HTTP fetch. Resolves to
     * `null` for non-OK responses (cached — static metadata does not
     * appear/disappear during a session; `invalidate()` clears it).
     */
    private fetchMetadataTextCached;
    /**
     * Resolve a 3D Tiles 1.1 subtileset (`sub/*.json`) using inline metadata,
     * `meta_sqlite` (HTTP Range SQLite), or pre-extracted static files.
     */
    getSubtileset(uri: string): Promise<SubtilesetResolution | null>;
    /**
     * Fetch a tile at `(z, x, y)` where `incomingYScheme` describes the caller's Y convention
     * (defaults to `'xyz'`, standard for web imagery/Service Worker URLs).
     */
    getTile(z: number, x: number, y: number, incomingYScheme?: YScheme): Promise<TileResponse | null>;
    invalidate(): void;
    /**
     * Prune cached tiles outside `bounds` (in WGS84 degrees) while optionally
     * retaining overview levels `z <= minZoom`.
     */
    pruneCacheOutsideBounds(bounds: GeoBounds, options?: PruneCacheOptions): Promise<PruneCacheResult>;
    /**
     * Purge cached tiles by scope (`'memory'`, `'persistent'`, or `'all'`).
     */
    clearCache(scope?: CacheScope): Promise<void>;
    /**
     * Return aggregated in-memory and persistent cache statistics across all shards.
     */
    getCacheStats(): CacheStats;
    /**
     * Preload headers and root directories for all shards in parallel.
     */
    warmup(): Promise<void>;
    /**
     * Aggregate HTTP Range and cache statistics across all shards.
     */
    getStats(): SourceStats;
    private loadSource;
}

/**
 * @module core/terrain-rgb
 *
 * Purpose:
 *   Pure-TypeScript decoders for RGB-encoded elevation tiles (`Mapbox Terrain-RGB`
 *   and `Mapzen / AWS Terrarium`) into `Float32Array` height grids.
 *
 * Data flow:
 *   Encoded PNG/WebP tile bytes
 *     -> caller-supplied image decoder (browser `createImageBitmap` + `OffscreenCanvas`
 *        or custom `decodeRgba` callback)
 *     -> `decodeTerrainRgbPixels(rgba, width, height, options)`
 *     -> row-major `Float32Array` heights (metres, WGS84 when `geoidOffsetMeters` is set)
 *
 * Design invariants:
 *   - Outputs regular height grids (`HeightmapTerrainData` in CesiumJS) — never
 *     generates `quantized-mesh-1.0` geometry on the fly.
 *   - Zero DOM/CesiumJS hard dependencies; `createImageBitmap` + `OffscreenCanvas`
 *     is used only when no `decodeRgba` callback is provided.
 */
/** Supported RGB-encoded elevation schemes. */
type TerrainRgbEncoding = 'terrain-rgb' | 'terrarium';
/** Decoded RGBA image buffer returned by an image decoder callback. */
interface DecodedRgbaImage {
    data: Uint8Array | Uint8ClampedArray;
    width: number;
    height: number;
}
/** Options for {@link decodeTerrainRgbPixels}. */
interface TerrainRgbDecodeOptions {
    /** RGB elevation encoding scheme. */
    encoding: TerrainRgbEncoding;
    /** Optional constant geoid offset in metres added to every finite height. */
    geoidOffsetMeters?: number;
}
/** Result of {@link decodeTerrainRgbPixels}. */
interface DecodedHeightGrid {
    heights: Float32Array;
    width: number;
    height: number;
    minHeight: number;
    maxHeight: number;
}
/**
 * Decode an RGBA pixel buffer (`Terrain-RGB` or `Terrarium`) into a row-major
 * `Float32Array` of elevations in metres.
 *
 * - `terrain-rgb`: `height = -10000 + (R * 65536 + G * 256 + B) * 0.1`
 * - `terrarium`: `height = (R * 256 + G + B / 256) - 32768`
 */
declare function decodeTerrainRgbPixels(rgba: Uint8Array | Uint8ClampedArray, width: number, height: number, options: TerrainRgbDecodeOptions): DecodedHeightGrid;
/**
 * Default browser/worker RGBA decoder using `createImageBitmap` + `OffscreenCanvas`.
 */
declare function decodeImageBytesToRgba(bytes: Uint8Array): Promise<DecodedRgbaImage>;
/**
 * Bilinearly resample a row-major height grid to `targetWidth × targetHeight`.
 */
declare function resampleHeightGrid(grid: DecodedHeightGrid, targetWidth: number, targetHeight: number): DecodedHeightGrid;

export { ShardedPMTilesSource as S, SubtilesetResolver as j, createSqlJsHttpvfsAdapter as m, createStaticSqlJsHttpvfsAdapter as n, decodeImageBytesToRgba as o, decodeTerrainRgbPixels as p, resampleHeightGrid as r };
export type { CacheScope as C, DecodedHeightGrid as D, GeoBounds as G, PruneCacheOptions as P, TerrainRgbDecodeOptions as T, CacheStats as a, CreateDbWorkerFn as b, DecodedRgbaImage as c, PruneCacheResult as d, ShardedSourceOptions as e, SqlJsHttpvfsAdapterOptions as f, SqlJsHttpvfsWorkerLike as g, StaticSqlJsHttpvfsOptions as h, SubtilesetResolution as i, SubtilesetResolverOptions as k, TerrainRgbEncoding as l };
