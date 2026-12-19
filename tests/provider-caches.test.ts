/**
 * Optimisation tests for the PMTiles direct providers and the Service
 * Worker metadata cache: decoded-bitmap LRU (`PMTilesImageryProvider`),
 * neighbour prefetch (`PMTilesImageryProvider`/`PMTilesTerrainProvider`),
 * and serialised metadata bodies (`PMTilesSwRouter.metadataCacheSize`).
 * Counted stubs (archive Range fetch / `createImageBitmap` decode /
 * source method calls) isolate each cache layer under test.
 */
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Compression, TileType, zxyToTileId } from '../src/core';
import { ShardedPMTilesSource } from '../src/core/sharded-source';
import { PMTilesImageryProvider } from '../src/cesium/imagery-provider';
import { PMTilesTerrainProvider } from '../src/cesium/terrain-provider';
import { PMTilesSwRouter } from '../src/sw/pmtiles-sw-router';
import { buildPMTilesBuffer } from './helpers/pmtiles-builder';

/** Zig-zag encode a signed delta the way quantized-mesh vertices do. */
function zigZagEncode(value: number): number {
  return value >= 0 ? value * 2 : -value * 2 - 1;
}

/** Range-serve `archiveBytes` through a vi.fn fetch (counted). */
function rangeFetchMock(archiveBytes: Uint8Array) {
  return vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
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

/** Let queued microtasks/timers (prefetch scheduling) drain. */
async function flushPrefetch(): Promise<void> {
  for (let i = 0; i < 5; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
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

/** Fake Cesium subset for PMTilesImageryProvider (tiling scheme overridden). */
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

describe('PMTilesImageryProvider tile cache', () => {
  it('fetches each tile once and issues fresh ImageBitmaps per requestImage call', async () => {
    const createImageBitmapMock = vi.fn(async () => ({
      width: 256,
      height: 256,
      close: vi.fn(),
    }));
    stubbedGlobals.createImageBitmap = createImageBitmapMock;

    const fetchMock = rangeFetchMock(imageryArchive());
    const source = new ShardedPMTilesSource(
      { url: 'https://cdn.example/img.pmtiles', tileFormat: 'png', tileCacheSize: 0 },
      { fetchImpl: fetchMock as unknown as typeof fetch },
    );
    const getTileSpy = vi.spyOn(source, 'getTile');
    const provider = new PMTilesImageryProvider({
      source,
      cesium: imageryCesium() as unknown as typeof import('cesium'),
      tilingScheme: { rectangle: { west: -Math.PI, south: -1.4849, east: Math.PI, north: 1.4849 } } as unknown as import('cesium').TilingScheme,
      tileCacheMaxEntries: 1,
    });
    await provider.readyPromise;

    const first = await provider.requestImage(1, 1, 2);
    const again = await provider.requestImage(1, 1, 2);
    // Each caller receives its own ImageBitmap so Cesium detaching one never detaches the other,
    // while source.getTile is only called once (cache hit on the second request).
    expect(again).not.toBe(first);
    expect(getTileSpy).toHaveBeenCalledTimes(1);
    expect(provider.getStats().cacheHits).toBe(1);
    expect(createImageBitmapMock).toHaveBeenCalledWith(expect.anything(), {
      imageOrientation: 'flipY',
      premultiplyAlpha: 'none',
    });

    // Capacity 1: loading another tile evicts the first; re-requesting (1,1,2) fetches again.
    await provider.requestImage(2, 1, 2);
    await flushPrefetch();
    await provider.requestImage(1, 1, 2);
    expect(getTileSpy).toHaveBeenCalledTimes(3);

    provider.dispose();
  });

  it('prefetchNeighbors warms the four same-level neighbours', async () => {
    const created: Array<{ close: ReturnType<typeof vi.fn> }> = [];
    const createImageBitmapMock = vi.fn(async () => {
      const bitmap = { width: 256, height: 256, close: vi.fn() };
      created.push(bitmap);
      return bitmap;
    });
    stubbedGlobals.createImageBitmap = createImageBitmapMock;
    const decode = () => createImageBitmapMock.mock.calls.length;

    const source = new ShardedPMTilesSource(
      { url: 'https://cdn.example/img.pmtiles', tileFormat: 'png', tileCacheSize: 0 },
      { fetchImpl: rangeFetchMock(imageryArchive()) as unknown as typeof fetch },
    );
    const getTileSpy = vi.spyOn(source, 'getTile');
    const provider = new PMTilesImageryProvider({
      source,
      cesium: imageryCesium() as unknown as typeof import('cesium'),
      tilingScheme: { rectangle: { west: -Math.PI, south: -1.4849, east: Math.PI, north: 1.4849 } } as unknown as import('cesium').TilingScheme,
      prefetchNeighbors: true,
    });
    await provider.readyPromise;

    await provider.requestImage(1, 1, 2);
    expect(decode()).toBe(1);
    await flushPrefetch();
    // Centre + its 4 orthogonal neighbours were fetched into the encoded tile cache.
    expect(getTileSpy).toHaveBeenCalledTimes(5);

    // A neighbour request now hits the warmed cache with no extra source.getTile call.
    await provider.requestImage(2, 1, 2);
    expect(getTileSpy).toHaveBeenCalledTimes(5);
    expect(provider.getStats().cacheHits).toBe(1);
    provider.dispose();
  });
});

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

describe('PMTilesTerrainProvider neighbour prefetch', () => {
  it('decodes same-level neighbours into the mesh cache after serving a tile', async () => {
    const payload = new Uint8Array(gzipSync(meshPayload()));
    const archiveBytes = buildPMTilesBuffer({
      tiles: [
        { tileId: zxyToTileId(1, 0, 0), data: payload },
        { tileId: zxyToTileId(1, 1, 0), data: payload },
        { tileId: zxyToTileId(1, 0, 1), data: payload },
      ],
      tileCompression: Compression.Gzip,
      metadata: { 'layer.json': { format: 'quantized-mesh-1.0', scheme: 'tms' } },
    });
    const mockFetch = rangeFetchMock(archiveBytes);

    class FakeQuantizedMeshTerrainData {
      constructor(public readonly options: Record<string, unknown>) {}
    }
    const fakeCesium = {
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

    const source = new ShardedPMTilesSource(
      {
        url: 'https://cdn.example/terrain.pmtiles',
        tileFormat: 'terrain',
        yScheme: 'xyz',
        tileCacheSize: 0,
      },
      { fetchImpl: mockFetch as unknown as typeof fetch },
    );
    const provider = new PMTilesTerrainProvider({
      source,
      cesium: fakeCesium as unknown as typeof import('cesium'),
      prefetchNeighbors: true,
    });
    await provider.readyPromise;

    mockFetch.mockClear();
    await provider.requestTileGeometry(0, 0, 1);
    expect(mockFetch.mock.calls.length).toBe(1); // the tile Range fetch only
    await flushPrefetch();
    // East (1,0,1) and south (0,1,1) neighbours were prefetched (2 fetches);
    // west/north are outside the level-1 geographic grid.
    expect(mockFetch.mock.calls.length).toBe(3);

    mockFetch.mockClear();
    const warmed = await provider.requestTileGeometry(1, 0, 1);
    expect(warmed).toBeInstanceOf(FakeQuantizedMeshTerrainData);
    expect(mockFetch.mock.calls.length).toBe(0); // mesh cache hit
  });
});

describe('PMTilesSwRouter metadata cache', () => {
  it('serves repeat tileset/layer/subtileset requests without re-resolving, until re-register', async () => {
    const archiveBytes = buildPMTilesBuffer({
      tiles: [],
      metadata: {
        'layer.json': { format: 'quantized-mesh-1.0' },
        subtilesets: { 'sub/a.json': { root: { geometricError: 5 } } },
      },
      tileType: TileType.Custom,
    });
    const mockFetch = rangeFetchMock(archiveBytes);
    const metaSpy = vi.spyOn(ShardedPMTilesSource.prototype, 'getMetadataResource');
    const subSpy = vi.spyOn(ShardedPMTilesSource.prototype, 'getSubtileset');

    const config = { url: 'https://cdn.example/data.pmtiles', tileFormat: 'terrain' as const };
    const router = new PMTilesSwRouter({
      fetchImpl: mockFetch as unknown as typeof fetch,
      datasets: { data: config },
    });
    const layerUrl = 'http://localhost/__pmtiles__/data/layer.json';
    const subUrl = 'http://localhost/__pmtiles__/data/sub/a.json';

    const first = await router.handleRequest(new Request(layerUrl));
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ format: 'quantized-mesh-1.0' });
    const second = await router.handleRequest(new Request(layerUrl));
    expect(second.status).toBe(200);
    expect(metaSpy).toHaveBeenCalledTimes(1); // router cache hit

    const sub1 = await router.handleRequest(new Request(subUrl));
    expect(sub1.status).toBe(200);
    expect(await sub1.json()).toEqual({ root: { geometricError: 5 } });
    const sub2 = await router.handleRequest(new Request(subUrl));
    expect(sub2.status).toBe(200);
    expect(subSpy).toHaveBeenCalledTimes(1);

    // Re-registering the alias drops its cached bodies: fresh resolution.
    router.registerDatasets({ data: config });
    const third = await router.handleRequest(new Request(layerUrl));
    expect(third.status).toBe(200);
    expect(metaSpy).toHaveBeenCalledTimes(2);

    // With the cache disabled every request re-resolves at the source.
    const uncached = new PMTilesSwRouter({
      fetchImpl: mockFetch as unknown as typeof fetch,
      metadataCacheSize: 0,
      fullResponseCacheSize: 0,
      datasets: { data: config },
    });
    metaSpy.mockClear();
    await uncached.handleRequest(new Request(layerUrl));
    await uncached.handleRequest(new Request(layerUrl));
    expect(metaSpy).toHaveBeenCalledTimes(2);
  });
});
