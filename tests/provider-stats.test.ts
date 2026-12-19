/**
 * Observability counter tests (`core/provider-stats.ts`, prop. 5):
 * the collector itself (increments, snapshot isolation, reset) and the
 * PMTiles providers' `getStats()` wiring — requests, decoded-tile
 * cache hits/misses, adaptive-cap turn-aways and ultimate failures.
 * Counted stubs (Range fetch / `createImageBitmap`) isolate each cache
 * layer, mirroring `provider-caches.test.ts`.
 */
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Compression, TileType, zxyToTileId } from '../src/core';
import { AdaptiveQualityController } from '../src/core/adaptive-quality';
import { ProviderStatsCollector } from '../src/core/provider-stats';
import { ShardedPMTilesSource } from '../src/core/sharded-source';
import { PMTilesImageryProvider } from '../src/cesium/imagery-provider';
import { PMTilesTerrainProvider } from '../src/cesium/terrain-provider';
import { buildPMTilesBuffer } from './helpers/pmtiles-builder';

/** Typed view over host globals stubbed by these tests (absent in Node). */
const stubbedGlobals = globalThis as unknown as {
  createImageBitmap?: unknown;
};

const savedCreateImageBitmap = stubbedGlobals.createImageBitmap;
afterEach(() => {
  stubbedGlobals.createImageBitmap = savedCreateImageBitmap;
  vi.restoreAllMocks();
});

describe('ProviderStatsCollector', () => {
  it('starts at zero, counts every event kind, and resets', () => {
    const stats = new ProviderStatsCollector();
    expect(stats.snapshot()).toEqual({
      requests: 0,
      cacheHits: 0,
      cacheMisses: 0,
      workerJobs: 0,
      persistentHits: 0,
      adaptiveCappedRequests: 0,
      failures: 0,
    });

    stats.recordRequest();
    stats.recordRequest();
    stats.recordCacheHit();
    stats.recordCacheMiss();
    stats.recordCacheMiss();
    stats.recordWorkerJob();
    stats.recordPersistentHit();
    stats.recordAdaptiveCappedRequest();
    stats.recordFailure();

    expect(stats.snapshot()).toEqual({
      requests: 2,
      cacheHits: 1,
      cacheMisses: 2,
      workerJobs: 1,
      persistentHits: 1,
      adaptiveCappedRequests: 1,
      failures: 1,
    });

    stats.reset();
    expect(stats.snapshot().requests).toBe(0);
    expect(stats.snapshot().failures).toBe(0);
  });

  it('snapshot() returns an isolated copy', () => {
    const stats = new ProviderStatsCollector();
    stats.recordRequest();
    const snap = stats.snapshot();
    snap.requests = 999;
    expect(stats.snapshot().requests).toBe(1);
  });
});

