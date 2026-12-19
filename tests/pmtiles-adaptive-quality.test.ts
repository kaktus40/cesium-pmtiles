/**
 * Adaptive-quality tests for the PMTiles direct providers (item 2
 * parity with COG 2.3): the shared core controller is wired into
 * `PMTilesImageryProvider` (init + uncached tile loads timed; deeper
 * requests served from the capped ancestor) and
 * `PMTilesTerrainProvider` (above-cap levels unavailable / undefined).
 * A fetch wrapper advances an injected fake clock per Range call
 * while the "link is slow" flag is on, so downgrades are deterministic.
 */
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Compression, TileType, zxyToTileId } from '../src/core';
import { AdaptiveQualityController } from '../src/core/adaptive-quality';
import { ShardedPMTilesSource } from '../src/core/sharded-source';
import { PMTilesImageryProvider } from '../src/cesium/imagery-provider';
import { PMTilesTerrainProvider } from '../src/cesium/terrain-provider';
import { buildPMTilesBuffer } from './helpers/pmtiles-builder';

/** Zig-zag encode a signed delta the way quantized-mesh vertices do. */
function zigZagEncode(value: number): number {
  return value >= 0 ? value * 2 : -value * 2 - 1;
}

/** Range-serve `archiveBytes` through a counted vi.fn fetch; when the
 *  slow-link flag is on, each call advances the fake clock. */
function rangeFetchMock(
  archiveBytes: Uint8Array,
  clock?: { now: number },
  slow?: { on: boolean },
  advanceMs = 250,
) {
  return vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
    if (clock && slow?.on) clock.now += advanceMs;
    const range = (init?.headers as Record<string, string>)?.Range ?? '';
    const [, s, e] = /bytes=(\d+)-(\d+)/.exec(range)!;
    const start = Number(s);
    const end = Math.min(Number(e), archiveBytes.byteLength - 1);
    return new Response(archiveBytes.slice(start, end + 1), {
      status: 206,
      headers: { 'Content-Range': `bytes ${start}-${end}/${archiveBytes.byteLength}` },
    });
  });
}

/** Typed view over host globals stubbed by these tests (absent in Node). */
const stubbedGlobals = globalThis as unknown as {
  createImageBitmap?: unknown;
};

const savedCreateImageBitmap = stubbedGlobals.createImageBitmap;
afterEach(() => {
  stubbedGlobals.createImageBitmap = savedCreateImageBitmap;
  vi.restoreAllMocks();
});

/** Fake Cesium subset for PMTilesImageryProvider (scheme overridden). */
function imageryCesium() {
  return {
    WebMercatorTilingScheme: class {
      readonly rectangle = { west: -Math.PI, south: -1.4849, east: Math.PI, north: 1.4849 };
    },
    Credit: class {
      constructor(public readonly text: string) {}
    },
    Event: class {
      addEventListener(): void {}
    },
  };
}

/** Archive with the 3x3 block of level-2 PNG tiles around (1,1). */
function imageryArchive() {
  const tiles = [];
  for (let y = 0; y < 3; y++) {
    for (let x = 0; x < 3; x++) {
      tiles.push({
        tileId: zxyToTileId(2, x, y),
        data: new Uint8Array([0x89, 0x50, 0x4e, 0x47, x, y]),
      });
    }
  }
  return buildPMTilesBuffer({ tiles, tileType: TileType.Png });
}

/** Minimal valid quantized-mesh-1.0 payload (3 vertices, 1 triangle). */
function meshPayload(): Uint8Array {
  const buf = new ArrayBuffer(88 + 4 + 3 * 3 * 2 + 4 + 3 * 2 + 4 * 4);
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
  for (let i = 0; i < 3; i++) view.setUint16(cursor + i * 2, 0, true);
  cursor += 6;
  for (let i = 0; i < 4; i++) {
    view.setUint32(cursor, 0, true);
    cursor += 4;
  }
  return new Uint8Array(buf);
}

