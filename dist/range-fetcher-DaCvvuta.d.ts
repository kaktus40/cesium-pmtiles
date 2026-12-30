/**
 * @module core/adaptive-quality
 *
 * Purpose:
 *   Bandwidth-aware zoom cap for the COG providers (IMPROVEMENTS 2.3).
 *   On a slow link, requesting the deepest Cesium levels means many
 *   large internal COG tiles, long waits and jank; capping the served
 *   level early lets Cesium upscale coarser imagery/terrain instead
 *   until the link proves faster. This controller is the policy brain:
 *   providers feed it measured load durations (metadata reads and tile
 *   loads — the first Range requests of a session are the signal) and
 *   it answers "what is the deepest level we should serve right now?".
 *
 * Data flow:
 *   provider -> `AdaptiveQualityController.measure(fn)` around a load
 *     -> `observe(durationMs)` downgrades the effective maximum level
 *        on slow loads -> provider serves requests above the cap from
 *        the capped ancestor level (imagery) or reports them
 *        unavailable (terrain, so Cesium falls back to the parent).
 *
 * Key design decisions / invariants:
 *   - Downgrade steps are deterministic: a load slower than
 *     `targetTileMs` costs one level, slower than `severeTileMs`
 *     (default 2 × target) costs two. The effective maximum level
 *     never goes below `minimumLevel` and never above the initial
 *     maximum level.
 *   - By default the cap is monotone decreasing within a session
 *     (`allowUpgrade: false`): a sustained fast link after a slow
 *     start does not raise the cap again, avoiding oscillation
 *     between resolutions. Opt in with `allowUpgrade: true` to regain
 *     one level per three consecutive fast loads
 *     (`duration < targetTileMs / 3`) — hysteresis by construction.
 *   - The clock is injectable (`now`, default `performance.now()` /
 *     `Date.now()`) so tests are deterministic and DOM-free; an EWMA
 *     (`alpha = 0.5`) of observed durations is kept for diagnostics.
 *   - Pure policy, no I/O: Cesium-facing behaviour (ancestor serving,
 *     availability gating) lives in the providers using `capLevel()`.
 */
/** Options for {@link AdaptiveQualityController}. See the module header. */
interface AdaptiveQualityOptions {
    /**
     * Master switch used by `resolveAdaptiveQualityController`: when
     * `false` the resolver returns `undefined` (feature off). The
     * controller itself always tracks once constructed.
     */
    enabled?: boolean;
    /** Deepest level served before any observation (default 18). */
    initialMaximumLevel?: number;
    /** Shallowest level the cap may descend to (default 0). */
    minimumLevel?: number;
    /**
     * Load duration in milliseconds above which a load counts as slow
     * (one level lost per slow load). Default 1500 ms — roughly "the
     * user is waiting noticeably".
     */
    targetTileMs?: number;
    /**
     * Duration in milliseconds above which a load counts as severe
     * (two levels lost). Default: 2 × `targetTileMs`.
     */
    severeTileMs?: number;
    /**
     * Allow the cap to rise again after fast loads (one level per three
     * consecutive loads faster than `targetTileMs / 3`). Default `false`
     * (monotone cap, no oscillation).
     */
    allowUpgrade?: boolean;
    /** Clock in milliseconds (default `performance.now()` falling back to `Date.now()`). */
    now?: () => number;
}
/** Default `targetTileMs` when the option is omitted. */
declare const ADAPTIVE_QUALITY_DEFAULT_TARGET_MS = 1500;
/**
 * Tracks load durations and maintains the effective maximum zoom level
 * the providers should serve. See the module header for the policy.
 */
