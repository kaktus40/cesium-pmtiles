import { n as RangeFetcher, C as Compression, c as DecompressFn, q as SourceStats, P as PMTilesHeader, s as TileResponse, d as DirEntry } from '../range-fetcher-DaCvvuta.js';
export { A as ADAPTIVE_QUALITY_DEFAULT_TARGET_MS, a as AdaptiveQualityController, b as AdaptiveQualityOptions, D as DatasetConfig, H as HttpStatusError, O as OpfsRangeCache, e as OpfsRangeCacheOptions, f as OpfsRangeCacheStats, g as PersistentRangeCache, h as PreconditionFailedError, i as ProviderStatsCollector, j as ProviderStatsReport, k as ProviderStatsSnapshot, R as RangeAuthOptions, l as RangeFetchOptions, m as RangeFetchResult, o as RangeNotSupportedError, S as ShardEntry, p as ShardsManifest, r as SqliteRangeAdapter, T as TileFormat, t as TileType, U as UnauthorizedContext, Y as YScheme, u as isOpfsSupported, v as resolveAdaptiveQualityController } from '../range-fetcher-DaCvvuta.js';
export { F as FgbColumn, a as FgbFeature, b as FgbGeometryType, c as FgbHeader, Q as QueryFgbOptions, q as queryFgbBounds, r as readFgbHeader } from '../fgb-decoder-B1Pkah8P.js';
import { S as ShardedPMTilesSource } from '../terrain-rgb-81U__XJQ.js';
export { C as CacheScope, a as CacheStats, b as CreateDbWorkerFn, D as DecodedHeightGrid, c as DecodedRgbaImage, G as GeoBounds, P as PruneCacheOptions, d as PruneCacheResult, e as ShardedSourceOptions, f as SqlJsHttpvfsAdapterOptions, g as SqlJsHttpvfsWorkerLike, h as StaticSqlJsHttpvfsOptions, i as SubtilesetResolution, j as SubtilesetResolver, k as SubtilesetResolverOptions, T as TerrainRgbDecodeOptions, l as TerrainRgbEncoding, m as createSqlJsHttpvfsAdapter, n as createStaticSqlJsHttpvfsAdapter, o as decodeImageBytesToRgba, p as decodeTerrainRgbPixels, r as resampleHeightGrid } from '../terrain-rgb-81U__XJQ.js';
import { r as CogWorkerDecodeRequest, s as CogWorkerDecodeResponse, M as TiffType, I as IfdEntry, K as TiffCompression, A as DecodedSamplesTile, P as PhotometricInterpretation, L as TiffMetadata, n as CogOverview, f as CogCrs, E as DecodedTile, D as DecodedFloatTile, u as CogWorkerDecoderLike, q as CogWorkerComposeParams, d as CogComposedTileBitmap, e as CogComposedTileRgba } from '../cog-worker-CuskMItp.js';
export { B as BandMathOptions, C as COG_IDB_DB_NAME, a as COG_IDB_DEFAULT_MAX_ENTRIES, b as COG_IDB_DEFAULT_TTL_MS, c as COG_IDB_STORE_NAME, g as CogCrsKind, h as CogIdbCache, i as CogIdbCacheOptions, j as CogIdbEntry, k as CogIdbEntryKind, l as CogIdbHeightTile, m as CogIdbStore, o as CogTileLoader, p as CogTileSampleCache, t as CogWorkerDecoder, v as CogWorkerJobKind, w as CogWorkerLike, x as CogWorkerReturnedSample, y as CogWorkerRgbaSampleWire, z as CogWorkerRgbaSource, F as DemRenderOptions, G as GEOGRAPHIC_WGS84, H as PlanarConfiguration, J as PreparedRasterSource, R as RasterSourceSpec, S as SampleFormat, T as TiffByteOrder, N as cogIdbMetadataKey, O as cogIdbTileKey, Q as composeRasterTile, U as computeTileNativeCoords, V as createCogWorkerDecoder, W as createIndexedDbCogIdbStore, X as createMemoryCogIdbStore, Y as crsFromGeoKeys, Z as loadSourceTiles, _ as overlappingTileCoords, $ as prepareRasterSource, a0 as projectLonLat, a1 as resolveCogIdbCache, a2 as sampleBilinearHeightGrid, a3 as unprojectToLonLat, a4 as utmCrsFromEpsg } from '../cog-worker-CuskMItp.js';

/**
 * @module core/cog-worker-job
 *
 * Purpose:
 *   Worker-side execution of COG decode jobs (`runCogWorkerJob`): the
 *   pure half of the Phase 3 protocol that runs inside `dist/cog-worker.js`
 *   (and in Node test doubles). Split out of `cog-worker.ts` (which owns
 *   the wire types and the main-thread client) to keep both modules
 *   focused; `cog-worker.ts` re-exports `runCogWorkerJob` so existing
 *   imports are unchanged.
 *
 * Data flow:
 *   worker entry message -> `runCogWorkerJob` -> core decoders /
 *   rasterizer with the worker-local `RangeFetcher` -> response whose
 *   `data` buffer is transferred back zero-copy (see the module header
 *   of `cog-worker.ts` for the protocol invariants).
 *
 * Key design decisions / invariants:
 *   - Never throws: failures return `{ ok: false, error }`.
 *   - Metadata and decoded-sample caches are `WeakMap`s keyed by the
 *     job's `RangeFetcher`, so a long-lived worker fetcher keeps them
 *     for the worker's lifetime while test doubles stay isolated.
 *   - Bitmap replies (IMPROVEMENTS 2.1): an `rgba` job with
 *     `preferBitmap` draws the composed pixels into an
 *     `OffscreenCanvas` (`putImageData`), converts it with
 *     `transferToImageBitmap()` (a canvas holding a 2d context cannot
 *     be transferred itself), and returns the bitmap in the response's
 *     `bitmap` field *alongside* the usual `data` bytes — one compose,
 *     two zero-copy transfers, so the main thread can display the
 *     bitmap directly and still cache the bytes. Environments without
 *     that support (older engines, Node) ignore the hint and reply
 *     with bytes, exactly as before.
 *   - Returned samples (item 3): an `rgba` job with `returnSamples`
 *     attaches copies of the decoded internal tiles used by the
 *     compose to the reply, so the main thread can persist them in
 *     its sample/IndexedDB cache; the worker-side cache keeps the
 *     originals (each copy is made before transfer).
 */

/**
 * Execute one decode job (worker side). Never throws: failures are returned
 * as `{ ok: false, error }` so the worker entry can simply post the result.
 *
 * @param request — job description (URL, metadata, tile position, kind).
 * @param rangeFetcher — the worker-local RangeFetcher used for tile reads.
 * @returns the response payload; transfer `response.data` when posting it.
 */
declare function runCogWorkerJob(request: CogWorkerDecodeRequest, rangeFetcher: RangeFetcher): Promise<CogWorkerDecodeResponse>;

/**
 * @module core/array-buffer
 *
 * Purpose:
 *   One shared "standalone buffer" helper for decoded byte payloads.
 *   Decoders (gzip, COG tiles, quantized-mesh) and worker results usually
 *   allocate a fresh buffer that the returned view spans entirely; in
 *   that common case the buffer can be handed on zero-copy (to Cesium,
 *   to a `Response`, or across a worker boundary via transfer).
 *   Partial views (non-zero offset or trailing bytes) are copied into
 *   an exact-size `ArrayBuffer`.
 */
/**
 * Return `view`'s bytes as a standalone `ArrayBuffer`, copying only
 * when the view does not already span its whole (non-shared) buffer.
 *
 * @param view — any typed-array/DataView view over the bytes.
 * @returns an `ArrayBuffer` holding exactly the view's bytes. When the
 *          view spans its buffer, that buffer itself is returned
 *          (zero copy) — callers must treat it as transferable/shared
 *          accordingly and never mutate it if it is cached shared.
 */
declare function toStandaloneArrayBuffer(view: ArrayBufferView): ArrayBuffer;

/**
 * @module core/promise-lru-cache
 *
 * Purpose:
 *   The one promise-LRU implementation shared by every cache in the
 *   library (archive tile/leaf directories, COG sample and height tiles,
 *   PMTiles decoded bitmaps/meshes, Service Worker decompressed and
 *   metadata bodies, subtileset resolutions, external metadata texts).
 *   Before this module each of those sites hand-rolled the same
 *   Map-plus-recency-refresh-plus-eviction loop, with subtle drift
 *   (some forgot failure eviction, some forgot recency refresh).
 *
 * Data flow:
 *   caller -> `getOrLoad(key, producer)` -> cached promise or one
 *   producer invocation shared by every concurrent caller for `key`.
 *
 * Key design decisions / invariants:
 *   - Values are *promises*, stored before the producer settles, so
 *     concurrent requests for one key coalesce onto a single fetch /
 *     decode / decompression.
 *   - True LRU: a hit re-inserts the entry at the Map tail (most
 *     recent); inserting beyond `maxEntries` evicts least-recently-used
 *     entries first.
 *   - A rejected promise always evicts itself (failures are retried by
 *     the next caller, never replayed from cache).
 *   - {@link PromiseLruCacheOptions.isCacheable} additionally evicts
 *     resolved "absence" sentinels (`null`/`undefined` tiles) when the
 *     caller supplies it; by default every resolved value stays cached.
 *   - `maxEntries: 0` disables caching — `getOrLoad` then simply runs
 *     the producer. Negative values clamp to `0`.
 *   - `onEvict` fires when an entry leaves the cache for capacity or
 *     explicit-removal reasons (with the resolved value, or once a
 *     still-pending entry settles); it does not fire for the silent
 *     self-eviction of rejections/absences above. Use it to release
 *     native resources such as decoded `ImageBitmap`s. Callback errors
 *     are swallowed: eviction must never break a request path.
 */
/** Options for {@link PromiseLruCache}. See the module header for semantics. */
interface PromiseLruCacheOptions<V> {
    /**
     * Whether a resolved value may stay in the cache. Return `false` for
     * absence sentinels (`null`, `undefined`) so later calls retry.
     * Defaults to caching every resolved value.
     */
    isCacheable?: (value: V) => boolean;
    /**
     * Called with the resolved value when an entry is evicted for
     * capacity or explicitly removed (`delete`/`clear`/`deleteByPrefix`).
     * For a still-pending entry the call happens once it settles.
     */
    onEvict?: (value: V) => void;
}
/**
 * Bounded LRU cache of promises keyed by string. See the module header
 * for the invariants every previous hand-rolled cache now inherits.
 */