/** Range-serve `archiveBytes`; `fail.on` makes every fetch throw. */
function rangeFetchMock(archiveBytes: Uint8Array, fail?: { on: boolean }) {
  return vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
    if (fail?.on) throw new Error('simulated network failure');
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

describe('PMTilesImageryProvider.getStats()', () => {
  it('counts requests and decoded-bitmap cache hits/misses; failures counted on throw', async () => {
    stubbedGlobals.createImageBitmap = vi.fn(async () => ({
      width: 256,
      height: 256,
      close: vi.fn(),
    }));
    const fail = { on: false };
    const source = new ShardedPMTilesSource(
      { url: 'https://cdn.example/img.pmtiles', tileFormat: 'png', tileCacheSize: 0 },
      { fetchImpl: rangeFetchMock(imageryArchive(), fail) as unknown as typeof fetch },
    );
    const provider = new PMTilesImageryProvider({
      source,
      cesium: imageryCesium() as unknown as typeof import('cesium'),
      tilingScheme: { rectangle: { west: -Math.PI, south: -1.4849, east: Math.PI, north: 1.4849 } } as unknown as import('cesium').TilingScheme,
      maximumLevel: 18,
    });
    await provider.readyPromise;

    await provider.requestImage(1, 1, 2); // miss (first decode)
    await provider.requestImage(1, 1, 2); // hit (decoded-bitmap cache)
    await provider.requestImage(2, 1, 2); // miss (another tile)
    let stats = provider.getStats();
    expect(stats.requests).toBe(3);
    expect(stats.cacheHits).toBe(1);
    expect(stats.cacheMisses).toBe(2);
    expect(stats.workerJobs).toBe(0);
    expect(stats.persistentHits).toBe(0);
    expect(stats.adaptiveCappedRequests).toBe(0);
    expect(stats.failures).toBe(0);
    expect(stats.maximumLevel).toBe(18);

    fail.on = true;
    await expect(provider.requestImage(0, 0, 2)).rejects.toThrow('simulated network failure');
    stats = provider.getStats();
    expect(stats.requests).toBe(4);
    expect(stats.failures).toBe(1);

    // Snapshot is a copy: mutating it must not corrupt the collector.
    stats.requests = 999;
    expect(provider.getStats().requests).toBe(4);
    provider.dispose();
  });
});

/** Zig-zag encode a signed delta the way quantized-mesh vertices do. */
function zigZagEncode(value: number): number {
  return value >= 0 ? value * 2 : -value * 2 - 1;
}

/** Minimal valid quantized-mesh-1.0 payload (3 vertices, 1 triangle). */
function meshPayload(): Uint8Array {
  const buf = new ArrayBuffer(88 + 4 + 3 * 3 * 2 + 4 + 3 * 2 + 4 * 4);
  const view = new DataView(buf);
  view.setFloat32(24, -10.5, true);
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
  return new Uint8Array(buf);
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

describe('PMTilesTerrainProvider.getStats()', () => {
  it('counts requests, mesh-cache hits/misses, and above-cap turn-aways', async () => {
    const payload = new Uint8Array(gzipSync(meshPayload()));
    const archiveBytes = buildPMTilesBuffer({
      tiles: [
        { tileId: zxyToTileId(1, 0, 0), data: payload },
        { tileId: zxyToTileId(1, 1, 0), data: payload },
      ],
      tileCompression: Compression.Gzip,
      metadata: { 'layer.json': { format: 'quantized-mesh-1.0', scheme: 'tms' } },
    });
    const source = new ShardedPMTilesSource(
      {
        url: 'https://cdn.example/terrain.pmtiles',
        tileFormat: 'terrain',
        yScheme: 'xyz',
        tileCacheSize: 0,
      },
      { fetchImpl: rangeFetchMock(archiveBytes) as unknown as typeof fetch },
    );
    const provider = new PMTilesTerrainProvider({
      source,
      cesium: terrainCesium() as unknown as typeof import('cesium'),
      maximumLevel: 1,
    });
    await provider.readyPromise;

    await provider.requestTileGeometry(0, 0, 1); // miss
    await provider.requestTileGeometry(0, 0, 1); // hit
    const stats = provider.getStats();
    expect(stats.requests).toBe(2);
    expect(stats.cacheHits).toBe(1);
    expect(stats.cacheMisses).toBe(1);
    expect(stats.adaptiveCappedRequests).toBe(0);
    expect(stats.failures).toBe(0);
    expect(stats.maximumLevel).toBe(1);
  });

  it('counts an above-cap request as adaptive-capped (effective maximumLevel mirrored)', async () => {
    const payload = new Uint8Array(gzipSync(meshPayload()));
    const archiveBytes = buildPMTilesBuffer({
      tiles: [{ tileId: zxyToTileId(1, 0, 0), data: payload }],
      tileCompression: Compression.Gzip,
      metadata: { 'layer.json': { format: 'quantized-mesh-1.0', scheme: 'tms' } },
    });
    // Pre-downgrade the shared controller: severe load at cap 1 -> 0.
    const controller = new AdaptiveQualityController({
      initialMaximumLevel: 1,
      targetTileMs: 100,
      severeTileMs: 200,
    });
    controller.observe(10_000);
    expect(controller.maximumLevel).toBe(0);

    const source = new ShardedPMTilesSource(
      {
        url: 'https://cdn.example/terrain.pmtiles',
        tileFormat: 'terrain',
        yScheme: 'xyz',
        tileCacheSize: 0,
      },
      { fetchImpl: rangeFetchMock(archiveBytes) as unknown as typeof fetch },
    );
    const provider = new PMTilesTerrainProvider({
      source,
      cesium: terrainCesium() as unknown as typeof import('cesium'),
      maximumLevel: 1,
      adaptiveQuality: controller,
    });
    await provider.readyPromise;
    expect(provider.getStats().maximumLevel).toBe(0);

    const refused = await provider.requestTileGeometry(0, 0, 1);
    expect(refused).toBeUndefined();
    const stats = provider.getStats();
    expect(stats.requests).toBe(1);
    expect(stats.adaptiveCappedRequests).toBe(1);
    expect(stats.failures).toBe(0);
  });
});
