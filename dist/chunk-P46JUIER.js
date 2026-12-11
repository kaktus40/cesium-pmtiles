import {
  PromiseLruCache
} from "./chunk-KC5WRMLJ.js";

// src/core/types.ts
var Compression = /* @__PURE__ */ ((Compression2) => {
  Compression2[Compression2["Unknown"] = 0] = "Unknown";
  Compression2[Compression2["None"] = 1] = "None";
  Compression2[Compression2["Gzip"] = 2] = "Gzip";
  Compression2[Compression2["Brotli"] = 3] = "Brotli";
  Compression2[Compression2["Zstd"] = 4] = "Zstd";
  return Compression2;
})(Compression || {});
var TileType = /* @__PURE__ */ ((TileType3) => {
  TileType3[TileType3["Custom"] = 0] = "Custom";
  TileType3[TileType3["Mvt"] = 1] = "Mvt";
  TileType3[TileType3["Png"] = 2] = "Png";
  TileType3[TileType3["Jpeg"] = 3] = "Jpeg";
  TileType3[TileType3["Webp"] = 4] = "Webp";
  return TileType3;
})(TileType || {});

// src/core/varint.ts
var VarintReader = class {
  constructor(buf) {
    this.buf = buf;
  }
  buf;
  pos = 0;
  get offset() {
    return this.pos;
  }
  get remaining() {
    return this.buf.byteLength - this.pos;
  }
  /**
   * Read an unsigned LEB128 varint as `bigint`.
   */
  readBigInt() {
    let result = 0n;
    let shift = 0n;
    while (this.pos < this.buf.byteLength) {
      const byte = this.buf[this.pos++];
      result |= BigInt(byte & 127) << shift;
      if ((byte & 128) === 0) {
        return result;
      }
      shift += 7n;
      if (shift > 63n) {
        throw new RangeError("LEB128 varint exceeds 64-bit range");
      }
    }
    throw new RangeError("Unexpected end of buffer while reading varint");
  }
  /**
   * Read an unsigned LEB128 varint as a safe JS `number` (up to 53 bits).
   */
  readNumber() {
    const val = this.readBigInt();
    if (val > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new RangeError(`Varint ${val.toString()} exceeds MAX_SAFE_INTEGER`);
    }
    return Number(val);
  }
};

// src/core/hilbert.ts
function zxyToTileId(z, x, y) {
  if (z < 0 || !Number.isInteger(z)) {
    throw new RangeError(`Invalid zoom level: ${z}`);
  }
  if (z === 0) return 0n;
  const zb = BigInt(z);
  const acc = ((1n << 2n * zb) - 1n) / 3n;
  const n = 1n << zb;
  let tx = BigInt(x);
  let ty = BigInt(y);
  let d = 0n;
  let s = n >> 1n;
  while (s > 0n) {
    const rx = (tx & s) > 0n ? 1n : 0n;
    const ry = (ty & s) > 0n ? 1n : 0n;
    d += s * s * (3n * rx ^ ry);
    if (ry === 0n) {
      if (rx === 1n) {
        tx = n - 1n - tx;
        ty = n - 1n - ty;
      }
      const tmp = tx;
      tx = ty;
      ty = tmp;
    }
    s >>= 1n;
  }
  return acc + d;
}
function flipY(z, y) {
  const ny = 1 << z;
  return ny - 1 - y;
}

// src/core/gzip.ts
function isGzipBytes(data) {
  const view = data instanceof Uint8Array ? data : new Uint8Array(data);
  return view.byteLength >= 2 && view[0] === 31 && view[1] === 139;
}
async function decompressGzip(data, fallback) {
  if (typeof DecompressionStream !== "undefined") {
    const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream("gzip"));
    const ab = await new Response(stream).arrayBuffer();
    return new Uint8Array(ab);
  }
  if (fallback) {
    return fallback(data);
  }
  throw new Error(
    'DecompressionStream("gzip") is not supported in this environment and no fallback decompressor was provided'
  );
}
async function decompressBlock(data, compression, fallback) {
  if (compression === 1 /* None */ || compression === 0 /* Unknown */) {
    return data;
  }
  if (compression === 2 /* Gzip */) {
    return decompressGzip(data, fallback);
  }
  throw new Error(`Unsupported PMTiles compression algorithm: ${compression}`);
}