declare class AdaptiveQualityController {
    private effectiveMaximumLevel;
    private initialLevel;
    private readonly minimumLevel;
    private readonly targetTileMs;
    private readonly severeTileMs;
    private readonly allowUpgrade;
    private readonly now;
    private observationCount;
    private lastDuration;
    private ewmaDuration;
    private fastStreak;
    /**
     * @param options — see {@link AdaptiveQualityOptions}. Values are
     *        clamped so `minimumLevel <= effective <= initialMaximumLevel`
     *        holds from construction; non-positive targets fall back to
     *        the defaults.
     */
    constructor(options?: AdaptiveQualityOptions);
    /** Deepest level currently served (after all observations so far). */
    get maximumLevel(): number;
    /** Deepest level allowed at all (the ceiling upgrades stop at). */
    get initialMaximumLevel(): number;
    /** Shallowest level the cap may descend to. */
    get minLevel(): number;
    /** Slow-load threshold in milliseconds. */
    get targetMs(): number;
    /** Number of durations observed so far. */
    get observations(): number;
    /** Duration of the most recent observation in milliseconds (`undefined` before the first). */
    get lastDurationMs(): number | undefined;
    /** EWMA (`alpha = 0.5`) of observed durations in milliseconds (`undefined` before the first). */
    get ewmaDurationMs(): number | undefined;
    /**
     * Clamp the initial maximum level (e.g. terrain derives its own limit
     * from the COG pixel size after metadata arrives, below the value
     * seen at construction). The effective level is clamped down to the
     * new ceiling without forgetting downgrades already applied.
     *
     * @param level — new initial maximum level (zoom level).
     */
    setInitialMaximumLevel(level: number): void;
    /**
     * Record one load duration and adjust the cap (see the module header
     * for the step policy). Non-finite or negative durations are ignored.
     *
     * @param durationMs — measured load duration in milliseconds.
     * @returns the effective maximum level after this observation.
     */
    observe(durationMs: number): number;
    /**
     * Time an async load and observe its duration (also on failure —
     * a failed slow load is still a slow-link signal). The load's own
     * result/error propagates unchanged.
     *
     * @param fn — the load to time.
     * @returns whatever `fn` resolves to.
     */
    measure<T>(fn: () => Promise<T>): Promise<T>;
    /** Deepest level that should be served for a request at `level`. */
    capLevel(level: number): number;
    /** Whether `level` is deeper than the current cap. */
    isCapped(level: number): boolean;
    /** Forget all observations and restore the initial maximum level. */
    reset(): void;
}
/**
 * Normalise a provider-style `adaptiveQuality` option into a controller:
 * `undefined`/`false` (or an options object with `enabled: false`)
 * disables the feature; `true` constructs one from `defaults` alone;
 * an options object is merged over `defaults`; an existing controller
 * is used as-is.
 *
 * @param option — the user-supplied option value.
 * @param defaults — provider-supplied fallbacks (e.g. the configured
 *        `maximumLevel`/`minimumLevel`) under the user options.
 * @returns the controller to use, or `undefined` when disabled.
 */
declare function resolveAdaptiveQualityController(option: boolean | AdaptiveQualityController | AdaptiveQualityOptions | undefined, defaults?: AdaptiveQualityOptions): AdaptiveQualityController | undefined;

/**
 * @module core/provider-stats
 *
 * Purpose:
 *   Minimal, dependency-free observability counters for the Cesium
 *   providers (`src/cesium/*`). Until now the only numbers a user (or
 *   the demo HUD) could see came from the browser Resource Timing API:
 *   HTTP request counts and transferred bytes. That says nothing about
 *   *why* a tile was fast or slow — in-memory cache hit, persistent
 *   IndexedDB compose, worker job, adaptive-quality cap? This module
 *   counts exactly those events inside each provider, so the demo HUD,
 *   DevTools probes and tests can show the optimisations working.
 *
 * Data flow:
 *   provider request path -> `ProviderStatsCollector.record*()`
 *     -> `getStats()` snapshot (copy) on each provider
 *     -> demo HUD aggregation / `window.__cesiumPmtilesProviderStats()`.
 *
 * Key design decisions / invariants:
 *   - Counting is unconditional but allocation-free: a handful of
 *     integer increments on paths the providers already take. There is
 *     deliberately no per-tile object allocation, timestamp map or
 *     event emitter — this is diagnostics, not a tracing framework.
 *   - `snapshot()` returns a fresh copy; mutating it never affects the
 *     collector, and providers overlay their *current* effective
 *     `maximumLevel` (which the adaptive-quality controller may have
 *     lowered) via {@link ProviderStatsReport}.
 *   - Counter semantics are per provider family, documented on each
 *     counter below. In short: `requests` counts Cesium-facing calls
 *     (`requestImage`/`requestTileGeometry`) only, while cache/worker
 *     counters may also include internally triggered loads (neighbour
 *     prefetch goes through the same loaders). `persistentHits` counts
 *     tiles fully composed from the persistent IndexedDB sample/height
 *     caches; it is reported independently of `cacheHits` (a persistent
 *     compose is a cold final-tile miss served without network).
 *   - `failures` counts requests that ultimately failed (thrown to
 *     Cesium or answered `undefined` because metadata never loaded).
 *     Recovered fallbacks (worker compose failure → local compose,
 *     one bad internal COG tile → transparent/no-data fill) are not
 *     failures of the request.
 */
