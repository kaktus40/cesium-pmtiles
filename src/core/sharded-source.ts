/**
 * Unified PMTiles source for single archives and sharded datasets.
 *
 * A `<stem>.shards.json` manifest describes several `.pmtiles` shards; a
 * tile at column `x` is routed to shard `x % shard_count`. This module
 * hides that routing (and XYZ/TMS Y-scheme conversion) behind the same
 * `getTile(z, x, y)` surface used for a single archive, and is the data
 * source consumed by both the Cesium providers and the Service Worker.
 *
 * Performance invariants: `init()` coalesces concurrent callers onto one
 * manifest load; external metadata resources (`tileset.json`, static
 * `meta_dir` files) are fetched once through a promise cache; subtileset
 * resolutions go through `SubtilesetResolver`'s own LRU. `invalidate()`
 * clears archive caches, the subtileset cache, and the metadata cache.
 */
import { PMTilesArchive } from './archive';
import { flipY, zxyToTileId } from './hilbert';
import { OpfsRangeCache, PersistentRangeCache, isOpfsSupported } from './opfs-cache';
import { PromiseLruCache } from './promise-lru-cache';
import { RangeFetcher } from './range-fetcher';
import { SubtilesetResolution, SubtilesetResolver } from './subtileset-resolver';
import {
  DatasetConfig,
  PMTilesHeader,
  ShardsManifest,
  SourceStats,
  TileResponse,
  YScheme,
} from './types';

function resolveRelativeUrl(baseUrl: string, relativePath: string): string {
  try {
    return new URL(relativePath, baseUrl).toString();
  } catch {
    const slashIdx = baseUrl.lastIndexOf('/');
    const dir = slashIdx >= 0 ? baseUrl.slice(0, slashIdx + 1) : '';
    return `${dir}${relativePath}`;
  }
}

function directoryUrl(fileUrl: string): string {
  const clean = fileUrl.split('?')[0] ?? fileUrl;
  const slashIdx = clean.lastIndexOf('/');
  return slashIdx >= 0 ? clean.slice(0, slashIdx + 1) : './';
}

function inferDefaultYScheme(config: DatasetConfig): YScheme {
  if (config.yScheme) return config.yScheme;
  if (config.tileFormat === 'terrain') return 'tms';
  return 'xyz';
}

/**
 * Options for `ShardedPMTilesSource`: inject a shared `RangeFetcher`
 * and/or a custom `fetch` implementation (used by tests and workers).
 */
export interface ShardedSourceOptions {
  fetcher?: RangeFetcher;
  fetchImpl?: typeof fetch;
}

function resolvePersistentCache(
  option: DatasetConfig['persistentCache'],
): PersistentRangeCache | undefined {
  if (!option) return undefined;
  if (typeof option === 'object' && 'get' in option && 'put' in option) {
    return option;
  }
  if (!isOpfsSupported()) return undefined;
  return new OpfsRangeCache(option === true ? {} : option);
}

/**
 * Unified PMTiles v3 source supporting both single `.pmtiles` archives
 * and multi-shard `<stem>.shards.json` manifests routed by `x % shard_count`.
 */
export class ShardedPMTilesSource {
  private readonly fetcher: RangeFetcher;
  private readonly fetchImpl: typeof fetch;
  private readonly yScheme: YScheme;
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
  private readonly metadataResourceCache = new PromiseLruCache<string | null>(64);

  private manifest: ShardsManifest | null = null;
  private archives: PMTilesArchive[] = [];
  private metadataShardIndex = 0;
  private subtilesetResolver: SubtilesetResolver | null = null;
  private initPromise: Promise<void> | null = null;