declare class PromiseLruCache<V> {
    private readonly map;
    private readonly maxEntries;
    private readonly isCacheable;
    private readonly onEvict?;
    /**
     * @param maxEntries — capacity in entries (`0` disables caching).
     * @param options — absence predicate and eviction hook (see header).
     */
    constructor(maxEntries: number, options?: PromiseLruCacheOptions<V>);
    /** Number of entries currently held. */
    get size(): number;
    /** Return whether `key` is currently cached without altering LRU order. */
    has(key: string): boolean;
    /**
     * The cached promise for `key`, if any — refreshing its recency.
     * Used by call sites that must distinguish hits from misses for
     * their own accounting before deciding to load.
     */
    get(key: string): Promise<V> | undefined;
    /**
     * Return the cached promise for `key`, or run `producer` once, cache
     * its promise, and return it. Synchronous producer throws are
     * normalised to rejections (and, with caching on, never stored).
     *
     * @param key — cache key (callers namespace via prefixes as needed).
     * @param producer — loads the value on a cache miss.
     */
    getOrLoad(key: string, producer: () => Promise<V>): Promise<V>;
    /**
     * Store a resolved value under `key`, refreshing recency and evicting
     * least-recently-used entries if over capacity. Useful when the value
     * is already known (e.g. a response body computed outside the cache).
     */
    set(key: string, value: V): void;
    /**
     * Remove `key` if present, notifying `onEvict`. Returns whether an
     * entry was present.
     */
    delete(key: string): boolean;
    /** Remove every entry whose key starts with `prefix`; returns the count. */
    deleteByPrefix(prefix: string): number;
    /**
     * Remove every entry for which `shouldRemove(key)` returns `true`,
     * notifying `onEvict` for each removed entry. Returns the removed count.
     */
    prune(shouldRemove: (key: string) => boolean): number;
    /** Drop every entry, notifying `onEvict` for each. */
    clear(): void;
    /** Remove one entry; optionally notify `onEvict` with its settled value. */
    private removeEntry;
}

/**
 * Cursor-based unsigned LEB128 varint decoder supporting full 64-bit values via BigInt.
 */
declare class VarintReader {
    private readonly buf;
    private pos;
    constructor(buf: Uint8Array);
    get offset(): number;
    get remaining(): number;
    /**
     * Read an unsigned LEB128 varint as `bigint`.
     */
    readBigInt(): bigint;
    /**
     * Read an unsigned LEB128 varint as a safe JS `number` (up to 53 bits).
     */
    readNumber(): number;
}

/**
 * Convert `(z, x, y)` tile coordinates to a PMTiles v3 Hilbert curve `tile_id` using 64-bit `BigInt`.
 * Safe for zoom levels z >= 16 where `tile_id` exceeds 2^32.
 */
declare function zxyToTileId(z: number, x: number, y: number): bigint;
/**
 * Convert a PMTiles v3 Hilbert curve `tile_id` (`BigInt`) back to `(z, x, y)`
 * tile coordinates. Safe for zoom levels z >= 16 where `tile_id` exceeds 2^32.
 */
declare function tileIdToZxy(tileId: bigint): {
    z: number;
    x: number;
    y: number;
};
/**
 * Flip Y coordinate between TMS (bottom-left origin) and XYZ (top-left origin).
 */
declare function flipY(z: number, y: number): number;

/**
 * Gzip detection and decompression helpers.
 *
 * PMTiles directories/metadata may be gzip-compressed internally; this
 * module sniffs the `0x1f 0x8b` magic bytes (so callers never need to trust
 * a declared flag alone) and decompresses with the platform
 * `DecompressionStream('gzip')` when available, falling back to a
 * caller-supplied decompressor otherwise.
 */

/**
 * Check if a byte buffer starts with the Gzip magic bytes (`0x1f 0x8b`).
 */
declare function isGzipBytes(data: Uint8Array | ArrayBuffer): boolean;
/**
 * Decompress a Gzip-compressed buffer using native `DecompressionStream('gzip')`
 * or an optional fallback decompressor.
 */
declare function decompressGzip(data: Uint8Array, fallback?: DecompressFn): Promise<Uint8Array>;
/**
 * Decompress an internal PMTiles block (directory or metadata) according to `internalCompression`.
 */
declare function decompressBlock(data: Uint8Array, compression: Compression, fallback?: DecompressFn): Promise<Uint8Array>;

/**
 * Zero-dependency Mapbox Vector Tile (MVT v2) Protobuf decoder.
 *
 * Role in the data flow: parses raw (uncompressed) `.mvt`/`.pbf` payloads from
 * `PMTilesArchive` into typed layers, features, properties, and ring/line/point
 * coordinates in tile-local `[0, extent]` space for `PMTilesVectorImageryProvider`.
 *
 * Design invariants:
 * - Implements the Protobuf wire format (`varint`, `64-bit`, `length-delimited`,
 *   `32-bit`) and MVT v2 command-integer geometry encoding (`MoveTo = 1`,
 *   `LineTo = 2`, `ClosePath = 7`, zigzag-encoded `dx`/`dy` deltas) without any
 *   external runtime dependency.
 * - Unknown Protobuf fields are skipped cleanly for forward compatibility.
 */
/** Geometry kind of a decoded MVT feature. */
type MvtGeometryType = 'Unknown' | 'Point' | 'LineString' | 'Polygon';
/** 2D coordinate in tile-local `[0, extent]` space. */
interface MvtPoint {
    x: number;
    y: number;
}
/** A single decoded vector feature inside an {@link MvtLayer}. */
interface MvtFeature {
    id?: number;
    type: MvtGeometryType;
    properties: Record<string, string | number | boolean>;
    geometry: MvtPoint[][];
}
/** A decoded Mapbox Vector Tile layer. */
interface MvtLayer {
    name: string;
    version: number;
    extent: number;
    features: MvtFeature[];
}
/**
 * Decode an uncompressed Mapbox Vector Tile (MVT v2) PBF payload into
 * structured {@link MvtLayer} objects.
 */
declare function decodeMvtTile(bytes: Uint8Array): MvtLayer[];

/**
 * @module core/copc
 *
 * Purpose:
 *   Zero-dependency HTTP `Range` prototype reader for Cloud Optimized Point
 *   Cloud (`.copc.laz`) headers, COPC `info` VLR, and octree hierarchy pages.
 *
 * Data flow:
 *   `RangeFetcher`
 *     -> `readCopcHeader(url, fetcher)` (LAS 1.4 375-byte header + VLRs)
 *     -> `queryCopcOctree(url, fetcher, header, bounds)` (32-byte hierarchy entries)
 *     -> intersecting octree chunk descriptors `{ level, x, y, z, offset, byteSize, pointCount }`
 *        ready for a LAZ decompressor (`laz-perf`) or `cesium-gpuTiler`.
 *
 * Design invariants:
 *   - Pure TypeScript, zero external WASM/LAZ dependencies.
 *   - Uses `BigInt` for 64-bit LAS/COPC file offsets.
 */

/** Parsed LAS 1.4 + COPC `info` VLR metadata. */
interface CopcHeader {
    versionMajor: number;
    versionMinor: number;
    headerSize: number;
    offsetToPointData: number;
    numberOfVlrs: number;
    pointDataRecordFormat: number;
    pointDataRecordLength: number;
    pointCount: bigint;
    scale: [number, number, number];
    offset: [number, number, number];
    min: [number, number, number];
    max: [number, number, number];
    copcInfo: {
        centerX: number;
        centerY: number;
        centerZ: number;
        halfSize: number;
        spacing: number;
        rootHierOffset: bigint;
        rootHierSize: bigint;
    };
}
/** One COPC octree hierarchy entry (32 bytes in the COPC spec). */
interface CopcHierarchyEntry {
    level: number;
    x: number;
    y: number;
    z: number;
    /** Byte offset of the LAZ chunk in the `.copc.laz` file (`-1n` for child page). */
    offset: bigint;
    byteSize: number;
    /** Number of points (`-1` indicates a child hierarchy page at `offset`/`byteSize`). */
    pointCount: number;
}
/** 3D axis-aligned bounding box in the COPC file's native CRS. */
interface CopcBounds3D {
    minX: number;
    minY: number;
    minZ: number;
    maxX: number;
    maxY: number;
    maxZ: number;
}
/**
 * Read the LAS 1.4 header and locate the COPC `info` VLR (`userId: 'copc'`,
 * `recordId: 1`) via HTTP `Range` requests.
 */
declare function readCopcHeader(url: string, fetcher: RangeFetcher): Promise<CopcHeader>;
/**
 * Parse a 32-byte-per-entry COPC hierarchy page and return all entries
 * intersecting `bounds` (recursing into child hierarchy pages when `pointCount === -1`).
 */
declare function queryCopcOctree(url: string, fetcher: RangeFetcher, header: CopcHeader, bounds: CopcBounds3D, options?: {
    maxNodes?: number;
}): Promise<CopcHierarchyEntry[]>;

/**
 * Zero-dependency STAC (SpatioTemporal Asset Catalog) Item parser and resolver
 * for Cloud Optimized GeoTIFFs (`CogImageryProvider`).
 *
 * Role in the data flow: fetches or parses a STAC Item JSON (Earth Search,
 * Planetary Computer, Sentinel-2 L2A, etc.), locates COG asset URLs (`visual`,
 * `red`, `green`, `blue`, `nir`) by asset key or `eo:bands` `common_name`, and
 * extracts `bbox` + `datetime` metadata without any external STAC library.
 *
 * Design invariants:
 * - Pure TypeScript, zero CesiumJS or DOM dependencies.
 * - Resolves relative asset `href`s against the STAC Item URL when provided.
 */
/** Minimal STAC Asset descriptor. */
interface StacAsset {
    href: string;
    type?: string;
    roles?: string[];
    'eo:bands'?: Array<{
        name?: string;
        common_name?: string;
    }>;
}
/** Minimal STAC Item JSON structure. */
interface StacItem {
    id?: string;
    bbox?: [number, number, number, number] | number[];
    properties?: {
        datetime?: string;
        [key: string]: unknown;
    };
    assets: Record<string, StacAsset>;
}
/** Resolved COG URLs and metadata extracted from a STAC Item. */
interface ResolvedStacCog {
    id?: string;
    datetime?: string;
    bbox?: [number, number, number, number];
    visualUrl?: string;
    redUrl?: string;
    greenUrl?: string;
    blueUrl?: string;
    nirUrl?: string;
}
/** Options for {@link parseStacItem} and {@link fromStacItem}. */
interface StacResolveOptions {
    /** Base URL used to resolve relative `asset.href` values. */
    baseUrl?: string;
    /** Custom `fetch` implementation for {@link fromStacItem}. */
    fetchImpl?: typeof fetch;
}
/**
 * Parse a STAC Item JSON object and extract COG asset URLs (`visual`, `red`,
 * `green`, `blue`, `nir`) plus `bbox` and `datetime`.
 */
declare function parseStacItem(item: StacItem, options?: StacResolveOptions): ResolvedStacCog;
/**
 * Fetch a STAC Item JSON by URL (or parse an in-memory `StacItem`) and resolve
 * its COG asset URLs for `CogImageryProvider` / `MultiCogImageryProvider`.
 */
declare function fromStacItem(urlOrItem: string | StacItem, options?: StacResolveOptions): Promise<ResolvedStacCog>;