/**
 * Point-in-time copy of one provider's counters. All fields are plain
 * counts (unitless, monotonically increasing over the provider's life).
 */
interface ProviderStatsSnapshot {
    /** Cesium-facing tile requests (`requestImage` / `requestTileGeometry` calls). */
    requests: number;
    /**
     * Loads served from a tile-level in-memory cache without a new
     * fetch/decode. For `CogTerrainProvider` this counts *internal COG
     * height-tile* cache hits instead (its final geometry is never
     * cached), so the number can exceed `requests`.
     */
    cacheHits: number;
    /** Loads that missed the tile-level cache and had to fetch/decode. */
    cacheMisses: number;
    /** Decode/compose jobs delegated to a Web Worker decoder. */
    workerJobs: number;
    /**
     * Tiles composed entirely from already-cached internal tiles with
     * zero worker jobs and zero network: for the COG terrain provider a
     * true IndexedDB hit after a memory miss; for the COG imagery
     * provider a fully cache-covered compose through the sample cache
     * (in-memory peek first, then IndexedDB — both layers only engaged
     * when `idbCache` is enabled). Providers constructed without
     * `idbCache` report zero here.
     */
    persistentHits: number;
    /**
     * Requests whose level was above the adaptive-quality cap and were
     * therefore served from the capped ancestor (imagery) or answered
     * unavailable (terrain). Zero unless `adaptiveQuality` is enabled.
     */
    adaptiveCappedRequests: number;
    /** Requests that ultimately failed (see module header). */
    failures: number;
}
/**
 * A provider's stats snapshot plus its *effective* maximum zoom level
 * at snapshot time (the value the adaptive-quality controller may have
 * lowered; read `maximumLevel` on the provider for the live value).
 */
interface ProviderStatsReport extends ProviderStatsSnapshot {
    /** Effective deepest zoom level served right now. */
    maximumLevel: number;
}
/**
 * Mutable counter bag owned by one provider. Providers call the
 * `record*` methods on their request paths; consumers read copies via
 * {@link ProviderStatsCollector.snapshot} (usually through the
 * provider's `getStats()`).
 */
declare class ProviderStatsCollector {
    private counters;
    /** Copy of the current counters; safe for the caller to mutate. */
    snapshot(): ProviderStatsSnapshot;
    /** Zero every counter (provider lifecycle tests, HUD reset buttons). */
    reset(): void;
    /** Count one Cesium-facing tile request. */
    recordRequest(): void;
    /** Count one load served from a tile-level in-memory cache. */
    recordCacheHit(): void;
    /** Count one load that missed the tile-level cache (fetch/decode). */
    recordCacheMiss(): void;
    /** Count one decode/compose job delegated to a Web Worker. */
    recordWorkerJob(): void;
    /** Count one tile composed entirely from the persistent IndexedDB cache. */
    recordPersistentHit(): void;
    /** Count one request served/turned away because of the adaptive-quality cap. */
    recordAdaptiveCappedRequest(): void;
    /** Count one ultimately-failed request (see module header). */
    recordFailure(): void;
}

/**
 * Origin Private File System (OPFS) persistent byte-range cache for PMTiles
 * and COG range reads.
 *
 * Role in the data flow: sits behind `RangeFetcher` as an optional persistent
 * L2 cache (`PersistentRangeCache`) keyed by `${url}|${start}-${end}|${etag}`.
 * Because OPFS stores raw binary files on the browser's origin-private disk
 * without structured-clone overhead, repeated range reads across sessions avoid
 * network round-trips while keeping main-thread serialization minimal.
 *
 * Design invariants:
 * - Never throws on cache read/write/clear failures: a degraded or quota-full
 *   OPFS must fall back transparently to network `Range` requests.
 * - Keys are hashed via SHA-256 (with deterministic 64-bit FNV-1a fallback)
 *   into flat, filesystem-safe `.bin` filenames inside a dedicated directory.
 */
/**
 * Minimal persistent byte-range cache interface consumed by `RangeFetcher`.
 */
