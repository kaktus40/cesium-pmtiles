/**
 * Single-archive PMTiles v3 reader.
 *
 * Parses the fixed 127-byte header (all section offsets/lengths are
 * little-endian `bigint` byte values), walks the root directory and leaf
 * directories to resolve Hilbert `tile_id`s to byte ranges, and returns
 * tile payloads plus gzip-aware decompression. Sharding and Cesium
 * adaptation live in `sharded-source.ts` / `src/cesium/*`.
 *
 * Performance invariants:
 *   - Header + root directory are coalesced into one initial 16 KiB Range
 *     read and cached; JSON metadata is cached after first parse.
 *   - Leaf directories are cached as **promises** in an LRU, so concurrent
 *     tile requests needing the same uncached leaf share one Range fetch
 *     instead of duplicating it.
 *   - Raw tile payloads are cached as promises in a bounded LRU
 *     (`tileCacheSize`, default 128): repeated `getTile` calls for the
 *     same tile skip the Range fetch entirely. The cached `ArrayBuffer`
 *     is shared between callers and MUST be treated as read-only (all
 *     in-tree callers only read it: `Blob`/`Response` copy on wrap,
 *     decoders read via views). Rejected fetches and absent tiles are
 *     evicted so failures are never replayed from cache.
 */
import { decompressBlock, isGzipBytes } from './gzip';
import { PreconditionFailedError, RangeFetcher } from './range-fetcher';
import {
  Compression,
  DecompressFn,
  DirEntry,
  PMTilesHeader,
  SourceStats,
  TileResponse,
  TileType,
} from './types';
import { VarintReader } from './varint';

const HEADER_SIZE = 127;
const INITIAL_RANGE_BYTES = 16384n; // 16 KiB
const DEFAULT_LEAF_CACHE_SIZE = 256;
const DEFAULT_TILE_CACHE_SIZE = 128;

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
export function parseHeader(buffer: ArrayBuffer, etag?: string): PMTilesHeader {
  if (buffer.byteLength < HEADER_SIZE) {
    throw new Error(`PMTiles header too short: ${buffer.byteLength} bytes (expected >= 127)`);
  }

  const view = new DataView(buffer);
  const magic = String.fromCharCode(
    view.getUint8(0),
    view.getUint8(1),
    view.getUint8(2),
    view.getUint8(3),
    view.getUint8(4),
    view.getUint8(5),
    view.getUint8(6),
  );
  if (magic !== 'PMTiles') {
    throw new Error(`Invalid PMTiles magic: "${magic}"`);
  }

  const specVersion = view.getUint8(7);
  if (specVersion !== 3) {
    throw new Error(`Unsupported PMTiles spec version: ${specVersion} (expected 3)`);
  }

  return {
    specVersion,
    rootDirOffset: view.getBigUint64(8, true),
    rootDirBytes: view.getBigUint64(16, true),
    jsonMetadataOffset: view.getBigUint64(24, true),
    jsonMetadataBytes: view.getBigUint64(32, true),
    leafDirsOffset: view.getBigUint64(40, true),
    leafDirsBytes: view.getBigUint64(48, true),
    tileDataOffset: view.getBigUint64(56, true),
    tileDataBytes: view.getBigUint64(64, true),
    numAddressedTiles: view.getBigUint64(72, true),
    numTileEntries: view.getBigUint64(80, true),
    numTileContents: view.getBigUint64(88, true),
    clustered: view.getUint8(96) === 1,
    internalCompression: view.getUint8(97) as Compression,
    tileCompression: view.getUint8(98) as Compression,
    tileType: view.getUint8(99) as TileType,
    minZoom: view.getUint8(100),
    maxZoom: view.getUint8(101),
    minLon: view.getInt32(102, true) / 1e7,
    minLat: view.getInt32(106, true) / 1e7,
    maxLon: view.getInt32(110, true) / 1e7,
    maxLat: view.getInt32(114, true) / 1e7,
    centerZoom: view.getUint8(118),
    centerLon: view.getInt32(119, true) / 1e7,
    centerLat: view.getInt32(123, true) / 1e7,
    etag,
  };
}

