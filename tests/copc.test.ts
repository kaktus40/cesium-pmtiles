import { describe, expect, it } from 'vitest';
import { queryCopcOctree, readCopcHeader } from '../src/core/copc';
import type { RangeFetcher } from '../src/core/range-fetcher';

describe('COPC HTTP Range octree prototype (Lot 13)', () => {
  it('reads LAS 1.4 header + COPC info VLR and queries intersecting octree nodes', async () => {
    // 375-byte LAS 1.4 header + 54-byte VLR + 56-byte COPC info + 64-byte root hierarchy (2 entries)
    const buf = new Uint8Array(375 + 54 + 56 + 64);
    const dv = new DataView(buf.buffer);

    buf.set([0x4c, 0x41, 0x53, 0x46], 0); // "LASF"
    buf[24] = 1;
    buf[25] = 4;
    dv.setUint16(94, 375, true); // headerSize
    dv.setUint32(96, 375 + 54 + 56, true); // offsetToPointData
    dv.setUint32(100, 1, true); // numberOfVlrs
    buf[104] = 7; // PDRF 7
    dv.setUint16(105, 36, true);
    dv.setFloat64(131, 0.01, true);
    dv.setFloat64(139, 0.01, true);
    dv.setFloat64(147, 0.01, true);
    dv.setBigUint64(247, 1500n, true);

    // VLR header at 375
    const vlrUser = 'copc';
    for (let i = 0; i < vlrUser.length; i++) buf[375 + 2 + i] = vlrUser.charCodeAt(i);
    dv.setUint16(375 + 18, 1, true); // recordId = 1
    dv.setUint16(375 + 20, 56, true); // recLen

    // COPC info payload at 375 + 54 = 429
    const info = 429;
    dv.setFloat64(info, 50, true); // centerX
    dv.setFloat64(info + 8, 50, true); // centerY
    dv.setFloat64(info + 16, 50, true); // centerZ
    dv.setFloat64(info + 24, 50, true); // halfSize -> [0..100]^3
    dv.setFloat64(info + 32, 1.0, true); // spacing
    const hierOffset = 375 + 54 + 56;
    dv.setBigUint64(info + 40, BigInt(hierOffset), true);
    dv.setBigUint64(info + 48, 64n, true);

    // Entry 0: level=1, x=0, y=0, z=0 ([0..50]^3) -> intersects query
    dv.setInt32(hierOffset, 1, true);
    dv.setInt32(hierOffset + 4, 0, true);
    dv.setInt32(hierOffset + 8, 0, true);
    dv.setInt32(hierOffset + 12, 0, true);
    dv.setBigInt64(hierOffset + 16, 1024n, true);
    dv.setInt32(hierOffset + 24, 512, true);
    dv.setInt32(hierOffset + 28, 1000, true);

    // Entry 1: level=1, x=1, y=1, z=1 ([50..100]^3) -> outside [0..25]^3
    const e1 = hierOffset + 32;
    dv.setInt32(e1, 1, true);
    dv.setInt32(e1 + 4, 1, true);
    dv.setInt32(e1 + 8, 1, true);
    dv.setInt32(e1 + 12, 1, true);
    dv.setBigInt64(e1 + 16, 2048n, true);
    dv.setInt32(e1 + 24, 256, true);
    dv.setInt32(e1 + 28, 500, true);

    const fetcher = {
      fetchRange: async (_url: string, start: bigint, end: bigint) => ({
        data: buf.slice(Number(start), Number(end) + 1).buffer,
      }),
    } as unknown as RangeFetcher;

    const hdr = await readCopcHeader('https://cdn.example/cloud.copc.laz', fetcher);
    expect(hdr.pointCount).toBe(1500n);
    expect(hdr.copcInfo.halfSize).toBe(50);

    const nodes = await queryCopcOctree('https://cdn.example/cloud.copc.laz', fetcher, hdr, {
      minX: 5,
      minY: 5,
      minZ: 5,
      maxX: 25,
      maxY: 25,
      maxZ: 25,
    });
    expect(nodes).toHaveLength(1);
    expect(nodes[0]!.offset).toBe(1024n);
    expect(nodes[0]!.pointCount).toBe(1000);
  });
});
