import {
  readCogMetadata
} from "./chunk-66DJRC3M.js";
import {
  PromiseLruCache
} from "./chunk-KC5WRMLJ.js";

// src/core/copc.ts
function readAscii(bytes, start, length) {
  let out = "";
  for (let i = 0; i < length; i++) {
    const c = bytes[start + i] ?? 0;
    if (c === 0) break;
    out += String.fromCharCode(c);
  }
  return out;
}
async function fetchBytes(fetcher, url, start, end) {
  const res = await fetcher.fetchRange(url, start, end);
  if (!res) {
    throw new Error(`Range [${start}-${end}] unavailable for ${url}`);
  }
  return new Uint8Array(res.data);
}
async function readCopcHeader(url, fetcher) {
  const hdr = await fetchBytes(fetcher, url, 0n, 374n);
  if (hdr.byteLength < 375 || readAscii(hdr, 0, 4) !== "LASF") {
    throw new Error(`Not a valid LAS/COPC file: ${url}`);
  }
  const dv = new DataView(hdr.buffer, hdr.byteOffset, hdr.byteLength);
  const versionMajor = hdr[24] ?? 0;
  const versionMinor = hdr[25] ?? 0;
  const headerSize = dv.getUint16(94, true);
  const offsetToPointData = dv.getUint32(96, true);
  const numberOfVlrs = dv.getUint32(100, true);
  const pointDataRecordFormat = hdr[104] ?? 0;
  const pointDataRecordLength = dv.getUint16(105, true);
  const scale = [
    dv.getFloat64(131, true),
    dv.getFloat64(139, true),
    dv.getFloat64(147, true)
  ];
  const offset = [
    dv.getFloat64(155, true),
    dv.getFloat64(163, true),
    dv.getFloat64(171, true)
  ];
  const maxX = dv.getFloat64(179, true);
  const minX = dv.getFloat64(187, true);
  const maxY = dv.getFloat64(195, true);
  const minY = dv.getFloat64(203, true);
  const maxZ = dv.getFloat64(211, true);
  const minZ = dv.getFloat64(219, true);
  const pointCount = dv.getBigUint64(247, true);
  const vlrRegionLen = Math.max(0, offsetToPointData - headerSize);
  if (vlrRegionLen < 54 || numberOfVlrs === 0) {
    throw new Error(`COPC info VLR missing in ${url}`);
  }
  const vlrLen = Math.min(vlrRegionLen, 65536);
  const vlrBytes = await fetchBytes(
    fetcher,
    url,
    BigInt(headerSize),
    BigInt(headerSize + vlrLen - 1)
  );
  const vdv = new DataView(vlrBytes.buffer, vlrBytes.byteOffset, vlrBytes.byteLength);
  let pos = 0;
  let copcInfo;
  for (let i = 0; i < numberOfVlrs && pos + 54 <= vlrBytes.byteLength; i++) {
    const userId = readAscii(vlrBytes, pos + 2, 16);
    const recordId = vdv.getUint16(pos + 18, true);
    const recLen = vdv.getUint16(pos + 20, true);
    const dataStart = pos + 54;
    if (userId === "copc" && recordId === 1 && dataStart + 56 <= vlrBytes.byteLength) {
      copcInfo = {
        centerX: vdv.getFloat64(dataStart, true),
        centerY: vdv.getFloat64(dataStart + 8, true),
        centerZ: vdv.getFloat64(dataStart + 16, true),
        halfSize: vdv.getFloat64(dataStart + 24, true),
        spacing: vdv.getFloat64(dataStart + 32, true),
        rootHierOffset: vdv.getBigUint64(dataStart + 40, true),
        rootHierSize: vdv.getBigUint64(dataStart + 48, true)
      };
      break;
    }
    pos = dataStart + recLen;
  }
  if (!copcInfo) {
    throw new Error(`COPC info VLR (userId='copc', recordId=1) not found in ${url}`);
  }
  return {
    versionMajor,
    versionMinor,
    headerSize,
    offsetToPointData,
    numberOfVlrs,
    pointDataRecordFormat,
    pointDataRecordLength,
    pointCount,
    scale,
    offset,
    min: [minX, minY, minZ],
    max: [maxX, maxY, maxZ],
    copcInfo
  };
}
function nodeIntersectsBounds(info, level, x, y, z, bounds) {
  const step = info.halfSize * 2 / 2 ** level;
  const minX = info.centerX - info.halfSize + x * step;
  const minY = info.centerY - info.halfSize + y * step;
  const minZ = info.centerZ - info.halfSize + z * step;
  return minX + step >= bounds.minX && minX <= bounds.maxX && minY + step >= bounds.minY && minY <= bounds.maxY && minZ + step >= bounds.minZ && minZ <= bounds.maxZ;
}
async function queryCopcOctree(url, fetcher, header, bounds, options = {}) {
  const maxNodes = Math.max(1, options.maxNodes ?? 512);
  const results = [];
  const visitPage = async (offset, byteSize) => {
    if (results.length >= maxNodes || byteSize <= 0n) return;
    const buf = await fetchBytes(fetcher, url, offset, offset + byteSize - 1n);
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const count = Math.floor(buf.byteLength / 32);
    for (let i = 0; i < count && results.length < maxNodes; i++) {
      const p = i * 32;
      const level = dv.getInt32(p, true);
      const x = dv.getInt32(p + 4, true);
      const y = dv.getInt32(p + 8, true);
      const z = dv.getInt32(p + 12, true);
      const entryOffset = dv.getBigInt64(p + 16, true);
      const entrySize = dv.getInt32(p + 24, true);
      const pointCount = dv.getInt32(p + 28, true);
      if (level < 0 || !nodeIntersectsBounds(header.copcInfo, level, x, y, z, bounds)) {
        continue;
      }
      if (pointCount === -1) {
        if (entryOffset >= 0n && entrySize > 0) {
          await visitPage(entryOffset, BigInt(entrySize));
        }
      } else if (pointCount > 0 && entryOffset >= 0n && entrySize > 0) {
        results.push({
          level,
          x,
          y,
          z,
          offset: entryOffset,
          byteSize: entrySize,
          pointCount
        });
      }
    }
  };
  await visitPage(header.copcInfo.rootHierOffset, header.copcInfo.rootHierSize);
  return results;
}

