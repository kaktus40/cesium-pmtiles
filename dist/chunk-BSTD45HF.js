import {
  readCogMetadata
} from "./chunk-JNDQ4TOB.js";
import {
  PromiseLruCache
} from "./chunk-KC5WRMLJ.js";

// src/core/runtime-support.ts
function probeDecompressionFormat(scope, format) {
  let ctor;
  try {
    ctor = scope.DecompressionStream;
  } catch {
    return false;
  }
  if (typeof ctor !== "function") return false;
  try {
    new ctor(format);
    return true;
  } catch {
    return false;
  }
}
function isZstdSupported(scope = globalThis) {
  return probeDecompressionFormat(scope, "zstd");
}
function detectRuntimeCapabilities(scope = globalThis) {
  const safeGet = (read) => {
    try {
      return read();
    } catch {
      return void 0;
    }
  };
  const present = (read) => {
    const value = safeGet(read);
    return value !== void 0 && value !== null;
  };
  return {
    decompressionStream: safeGet(() => scope.DecompressionStream) !== void 0,
    gzip: probeDecompressionFormat(scope, "gzip"),
    deflate: probeDecompressionFormat(scope, "deflate"),
    zstd: probeDecompressionFormat(scope, "zstd"),
    createImageBitmap: present(() => scope.createImageBitmap),
    offscreenCanvas: present(() => scope.OffscreenCanvas),
    indexedDb: present(() => scope.indexedDB),
    serviceWorker: present(() => scope.navigator?.serviceWorker),
    webWorker: present(() => scope.Worker),
    crossOriginIsolated: safeGet(() => scope.crossOriginIsolated) === true
  };
}

// src/core/host-diagnostic.ts
var PROBE_RANGE = "bytes=0-1023";
async function diagnoseRangeHost(url, fetchImpl = fetch) {
  const checks = [];
  let response;
  try {
    response = await fetchImpl(url, {
      headers: { Range: PROBE_RANGE },
      mode: "cors",
      credentials: "omit",
      cache: "no-store"
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    checks.push({
      id: "reachable",
      label: "Host reachable (CORS-readable)",
      ok: false,
      detail: `Request failed (${message}). Cross-origin hosts must serve Access-Control-Allow-Origin and expose Content-Range/ETag via Access-Control-Expose-Headers; same-origin files need no CORS.`
    });
    return { url, ok: false, status: null, checks };
  }
  checks.push({
    id: "reachable",
    label: "Host reachable (CORS-readable)",
    ok: true,
    detail: `HTTP ${response.status} received.`
  });
  const rangeStatusOk = response.status === 206;
  checks.push({
    id: "rangeStatus",
    label: "Range request answered with 206 Partial Content",
    ok: rangeStatusOk,
    detail: rangeStatusOk ? "Status 206 \u2014 byte ranges are honoured." : `Status ${response.status} instead of 206 \u2014 the host ignores the Range header and streams whole files; PMTiles/COG streaming needs a Range-capable static host.`
  });
  const contentRange = response.headers.get("Content-Range");
  const contentRangeOk = contentRange !== null && /^bytes \d+-\d+\/\d+$/.test(contentRange);
  checks.push({
    id: "contentRange",
    label: "Content-Range header present and well-formed",
    ok: contentRangeOk,
    detail: contentRangeOk ? `Content-Range: ${contentRange}` : contentRange === null ? "Header missing \u2014 the reader cannot learn slice offsets/totals from it." : `Malformed value \u201C${contentRange}\u201D.`
  });
  const acceptRanges = response.headers.get("Accept-Ranges");
  checks.push({
    id: "acceptRanges",
    label: "Accept-Ranges advertises byte ranges (advisory)",
    ok: acceptRanges !== null && acceptRanges.toLowerCase() === "bytes",
    detail: acceptRanges !== null ? `Accept-Ranges: ${acceptRanges}` : "Header missing (advisory only \u2014 some correct hosts omit it)."
  });
  const contentLength = response.headers.get("Content-Length");
  checks.push({
    id: "contentLength",
    label: "Content-Length present on the slice (advisory)",
    ok: contentLength !== null && /^\d+$/.test(contentLength),
    detail: contentLength !== null ? `Content-Length: ${contentLength} bytes for this slice.` : "Header missing (advisory only)."
  });
  const etag = response.headers.get("ETag");
  checks.push({
    id: "etag",
    label: "ETag present for cache invalidation (advisory)",
    ok: etag !== null,
    detail: etag !== null ? `ETag: ${etag}` : "No ETag \u2014 persistent caches fall back to TTL-only freshness."
  });
  let bodyOk = false;
  let bodyDetail;
  try {
    const body = await response.arrayBuffer();
    bodyOk = true;
    bodyDetail = `Read ${body.byteLength} bytes of the requested slice.`;
  } catch (error) {
    bodyDetail = `Body could not be read (${error instanceof Error ? error.message : String(error)}).`;
  }
  checks.push({
    id: "bodyReadable",
    label: "Slice body readable",
    ok: bodyOk,
    detail: bodyDetail
  });
  return {
    url,
    ok: rangeStatusOk && contentRangeOk && bodyOk,
    status: response.status,
    checks
  };
}

// src/core/cog-metadata-cache.ts
var CogMetadataCache = class {
  cache;
  constructor(options = {}) {
    this.cache = new PromiseLruCache(options.maxEntries ?? 256);
  }
  /** Number of entries currently held (for tests/diagnostics). */
  get size() {
    return this.cache.size;
  }
  /** Drop every cached metadata entry. Pending parses are unaffected. */
  clear() {
    this.cache.clear();
  }
  /** Drop one entry by URL; pending parses are unaffected. Returns whether an entry was present. */
  delete(url) {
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
  getOrLoad(url, rangeFetcher) {
    return this.cache.getOrLoad(url, () => readCogMetadata(url, rangeFetcher));
  }
};
var defaultMetadataCache = new CogMetadataCache();
async function readCogMetadataCached(url, rangeFetcher) {
  return defaultMetadataCache.getOrLoad(url, rangeFetcher);
}

export {
  isZstdSupported,
  detectRuntimeCapabilities,
  diagnoseRangeHost,
  CogMetadataCache,
  defaultMetadataCache,
  readCogMetadataCached
};
//# sourceMappingURL=chunk-BSTD45HF.js.map