function terrainArchive() {
  const payload = new Uint8Array(gzipSync(meshPayload()));
  return buildPMTilesBuffer({
    tiles: [
      { tileId: zxyToTileId(1, 0, 0), data: payload },
      { tileId: zxyToTileId(1, 1, 0), data: payload },
      { tileId: zxyToTileId(1, 0, 1), data: payload },
    ],
    tileCompression: Compression.Gzip,
    metadata: { 'layer.json': { format: 'quantized-mesh-1.0', scheme: 'tms' } },
  });
}

function terrainCesium() {
  class FakeQuantizedMeshTerrainData {
    constructor(public readonly options: Record<string, unknown>) {}
  }
  return {
    GeographicTilingScheme: class {
      readonly ellipsoid = {};
    },
    Event: class {
      addEventListener(): void {}
    },
    Credit: class {
      constructor(public readonly text: string) {}
    },
    TileAvailability: class {
      addAvailableTileRange(): void {}
      isTileAvailable(): boolean {
        return true;
      }
    },
    TerrainProvider: { getEstimatedLevelZeroGeometricErrorForAHeightmap: () => 1000 },
    Cartesian3: class {
      constructor(
        public readonly x: number,
        public readonly y: number,
        public readonly z: number,
      ) {}
    },
    BoundingSphere: class {
      constructor(
        public readonly center: unknown,
        public readonly radius: number,
      ) {}
    },
    QuantizedMeshTerrainData: FakeQuantizedMeshTerrainData,
  };
}

describe('PMTilesImageryProvider adaptive quality', () => {
  it('caps maximumLevel from init timing and serves deeper requests from the ancestor', async () => {
    const createImageBitmapMock = vi.fn(async () => ({
      width: 256,
      height: 256,
      close: vi.fn(),
    }));
    stubbedGlobals.createImageBitmap = createImageBitmapMock;
    const decode = () => createImageBitmapMock.mock.calls.length;
    const clock = { now: 0 };
    const slow = { on: true };

    const controller = new AdaptiveQualityController({
      initialMaximumLevel: 4,
      targetTileMs: 100,
      severeTileMs: 200,
      now: () => clock.now,
    });
    const source = new ShardedPMTilesSource(
      { url: 'https://cdn.example/img.pmtiles', tileFormat: 'png', tileCacheSize: 0 },
      {
        fetchImpl: rangeFetchMock(imageryArchive(), clock, slow) as unknown as typeof fetch,
      },
    );
    const provider = new PMTilesImageryProvider({
      source,
      cesium: imageryCesium() as unknown as typeof import('cesium'),
      tilingScheme: { rectangle: { west: -Math.PI, south: -1.4849, east: Math.PI, north: 1.4849 } } as unknown as import('cesium').TilingScheme,
      maximumLevel: 4,
      adaptiveQuality: controller,
    });
    await provider.readyPromise;
    // A single-archive init performs no fetch (the header loads lazily
    // on the first tile), so the first slow tile load is the signal:
    // one severe observation drops 4 -> 2.
    const warm = await provider.requestImage(1, 1, 2);
    expect(warm).toBeDefined();
    expect(provider.maximumLevel).toBe(2);
    expect(decode()).toBe(1);

    slow.on = false; // the link is fast again; the cap stays (monotone)
    const bitmap = await provider.requestImage(5, 5, 4);
    // Served from the capped level-2 ancestor (1,1): fresh ImageBitmap
    // issued from the cached encoded tile (no extra network fetch, no level-4 entry).
    expect(bitmap).toBeDefined();
    expect(bitmap).not.toBe(warm);
    expect(provider.getStats().cacheHits).toBe(1);
    const bitmapCache = (provider as unknown as { bitmapCache: Map<string, unknown> }).bitmapCache;
    expect(bitmapCache.get('2/1/1')).toBeDefined();
    expect(bitmapCache.get('4/5/5')).toBeUndefined();

    // Another deep tile inside the same ancestor reuses the cached encoded entry too.
    await provider.requestImage(4, 6, 4);
    expect(provider.getStats().cacheHits).toBe(2);
    provider.dispose();
  });

  it('without the option: no controller, configured maximumLevel untouched', async () => {
    stubbedGlobals.createImageBitmap = vi.fn(async () => ({
      width: 256,
      height: 256,
      close: vi.fn(),
    }));
    const source = new ShardedPMTilesSource(
      { url: 'https://cdn.example/img.pmtiles', tileFormat: 'png', tileCacheSize: 0 },
      { fetchImpl: rangeFetchMock(imageryArchive()) as unknown as typeof fetch },
    );
    const provider = new PMTilesImageryProvider({
      source,
      cesium: imageryCesium() as unknown as typeof import('cesium'),
      tilingScheme: { rectangle: { west: -Math.PI, south: -1.4849, east: Math.PI, north: 1.4849 } } as unknown as import('cesium').TilingScheme,
      maximumLevel: 7,
    });
    await provider.readyPromise;
    expect(provider.adaptiveQuality).toBeUndefined();
    expect(provider.maximumLevel).toBe(7);
    provider.dispose();
  });
});