/**
 * Parse the fixed 127-byte PMTiles v3 header from `buffer`.
 *
 * All offsets/lengths in the returned header are `bigint` byte values,
 * bounds/center coordinates are degrees, and `etag` (the response ETag
 * captured when the header bytes were fetched) is carried through so
 * later ranged reads can precondition on the same file version.
 *
 * @throws if the buffer is shorter than 127 bytes, has bad magic, or a
 *   spec version other than 3.
 */
declare function parseHeader(buffer: ArrayBuffer, etag?: string): PMTilesHeader;
/**
 * Deserialize a PMTiles directory (root or leaf) from its varint-encoded
 * bytes into entries sorted by Hilbert `tile_id`.
 *
 * Each entry's `offset` is a `bigint` byte offset, `length` is in bytes,
 * and `runLength` is a tile count (values > 1 mean consecutive tiles share
 * this payload plus implicit followers handled by the caller).
 */
declare function deserializeDirectory(buf: Uint8Array): DirEntry[];
/**
 * Binary-search directory `entries` for `tileId`.
 *
 * Returns the exact entry when present, otherwise the greatest entry with
 * `tileId` below the request (the floor entry, used to check `runLength`
 * coverage), or `null` when every entry is greater than `tileId`.
 */
declare function findDirEntry(entries: DirEntry[], tileId: bigint): DirEntry | null;
/**
 * Options for `PMTilesArchive`: an optional shared `RangeFetcher`,
 * `leafCacheSize` (decoded leaf directories kept in memory, default 256),
 * `tileCacheSize` (raw tile payloads kept in memory, default 128; `0`
 * disables), and an optional gzip fallback decompressor.
 */
interface PMTilesArchiveOptions {
    fetcher?: RangeFetcher;
    leafCacheSize?: number;
    tileCacheSize?: number;
    decompressGzip?: DecompressFn;
}
/**
 * Single PMTiles v3 archive reader using HTTP Range requests,
 * 16 KiB initial header+root_dir coalescing, and bounded LRU leaf_dir caching.
 */
declare class PMTilesArchive {
    readonly url: string;
    private readonly fetcher;
    /**
     * Leaf directories cached as promises: concurrent tile requests hitting
     * the same uncached leaf coalesce onto one Range fetch + decode.
     * Values resolve to `null` only when the leaf range cannot be read.
     */
    private readonly leafCache;
    /** Raw tile payloads cached as promises (`tileCacheSize` entries max). */
    private readonly tileCache;
    private readonly tileCacheSize;
    private readonly tileByteSizes;
    private tileCacheHits;
    private tileCacheMisses;
    private readonly decompressFallback?;
    private header;
    private rootEntries;
    private initialBuffer;
    private metadataCache;
    private initPromise;
    private stats;
    constructor(url: string, options?: PMTilesArchiveOptions);
    getStats(): SourceStats;
    private trackedFetchRange;
    /**
     * Invalidate all cached header, root directory, metadata, and leaf directories.
     */
    invalidate(): void;
    /** Clear all in-memory cached tile payloads for this archive. */
    clearTileCache(): void;
    /**
     * Prune in-memory cached tiles for which `keepPredicate(tileId)` returns `false`.
     */
    pruneTileCache(keepPredicate: (tileId: bigint) => boolean): {
        removed: number;
        kept: number;
    };
    /** Return in-memory tile cache entry count, exact payload bytes, and hit/miss counters. */
    getTileCacheStats(): {
        memoryEntries: number;
        memoryBytes: number;
        hits: number;
        misses: number;
    };
    getHeader(): Promise<PMTilesHeader>;
    getMetadata<T = Record<string, unknown>>(): Promise<T>;
    getTile(tileId: bigint): Promise<TileResponse | null>;
    /**
     * Resolve one tile by walking root → leaf directories and fetching its
     * payload range. Assumes `ensureInitialized()` has completed. Leaf
     * directories go through the promise LRU so concurrent walks needing
     * the same leaf share a single Range fetch.
     */
    private resolveTile;
    private ensureInitialized;
    private loadHeaderAndRoot;
    private withPreconditionRetry;
}

/**
 * @module core/cog-ifd
 *
 * Purpose:
 *   Low-level TIFF header / IFD (Image File Directory) parsing primitives for
 *   Cloud Optimized GeoTIFF (COG) files: endian-aware readers, IFD entry
 *   listing, and resolution of inline vs. offset-stored tag values.
 *
 * Data flow:
 *   first bytes of a COG (fetched via HTTP Range by `cog-decoder.ts`)
 *     -> header validation (byte order "II"/"MM", magic 42 classic or 43
 *        BigTIFF, first IFD offset) via `parseTiffHeader`
 *     -> `parseIfd` per IFD (main image + overview chain)
 *     -> `findIfdEntry` / `resolveIfdValue` per tag in `readCogMetadata`.
 *
 * Key design decisions / invariants:
 *   - Both byte orders are supported: every multi-byte read passes the
 *     file's `littleEndian` flag to DataView. Default parameters stay
 *     little-endian for backward compatibility with older callers/tests.
 *   - Classic TIFF IFD entries are 12 bytes: tag (uint16), type (uint16),
 *     count (uint32), value-or-offset (uint32). BigTIFF entries are 20
 *     bytes: count and value-or-offset become uint64. Values totalling
 *     <= 4 bytes (classic) or <= 8 bytes (BigTIFF) are stored inline in
 *     the value field (left-justified in file byte order); larger values
 *     are stored at the file offset given by that field.
 *   - `IfdEntry.valueBytes` keeps the raw value-field bytes so inline
 *     values (including a single DOUBLE) round-trip exactly even when the
 *     numeric `valueOffset` would lose precision above 2^53.
 *   - Pure TypeScript, no DOM/CesiumJS dependency (worker-safe).
 */

/** TIFF header size in bytes (classic): byte order (2) + magic (42) (2) + IFD offset (4). */
declare const TIFF_HEADER_SIZE = 8;
/** Size of one classic-TIFF IFD entry in bytes: tag(2) + type(2) + count(4) + value/offset(4). */
declare const IFD_ENTRY_SIZE = 12;
/** Size of one BigTIFF IFD entry in bytes: tag(2) + type(2) + count(8) + value/offset(8). */
declare const BIGTIFF_IFD_ENTRY_SIZE = 20;
/** Parsed TIFF/BigTIFF header facts needed by all downstream readers. */
interface TiffHeaderInfo {
    /** True for little-endian ("II"), false for big-endian ("MM"). */
    littleEndian: boolean;
    /** True for BigTIFF (magic 43). */
    isBigTiff: boolean;
    /** Byte offset of the first IFD. */
    firstIfdOffset: number;
    /** Bytes per IFD entry (12 classic, 20 BigTIFF). */
    entrySize: number;
    /** Inline value capacity in bytes (4 classic, 8 BigTIFF). */
    inlineSize: number;
}
/**
 * Parse and validate a TIFF header from its first bytes.
 *
 * @param bytes — at least 8 bytes (16 for BigTIFF) from the file start.
 * @returns header facts (endianness, flavour, first IFD offset).
 * @throws on unknown byte-order marker or magic other than 42/43.
 */
declare function parseTiffHeader(bytes: Uint8Array): TiffHeaderInfo;
/** Read an unsigned 64-bit integer as two 32-bit halves (exact up to 2^53). */
declare function readUint64(view: DataView, offset: number, littleEndian?: boolean): {
    low: number;
    high: number;
};
/**
 * Read an unsigned 16-bit integer from a DataView.
 *
 * @param view — DataView over the header buffer.
 * @param offset — byte offset of the value.
 * @param littleEndian — byte order (default true for backward compatibility).
 */
declare function readUint16(view: DataView, offset: number, littleEndian?: boolean): number;
/**
 * Read an unsigned 32-bit integer from a DataView.
 *
 * @param view — DataView over the header buffer.
 * @param offset — byte offset of the value.
 * @param littleEndian — byte order (default true for backward compatibility).
 */
declare function readUint32(view: DataView, offset: number, littleEndian?: boolean): number;
/**
 * Read an ASCII string from an ArrayBuffer at a given offset and length.
 * Used for the GDAL_NODATA tag (42113), stored as ASCII (may be NUL-terminated).
 *
 * @param buffer — header buffer.
 * @param offset — byte offset where the string starts.
 * @param length — number of bytes to read.
 */
declare function readAscii(buffer: ArrayBuffer, offset: number, length: number): string;
/**
 * Get the number of bytes occupied by one value of a TIFF data type.
 *
 * @param type — TIFF field type code (see `TiffType`).
 * @returns size in bytes (1 for unknown/ASCII types).
 */
declare function tiffTypeSize(type: TiffType): number;
/**
 * Resolve the effective value(s) of an IFD entry. If the value fits in the
 * inline capacity (4 bytes classic, 8 BigTIFF — pass `inlineSize`), it is
 * decoded from the entry's raw value-field bytes; otherwise `valueOffset`
 * is a file offset where the actual values begin in `buffer`.
 *
 * @param buffer — header buffer containing offset-stored values.
 * @param entry — the IFD entry to resolve.
 * @param littleEndian — file byte order (default true).
 * @param inlineSize — inline capacity in bytes (default 4).
 * @returns numeric values decoded per the entry's TIFF type, plus whether
 *          they were read via a file offset (`isOffset`).
 */
declare function resolveIfdValue(buffer: ArrayBuffer, entry: IfdEntry, littleEndian?: boolean, inlineSize?: number): {
    values: number[];
    isOffset: boolean;
};
/**
 * Decode `count` numeric tag values from a standalone byte slice that starts
 * exactly at the values (no file offset involved). Used by
 * `readCogMetadata` for tag arrays (TileOffsets, ColorMap, georeferencing…)
 * fetched on demand via HTTP Range when they lie outside the initial 8 KiB
 * header window — e.g. the 36000×36000 ESA WorldCover COGs, whose tile-offset
 * arrays alone exceed the first window.
 *
 * @param bytes — slice holding exactly the encoded values, in file byte order.
 * @param type — TIFF field type code of the values.
 * @param count — number of values to decode.
 * @param littleEndian — file byte order (default true).
 * @returns decoded numbers in file order.
 */
declare function decodeIfdValues(bytes: Uint8Array, type: TiffType, count: number, littleEndian?: boolean): number[];
/**
 * Parse all IFD entries starting at `ifdOffset`.
 * Classic TIFF layout: uint16 entry count, then `count` 12-byte entries.
 * BigTIFF layout: uint64 entry count, then `count` 20-byte entries.
 *
 * @param buffer — header buffer.
 * @param ifdOffset — byte offset of the IFD.
 * @param littleEndian — file byte order (default true).
 * @param isBigTiff — true for BigTIFF files (default false).
 * @returns entries in file order (tags are sorted ascending per TIFF spec).
 */
