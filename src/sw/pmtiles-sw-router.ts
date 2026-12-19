/**
 * Service Worker router for PMTiles datasets (integration Mode A).
 *
 * Bundled as `pmtiles-sw.js`, this worker intercepts Cesium's tile and
 * 3D Tiles requests under a configured scope prefix, resolves the dataset
 * alias, and answers by HTTP Range reads against the registered shards
 * with the correct terrain/imagery/model content types. The page-side
 * providers remain the fallback when no Service Worker is registered.
 *
 * Caching: raw tile bytes and leaf directories are cached inside each
 * shard archive, subtilesets/metadata resources inside the source, and
 * — on top of that — this router caches *decompressed* terrain/GLB
 * bodies (`decompressedTileCacheSize`, default 128) so a tile Cesium
 * revisits after evicting its own cache does not pay the gunzip again.
 * Cached buffers are shared read-only; `new Response(buffer)` copies
 * them into the response body. Complete responses — serialised
 * metadata (`tileset.json`, `layer.json`, `sub/*.json`, …) and tiles
 * alike — are cached per alias+resource (`fullResponseCacheSize`,
 * default 128), so Cesium re-loading a tileset does not re-resolve,
 * re-serialise, or re-fetch them through the worker; re-registering a
 * dataset drops its entries. Productions additionally pass through a
 * bounded priority queue (`maxConcurrentRequests`, default 16, prop.
 * 11): metadata and coarse tiles jump ahead of queued deep tiles
 * instead of waiting behind a whole burst in arrival order.
 * (An earlier separate metadata-body cache
 * was folded into the full-response cache; the `metadataCacheSize`
 * option is accepted for compatibility but no longer has an effect.)
 *
 * Extraction note (prop. 6): this module holds the whole router (URL
 * parsing, priority classification, caches, response production) with
 * no Service Worker globals, so it runs — and is coverage-gated — in
 * Node like any other module. The `ServiceWorkerGlobalScope` bootstrap
 * (install/activate/message/fetch listeners + CacheStorage config
 * persistence) lives in `pmtiles-sw.ts`, the built `dist/pmtiles-sw.js`
 * entry, and stays covered by the Chromium validation instead.
 */
// Specific-module imports (not the `../core` barrel): keeps the
// `pmtiles` bundle entry's import graph free of the COG decoder, so
// PMTiles-only consumers never ship it (see `src/entries/pmtiles.ts`).
import { toStandaloneArrayBuffer } from '../core/array-buffer';
import { decompressGzip, isGzipBytes } from '../core/gzip';
import type { OpfsRangeCacheOptions, PersistentRangeCache } from '../core/opfs-cache';
import { PromiseLruCache } from '../core/promise-lru-cache';
import { ShardedPMTilesSource } from '../core/sharded-source';
import { DatasetConfig, TileFormat, YScheme } from '../core/types';

/**
 * Dataset configuration registered with the Service Worker router: a
 * normal `DatasetConfig` plus `requestYScheme`, the Y convention of the
 * Cesium requests arriving at the worker (defaults: TMS for terrain,
 * XYZ otherwise).
 */
export interface SwDatasetConfig extends DatasetConfig {
  /** Y-axis convention of incoming CesiumJS requests (defaults to 'tms' for terrain, 'xyz' otherwise). */
  requestYScheme?: YScheme;
}

/**
 * Options for `PMTilesSwRouter`: the intercepted URL `prefix` (default
 * `/__pmtiles__/`), the initial alias-to-dataset map, and an optional
 * custom `fetch` implementation (used in tests).
 */
export interface PMTilesSwOptions {
  prefix?: string;
  datasets?: Record<string, SwDatasetConfig>;
  fetchImpl?: typeof fetch;
  /**
   * Maximum decompressed terrain/GLB tile bodies kept in the router
   * cache (default: 128; `0` disables). Keyed by dataset alias and tile
   * coordinates; concurrent duplicates coalesce, failures self-evict.
   */
  decompressedTileCacheSize?: number;
  /**
   * @deprecated Superseded by `fullResponseCacheSize`: metadata
   * responses are cached as complete responses per alias+resource.
   * Accepted for backward compatibility; setting it has no effect.
   */
  metadataCacheSize?: number;
  /**
   * Maximum complete HTTP responses kept in the router cache
   * (default: 128; `0` disables). Keyed by dataset alias and resource
   * path; avoids re-fetching, re-decompressing, and re-serialising on
   * repeated Cesium requests for the same tile or metadata resource.
   * Re-registering a dataset drops its entries.
   */
  fullResponseCacheSize?: number;
  /**
   * Maximum tile/metadata productions running concurrently inside the
   * router (default: 16; `0` disables the queue — unlimited, arrival
   * order). Excess requests wait in a priority queue (see
   * {@link classifySwRequestPriority}): metadata first, then coarse
   * tiles before deep ones, FIFO within a class. Cesium's page-side
   * `RequestScheduler` already caps in-flight requests per server, so
   * in practice the queue only reorders bursts (tileset traversal +
   * terrain + imagery combined); it exists so a metadata or parent
   * tile submitted after a burst of deep tiles is not stuck behind
   * all of them. Trade-off: queued requests wait for a slot, so on
   * very slow links a burst can take longer wall-clock to drain —
   * set `0` to restore pure arrival-order behaviour.
   */
  maxConcurrentRequests?: number;
  /** Default OPFS persistent byte-range cache applied to datasets unless overridden per-dataset. */
  persistentCache?: boolean | OpfsRangeCacheOptions | PersistentRangeCache;
}

