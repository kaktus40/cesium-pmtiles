import { describe, expect, it, vi } from 'vitest';
import { gzipSync } from 'node:zlib';
import { decodeMvtTile, ShardedPMTilesSource } from '../src/core';
import { PMTilesVectorImageryProvider } from '../src/cesium';

function encodeVarint(value: number): number[] {
  const out: number[] = [];
  let v = value >>> 0;
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  out.push(v);
  return out;
}

function encodeZigzag(n: number): number {
  return ((n << 1) ^ (n >> 31)) >>> 0;
}

function encodeBytesField(field: number, bytes: number[]): number[] {
  return [...encodeVarint((field << 3) | 2), ...encodeVarint(bytes.length), ...bytes];
}

function encodeVarintField(field: number, value: number): number[] {
  return [...encodeVarint((field << 3) | 0), ...encodeVarint(value)];
}

function encodeString(str: string): number[] {
  return Array.from(new TextEncoder().encode(str));
}

/** Build a minimal MVT v2 PBF tile with 1 Point (`name: 'Paris'`) and 1 Polygon. */
function buildSyntheticMvtTile(): Uint8Array {
  const ptGeom = [
    ...encodeVarint((1 << 3) | 1), // MoveTo(1)
    ...encodeVarint(encodeZigzag(100)),
    ...encodeVarint(encodeZigzag(200)),
  ];
  const ptFeature = [
    ...encodeVarintField(1, 1), // id = 1
    ...encodeBytesField(2, [0, 0]), // tags: key[0]='name', val[0]='Paris'
    ...encodeVarintField(3, 1), // type = POINT
    ...encodeBytesField(4, ptGeom),
  ];

  const polyGeom = [
    ...encodeVarint((1 << 3) | 1), // MoveTo(1)
    ...encodeVarint(encodeZigzag(10)),
    ...encodeVarint(encodeZigzag(10)),
    ...encodeVarint((2 << 3) | 2), // LineTo(2)
    ...encodeVarint(encodeZigzag(20)),
    ...encodeVarint(encodeZigzag(0)),
    ...encodeVarint(encodeZigzag(0)),
    ...encodeVarint(encodeZigzag(20)),
    ...encodeVarint((1 << 3) | 7), // ClosePath(1)
  ];
  const polyFeature = [
    ...encodeVarintField(1, 2),
    ...encodeVarintField(3, 3), // type = POLYGON
    ...encodeBytesField(4, polyGeom),
  ];

  const val0 = encodeBytesField(1, encodeString('Paris'));
  const layer = [
    ...encodeVarintField(15, 2), // version = 2
    ...encodeBytesField(1, encodeString('places')),
    ...encodeBytesField(2, ptFeature),
    ...encodeBytesField(2, polyFeature),
    ...encodeBytesField(3, encodeString('name')),
    ...encodeBytesField(4, val0),
    ...encodeVarintField(5, 4096), // extent = 4096
  ];

  return new Uint8Array(encodeBytesField(3, layer));
}