/**
 * Deserialize a PMTiles directory (root or leaf) from its varint-encoded
 * bytes into entries sorted by Hilbert `tile_id`.
 *
 * Each entry's `offset` is a `bigint` byte offset, `length` is in bytes,
 * and `runLength` is a tile count (values > 1 mean consecutive tiles share
 * this payload plus implicit followers handled by the caller).
 */
export function deserializeDirectory(buf: Uint8Array): DirEntry[] {
  const reader = new VarintReader(buf);
  const numEntries = reader.readNumber();

  const entries: DirEntry[] = new Array(numEntries);
  let lastId = 0n;

  for (let i = 0; i < numEntries; i++) {
    lastId += reader.readBigInt();
    entries[i] = { tileId: lastId, offset: 0n, length: 0, runLength: 0 };
  }

  for (let i = 0; i < numEntries; i++) {
    entries[i]!.runLength = reader.readNumber();
  }

  for (let i = 0; i < numEntries; i++) {
    entries[i]!.length = reader.readNumber();
  }

  for (let i = 0; i < numEntries; i++) {
    const val = reader.readBigInt();
    if (val === 0n && i > 0) {
      const prev = entries[i - 1]!;
      entries[i]!.offset = prev.offset + BigInt(prev.length);
    } else {
      entries[i]!.offset = val - 1n;
    }
  }

  return entries;
}

/**
 * Binary-search directory `entries` for `tileId`.
 *
 * Returns the exact entry when present, otherwise the greatest entry with
 * `tileId` below the request (the floor entry, used to check `runLength`
 * coverage), or `null` when every entry is greater than `tileId`.
 */
export function findDirEntry(entries: DirEntry[], tileId: bigint): DirEntry | null {
  let lo = 0;
  let hi = entries.length - 1;

  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const midId = entries[mid]!.tileId;
    if (midId === tileId) {
      return entries[mid]!;
    }
    if (midId < tileId) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  return hi >= 0 ? entries[hi]! : null;
}

class LruCache<K, V> {
  private readonly map = new Map<K, V>();

  constructor(private readonly maxSize: number) {}

  get(key: K): V | undefined {
    const val = this.map.get(key);
    if (val !== undefined) {
      this.map.delete(key);
      this.map.set(key, val);
    }
    return val;
  }

  set(key: K, value: V): void {
    if (this.maxSize <= 0) return;
    if (this.map.has(key)) {
      this.map.delete(key);
    } else if (this.map.size >= this.maxSize) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey !== undefined) {
        this.map.delete(oldestKey);
      }
    }
    this.map.set(key, value);
  }

  clear(): void {
    this.map.clear();
  }

  /** Remove `key` if present (used to evict failed/absent promise entries). */
  delete(key: K): void {
    this.map.delete(key);
  }
}

/**
 * Options for `PMTilesArchive`: an optional shared `RangeFetcher`,
 * `leafCacheSize` (decoded leaf directories kept in memory, default 256),
 * `tileCacheSize` (raw tile payloads kept in memory, default 128; `0`
 * disables), and an optional gzip fallback decompressor.
 */
export interface PMTilesArchiveOptions {
  fetcher?: RangeFetcher;
  leafCacheSize?: number;
  tileCacheSize?: number;
  decompressGzip?: DecompressFn;
}

/**
 * Single PMTiles v3 archive reader using HTTP Range requests,
 * 16 KiB initial header+root_dir coalescing, and bounded LRU leaf_dir caching.
 */
export class PMTilesArchive {
  private readonly fetcher: RangeFetcher;
  /**
   * Leaf directories cached as promises: concurrent tile requests hitting
   * the same uncached leaf coalesce onto one Range fetch + decode.
   * Values resolve to `null` only when the leaf range cannot be read.
   */
  private readonly leafCache: LruCache<string, Promise<DirEntry[] | null>>;
  /** Raw tile payloads cached as promises (`tileCacheSize` entries max). */
  private readonly tileCache: LruCache<string, Promise<TileResponse | null>>;
  private readonly tileCacheSize: number;
  private readonly decompressFallback?: DecompressFn;

