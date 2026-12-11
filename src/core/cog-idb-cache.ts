/**
 * @module core/cog-idb-cache
 *
 * Purpose:
 *   Persistent (cross-reload) cache for COG metadata and decoded internal
 *   tiles, backed by IndexedDB (IMPROVEMENTS 2.2). In-memory caches
 *   (`CogMetadataCache`, `CogTileSampleCache`, the terrain height cache)
 *   die with the page; this module is the second level underneath them so
 *   a reload — or a second provider over the same COG in a later session —
 *   reuses the parsed header and already-decoded samples instead of
 *   re-issuing Range requests and re-decompressing every internal tile.
 *
 * Data flow:
 *   provider -> `CogIdbCache.getMetadata/getSamples/getHeights` -> hit?
 *     -> provider returns the stored value, zero network
 *     -> miss -> normal Range decode -> `putMetadata/putSamples/putHeights`
 *   `CogTileSampleCache` and `CogTerrainProvider.decodeHeightTile` do the
 *   get/put dance inside their producers; providers do it around metadata
 *   reads. Every storage failure degrades to a miss/no-store: the cache
 *   must never break the request path (private browsing, quota, …).
 *
 * Key design decisions / invariants:
 *   - Storage sits behind the {@link CogIdbStore} interface. The default
 *     store is IndexedDB (`createIndexedDbCogIdbStore`); when IndexedDB
 *     is unavailable (Node, SSR, very old browsers) the cache falls back
 *     to a process-local memory store and {@link CogIdbCache.persistent}
 *     reports `false` — behaviour stays correct, only cross-reload
 *     reuse is lost. Tests inject the memory store (or `fake-indexeddb`)
 *     through {@link CogIdbCacheOptions.store}.
 *   - TTL: every entry carries `expiresAt = savedAt + ttlMs` (default
 *     7 days; `ttlMs <= 0` means "never expires"). Expired entries are
 *     deleted on read and pruned on write.
 *   - ETag invalidation: entries remember the ETag of the COG version
 *     they were decoded from (metadata entries take it from
 *     `TiffMetadata.etag`, captured from the header response by
 *     `readCogMetadata`; tile entries take the metadata's ETag). A read
 *     that knows the current ETag deletes mismatched entries, and
 *     putting metadata whose ETag changed purges that URL's tiles — so
 *     a replaced file is never served stale beyond the moment its new
 *     metadata is seen. Within the TTL and without a revalidation
 *     request, staleness is bounded by the TTL alone (no extra HTTP
 *     traffic is spent revalidating; see the User Guide trade-offs).
 *   - Bounds: at most `maxEntries` entries are kept (default 512);
 *     writes prune expired entries first, then least-recently-used
 *     (by `lastUsedAt`, refreshed on hits). `maxEntries: 0` disables
 *     storage entirely (gets miss, puts no-op).
 *   - Values are structured-cloned (IndexedDB does this natively; the
 *     memory store clones too), so callers can never mutate a cached
 *     entry through a returned reference, and typed arrays
 *     (`Uint16Array`, `Float32Array`, …) round-trip with their type.
 */

import type {
  DecodedSamplesTile,
  TiffMetadata,
} from './cog-types';

/** Default IndexedDB database name for the persistent COG cache. */
export const COG_IDB_DB_NAME = 'cesium-pmtiles-cog-cache';
/** Default object-store name inside {@link COG_IDB_DB_NAME}. */
export const COG_IDB_STORE_NAME = 'entries';
/** Default time-to-live for stored entries: 7 days, in milliseconds. */
export const COG_IDB_DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Default maximum number of stored entries before LRU pruning. */
export const COG_IDB_DEFAULT_MAX_ENTRIES = 512;

/** Which payload an entry holds. Keys are namespaced by kind + URL. */
export type CogIdbEntryKind = 'metadata' | 'samples' | 'heights';

/**
 * One stored cache entry. `value` is the payload: a `TiffMetadata`, a
 * `DecodedSamplesTile`, or a `{ width, height, heights }` grid, by `kind`.
 *
 * @typeParam V — payload type (metadata/sample-tile/height-grid).
 */