interface PersistentRangeCache {
    /** Retrieve cached bytes for `key`, or `null` on a miss. */
    get(key: string): Promise<ArrayBuffer | null>;
    /** Persist `data` bytes under `key`. */
    put(key: string, data: ArrayBuffer): Promise<void>;
    /** Remove all cached entries (optional). */
    clear?(): Promise<void>;
}
/**
 * Configuration options for {@link OpfsRangeCache}.
 */
interface OpfsRangeCacheOptions {
    /** Subdirectory name created under the OPFS root (default: `'cesium-pmtiles-cache'`). */
    directoryName?: string;
    /** Maximum single-entry size in bytes eligible for caching (default: `8 * 1024 * 1024` = 8 MiB). */
    maxEntryBytes?: number;
    /** Custom OPFS root directory resolver (defaults to `navigator.storage.getDirectory()`). */
    getDirectory?: () => Promise<FileSystemDirectoryHandle>;
}
/**
 * Cumulative statistics reported by {@link OpfsRangeCache.getStats}.
 */
interface OpfsRangeCacheStats {
    /** Number of cache lookups that returned stored bytes. */
    hits: number;
    /** Number of cache lookups that found no entry (or failed to read). */
    misses: number;
    /** Total payload bytes written to OPFS. */
    bytesWritten: number;
    /** Number of suppressed OPFS I/O errors. */
    errors: number;
}
/**
 * Return `true` when the current runtime exposes the Origin Private File
 * System (`navigator.storage.getDirectory`).
 */
declare function isOpfsSupported(): boolean;
/**
 * Persistent Origin Private File System (OPFS) cache for HTTP `Range` payloads.
 */
declare class OpfsRangeCache implements PersistentRangeCache {
    private readonly directoryName;
    private readonly maxEntryBytes;
    private readonly getDirectoryImpl;
    private dirPromise;
    private hits;
    private misses;
    private bytesWritten;
    private errors;
    constructor(options?: OpfsRangeCacheOptions);
    private ensureDirectory;
    /**
     * Read cached bytes for `key` from OPFS, or return `null` on a miss/error.
     */
    get(key: string): Promise<ArrayBuffer | null>;
    /**
     * Persist `data` bytes under `key` in OPFS. Entries larger than
     * `maxEntryBytes` or empty buffers are skipped silently.
     */
    put(key: string, data: ArrayBuffer): Promise<void>;
    /**
     * Remove all cached `.bin` files inside the OPFS cache directory.
     */
    clear(): Promise<void>;
    /**
     * Return cumulative cache hit/miss/write/error counters.
     */
    getStats(): OpfsRangeCacheStats;
}

/**
 * Shared types for PMTiles v3 archives and CesiumJS-facing dataset config.
 *
 * Units and invariants used across the core layer: byte offsets and tile
 * counts are `bigint` (PMTiles stores 64-bit fields), zoom levels and tile
 * coordinates are plain numbers, geographic bounds are degrees, and the
 * `YScheme` discriminates XYZ (`y` from the north) from TMS (`y` from the
 * south) tile addressing.
 */

declare const enum Compression {
    Unknown = 0,
    None = 1,
    Gzip = 2,
    Brotli = 3,
    Zstd = 4
}
/** PMTiles tile content type codes stored in the archive header. */
declare const enum TileType {
    Custom = 0,
    Mvt = 1,
    Png = 2,
    Jpeg = 3,
    Webp = 4
}
/**
 * Parsed PMTiles v3 header. Offsets and lengths are `bigint` byte values,
 * tile counts are `bigint`, zoom levels are numbers, and all geographic
 * bounds/center coordinates are degrees (longitude then latitude).
 */
interface PMTilesHeader {
    specVersion: number;
    rootDirOffset: bigint;
    rootDirBytes: bigint;
    jsonMetadataOffset: bigint;
    jsonMetadataBytes: bigint;
    leafDirsOffset: bigint;
    leafDirsBytes: bigint;
    tileDataOffset: bigint;
    tileDataBytes: bigint;
    numAddressedTiles: bigint;
    numTileEntries: bigint;
    numTileContents: bigint;
    clustered: boolean;
    internalCompression: Compression;
    tileCompression: Compression;
    tileType: TileType;
    minZoom: number;
    maxZoom: number;
    minLon: number;
    minLat: number;
    maxLon: number;
    maxLat: number;
    centerZoom: number;
    centerLon: number;
    centerLat: number;
    etag?: string;
}
/**
 * One PMTiles directory entry: Hilbert `tileId` (`bigint`), payload
 * `offset` (`bigint`, bytes), payload `length` (bytes), and `runLength`
 * (number of consecutive tiles sharing this payload).
 */
