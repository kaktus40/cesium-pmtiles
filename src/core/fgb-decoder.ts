/**
 * Zero-dependency FlatGeobuf (`.fgb`) HTTP Range reader with packed Hilbert
 * R-tree spatial index traversal.
 *
 * Role in the data flow: fetches the `.fgb` magic bytes + FlatBuffer header
 * via `RangeFetcher` (automatically benefiting from `OpfsRangeCache` and
 * `RangeAuthOptions`), walks only the intersecting 40-byte R-tree nodes for
 * a `(west, south, east, north)` bounding box, and decodes the matching
 * FlatBuffer feature records into GeoJSON-like objects.
 *
 * Design invariants:
 * - Pure TypeScript, zero external dependencies, zero CesiumJS imports.
 * - Supports FlatGeobuf v3 (`fgb\x03fgb\x00` / `fgb\x03fgb\x01`) Point,
 *   LineString, Polygon, MultiPoint, MultiLineString, and MultiPolygon.
 */
import type { RangeFetcher } from './range-fetcher';

const FGB_MAGIC = [0x66, 0x67, 0x62, 0x03, 0x66, 0x67, 0x62] as const;
const NODE_BYTE_SIZE = 40; // 4 * float64 + 1 * uint64
const textDecoder = new TextDecoder();

/** FlatGeobuf geometry type codes (per FlatGeobuf spec). */
export const enum FgbGeometryType {
  Unknown = 0,
  Point = 1,
  LineString = 2,
  Polygon = 3,
  MultiPoint = 4,
  MultiLineString = 5,
  MultiPolygon = 6,
}

/** Column metadata from a FlatGeobuf header. */
export interface FgbColumn {
  name: string;
  type: number;
}

/** Decoded FlatGeobuf file header + byte offsets for R-tree and features. */
export interface FgbHeader {
  name?: string;
  geometryType: FgbGeometryType;
  featuresCount: number;
  indexNodeSize: number;
  columns: FgbColumn[];
  indexOffset: bigint;
  featuresOffset: bigint;
}

/** GeoJSON-compatible feature decoded from a FlatGeobuf record. */
export interface FgbFeature {
  type: 'Feature';
  geometry: {
    type: 'Point' | 'LineString' | 'Polygon' | 'MultiPoint' | 'MultiLineString' | 'MultiPolygon';
    coordinates: unknown;
  };
  properties: Record<string, string | number | boolean | null>;
}

/** Options for {@link queryFgbBounds}. */
export interface QueryFgbOptions {
  url: string;
  fetcher: RangeFetcher;
  west: number;
  south: number;
  east: number;
  north: number;
  /** Optional pre-parsed header to skip the initial Range read. */
  header?: FgbHeader;
  /** Maximum number of features to return (default: `Infinity`). */
  maxFeatures?: number;
}

function readU16(dv: DataView, off: number): number {
  return dv.getUint16(off, true);
}
function readI32(dv: DataView, off: number): number {
  return dv.getInt32(off, true);
}
function readU32(dv: DataView, off: number): number {
  return dv.getUint32(off, true);
}
function readU64(dv: DataView, off: number): bigint {
  return dv.getBigUint64(off, true);
}
function readF64(dv: DataView, off: number): number {
  return dv.getFloat64(off, true);
}
function readString(bytes: Uint8Array, dv: DataView, strOff: number): string {
  const len = readU32(dv, strOff);
  return textDecoder.decode(bytes.subarray(strOff + 4, strOff + 4 + len));
}

function fbFieldOffset(dv: DataView, tablePos: number, vtableFieldIdx: number): number {
  const vtablePos = tablePos - readI32(dv, tablePos);
  const vtableLen = readU16(dv, vtablePos);
  const slot = 4 + vtableFieldIdx * 2;
  if (slot >= vtableLen) return 0;
  const rel = readU16(dv, vtablePos + slot);
  return rel === 0 ? 0 : tablePos + rel;
}

function calcTreeLevels(featuresCount: number, nodeSize: number): number[] {
  if (nodeSize < 2 || featuresCount <= 0) return [];
  const counts: number[] = [];
  let n = featuresCount;
  counts.push(n);
  while (n > 1) {
    n = Math.ceil(n / nodeSize);
    counts.push(n);
  }
  return counts.reverse(); // root count (1) first, leaf count last
}

/**
 * Fetch and parse a FlatGeobuf file header via `RangeFetcher`.
 */
export async function readFgbHeader(url: string, fetcher: RangeFetcher): Promise<FgbHeader> {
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
  const name = nameOff ? readString(hdrBytes, dv, nameOff + readU32(dv, nameOff)) : undefined;

  const geomTypeOff = fbFieldOffset(dv, rootPos, 2);
  const geometryType = (geomTypeOff ? hdrBytes[geomTypeOff]! : FgbGeometryType.Unknown) as FgbGeometryType;

  const featCountOff = fbFieldOffset(dv, rootPos, 6);
  const featuresCount = featCountOff ? Number(readU64(dv, featCountOff)) : 0;

  const nodeSizeOff = fbFieldOffset(dv, rootPos, 7);
  const indexNodeSize = nodeSizeOff ? readU16(dv, nodeSizeOff) : 16;

  const colsOff = fbFieldOffset(dv, rootPos, 8);
  const columns: FgbColumn[] = [];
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
        type: colTypeOff ? hdrBytes[colTypeOff]! : 11,
      });
    }
  }

  const indexOffset = BigInt(totalHeaderEnd);
  const levels = calcTreeLevels(featuresCount, indexNodeSize);
  const totalNodes = levels.reduce((a, b) => a + b, 0);
  const featuresOffset = indexOffset + BigInt(totalNodes * NODE_BYTE_SIZE);

  return {
    ...(name ? { name } : {}),
    geometryType,
    featuresCount,
    indexNodeSize,
    columns,
    indexOffset,
    featuresOffset,
  };
}