export interface CogIdbEntry<V = unknown> {
  /** Full cache key (`<kind>:<url>[#<level>#<tx>,<ty>]`). */
  key: string;
  /** Payload kind (see {@link CogIdbEntryKind}). */
  kind: CogIdbEntryKind;
  /** COG URL the payload was decoded from. */
  url: string;
  /** ETag of the COG version the payload belongs to, when known (quotes inclusive, as sent by the server). */
  etag?: string;
  /** Epoch milliseconds (cache clock) when the entry was stored. */
  savedAt: number;
  /** Epoch milliseconds at/after which the entry is stale (`Infinity` = never). */
  expiresAt: number;
  /** Epoch milliseconds of the last store or hit (LRU recency). */
  lastUsedAt: number;
  /** Approximate stored size in bytes (typed-array payloads count exactly). */
  byteSize: number;
  /** The cached payload (structured-cloneable). */
  value: V;
}

/** Decoded Float32 height grid stored for the terrain path. */
export interface CogIdbHeightTile {
  /** Tile width in pixels. */
  width: number;
  /** Tile height in pixels. */
  height: number;
  /** Elevation samples in metres, row-major (north row first). */
  heights: Float32Array;
}

/**
 * Minimal async key/value store behind {@link CogIdbCache}. The IndexedDB
 * adapter and the in-memory fallback both implement it; tests may inject
 * a failing store to verify the cache degrades to misses.
 */
export interface CogIdbStore {
  /** Fetch one entry by key (`undefined` = absent). */
  get(key: string): Promise<CogIdbEntry | undefined>;
  /** Store (or replace) one entry. */
  put(entry: CogIdbEntry): Promise<void>;
  /** Remove one entry if present. */
  delete(key: string): Promise<void>;
  /** Remove every entry. */
  clear(): Promise<void>;
  /** List every stored entry (used for pruning and per-URL purges). */
  entries(): Promise<CogIdbEntry[]>;
}

/** Options for {@link CogIdbCache}. See the module header for semantics. */
export interface CogIdbCacheOptions {
  /**
   * IndexedDB database name (default {@link COG_IDB_DB_NAME}). Ignored
   * when `store` is supplied.
   */
  dbName?: string;
  /**
   * Custom backing store (tests, alternate persistence). When omitted,
   * an IndexedDB store is created, falling back to memory when
   * `indexedDB` is unavailable.
   */
  store?: CogIdbStore;
  /**
   * Entry lifetime in milliseconds (default 7 days). `<= 0` disables
   * expiry (entries then rely on ETag invalidation only).
   */
  ttlMs?: number;
  /**
   * Maximum entries kept; writes prune expired entries first, then the
   * least-recently-used (default 512). `0` disables storage.
   */
  maxEntries?: number;
  /** Clock returning epoch milliseconds (default `Date.now`; tests inject a fake). */
  now?: () => number;
  /** Called when the backing store fails (quota, private mode, …); errors are otherwise swallowed. */
  onError?: (error: unknown) => void;
}

/** Structured-clone `value` when available, else return it unchanged. */
function cloneValue<V>(value: V): V {
  const clone = (globalThis as { structuredClone?: <T>(v: T) => T }).structuredClone;
  if (typeof clone !== 'function') return value;
  try {
    return clone(value);
  } catch {
    return value;
  }
}

/**
 * Approximate byte size of a payload: typed arrays/ArrayBuffers count
 * exactly; plain objects/arrays/strings are estimated recursively.
 * Only used for diagnostics and size accounting, never for correctness.
 */
function estimateByteSize(value: unknown, seen = new Set<object>()): number {
  if (value === null || value === undefined) return 0;
  if (typeof value === 'string') return value.length * 2;
  if (typeof value === 'number' || typeof value === 'boolean') return 8;
  if (ArrayBuffer.isView(value)) return value.byteLength;
  if (value instanceof ArrayBuffer) return value.byteLength;
  if (typeof value === 'object') {
    if (seen.has(value)) return 0;
    seen.add(value);
    let total = 0;
    const records = Array.isArray(value) ? value : Object.values(value as Record<string, unknown>);
    for (const item of records) total += estimateByteSize(item, seen);
    return total;
  }
  return 0;
}

/** Cache key for one metadata entry. */
export function cogIdbMetadataKey(url: string): string {
  return `metadata:${url}`;
}

/** Cache key for one decoded internal tile at one overview level. */
export function cogIdbTileKey(kind: 'samples' | 'heights', url: string, level: number, tx: number, ty: number): string {
  return `${kind}:${url}#${level}#${tx},${ty}`;
}

