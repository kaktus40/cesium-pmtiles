import { r as SqliteRangeAdapter, e as DecompressFn, D as DatasetConfig, n as RangeFetcher, p as ShardsManifest, Y as YScheme, i as PMTilesHeader, s as TileResponse, q as SourceStats } from './range-fetcher-DSPPn_f2.js';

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
     * Preload headers and root directories for all shards in parallel.
     */
    warmup(): Promise<void>;
    /**
     * Aggregate HTTP Range and cache statistics across all shards.
     */
    getStats(): SourceStats;
    private loadSource;
}

export { ShardedPMTilesSource as S, SubtilesetResolver as e, createSqlJsHttpvfsAdapter as g };
export type { ShardedSourceOptions as a, SqlJsHttpvfsAdapterOptions as b, SqlJsHttpvfsWorkerLike as c, SubtilesetResolution as d, SubtilesetResolverOptions as f };