declare function parseIfd(buffer: ArrayBuffer, ifdOffset: number, littleEndian?: boolean, isBigTiff?: boolean): IfdEntry[];
/**
 * Find an IFD entry by tag number.
 *
 * @param entries — entries of one IFD (from `parseIfd`).
 * @param tag — TIFF tag number (e.g. 256 for ImageWidth).
 * @returns the entry, or `undefined` when the tag is absent.
 */
declare function findIfdEntry(entries: IfdEntry[], tag: number): IfdEntry | undefined;

/**
 * @module core/cog-decompress
 *
 * Purpose:
 *   Decompression of individual COG internal tile byte blocks, according to
 *   the TIFF Compression tag (259). This is the first step of tile decoding,
 *   before predictor undo (see `cog-predictor.ts`) and pixel conversion.
 *
 * Data flow:
 *   raw tile bytes (fetched via HTTP Range)
 *     -> `decompressTile(raw, compression)`
 *     -> decompressed bytes (still predictor-encoded, if any)
 *     -> predictor undo + pixel conversion in `cog-decoder.ts`.
 *
 * Key design decisions / invariants:
 *   - Supported stream compressions: None (1), LZW (5, TIFF variant — the
 *     GDAL COG default), Deflate (8 and legacy 32946), PackBits (32773)
 *     and ZSTD (50000) when the runtime exposes a native `zstd`
 *     DecompressionStream. JPEG (7) and WebP (50001) are decoded to pixels
 *     by `cog-image-codecs.ts` and routed by `cog-samples.ts`; CCITT fax
 *     currently fails there with an explicit not-implemented message, as
 *     do LZMA and the other exotic codes (named precisely here).
 *   - Deflate/ZSTD use the native `DecompressionStream` API (Chrome/Edge
 *     115+, Firefox 118+, Safari 17+ for deflate); no pako dependency.
 *   - All functions are pure (no DOM, no CesiumJS) so they can run in a
 *     Service Worker or Web Worker.
 */

/**
 * Decompress tile data according to the COG compression type (tag 259).
 * JPEG/WebP tiles are decoded to pixels by the caller (`cog-samples.ts`
 * via `cog-image-codecs.ts`), and CCITT tiles currently fail explicitly
 * there as well; passing those codes here throws a clear routing error.
 *
 * @param raw — compressed tile bytes as fetched via HTTP Range.
 * @param compression — TIFF compression code.
 * @returns decompressed bytes (predictor-encoded if a predictor is set).
 * @throws for unsupported compressions (clear message naming the codec).
 */
declare function decompressTile(raw: Uint8Array, compression: TiffCompression): Promise<Uint8Array>;

/**
 * @module core/runtime-support
 *
 * Purpose:
 *   Runtime capability probes for the browser APIs this library relies on,
 *   with one deliberate focus: ZSTD decompression. COG internal tiles may
 *   use TIFF compression 50000 (ZSTD) — see `cog-decompress.ts` — but that
 *   codec is only available where the runtime exposes a native
 *   `DecompressionStream('zstd')` (Chrome/Edge recent versions; absent in
 *   Firefox and Safari as of writing). There is intentionally **no** WASM
 *   fallback: applications should detect the gap up front (this module)
 *   and either warn the user or re-encode such COGs with GDAL
 *   (`gdal_translate -co COMPRESS=DEFLATE`), rather than paying a decoder
 *   download for every visitor.
 *
 * Data flow:
 *   application / demo page at startup
 *     -> `detectRuntimeCapabilities()` (or the narrower `isZstdSupported()`)
 *     -> branching on the returned booleans (feature matrix UI, codec
 *        pre-flight checks, graceful degradation messages).
 *
 * Key design decisions / invariants:
 *   - Probes are pure feature tests: they never fetch, decode tile data, or
 *     mutate the passed scope. The `zstd`/`gzip`/`deflate` probes construct
 *     a throwaway `DecompressionStream` — construction is the documented
 *     support signal (unsupported formats throw synchronously).
 *   - No caching: constructing probe streams is cheap, and never caching
 *     keeps the result truthful if a host page stubs globals (tests do).
 *   - The optional `scope` parameter exists for unit tests and exotic
 *     hosts (workers expose a different global); production callers use
 *     the default `globalThis`.
 *   - Every probe is exception-safe: any access that throws (locked-down
 *     engines, privacy modes) reports `false` instead of propagating.
 */
/** Minimal structural view of the globals these probes look at. */
interface RuntimeCapabilitiesScope {
    /** `DecompressionStream` constructor, when the runtime provides one. */
    DecompressionStream?: new (format: string) => unknown;
    /** `createImageBitmap` function (JPEG/WebP COG tiles, PMTiles imagery). */
    createImageBitmap?: unknown;
    /** `OffscreenCanvas` constructor (worker-side bitmap composition). */
    OffscreenCanvas?: unknown;
    /** `indexedDB` factory (persistent COG tile cache). */
    indexedDB?: unknown;
    /** `navigator` object (Service Worker registration lives here). */
    navigator?: {
        serviceWorker?: unknown;
    };
    /** `Worker` constructor (Phase 3 off-main-thread COG decoding). */
    Worker?: unknown;
    /** `crossOriginIsolated` global (COOP/COEP deployment context flag). */
    crossOriginIsolated?: boolean;
}
/**
 * Snapshot of the host capabilities `cesium-pmtiles` can exploit.
 *
 * `gzip`/`deflate` back PMTiles archive/tile decompression and COG Deflate
 * tiles; `zstd` gates TIFF compression 50000 only. `createImageBitmap` is
 * required for JPEG/WebP-compressed COG tiles and PMTiles imagery bitmaps;
 * `offscreenCanvas` enables worker-side `ImageBitmap` transfer;
 * `indexedDb` enables the persistent COG cache; `serviceWorker` enables
 * Mode A (SW) PMTiles routing; `webWorker` enables Phase 3 decoding.
 */
interface RuntimeCapabilities {
    decompressionStream: boolean;
    gzip: boolean;
    deflate: boolean;
    zstd: boolean;
    createImageBitmap: boolean;
    offscreenCanvas: boolean;
    indexedDb: boolean;
    serviceWorker: boolean;
    webWorker: boolean;
    crossOriginIsolated: boolean;
}
/**
 * Test whether this runtime can decompress ZSTD-compressed COG tiles
 * (TIFF compression 50000) natively via `DecompressionStream('zstd')`.
 *
 * This is the pre-flight check applications should run before offering a
 * ZSTD COG to `CogImageryProvider`/`CogTerrainProvider`: where it returns
 * `false`, those providers fail tile decoding with an explicit
 * re-encode-with-GDAL error (see `cog-decompress.ts`).
 *
 * @param scope — global scope to probe (defaults to `globalThis`); tests
 *   and non-window hosts pass their own.
 * @returns `true` iff `DecompressionStream('zstd')` can be constructed.
 */
declare function isZstdSupported(scope?: RuntimeCapabilitiesScope): boolean;
/**
 * Probe the full set of host capabilities this library can exploit (see
 * {@link RuntimeCapabilities}). Each field is an independent boolean so
 * callers can render a feature matrix or degrade individual features.
 *
 * @param scope — global scope to probe (defaults to `globalThis`).
 * @returns a fresh capabilities snapshot (never cached, never throws).
 */
declare function detectRuntimeCapabilities(scope?: RuntimeCapabilitiesScope): RuntimeCapabilities;

/**
 * @module core/host-diagnostic
 *
 * Purpose:
 *   Pre-flight check for a static file host that will serve a PMTiles
 *   archive or COG to this library: one small HTTP Range request is issued
 *   and the response is graded on exactly the properties the streaming
 *   code depends on. This answers the most common self-hosting question —
 *   "why does my archive/COG fail to load from my server?" — before the
 *   full viewer experience fails cryptically.
 *
 * Data flow:
 *   application / demo playground "test my host" button
 *     -> `diagnoseRangeHost(url)`
 *     -> one `Range: bytes=0-1023` GET (1024 bytes max, no tile payload)
 *     -> structured {@link HostDiagnosticReport} for display or branching.
 *
 * Key design decisions / invariants:
 *   - The graded essentials are a `206 Partial Content` status and a
 *     `Content-Range` header: `RangeFetcher` slicing relies on the server
 *     honouring byte ranges, and `Content-Range` is how totals are learned
 *     when `Content-Length` describes only the slice. `Accept-Ranges`,
 *     slice `Content-Length` and `ETag` are reported as advisories —
 *     some hosts omit them while still serving correct ranges.
 *   - A rejected fetch is reported, not thrown: in a browser the usual
 *     cause is CORS (cross-origin reads require
 *     `Access-Control-Allow-Origin` *and* the response headers this
 *     library reads exposed via `Access-Control-Expose-Headers`); the
 *     report keeps the original error message for display.
 *   - Same-origin URLs work too (no CORS involved) — the demo server and
 *     GitHub Pages both pass every essential check.
 *   - The response body is read and discarded (bounded by the 1024-byte
 *     range ask) to prove the bytes are actually readable cross-origin.
 */
/** Stable identifiers for the individual diagnostic checks. */
type HostDiagnosticCheckId = 'reachable' | 'rangeStatus' | 'contentRange' | 'acceptRanges' | 'contentLength' | 'etag' | 'bodyReadable';
/** One graded property of the host's Range response. */
interface HostDiagnosticCheck {
    /** Stable machine-readable check identifier (for UI icon ordering). */
    id: HostDiagnosticCheckId;
    /** Human-readable check name. */
    label: string;
    /** Whether the property is satisfactory (`true` = pass). */
    ok: boolean;
    /** Evidence string: the observed header/status, or why it failed. */
    detail: string;
}
/**
 * Result of {@link diagnoseRangeHost}. `ok` is the strict verdict for
 * streaming use (HTTP 206 + `Content-Range` + readable body); advisory
 * checks (`acceptRanges`, `contentLength`, `etag`) do not affect it.
 */
interface HostDiagnosticReport {
    /** The exact URL that was probed. */
    url: string;
    /** Overall verdict: `true` iff the host can serve Range-streamed data. */
    ok: boolean;
    /** HTTP status of the probe response, or `null` when the fetch failed. */
    status: number | null;
    /** Per-property checks, in display order. */
    checks: HostDiagnosticCheck[];
}
/**
 * Probe a static host with a single 1 KiB Range request and grade the
 * response for PMTiles/COG streaming suitability.
 *
 * @param url — archive/COG URL (absolute or relative to the page).
 * @param fetchImpl — fetch implementation to use (defaults to the global
 *   `fetch`); injectable for tests and non-DOM hosts.
 * @returns a diagnostic report; never rejects — transport/CORS failures
 *   are reported as failing checks with the original error message.
 */
declare function diagnoseRangeHost(url: string, fetchImpl?: typeof fetch): Promise<HostDiagnosticReport>;