describe('decodeMvtTile & PMTilesVectorImageryProvider', () => {
  it('decodes MVT v2 layers, properties, points, and closed polygons without dependencies', () => {
    const raw = buildSyntheticMvtTile();
    const layers = decodeMvtTile(raw);

    expect(layers).toHaveLength(1);
    const layer = layers[0]!;
    expect(layer.name).toBe('places');
    expect(layer.version).toBe(2);
    expect(layer.extent).toBe(4096);
    expect(layer.features).toHaveLength(2);

    const pt = layer.features[0]!;
    expect(pt.id).toBe(1);
    expect(pt.type).toBe('Point');
    expect(pt.properties).toEqual({ name: 'Paris' });
    expect(pt.geometry).toEqual([[{ x: 100, y: 200 }]]);

    const poly = layer.features[1]!;
    expect(poly.id).toBe(2);
    expect(poly.type).toBe('Polygon');
    expect(poly.geometry).toEqual([
      [
        { x: 10, y: 10 },
        { x: 30, y: 10 },
        { x: 30, y: 30 },
        { x: 10, y: 10 },
      ],
    ]);
  });

  it('decompresses gzipped MVT tiles and rasterizes geometries + labels to canvas', async () => {
    const gzBytes = gzipSync(buildSyntheticMvtTile());
    const mockSource = {
      init: vi.fn(async () => {}),
      config: {},
      getTile: vi.fn(async (z: number, x: number, y: number) => {
        if (z === 12 && x === 2074 && y === 1409) {
          return {
            data: gzBytes.buffer.slice(gzBytes.byteOffset, gzBytes.byteOffset + gzBytes.byteLength),
            tileType: 1,
            tileCompression: 2,
            isGzipped: true,
          };
        }
        return null;
      }),
    } as unknown as ShardedPMTilesSource;

    const fakeCesium = {
      WebMercatorTilingScheme: class {
        rectangle = { west: -1, south: -1, east: 1, north: 1 };
        tileXYToRectangle = () => ({ west: 0, south: 0, east: 1, north: 1 });
      },
      Credit: class {
        constructor(public text: string) {}
      },
      Event: class {},
    } as unknown as typeof import('cesium');

    const ctxCalls: string[] = [];
    const filledTexts: string[] = [];
    const mockCanvas = {
      getContext: () => ({
        clearRect: () => ctxCalls.push('clearRect'),
        fillRect: () => ctxCalls.push('fillRect'),
        beginPath: () => ctxCalls.push('beginPath'),
        moveTo: () => ctxCalls.push('moveTo'),
        lineTo: () => ctxCalls.push('lineTo'),
        closePath: () => ctxCalls.push('closePath'),
        arc: () => ctxCalls.push('arc'),
        fill: () => ctxCalls.push('fill'),
        stroke: () => ctxCalls.push('stroke'),
        strokeText: () => ctxCalls.push('strokeText'),
        fillText: (text: string) => {
          ctxCalls.push('fillText');
          filledTexts.push(text);
        },
      }),
    } as unknown as HTMLCanvasElement;

    const provider = new PMTilesVectorImageryProvider({
      source: mockSource,
      cesium: fakeCesium,
      layerStyles: {
        places: { textField: 'name', fillStyle: '#38bdf8', strokeStyle: '#0284c7' },
      },
      canvasFactory: () => mockCanvas,
    });

    const rendered = await provider.requestImage(2074, 1409, 12);
    expect(rendered).toBe(mockCanvas);
    expect(ctxCalls).toContain('arc');
    expect(ctxCalls).toContain('closePath');
    expect(ctxCalls).toContain('fill');
    expect(filledTexts).toEqual(['Paris']);

    // Missing tile returns cleared canvas without throwing.
    ctxCalls.length = 0;
    const missing = await provider.requestImage(0, 0, 12);
    expect(missing).toBe(mockCanvas);
    expect(ctxCalls).toEqual(['clearRect']);
    expect(provider.getStats().requests).toBe(2);
    expect(provider.getStats().failures).toBe(0);

    // Repeat request hits the decoded-layer LRU cache (no extra source.getTile call).
    const callsBefore = (mockSource.getTile as ReturnType<typeof vi.fn>).mock.calls.length;
    await provider.requestImage(2074, 1409, 12);
    expect((mockSource.getTile as ReturnType<typeof vi.fn>).mock.calls.length).toBe(callsBefore);
    expect(provider.getStats().cacheHits).toBe(1);

    // pickFeatures hits the point (100, 200) and polygon (10,10)-(30,10)-(30,30) in [0..4096].
    // Tile rectangle is [0..1] x [0..1]; u = x/4096, v = y/4096 -> lon = u, lat = 1 - v.
    const pickedPoint = await provider.pickFeatures(2074, 1409, 12, 100 / 4096, 1 - 200 / 4096);
    expect(pickedPoint).toBeDefined();
    expect(pickedPoint!.length).toBe(1);
    expect(pickedPoint![0]!.name).toBe('Paris');
    expect(pickedPoint![0]!.data).toMatchObject({ layer: 'places', name: 'Paris' });

    const pickedPoly = await provider.pickFeatures(2074, 1409, 12, 25 / 4096, 1 - 15 / 4096);
    expect(pickedPoly).toBeDefined();
    expect(pickedPoly!.length).toBe(1);
    expect(pickedPoly![0]!.data).toMatchObject({ layer: 'places', id: 2 });

    // Outside any feature (center u=0.5, v=0.5).
    const missPick = await provider.pickFeatures(2074, 1409, 12, 0.5, 0.5);
    expect(missPick).toBeUndefined();
  });
});
