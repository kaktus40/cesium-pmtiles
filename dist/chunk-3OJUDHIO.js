import {
  ShardedPMTilesSource,
  decompressGzip,
  isGzipBytes
} from "./chunk-SURXBTA2.js";
import {
  PromiseLruCache,
  toStandaloneArrayBuffer
} from "./chunk-KC5WRMLJ.js";

// src/sw/pmtiles-sw-router.ts
var TILE_REGEX = /^(\d+)\/(\d+)\/(\d+)\.(terrain|webp|png|jpe?g|glb|gltf|ktx2|spz|bin|pbf|mvt)$/i;
var CONTENT_TYPES = {
  terrain: "application/vnd.quantized-mesh",
  webp: "image/webp",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  glb: "model/gltf-binary",
  gltf: "model/gltf+json",
  ktx2: "image/ktx2",
  spz: "application/octet-stream",
  bin: "application/octet-stream",
  pbf: "application/vnd.mapbox-vector-tile",
  mvt: "application/vnd.mapbox-vector-tile"
};
function classifySwRequestPriority(resourcePath) {
  const tileMatch = TILE_REGEX.exec(resourcePath);
  if (!tileMatch) return { tier: 0, level: 0 };
  const ext = tileMatch[4].toLowerCase();
  const tier = ext === "terrain" || ext === "glb" || ext === "gltf" || ext === "ktx2" || ext === "spz" || ext === "bin" ? 1 : 2;
  return { tier, level: Number(tileMatch[1]) };
}
function normalizeFormat(ext) {
  const lower = ext.toLowerCase();
  if (lower === "jpg") return "jpeg";
  if (lower === "pbf") return "mvt";
  return lower;
}
var PMTilesSwRouter = class {
  prefix;
  sources = /* @__PURE__ */ new Map();
  fetchImpl;
  /** Decompressed terrain/GLB bodies by `${alias}:${z}/${x}/${y}.${ext}`. */
  decompressedCache;
  /** Complete HTTP responses by `${alias}:${resourcePath}` (body + content type + etag). */
  fullResponseCache;
  /** Concurrency cap for productions (`0` = unlimited); see `maxConcurrentRequests`. */
  maxConcurrentRequests;
  /** Productions currently running (never exceeds the cap when capped). */
  activeProductions = 0;
  /** Waiting productions, kept sorted by (tier, level, arrival). */
  productionQueue = [];
  /** Monotonic arrival counter making the queue tie-break stable (FIFO). */
  productionSeq = 0;
  defaultPersistentCache;
  constructor(options = {}) {
    this.prefix = options.prefix ?? "/__pmtiles__/";
    this.fetchImpl = options.fetchImpl;
    this.decompressedCache = new PromiseLruCache(
      Math.max(0, options.decompressedTileCacheSize ?? 128)
    );
    this.fullResponseCache = new PromiseLruCache(
      Math.max(0, options.fullResponseCacheSize ?? 128)
    );
    this.maxConcurrentRequests = Math.max(
      0,
      Math.floor(options.maxConcurrentRequests ?? 16) || 0
    );
    this.defaultPersistentCache = options.persistentCache;
    if (options.datasets) {
      this.registerDatasets(options.datasets);
    }
  }
  setPrefix(prefix) {
    this.prefix = prefix.endsWith("/") ? prefix : `${prefix}/`;
  }
  getPrefix() {
    return this.prefix;
  }
  isConfigured() {
    return this.sources.size > 0;
  }
  registerDatasets(datasets) {
    for (const [alias, config] of Object.entries(datasets)) {
      const effectiveConfig = config.persistentCache === void 0 && this.defaultPersistentCache !== void 0 ? { ...config, persistentCache: this.defaultPersistentCache } : config;
      this.sources.set(alias, {
        source: new ShardedPMTilesSource(effectiveConfig, { fetchImpl: this.fetchImpl }),
        requestYScheme: config.requestYScheme
      });
      this.decompressedCache.deleteByPrefix(`${alias}:`);
      this.fullResponseCache.deleteByPrefix(`${alias}:`);
    }
  }
  matches(url) {
    try {
      const parsed = new URL(url, "http://localhost");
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
  scheduleProduction(resourcePath, task) {
    if (this.maxConcurrentRequests <= 0 || this.activeProductions < this.maxConcurrentRequests) {
      return this.runProduction(task);
    }
    const { tier, level } = classifySwRequestPriority(resourcePath);
    return new Promise((resolvePromise, rejectPromise) => {
      const item = {
        tier,
        level,
        seq: this.productionSeq++,
        start: () => {
          void this.runProduction(task).then(resolvePromise, rejectPromise);
        }
      };
      const idx = this.productionQueue.findIndex(
        (q) => q.tier > tier || q.tier === tier && q.level > level
      );
      if (idx === -1) this.productionQueue.push(item);
      else this.productionQueue.splice(idx, 0, item);
    });
  }
  /** Execute a production now, freeing its slot (and draining the queue) on settle. */
  runProduction(task) {
    this.activeProductions++;
    return task().finally(() => {
      this.activeProductions--;
      this.drainProductionQueue();
    });
  }
  /** Start queued productions (in priority order) while slots are free. */
  drainProductionQueue() {
    while (this.maxConcurrentRequests > 0 && this.activeProductions < this.maxConcurrentRequests && this.productionQueue.length > 0) {
      this.productionQueue.shift()?.start();
    }
  }
  async handleRequest(request) {
    const parsed = new URL(request.url, "http://localhost");
    const rel = parsed.pathname.slice(this.prefix.length);
    const slashIdx = rel.indexOf("/");
    if (slashIdx <= 0) {
      return new Response("Missing dataset alias", { status: 400 });
    }
    const alias = decodeURIComponent(rel.slice(0, slashIdx));
    const resourcePath = rel.slice(slashIdx + 1) || "layer.json";
    const entry = this.sources.get(alias);
    if (!entry) {
      return new Response(`Unknown PMTiles dataset alias: ${alias}`, { status: 404 });
    }
    const { source, requestYScheme } = entry;
    try {
      const fullCacheKey = `${alias}:${resourcePath}`;
      const cached = await this.fullResponseCache.getOrLoad(
        fullCacheKey,
        () => this.scheduleProduction(
          resourcePath,
          () => this.produceFullResponse(alias, resourcePath, source, requestYScheme)
        )
      );
      if (!cached) {
        return new Response(null, { status: 404 });
      }
      return new Response(cached.body, {
        status: 200,
        headers: {
          "Content-Type": cached.contentType,
          "Cache-Control": "public, max-age=86400",
          ...cached.etag ? { "ETag": cached.etag } : {}
        }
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
  async produceFullResponse(alias, resourcePath, source, requestYScheme) {
    const tileMatch = TILE_REGEX.exec(resourcePath);
    if (tileMatch) {
      const z = Number(tileMatch[1]);
      const x = Number(tileMatch[2]);
      const y = Number(tileMatch[3]);
      const ext = tileMatch[4].toLowerCase();
      const format = normalizeFormat(ext);
      const incomingScheme = requestYScheme ?? (format === "terrain" ? "tms" : "xyz");
      const tile = await source.getTile(z, x, y, incomingScheme);
      if (!tile) {
        return null;
      }
      let bodyData = new Uint8Array(tile.data);
      if ((ext === "terrain" || ext === "glb" || ext === "gltf" || ext === "bin") && (tile.isGzipped || isGzipBytes(bodyData))) {
        bodyData = new Uint8Array(
          await this.decompressedCache.getOrLoad(
            `${alias}:${z}/${x}/${y}.${ext}`,
            async () => toStandaloneArrayBuffer(
              await decompressGzip(bodyData, source.config.decompressGzip)
            )
          )
        );
      }
      return {
        body: bodyData.buffer.slice(
          bodyData.byteOffset,
          bodyData.byteOffset + bodyData.byteLength
        ),
        contentType: CONTENT_TYPES[ext] ?? "application/octet-stream",
        ...tile.etag ? { etag: tile.etag } : {}
      };
    }
    if (resourcePath.startsWith("sub/") && resourcePath.endsWith(".json") || resourcePath.endsWith(".subtree")) {
      const sub = await source.getSubtileset(resourcePath);
      if (!sub) {
        return null;
      }
      return {
        body: toStandaloneArrayBuffer(sub.data),
        contentType: resourcePath.endsWith(".subtree") ? "application/octet-stream" : "application/json"
      };
    }
    const meta = await source.getMetadataResource(resourcePath);
    if (meta === void 0 || meta === null) {
      return null;
    }
    const text = typeof meta === "string" ? meta : JSON.stringify(meta);
    return {
      body: new TextEncoder().encode(text).buffer,
      contentType: resourcePath.endsWith(".xml") ? "application/xml" : "application/json"
    };
  }
};

export {
  classifySwRequestPriority,
  PMTilesSwRouter
};
//# sourceMappingURL=chunk-3OJUDHIO.js.map