/**
 * @module core/cog-image-codecs
 *
 * Purpose:
 *   Decode JPEG- (TIFF compression 7 / OJPEG 6) and WebP-compressed (50001)
 *   TIFF tiles with the browser's native image decoder (`createImageBitmap`),
 *   returning raw RGBA bytes that the samples pipeline then treats as
 *   8-bit samples. These codecs store finished images, not a byte stream,
 *   so they cannot go through `decompressTile` + predictor undo (their
 *   predictor is always 1 in practice).
 *
 * Data flow:
 *   raw tile bytes (HTTP Range)
 *     -> optional JPEG table (tag 347) splicing
 *     -> `createImageBitmap(Blob)` (Chromium/Firefox/Safari; also workers)
 *     -> RGBA bytes -> channel extraction in `cog-samples.ts`.
 *
 * Key design decisions / invariants:
 *   - JPEG tables (tag 347): when present and the tile stream lacks its own
 *     SOI, the tables segment is spliced: `FFD8 <tables> <tile> FFD9`.
 *     GDAL/libtiff writes complete interchange streams per tile, in which
 *     case the spliced copy is still a valid JPEG (duplicate DQT/DHT
 *     segments are legal).
 *   - Decoding requires a browser/worker runtime with `createImageBitmap`;
 *     in Node.js (unit tests) calls fail with an explicit message instead
 *     of a confusing ReferenceError.
 *   - Pure core module: only DOM types used are Blob/createImageBitmap,
 *     both available in dedicated workers.
 */

/** True when this runtime can decode JPEG/WebP tiles via createImageBitmap. */
declare function supportsImageCodecs(): boolean;
/**
 * Splice JPEG tables (tag 347) into an abbreviated JPEG tile stream.
 * Returns the original bytes unchanged when no tables are supplied.
 *
 * @param tileBytes — compressed JPEG tile bytes as stored in the TIFF.
 * @param jpegTables — optional tag-347 payload (may itself start with SOI).
 */
declare function spliceJpegTables(tileBytes: Uint8Array, jpegTables?: Uint8Array): Uint8Array;
/**
 * Decode one JPEG/WebP TIFF tile into RGBA bytes via createImageBitmap.
 *
 * @param raw — tile bytes as stored in the file.
 * @param compression — TIFF compression code (7 JPEG or 50001 WebP).
 * @param jpegTables — optional TIFF tag-347 payload for abbreviated JPEG.
 * @returns decoded pixels: `{width, height, rgba}` (RGBA8, row-major).
 * @throws when createImageBitmap is unavailable (e.g. Node.js tests).
 */
declare function decodeImageTileBytes(raw: Uint8Array, compression: TiffCompression, jpegTables?: Uint8Array): Promise<{
    width: number;
    height: number;
    rgba: Uint8ClampedArray;
}>;

/**
 * @module core/cog-predictor
 *
 * Purpose:
 *   Undo TIFF predictors (tag 317) on decompressed COG tile bytes, before
 *   pixel/sample conversion in `cog-decoder.ts`.
 *
 * Background (zero-prerequisite summary):
 *   Elevation and imagery tiles are smooth, so encoders often store
 *   *differences* between neighbouring pixels instead of raw values — small
 *   numbers compress much better with Deflate. Predictor 2 does this for
 *   integer samples; predictor 3 does the equivalent for floating-point
 *   samples by first splitting each sample into byte planes (all the
 *   most-significant bytes, then the next, ...), which makes the smooth
 *   mantissa/exponent bytes difference efficiently.
 *
 * Data flow:
 *   decompressed bytes (`cog-decompress.ts`)
 *     -> `undoPredictor2` or `undoPredictor3Bytes` (this module)
 *     -> raw samples (RGBA bytes, or numeric heights).
 *
 * Key design decisions / invariants:
 *   - Predictor 1 (none) is handled by callers (no transform needed).
 *   - Differencing restarts at every row (TIFF spec) — verified byte-for-byte
 *     against GDAL-generated COGs in `tests/cog-decoder.test.ts` and
 *     `tests/cog-all-tiffs.test.ts`.
 *   - Predictor 2 is undone on typed samples in the caller's byte order:
 *     callers byte-swap big-endian data to little-endian first (differencing
 *     modulo 2^n commutes with byte swapping of the stored differences).
 *   - Predictor 3 follows libtiff's `fpAcc`/`fpDiff` exactly, generalised
 *     to any sample count and both planar configurations:
 *       * chunky: accumulation stride = samplesPerPixel (samples of one
 *         pixel plane together), de-planing over `width * samplesPerPixel`
 *         sample values per row;
 *       * planar-separate: accumulation stride = 1 within one plane row.
 *     The output is normalised to little-endian sample bytes regardless of
 *     the file byte order (plane 0 always holds the most-significant byte),
 *     so callers can reinterpret it directly. Verified against GDAL
 *     fixtures: single/multi-band, chunky/planar, LE/BE, Float32/Float64/
 *     half-float.
 *   - All functions are pure TypeScript (no DOM / CesiumJS dependency).
 */
/**
 * Undo TIFF Predictor 2 (horizontal differencing) for integer samples.
 *
 * Each row is processed independently: sample `i` (for `i >= samplesPerPixel`)
 * stores `value[i] - value[i - samplesPerPixel]`, so decoding is a cumulative
 * sum with stride `samplesPerPixel`, wrapping modulo the sample width. The
 * signedness of the samples is irrelevant because wrapping (mod 2^n)
 * arithmetic is identical for signed and unsigned types.
 *
 * The input bytes are interpreted as little-endian samples (native typed
 * arrays); big-endian files must be byte-swapped by the caller first.
 *
 * @param data — decompressed tile bytes (not mutated).
 * @param width — tile width in pixels.
 * @param height — tile length in pixels (rows).
 * @param samplesPerPixel — samples per pixel (stride of the differencing).
 * @param bytesPerSample — 1, 2, 4 or 8.
 * @returns a new Uint8Array with differencing undone (same byte layout).
 */
declare function undoPredictor2(data: Uint8Array, width: number, height: number, samplesPerPixel: number, bytesPerSample: number): Uint8Array;
/**
 * Undo TIFF Predictor 3 (floating-point predictor) into little-endian
 * sample bytes. Generalisation of libtiff's `fpAcc` to `samplesPerPixel`
 * samples per pixel and to planar-separate planes.
 *
 * Encoding (TIFF Technical Note 3 / libtiff `fpDiff`): per row, the bytes
 * of every sample are split into planes (plane 0 = most-significant byte),
 * the planes are concatenated, and the concatenated stream is differenced
 * with stride `samplesPerPixel` (chunky) or 1 (one plane at a time).
 * Decoding is the exact inverse: per row, cumulative-sum the concatenated
 * planes with the same stride, then scatter plane `p` into byte
 * `bytesPerSample - 1 - p` of each little-endian sample — valid for both
 * file byte orders because plane 0 is always the most-significant byte.
 *
 * @param data — decompressed tile bytes (not mutated).
 * @param width — tile width in pixels.
 * @param height — tile length in pixels (rows).
 * @param samplesPerPixel — samples in one row group (1 for a separate plane).
 * @param bytesPerSample — 2 (half), 4 (float32) or 8 (float64).
 * @returns little-endian sample bytes, length `width*height*samplesPerPixel*bytesPerSample`.
 * @throws if the data length is truncated.
 */
declare function undoPredictor3Bytes(data: Uint8Array, width: number, height: number, samplesPerPixel: number, bytesPerSample: number): Uint8Array;
/**
 * Undo TIFF Predictor 3 for single-band Float32 into a Float32Array.
 * Kept for backward compatibility; prefer `undoPredictor3Bytes` for
 * multi-sample or non-Float32 data.
 *
 * @param data — decompressed tile bytes (not mutated), length `width*height*4`.
 * @param width — tile width in pixels.
 * @param height — tile length in pixels (rows).
 * @param samplesPerPixel — must be 1.
 * @returns Float32 heights, row-major, length `width*height`.
 * @throws if `samplesPerPixel !== 1` or the data length is truncated.
 */
declare function undoPredictor3(data: Uint8Array, width: number, height: number, samplesPerPixel: number): Float32Array;

/**
 * @module core/cog-rgba
 *
 * Purpose:
 *   Convert decoded typed TIFF samples (`DecodedSamplesTile` from
 *   `cog-samples.ts`) into RGBA bytes for imagery rendering.
 *
 * Data flow:
 *   `fetchTypedTileSamples` (cog-samples.ts) -> `convertTileToRgba` (here)
 *     -> `decodeCogTile` RGBA output (cog-decoder.ts).
 *
 * Key design decisions / invariants:
 *   - Samples are assumed chunky (already de-interleaved).
 *   - Photometrics: palette (ColorMap), grayscale (+alpha), RGB(A), CMYK
 *     (Separated), YCbCr (BT.601) and CIELAB (D65 -> sRGB).
 *   - Value scaling follows the samples' effective typing: sub-byte ranges,
 *     signed ranges, normalised floats and stretched unsigned integers.
 */

/**
 * Convert typed tile samples into a Uint8ClampedArray RGBA array.
 * Handles: palette (ColorMap, any index depth), grayscale (BlackIsZero /
 * WhiteIsZero), gray+alpha, RGB, RGB+alpha (ExtraSamples = 1/2), CMYK
 * (photometric Separated), YCbCr (BT.601) and CIELAB — at sub-byte, 8-bit,
 * 16-bit (stretched), 32/64-bit integer and float depths.
 * Assumes samples are already de-interleaved to chunky order.
 *
 * @param samples — decoded tile samples from `fetchTypedTileSamples`.
 * @param photometric — TIFF PhotometricInterpretation of the COG.
 * @param colorMap — optional TIFF ColorMap (tag 320): `3 * 2^bits` uint16
 *        values (0–65535) in R, G, B plane order, used when photometric is Palette.
 * @param uint16StretchMax — sample value mapped to 255 for >8-bit unsigned
 *        integer samples (name kept for backward compatibility).
 * @param extraSamples — optional ExtraSamples: pass when the caller knows
 *        the fourth sample is alpha; defaults to the tile's own record,
 *        or "sample 4 is alpha" for RGB(A) tiles.
 */
declare function convertTileToRgba(samples: DecodedSamplesTile, photometric: PhotometricInterpretation, colorMap?: number[], uint16StretchMax?: number, extraSamples?: number[]): Uint8ClampedArray;