/**
 * Create the process-local memory store. Used as the fallback when
 * IndexedDB is unavailable, and by tests. Values are cloned on the way
 * in and out so it faithfully mimics IndexedDB's serialization boundary.
 *
 * @returns a fresh, empty in-memory {@link CogIdbStore}.
 */
export function createMemoryCogIdbStore(): CogIdbStore {
  const map = new Map<string, CogIdbEntry>();
  const store: CogIdbStore = {
    async get(key) {
      const entry = map.get(key);
      return entry ? cloneValue(entry) : undefined;
    },
    async put(entry) {
      map.set(entry.key, cloneValue(entry));
    },
    async delete(key) {
      map.delete(key);
    },
    async clear() {
      map.clear();
    },
    async entries() {
      return [...map.values()].map((entry) => cloneValue(entry));
    },
  };
  (store as unknown as Record<string, unknown>).cogIdbStoreKind = 'memory';
  return store;
}

/**
 * Create an IndexedDB-backed store, or `null` when `indexedDB` is not
 * available in this runtime (Node without a polyfill, SSR, …). The
 * database/store are created lazily on first use (including the
 * `onupgradeneeded` schema step), so construction is cheap and safe
 * during provider construction.
 *
 * @param dbName — database name (default {@link COG_IDB_DB_NAME}).
 * @returns the store, or `null` when IndexedDB is unavailable.
 */
