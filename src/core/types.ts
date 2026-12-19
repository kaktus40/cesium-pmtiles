/**
 * Shared types for PMTiles v3 archives and CesiumJS-facing dataset config.
 *
 * Units and invariants used across the core layer: byte offsets and tile
 * counts are `bigint` (PMTiles stores 64-bit fields), zoom levels and tile
 * coordinates are plain numbers, geographic bounds are degrees, and the
 * `YScheme` discriminates XYZ (`y` from the north) from TMS (`y` from the
 * south) tile addressing.
 */
import type { OpfsRangeCacheOptions, PersistentRangeCache } from './opfs-cache';

export const enum Compression {
  Unknown = 0,
  None = 1,
  Gzip = 2,
  Brotli = 3,
  Zstd = 4,
}

/** PMTiles tile content type codes stored in the archive header. */
export const enum TileType {
  Custom = 0,
  Mvt = 1,
  Png = 2,
  Jpeg = 3,
  Webp = 4,
}

/**
 * Parsed PMTiles v3 header. Offsets and lengths are `bigint` byte values,
 * tile counts are `bigint`, zoom levels are numbers, and all geographic
 * bounds/center coordinates are degrees (longitude then latitude).
 */
export interface PMTilesHeader {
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
export interface DirEntry {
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
export interface ShardEntry {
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
export interface ShardsManifest {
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
export interface TileResponse {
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
export interface SourceStats {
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
export type YScheme = 'tms' | 'xyz';

/**
 * Logical tile payload format used for content-type mapping and for
 * inferring the default Y scheme (terrain defaults to TMS, the rest XYZ).
 */
export type TileFormat = 'terrain' | 'webp' | 'png' | 'jpeg' | 'glb' | 'mvt';

/**
 * Async decompressor signature: compressed bytes in, decompressed bytes
 * out. Used as a fallback where `DecompressionStream('gzip')` is absent.
 */
export type DecompressFn = (data: Uint8Array) => Promise<Uint8Array>;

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
export interface RangeFetchOptions {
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
export interface RangeFetchResult {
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
export interface SqliteRangeAdapter {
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
export interface DatasetConfig {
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
export interface UnauthorizedContext {
  url: string;
  status: 401 | 403;
  attempt: number;
}

/** Optional authentication, custom header, and presigned-URL hooks for HTTP fetches. */
export interface RangeAuthOptions {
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