/**
 * @module core/cog-samples
 *
 * Purpose:
 *   Typed-sample tile fetching for COG decoding: Range-fetch the internal
 *   block(s) of one tile, decompress, undo the TIFF predictor, de-interleave
 *   planar-separate planes, and reinterpret the bytes as typed samples.
 *   (RGBA conversion lives in `cog-rgba.ts` and is re-exported here.)
 *
 * Data flow:
 *   `decodeCogTileSamples` / `decodeCogTile` / `decodeCogTileFloat32`
 *   (cog-decoder.ts) -> `fetchTypedTileSamples` (this module)
 *     -> typed samples for band composition (`cog-rasterizer.ts`), RGBA
 *        conversion (`cog-rgba.ts`), or heights (terrain).
 *
 * Key design decisions / invariants:
 *   - Layouts: tiled and stripped; chunky and planar-separate (blocks are
 *     plane-major in the file: all blocks of plane 0, then plane 1, ...).
 *   - Byte orders: samples are read in the file's byte order; predictor 3
 *     output is always little-endian (see `cog-predictor.ts`).
 *   - Sample formats: sub-byte unsigned (1/2/4 bits, unpacked per row with
 *     FillOrder-aware bit order), 8/16/32/64-bit unsigned/signed integers,
 *     Float32/Float64 and half-float (converted to Float32). Mixed
 *     bits-per-sample across channels is rejected with a clear error.
 *   - JPEG (7) / WebP (50001) tiles are decoded to pixels by
 *     `cog-image-codecs.ts` and never predictor-undone; CCITT fax tiles
 *     currently fail with an explicit not-implemented message.
 *   - Pure TypeScript — no CesiumJS dependency (worker-safe).
 */

/** Any typed sample array this module can produce. */
type TileSampleData = Uint8Array | Int8Array | Uint16Array | Int16Array | Uint32Array | Int32Array | Float32Array | Float64Array;
/**
 * Compute the index of a COG internal tile for a given (tileX, tileY) in the
 * COG's own tile grid. Tiles are stored row-major.
 */
declare function cogTileIndex(width: number, tileWidth: number, tileLength: number, tileX: number, tileY: number): number;
/**
 * Range-fetch the raw (still compressed) bytes of one internal block.
 *
 * @param url — COG file URL (for Range fetches).
 * @param rangeFetcher — RangeFetcher instance for HTTP Range requests.
 * @param offsets — block offsets for the chosen level (bytes).
 * @param byteCounts — compressed byte counts per block.
 * @param blockIndex — index into `offsets`/`byteCounts` (file order).
 */
declare function fetchRawCogTile(url: string, rangeFetcher: RangeFetcher, offsets: number[], byteCounts: number[], blockIndex: number): Promise<Uint8Array>;
/**
 * Fetch one internal block via HTTP Range and decompress it with the
 * stream codecs (None/LZW/Deflate/PackBits/ZSTD). The returned bytes are
 * still predictor-encoded if a predictor is set. JPEG/WebP/CCITT blocks
 * are routed by `fetchTypedTileSamples` instead and throw here.
 */
declare function fetchDecompressedCogTile(url: string, rangeFetcher: RangeFetcher, metadata: TiffMetadata, offsets: number[], byteCounts: number[], tileIndex: number): Promise<Uint8Array>;
/**
 * Fetch one internal block and return its raw typed samples (chunky order):
 * Range fetch(es), decompression (or native image decode for JPEG/WebP),
 * predictor undo, planar de-interleaving and typed conversion — shared by
 * `decodeCogTileSamples` (raw values) and `decodeCogTile` (RGBA bytes).
 *
 * @param overview — optional reduced-resolution level to decode instead.
 */
declare function fetchTypedTileSamples(url: string, rangeFetcher: RangeFetcher, metadata: TiffMetadata, cogTileX: number, cogTileY: number, overview?: CogOverview): Promise<DecodedSamplesTile>;
/**
 * Decode a single COG internal tile into raw typed samples (no colour
 * conversion). This is the entry point for composing imagery from separate
 * single-band COGs — e.g. Sentinel-2 B04/B03/B02 uint16 reflectance bands —
 * where the caller applies its own stretch (see `cog-resample.ts`).
 *
 * @param url — COG file URL (for Range fetches).
 * @param rangeFetcher — RangeFetcher instance for HTTP Range requests.
 * @param metadata — parsed TIFF metadata.
 * @param cogTileX — X position in pixels within the full COG image.
 * @param cogTileY — Y position in pixels within the full COG image.
 * @param overview — optional reduced-resolution level to decode instead.
 * @returns typed samples in chunky row-major order (see `DecodedSamplesTile`).
 */
declare function decodeCogTileSamples(url: string, rangeFetcher: RangeFetcher, metadata: TiffMetadata, cogTileX: number, cogTileY: number, overview?: CogOverview): Promise<DecodedSamplesTile>;

/**
 * @module core/cog-geo
 *
 * Purpose:
 *   Georeferencing and resolution-selection helpers for COG streaming:
 *   COG bounds in degrees, geographic-extent -> COG-pixel mapping (exact via
 *   ModelPixelScale/ModelTiepoint tags, with a linear fallback), and
 *   overview (pyramid level) selection per requested resolution.
 *
 * Data flow:
 *   `TiffMetadata` (from `cog-decoder.ts: readCogMetadata`)
 *     -> `getCogBounds` / `cogExtentToPixels` / `selectOverview`
 *     -> Cesium providers decide which internal tiles + Range requests to make.
 *
 * Key design decisions / invariants:
 *   - Georeferencing comes from tags 33550 + 33922, interpreted in the COG's
 *     CRS (`metadata.crs`, defaulting to EPSG:4326 degrees): projected COGs
 *     such as Sentinel-2 (UTM metres) work through `getCogLonLatBounds` and
 *     `projectLonLat`. Pixel coordinates follow the TIFF convention: (0, 0)
 *     is the top-left corner, X grows east, Y grows south.
 *   - `selectOverview` picks the coarsest resolution that still meets the
 *     desired width (full resolution = `undefined`).
 *   - Pure math on metadata — no DOM, no CesiumJS, no network.
 */

/**
 * Choose the COG resolution level best suited for a desired pixel width
 * across the full image extent. Returns `undefined` for full resolution.
 *
 * Rule: consider the candidate resolutions [full width, ...overview widths].
 * Pick the *smallest* candidate that is still >= `desiredWidthPixels`
 * (the coarsest resolution that does not under-sample the request). If no
 * overview qualifies — i.e. the desired width is larger than every
 * overview — full resolution is returned (`undefined`), since it is the
 * only candidate meeting the request.
 *
 * Example (full=1024, overviews=[512, 256]):
 *   desired 1024 -> full (undefined); 800 -> full (undefined);
 *   300 -> 512-wide overview; 100 -> 256-wide overview.
 */
declare function selectOverview(metadata: TiffMetadata, desiredWidthPixels: number): CogOverview | undefined;
/**
 * Effective CRS of a COG: the GeoKey-derived CRS when present, EPSG:4326
 * otherwise (older/minimal COGs often omit the GeoKey directory).
 */
declare function getCogCrs(metadata: TiffMetadata): CogCrs;
/**
 * Native pixel size (native units per pixel, e.g. metres for UTM, degrees
 * for EPSG:4326) of a resolution level: full resolution when `overview` is
 * `undefined`, otherwise scaled by the width ratio between levels.
 * Returns `undefined` without usable georeferencing (tag 33550).
 */
declare function nativePixelSizeAtLevel(metadata: TiffMetadata, overview?: CogOverview): {
    x: number;
    y: number;
} | undefined;
/**
 * Choose the coarsest overview whose native pixel size is still <= the
 * requested native pixel size (e.g. the Cesium tile's ground resolution in
 * metres), or full resolution (`undefined`) when even the full-resolution
 * pixel is coarser than requested. Units-agnostic: native units per pixel.
 */
declare function selectOverviewByNativePixelSize(metadata: TiffMetadata, targetPixelSize: number): CogOverview | undefined;
/**
 * Longitude/latitude bounds (degrees) of a COG, for any supported CRS.
 * Geographic COGs return `getCogBounds` directly; projected COGs are
 * unprojected by sampling points along the native edges (the coverage is a
 * rotated rectangle in lon/lat, so corners alone would under-estimate it).
 * Returns `undefined` without georeferencing.
 */
declare function getCogLonLatBounds(metadata: TiffMetadata): {
    west: number;
    south: number;
    east: number;
    north: number;
} | undefined;
/**
 * Bounds of a georeferenced COG in its **native** CRS units (degrees for
 * EPSG:4326, metres for UTM): derived from `origin` (top-left corner) and
 * `pixelScale`. For longitude/latitude bounds of projected COGs use
 * `getCogLonLatBounds` instead. Returns `undefined` when the COG has no
 * usable georeferencing tags (33550/33922).
 */
declare function getCogBounds(metadata: TiffMetadata): {
    west: number;
    south: number;
    east: number;
    north: number;
} | undefined;
/**
 * Convert a geographic extent (degrees) into COG pixel coordinates for the
 * resolution level of size `imgWidth` × `imgHeight` (full image or an
 * overview). Pixel coordinates follow the TIFF convention: (0, 0) is the
 * top-left corner, X grows east, Y grows south; fractional values address
 * pixel corners, so pixel centres are at integer + 0.5.
 *
 * Preferred path uses the exact georeferencing (ModelPixelScale 33550 +
 * ModelTiepoint 33922). Fallback linearly maps over `fallbackRectangle`
 * (or the COG bounds / whole world when georeferencing is absent).
 */
declare function cogExtentToPixels(metadata: TiffMetadata, extent: {
    west: number;
    south: number;
    east: number;
    north: number;
}, imgWidth: number, imgHeight: number, fallbackRectangle?: {
    west: number;
    south: number;
    east: number;
    north: number;
}): {
    minX: number;
    minY: number;
    maxX: number;
    maxY: number;
};
/**
 * Inward epsilon (degrees, ~1.1 cm) applied to every edge of a Cesium
 * coverage rectangle. CesiumJS crashes in
 * `ImageryLayer._createTileImagerySkeletons` when a provider edge lies
 * *exactly* on a terrain tile boundary (classic case: an EPSG:4326 COG
 * starting at latitude 0 — the equator is always a GeographicTilingScheme
 * tile boundary): for the terrain tile on the other side, Cesium clamps
 * the imagery rectangle to a degenerate line, the subsequent
 * `Rectangle.intersection` returns `undefined`, and
 * `WebMercatorTilingScheme.rectangleToNativeRectangle(undefined)` throws
 * `Cannot read properties of undefined (reading 'west')`, halting
 * rendering. Counterexample: `test_webp.tif` spans lon 0..64 / lat 0..64
 * and crashed the demo viewer exactly this way. Insetting each edge by
 * a negligible epsilon keeps every clamped intersection one tile-row /
 * one tile-column inside the provider extent, so intersections stay
 * non-degenerate. Pixel mapping uses the exact COG bounds, so no
 * imagery is lost beyond this ~1 cm rim.
 */
declare const RECTANGLE_EDGE_EPSILON_DEGREES = 1e-7;
/**
 * Return `bounds` shrunk inward by {@link RECTANGLE_EDGE_EPSILON_DEGREES}
 * on each side (less for tiny extents, capped at a quarter of the smaller
 * dimension so the rectangle never inverts).
 *
 * @param bounds — west/south/east/north in degrees.
 * @returns the inset bounds, same units.
 */
declare function insetBoundsDegrees(bounds: {
    west: number;
    south: number;
    east: number;
    north: number;
}): {
    west: number;
    south: number;
    east: number;
    north: number;
};