export function createIndexedDbCogIdbStore(dbName: string = COG_IDB_DB_NAME): CogIdbStore | null {
  const factory = (globalThis as { indexedDB?: IDBFactory }).indexedDB;
  if (!factory) return null;

  const openDb = (): Promise<IDBDatabase> =>
    new Promise<IDBDatabase>((resolve, reject) => {
      const request = factory.open(dbName, 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(COG_IDB_STORE_NAME)) {
          db.createObjectStore(COG_IDB_STORE_NAME, { keyPath: 'key' });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  let dbPromise: Promise<IDBDatabase> | null = null;
  const db = (): Promise<IDBDatabase> => {
    dbPromise ??= openDb();
    return dbPromise;
  };

  /** Run one request inside a transaction, resolving on transaction completion. */
  const run = async <T>(mode: IDBTransactionMode, makeRequest: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> => {
    const database = await db();
    return new Promise<T>((resolve, reject) => {
      const transaction = database.transaction(COG_IDB_STORE_NAME, mode);
      let result: T;
      let requestError: unknown;
      try {
        const request = makeRequest(transaction.objectStore(COG_IDB_STORE_NAME));
        request.onsuccess = () => {
          result = request.result;
        };
        request.onerror = () => {
          requestError = request.error;
        };
      } catch (error) {
        reject(error);
        return;
      }
      transaction.oncomplete = () => resolve(result!);
      transaction.onerror = () => reject(requestError ?? transaction.error);
      transaction.onabort = () => reject(requestError ?? transaction.error ?? new Error('IndexedDB transaction aborted'));
    });
  };

  const store: CogIdbStore = {
    async get(key) {
      return run<CogIdbEntry | undefined>('readonly', (s) => s.get(key));
    },
    async put(entry) {
      await run('readwrite', (s) => s.put(entry));
    },
    async delete(key) {
      await run('readwrite', (s) => s.delete(key));
    },
    async clear() {
      await run('readwrite', (s) => s.clear());
    },
    async entries() {
      return run<CogIdbEntry[]>('readonly', (s) => s.getAll());
    },
  };
  (store as unknown as Record<string, unknown>).cogIdbStoreKind = 'indexeddb';
  return store;
}

/**
 * Persistent COG cache: metadata + decoded tiles with TTL and ETag
 * invalidation over a {@link CogIdbStore}. See the module header for the
 * invariants. All methods degrade gracefully on storage failure —
 * reads become misses, writes become no-ops (reported via `onError`).
 */
export class CogIdbCache {
  private readonly store: CogIdbStore;
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;
  private readonly onError?: (error: unknown) => void;
  private readonly persistentFlag: boolean;

  /**
   * @param options — see {@link CogIdbCacheOptions}. Without `store`, an
   *        IndexedDB store is used when available, else a memory store.
   */
  constructor(options: CogIdbCacheOptions = {}) {
    this.ttlMs = options.ttlMs ?? COG_IDB_DEFAULT_TTL_MS;
    this.maxEntries = Math.max(0, Math.floor(options.maxEntries ?? COG_IDB_DEFAULT_MAX_ENTRIES) || 0);
    this.now = options.now ?? (() => Date.now());
    this.onError = options.onError;
    const provided = options.store;
    const idbStore = provided ? null : createIndexedDbCogIdbStore(options.dbName ?? COG_IDB_DB_NAME);
    this.store = provided ?? idbStore ?? createMemoryCogIdbStore();
    const active: CogIdbStore = this.store;
    this.persistentFlag =
      (active as unknown as Record<string, unknown>).cogIdbStoreKind !== 'memory';
  }

  /**
   * Whether entries actually survive a page reload. `false` when the
   * memory fallback is in use (no IndexedDB in this runtime); custom
   * stores count as persistent unless they tag themselves as memory.
   */
  get persistent(): boolean {
    return this.persistentFlag;
  }

  /** Report a storage failure without letting it escape (see the header). */
  private report(error: unknown): void {
    try {
      this.onError?.(error);
    } catch {
      // A broken error hook must not break the request path either.
    }
  }

  /** Expiry instant for an entry saved at `savedAt` under the configured TTL. */
  private expiryFor(savedAt: number): number {
    return this.ttlMs > 0 ? savedAt + this.ttlMs : Number.POSITIVE_INFINITY;
  }

  /**
   * Read the entry for `key`, applying TTL expiry and (when
   * `currentEtag` is known) ETag invalidation. Hits refresh
   * `lastUsedAt`. Storage failures and invalid entries read as misses.
   *
   * @returns the payload, or `undefined` on any miss.
   */
  private async getEntry<V>(key: string, currentEtag?: string): Promise<V | undefined> {
    if (this.maxEntries <= 0) return undefined;
    let entry: CogIdbEntry<V> | undefined;
    try {
      entry = (await this.store.get(key)) as CogIdbEntry<V> | undefined;
    } catch (error) {
      this.report(error);
      return undefined;
    }
    if (!entry) return undefined;
    const now = this.now();
    const etagMismatch =
      currentEtag !== undefined && entry.etag !== undefined && entry.etag !== currentEtag;
    if (now >= entry.expiresAt || etagMismatch) {
      try {
        await this.store.delete(key);
      } catch (error) {
        this.report(error);
      }
      return undefined;
    }
    if (entry.lastUsedAt !== now) {
      // Refresh LRU recency; a failed touch-up must not lose the hit.
      try {
        await this.store.put({ ...entry, lastUsedAt: now });
      } catch (error) {
        this.report(error);
      }
    }
    return entry.value;
  }

  /** Store `entry`, then prune expired entries and enforce `maxEntries` (LRU). */
  private async putEntry(entry: CogIdbEntry): Promise<void> {
    if (this.maxEntries <= 0) return;
    try {
      await this.store.put(entry);
      const now = this.now();
      const all = await this.store.entries();
      const stale = all.filter((e) => e.key !== entry.key && now >= e.expiresAt);
      for (const e of stale) await this.store.delete(e.key);
      const liveCount = all.length - stale.length;
      if (liveCount > this.maxEntries) {
        const byRecency = all
          .filter((e) => e.key !== entry.key && now < e.expiresAt)
          .sort((a, b) => a.lastUsedAt - b.lastUsedAt);
        let excess = liveCount - this.maxEntries;
        for (const victim of byRecency) {
          if (excess <= 0) break;
          await this.store.delete(victim.key);
          excess--;
        }
      }
    } catch (error) {
      this.report(error);
    }
  }

  /** Remove every entry belonging to `url` (metadata + tiles). Returns the count. */
  async deleteByUrl(url: string): Promise<number> {
    try {
      const all = await this.store.entries();
      const victims = all.filter((e) => e.url === url);
      for (const victim of victims) await this.store.delete(victim.key);
      return victims.length;
    } catch (error) {
      this.report(error);
      return 0;
    }
  }

  /** Remove every entry in the cache (all COGs). */
  async clear(): Promise<void> {
    try {
      await this.store.clear();
    } catch (error) {
      this.report(error);
    }
  }

  /** Number of entries currently stored (for tests/diagnostics). */
  async entryCount(): Promise<number> {
    try {
      return (await this.store.entries()).length;
    } catch (error) {
      this.report(error);
      return 0;
    }
  }

  /**
   * Cached metadata for `url`, if present and fresh. When
   * `currentEtag` is supplied (e.g. from a just-fetched header), an
   * entry recorded under a different ETag is invalidated instead.
   */
  async getMetadata(url: string, currentEtag?: string): Promise<TiffMetadata | undefined> {
    return this.getEntry<TiffMetadata>(cogIdbMetadataKey(url), currentEtag);
  }

  /**
   * Store `metadata` for `url`. The entry's ETag is `etag` when given,
   * else `metadata.etag` (captured by `readCogMetadata`). When the new
   * ETag differs from a previously stored metadata ETag, all of the
   * URL's decoded tiles are purged first — they were decoded from the
   * old file version.
   */
  async putMetadata(url: string, metadata: TiffMetadata, etag?: string): Promise<void> {
    const effectiveEtag = etag ?? metadata.etag;
    if (effectiveEtag !== undefined) {
      try {
        const previous = await this.store.get(cogIdbMetadataKey(url));
        if (
          previous &&
          previous.etag !== undefined &&
          previous.etag !== effectiveEtag
        ) {
          await this.deleteByUrl(url);
        }
      } catch (error) {
        this.report(error);
      }
    }
    const now = this.now();
    await this.putEntry({
      key: cogIdbMetadataKey(url),
      kind: 'metadata',
      url,
      ...(effectiveEtag !== undefined ? { etag: effectiveEtag } : {}),
      savedAt: now,
      expiresAt: this.expiryFor(now),
      lastUsedAt: now,
      byteSize: estimateByteSize(metadata),
      value: metadata,
    });
  }

  /**
   * Cached decoded sample tile (`tx`, `ty` tile indices at overview
   * `level`), if present and fresh. `currentEtag` is normally the
   * source metadata's ETag: a mismatch invalidates the tile (and the
   * read returns `undefined` so the caller re-decodes).
   */
  async getSamples(
    url: string,
    level: number,
    tx: number,
    ty: number,
    currentEtag?: string,
  ): Promise<DecodedSamplesTile | undefined> {
    return this.getEntry<DecodedSamplesTile>(cogIdbTileKey('samples', url, level, tx, ty), currentEtag);
  }

  /** Store a decoded sample tile under its source ETag (when known). */
  async putSamples(
    url: string,
    level: number,
    tx: number,
    ty: number,
    tile: DecodedSamplesTile,
    etag?: string,
  ): Promise<void> {
    const now = this.now();
    await this.putEntry({
      key: cogIdbTileKey('samples', url, level, tx, ty),
      kind: 'samples',
      url,
      ...(etag !== undefined ? { etag } : {}),
      savedAt: now,
      expiresAt: this.expiryFor(now),
      lastUsedAt: now,
      byteSize: tile.data.byteLength,
      value: tile,
    });
  }

  /**
   * Cached decoded Float32 height tile (`tx`, `ty` tile indices at
   * overview `level`), if present and fresh; same ETag rule as
   * {@link CogIdbCache.getSamples}.
   */
  async getHeights(
    url: string,
    level: number,
    tx: number,
    ty: number,
    currentEtag?: string,
  ): Promise<CogIdbHeightTile | undefined> {
    return this.getEntry<CogIdbHeightTile>(cogIdbTileKey('heights', url, level, tx, ty), currentEtag);
  }

  /** Store a decoded height tile under its source ETag (when known). */
  async putHeights(
    url: string,
    level: number,
    tx: number,
    ty: number,
    tile: CogIdbHeightTile,
    etag?: string,
  ): Promise<void> {
    const now = this.now();
    await this.putEntry({
      key: cogIdbTileKey('heights', url, level, tx, ty),
      kind: 'heights',
      url,
      ...(etag !== undefined ? { etag } : {}),
      savedAt: now,
      expiresAt: this.expiryFor(now),
      lastUsedAt: now,
      byteSize: tile.heights.byteLength,
      value: tile,
    });
  }
}

/**
 * Normalise a provider-style `idbCache` option into a cache instance:
 * `undefined`/`false` → `undefined` (disabled), `true` → a default
 * IndexedDB-backed cache, a {@link CogIdbCache} is used as-is, and an
 * options object constructs one.
 *
 * @param option — the user-supplied option value.
 * @returns the cache to use, or `undefined` when disabled.
 */
export function resolveCogIdbCache(
  option: boolean | CogIdbCache | CogIdbCacheOptions | undefined,
): CogIdbCache | undefined {
  if (option === undefined || option === false) return undefined;
  if (option === true) return new CogIdbCache();
  if (option instanceof CogIdbCache) return option;
  return new CogIdbCache(option);
}