const TILE_REGEX = /^(\d+)\/(\d+)\/(\d+)\.(terrain|webp|png|jpe?g|glb|gltf|ktx2|spz|bin|pbf|mvt)$/i;

const CONTENT_TYPES: Record<string, string> = {
  terrain: 'application/vnd.quantized-mesh',
  webp: 'image/webp',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  glb: 'model/gltf-binary',
  gltf: 'model/gltf+json',
  ktx2: 'image/ktx2',
  spz: 'application/octet-stream',
  bin: 'application/octet-stream',
  pbf: 'application/vnd.mapbox-vector-tile',
  mvt: 'application/vnd.mapbox-vector-tile',
};

/** One complete HTTP response held by the router's full-response cache. */
interface CachedFullResponse {
  /** Response body (immutable ArrayBuffer). */
  body: ArrayBuffer;
  /** MIME type for the response `Content-Type` header. */
  contentType: string;
  /** Optional ETag to echo back to the client. */
  etag?: string;
}

/**
 * Priority class of one router request, used by the production queue
 * (see `maxConcurrentRequests`). Lower `tier` runs first; within a
 * tier, lower `level` (coarser zoom) runs first, then FIFO.
 */
export interface SwRequestPriority {
  /** 0 = metadata/subtileset (blocking), 1 = terrain/GLB tiles, 2 = imagery/vector tiles. */
  tier: number;
  /** Tile zoom level for tile paths; 0 for metadata. */
  level: number;
}

/**
 * Classify a resource path (`layer.json`, `sub/a.json`, `2/1/1.webp`, …)
 * into its {@link SwRequestPriority}. Pure and exported for tests and
 * diagnostics; the router calls it for every queued production.
 */
export function classifySwRequestPriority(resourcePath: string): SwRequestPriority {
  const tileMatch = TILE_REGEX.exec(resourcePath);
  if (!tileMatch) return { tier: 0, level: 0 };
  const ext = tileMatch[4]!.toLowerCase();
  const tier =
    ext === 'terrain' || ext === 'glb' || ext === 'gltf' || ext === 'ktx2' || ext === 'spz' || ext === 'bin'
      ? 1
      : 2;
  return { tier, level: Number(tileMatch[1]) };
}

/** One queued production in the router's priority queue. */
interface QueuedProduction {
  tier: number;
  level: number;
  seq: number;
  start: () => void;
}

function normalizeFormat(ext: string): TileFormat {
  const lower = ext.toLowerCase();
  if (lower === 'jpg') return 'jpeg';
  if (lower === 'pbf') return 'mvt';
  return lower as TileFormat;
}

/**
 * Service Worker-side router for PMTiles datasets (integration Mode A).
 *
 * Register one dataset per alias, then call `handleRequest(request)` for
 * every intercepted fetch: tile requests `{z}/{x}/{y}.<ext>` and metadata
 * resources are answered from the shards with the right content types,
 * while non-matching requests return `null` for the worker to pass
 * through to the network.
 */
export class PMTilesSwRouter {
  private prefix: string;
  private readonly sources = new Map<string, { source: ShardedPMTilesSource; requestYScheme?: YScheme }>();
  private readonly fetchImpl?: typeof fetch;
  /** Decompressed terrain/GLB bodies by `${alias}:${z}/${x}/${y}.${ext}`. */
  private readonly decompressedCache: PromiseLruCache<ArrayBuffer>;
  /** Complete HTTP responses by `${alias}:${resourcePath}` (body + content type + etag). */
  private readonly fullResponseCache: PromiseLruCache<CachedFullResponse | null>;
  /** Concurrency cap for productions (`0` = unlimited); see `maxConcurrentRequests`. */
  private readonly maxConcurrentRequests: number;
  /** Productions currently running (never exceeds the cap when capped). */
  private activeProductions = 0;
  /** Waiting productions, kept sorted by (tier, level, arrival). */
  private readonly productionQueue: QueuedProduction[] = [];
  /** Monotonic arrival counter making the queue tie-break stable (FIFO). */
  private productionSeq = 0;
  private readonly defaultPersistentCache?: DatasetConfig['persistentCache'];