describe('PMTilesTerrainProvider adaptive quality', () => {
  it('caps maximumLevel from init timing and refuses deeper levels', async () => {
    const clock = { now: 0 };
    const slow = { on: true };
    const controller = new AdaptiveQualityController({
      initialMaximumLevel: 10,
      targetTileMs: 100,
      severeTileMs: 200,
      now: () => clock.now,
    });
    const source = new ShardedPMTilesSource(
      { url: 'https://cdn.example/terrain.pmtiles', tileFormat: 'terrain', tileCacheSize: 0 },
      { fetchImpl: rangeFetchMock(terrainArchive(), clock, slow, 150) as unknown as typeof fetch },
    );
    const provider = new PMTilesTerrainProvider({
      source,
      cesium: terrainCesium() as unknown as typeof import('cesium'),
      maximumLevel: 10,
      adaptiveQuality: controller,
    });
    await provider.readyPromise;
    // One slow (not severe) init observation: 10 -> 9, mirrored.
    expect(controller.observations).toBe(1);
    expect(provider.maximumLevel).toBe(9);
    expect(provider.getTileDataAvailable(0, 0, 9)).toBe(true);
    expect(provider.getTileDataAvailable(0, 0, 10)).toBe(false);

    slow.on = false;
    expect(await provider.requestTileGeometry(0, 0, 10)).toBeUndefined();
    const data = await provider.requestTileGeometry(0, 0, 1);
    expect(data).toBeDefined();
  });

  it('without the option: no controller, ceiling from layer.json availability', async () => {
    const archiveBytes = buildPMTilesBuffer({
      tiles: [{ tileId: zxyToTileId(1, 0, 0), data: new Uint8Array(gzipSync(meshPayload())) }],
      tileCompression: Compression.Gzip,
      metadata: {
        'layer.json': {
          format: 'quantized-mesh-1.0',
          scheme: 'tms',
          available: [
            [{ startX: 0, startY: 0, endX: 0, endY: 0 }],
            [{ startX: 0, startY: 0, endX: 1, endY: 1 }],
          ],
        },
      },
    });
    const source = new ShardedPMTilesSource(
      { url: 'https://cdn.example/terrain.pmtiles', tileFormat: 'terrain', tileCacheSize: 0 },
      { fetchImpl: rangeFetchMock(archiveBytes) as unknown as typeof fetch },
    );
    const provider = new PMTilesTerrainProvider({ source, cesium: terrainCesium() as unknown as typeof import('cesium') });
    await provider.readyPromise;
    expect(provider.adaptiveQuality).toBeUndefined();
    // Deepest published availability level is 1.
    expect(provider.maximumLevel).toBe(1);
    expect(provider.getTileDataAvailable(0, 0, 1)).toBe(true);
    expect(provider.getTileDataAvailable(0, 0, 2)).toBe(false);
    expect(await provider.requestTileGeometry(0, 0, 2)).toBeUndefined();
  });
});