/**
 * @module core/cog-resample
 *
 * Purpose:
 *   Pure resampling helpers used to render Cesium imagery tiles from decoded
 *   COG sample tiles: bilinear interpolation in pixel-index space and
 *   conversion of raw sample values (8-bit, uint16 reflectance, float) to
 *   8-bit colour bytes with an optional linear stretch.
 *
 * Data flow:
 *   decoded COG tiles (`decodeCogTileSamples` in cog-decoder.ts)
 *     -> `bilinearSample` per output pixel (in `cog-rasterizer.ts`)
 *     -> `sampleToByte` per colour channel
 *     -> RGBA bytes for the Cesium tile ImageBitmap.
 *
 * Key design decisions / invariants:
 *   - Pixel coordinates are in "pixel-index space": the centre of pixel
 *     `(x, y)` is at `(x, y)`, so continuous coordinates `px = nativeX /
 *     pixelSize - 0.5` address pixel centres naturally (see cog-geo.ts).
 *   - Coordinates outside the tile are clamped to the edge (callers decide
 *     transparency via their own bounds/no-data checks beforehand).
 *   - No DOM / CesiumJS dependency — unit-testable in Node.
 */
/**
 * Bilinearly sample a single-channel grid at continuous coordinates.
 *
 * @param values — row-major sample grid of length `width * height`.
 * @param width — grid width in pixels.
 * @param height — grid height in pixels.
 * @param px — continuous X in pixel-index space (clamped to `[0, width-1]`).
 * @param py — continuous Y in pixel-index space (clamped to `[0, height-1]`).
 * @returns the interpolated sample value.
 */
declare function bilinearSample(values: ArrayLike<number>, width: number, height: number, px: number, py: number): number;
/**
 * Convert one raw sample value to an 8-bit colour byte, with linear stretch.
 *
 * @param value — raw sample (0–255 for 8-bit, 0–65535 for uint16, any float).
 * @param bitsPerSample — stored depth of the source COG.
 * @param stretchMax — sample value that maps to 255 (the stretch ceiling).
 *        For full-range uint16 data use 65535; for Sentinel-2 reflectance
 *        bands (values = reflectance × 10000) a ceiling around 2000–3000
 *        (reflectance 0.2–0.3) gives the usual vivid natural-colour look.
 *        Ignored for 8-bit samples, which pass through unchanged.
 * @returns integer byte in `[0, 255]`.
 */
declare function sampleToByte(value: number, bitsPerSample: number, stretchMax: number): number;

/**
 * @module core/cog-decoder
 *
 * Purpose:
 *   Pure TypeScript decoder for TIFF / Cloud Optimized GeoTIFF (COG) files.
 *   Reads the TIFF header and IFD chain to locate internal blocks, fetches
 *   individual blocks via HTTP Range requests, and decompresses them into
 *   RGBA pixels (imagery), raw typed samples, or numeric heights (terrain).
 *
 * Data flow:
 *   1. `readCogMetadata(url, rangeFetcher)` — fetches the first 8 KiB, then
 *      parses the TIFF header (classic or BigTIFF, either byte order) and
 *      the IFD chain, fetching any IFD or tag array beyond that window on
 *      demand via Range, and returns `TiffMetadata`.
 *   2. `decodeCogTileSamples` / `decodeCogTile` / `decodeCogTileFloat32` —
 *      fetch only the needed block(s) via Range, decompress, undo the
 *      predictor (`cog-samples.ts` / `cog-predictor.ts`), and return typed
 *      samples, RGBA bytes, or Float32 heights.
 *
 * Key design decisions / invariants:
 *   - Zero DOM / CesiumJS dependency — pure core module, reusable in workers.
 *   - Both byte orders and both TIFF flavours (magic 42/43) are supported.
 *   - Layouts: tiled (322–325) and stripped (273/278/279); chunky and
 *     planar-separate. `tileWidth`/`tileLength` always describe one block
 *     (for stripped files: image width x rows-per-strip).
 *   - Compressions: None (1), LZW (5), Deflate (8/32946), PackBits (32773),
 *     ZSTD (50000, where natively available), JPEG (7) and WebP (50001) via
 *     the browser image decoder; CCITT fax is recognised but errors clearly.
 *   - Predictors: 1 (none), 2 (integer differencing), 3 (floating point,
 *     any sample count, either planar configuration).
 *   - Samples: sub-byte, 8/16/32/64-bit signed/unsigned integers, Float32,
 *     Float64 and half-floats (see `cog-samples.ts`).
 *   - Overviews come from the GDAL COG IFD chain (next-IFD pointers) and are
 *     exposed as `metadata.overviews` with their own block geometry;
 *     see `selectOverview` in `cog-geo.ts`.
 */

/**
 * Extract metadata (width, height, compression, block layout, predictor,
 * georeferencing, overviews, palette) from a COG fetched via HTTP Range.
 * Starts with the first 8 KiB, then fetches any IFD or externally-stored
 * tag array located beyond that window with dedicated Range requests.
 *
 * @param url — COG file URL.
 * @param rangeFetcher — RangeFetcher instance for HTTP Range requests.
 * @returns parsed metadata; throws on invalid headers or unreadable bytes.
 */
declare function readCogMetadata(url: string, rangeFetcher: RangeFetcher): Promise<TiffMetadata>;
/**
 * Decode a single internal block into Float32 elevation samples.
 * Intended for single-band DEM COGs used as terrain, but any numeric
 * single-band layout works: signed/unsigned integers (8–64 bit), Float32,
 * Float64 and half-floats are converted to Float32 heights, in tiled or
 * stripped, chunky or planar-separate files, either byte order.
 *
 * @param url — COG file URL (for Range fetches).
 * @param rangeFetcher — RangeFetcher instance for HTTP Range requests.
 * @param metadata — parsed TIFF metadata; must be single-band numeric.
 * @param cogTileX — X position in pixels within the full COG image.
 * @param cogTileY — Y position in pixels within the full COG image.
 * @param overview — optional reduced-resolution level to decode instead.
 * @throws if the COG is multi-band or has a non-numeric sample format.
 */
declare function decodeCogTileFloat32(url: string, rangeFetcher: RangeFetcher, metadata: TiffMetadata, cogTileX: number, cogTileY: number, overview?: CogOverview): Promise<DecodedFloatTile>;
/**
 * Decode a single COG internal tile into RGBA pixels.
 *
 * @param url — COG file URL (for Range fetches).
 * @param rangeFetcher — RangeFetcher instance for HTTP Range requests.
 * @param metadata — parsed TIFF metadata.
 * @param cogTileX — X position in pixels within the full COG image.
 * @param cogTileY — Y position in pixels within the full COG image.
 * @param overview — optional reduced-resolution level to decode instead.
 * @param options — `uint16StretchMax`: sample value mapped to 255 for
 *        >8-bit COGs (default 65535 = full range). 8-bit COGs ignore it.
 */
declare function decodeCogTile(url: string, rangeFetcher: RangeFetcher, metadata: TiffMetadata, cogTileX: number, cogTileY: number, overview?: CogOverview, options?: {
    uint16StretchMax?: number;
}): Promise<DecodedTile>;

/**
 * @module core/cog-metadata-cache
 *
 * Purpose:
 *   Client-side cache of parsed COG metadata (`TiffMetadata`) shared across
 *   every provider that reads the same COG URL. Without it, each provider
 *   (imagery + terrain, or several imagery layers) re-parses the TIFF
 *   header + IFD chain and re-issues the same HTTP Range reads for the
 *   header and on-demand tag windows. With it, the first caller pays the
 *   parse cost once and every subsequent caller reuses the in-memory result
 *   — zero extra Range requests.
 *
 * Data flow:
 *   caller -> `readCogMetadataCached(url, rangeFetcher)` -> cached promise
 *   or one `readCogMetadata` execution shared by all concurrent callers.
 *
 * Key design decisions / invariants:
 *   - Keyed by URL only: the parsed `TiffMetadata` is independent of the
 *     `RangeFetcher` instance, so different fetchers sharing a COG URL hit
 *     the same cache entry.
 *   - Built on `PromiseLruCache`: concurrent calls coalesce onto one parse,
 *     failures self-evict (next caller retries), entries are bounded (256),
 *     and `clear()` / `invalidate(url)` let callers drop entries when a
 *     file is known to have changed.
 *   - `maxEntries: 0` disables caching (every call re-parses).
 */

/** Options for {@link CogMetadataCache}. */
interface CogMetadataCacheOptions {
    /** Maximum cached metadata entries (default: 256; `0` disables). */
    maxEntries?: number;
}
/**
 * Bounded client-side cache of parsed COG metadata keyed by URL. See the
 * module header for the invariants.
 */
declare class CogMetadataCache {
    private readonly cache;
    constructor(options?: CogMetadataCacheOptions);
    /** Number of entries currently held (for tests/diagnostics). */
    get size(): number;
    /** Drop every cached metadata entry. Pending parses are unaffected. */
    clear(): void;
    /** Drop one entry by URL; pending parses are unaffected. Returns whether an entry was present. */
    delete(url: string): boolean;
    /**
     * Read COG metadata through the cache: concurrent calls for the same URL
     * coalesce onto one `readCogMetadata` execution; failures self-evict so
     * the next caller retries instead of replaying a failed parse.
     *
     * @param url — COG file URL.
     * @param rangeFetcher — RangeFetcher used for the header + on-demand tag
     *        Range reads (only the first caller pays these).
     * @returns the parsed `TiffMetadata`.
     */
    getOrLoad(url: string, rangeFetcher: RangeFetcher): Promise<TiffMetadata>;
}
/**
 * Shared default cache instance. Convenient for providers that do not want
 * to manage their own cache lifetime; use `new CogMetadataCache()` when you
 * need per-instance control (e.g. different max sizes or explicit invalidation).
 */
declare const defaultMetadataCache: CogMetadataCache;
/**
 * Read COG metadata through the shared default cache: concurrent callers
 * for the same URL coalesce onto one parse.
 */
declare function readCogMetadataCached(url: string, rangeFetcher: RangeFetcher): Promise<TiffMetadata>;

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