  constructor(options: PMTilesSwOptions = {}) {
    this.prefix = options.prefix ?? '/__pmtiles__/';
    this.fetchImpl = options.fetchImpl;
    this.decompressedCache = new PromiseLruCache<ArrayBuffer>(
      Math.max(0, options.decompressedTileCacheSize ?? 128),
    );
    this.fullResponseCache = new PromiseLruCache<CachedFullResponse | null>(
      Math.max(0, options.fullResponseCacheSize ?? 128),
    );
    this.maxConcurrentRequests = Math.max(
      0,
      Math.floor(options.maxConcurrentRequests ?? 16) || 0,
    );
    this.defaultPersistentCache = options.persistentCache;
    if (options.datasets) {
      this.registerDatasets(options.datasets);
    }
  }

  setPrefix(prefix: string): void {
    this.prefix = prefix.endsWith('/') ? prefix : `${prefix}/`;
  }

  getPrefix(): string {
    return this.prefix;
  }

  isConfigured(): boolean {
    return this.sources.size > 0;
  }

  registerDatasets(datasets: Record<string, SwDatasetConfig>): void {
    for (const [alias, config] of Object.entries(datasets)) {
      const effectiveConfig: SwDatasetConfig =
        config.persistentCache === undefined && this.defaultPersistentCache !== undefined
          ? { ...config, persistentCache: this.defaultPersistentCache }
          : config;
      this.sources.set(alias, {
        source: new ShardedPMTilesSource(effectiveConfig, { fetchImpl: this.fetchImpl }),
        requestYScheme: config.requestYScheme,
      });
      // A re-registered alias serves a fresh source: drop its cached
      // responses (and decompressed tiles) so stale bytes from the
      // previous dataset at this alias are never replayed.
      this.decompressedCache.deleteByPrefix(`${alias}:`);
      this.fullResponseCache.deleteByPrefix(`${alias}:`);
    }
  }

  matches(url: string): boolean {
    try {
      const parsed = new URL(url, 'http://localhost');
      return parsed.pathname.startsWith(this.prefix);
    } catch {
      return false;
    }
  }

  /**
   * Run one response production through the priority/concurrency queue
   * (prop. 11): with the cap reached, the task waits until a slot frees,
   * ordered by {@link classifySwRequestPriority} (metadata and coarse
   * tiles jump ahead of queued deep tiles; FIFO within a class). With
   * `maxConcurrentRequests: 0` the task runs immediately. Concurrent
   * duplicates never reach here twice — the full-response cache above
   * coalesces them onto one producer promise.
   */
  private scheduleProduction<T>(resourcePath: string, task: () => Promise<T>): Promise<T> {
    if (this.maxConcurrentRequests <= 0 || this.activeProductions < this.maxConcurrentRequests) {
      return this.runProduction(task);
    }
    const { tier, level } = classifySwRequestPriority(resourcePath);
    return new Promise<T>((resolvePromise, rejectPromise) => {
      const item: QueuedProduction = {
        tier,
        level,
        seq: this.productionSeq++,
        start: () => {
          void this.runProduction(task).then(resolvePromise, rejectPromise);
        },
      };
      const idx = this.productionQueue.findIndex(
        (q) => q.tier > tier || (q.tier === tier && q.level > level),
      );
      if (idx === -1) this.productionQueue.push(item);
      else this.productionQueue.splice(idx, 0, item);
    });
  }

  /** Execute a production now, freeing its slot (and draining the queue) on settle. */
  private runProduction<T>(task: () => Promise<T>): Promise<T> {
    this.activeProductions++;
    return task().finally(() => {
      this.activeProductions--;
      this.drainProductionQueue();
    });
  }

  /** Start queued productions (in priority order) while slots are free. */
  private drainProductionQueue(): void {
    while (
      this.maxConcurrentRequests > 0 &&
      this.activeProductions < this.maxConcurrentRequests &&
      this.productionQueue.length > 0
    ) {
      this.productionQueue.shift()?.start();
    }
  }

