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
export interface PersistentRangeCache {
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
export interface OpfsRangeCacheOptions {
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
export interface OpfsRangeCacheStats {
  /** Number of cache lookups that returned stored bytes. */
  hits: number;
  /** Number of cache lookups that found no entry (or failed to read). */
  misses: number;
  /** Total payload bytes written to OPFS. */
  bytesWritten: number;
  /** Number of suppressed OPFS I/O errors. */
  errors: number;
}

const DEFAULT_DIR_NAME = 'cesium-pmtiles-cache';
const DEFAULT_MAX_ENTRY_BYTES = 8 * 1024 * 1024; // 8 MiB

/**
 * Return `true` when the current runtime exposes the Origin Private File
 * System (`navigator.storage.getDirectory`).
 */
export function isOpfsSupported(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    typeof navigator.storage?.getDirectory === 'function'
  );
}

/**
 * Hash a cache key into a flat, filesystem-safe `.bin` filename.
 * Uses WebCrypto SHA-256 when available, falling back to 64-bit FNV-1a.
 */
async function hashKeyToFilename(key: string): Promise<string> {
  if (typeof crypto !== 'undefined' && typeof crypto.subtle?.digest === 'function') {
    const encoded = new TextEncoder().encode(key);
    const digest = await crypto.subtle.digest('SHA-256', encoded);
    const bytes = new Uint8Array(digest);
    let hex = '';
    for (let i = 0; i < bytes.length; i++) {
      hex += bytes[i]!.toString(16).padStart(2, '0');
    }
    return `${hex}.bin`;
  }

  // Deterministic 64-bit FNV-1a fallback for non-secure / minimal runtimes.
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  for (let i = 0; i < key.length; i++) {
    hash ^= BigInt(key.charCodeAt(i));
    hash = BigInt.asUintN(64, hash * prime);
  }
  return `${hash.toString(16).padStart(16, '0')}.bin`;
}

/**
 * Persistent Origin Private File System (OPFS) cache for HTTP `Range` payloads.
 */
export class OpfsRangeCache implements PersistentRangeCache {
  private readonly directoryName: string;
  private readonly maxEntryBytes: number;
  private readonly getDirectoryImpl: (() => Promise<FileSystemDirectoryHandle>) | null;

  private dirPromise: Promise<FileSystemDirectoryHandle> | null = null;
  private hits = 0;
  private misses = 0;
  private bytesWritten = 0;
  private errors = 0;

  constructor(options: OpfsRangeCacheOptions = {}) {
    this.directoryName = options.directoryName ?? DEFAULT_DIR_NAME;
    this.maxEntryBytes = options.maxEntryBytes ?? DEFAULT_MAX_ENTRY_BYTES;
    this.getDirectoryImpl =
      options.getDirectory ??
      (isOpfsSupported() ? () => navigator.storage.getDirectory() : null);
  }

  private async ensureDirectory(): Promise<FileSystemDirectoryHandle | null> {
    if (!this.getDirectoryImpl) return null;
    if (!this.dirPromise) {
      this.dirPromise = this.getDirectoryImpl()
        .then((root) => root.getDirectoryHandle(this.directoryName, { create: true }))
        .catch((err) => {
          this.dirPromise = null;
          throw err;
        });
    }
    try {
      return await this.dirPromise;
    } catch {
      this.errors++;
      return null;
    }
  }

  /**
   * Read cached bytes for `key` from OPFS, or return `null` on a miss/error.
   */
  async get(key: string): Promise<ArrayBuffer | null> {
    const dir = await this.ensureDirectory();
    if (!dir) {
      this.misses++;
      return null;
    }

    try {
      const filename = await hashKeyToFilename(key);
      const handle = await dir.getFileHandle(filename);
      const file = await handle.getFile();
      const buffer = await file.arrayBuffer();
      this.hits++;
      return buffer;
    } catch (err) {
      const name = err instanceof Error ? err.name : '';
      if (name !== 'NotFoundError') {
        this.errors++;
      }
      this.misses++;
      return null;
    }
  }

  /**
   * Persist `data` bytes under `key` in OPFS. Entries larger than
   * `maxEntryBytes` or empty buffers are skipped silently.
   */
  async put(key: string, data: ArrayBuffer): Promise<void> {
    if (data.byteLength === 0 || data.byteLength > this.maxEntryBytes) {
      return;
    }

    const dir = await this.ensureDirectory();
    if (!dir) return;

    try {
      const filename = await hashKeyToFilename(key);
      const handle = await dir.getFileHandle(filename, { create: true });
      const writable = await handle.createWritable();
      await writable.write(data);
      await writable.close();
      this.bytesWritten += data.byteLength;
    } catch {
      this.errors++;
    }
  }

  /**
   * Remove all cached `.bin` files inside the OPFS cache directory.
   */
  async clear(): Promise<void> {
    const dir = await this.ensureDirectory();
    if (!dir) return;

    try {
      const iterable = dir as FileSystemDirectoryHandle & {
        keys?: () => AsyncIterable<string>;
      };
      if (typeof iterable.keys === 'function') {
        const names: string[] = [];
        for await (const name of iterable.keys()) {
          names.push(name);
        }
        for (const name of names) {
          await dir.removeEntry(name);
        }
      }
    } catch {
      this.errors++;
    }
  }

  /**
   * Return cumulative cache hit/miss/write/error counters.
   */
  getStats(): OpfsRangeCacheStats {
    return {
      hits: this.hits,
      misses: this.misses,
      bytesWritten: this.bytesWritten,
      errors: this.errors,
    };
  }
}
