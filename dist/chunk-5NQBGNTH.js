import {
  readCogMetadata
} from "./chunk-3S6IUWEP.js";
import {
  PromiseLruCache
} from "./chunk-KC5WRMLJ.js";

// src/core/fgb-decoder.ts
var FGB_MAGIC = [102, 103, 98, 3, 102, 103, 98];
var NODE_BYTE_SIZE = 40;
var textDecoder = new TextDecoder();
var FgbGeometryType = /* @__PURE__ */ ((FgbGeometryType2) => {
  FgbGeometryType2[FgbGeometryType2["Unknown"] = 0] = "Unknown";
  FgbGeometryType2[FgbGeometryType2["Point"] = 1] = "Point";
  FgbGeometryType2[FgbGeometryType2["LineString"] = 2] = "LineString";
  FgbGeometryType2[FgbGeometryType2["Polygon"] = 3] = "Polygon";
  FgbGeometryType2[FgbGeometryType2["MultiPoint"] = 4] = "MultiPoint";
  FgbGeometryType2[FgbGeometryType2["MultiLineString"] = 5] = "MultiLineString";
  FgbGeometryType2[FgbGeometryType2["MultiPolygon"] = 6] = "MultiPolygon";
  return FgbGeometryType2;
})(FgbGeometryType || {});
function readU16(dv, off) {
  return dv.getUint16(off, true);
}
function readI32(dv, off) {
  return dv.getInt32(off, true);
}
function readU32(dv, off) {
  return dv.getUint32(off, true);
}
function readU64(dv, off) {
  return dv.getBigUint64(off, true);
}
function readF64(dv, off) {
  return dv.getFloat64(off, true);
}
function readString(bytes, dv, strOff) {
  const len = readU32(dv, strOff);
  return textDecoder.decode(bytes.subarray(strOff + 4, strOff + 4 + len));
}
function fbFieldOffset(dv, tablePos, vtableFieldIdx) {
  const vtablePos = tablePos - readI32(dv, tablePos);
  const vtableLen = readU16(dv, vtablePos);
  const slot = 4 + vtableFieldIdx * 2;
  if (slot >= vtableLen) return 0;
  const rel = readU16(dv, vtablePos + slot);
  return rel === 0 ? 0 : tablePos + rel;
}
function calcTreeLevels(featuresCount, nodeSize) {
  if (nodeSize < 2 || featuresCount <= 0) return [];
  const counts = [];
  let n = featuresCount;
  counts.push(n);
  while (n > 1) {
    n = Math.ceil(n / nodeSize);
    counts.push(n);
  }
  return counts.reverse();
}
async function readFgbHeader(url, fetcher) {
  const probe = await fetcher.fetchRange(url, 0n, 16383n);
  if (!probe || probe.data.byteLength < 16) {
    throw new Error(`Failed to read FlatGeobuf header from ${url}`);
  }
  let buf = new Uint8Array(probe.data);
  for (let i = 0; i < FGB_MAGIC.length; i++) {
    if (buf[i] !== FGB_MAGIC[i]) {
      throw new Error(`Invalid FlatGeobuf magic bytes in ${url}`);
    }
  }
  const dv0 = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const headerSize = readU32(dv0, 8);
  const totalHeaderEnd = 12 + headerSize;
  if (buf.byteLength < totalHeaderEnd) {
    const rest = await fetcher.fetchRange(url, 0n, BigInt(totalHeaderEnd - 1));
    if (!rest || rest.data.byteLength < totalHeaderEnd) {
      throw new Error(`Truncated FlatGeobuf header in ${url}`);
    }
    buf = new Uint8Array(rest.data);
  }
  const hdrBytes = buf.subarray(12, totalHeaderEnd);
  const dv = new DataView(hdrBytes.buffer, hdrBytes.byteOffset, hdrBytes.byteLength);
  const rootPos = readU32(dv, 0);
  const nameOff = fbFieldOffset(dv, rootPos, 0);
  const name = nameOff ? readString(hdrBytes, dv, nameOff + readU32(dv, nameOff)) : void 0;
  const geomTypeOff = fbFieldOffset(dv, rootPos, 2);
  const geometryType = geomTypeOff ? hdrBytes[geomTypeOff] : 0 /* Unknown */;
  const featCountOff = fbFieldOffset(dv, rootPos, 6);
  const featuresCount = featCountOff ? Number(readU64(dv, featCountOff)) : 0;
  const nodeSizeOff = fbFieldOffset(dv, rootPos, 7);
  const indexNodeSize = nodeSizeOff ? readU16(dv, nodeSizeOff) : 16;
  const colsOff = fbFieldOffset(dv, rootPos, 8);
  const columns = [];
  if (colsOff) {
    const vecPos = colsOff + readU32(dv, colsOff);
    const len = readU32(dv, vecPos);
    for (let i = 0; i < len; i++) {
      const elemPtr = vecPos + 4 + i * 4;
      const colPos = elemPtr + readU32(dv, elemPtr);
      const colNameOff = fbFieldOffset(dv, colPos, 0);
      const colTypeOff = fbFieldOffset(dv, colPos, 1);
      columns.push({
        name: colNameOff ? readString(hdrBytes, dv, colNameOff + readU32(dv, colNameOff)) : `col_${i}`,
        type: colTypeOff ? hdrBytes[colTypeOff] : 11
      });
    }
  }
  const indexOffset = BigInt(totalHeaderEnd);
  const levels = calcTreeLevels(featuresCount, indexNodeSize);
  const totalNodes = levels.reduce((a, b) => a + b, 0);
  const featuresOffset = indexOffset + BigInt(totalNodes * NODE_BYTE_SIZE);
  return {
    ...name ? { name } : {},
    geometryType,
    featuresCount,
    indexNodeSize,
    columns,
    indexOffset,
    featuresOffset
  };
}
function decodeFeatureRecord(bytes, header) {
  if (bytes.byteLength < 8) return null;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const rootPos = readU32(dv, 0);
  const geomFieldOff = fbFieldOffset(dv, rootPos, 0);
  if (!geomFieldOff) return null;
  const geomPos = geomFieldOff + readU32(dv, geomFieldOff);
  const xyOff = fbFieldOffset(dv, geomPos, 1);
  const endsOff = fbFieldOffset(dv, geomPos, 3);
  const typeOff = fbFieldOffset(dv, geomPos, 4);
  const gType = typeOff ? bytes[typeOff] : header.geometryType;
  const coords = [];
  if (xyOff) {
    const vecPos = xyOff + readU32(dv, xyOff);
    const len = readU32(dv, vecPos);
    for (let i = 0; i < len; i++) {
      coords.push(readF64(dv, vecPos + 4 + i * 8));
    }
  }
  const ends = [];
  if (endsOff) {
    const vecPos = endsOff + readU32(dv, endsOff);
    const len = readU32(dv, vecPos);
    for (let i = 0; i < len; i++) {
      ends.push(readU32(dv, vecPos + 4 + i * 4));
    }
  }
  const toPairs = (startPair, endPair) => {
    const out = [];
    for (let p = startPair; p < endPair; p++) {
      out.push([coords[p * 2], coords[p * 2 + 1]]);
    }
    return out;
  };
  let geometry;
  if (gType === 1 /* Point */) {
    geometry = { type: "Point", coordinates: [coords[0] ?? 0, coords[1] ?? 0] };
  } else if (gType === 2 /* LineString */) {
    geometry = { type: "LineString", coordinates: toPairs(0, coords.length / 2) };
  } else if (gType === 3 /* Polygon */) {
    const rings = [];
    if (ends.length === 0) {
      rings.push(toPairs(0, coords.length / 2));
    } else {
      let prev = 0;
      for (const e of ends) {
        rings.push(toPairs(prev, e));
        prev = e;
      }
    }
    geometry = { type: "Polygon", coordinates: rings };
  } else {
    geometry = { type: "MultiPoint", coordinates: toPairs(0, coords.length / 2) };
  }
  const properties = {};
  const propsFieldOff = fbFieldOffset(dv, rootPos, 1);
  if (propsFieldOff) {
    const vecPos = propsFieldOff + readU32(dv, propsFieldOff);
    const byteLen = readU32(dv, vecPos);
    const pStart = vecPos + 4;
    let p = pStart;
    const pEnd = pStart + byteLen;
    while (p + 2 <= pEnd) {
      const colIdx = readU16(dv, p);
      p += 2;
      const col = header.columns[colIdx];
      if (!col) break;
      const t = col.type;
      if (t === 11) {
        const slen = readU32(dv, p);
        p += 4;
        properties[col.name] = textDecoder.decode(bytes.subarray(p, p + slen));
        p += slen;
      } else if (t === 10) {
        properties[col.name] = readF64(dv, p);
        p += 8;
      } else if (t === 6) {
        properties[col.name] = readI32(dv, p);
        p += 4;
      } else if (t === 2) {
        properties[col.name] = bytes[p] !== 0;
        p += 1;
      } else {
        break;
      }
    }
  }
  return { type: "Feature", geometry, properties };
}
async function queryFgbBounds(options) {
  const header = options.header ?? await readFgbHeader(options.url, options.fetcher);
  if (header.featuresCount === 0 || header.indexNodeSize < 2) {
    return [];
  }
  const levels = calcTreeLevels(header.featuresCount, header.indexNodeSize);
  const levelByteOffsets = [];
  let acc = header.indexOffset;
  for (const count of levels) {
    levelByteOffsets.push(acc);
    acc += BigInt(count * NODE_BYTE_SIZE);
  }
  const matchingOffsets = [];
  const maxFeatures = options.maxFeatures ?? Infinity;
  const visitRange = async (levelIdx, nodeStartIdx, nodeEndIdx) => {
    if (matchingOffsets.length >= maxFeatures) return;
    const levelCount = levels[levelIdx];
    const clampedEnd = Math.min(nodeEndIdx, levelCount);
    if (nodeStartIdx >= clampedEnd) return;
    const byteStart = levelByteOffsets[levelIdx] + BigInt(nodeStartIdx * NODE_BYTE_SIZE);
    const byteEnd = levelByteOffsets[levelIdx] + BigInt(clampedEnd * NODE_BYTE_SIZE) - 1n;
    const res = await options.fetcher.fetchRange(options.url, byteStart, byteEnd);
    if (!res) return;
    const buf = new Uint8Array(res.data);
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const isLeaf = levelIdx === levels.length - 1;
    for (let i = 0; i < clampedEnd - nodeStartIdx; i++) {
      const off = i * NODE_BYTE_SIZE;
      if (off + NODE_BYTE_SIZE > buf.byteLength) break;
      const minX = readF64(dv, off);
      const minY = readF64(dv, off + 8);
      const maxX = readF64(dv, off + 16);
      const maxY = readF64(dv, off + 24);
      const nodeVal = readU64(dv, off + 32);
      if (maxX < options.west || minX > options.east || maxY < options.south || minY > options.north) {
        continue;
      }
      if (isLeaf) {
        matchingOffsets.push(header.featuresOffset + nodeVal);
        if (matchingOffsets.length >= maxFeatures) return;
      } else {
        const childStart = Number(nodeVal);
        await visitRange(levelIdx + 1, childStart, childStart + header.indexNodeSize);
      }
    }
  };
  await visitRange(0, 0, 1);
  const features = [];
  for (const featOffset of matchingOffsets) {
    const headRes = await options.fetcher.fetchRange(options.url, featOffset, featOffset + 3n);
    if (!headRes || headRes.data.byteLength < 4) continue;
    const size = new DataView(headRes.data).getUint32(0, true);
    if (size === 0) continue;
    const bodyRes = await options.fetcher.fetchRange(
      options.url,
      featOffset + 4n,
      featOffset + 4n + BigInt(size) - 1n
    );
    if (!bodyRes) continue;
    const feat = decodeFeatureRecord(new Uint8Array(bodyRes.data), header);
    if (feat) features.push(feat);
  }
  return features;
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
  FgbGeometryType,
  readFgbHeader,
  queryFgbBounds,
  isZstdSupported,
  detectRuntimeCapabilities,
  diagnoseRangeHost,
  CogMetadataCache,
  defaultMetadataCache,
  readCogMetadataCached,
  precacheBounds
};
//# sourceMappingURL=chunk-5NQBGNTH.js.map