interface DirEntry {
    tileId: bigint;
    offset: bigint;
    length: number;
    runLength: number;
}
/**
 * One shard row of a `.shards.json` manifest: numeric `index` (the value
 * `x % shard_count` routes to), dataset `id`, archive `file`, and the
 * optional addressed-tile count when published.
 */
interface ShardEntry {
    index: number;
    id: string;
    file: string;
    tiles?: number;
}
/**
 * Parsed `<stem>.shards.json` sharding manifest. Tiles route to shard
 * `x % shard_count`; `metadata_shard` indexes the shard holding
 * `tileset.json`/metadata, and the optional `meta_sqlite` / `meta_dir` /
 * `tileset_json` fields point at 3D Tiles subtileset metadata sources.
 */
interface ShardsManifest {
    version: number;
    dataset: string;
    format: string;
    strategy: string;
    shard_count: number;
    metadata_shard: number;
    meta_sqlite?: string;
    meta_dir?: string;
    tileset_json?: string;
    shards: ShardEntry[];
}
/**
 * A fetched (still possibly compressed) tile payload: raw `data` bytes,
 * the PMTiles content `tileType` and `tileCompression` enums, whether the
 * bytes needed gzip decompression (`isGzipped`), and the source `etag`.
 */
interface TileResponse {
    data: ArrayBuffer;
    tileType: TileType;
    tileCompression: Compression;
    isGzipped: boolean;
    etag?: string;
}
/**
 * Cumulative source counters. `bytesTransferred` is in bytes; cache hits /
 * misses count decoded leaf-directory lookups for `PMTilesArchive`.
 */
interface SourceStats {
    rangeRequests: number;
    bytesTransferred: number;
    tileRequests: number;
    leafCacheHits: number;
    leafCacheMisses: number;
}
/**
 * Tile Y-axis convention: `'xyz'` counts rows from the north (Web-Mercator
 * tiling) while `'tms'` counts from the south (Cesium terrain/layer.json).
 */
type YScheme = 'tms' | 'xyz';
/**
 * Logical tile payload format used for content-type mapping and for
 * inferring the default Y scheme (terrain defaults to TMS, the rest XYZ).
 */
type TileFormat = 'terrain' | 'webp' | 'png' | 'jpeg' | 'glb' | 'mvt';
/**
 * Async decompressor signature: compressed bytes in, decompressed bytes
 * out. Used as a fallback where `DecompressionStream('gzip')` is absent.
 */
type DecompressFn = (data: Uint8Array) => Promise<Uint8Array>;
/**
 * Per-request options for a ranged fetch: an `etag` precondition
 * (`If-None-Match`), an optional `AbortSignal` (standard fetch cancellation
 * semantics), and optional range coalescing controls.
 *
 * When `coalesceMs` is greater than 0, concurrent `fetchRange` calls on the
 * same URL (same ETag) are buffered for that many milliseconds and merged
 * into a single HTTP request when their byte ranges are adjacent or
 * overlapping. The merged request size is capped by `maxCoalescedBytes`;
 * larger unions fall back to individual requests. Defaults: coalescing
 * disabled (`coalesceMs = 0`), max merged size 64 KiB.
 */
interface RangeFetchOptions {
    etag?: string;
    signal?: AbortSignal;
    /** Milliseconds to buffer concurrent ranges before flushing (0 = disabled). */
    coalesceMs?: number;
    /** Maximum merged byte size for a coalesced request (default 64 KiB). */
    maxCoalescedBytes?: number;
    /** HTTP `Priority` hint for the underlying `fetch()` call. */
    priority?: 'high' | 'low' | 'auto';
    /** Bypass `persistentCache` for this read (used for initial header/ETag validation). */
    skipPersistentCache?: boolean;
}
/**
 * Result of a successful ranged fetch: the `data` bytes (exactly the
 * requested inclusive range), the response `etag` when sent, the known
 * total file size in bytes when the server reported it, and the HTTP
 * `status` (normally 206).
 */
interface RangeFetchResult {
    data: ArrayBuffer;
    etag?: string;
    totalSize?: number;
    status: number;
}
/**
 * Adapter contract for resolving a 3D Tiles subtileset URI from an
 * HTTP-Range-accessible SQLite database (`meta_sqlite`). Implementations
 * must return raw bytes or text, or `null` when the URI is absent.
 */