// src/core/stac.ts
function resolveHref(href, baseUrl) {
  if (!baseUrl) return href;
  try {
    return new URL(href, baseUrl).toString();
  } catch {
    return href;
  }
}
function findBandHref(assets, commonNames, fallbackKeys, baseUrl) {
  for (const [, asset] of Object.entries(assets)) {
    const bands = asset["eo:bands"];
    if (Array.isArray(bands)) {
      for (const b of bands) {
        if (b.common_name && commonNames.includes(b.common_name.toLowerCase())) {
          return resolveHref(asset.href, baseUrl);
        }
      }
    }
  }
  for (const key of fallbackKeys) {
    const asset = assets[key];
    if (asset?.href) {
      return resolveHref(asset.href, baseUrl);
    }
  }
  return void 0;
}
function parseStacItem(item, options = {}) {
  const assets = item.assets ?? {};
  const baseUrl = options.baseUrl;
  const visualAsset = assets.visual ?? assets.tci ?? assets.TCI;
  const visualUrl = visualAsset?.href ? resolveHref(visualAsset.href, baseUrl) : void 0;
  const redUrl = findBandHref(assets, ["red"], ["red", "B04", "b04"], baseUrl);
  const greenUrl = findBandHref(assets, ["green"], ["green", "B03", "b03"], baseUrl);
  const blueUrl = findBandHref(assets, ["blue"], ["blue", "B02", "b02"], baseUrl);
  const nirUrl = findBandHref(assets, ["nir", "nir08"], ["nir", "nir08", "B08", "b08"], baseUrl);
  const bbox = Array.isArray(item.bbox) && item.bbox.length >= 4 ? [item.bbox[0], item.bbox[1], item.bbox[2], item.bbox[3]] : void 0;
  return {
    ...item.id ? { id: item.id } : {},
    ...typeof item.properties?.datetime === "string" ? { datetime: item.properties.datetime } : {},
    ...bbox ? { bbox } : {},
    ...visualUrl ? { visualUrl } : {},
    ...redUrl ? { redUrl } : {},
    ...greenUrl ? { greenUrl } : {},
    ...blueUrl ? { blueUrl } : {},
    ...nirUrl ? { nirUrl } : {}
  };
}
async function fromStacItem(urlOrItem, options = {}) {
  if (typeof urlOrItem !== "string") {
    return parseStacItem(urlOrItem, options);
  }
  const fetchFn = options.fetchImpl ?? fetch;
  const res = await fetchFn(urlOrItem);
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} fetching STAC Item ${urlOrItem}`);
  }
  const item = await res.json();
  return parseStacItem(item, { ...options, baseUrl: options.baseUrl ?? urlOrItem });
}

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

// src/core/precache.ts
var MAX_MERCATOR_LAT = 85.0511287798066;
function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}
function lonLatToTileXY(lonDeg, latDeg, level, scheme) {
  const nx = scheme === "geographic" ? 2 ** (level + 1) : 2 ** level;
  const ny = 2 ** level;
  const lon = clamp(lonDeg, -180, 180 - 1e-12);
  const x = clamp(Math.floor((lon + 180) / 360 * nx), 0, nx - 1);
  if (scheme === "geographic") {
    const lat2 = clamp(latDeg, -90 + 1e-12, 90);
    const y2 = clamp(Math.floor((90 - lat2) / 180 * ny), 0, ny - 1);
    return { x, y: y2 };
  }
  const lat = clamp(latDeg, -MAX_MERCATOR_LAT, MAX_MERCATOR_LAT);
  const sinLat = Math.sin(lat * Math.PI / 180);
  const mercY = 0.5 - Math.log((1 + sinLat) / (1 - sinLat)) / (4 * Math.PI);
  const y = clamp(Math.floor(mercY * ny), 0, ny - 1);
  return { x, y };
}
async function precacheBounds(options) {
  const scheme = options.tilingScheme ?? "web-mercator";
  const minZoom = Math.max(0, Math.floor(options.minZoom));
  const maxZoom = Math.max(minZoom, Math.floor(options.maxZoom));
  const concurrency = Math.max(1, Math.floor(options.concurrency ?? 4));
  const west = Math.min(options.west, options.east);
  const east = Math.max(options.west, options.east);
  const south = Math.min(options.south, options.north);
  const north = Math.max(options.south, options.north);
  const coords = [];
  for (let z = minZoom; z <= maxZoom; z++) {
    const nw = lonLatToTileXY(west, north, z, scheme);
    const se = lonLatToTileXY(east, south, z, scheme);
    const minX = Math.min(nw.x, se.x);
    const maxX = Math.max(nw.x, se.x);
    const minY = Math.min(nw.y, se.y);
    const maxY = Math.max(nw.y, se.y);
    for (let y = minY; y <= maxY; y++) {
      for (let x = minX; x <= maxX; x++) {
        coords.push({ z, x, y });
      }
    }
  }
  await options.source.init();
  let cursor = 0;
  let tilesChecked = 0;
  let tilesCached = 0;
  let tilesMissing = 0;
  const total = coords.length;
  const worker = async () => {
    while (true) {
      if (options.signal?.aborted) return;
      const idx = cursor++;
      if (idx >= total) return;
      const c = coords[idx];
      const tile = await options.source.getTile(c.z, c.x, c.y, "xyz");
      tilesChecked++;
      if (tile) tilesCached++;
      else tilesMissing++;
      options.onProgress?.(tilesChecked, total);
    }
  };
  const workers = Array.from({ length: Math.min(concurrency, total) }, () => worker());
  await Promise.all(workers);
  return {
    tilesChecked,
    tilesCached,
    tilesMissing,
    aborted: Boolean(options.signal?.aborted)
  };
}

export {
  readCopcHeader,
  queryCopcOctree,
  parseStacItem,
  fromStacItem,
  isZstdSupported,
  detectRuntimeCapabilities,
  diagnoseRangeHost,
  CogMetadataCache,
  defaultMetadataCache,
  readCogMetadataCached,
  precacheBounds
};
//# sourceMappingURL=chunk-MXHKXKRW.js.map