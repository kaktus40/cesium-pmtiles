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
 * them into the response body. Serialised metadata responses
 * (`tileset.json`, `layer.json`, `sub/*.json`, …) are likewise cached
 * per alias+resource (`metadataCacheSize`, default 64), so Cesium
 * re-loading a tileset does not re-resolve, re-serialise, or re-fetch
 * them through the worker; re-registering a dataset drops its entries.
 */
import {
  DatasetConfig,
  PromiseLruCache,
  decompressGzip,
  isGzipBytes,
  ShardedPMTilesSource,
  TileFormat,
  YScheme,
  toStandaloneArrayBuffer,
} from '../core';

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
   * Maximum serialised metadata responses kept in the router cache
   * (default: 64; `0` disables). Keyed by dataset alias and resource
   * path (`tileset.json`, `layer.json`, `sub/…`); concurrent duplicates
   * coalesce, failures self-evict, re-registering a dataset drops its
   * entries.
   */
  metadataCacheSize?: number;
}

const TILE_REGEX = /^(\d+)\/(\d+)\/(\d+)\.(terrain|webp|png|jpe?g|glb|pbf|mvt)$/i;

const CONTENT_TYPES: Record<string, string> = {
  terrain: 'application/vnd.quantized-mesh',
  webp: 'image/webp',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  glb: 'model/gltf-binary',
  pbf: 'application/vnd.mapbox-vector-tile',
  mvt: 'application/vnd.mapbox-vector-tile',
};

/** One serialised metadata response body held by the router cache. */
interface CachedMetadataBody {
  /** Response body (immutable text, or a read-only shared buffer). */
  body: string | ArrayBuffer;
  /** MIME type for the response `Content-Type` header. */
  contentType: string;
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
  /** Serialised metadata bodies by `${alias}:${resourcePath}` (`null` = absent). */
  private readonly metadataCache: PromiseLruCache<CachedMetadataBody | null>;

  constructor(options: PMTilesSwOptions = {}) {
    this.prefix = options.prefix ?? '/__pmtiles__/';
    this.fetchImpl = options.fetchImpl;
    this.decompressedCache = new PromiseLruCache<ArrayBuffer>(
      Math.max(0, options.decompressedTileCacheSize ?? 128),
    );
    this.metadataCache = new PromiseLruCache<CachedMetadataBody | null>(
      Math.max(0, options.metadataCacheSize ?? 64),
    );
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
      this.sources.set(alias, {
        source: new ShardedPMTilesSource(config, { fetchImpl: this.fetchImpl }),
        requestYScheme: config.requestYScheme,
      });
      // A re-registered alias serves a fresh source: drop its cached
      // metadata bodies (and decompressed tiles) so stale bytes from
      // the previous dataset at this alias are never replayed.
      this.metadataCache.deleteByPrefix(`${alias}:`);
      this.decompressedCache.deleteByPrefix(`${alias}:`);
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
   * Serialised metadata body for `${alias}:${resourcePath}` through the
   * metadata LRU (see `metadataCacheSize`): concurrent duplicates
   * coalesce, hits refresh recency, failures self-evict, and a resolved
   * `null` (absent resource) stays cached until the alias re-registers.
   */
  private getMetadataCached(
    alias: string,
    resourcePath: string,
    produce: () => Promise<CachedMetadataBody | null>,
  ): Promise<CachedMetadataBody | null> {
    return this.metadataCache.getOrLoad(`${alias}:${resourcePath}`, produce);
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
          return new Response(null, { status: 404, statusText: 'Tile Not Found' });
        }

        let bodyData: ArrayBuffer = tile.data;
        if ((ext === 'terrain' || ext === 'glb') && (tile.isGzipped || isGzipBytes(bodyData))) {
          const compressed = new Uint8Array(bodyData);
          bodyData = await this.decompressedCache.getOrLoad(
            `${alias}:${z}/${x}/${y}.${ext}`,
            async () =>
              toStandaloneArrayBuffer(
                await decompressGzip(compressed, source.config.decompressGzip),
              ),
          );
        }

        const headers: Record<string, string> = {
          'Content-Type': CONTENT_TYPES[ext] ?? 'application/octet-stream',
          'Cache-Control': 'public, max-age=86400',
        };
        if (tile.etag) {
          headers['ETag'] = tile.etag;
        }

        return new Response(bodyData, { status: 200, headers });
      }

      // 2. Subtileset request: sub/*.json (serialised body cached)
      if (resourcePath.startsWith('sub/') && resourcePath.endsWith('.json')) {
        const cached = await this.getMetadataCached(alias, resourcePath, async () => {
          const sub = await source.getSubtileset(resourcePath);
          if (!sub) return null;
          return {
            body: toStandaloneArrayBuffer(sub.data),
            contentType: 'application/json',
          } satisfies CachedMetadataBody;
        });
        if (!cached) {
          return new Response(null, { status: 404, statusText: 'Subtileset Not Found' });
        }
        return new Response(cached.body as BodyInit, {
          status: 200,
          headers: { 'Content-Type': cached.contentType },
        });
      }