  private header: PMTilesHeader | null = null;
  private rootEntries: DirEntry[] | null = null;
  private initialBuffer: ArrayBuffer | null = null;
  private metadataCache: unknown | undefined;
  private initPromise: Promise<void> | null = null;
  private stats: SourceStats = {
    rangeRequests: 0,
    bytesTransferred: 0,
    tileRequests: 0,
    leafCacheHits: 0,
    leafCacheMisses: 0,
  };

  constructor(
    public readonly url: string,
    options: PMTilesArchiveOptions = {},
  ) {
    this.fetcher = options.fetcher ?? new RangeFetcher();
    this.leafCache = new LruCache(options.leafCacheSize ?? DEFAULT_LEAF_CACHE_SIZE);
    this.tileCacheSize = Math.max(0, options.tileCacheSize ?? DEFAULT_TILE_CACHE_SIZE);
    this.tileCache = new LruCache(this.tileCacheSize);
    this.decompressFallback = options.decompressGzip;
  }

  getStats(): SourceStats {
    return { ...this.stats };
  }

  private async trackedFetchRange(
    start: bigint,
    end: bigint,
    etag?: string,
  ) {
    this.stats.rangeRequests++;
    const res = await this.fetcher.fetchRange(this.url, start, end, { etag });
    if (res) {
      this.stats.bytesTransferred += res.data.byteLength;
    }
    return res;
  }

  /**
   * Invalidate all cached header, root directory, metadata, and leaf directories.
   */
  invalidate(): void {
    this.header = null;
    this.rootEntries = null;
    this.initialBuffer = null;
    this.metadataCache = undefined;
    this.initPromise = null;
    this.leafCache.clear();
    this.tileCache.clear();
  }

  async getHeader(): Promise<PMTilesHeader> {
    await this.ensureInitialized();
    return this.header!;
  }

  async getMetadata<T = Record<string, unknown>>(): Promise<T> {
    if (this.metadataCache !== undefined) {
      return this.metadataCache as T;
    }

    return this.withPreconditionRetry(async () => {
      await this.ensureInitialized();
      const header = this.header!;

      if (header.jsonMetadataBytes === 0n) {
        this.metadataCache = {};
        return this.metadataCache as T;
      }

      const metaStart = header.jsonMetadataOffset;
      const metaEnd = metaStart + header.jsonMetadataBytes - 1n;

      let rawBytes: Uint8Array;
      if (
        this.initialBuffer &&
        metaEnd < BigInt(this.initialBuffer.byteLength)
      ) {
        rawBytes = new Uint8Array(
          this.initialBuffer,
          Number(metaStart),
          Number(header.jsonMetadataBytes),
        );
      } else {
        const res = await this.trackedFetchRange(metaStart, metaEnd, header.etag);
        if (!res) {
          throw new Error(`Missing JSON metadata range for ${this.url}`);
        }
        rawBytes = new Uint8Array(res.data);
      }

      const decompressed = await decompressBlock(
        rawBytes,
        header.internalCompression,
        this.decompressFallback,
      );
      const text = new TextDecoder().decode(decompressed);
      this.metadataCache = JSON.parse(text);
      return this.metadataCache as T;
    });
  }

  async getTile(tileId: bigint): Promise<TileResponse | null> {
    this.stats.tileRequests++;
    return this.withPreconditionRetry(async () => {
      await this.ensureInitialized();
      if (this.tileCacheSize <= 0) {
        return this.resolveTile(tileId);
      }
      const key = tileId.toString();
      const cached = this.tileCache.get(key);
      if (cached) return cached;
      const promise = this.resolveTile(tileId);
      this.tileCache.set(key, promise);
      // Never replay failures or absences from cache: evict this entry
      // when the fetch rejects or resolves to "no such tile".
      promise.then(
        (res) => {
          if (res === null && this.tileCache.get(key) === promise) this.tileCache.delete(key);
        },
        () => {
          if (this.tileCache.get(key) === promise) this.tileCache.delete(key);
        },
      );
      return promise;
    });
  }

