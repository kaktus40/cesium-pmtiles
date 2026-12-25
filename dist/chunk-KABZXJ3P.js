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

export {
  FgbGeometryType,
  readFgbHeader,
  queryFgbBounds
};
//# sourceMappingURL=chunk-KABZXJ3P.js.map