interface SqliteRangeAdapter {
    /**
     * Resolve a 3D Tiles subtileset URI (e.g. "sub/tile_123.json") from an
     * HTTP-Range-accessible SQLite database (`meta_sqlite`).
     */
    querySubtileset(sqliteUrl: string, uri: string): Promise<Uint8Array | string | null>;
}
/**
 * Configuration of one PMTiles dataset, shared by the direct providers
 * and the Service Worker. `url` points at a `.pmtiles` archive or a
 * `.shards.json` manifest; remaining fields are documented per member.
 */
interface DatasetConfig {
    /** URL to a `.pmtiles` archive or `.shards.json` manifest. */
    url: string;
    /** Coordinate Y-axis convention: 'tms' (default for quantized-mesh) or 'xyz' (default for imagery). */
    yScheme?: YScheme;
    /** Expected tile format for content-type / defaults. */
    tileFormat?: TileFormat;
    /** Maximum decoded leaf directories cached in memory per archive (default: 256). */
    leafCacheSize?: number;
    /**
     * Maximum raw tile payloads cached in memory per archive (default: 128;
     * `0` disables). Repeated requests for the same tile (Cesium revisits,
     * SW re-dispatch) then skip the Range fetch; the cached `ArrayBuffer`
     * is shared read-only between callers.
     */
    tileCacheSize?: number;
    /** Optional static base URL for pre-extracted `sub/*.json` 3D Tiles subtilesets. */
    subtilesetBaseUrl?: string;
    /** Optional SQLite HTTP-Range adapter (e.g. sql.js-httpvfs) for `meta_sqlite`. */
    sqliteAdapter?: SqliteRangeAdapter;
    /** Custom gzip decompressor fallback if `DecompressionStream` is unavailable. */
    decompressGzip?: DecompressFn;
    /**
     * Optional OPFS persistent byte-range cache (or custom `PersistentRangeCache`).
     * Pass `true` or {@link OpfsRangeCacheOptions} to enable automatic OPFS caching
     * when supported by the runtime (silently ignored when OPFS is unavailable).
     */
    persistentCache?: boolean | OpfsRangeCacheOptions | PersistentRangeCache;
    /** Static or dynamic HTTP headers (e.g. `Authorization: Bearer ...`) for protected archives. */
    headers?: RangeAuthOptions['headers'];
    /** Optional URL signer/rewriter (e.g. S3/R2 presigned URLs) called before each fetch. */
    signUrl?: RangeAuthOptions['signUrl'];
    /** Optional `401`/`403` handler; return `true` after refreshing credentials to retry once. */
    onUnauthorized?: RangeAuthOptions['onUnauthorized'];
}
/** Context passed to {@link RangeAuthOptions.onUnauthorized} on 401/403 responses. */
interface UnauthorizedContext {
    url: string;
    status: 401 | 403;
    attempt: number;
}
/** Optional authentication, custom header, and presigned-URL hooks for HTTP fetches. */
interface RangeAuthOptions {
    /** Static or dynamic headers merged into every outgoing HTTP request (`Range` / `If-Match` take precedence). */
    headers?: Record<string, string> | (() => Record<string, string> | Promise<Record<string, string>>);
    /** Transform or re-sign a request URL (e.g. S3/R2 presigned URL) immediately before `fetch()`. */
    signUrl?: (url: string) => string | Promise<string>;
    /**
     * Called when the server responds with `401` or `403`.
     * Return `true` after refreshing credentials/URLs to retry the request once;
     * returning `false` (or throwing) surfaces the `HttpStatusError`.
     */
    onUnauthorized?: (context: UnauthorizedContext) => boolean | Promise<boolean>;
}

/**
 * Bounded HTTP Range fetcher shared by every archive/COG reader.
 *
 * Design invariants: only `206 Partial Content` responses are accepted for
 * ranged reads (a `200` means the server ignored `Range` and would force a
 * full download, so it is rejected), `ETag`/`If-None-Match` protects against
 * a file changing between the header read and tile reads, concurrency is
 * capped to avoid exhausting browser sockets, and transient failures are
 * retried with backoff. Byte offsets are `bigint` at the API boundary.
 */