  /**
   * Resolve one tile by walking root → leaf directories and fetching its
   * payload range. Assumes `ensureInitialized()` has completed. Leaf
   * directories go through the promise LRU so concurrent walks needing
   * the same leaf share a single Range fetch.
   */
  private async resolveTile(tileId: bigint): Promise<TileResponse | null> {
    const header = this.header!;
    let entries = this.rootEntries!;
    let depth = 0;

    while (depth < 4) {
      const entry = findDirEntry(entries, tileId);
      if (!entry) {
        return null;
      }

      if (entry.runLength > 0) {
        if (tileId >= entry.tileId + BigInt(entry.runLength)) {
          return null;
        }

        const start = header.tileDataOffset + entry.offset;
        const end = start + BigInt(entry.length) - 1n;
        const res = await this.trackedFetchRange(start, end, header.etag);
        if (!res) {
          return null;
        }

        return {
          data: res.data,
          tileType: header.tileType,
          tileCompression: header.tileCompression,
          isGzipped:
            header.tileCompression === Compression.Gzip || isGzipBytes(res.data),
          etag: res.etag ?? header.etag,
        };
      }

      // Leaf directory lookup (promise-cached: concurrent misses coalesce).
      const leafStart = header.leafDirsOffset + entry.offset;
      const leafEnd = leafStart + BigInt(entry.length) - 1n;
      const leafKey = `${leafStart.toString()}-${entry.length}`;

      let leafPromise = this.leafCache.get(leafKey);
      if (leafPromise) {
        this.stats.leafCacheHits++;
      } else {
        this.stats.leafCacheMisses++;
        leafPromise = (async (): Promise<DirEntry[] | null> => {
          const leafRes = await this.trackedFetchRange(leafStart, leafEnd, header.etag);
          if (!leafRes) {
            return null;
          }
          const decompressed = await decompressBlock(
            new Uint8Array(leafRes.data),
            header.internalCompression,
            this.decompressFallback,
          );
          return deserializeDirectory(decompressed);
        })();
        this.leafCache.set(leafKey, leafPromise);
        // Evict failed/unreadable leaves so later requests retry.
        leafPromise.then(
          (res) => {
            if (res === null && this.leafCache.get(leafKey) === leafPromise) {
              this.leafCache.delete(leafKey);
            }
          },
          () => {
            if (this.leafCache.get(leafKey) === leafPromise) this.leafCache.delete(leafKey);
          },
        );
      }

      const leafEntries = await leafPromise;
      if (!leafEntries) {
        return null;
      }

      entries = leafEntries;
      depth++;
    }

    throw new Error(`PMTiles directory depth exceeded maximum (4) for tileId=${tileId}`);
  }

  private async ensureInitialized(): Promise<void> {
    if (this.header && this.rootEntries) {
      return;
    }
    if (!this.initPromise) {
      this.initPromise = this.loadHeaderAndRoot().catch((err) => {
        this.initPromise = null;
        throw err;
      });
    }
    await this.initPromise;
  }

  private async loadHeaderAndRoot(): Promise<void> {
    const initialRes = await this.trackedFetchRange(
      0n,
      INITIAL_RANGE_BYTES - 1n,
    );
    if (!initialRes) {
      throw new Error(`PMTiles archive not found: ${this.url}`);
    }

    this.initialBuffer = initialRes.data;
    const header = parseHeader(initialRes.data, initialRes.etag);
    this.header = header;

    const rootEnd = header.rootDirOffset + header.rootDirBytes - 1n;
    let rootBytes: Uint8Array;

    if (header.rootDirBytes === 0n) {
      this.rootEntries = [];
      return;
    }

    if (rootEnd < BigInt(initialRes.data.byteLength)) {
      rootBytes = new Uint8Array(
        initialRes.data,
        Number(header.rootDirOffset),
        Number(header.rootDirBytes),
      );
    } else {
      const rootRes = await this.trackedFetchRange(
        header.rootDirOffset,
        rootEnd,
        header.etag,
      );
      if (!rootRes) {
        throw new Error(`Missing root directory range for ${this.url}`);
      }
      rootBytes = new Uint8Array(rootRes.data);
    }

    const decompressed = await decompressBlock(
      rootBytes,
      header.internalCompression,
      this.decompressFallback,
    );
    this.rootEntries = deserializeDirectory(decompressed);
  }

  private async withPreconditionRetry<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof PreconditionFailedError) {
        this.invalidate();
        return await fn();
      }
      throw err;
    }
  }
}
