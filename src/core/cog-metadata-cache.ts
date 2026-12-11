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

import { PromiseLruCache } from './promise-lru-cache';
import { RangeFetcher } from './range-fetcher';
import { TiffMetadata } from './cog-types';
import { readCogMetadata } from './cog-decoder';

/** Options for {@link CogMetadataCache}. */
export interface CogMetadataCacheOptions {
  /** Maximum cached metadata entries (default: 256; `0` disables). */
  maxEntries?: number;
}

/**
 * Bounded client-side cache of parsed COG metadata keyed by URL. See the
 * module header for the invariants.
 */
export class CogMetadataCache {
  private readonly cache: PromiseLruCache<TiffMetadata>;

  constructor(options: CogMetadataCacheOptions = {}) {
    this.cache = new PromiseLruCache<TiffMetadata>(options.maxEntries ?? 256);
  }

  /** Number of entries currently held (for tests/diagnostics). */
  get size(): number {
    return this.cache.size;
  }

  /** Drop every cached metadata entry. Pending parses are unaffected. */
  clear(): void {
    this.cache.clear();
  }

  /** Drop one entry by URL; pending parses are unaffected. Returns whether an entry was present. */
  delete(url: string): boolean {
    return this.cache.delete(url);
  }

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
  getOrLoad(url: string, rangeFetcher: RangeFetcher): Promise<TiffMetadata> {
    return this.cache.getOrLoad(url, () => readCogMetadata(url, rangeFetcher));
  }
}

/**
 * Shared default cache instance. Convenient for providers that do not want
 * to manage their own cache lifetime; use `new CogMetadataCache()` when you
 * need per-instance control (e.g. different max sizes or explicit invalidation).
 */
export const defaultMetadataCache = new CogMetadataCache();

/**
 * Read COG metadata through the shared default cache: concurrent callers
 * for the same URL coalesce onto one parse.
 */
export async function readCogMetadataCached(
  url: string,
  rangeFetcher: RangeFetcher,
): Promise<TiffMetadata> {
  return defaultMetadataCache.getOrLoad(url, rangeFetcher);
}
