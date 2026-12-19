import { describe, expect, it, vi } from 'vitest';
import {
  FgbGeometryType,
  queryFgbBounds,
  RangeFetcher,
  readFgbHeader,
} from '../src/core';
import { createFgbViewportLoader, loadFgbViewport } from '../src/cesium/fgb-layer';

/**
 * Minimal FlatBuffer / FlatGeobuf v3 synthetic file builder for testing
 * `readFgbHeader` and `queryFgbBounds` R-tree traversal over HTTP Range.
 */
function buildSyntheticFgb(
  points: Array<{ x: number; y: number; name: string }>,
): Uint8Array {
  // Build FlatBuffer Header table:
  // vtable: [size=22, tableSize=20, name=0, bounds=0, geomType=4, hasZ=0, hasM=0, hasT=0, featCount=8, nodeSize=16, cols=18]
  // Keep it compact: Header root uoffset=4, table at 4..24, vtable at 24..46, cols vector after.
  const colName = new TextEncoder().encode('name');
  const buf = new Uint8Array(512);
  const dv = new DataView(buf.buffer);
  let pos = 0;

  // Magic (8 bytes)
  buf.set([0x66, 0x67, 0x62, 0x03, 0x66, 0x67, 0x62, 0x00], 0);
  pos = 8;

  // Header buffer built separately
  const hdr = new Uint8Array(128);
  const hdv = new DataView(hdr.buffer);
  // root table at 4, vtable at 32
  hdv.setUint32(0, 4, true); // root offset -> 4
  hdv.setInt32(4, 4 - 32, true); // soffset to vtable (at 32)
  hdr[8] = FgbGeometryType.Point; // geometry_type at 8 (field 2)
  hdv.setBigUint64(12, BigInt(points.length), true); // features_count at 12 (field 6)
  hdv.setUint16(20, 2, true); // index_node_size = 2 at 20 (field 7)
  hdv.setUint32(24, 60 - 24, true); // columns vector offset at 24 (field 8) -> 60

  // vtable at 32 (9 fields -> 4 + 9*2 = 22 bytes)
  hdv.setUint16(32, 22, true); // vtable byte size
  hdv.setUint16(34, 28, true); // table byte size
  // field 0 (name)=0, 1 (bounds)=0, 2 (geomType)=4, 3..5=0, 6 (featCount)=8, 7 (nodeSize)=16, 8 (cols)=20
  hdv.setUint16(36 + 2 * 2, 4, true);
  hdv.setUint16(36 + 6 * 2, 8, true);
  hdv.setUint16(36 + 7 * 2, 16, true);
  hdv.setUint16(36 + 8 * 2, 20, true);

  // columns vector at 60: len=1, elem0 ptr -> 68
  hdv.setUint32(60, 1, true);
  hdv.setUint32(64, 68 - 64, true);
  // Column table at 68, vtable at 80
  hdv.setInt32(68, 68 - 80, true);
  hdv.setUint32(72, 90 - 72, true); // name string at 90
  hdr[76] = 11; // type = String (11)
  // Column vtable at 80 (2 fields -> 8 bytes)
  hdv.setUint16(80, 8, true);
  hdv.setUint16(82, 12, true);
  hdv.setUint16(84, 4, true); // field 0 (name)
  hdv.setUint16(86, 8, true); // field 1 (type)
  // String at 90
  hdv.setUint32(90, colName.length, true);
  hdr.set(colName, 94);
  const hdrSize = 94 + colName.length;

  dv.setUint32(pos, hdrSize, true);
  pos += 4;
  buf.set(hdr.subarray(0, hdrSize), pos);
  pos += hdrSize;

  // Build Feature records first to know relative offsets from featuresOffset
  const featRecords: Uint8Array[] = [];
  const featRelOffsets: number[] = [];
  let rel = 0;
  for (const pt of points) {
    const nameBytes = new TextEncoder().encode(pt.name);
    const propBytes = 2 + 4 + nameBytes.length;
    const f = new Uint8Array(128);
    const fdv = new DataView(f.buffer);
    // root offset -> 4; Feature table at 4, vtable at 16
    fdv.setUint32(0, 4, true);
    fdv.setInt32(4, 4 - 16, true);
    fdv.setUint32(8, 28 - 8, true); // geometry -> 28
    fdv.setUint32(12, 68 - 12, true); // properties -> 68
    // Feature vtable at 16
    fdv.setUint16(16, 8, true);
    fdv.setUint16(18, 12, true);
    fdv.setUint16(20, 4, true);
    fdv.setUint16(22, 8, true);
    // Geometry table at 28, vtable at 36
    fdv.setInt32(28, 28 - 36, true);
    fdv.setUint32(32, 48 - 32, true); // xy vector -> 48
    // Geometry vtable at 36 (field 1 = xy at 4)
    fdv.setUint16(36, 8, true);
    fdv.setUint16(38, 8, true);
    fdv.setUint16(40, 0, true);
    fdv.setUint16(42, 4, true);
    // xy vector at 48: len=2, float64 x, float64 y
    fdv.setUint32(48, 2, true);
    fdv.setFloat64(52, pt.x, true);
    fdv.setFloat64(60, pt.y, true);
    // properties byte vector at 68
    fdv.setUint32(68, propBytes, true);
    fdv.setUint16(72, 0, true); // colIdx 0
    fdv.setUint32(74, nameBytes.length, true);
    f.set(nameBytes, 78);

    const bodyLen = 78 + nameBytes.length;
    const rec = new Uint8Array(4 + bodyLen);
    new DataView(rec.buffer).setUint32(0, bodyLen, true);
    rec.set(f.subarray(0, bodyLen), 4);
    featRelOffsets.push(rel);
    featRecords.push(rec);
    rel += rec.length;
  }

  // R-tree (2 points -> nodeSize=2 -> root node + 2 leaf nodes = 3 nodes * 40 = 120 bytes)
  const writeNode = (minX: number, minY: number, maxX: number, maxY: number, val: bigint) => {
    dv.setFloat64(pos, minX, true);
    dv.setFloat64(pos + 8, minY, true);
    dv.setFloat64(pos + 16, maxX, true);
    dv.setFloat64(pos + 24, maxY, true);
    dv.setBigUint64(pos + 32, val, true);
    pos += 40;
  };
  const xs = points.map((p) => p.x);
  const ys = points.map((p) => p.y);
  writeNode(Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys), 0n);
  for (let i = 0; i < points.length; i++) {
    writeNode(points[i]!.x, points[i]!.y, points[i]!.x, points[i]!.y, BigInt(featRelOffsets[i]!));
  }

  const out = new Uint8Array(pos + rel);
  out.set(buf.subarray(0, pos), 0);
  let fpos = pos;
  for (const r of featRecords) {
    out.set(r, fpos);
    fpos += r.length;
  }
  return out;
}