/** Tiling grid layout used when enumerating tiles over a bounding box. */
type PrecacheTilingScheme = 'web-mercator' | 'geographic';
/** Options for {@link precacheBounds}. */
interface PrecacheBoundsOptions {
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
interface PrecacheBoundsResult {
    /** Total tile coordinates checked (until completion or abort). */
    tilesChecked: number;
    /** Tiles that returned non-null payloads and are now cached. */
    tilesCached: number;
    /** Tiles that returned `null` (absent in archive). */
    tilesMissing: number;
    /** `true` when aborted via `AbortSignal`. */
    aborted: boolean;
}
/**
 * Pre-fetch all PMTiles tiles intersecting a geographic bounding box over
 * `[minZoom, maxZoom]` into the source's persistent/in-memory cache.
 */
declare function precacheBounds(options: PrecacheBoundsOptions): Promise<PrecacheBoundsResult>;

/**
 * @module core/native-coords-cache
 *
 * Purpose:
 *   Cache of per-pixel native-CRS coordinates computed by
 *   `computeTileNativeCoords` (core/cog-rasterize.ts). Computing those
 *   coordinates is a O(width × height) trigonometric loop (lon/lat →
 *   Mercator → native CRS metres) that runs on every Cesium imagery tile
 *   request. Neighbouring pan/zoom often re-request the same tile, so
 *   keeping the `(nativeCoords, bbox)` pair in a small LRU avoids
 *   recomputing it entirely.
 *
 * Data flow:
 *   provider -> `get(key)` -> cached `{nativeCoords, bbox}` or a fresh
 *   `computeTileNativeCoords` result stored via `set(key, value)`.
 *
 * Key design decisions / invariants:
 *   - Values are plain objects (not promises): no async coalescing needed,
 *     the computation is synchronous and cheap enough to run once.
 *   - True LRU: hits refresh recency; inserting beyond `maxEntries`
 *     evicts least-recently-used entries first.
 *   - `maxEntries: 0` disables caching.
 *   - Entries hold `Float32Array`s (2 × width × height floats). Default
 *     capacity 256 bounds memory to roughly 256 × 256 × 256 × 2 × 4 ≈
 *     134 MiB in the worst case; lower on memory-constrained clients.
 */
/** One cached native-coordinate computation result. */
interface NativeCoordsCacheEntry {
    /** Interleaved Float32 `(x, y)` pairs, row-major, length `w * h * 2`. */
    readonly nativeCoords: Float32Array;
    /** Native-CRS bounding box of the pairs. */
    readonly bbox: {
        minX: number;
        minY: number;
        maxX: number;
        maxY: number;
    };
}
/** Options for {@link NativeCoordsCache}. */
interface NativeCoordsCacheOptions {
    /** Maximum cached entries (default: 256; `0` disables). */
    maxEntries?: number;
}
/**
 * Bounded LRU cache of native-coordinate computations keyed by tile
 * coordinates (`${level}/${x}/${y}`). See the module header for the
 * invariants.
 */
declare class NativeCoordsCache {
    private readonly cache;
    private readonly maxEntries;
    constructor(options?: NativeCoordsCacheOptions);
    /** Number of entries currently held (for tests/diagnostics). */
    get size(): number;
    /**
     * Return the cached entry for `key`, refreshing its recency
     * (true LRU), or `undefined` on a miss.
     */
    get(key: string): NativeCoordsCacheEntry | undefined;
    /** Store `value` under `key`, evicting least-recently-used entries if over capacity. */
    set(key: string, value: NativeCoordsCacheEntry): void;
    /** Remove `key` if present. Returns whether an entry was present. */
    delete(key: string): boolean;
    /** Drop every entry. */
    clear(): void;
}

/**
 * @module core/cog-worker-pool
 *
 * Purpose:
 *   Multi-worker COG decode client (Phase 3 optimisation): a single Web
 *   Worker still serialises CPU-bound work (Range decompression, native
 *   JPEG/WebP decode, per-pixel RGBA resampling), so this pool spreads
 *   jobs over several workers — each running the same
 *   `dist/cog-worker.js` script with its own `RangeFetcher` and caches —
 *   and picks the least-busy worker per job. On multi-core machines a
 *   Cesium tile burst (imagery + terrain at several zoom levels) then
 *   decodes in parallel instead of queueing behind one thread.
 *
 * Data flow:
 *   provider -> `CogWorkerPool` (this module) -> least-busy child
 *     `CogWorkerDecoder` -> its own Worker -> `runCogWorkerJob`
 *     (`cog-worker.ts`) -> transferable result -> provider.
 *
 * Key design decisions / invariants:
 *   - The pool implements {@link CogWorkerDecoderLike}, exactly like the
 *     single-worker client, so providers accept either transparently.
 *   - Routing is least-in-flight (ties break to the lowest index):
 *     counters increment before dispatch and decrement on settle,
 *     whether the job resolves or rejects.
 *   - Metadata send-once holds *per child*: every child tracks the
 *     metadata objects it has sent to its own worker, so the first job
 *     routed to each worker carries the metadata once and later jobs to
 *     that worker omit it. A job never depends on another worker's
 *     cache — correctness does not rely on sticky routing.
 *   - `readMetadata` goes to the least-busy child like any other job;
 *     only the child that parsed it is primed, the others simply send
 *     the metadata object on their first tile job (one extra clone per
 *     worker per URL, negligible next to a tile decode).
 *   - `dispose()` disposes every child; jobs dispatched afterwards
 *     reject immediately, and in-flight jobs reject via their child.
 */

/**
 * Least-busy pool of COG worker clients. See module header for the
 * routing and metadata invariants.
 */
declare class CogWorkerPool implements CogWorkerDecoderLike {
    private readonly decoders;
    /** In-flight job count per child, same order as `decoders`. */
    private readonly inflight;
    private disposed;
    /**
     * @param decoders — child clients (one per worker). Must be non-empty;
     *        typically built by {@link createCogWorkerPool} or from test
     *        doubles wrapping `runCogWorkerJob`.
     * @throws when `decoders` is empty.
     */
    constructor(decoders: CogWorkerDecoderLike[]);
    /** Number of workers in the pool. */
    get size(): number;
    /** Index of the least-busy child (lowest in-flight count, first on ties). */
    private pickChild;
    /** Dispatch one job to the least-busy child, tracking its in-flight count. */
    private dispatch;
    /** Decode one internal tile into raw typed samples, on the least-busy worker. */
    decodeSamples(url: string, metadata: TiffMetadata, tileX: number, tileY: number, overview?: CogOverview): Promise<DecodedSamplesTile>;
    /** Decode one Float32 elevation tile, on the least-busy worker. */
    decodeFloat32(url: string, metadata: TiffMetadata, tileX: number, tileY: number, overview?: CogOverview): Promise<DecodedFloatTile>;
    /** Compose one RGBA tile (decode + resample), on the least-busy worker. */
    composeRgba(params: CogWorkerComposeParams): Promise<Uint8ClampedArray<ArrayBuffer>>;
    /**
     * Compose one RGBA tile with a transferred `ImageBitmap` (2.1), on
     * the least-busy child that supports `composeBitmap`. Built-in
     * children (`CogWorkerDecoder`) always do; custom doubles may not.
     *
     * @throws when no child supports bitmap composition (callers fall
     *         back to {@link composeRgba}).
     */
    composeBitmap(params: CogWorkerComposeParams): Promise<CogComposedTileBitmap>;
    /**
     * Compose one RGBA tile returning the decoded internal tiles too
     * (item 3), on the least-busy child that supports
     * `composeRgbaWithSamples`. Built-in children always do.
     *
     * @throws when no child supports it (callers fall back to
     *         {@link composeRgba}).
     */
    composeRgbaWithSamples(params: CogWorkerComposeParams): Promise<CogComposedTileRgba>;
    /** Parse one COG's metadata on the least-busy worker. */
    readMetadata(url: string): Promise<TiffMetadata>;
    /** Dispose every child worker. Safe to call twice. */
    dispose(): void;
}
/**
 * Create a {@link CogWorkerPool} of `poolSize` real Web Workers loaded
 * from `workerUrl` (typically `dist/cog-worker.js`).
 *
 * @param workerUrl — URL of the built worker script.
 * @param poolSize — worker count (default 2; values < 1 clamp to 1).
 *        2–4 workers cover typical browser core counts without
 *        oversubscribing; more mostly adds idle threads.
 * @throws when the runtime has no `Worker` global (Node.js tests).
 */
declare function createCogWorkerPool(workerUrl: string | URL, poolSize?: number): CogWorkerPool;
/**
 * Create the decode client for a provider's `cogWorkerUrl` option:
 * a single worker for `poolSize <= 1`, a pool otherwise. Providers use
 * this so `cogWorkerPoolSize` needs no branching at call sites.
 *
 * @param workerUrl — URL of the built worker script.
 * @param poolSize — worker count (default: 1 = single worker).
 */
declare function createCogWorkerDecoderForUrl(workerUrl: string | URL, poolSize?: number): CogWorkerDecoderLike;

export { BIGTIFF_IFD_ENTRY_SIZE, CogComposedTileBitmap, CogComposedTileRgba, CogCrs, CogMetadataCache, CogOverview, CogWorkerComposeParams, CogWorkerDecodeRequest, CogWorkerDecodeResponse, CogWorkerDecoderLike, CogWorkerPool, Compression, DecodedFloatTile, DecodedSamplesTile, DecodedTile, DecompressFn, DirEntry, IFD_ENTRY_SIZE, IfdEntry, NativeCoordsCache, PMTilesArchive, PMTilesHeader, PhotometricInterpretation, PromiseLruCache, RECTANGLE_EDGE_EPSILON_DEGREES, RangeFetcher, ShardedPMTilesSource, SourceStats, TIFF_HEADER_SIZE, TiffCompression, TiffMetadata, TiffType, TileResponse, VarintReader, bilinearSample, cogExtentToPixels, cogTileIndex, convertTileToRgba, createCogWorkerDecoderForUrl, createCogWorkerPool, decodeCogTile, decodeCogTileFloat32, decodeCogTileSamples, decodeIfdValues, decodeImageTileBytes, decodeMvtTile, decompressBlock, decompressGzip, decompressTile, defaultMetadataCache, deserializeDirectory, detectRuntimeCapabilities, diagnoseRangeHost, fetchDecompressedCogTile, fetchRawCogTile, fetchTypedTileSamples, findDirEntry, findIfdEntry, flipY, fromStacItem, getCogBounds, getCogCrs, getCogLonLatBounds, insetBoundsDegrees, isGzipBytes, isZstdSupported, nativePixelSizeAtLevel, parseHeader, parseIfd, parseStacItem, parseTiffHeader, precacheBounds, queryCopcOctree, readAscii, readCogMetadata, readCogMetadataCached, readCopcHeader, readUint16, readUint32, readUint64, resolveIfdValue, runCogWorkerJob, sampleToByte, selectOverview, selectOverviewByNativePixelSize, spliceJpegTables, supportsImageCodecs, tiffTypeSize, tileIdToZxy, toStandaloneArrayBuffer, undoPredictor2, undoPredictor3, undoPredictor3Bytes, zxyToTileId };
export type { CogMetadataCacheOptions, CopcBounds3D, CopcHeader, CopcHierarchyEntry, HostDiagnosticCheck, HostDiagnosticCheckId, HostDiagnosticReport, MvtFeature, MvtGeometryType, MvtLayer, MvtPoint, NativeCoordsCacheEntry, NativeCoordsCacheOptions, PMTilesArchiveOptions, PrecacheBoundsOptions, PrecacheBoundsResult, PrecacheTilingScheme, PromiseLruCacheOptions, ResolvedStacCog, RuntimeCapabilities, RuntimeCapabilitiesScope, StacAsset, StacItem, StacResolveOptions, TiffHeaderInfo, TileSampleData };