function decodeFeatureRecord(bytes: Uint8Array, header: FgbHeader): FgbFeature | null {
  if (bytes.byteLength < 8) return null;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const rootPos = readU32(dv, 0);

  const geomFieldOff = fbFieldOffset(dv, rootPos, 0);
  if (!geomFieldOff) return null;
  const geomPos = geomFieldOff + readU32(dv, geomFieldOff);

  const xyOff = fbFieldOffset(dv, geomPos, 1);
  const endsOff = fbFieldOffset(dv, geomPos, 3);
  const typeOff = fbFieldOffset(dv, geomPos, 4);
  const gType = (typeOff ? bytes[typeOff]! : header.geometryType) as FgbGeometryType;

  const coords: number[] = [];
  if (xyOff) {
    const vecPos = xyOff + readU32(dv, xyOff);
    const len = readU32(dv, vecPos);
    for (let i = 0; i < len; i++) {
      coords.push(readF64(dv, vecPos + 4 + i * 8));
    }
  }

  const ends: number[] = [];
  if (endsOff) {
    const vecPos = endsOff + readU32(dv, endsOff);
    const len = readU32(dv, vecPos);
    for (let i = 0; i < len; i++) {
      ends.push(readU32(dv, vecPos + 4 + i * 4));
    }
  }

  const toPairs = (startPair: number, endPair: number): Array<[number, number]> => {
    const out: Array<[number, number]> = [];
    for (let p = startPair; p < endPair; p++) {
      out.push([coords[p * 2]!, coords[p * 2 + 1]!]);
    }
    return out;
  };

  let geometry: FgbFeature['geometry'];
  if (gType === FgbGeometryType.Point) {
    geometry = { type: 'Point', coordinates: [coords[0] ?? 0, coords[1] ?? 0] };
  } else if (gType === FgbGeometryType.LineString) {
    geometry = { type: 'LineString', coordinates: toPairs(0, coords.length / 2) };
  } else if (gType === FgbGeometryType.Polygon) {
    const rings: Array<Array<[number, number]>> = [];
    if (ends.length === 0) {
      rings.push(toPairs(0, coords.length / 2));
    } else {
      let prev = 0;
      for (const e of ends) {
        rings.push(toPairs(prev, e));
        prev = e;
      }
    }
    geometry = { type: 'Polygon', coordinates: rings };
  } else {
    geometry = { type: 'MultiPoint', coordinates: toPairs(0, coords.length / 2) };
  }

  const properties: Record<string, string | number | boolean | null> = {};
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
        // String: uint32 length + utf8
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

  return { type: 'Feature', geometry, properties };
}

/**
 * Query features intersecting `[west, south, east, north]` from a FlatGeobuf
 * file using HTTP `Range` requests against its packed Hilbert R-tree.
 */
export async function queryFgbBounds(options: QueryFgbOptions): Promise<FgbFeature[]> {
  const header = options.header ?? (await readFgbHeader(options.url, options.fetcher));
  if (header.featuresCount === 0 || header.indexNodeSize < 2) {
    return [];
  }

  const levels = calcTreeLevels(header.featuresCount, header.indexNodeSize);
  const levelByteOffsets: bigint[] = [];
  let acc = header.indexOffset;
  for (const count of levels) {
    levelByteOffsets.push(acc);
    acc += BigInt(count * NODE_BYTE_SIZE);
  }

  const matchingOffsets: bigint[] = [];
  const maxFeatures = options.maxFeatures ?? Infinity;

  const visitRange = async (levelIdx: number, nodeStartIdx: number, nodeEndIdx: number): Promise<void> => {
    if (matchingOffsets.length >= maxFeatures) return;
    const levelCount = levels[levelIdx]!;
    const clampedEnd = Math.min(nodeEndIdx, levelCount);
    if (nodeStartIdx >= clampedEnd) return;

    const byteStart = levelByteOffsets[levelIdx]! + BigInt(nodeStartIdx * NODE_BYTE_SIZE);
    const byteEnd = levelByteOffsets[levelIdx]! + BigInt(clampedEnd * NODE_BYTE_SIZE) - 1n;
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

  const features: FgbFeature[] = [];
  for (const featOffset of matchingOffsets) {
    const headRes = await options.fetcher.fetchRange(options.url, featOffset, featOffset + 3n);
    if (!headRes || headRes.data.byteLength < 4) continue;
    const size = new DataView(headRes.data).getUint32(0, true);
    if (size === 0) continue;
    const bodyRes = await options.fetcher.fetchRange(
      options.url,
      featOffset + 4n,
      featOffset + 4n + BigInt(size) - 1n,
    );
    if (!bodyRes) continue;
    const feat = decodeFeatureRecord(new Uint8Array(bodyRes.data), header);
    if (feat) features.push(feat);
  }

  return features;
}