/**
 * Thrown when a server ignores the `Range` header and answers `200 OK`
 * with the whole file. Accepting it would silently download entire
 * archives/COGs, so the fetch is aborted instead. `contentLength` is the
 * response `Content-Length` in bytes when known.
 */
declare class RangeNotSupportedError extends Error {
    constructor(url: string, contentLength: number | null);
}
/**
 * Thrown on HTTP `412 Precondition Failed`: the `ETag` of a ranged read no
 * longer matches the version the header/directory was parsed from, i.e.
 * the underlying file changed on the server mid-session.
 */
declare class PreconditionFailedError extends Error {
    constructor(url: string);
}
/**
 * Thrown for unexpected HTTP error statuses on a ranged fetch.
 * `status` is the numeric HTTP status code.
 */
declare class HttpStatusError extends Error {
    readonly status: number;
    constructor(status: number, url: string);
}
declare class RangeFetcher {
    private readonly fetchImpl;
    private readonly persistentCache?;
    private readonly auth?;
    private readonly inFlight;
    private readonly queue;
    private activeCount;
    private readonly maxConcurrency;
    /** Pending coalescing batches, keyed by `${url}|${etag}`. */
    private readonly pendingBatches;
    /** Default maximum merged size for a coalesced request (64 KiB). */
    private readonly defaultMaxCoalescedBytes;
    /** Number of HTTP requests actually performed (for tests/diagnostics). */
    private _httpCallCount;
    /** Number of HTTP requests actually performed. */
    get httpCallCount(): number;
    private persistentEntriesCount;
    constructor(fetchImpl?: typeof fetch, maxConcurrency?: number, persistentCache?: PersistentRangeCache | undefined, auth?: RangeAuthOptions | undefined);
    /** Clear all entries from the persistent byte-range cache (if configured). */
    clearPersistentCache(): Promise<void>;
    /** Return persistent cache status and approximate entry count written in this session. */
    getPersistentCacheStats(): {
        enabled: boolean;
        persistentEntries?: number;
    };
    private runQueued;
    private processQueue;
    /**
     * Fetch an inclusive byte range `[start, end]` from `url` with in-flight coalescing,
     * bounded concurrency to avoid exhausting browser sockets/memory,
     * 200 OK full-file abort protection, and exponential-backoff retries on 429/503.
     *
     * When `options.coalesceMs > 0`, concurrent calls on the same URL (same ETag)
     * are buffered and merged into a single HTTP request when their ranges are
     * adjacent or overlapping. The merged size is capped by
     * `options.maxCoalescedBytes` (default 64 KiB); larger unions fall back to
     * individual requests.
     */
    fetchRange(url: string, start: bigint, end: bigint, options?: RangeFetchOptions): Promise<RangeFetchResult | null>;
    /**
     * Direct (non-coalesced) fetch path — preserves the previous behaviour
     * exactly: one HTTP request per `fetchRange` call.
     */
    private doFetchRange;
    /**
     * Flush all pending coalescing batches immediately. Mainly useful for
     * tests; in production the batches are flushed automatically after
     * `coalesceMs` milliseconds.
     */
    flushCoalescingBatches(): void;
    /** Flush one coalescing batch: merge adjacent/overlapping ranges into the fewest HTTP requests. */
    private flushBatch;
    /** Serve one merged group: one HTTP request, then slice the result per caller. */
    private serveGroup;
    private executeWithRetry;
    private executeOnce;
}

export { ADAPTIVE_QUALITY_DEFAULT_TARGET_MS as A, Compression as C, HttpStatusError as H, OpfsRangeCache as O, AdaptiveQualityController as a, PreconditionFailedError as h, ProviderStatsCollector as i, RangeFetcher as n, RangeNotSupportedError as o, TileType as t, isOpfsSupported as u, resolveAdaptiveQualityController as v };
export type { DatasetConfig as D, PMTilesHeader as P, RangeAuthOptions as R, ShardEntry as S, TileFormat as T, UnauthorizedContext as U, YScheme as Y, AdaptiveQualityOptions as b, DecompressFn as c, DirEntry as d, OpfsRangeCacheOptions as e, OpfsRangeCacheStats as f, PersistentRangeCache as g, ProviderStatsReport as j, ProviderStatsSnapshot as k, RangeFetchOptions as l, RangeFetchResult as m, ShardsManifest as p, SourceStats as q, SqliteRangeAdapter as r, TileResponse as s };