// src/core/range-fetcher.ts
var MAX_NON_RANGE_BYTES = 10 * 1024 * 1024;
var MAX_RETRIES = 2;
var BASE_BACKOFF_MS = 150;
var RangeNotSupportedError = class extends Error {
  constructor(url, contentLength) {
    super(
      `Server ignored HTTP Range for ${url} (returned 200 OK${contentLength !== null ? `, Content-Length=${contentLength}` : ""}); aborted to prevent full download.`
    );
    this.name = "RangeNotSupportedError";
  }
};
var PreconditionFailedError = class extends Error {
  constructor(url) {
    super(`ETag mismatch (412 Precondition Failed) for ${url}`);
    this.name = "PreconditionFailedError";
  }
};
var HttpStatusError = class extends Error {
  constructor(status, url) {
    super(`HTTP ${status} while fetching ${url}`);
    this.status = status;
    this.name = "HttpStatusError";
  }
  status;
};
function toSafeNumber(value, label) {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError(`${label} (${value.toString()}) is out of safe integer range`);
  }
  return Number(value);
}
function parseContentRangeTotal(header) {
  if (!header) return void 0;
  const slashIdx = header.lastIndexOf("/");
  if (slashIdx === -1) return void 0;
  const totalStr = header.slice(slashIdx + 1).trim();
  if (totalStr === "*") return void 0;
  const parsed = Number(totalStr);
  return Number.isFinite(parsed) ? parsed : void 0;
}
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
var RangeFetcher = class {
  constructor(fetchImpl = globalThis.fetch.bind(globalThis), maxConcurrency = 6) {
    this.fetchImpl = fetchImpl;
    this.maxConcurrency = maxConcurrency;
  }
  fetchImpl;
  inFlight = /* @__PURE__ */ new Map();
  queue = [];
  activeCount = 0;
  maxConcurrency;
  /** Pending coalescing batches, keyed by `${url}|${etag}`. */
  pendingBatches = /* @__PURE__ */ new Map();
  /** Default maximum merged size for a coalesced request (64 KiB). */
  defaultMaxCoalescedBytes = 64 * 1024;
  /** Number of HTTP requests actually performed (for tests/diagnostics). */
  _httpCallCount = 0;
  /** Number of HTTP requests actually performed. */
  get httpCallCount() {
    return this._httpCallCount;
  }
  async runQueued(item) {
    this.activeCount++;
    try {
      const result = await item.fn();
      item.resolve(result);
    } catch (err) {
      item.reject(err);
    } finally {
      this.activeCount--;
      this.processQueue();
    }
  }
  processQueue() {
    while (this.activeCount < this.maxConcurrency && this.queue.length > 0) {
      const item = this.queue.shift();
      void this.runQueued(item);
    }
  }
  /**
   * Fetch an inclusive byte range `[start, end]` from `url` with in-flight coalescing,
   * bounded concurrency to avoid exhausting browser sockets/memory,
   * 200 OK full-file abort protection, and exponential-backoff retries on 429/503.
   *
   * When `options.coalesceMs > 0`, concurrent calls on the same URL (same ETag)
   * are buffered and merged into a single HTTP request when their ranges are
   * adjacent or overlapping. The merged size is capped by
   * `options.maxCoalescedBytes` (default 64 KiB); larger unions fall back to
   * individual requests.
   */
  fetchRange(url, start, end, options = {}) {
    if (end < start) {
      throw new RangeError(`Invalid byte range: ${start}-${end}`);
    }
    const startNum = toSafeNumber(start, "start");
    const endNum = toSafeNumber(end, "end");
    const key = `${url}|${startNum}-${endNum}|${options.etag ?? ""}`;
    const existing = this.inFlight.get(key);
    if (existing) {
      return existing;
    }
    const coalesceMs = options.coalesceMs ?? 0;
    if (coalesceMs <= 0) {
      return this.doFetchRange(url, startNum, endNum, options);
    }
    const batchKey = `${url}|${options.etag ?? ""}`;
    let batch = this.pendingBatches.get(batchKey);
    if (!batch) {
      batch = { url, entries: [], timer: null };
      this.pendingBatches.set(batchKey, batch);
      batch.timer = setTimeout(() => {
        const b = batch;
        if (b) {
          b.timer = null;
          void this.flushBatch(batchKey);
        }
      }, coalesceMs);
    }
    return new Promise((resolve, reject) => {
      batch.entries.push({ start: startNum, end: endNum, options, resolve, reject });
    });
  }
  /**
   * Direct (non-coalesced) fetch path — preserves the previous behaviour
   * exactly: one HTTP request per `fetchRange` call.
   */
  doFetchRange(url, start, end, options) {
    const promise = new Promise((resolve, reject) => {
      const item = {
        resolve,
        reject,
        fn: () => this.executeWithRetry(url, start, end, options)
      };
      if (this.activeCount < this.maxConcurrency) {
        void this.runQueued(item);
      } else {
        this.queue.push(item);
      }
    }).finally(() => {
      this.inFlight.delete(`${url}|${start}-${end}|${options.etag ?? ""}`);
    });
    this.inFlight.set(`${url}|${start}-${end}|${options.etag ?? ""}`, promise);
    return promise;
  }
  /**
   * Flush all pending coalescing batches immediately. Mainly useful for
   * tests; in production the batches are flushed automatically after
   * `coalesceMs` milliseconds.
   */
  flushCoalescingBatches() {
    for (const batchKey of this.pendingBatches.keys()) {
      const batch = this.pendingBatches.get(batchKey);
      if (batch?.timer) {
        clearTimeout(batch.timer);
        batch.timer = null;
      }
      void this.flushBatch(batchKey);
    }
  }
  /** Flush one coalescing batch: merge adjacent/overlapping ranges into the fewest HTTP requests. */
  async flushBatch(batchKey) {
    const batch = this.pendingBatches.get(batchKey);
    if (!batch) return;
    this.pendingBatches.delete(batchKey);
    if (batch.entries.length === 0) return;
    batch.entries.sort((a, b) => a.start - b.start);
    const maxBytes = this.defaultMaxCoalescedBytes;
    let i = 0;
    while (i < batch.entries.length) {
      const group = [batch.entries[i]];
      const groupStart = batch.entries[i].start;
      let groupEnd = batch.entries[i].end;
      i++;
      while (i < batch.entries.length) {
        const next = batch.entries[i];
        const mergedEnd = Math.max(groupEnd, next.end);
        const mergedSize = mergedEnd - groupStart + 1;
        if (next.start <= groupEnd + 1 && mergedSize <= maxBytes) {
          group.push(next);
          groupEnd = mergedEnd;
          i++;
        } else {
          break;
        }
      }
      await this.serveGroup(batch.url, groupStart, groupEnd, group);
    }
  }
  /** Serve one merged group: one HTTP request, then slice the result per caller. */
  async serveGroup(url, start, end, entries) {
    const options = entries[0]?.options ?? {};
    try {
      const result = await this.executeWithRetry(url, start, end, options);
      if (!result) {
        for (const entry of entries) entry.resolve(null);
        return;
      }
      const ab = result.data;
      for (const entry of entries) {
        const offset = entry.start - start;
        const length = entry.end - entry.start + 1;
        entry.resolve({
          data: ab.slice(offset, offset + length),
          etag: result.etag,
          totalSize: result.totalSize,
          status: result.status
        });
      }
    } catch (err) {
      for (const entry of entries) entry.reject(err);
    }
  }
  async executeWithRetry(url, start, end, options) {
    let attempt = 0;
    while (true) {
      try {
        return await this.executeOnce(url, start, end, options);
      } catch (err) {
        if (err instanceof RangeNotSupportedError || err instanceof PreconditionFailedError || options.signal?.aborted) {
          throw err;
        }
        const isRetryableHttp = err instanceof HttpStatusError && (err.status === 429 || err.status === 503);
        const isNetworkError = !(err instanceof HttpStatusError);
        if ((isRetryableHttp || isNetworkError) && attempt < MAX_RETRIES) {
          const delay = BASE_BACKOFF_MS * Math.pow(2, attempt);
          attempt++;
          await sleep(delay);
          continue;
        }
        throw err;
      }
    }
  }
  async executeOnce(url, start, end, options) {
    this._httpCallCount++;
    const controller = new AbortController();
    const onExternalAbort = () => controller.abort();
    options.signal?.addEventListener("abort", onExternalAbort, { once: true });
    const headers = {
      Range: `bytes=${start}-${end}`
    };
    if (options.etag) {
      headers["If-Match"] = options.etag;
    }
    try {
      const response = await this.fetchImpl(url, {
        method: "GET",
        headers,
        signal: controller.signal,
        ...options.priority !== void 0 ? { priority: options.priority } : {}
      });
      if (response.status === 404 || response.status === 416) {
        return null;
      }
      if (response.status === 412) {
        throw new PreconditionFailedError(url);
      }
      if (response.status === 200) {
        const clHeader = response.headers.get("Content-Length");
        const contentLength = clHeader !== null ? Number(clHeader) : null;
        if (contentLength === null || !Number.isFinite(contentLength) || contentLength > MAX_NON_RANGE_BYTES) {
          controller.abort();
          throw new RangeNotSupportedError(url, contentLength);
        }
        const fullBuffer = await response.arrayBuffer();
        const sliced = fullBuffer.slice(start, end + 1);
        return {
          data: sliced,
          etag: response.headers.get("ETag") ?? void 0,
          totalSize: fullBuffer.byteLength,
          status: 200
        };
      }
      if (response.status !== 206) {
        throw new HttpStatusError(response.status, url);
      }
      const data = await response.arrayBuffer();
      return {
        data,
        etag: response.headers.get("ETag") ?? void 0,
        totalSize: parseContentRangeTotal(response.headers.get("Content-Range")),
        status: 206
      };
    } finally {
      options.signal?.removeEventListener("abort", onExternalAbort);
    }
  }
};