      // 3. Root metadata resources: layer.json, tileset.json, tilemapresource.xml
      // (serialised body cached; XML keeps its content type)
      const cached = await this.getMetadataCached(alias, resourcePath, async () => {
        const meta = await source.getMetadataResource(resourcePath);
        if (meta === undefined || meta === null) return null;
        return {
          body: typeof meta === 'string' ? meta : JSON.stringify(meta),
          contentType: resourcePath.endsWith('.xml') ? 'application/xml' : 'application/json',
        } satisfies CachedMetadataBody;
      });
      if (!cached) {
        return new Response(null, { status: 404 });
      }
      return new Response(cached.body as BodyInit, {
        status: 200,
        headers: { 'Content-Type': cached.contentType },
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return new Response(`PMTiles SW Error: ${message}`, { status: 500 });
    }
  }
}

// Service Worker global bootstrap when executed inside a ServiceWorkerGlobalScope
declare const self: ServiceWorkerGlobalScope | undefined;

const SW_CONFIG_CACHE = 'cesium-pmtiles-sw-config-v1';

interface PersistedSwConfig {
  prefix?: string;
  datasets?: Record<string, SwDatasetConfig>;
}

function getConfigCacheKey(scopeHref: string): string {
  return new URL('__pmtiles_sw_config__.json', scopeHref).toString();
}

async function saveSwConfig(scopeHref: string, config: PersistedSwConfig): Promise<void> {
  if (typeof caches === 'undefined') return;
  try {
    const cache = await caches.open(SW_CONFIG_CACHE);
    const body = JSON.stringify(config);
    await cache.put(
      getConfigCacheKey(scopeHref),
      new Response(body, { headers: { 'Content-Type': 'application/json' } }),
    );
  } catch {
    // Ignore CacheStorage errors (e.g. restricted storage contexts)
  }
}

async function loadSwConfig(scopeHref: string): Promise<PersistedSwConfig | null> {
  if (typeof caches === 'undefined') return null;
  try {
    const cache = await caches.open(SW_CONFIG_CACHE);
    const res = await cache.match(getConfigCacheKey(scopeHref));
    if (!res) return null;
    return (await res.json()) as PersistedSwConfig;
  } catch {
    return null;
  }
}

function shouldInterceptOnColdStart(url: string, currentPrefix: string): boolean {
  try {
    const parsed = new URL(url, 'http://localhost');
    return parsed.pathname.startsWith(currentPrefix) || parsed.pathname.includes('/__pmtiles__/');
  } catch {
    return false;
  }
}

if (typeof self !== 'undefined' && 'clients' in self) {
  const router = new PMTilesSwRouter();
  const scopeHref = self.location?.href ?? 'http://localhost/';
  let latestConfig: PersistedSwConfig = {};
  let configLoadPromise: Promise<void> | null = null;

  const ensureConfigured = (): Promise<void> => {
    if (router.isConfigured()) return Promise.resolve();
    if (!configLoadPromise) {
      configLoadPromise = loadSwConfig(scopeHref)
        .then((saved) => {
          if (!saved) return;
          if (saved.prefix && !latestConfig.prefix) {
            router.setPrefix(saved.prefix);
          }
          if (saved.datasets && !router.isConfigured()) {
            router.registerDatasets(saved.datasets);
          }
          latestConfig = {
            prefix: router.getPrefix(),
            datasets: { ...saved.datasets, ...latestConfig.datasets },
          };
        })
        .finally(() => {
          configLoadPromise = null;
        });
    }
    return configLoadPromise;
  };

  self.addEventListener('install', () => {
    void self.skipWaiting();
  });

  self.addEventListener('activate', (event) => {
    event.waitUntil(Promise.all([self.clients.claim(), ensureConfigured()]));
  });

  self.addEventListener('message', (event) => {
    const data = event.data as
      | { type: 'PMTILES_CONFIGURE'; prefix?: string; datasets?: Record<string, SwDatasetConfig> }
      | undefined;
    if (!data || data.type !== 'PMTILES_CONFIGURE') return;
    if (data.prefix) router.setPrefix(data.prefix);
    if (data.datasets) router.registerDatasets(data.datasets);

    latestConfig = {
      prefix: router.getPrefix(),
      datasets: { ...latestConfig.datasets, ...data.datasets },
    };
    const persist = saveSwConfig(scopeHref, latestConfig);
    if (typeof event.waitUntil === 'function') {
      event.waitUntil(persist);
    }
    event.ports?.[0]?.postMessage({ ok: true });
  });

  self.addEventListener('fetch', (event) => {
    if (router.isConfigured()) {
      if (router.matches(event.request.url)) {
        event.respondWith(router.handleRequest(event.request));
      }
      return;
    }

    if (shouldInterceptOnColdStart(event.request.url, router.getPrefix())) {
      event.respondWith(
        (async () => {
          await ensureConfigured();
          if (!router.matches(event.request.url)) {
            return fetch(event.request);
          }
          return router.handleRequest(event.request);
        })(),
      );
    }
  });
}