  async handleRequest(request: Request): Promise<Response> {
    const parsed = new URL(request.url, 'http://localhost');
    const rel = parsed.pathname.slice(this.prefix.length);
    const slashIdx = rel.indexOf('/');
    if (slashIdx <= 0) {
      return new Response('Missing dataset alias', { status: 400 });
    }

    const alias = decodeURIComponent(rel.slice(0, slashIdx));
    const resourcePath = rel.slice(slashIdx + 1) || 'layer.json';

    const entry = this.sources.get(alias);
    if (!entry) {
      return new Response(`Unknown PMTiles dataset alias: ${alias}`, { status: 404 });
    }

    const { source, requestYScheme } = entry;

    try {
      // Full-response cache: avoid re-fetching, re-decompressing, and
      // re-serialising on repeated Cesium requests for the same tile or
      // metadata resource. Concurrent duplicates coalesce onto one
      // `produceFullResponse` execution.
      const fullCacheKey = `${alias}:${resourcePath}`;
      const cached = await this.fullResponseCache.getOrLoad(fullCacheKey, () =>
        this.scheduleProduction(resourcePath, () =>
          this.produceFullResponse(alias, resourcePath, source, requestYScheme),
        ),
      );
      if (!cached) {
        return new Response(null, { status: 404 });
      }
      return new Response(cached.body, {
        status: 200,
        headers: {
          'Content-Type': cached.contentType,
          'Cache-Control': 'public, max-age=86400',
          ...(cached.etag ? { 'ETag': cached.etag } : {}),
        },
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return new Response(`PMTiles SW Error: ${message}`, { status: 500 });
    }
  }

  /**
   * Produce the full response body for one `${alias}:${resourcePath}`
   * request: tile, subtileset, or metadata resource. Used by
   * `fullResponseCache` so repeated Cesium requests skip the archive
   * lookup, decompression, and serialisation entirely.
   */
  private async produceFullResponse(
    alias: string,
    resourcePath: string,
    source: ShardedPMTilesSource,
    requestYScheme?: YScheme,
  ): Promise<CachedFullResponse | null> {
    // 1. Tile request: {z}/{x}/{y}.{ext}
    const tileMatch = TILE_REGEX.exec(resourcePath);
    if (tileMatch) {
      const z = Number(tileMatch[1]);
      const x = Number(tileMatch[2]);
      const y = Number(tileMatch[3]);
      const ext = tileMatch[4]!.toLowerCase();
      const format = normalizeFormat(ext);

      const incomingScheme: YScheme =
        requestYScheme ?? (format === 'terrain' ? 'tms' : 'xyz');

      const tile = await source.getTile(z, x, y, incomingScheme);
      if (!tile) {
        return null;
      }

      let bodyData: Uint8Array = new Uint8Array(tile.data);
      if (
        (ext === 'terrain' || ext === 'glb' || ext === 'gltf' || ext === 'bin') &&
        (tile.isGzipped || isGzipBytes(bodyData))
      ) {
        // Keep using the decompressed-body cache for the fallback path
        // (fullResponseCacheSize = 0); when fullResponseCache is on, the
        // final result is cached anyway so this is a no-op hit.
        bodyData = new Uint8Array(
          await this.decompressedCache.getOrLoad(
            `${alias}:${z}/${x}/${y}.${ext}`,
            async () =>
              toStandaloneArrayBuffer(
                await decompressGzip(bodyData, source.config.decompressGzip),
              ),
          ),
        );
      }

      return {
        body: bodyData.buffer.slice(
          bodyData.byteOffset,
          bodyData.byteOffset + bodyData.byteLength,
        ) as ArrayBuffer,
        contentType: CONTENT_TYPES[ext] ?? 'application/octet-stream',
        ...(tile.etag ? { etag: tile.etag } : {}),
      };
    }

    // 2. Subtileset or implicit 3D Tiles 1.1 subtree request: sub/*.json or *.subtree
    if (
      (resourcePath.startsWith('sub/') && resourcePath.endsWith('.json')) ||
      resourcePath.endsWith('.subtree')
    ) {
      const sub = await source.getSubtileset(resourcePath);
      if (!sub) {
        return null;
      }
      return {
        body: toStandaloneArrayBuffer(sub.data),
        contentType: resourcePath.endsWith('.subtree')
          ? 'application/octet-stream'
          : 'application/json',
      };
    }

    // 3. Root metadata resources: layer.json, tileset.json, tilemapresource.xml
    const meta = await source.getMetadataResource(resourcePath);
    if (meta === undefined || meta === null) {
      return null;
    }
    const text = typeof meta === 'string' ? meta : JSON.stringify(meta);
    return {
      body: new TextEncoder().encode(text).buffer,
      contentType: resourcePath.endsWith('.xml') ? 'application/xml' : 'application/json',
    };
  }
}