// src/core/archive.ts
var HEADER_SIZE = 127;
var INITIAL_RANGE_BYTES = 16384n;
var DEFAULT_LEAF_CACHE_SIZE = 256;
var DEFAULT_TILE_CACHE_SIZE = 128;
function parseHeader(buffer, etag) {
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
    view.getUint8(6)
  );
  if (magic !== "PMTiles") {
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
    internalCompression: view.getUint8(97),
    tileCompression: view.getUint8(98),
    tileType: view.getUint8(99),
    minZoom: view.getUint8(100),
    maxZoom: view.getUint8(101),
    minLon: view.getInt32(102, true) / 1e7,
    minLat: view.getInt32(106, true) / 1e7,
    maxLon: view.getInt32(110, true) / 1e7,
    maxLat: view.getInt32(114, true) / 1e7,
    centerZoom: view.getUint8(118),
    centerLon: view.getInt32(119, true) / 1e7,
    centerLat: view.getInt32(123, true) / 1e7,
    etag
  };
}
function deserializeDirectory(buf) {
  const reader = new VarintReader(buf);
  const numEntries = reader.readNumber();
  const entries = new Array(numEntries);
  let lastId = 0n;
  for (let i = 0; i < numEntries; i++) {
    lastId += reader.readBigInt();
    entries[i] = { tileId: lastId, offset: 0n, length: 0, runLength: 0 };
  }
  for (let i = 0; i < numEntries; i++) {
    entries[i].runLength = reader.readNumber();
  }
  for (let i = 0; i < numEntries; i++) {
    entries[i].length = reader.readNumber();
  }
  for (let i = 0; i < numEntries; i++) {
    const val = reader.readBigInt();
    if (val === 0n && i > 0) {
      const prev = entries[i - 1];
      entries[i].offset = prev.offset + BigInt(prev.length);
    } else {
      entries[i].offset = val - 1n;
    }
  }
  return entries;
}
function findDirEntry(entries, tileId) {
  let lo = 0;
  let hi = entries.length - 1;
  while (lo <= hi) {
    const mid = lo + hi >>> 1;
    const midId = entries[mid].tileId;
    if (midId === tileId) {
      return entries[mid];
    }
    if (midId < tileId) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return hi >= 0 ? entries[hi] : null;
}
var PMTilesArchive = class {
  constructor(url, options = {}) {
    this.url = url;
    this.fetcher = options.fetcher ?? new RangeFetcher();
    const notAbsent = { isCacheable: (value) => value !== null };
    this.leafCache = new PromiseLruCache(
      options.leafCacheSize ?? DEFAULT_LEAF_CACHE_SIZE,
      notAbsent
    );
    this.tileCacheSize = Math.max(0, options.tileCacheSize ?? DEFAULT_TILE_CACHE_SIZE);
    this.tileCache = new PromiseLruCache(this.tileCacheSize, notAbsent);
    this.decompressFallback = options.decompressGzip;
  }
  url;
  fetcher;
  /**
   * Leaf directories cached as promises: concurrent tile requests hitting
   * the same uncached leaf coalesce onto one Range fetch + decode.
   * Values resolve to `null` only when the leaf range cannot be read.
   */
  leafCache;
  /** Raw tile payloads cached as promises (`tileCacheSize` entries max). */
  tileCache;
  tileCacheSize;
  decompressFallback;
  header = null;
  rootEntries = null;
  initialBuffer = null;
  metadataCache;
  initPromise = null;
  stats = {
    rangeRequests: 0,
    bytesTransferred: 0,
    tileRequests: 0,
    leafCacheHits: 0,
    leafCacheMisses: 0
  };
  getStats() {
    return { ...this.stats };
  }
  async trackedFetchRange(start, end, etag) {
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
  invalidate() {
    this.header = null;
    this.rootEntries = null;
    this.initialBuffer = null;
    this.metadataCache = void 0;
    this.initPromise = null;
    this.leafCache.clear();
    this.tileCache.clear();
  }
  async getHeader() {
    await this.ensureInitialized();
    return this.header;
  }
  async getMetadata() {
    if (this.metadataCache !== void 0) {
      return this.metadataCache;
    }
    return this.withPreconditionRetry(async () => {
      await this.ensureInitialized();
      const header = this.header;
      if (header.jsonMetadataBytes === 0n) {
        this.metadataCache = {};
        return this.metadataCache;
      }
      const metaStart = header.jsonMetadataOffset;
      const metaEnd = metaStart + header.jsonMetadataBytes - 1n;
      let rawBytes;
      if (this.initialBuffer && metaEnd < BigInt(this.initialBuffer.byteLength)) {
        rawBytes = new Uint8Array(
          this.initialBuffer,
          Number(metaStart),
          Number(header.jsonMetadataBytes)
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
        this.decompressFallback
      );
      const text = new TextDecoder().decode(decompressed);
      this.metadataCache = JSON.parse(text);
      return this.metadataCache;
    });
  }
  async getTile(tileId) {
    this.stats.tileRequests++;
    return this.withPreconditionRetry(async () => {
      await this.ensureInitialized();
      if (this.tileCacheSize <= 0) {
        return this.resolveTile(tileId);
      }
      const key = tileId.toString();
      return this.tileCache.getOrLoad(key, () => this.resolveTile(tileId));
    });
  }
  /**
   * Resolve one tile by walking root → leaf directories and fetching its
   * payload range. Assumes `ensureInitialized()` has completed. Leaf
   * directories go through the promise LRU so concurrent walks needing
   * the same leaf share a single Range fetch.
   */
  async resolveTile(tileId) {
    const header = this.header;
    let entries = this.rootEntries;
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
          isGzipped: header.tileCompression === 2 /* Gzip */ || isGzipBytes(res.data),
          etag: res.etag ?? header.etag
        };
      }
      const leafStart = header.leafDirsOffset + entry.offset;
      const leafEnd = leafStart + BigInt(entry.length) - 1n;
      const leafKey = `${leafStart.toString()}-${entry.length}`;
      let leafPromise = this.leafCache.get(leafKey);
      if (leafPromise) {
        this.stats.leafCacheHits++;
      } else {
        this.stats.leafCacheMisses++;
        leafPromise = this.leafCache.getOrLoad(leafKey, async () => {
          const leafRes = await this.trackedFetchRange(leafStart, leafEnd, header.etag);
          if (!leafRes) {
            return null;
          }
          const decompressed = await decompressBlock(
            new Uint8Array(leafRes.data),
            header.internalCompression,
            this.decompressFallback
          );
          return deserializeDirectory(decompressed);
        });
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
  async ensureInitialized() {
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
  async loadHeaderAndRoot() {
    const initialRes = await this.trackedFetchRange(
      0n,
      INITIAL_RANGE_BYTES - 1n
    );
    if (!initialRes) {
      throw new Error(`PMTiles archive not found: ${this.url}`);
    }
    this.initialBuffer = initialRes.data;
    const header = parseHeader(initialRes.data, initialRes.etag);
    this.header = header;
    const rootEnd = header.rootDirOffset + header.rootDirBytes - 1n;
    let rootBytes;
    if (header.rootDirBytes === 0n) {
      this.rootEntries = [];
      return;
    }
    if (rootEnd < BigInt(initialRes.data.byteLength)) {
      rootBytes = new Uint8Array(
        initialRes.data,
        Number(header.rootDirOffset),
        Number(header.rootDirBytes)
      );
    } else {
      const rootRes = await this.trackedFetchRange(
        header.rootDirOffset,
        rootEnd,
        header.etag
      );
      if (!rootRes) {
        throw new Error(`Missing root directory range for ${this.url}`);
      }
      rootBytes = new Uint8Array(rootRes.data);
    }
    const decompressed = await decompressBlock(
      rootBytes,
      header.internalCompression,
      this.decompressFallback
    );
    this.rootEntries = deserializeDirectory(decompressed);
  }
  async withPreconditionRetry(fn) {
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
};

// src/core/subtileset-resolver.ts
function normalizeSubUri(uri) {
  return uri.replace(/^\/+/, "");
}
function toUint8Array(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (typeof value === "string") return new TextEncoder().encode(value);
  return new TextEncoder().encode(JSON.stringify(value));
}
var SubtilesetResolver = class {
  constructor(options = {}) {
    this.options = options;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.strategyOrder = options.strategyOrder ?? ["sqlite", "static"];
    this.cache = new PromiseLruCache(
      Math.max(0, options.cacheSize ?? 128)
    );
  }
  options;
  fetchImpl;
  strategyOrder;
  /**
   * External (sqlite/static) resolutions keyed by normalized subtileset
   * URI. Resolved `null` (absent in every source) stays cached — the
   * default `PromiseLruCache` policy; only rejections self-evict.
   */
  cache;
  /** Drop every cached resolution (call after the underlying sqlite/static metadata changed). */
  clearCache() {
    this.cache.clear();
  }
  async resolve(uri, inlineSubtilesets) {
    const cleanUri = normalizeSubUri(uri);
    if (inlineSubtilesets) {
      const hit = inlineSubtilesets[cleanUri] ?? inlineSubtilesets[uri];
      if (hit !== void 0) {
        return { data: toUint8Array(hit), source: "inline" };
      }
    }
    return this.cache.getOrLoad(cleanUri, () => this.resolveExternal(cleanUri));
  }
  /** Uncached external lookup: SQLite Range and/or static `sub/*.json`, in configured order. */
  async resolveExternal(cleanUri) {
    for (const strategy of this.strategyOrder) {
      if (strategy === "sqlite" && this.options.sqliteUrl && this.options.sqliteAdapter) {
        const res = await this.options.sqliteAdapter.querySubtileset(
          this.options.sqliteUrl,
          cleanUri
        );
        if (res !== null) {
          let bytes = toUint8Array(res);
          if (isGzipBytes(bytes)) {
            bytes = await decompressGzip(bytes, this.options.decompressGzip);
          }
          return { data: bytes, source: "sqlite" };
        }
      }
      if (strategy === "static" && this.options.staticBaseUrl) {
        const res = await this.fetchStatic(cleanUri);
        if (res !== null) {
          return { data: res, source: "static" };
        }
      }
    }
    return null;
  }
  async fetchStatic(cleanUri) {
    const base = this.options.staticBaseUrl;
    const targetUrl = new URL(cleanUri, base.endsWith("/") ? base : `${base}/`).toString();
    const response = await this.fetchImpl(targetUrl);
    if (response.status === 404) {
      return null;
    }
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} fetching static subtileset ${targetUrl}`);
    }
    const ab = await response.arrayBuffer();
    return new Uint8Array(ab);
  }
};
function createSqlJsHttpvfsAdapter(options) {
  const workers = /* @__PURE__ */ new Map();
  const sql = options.sql ?? "SELECT data FROM subtilesets WHERE uri = ? LIMIT 1";
  return {
    async querySubtileset(sqliteUrl, uri) {
      let workerPromise = workers.get(sqliteUrl);
      if (!workerPromise) {
        workerPromise = options.createWorker(sqliteUrl);
        workers.set(sqliteUrl, workerPromise);
      }
      const worker = await workerPromise;
      const rows = await worker.db.query(sql, [uri]);
      if (!rows || rows.length === 0) {
        return null;
      }
      const row = rows[0];
      const value = row.data ?? Object.values(row)[0];
      if (value === void 0 || value === null) {
        return null;
      }
      if (value instanceof Uint8Array || typeof value === "string") {
        return value;
      }
      if (ArrayBuffer.isView(value)) {
        return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      }
      return String(value);
    }
  };
}

// src/core/sharded-source.ts
function resolveRelativeUrl(baseUrl, relativePath) {
  try {
    return new URL(relativePath, baseUrl).toString();
  } catch {
    const slashIdx = baseUrl.lastIndexOf("/");
    const dir = slashIdx >= 0 ? baseUrl.slice(0, slashIdx + 1) : "";
    return `${dir}${relativePath}`;
  }
}
function directoryUrl(fileUrl) {
  const clean = fileUrl.split("?")[0] ?? fileUrl;
  const slashIdx = clean.lastIndexOf("/");
  return slashIdx >= 0 ? clean.slice(0, slashIdx + 1) : "./";
}
function inferDefaultYScheme(config) {
  if (config.yScheme) return config.yScheme;
  if (config.tileFormat === "terrain") return "tms";
  return "xyz";
}
var ShardedPMTilesSource = class {
  constructor(config, options = {}) {
    this.config = config;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.fetcher = options.fetcher ?? new RangeFetcher(this.fetchImpl);
    this.yScheme = inferDefaultYScheme(config);
  }
  config;
  fetcher;
  fetchImpl;
  yScheme;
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
  metadataResourceCache = new PromiseLruCache(64);
  manifest = null;
  archives = [];
  metadataShardIndex = 0;
  subtilesetResolver = null;
  initPromise = null;
  getManifest() {
    return this.manifest;
  }
  getArchiveYScheme() {
    return this.yScheme;
  }
  async init() {
    if (this.archives.length > 0) return;
    if (!this.initPromise) {
      this.initPromise = this.loadSource().catch((err) => {
        this.initPromise = null;
        throw err;
      });
    }
    await this.initPromise;
  }
  async getHeader(shardIndex) {
    await this.init();
    const idx = shardIndex ?? this.metadataShardIndex;
    const archive = this.archives[idx];
    if (!archive) {
      throw new RangeError(`Shard index ${idx} out of range (0..${this.archives.length - 1})`);
    }
    return archive.getHeader();
  }
  async getMetadata() {
    await this.init();
    const archive = this.archives[this.metadataShardIndex];
    if (!archive) {
      throw new Error(`Metadata shard ${this.metadataShardIndex} not available`);
    }
    return archive.getMetadata();
  }
  /**
   * Retrieve a named metadata resource (`layer.json`, `tileset.json`, `tilemapresource.xml`).
   * If `json_metadata` stores resources keyed by filename, returns `metadata[resourceName]`;
   * otherwise returns the root metadata object itself.
   */
  async getMetadataResource(resourceName) {
    const metadata = await this.getMetadata();
    if (metadata && typeof metadata === "object" && resourceName in metadata) {
      return metadata[resourceName];
    }
    if (resourceName === "tileset.json" && this.manifest?.tileset_json) {
      const tilesetUrl = resolveRelativeUrl(this.config.url, this.manifest.tileset_json);
      const text = await this.fetchMetadataTextCached(tilesetUrl);
      if (text !== null) {
        return text;
      }
    }
    if (this.manifest?.meta_dir || this.manifest?.tileset_json) {
      const base = this.manifest?.meta_dir ? resolveRelativeUrl(this.config.url, `${this.manifest.meta_dir.replace(/\/+$/, "")}/`) : directoryUrl(this.config.url);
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
  fetchMetadataTextCached(url) {
    return this.metadataResourceCache.getOrLoad(url, async () => {
      const res = await this.fetchImpl(url);
      return res.ok ? await res.text() : null;
    });
  }
  /**
   * Resolve a 3D Tiles 1.1 subtileset (`sub/*.json`) using inline metadata,
   * `meta_sqlite` (HTTP Range SQLite), or pre-extracted static files.
   */
  async getSubtileset(uri) {
    await this.init();
    const metadata = await this.getMetadata();
    const inlineSubtilesets = metadata && typeof metadata.subtilesets === "object" && metadata.subtilesets !== null ? metadata.subtilesets : void 0;
    return this.subtilesetResolver.resolve(uri, inlineSubtilesets);
  }
  /**
   * Fetch a tile at `(z, x, y)` where `incomingYScheme` describes the caller's Y convention
   * (defaults to `'xyz'`, standard for web imagery/Service Worker URLs).
   */
  async getTile(z, x, y, incomingYScheme = "xyz") {
    await this.init();
    const count = this.archives.length;
    const shardIdx = (x % count + count) % count;
    const archive = this.archives[shardIdx];
    const archiveY = this.yScheme === incomingYScheme ? y : flipY(z, y);
    const tileId = zxyToTileId(z, x, archiveY);
    return archive.getTile(tileId);
  }
  invalidate() {
    for (const archive of this.archives) {
      archive.invalidate();
    }
    this.subtilesetResolver?.clearCache();
    this.metadataResourceCache.clear();
  }
  /**
   * Preload headers and root directories for all shards in parallel.
   */
  async warmup() {
    await this.init();
    await Promise.all(this.archives.map((archive) => archive.getHeader()));
  }
  /**
   * Aggregate HTTP Range and cache statistics across all shards.
   */
  getStats() {
    const totals = {
      rangeRequests: 0,
      bytesTransferred: 0,
      tileRequests: 0,
      leafCacheHits: 0,
      leafCacheMisses: 0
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
  async loadSource() {
    const url = this.config.url;
    const isManifest = url.split("?")[0].endsWith(".shards.json");
    const archiveOpts = {
      fetcher: this.fetcher,
      leafCacheSize: this.config.leafCacheSize,
      tileCacheSize: this.config.tileCacheSize,
      decompressGzip: this.config.decompressGzip
    };
    if (!isManifest) {
      this.archives = [new PMTilesArchive(url, archiveOpts)];
      this.metadataShardIndex = 0;
      this.subtilesetResolver = new SubtilesetResolver({
        staticBaseUrl: this.config.subtilesetBaseUrl ?? directoryUrl(url),
        sqliteAdapter: this.config.sqliteAdapter,
        fetchImpl: this.fetchImpl,
        decompressGzip: this.config.decompressGzip
      });
      return;
    }
    const res = await this.fetchImpl(url);
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} loading shards manifest ${url}`);
    }
    const manifest = await res.json();
    if (!Array.isArray(manifest.shards) || manifest.shards.length === 0) {
      throw new Error(`Invalid shards manifest at ${url}: missing shards array`);
    }
    this.manifest = manifest;
    const sortedShards = [...manifest.shards].sort((a, b) => a.index - b.index);
    this.archives = sortedShards.map(
      (shard) => new PMTilesArchive(resolveRelativeUrl(url, shard.file), archiveOpts)
    );
    this.metadataShardIndex = manifest.metadata_shard ?? 0;
    const sqliteUrl = manifest.meta_sqlite ? resolveRelativeUrl(url, manifest.meta_sqlite) : void 0;
    const staticBaseUrl = this.config.subtilesetBaseUrl ?? (manifest.meta_dir ? resolveRelativeUrl(url, `${manifest.meta_dir.replace(/\/+$/, "")}/`) : directoryUrl(url));
    const strategyOrder = manifest.meta_dir || manifest.tileset_json ? ["static", "sqlite"] : ["sqlite", "static"];
    this.subtilesetResolver = new SubtilesetResolver({
      staticBaseUrl,
      sqliteUrl,
      sqliteAdapter: this.config.sqliteAdapter,
      strategyOrder,
      fetchImpl: this.fetchImpl,
      decompressGzip: this.config.decompressGzip
    });
  }
};

export {
  Compression,
  TileType,
  VarintReader,
  zxyToTileId,
  flipY,
  isGzipBytes,
  decompressGzip,
  decompressBlock,
  RangeNotSupportedError,
  PreconditionFailedError,
  HttpStatusError,
  RangeFetcher,
  parseHeader,
  deserializeDirectory,
  findDirEntry,
  PMTilesArchive,
  SubtilesetResolver,
  createSqlJsHttpvfsAdapter,
  ShardedPMTilesSource
};
//# sourceMappingURL=chunk-P46JUIER.js.map