describe('FlatGeobuf Range reader (fgb-decoder)', () => {
  it('reads header and queries only intersecting features via RangeFetcher', async () => {
    const fgb = buildSyntheticFgb([
      { x: 2.2945, y: 48.8584, name: 'Tour Eiffel' },
      { x: -74.0445, y: 40.6892, name: 'Statue of Liberty' },
    ]);

    const mockFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const range = new Headers(init?.headers).get('Range') ?? '';
      const m = /^bytes=(\d+)-(\d+)$/.exec(range);
      const start = m ? Number(m[1]) : 0;
      const end = m ? Math.min(fgb.length - 1, Number(m[2])) : fgb.length - 1;
      return new Response(fgb.slice(start, end + 1), {
        status: 206,
        headers: { 'Content-Range': `bytes ${start}-${end}/${fgb.length}` },
      });
    });

    const fetcher = new RangeFetcher(mockFetch as unknown as typeof fetch);
    const header = await readFgbHeader('https://cdn.example/landmarks.fgb', fetcher);
    expect(header.featuresCount).toBe(2);
    expect(header.geometryType).toBe(FgbGeometryType.Point);
    expect(header.columns).toEqual([{ name: 'name', type: 11 }]);

    const paris = await queryFgbBounds({
      url: 'https://cdn.example/landmarks.fgb',
      fetcher,
      header,
      west: 2.2,
      south: 48.8,
      east: 2.4,
      north: 48.9,
    });
    expect(paris).toHaveLength(1);
    expect(paris[0]!.geometry.type).toBe('Point');
    expect(paris[0]!.properties).toEqual({ name: 'Tour Eiffel' });

    // loadFgbViewport loads the FeatureCollection into Cesium.GeoJsonDataSource
    const loaded: unknown[] = [];
    const added: unknown[] = [];
    class FakeGeoJsonDataSource {
      constructor(public name: string) {}
      async load(fc: unknown) {
        loaded.push(fc);
      }
    }
    const fakeCesium = {
      GeoJsonDataSource: FakeGeoJsonDataSource,
    } as unknown as typeof import('cesium');
    const fakeViewer = {
      camera: {
        computeViewRectangle: () => ({
          west: (2.2 * Math.PI) / 180,
          south: (48.8 * Math.PI) / 180,
          east: (2.4 * Math.PI) / 180,
          north: (48.9 * Math.PI) / 180,
        }),
      },
      dataSources: {
        contains: () => false,
        add: async (ds: unknown) => {
          added.push(ds);
        },
      },
    } as unknown as import('cesium').Viewer;

    const vp = await loadFgbViewport({
      cesium: fakeCesium,
      viewer: fakeViewer,
      url: 'https://cdn.example/landmarks.fgb',
      fetcher,
      header,
    });
    expect(vp.featureCount).toBe(1);
    expect(added).toHaveLength(1);
    expect((loaded[0] as { features: Array<{ properties: { name: string } }> }).features[0]!.properties.name).toBe(
      'Tour Eiffel',
    );

    // createFgbViewportLoader attaches moveEnd, debounces refreshes, and cleans up on destroy()
    let moveEndCb: (() => void) | undefined;
    const removeListener = vi.fn();
    const loaderViewer = {
      camera: {
        computeViewRectangle: () => ({
          west: (2.2 * Math.PI) / 180,
          south: (48.8 * Math.PI) / 180,
          east: (2.4 * Math.PI) / 180,
          north: (48.9 * Math.PI) / 180,
        }),
        moveEnd: {
          addEventListener: (cb: () => void) => {
            moveEndCb = cb;
            return removeListener;
          },
        },
      },
      dataSources: {
        contains: () => false,
        add: async (ds: unknown) => {
          added.push(ds);
        },
      },
    } as unknown as import('cesium').Viewer;

    const loader = createFgbViewportLoader({
      cesium: fakeCesium,
      viewer: loaderViewer,
      url: 'https://cdn.example/landmarks.fgb',
      fetcher,
      debounceMs: 5,
    });
    const refreshed = await loader.refresh();
    expect(refreshed.featureCount).toBe(1);
    moveEndCb?.();
    await new Promise((r) => setTimeout(r, 20));
    loader.destroy();
    expect(removeListener).toHaveBeenCalledTimes(1);
  });
});
