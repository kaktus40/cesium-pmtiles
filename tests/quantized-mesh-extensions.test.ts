/**
 * Quantized-mesh extension tests (IMPROVEMENTS 3.1): the decoder parses
 * and validates all three spec extensions — oct-encoded vertex normals
 * (id 1, incl. float decoding), water mask (id 2, 1-byte and 256×256
 * forms), and JSON metadata (id 4) — records unknown ids raw, and
 * rejects truncated/mis-sized payloads explicitly instead of silently
 * dropping them. Mesh buffers are synthesised byte-by-byte (same
 * construction as `tests/core.test.ts`).
 */
import { gzipSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import { Compression, ShardedPMTilesSource, zxyToTileId } from '../src';
import { PMTilesTerrainProvider } from '../src/cesium/terrain-provider';
import { buildPMTilesBuffer } from './helpers/pmtiles-builder';
import {
  QUANTIZED_MESH_WATER_MASK_FULL_LENGTH,
  QuantizedMeshExtensionId,
  decodeOctEncodedNormals,
  decodeQuantizedMesh,
  quantizedMeshAcceptHeader,
} from '../src/cesium/quantized-mesh';

function zigZagEncode(n: number): number {
  return (n << 1) ^ (n >> 31);
}

interface ExtensionSpec {
  id: number;
  payload: Uint8Array;
}

/** Build a minimal valid mesh (3 vertices, 1 triangle, empty edges) + extensions. */
function buildMesh(extensions: ExtensionSpec[] = [], trailingBytes = 0): ArrayBuffer {
  const bodyLen = 92 + 3 * 3 * 2 + 4 + 3 * 2 + 4 * 4;
  const extLen = extensions.reduce((sum, e) => sum + 5 + e.payload.length, 0);
  const buf = new ArrayBuffer(bodyLen + extLen + trailingBytes);
  const view = new DataView(buf);
  view.setFloat32(24, -10.5, true);
  view.setFloat32(28, 250.25, true);
  view.setUint32(88, 3, true);
  let cursor = 92;
  for (const arr of [[0, 32767, 0], [0, 0, 32767], [100, 200, 150]] as const) {
    let prev = 0;
    for (const val of arr) {
      view.setUint16(cursor, zigZagEncode(val - prev) & 0xffff, true);
      prev = val;
      cursor += 2;
    }
  }
  view.setUint32(cursor, 1, true);
  cursor += 4;
  view.setUint16(cursor, 0, true);
  view.setUint16(cursor + 2, 0, true);
  view.setUint16(cursor + 4, 0, true);
  cursor += 6;
  for (let i = 0; i < 4; i++) {
    view.setUint32(cursor, 0, true);
    cursor += 4;
  }
  for (const ext of extensions) {
    view.setUint8(cursor, ext.id);
    view.setUint32(cursor + 1, ext.payload.length, true);
    cursor += 5;
    new Uint8Array(buf, cursor, ext.payload.length).set(ext.payload);
    cursor += ext.payload.length;
  }
  return buf;
}

/** Oct-encode a unit vector the way Cesium encoders do (inverse of decodeOct). */
function octEncode(v: [number, number, number]): [number, number] {
  const len = Math.hypot(v[0], v[1], v[2]);
  let x = v[0] / len;
  let y = v[1] / len;
  let z = v[2] / len;
  const l1 = Math.abs(x) + Math.abs(y) + Math.abs(z);
  x /= l1;
  y /= l1;
  z /= l1;
  if (z < 0) {
    const t = x;
    x = (1 - Math.abs(y)) * (t < 0 ? -1 : 1);
    y = (1 - Math.abs(t)) * (y < 0 ? -1 : 1);
  }
  const toByte = (c: number) => Math.round(((c * 0.5) + 0.5) * 255);
  return [toByte(x), toByte(y)];
}

describe('decodeOctEncodedNormals', () => {
  it('decodes anchor vectors', () => {
    // (128,128) ~= origin -> +Z; (255,255) folds to -Z; (255,128) -> +X.
    const out = decodeOctEncodedNormals(new Uint8Array([128, 128, 255, 255, 255, 128]), 3);
    expect(out[2]).toBeCloseTo(1, 1);
    expect(Math.abs(out[0]!)).toBeLessThan(0.02);
    expect(out[5]).toBeCloseTo(-1, 3);
    expect(out[6]).toBeCloseTo(1, 1);
    expect(Math.abs(out[7]!)).toBeLessThan(0.02);
  });

  it('round-trips vectors through oct encode/decode', () => {
    const vectors: Array<[number, number, number]> = [
      [0, 0, 1],
      [1, 0, 0],
      [0, -1, 0],
      [0.577, 0.577, 0.577],
      [-0.267, 0.535, -0.802], // negative-z hemisphere (fold path)
      [0.8, -0.6, 0],
    ];
    const encoded = new Uint8Array(vectors.length * 2);
    vectors.forEach((v, i) => {
      const [bx, by] = octEncode(v);
      encoded[2 * i] = bx;
      encoded[2 * i + 1] = by;
    });
    const decoded = decodeOctEncodedNormals(encoded);
    vectors.forEach((v, i) => {
      const len = Math.hypot(v[0], v[1], v[2]);
      expect(decoded[3 * i]).toBeCloseTo(v[0] / len, 1);
      expect(decoded[3 * i + 1]).toBeCloseTo(v[1] / len, 1);
      expect(decoded[3 * i + 2]).toBeCloseTo(v[2] / len, 1);
      // Unit length is an invariant of the decode.
      expect(Math.hypot(decoded[3 * i]!, decoded[3 * i + 1]!, decoded[3 * i + 2]!)).toBeCloseTo(1, 5);
    });
  });

  it('rejects mismatched lengths', () => {
    expect(() => decodeOctEncodedNormals(new Uint8Array([1, 2, 3]), 2)).toThrow(RangeError);
    expect(() => decodeOctEncodedNormals(new Uint8Array([1, 2, 3]))).toThrow(RangeError);
  });
});

describe('decodeQuantizedMesh extensions', () => {
  it('parses oct normals (raw + decoded) and honours decodeVertexNormals:false', () => {
    const payload = new Uint8Array([128, 128, 255, 128, 128, 255]);
    const mesh = decodeQuantizedMesh(
      buildMesh([{ id: QuantizedMeshExtensionId.OctEncodedVertexNormals, payload }]),
    );
    expect([...mesh.encodedNormals!]).toEqual([...payload]);
    expect(mesh.vertexNormals).toHaveLength(9);
    expect(mesh.vertexNormals![2]).toBeCloseTo(1, 1); // +Z for (128,128)
    expect(mesh.vertexNormals![3]).toBeCloseTo(1, 1); // +X for (255,128)

    const rawOnly = decodeQuantizedMesh(
      buildMesh([{ id: 1, payload }]),
      { decodeVertexNormals: false },
    );
    expect(rawOnly.encodedNormals).toBeDefined();
    expect(rawOnly.vertexNormals).toBeUndefined();
  });

  it('rejects a normals extension with the wrong length', () => {
    expect(() =>
      decodeQuantizedMesh(buildMesh([{ id: 1, payload: new Uint8Array([1, 2, 3, 4]) }])),
    ).toThrow(/vertexCount \* 2 = 6 bytes, got 4/);
  });

  it('accepts 1-byte and full water masks, rejects other sizes', () => {
    const single = decodeQuantizedMesh(buildMesh([{ id: 2, payload: new Uint8Array([255]) }]));
    expect([...single.waterMask!]).toEqual([255]);

    const full = decodeQuantizedMesh(
      buildMesh([{ id: 2, payload: new Uint8Array(QUANTIZED_MESH_WATER_MASK_FULL_LENGTH).fill(7) }]),
    );
    expect(full.waterMask).toHaveLength(65536);
    expect(full.waterMask![40000]).toBe(7);

    expect(() =>
      decodeQuantizedMesh(buildMesh([{ id: 2, payload: new Uint8Array([0, 255, 0]) }])),
    ).toThrow(/Water mask extension must be 1 or 65536 bytes, got 3/);
  });

  it('parses the metadata extension (length prefix + JSON text)', () => {
    const json = '{"landCover":"forest","childTiles":[1,2]}';
    const jsonBytes = new TextEncoder().encode(json);
    const payload = new Uint8Array(4 + jsonBytes.length);
    new DataView(payload.buffer).setUint32(0, jsonBytes.length, true);
    payload.set(jsonBytes, 4);
    const mesh = decodeQuantizedMesh(buildMesh([{ id: 4, payload }]));
    expect(mesh.metadataText).toBe(json);
    expect(mesh.metadata).toEqual({ landCover: 'forest', childTiles: [1, 2] });
    expect([...mesh.extensions!.get(4)!]).toEqual([...payload]);
  });

  it('rejects truncated metadata and invalid JSON', () => {
    const truncated = new Uint8Array(6);
    new DataView(truncated.buffer).setUint32(0, 100, true); // claims 100 JSON bytes
    expect(() => decodeQuantizedMesh(buildMesh([{ id: 4, payload: truncated }]))).toThrow(
      /declares 100 JSON bytes but only 2 payload bytes remain/,
    );

    const badJson = new TextEncoder().encode('{nope');
    const bad = new Uint8Array(4 + badJson.length);
    new DataView(bad.buffer).setUint32(0, badJson.length, true);
    bad.set(badJson, 4);
    expect(() => decodeQuantizedMesh(buildMesh([{ id: 4, payload: bad }]))).toThrow(
      /Invalid JSON in quantized-mesh metadata extension/,
    );

    expect(() =>
      decodeQuantizedMesh(buildMesh([{ id: 4, payload: new Uint8Array([1, 2]) }])),
    ).toThrow(/uint32 JSON length/);
  });

  it('records unknown extensions raw and keeps parsing later known ones', () => {
    const mesh = decodeQuantizedMesh(
      buildMesh([
        { id: 99, payload: new Uint8Array([9, 8, 7]) },
        { id: 2, payload: new Uint8Array([0]) },
      ]),
    );
    expect([...mesh.extensions!.get(99)!]).toEqual([9, 8, 7]);
    expect([...mesh.waterMask!]).toEqual([0]);
    expect(mesh.extensions!.size).toBe(2);
  });

  it('rejects truncated headers and over-long payloads', () => {
    expect(() => decodeQuantizedMesh(buildMesh([], 3))).toThrow(/extension header truncated/);

    // Hand-craft an extension header claiming more bytes than remain.
    const buf = buildMesh([{ id: 2, payload: new Uint8Array([0]) }]);
    const view = new DataView(buf);
    const headerAt = buf.byteLength - 6;
    view.setUint32(headerAt + 1, 500, true);
    expect(() => decodeQuantizedMesh(buf)).toThrow(/declares 500 payload bytes but only 1 remain/);
  });

  it('leaves the new fields undefined on an extension-less tile', () => {
    const mesh = decodeQuantizedMesh(buildMesh());
    expect(mesh.encodedNormals).toBeUndefined();
    expect(mesh.vertexNormals).toBeUndefined();
    expect(mesh.waterMask).toBeUndefined();
    expect(mesh.metadata).toBeUndefined();
    expect(mesh.extensions!.size).toBe(0);
  });
});

describe('PMTilesTerrainProvider with extension-carrying tiles', () => {
  it('forwards encoded normals + water mask and tolerates a metadata extension', async () => {
    const jsonBytes = new TextEncoder().encode('{"landCover":"grass"}');
    const metaPayload = new Uint8Array(4 + jsonBytes.length);
    new DataView(metaPayload.buffer).setUint32(0, jsonBytes.length, true);
    metaPayload.set(jsonBytes, 4);
    const meshBuf = buildMesh([
      { id: 1, payload: new Uint8Array([128, 128, 255, 128, 128, 255]) },
      { id: 2, payload: new Uint8Array([0]) },
      { id: 4, payload: metaPayload },
      { id: 42, payload: new Uint8Array([1]) }, // unknown: must not break the tile
    ]);
    const archiveBytes = buildPMTilesBuffer({
      tiles: [{ tileId: zxyToTileId(0, 0, 0), data: new Uint8Array(gzipSync(new Uint8Array(meshBuf))) }],
      tileCompression: Compression.Gzip,
      metadata: { 'layer.json': { format: 'quantized-mesh-1.0', scheme: 'tms' } },
    });
    const mockFetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const range = (init?.headers as Record<string, string>)?.Range ?? '';
      const [, s, e] = /bytes=(\d+)-(\d+)/.exec(range)!;
      const start = Number(s);
      const end = Math.min(Number(e), archiveBytes.byteLength - 1);
      return new Response(archiveBytes.slice(start, end + 1), {
        status: 206,
        headers: { 'Content-Range': `bytes ${start}-${end}/${archiveBytes.byteLength}` },
      });
    });
    class FakeQuantizedMeshTerrainData {
      constructor(public readonly options: Record<string, unknown>) {}
    }
    const fakeCesium = {
      GeographicTilingScheme: class {
        readonly ellipsoid = {};
        getNumberOfXTilesAtLevel(): number { return 2; }
      },
      Event: class { addEventListener(): void {} },
      Credit: class { constructor(public readonly text: string) {} },
      TileAvailability: class {
        addAvailableTileRange(): void {}
        isTileAvailable(): boolean { return true; }
      },
      TerrainProvider: { getEstimatedLevelZeroGeometricErrorForAHeightmap: () => 1000 },
      Cartesian3: class {
        constructor(public readonly x: number, public readonly y: number, public readonly z: number) {}
      },
      BoundingSphere: class {
        constructor(public readonly center: unknown, public readonly radius: number) {}
      },
      QuantizedMeshTerrainData: FakeQuantizedMeshTerrainData,
    };
    const source = new ShardedPMTilesSource(
      { url: 'https://cdn.example/terrain-ext.pmtiles', tileFormat: 'terrain' },
      { fetchImpl: mockFetch as unknown as typeof fetch },
    );
    const provider = new PMTilesTerrainProvider({
      source,
      cesium: fakeCesium as unknown as typeof import('cesium'),
      requestVertexNormals: true,
      requestWaterMask: true,
    });
    await provider.readyPromise;
    const data = (await provider.requestTileGeometry(0, 0, 0)) as unknown as {
      options: {
        encodedNormals: Iterable<number>;
        waterMask: Iterable<number>;
        metadata?: unknown;
      };
    };
    expect(data).toBeInstanceOf(FakeQuantizedMeshTerrainData);
    expect([...data.options.encodedNormals]).toEqual([128, 128, 255, 128, 128, 255]);
    expect([...data.options.waterMask]).toEqual([0]);
    // Cesium's QuantizedMeshTerrainData has no metadata slot: the JSON
    // extension is parsed by the decoder but deliberately not forwarded.
    expect(data.options.metadata).toBeUndefined();
    expect(provider.hasVertexNormals).toBe(true);
    expect(provider.hasWaterMask).toBe(true);
  });
});

describe('quantizedMeshAcceptHeader', () => {
  it('builds spec Accept values', () => {
    expect(quantizedMeshAcceptHeader()).toBe('application/vnd.quantized-mesh');
    expect(quantizedMeshAcceptHeader({})).toBe('application/vnd.quantized-mesh');
    expect(quantizedMeshAcceptHeader({ vertexNormals: true })).toBe(
      'application/vnd.quantized-mesh;extensions=octvertexnormals',
    );
    expect(quantizedMeshAcceptHeader({ waterMask: true, metadata: true })).toBe(
      'application/vnd.quantized-mesh;extensions=watermask-metadata',
    );
    expect(
      quantizedMeshAcceptHeader({ vertexNormals: true, waterMask: true, metadata: true }),
    ).toBe('application/vnd.quantized-mesh;extensions=octvertexnormals-watermask-metadata');
  });
});