  constructor(
    public readonly config: DatasetConfig,
    options: ShardedSourceOptions = {},
  ) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    const auth =
      config.headers || config.signUrl || config.onUnauthorized
        ? {
            headers: config.headers,
            signUrl: config.signUrl,
            onUnauthorized: config.onUnauthorized,
          }
        : undefined;
    this.fetcher =
      options.fetcher ??
      new RangeFetcher(this.fetchImpl, 6, resolvePersistentCache(config.persistentCache), auth);
    this.yScheme = inferDefaultYScheme(config);
  }

  /** Fetch a manifest or metadata URL with configured auth headers / URL signing and 1-shot 401/403 retry. */
  private async fetchWithAuth(url: string): Promise<Response> {
    const run = async (): Promise<Response> => {
      const headers =
        typeof this.config.headers === 'function'
          ? await this.config.headers()
          : this.config.headers;
      const targetUrl = this.config.signUrl ? await this.config.signUrl(url) : url;
      return this.fetchImpl(targetUrl, headers ? { headers } : undefined);
    };
    const res = await run();
    if ((res.status === 401 || res.status === 403) && this.config.onUnauthorized) {
      const shouldRetry = await this.config.onUnauthorized({
        url,
        status: res.status,
        attempt: 0,
      });
      if (shouldRetry) {
        return run();
      }
    }
    return res;
  }

  getManifest(): ShardsManifest | null {
    return this.manifest;
  }

  getArchiveYScheme(): YScheme {
    return this.yScheme;
  }

  async init(): Promise<void> {
    if (this.archives.length > 0) return;
    if (!this.initPromise) {
      this.initPromise = this.loadSource().catch((err) => {
        this.initPromise = null;
        throw err;
      });
    }
    await this.initPromise;
  }

  async getHeader(shardIndex?: number): Promise<PMTilesHeader> {
    await this.init();
    const idx = shardIndex ?? this.metadataShardIndex;
    const archive = this.archives[idx];
    if (!archive) {
      throw new RangeError(`Shard index ${idx} out of range (0..${this.archives.length - 1})`);
    }
    return archive.getHeader();
  }

  async getMetadata<T = Record<string, unknown>>(): Promise<T> {
    await this.init();
    const archive = this.archives[this.metadataShardIndex];
    if (!archive) {
      throw new Error(`Metadata shard ${this.metadataShardIndex} not available`);
    }
    return archive.getMetadata<T>();
  }

  /**
   * Retrieve a named metadata resource (`layer.json`, `tileset.json`, `tilemapresource.xml`).
   * If `json_metadata` stores resources keyed by filename, returns `metadata[resourceName]`;
   * otherwise returns the root metadata object itself.
   */
  async getMetadataResource(resourceName: string): Promise<unknown> {
    const metadata = await this.getMetadata<Record<string, unknown>>();
    if (metadata && typeof metadata === 'object' && resourceName in metadata) {
      return metadata[resourceName];
    }
    if (resourceName === 'tileset.json' && this.manifest?.tileset_json) {
      const tilesetUrl = resolveRelativeUrl(this.config.url, this.manifest.tileset_json);
      const text = await this.fetchMetadataTextCached(tilesetUrl);
      if (text !== null) {
        return text;
      }
    }
    // Static-hosting fallback: try a file next to the manifest/archive (e.g. tileset.json in meta_dir context).
    if (this.manifest?.meta_dir || this.manifest?.tileset_json) {
      const base = this.manifest?.meta_dir
        ? resolveRelativeUrl(this.config.url, `${this.manifest.meta_dir.replace(/\/+$/, '')}/`)
        : directoryUrl(this.config.url);
      const text = await this.fetchMetadataTextCached(resolveRelativeUrl(base, resourceName));
      if (text !== null) {
        try {
          return JSON.parse(text);
        } catch {
          return text;
        }
      }
    }
    return metadata;
  }

  /**
   * Fetch a metadata resource URL as text through the promise cache:
   * concurrent and repeat requests share one HTTP fetch. Resolves to
   * `null` for non-OK responses (cached — static metadata does not
   * appear/disappear during a session; `invalidate()` clears it).
   */
  private fetchMetadataTextCached(url: string): Promise<string | null> {
    return this.metadataResourceCache.getOrLoad(url, async () => {
      const res = await this.fetchWithAuth(url);
      return res.ok ? await res.text() : null;
    });
  }

  /**
   * Resolve a 3D Tiles 1.1 subtileset (`sub/*.json`) using inline metadata,
   * `meta_sqlite` (HTTP Range SQLite), or pre-extracted static files.
   */
  async getSubtileset(uri: string): Promise<SubtilesetResolution | null> {
    await this.init();
    const metadata = await this.getMetadata<Record<string, unknown>>();
    const inlineSubtilesets =
      metadata && typeof metadata.subtilesets === 'object' && metadata.subtilesets !== null
        ? (metadata.subtilesets as Record<string, unknown>)
        : undefined;

    return this.subtilesetResolver!.resolve(uri, inlineSubtilesets);
  }

  /**
   * Fetch a tile at `(z, x, y)` where `incomingYScheme` describes the caller's Y convention
   * (defaults to `'xyz'`, standard for web imagery/Service Worker URLs).
   */
  async getTile(
    z: number,
    x: number,
    y: number,
    incomingYScheme: YScheme = 'xyz',
  ): Promise<TileResponse | null> {
    await this.init();
    const count = this.archives.length;
    const shardIdx = ((x % count) + count) % count;
    const archive = this.archives[shardIdx]!;

    const archiveY = this.yScheme === incomingYScheme ? y : flipY(z, y);
    const tileId = zxyToTileId(z, x, archiveY);
    return archive.getTile(tileId);
  }

  invalidate(): void {
    for (const archive of this.archives) {
      archive.invalidate();
    }
    this.subtilesetResolver?.clearCache();
    this.metadataResourceCache.clear();
  }

  /**
   * Preload headers and root directories for all shards in parallel.
   */
  async warmup(): Promise<void> {
    await this.init();
    await Promise.all(this.archives.map((archive) => archive.getHeader()));
  }

  /**
   * Aggregate HTTP Range and cache statistics across all shards.
   */
  getStats(): SourceStats {
    const totals: SourceStats = {
      rangeRequests: 0,
      bytesTransferred: 0,
      tileRequests: 0,
      leafCacheHits: 0,
      leafCacheMisses: 0,
    };
    for (const archive of this.archives) {
      const s = archive.getStats();
      totals.rangeRequests += s.rangeRequests;
      totals.bytesTransferred += s.bytesTransferred;
      totals.tileRequests += s.tileRequests;
      totals.leafCacheHits += s.leafCacheHits;
      totals.leafCacheMisses += s.leafCacheMisses;
    }
    return totals;
  }

  private async loadSource(): Promise<void> {
    const url = this.config.url;
    const isManifest = url.split('?')[0]!.endsWith('.shards.json');
    const archiveOpts = {
      fetcher: this.fetcher,
      leafCacheSize: this.config.leafCacheSize,
      tileCacheSize: this.config.tileCacheSize,
      decompressGzip: this.config.decompressGzip,
    };

    if (!isManifest) {
      this.archives = [new PMTilesArchive(url, archiveOpts)];
      this.metadataShardIndex = 0;
      this.subtilesetResolver = new SubtilesetResolver({
        staticBaseUrl: this.config.subtilesetBaseUrl ?? directoryUrl(url),
        sqliteAdapter: this.config.sqliteAdapter,
        fetchImpl: this.fetchImpl,
        decompressGzip: this.config.decompressGzip,
      });
      return;
    }

    const res = await this.fetchWithAuth(url);
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} loading shards manifest ${url}`);
    }

    const manifest = (await res.json()) as ShardsManifest;
    if (!Array.isArray(manifest.shards) || manifest.shards.length === 0) {
      throw new Error(`Invalid shards manifest at ${url}: missing shards array`);
    }

    this.manifest = manifest;
    const sortedShards = [...manifest.shards].sort((a, b) => a.index - b.index);
    this.archives = sortedShards.map(
      (shard) => new PMTilesArchive(resolveRelativeUrl(url, shard.file), archiveOpts),
    );
    this.metadataShardIndex = manifest.metadata_shard ?? 0;

    const sqliteUrl = manifest.meta_sqlite
      ? resolveRelativeUrl(url, manifest.meta_sqlite)
      : undefined;

    const staticBaseUrl =
      this.config.subtilesetBaseUrl ??
      (manifest.meta_dir
        ? resolveRelativeUrl(url, `${manifest.meta_dir.replace(/\/+$/, '')}/`)
        : directoryUrl(url));

    // Prefer static meta_dir/tileset_json resources for pure static hosting.
    // Keep SQLite Range fallback when sqlite metadata is declared.
    const strategyOrder = manifest.meta_dir || manifest.tileset_json
      ? (['static', 'sqlite'] as Array<'static' | 'sqlite'>)
      : (['sqlite', 'static'] as Array<'static' | 'sqlite'>);

    this.subtilesetResolver = new SubtilesetResolver({
      staticBaseUrl,
      sqliteUrl,
      sqliteAdapter: this.config.sqliteAdapter,
      strategyOrder,
      fetchImpl: this.fetchImpl,
      decompressGzip: this.config.decompressGzip,
    });
  }
}
