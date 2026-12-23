/**
 * @module core/copc
 *
 * Purpose:
 *   Zero-dependency HTTP `Range` prototype reader for Cloud Optimized Point
 *   Cloud (`.copc.laz`) headers, COPC `info` VLR, and octree hierarchy pages.
 *
 * Data flow:
 *   `RangeFetcher`
 *     -> `readCopcHeader(url, fetcher)` (LAS 1.4 375-byte header + VLRs)
 *     -> `queryCopcOctree(url, fetcher, header, bounds)` (32-byte hierarchy entries)
 *     -> intersecting octree chunk descriptors `{ level, x, y, z, offset, byteSize, pointCount }`
 *        ready for a LAZ decompressor (`laz-perf`) or `cesium-gpuTiler`.
 *
 * Design invariants:
 *   - Pure TypeScript, zero external WASM/LAZ dependencies.
 *   - Uses `BigInt` for 64-bit LAS/COPC file offsets.
 */
import type { RangeFetcher } from './range-fetcher';

/** Parsed LAS 1.4 + COPC `info` VLR metadata. */
export interface CopcHeader {
  versionMajor: number;
  versionMinor: number;
  headerSize: number;
  offsetToPointData: number;
  numberOfVlrs: number;
  pointDataRecordFormat: number;
  pointDataRecordLength: number;
  pointCount: bigint;
  scale: [number, number, number];
  offset: [number, number, number];
  min: [number, number, number];
  max: [number, number, number];
  copcInfo: {
    centerX: number;
    centerY: number;
    centerZ: number;
    halfSize: number;
    spacing: number;
    rootHierOffset: bigint;
    rootHierSize: bigint;
  };
}

/** One COPC octree hierarchy entry (32 bytes in the COPC spec). */
export interface CopcHierarchyEntry {
  level: number;
  x: number;
  y: number;
  z: number;
  /** Byte offset of the LAZ chunk in the `.copc.laz` file (`-1n` for child page). */
  offset: bigint;
  byteSize: number;
  /** Number of points (`-1` indicates a child hierarchy page at `offset`/`byteSize`). */
  pointCount: number;
}

/** 3D axis-aligned bounding box in the COPC file's native CRS. */
export interface CopcBounds3D {
  minX: number;
  minY: number;
  minZ: number;
  maxX: number;
  maxY: number;
  maxZ: number;
}

function readAscii(bytes: Uint8Array, start: number, length: number): string {
  let out = '';
  for (let i = 0; i < length; i++) {
    const c = bytes[start + i] ?? 0;
    if (c === 0) break;
    out += String.fromCharCode(c);
  }
  return out;
}

async function fetchBytes(
  fetcher: RangeFetcher,
  url: string,
  start: bigint,
  end: bigint,
): Promise<Uint8Array> {
  const res = await fetcher.fetchRange(url, start, end);
  if (!res) {
    throw new Error(`Range [${start}-${end}] unavailable for ${url}`);
  }
  return new Uint8Array(res.data);
}

/**
 * Read the LAS 1.4 header and locate the COPC `info` VLR (`userId: 'copc'`,
 * `recordId: 1`) via HTTP `Range` requests.
 */
export async function readCopcHeader(
  url: string,
  fetcher: RangeFetcher,
): Promise<CopcHeader> {
  const hdr = await fetchBytes(fetcher, url, 0n, 374n);
  if (hdr.byteLength < 375 || readAscii(hdr, 0, 4) !== 'LASF') {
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
  const scale: [number, number, number] = [
    dv.getFloat64(131, true),
    dv.getFloat64(139, true),
    dv.getFloat64(147, true),
  ];
  const offset: [number, number, number] = [
    dv.getFloat64(155, true),
    dv.getFloat64(163, true),
    dv.getFloat64(171, true),
  ];
  const maxX = dv.getFloat64(179, true);
  const minX = dv.getFloat64(187, true);
  const maxY = dv.getFloat64(195, true);
  const minY = dv.getFloat64(203, true);
  const maxZ = dv.getFloat64(211, true);
  const minZ = dv.getFloat64(219, true);
  const pointCount = dv.getBigUint64(247, true);

  // Scan VLR headers starting at `headerSize` up to `offsetToPointData`.
  const vlrRegionLen = Math.max(0, offsetToPointData - headerSize);
  if (vlrRegionLen < 54 || numberOfVlrs === 0) {
    throw new Error(`COPC info VLR missing in ${url}`);
  }
  const vlrLen = Math.min(vlrRegionLen, 65536);
  const vlrBytes = await fetchBytes(
    fetcher,
    url,
    BigInt(headerSize),
    BigInt(headerSize + vlrLen - 1),
  );
  const vdv = new DataView(vlrBytes.buffer, vlrBytes.byteOffset, vlrBytes.byteLength);

  let pos = 0;
  let copcInfo: CopcHeader['copcInfo'] | undefined;
  for (let i = 0; i < numberOfVlrs && pos + 54 <= vlrBytes.byteLength; i++) {
    const userId = readAscii(vlrBytes, pos + 2, 16);
    const recordId = vdv.getUint16(pos + 18, true);
    const recLen = vdv.getUint16(pos + 20, true);
    const dataStart = pos + 54;
    if (userId === 'copc' && recordId === 1 && dataStart + 56 <= vlrBytes.byteLength) {
      copcInfo = {
        centerX: vdv.getFloat64(dataStart, true),
        centerY: vdv.getFloat64(dataStart + 8, true),
        centerZ: vdv.getFloat64(dataStart + 16, true),
        halfSize: vdv.getFloat64(dataStart + 24, true),
        spacing: vdv.getFloat64(dataStart + 32, true),
        rootHierOffset: vdv.getBigUint64(dataStart + 40, true),
        rootHierSize: vdv.getBigUint64(dataStart + 48, true),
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
    copcInfo,
  };
}

function nodeIntersectsBounds(
  info: CopcHeader['copcInfo'],
  level: number,
  x: number,
  y: number,
  z: number,
  bounds: CopcBounds3D,
): boolean {
  const step = (info.halfSize * 2) / 2 ** level;
  const minX = info.centerX - info.halfSize + x * step;
  const minY = info.centerY - info.halfSize + y * step;
  const minZ = info.centerZ - info.halfSize + z * step;
  return (
    minX + step >= bounds.minX &&
    minX <= bounds.maxX &&
    minY + step >= bounds.minY &&
    minY <= bounds.maxY &&
    minZ + step >= bounds.minZ &&
    minZ <= bounds.maxZ
  );
}

/**
 * Parse a 32-byte-per-entry COPC hierarchy page and return all entries
 * intersecting `bounds` (recursing into child hierarchy pages when `pointCount === -1`).
 */
export async function queryCopcOctree(
  url: string,
  fetcher: RangeFetcher,
  header: CopcHeader,
  bounds: CopcBounds3D,
  options: { maxNodes?: number } = {},
): Promise<CopcHierarchyEntry[]> {
  const maxNodes = Math.max(1, options.maxNodes ?? 512);
  const results: CopcHierarchyEntry[] = [];

  const visitPage = async (offset: bigint, byteSize: bigint): Promise<void> => {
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
          pointCount,
        });
      }
    }
  };

  await visitPage(header.copcInfo.rootHierOffset, header.copcInfo.rootHierSize);
  return results;
}
