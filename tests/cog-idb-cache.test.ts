/**
 * Persistent IndexedDB cache tests (IMPROVEMENTS 2.2): metadata and
 * decoded tiles survive a simulated reload (new cache/provider
 * instances over the same store), expire by TTL, invalidate on ETag
 * change, prune least-recently-used entries, degrade to misses when
 * the backing store fails, and fall back to memory without IndexedDB.
 * The IndexedDB adapter runs against `fake-indexeddb`; integration
 * tests use the real GDAL fixtures over HTTP Range and assert that a
 * warm second session performs zero HTTP requests.
 */
import 'fake-indexeddb/auto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CogIdbCache,
  CogIdbStore,
  createIndexedDbCogIdbStore,
  createMemoryCogIdbStore,
  resolveCogIdbCache,
} from '../src/core/cog-idb-cache';
import { readCogMetadata } from '../src/core/cog-decoder';
import { RangeFetcher } from '../src/core/range-fetcher';
import {
  CogTileSampleCache,
  prepareRasterSource,
} from '../src/core/cog-rasterize';
import type { DecodedSamplesTile, TiffMetadata } from '../src/core/cog-types';
import { CogImageryProvider } from '../src/cesium/cog-imagery-provider';
import { CogTerrainProvider } from '../src/cesium/cog-terrain-provider';
import { CogRangeServer, startCogRangeServer } from './helpers/range-server';

let dbCounter = 0;
/** Unique database name per test so IndexedDB instances stay isolated. */
function uniqueDb(): string {
  return `cog-idb-test-${++dbCounter}`;
}

/** Minimal metadata stand-in (only the fields the cache touches). */
function makeMeta(etag?: string): TiffMetadata {
  return {
    width: 64,
    height: 48,
    bitsPerSample: [16],
    samplesPerPixel: 1,
    tileWidth: 16,
    tileLength: 16,
    tileOffsets: [128],
    tileByteCounts: [512],
    layout: 'tiled',
    littleEndian: true,
    isBigTiff: false,
    ...(etag !== undefined ? { etag } : {}),
  } as unknown as TiffMetadata;
}

/** Small decoded sample tile with a recognisable payload. */
function makeSamples(seed = 0): DecodedSamplesTile {
  return {
    width: 2,
    height: 2,
    samplesPerPixel: 3,
    bitsPerSample: 16,
    sampleFormat: 1,
    data: new Uint16Array([seed + 1, seed + 2, seed + 3, seed + 4, seed + 5, seed + 6, seed + 7, seed + 8, seed + 9, seed + 10, seed + 11, seed + 12]),
  } as unknown as DecodedSamplesTile;
}

/** Typed view over host globals stubbed by these tests (absent in Node). */
const stubbedGlobals = globalThis as unknown as {
  indexedDB?: unknown;
};

describe('CogIdbCache with IndexedDB (fake-indexeddb)', () => {
  it('round-trips metadata and samples across cache instances (reload)', async () => {
    const dbName = uniqueDb();
    const first = new CogIdbCache({ dbName });
    expect(first.persistent).toBe(true);
    const meta = makeMeta('"v1"');
    const samples = makeSamples(100);
    await first.putMetadata('https://example.test/a.tif', meta);
    await first.putSamples('https://example.test/a.tif', 0, 2, 1, samples, '"v1"');

    // A fresh instance over the same database simulates a page reload.
    const second = new CogIdbCache({ dbName });
    const metaHit = await second.getMetadata('https://example.test/a.tif');
    expect(metaHit?.width).toBe(64);
    expect(metaHit?.etag).toBe('"v1"');
    const samplesHit = await second.getSamples('https://example.test/a.tif', 0, 2, 1, '"v1"');
    expect(samplesHit?.data).toBeInstanceOf(Uint16Array);
    expect([...(samplesHit!.data as Uint16Array)]).toEqual([...samples.data as Uint16Array]);
    expect(await second.entryCount()).toBe(2);

    // The factory itself reports a working store in this runtime.
    expect(createIndexedDbCogIdbStore(uniqueDb())).not.toBeNull();
  });

  it('expires entries at the TTL boundary and removes them', async () => {
    let now = 1000;
    const cache = new CogIdbCache({
      store: createMemoryCogIdbStore(),
      ttlMs: 1000,
      now: () => now,
    });
    await cache.putMetadata('https://example.test/ttl.tif', makeMeta());
    now = 1999;
    expect(await cache.getMetadata('https://example.test/ttl.tif')).toBeDefined();
    now = 2000; // savedAt(1000) + ttl(1000): stale from here on
    expect(await cache.getMetadata('https://example.test/ttl.tif')).toBeUndefined();
    expect(await cache.entryCount()).toBe(0);
  });

  it('invalidates a tile whose stored ETag differs from the current one', async () => {
    const cache = new CogIdbCache({ store: createMemoryCogIdbStore() });
    await cache.putSamples('https://example.test/etag.tif', 0, 0, 0, makeSamples(), '"v1"');
    expect(
      await cache.getSamples('https://example.test/etag.tif', 0, 0, 0, '"v2"'),
    ).toBeUndefined();
    // The mismatched entry was deleted, not merely hidden.
    expect(
      await cache.getSamples('https://example.test/etag.tif', 0, 0, 0, '"v1"'),
    ).toBeUndefined();
  });

  it('purges a URL\'s tiles when its metadata ETag changes', async () => {
    const cache = new CogIdbCache({ store: createMemoryCogIdbStore() });
    const url = 'https://example.test/changed.tif';
    await cache.putMetadata(url, makeMeta('"v1"'));
    await cache.putSamples(url, 0, 0, 0, makeSamples(), '"v1"');
    await cache.putHeights(url, 0, 0, 0, { width: 1, height: 1, heights: new Float32Array([3]) }, '"v1"');
    await cache.putMetadata(url, makeMeta('"v2"'), '"v2"');
    expect(await cache.getSamples(url, 0, 0, 0, '"v2"')).toBeUndefined();
    expect(await cache.getHeights(url, 0, 0, 0, '"v2"')).toBeUndefined();
    expect((await cache.getMetadata(url))?.etag).toBe('"v2"');
    expect(await cache.entryCount()).toBe(1);
    expect(await cache.deleteByUrl(url)).toBe(1);
    expect(await cache.entryCount()).toBe(0);
  });

  it('prunes least-recently-used entries beyond maxEntries', async () => {
    let now = 0;
    const cache = new CogIdbCache({
      store: createMemoryCogIdbStore(),
      maxEntries: 2,
      now: () => now,
    });
    const url = 'https://example.test/lru.tif';
    const grid = { width: 1, height: 1, heights: new Float32Array([1]) };
    now = 1;
    await cache.putHeights(url, 0, 0, 0, grid);
    now = 2;
    await cache.putHeights(url, 0, 1, 0, grid);
    now = 3;
    expect(await cache.getHeights(url, 0, 0, 0)).toBeDefined(); // A is now most-recent
    now = 4;
    await cache.putHeights(url, 0, 2, 0, grid); // evicts B (oldest lastUsedAt)
    expect(await cache.getHeights(url, 0, 1, 0)).toBeUndefined();
    expect(await cache.getHeights(url, 0, 0, 0)).toBeDefined();
    expect(await cache.getHeights(url, 0, 2, 0)).toBeDefined();
  });

  it('degrades to misses (never throws) when the store fails', async () => {
    const failing: CogIdbStore = {
      get: async () => { throw new Error('quota'); },
      put: async () => { throw new Error('quota'); },
      delete: async () => { throw new Error('quota'); },
      clear: async () => { throw new Error('quota'); },
      entries: async () => { throw new Error('quota'); },
    };
    let errors = 0;
    const cache = new CogIdbCache({ store: failing, onError: () => { errors++; } });
    await expect(cache.putMetadata('https://example.test/x.tif', makeMeta('"v1"'))).resolves.toBeUndefined();
    expect(await cache.getMetadata('https://example.test/x.tif')).toBeUndefined();
    expect(await cache.entryCount()).toBe(0);
    expect(await cache.deleteByUrl('https://example.test/x.tif')).toBe(0);
    await expect(cache.clear()).resolves.toBeUndefined();
    expect(errors).toBeGreaterThan(0);
  });

  it('falls back to a session-only memory store without IndexedDB', async () => {
    const saved = stubbedGlobals.indexedDB;
    stubbedGlobals.indexedDB = undefined;
    try {
      expect(createIndexedDbCogIdbStore(uniqueDb())).toBeNull();
      const cache = new CogIdbCache();
      expect(cache.persistent).toBe(false);
      await cache.putMetadata('https://example.test/mem.tif', makeMeta('"v1"'));
      expect((await cache.getMetadata('https://example.test/mem.tif'))?.etag).toBe('"v1"');
    } finally {
      stubbedGlobals.indexedDB = saved;
    }
  });

  it('resolveCogIdbCache normalises the provider option', async () => {
    expect(resolveCogIdbCache(undefined)).toBeUndefined();
    expect(resolveCogIdbCache(false)).toBeUndefined();
    expect(resolveCogIdbCache(true)).toBeInstanceOf(CogIdbCache);
    const instance = new CogIdbCache({ store: createMemoryCogIdbStore() });
    expect(resolveCogIdbCache(instance)).toBe(instance);
    expect(resolveCogIdbCache({ store: createMemoryCogIdbStore() })).toBeInstanceOf(CogIdbCache);
    expect(instance.persistent).toBe(false);
  });
});

/** Minimal fake Cesium sufficient for CogTerrainProvider in these tests. */
function makeFakeTerrainCesium() {
  const rad = (deg: number) => (deg * Math.PI) / 180;
  class FakeGeographicTilingScheme {
    readonly ellipsoid = {};
    positionToTileXY(): { x: number; y: number } { return { x: 0, y: 0 }; }
    tileXYToRectangle(): { west: number; south: number; east: number; north: number } {
      return { west: rad(0), south: rad(0), east: rad(64), north: rad(64) };
    }
    getNumberOfXTilesAtLevel(): number { return 2; }
  }
  class FakeHeightmapTerrainData {
    constructor(public readonly options: Record<string, unknown>) {}
  }
  return {
    GeographicTilingScheme: FakeGeographicTilingScheme,
    Cartographic: class {
      constructor(public readonly longitude: number, public readonly latitude: number, public readonly height = 0) {}
    },
    HeightmapTerrainData: FakeHeightmapTerrainData,
    Event: class { addEventListener(): void {} },
    Credit: class { constructor(public readonly text: string) {} },
    TileAvailability: class {
      addAvailableTileRange(): void {}
      isTileAvailable(): boolean { return true; }
    },
    TerrainProvider: { getEstimatedLevelZeroGeometricErrorForAHeightmap: () => 1000 },
  };
}

/** Minimal fake Cesium sufficient for CogImageryProvider metadata init. */
function makeFakeImageryCesium() {
  class FakeWebMercatorTilingScheme {
    readonly rectangle = { west: -Math.PI, south: -1.4844, east: Math.PI, north: 1.4844 };
    tileXYToRectangle(x: number, y: number, level: number) {
      const n = 2 ** level;
      const rad = (d: number) => (d * Math.PI) / 180;
      const deg = (r: number) => (r * 180) / Math.PI;
      const mercLat = (ty: number) => deg(Math.atan(Math.sinh(Math.PI * (1 - (2 * ty) / n))));
      return {
        west: rad(-180 + (360 * x) / n),
        south: rad(mercLat(y + 1)),
        east: rad(-180 + (360 * (x + 1)) / n),
        north: rad(mercLat(y)),
      };
    }
  }
  return {
    WebMercatorTilingScheme: FakeWebMercatorTilingScheme,
    Rectangle: {
      fromDegrees: (west: number, south: number, east: number, north: number) => ({
        west: (west * Math.PI) / 180,
        south: (south * Math.PI) / 180,
        east: (east * Math.PI) / 180,
        north: (north * Math.PI) / 180,
      }),
    },
    Event: class { addEventListener(): void {} },
    Credit: class { constructor(public readonly text: string) {} },
  };
}

describe('persistent cache integration (real fixtures over HTTP Range)', () => {
  let server: CogRangeServer;

  beforeAll(async () => {
    server = await startCogRangeServer();
  });
  afterAll(async () => {
    await server.close();
  });

  it('CogTileSampleCache serves decoded tiles cross-session with zero HTTP', async () => {
    const url = `${server.baseUrl}/test_imagery.cog.tif`;
    const persistent = new CogIdbCache({ store: createMemoryCogIdbStore() });
    const meta = await readCogMetadata(url, new RangeFetcher());
    // The shared fixture server sends an ETag and the decoder captures it.
    expect(meta.etag).toBeDefined();
    const source = prepareRasterSource({ url, metadata: meta });

    const fetcher1 = new RangeFetcher();
    const first = new CogTileSampleCache(fetcher1, 96, undefined, persistent);
    const tile1 = await first.get(source, 0, 0);
    expect(fetcher1.httpCallCount).toBeGreaterThan(0);

    // Simulated reload: brand-new in-memory cache + fetcher, same store.
    const fetcher2 = new RangeFetcher();
    const second = new CogTileSampleCache(fetcher2, 96, undefined, persistent);
    const tile2 = await second.get(source, 0, 0);
    expect(fetcher2.httpCallCount).toBe(0);
    expect(tile2.data).toBeInstanceOf(Object.getPrototypeOf(tile1.data).constructor);
    expect([...(tile2.data as unknown as Iterable<number>)]).toEqual(
      [...(tile1.data as unknown as Iterable<number>)],
    );
  });

  it('CogTerrainProvider reuses metadata + heights with zero HTTP after reload', async () => {
    const url = `${server.baseUrl}/test_terrain_int16.tif`;
    const persistent = new CogIdbCache({ store: createMemoryCogIdbStore() });
    const fetcher1 = new RangeFetcher();
    const first = new CogTerrainProvider({
      url,
      cesium: makeFakeTerrainCesium() as unknown as typeof import('cesium'),
      rangeFetcher: fetcher1,
      idbCache: persistent,
      width: 65,
      height: 65,
    });
    await first.readyPromise;
    const data1 = (await first.requestTileGeometry(0, 0, 0)) as unknown as {
      options: { buffer: Float32Array };
    };
    const buffer1 = [...data1.options.buffer];
    expect(fetcher1.httpCallCount).toBeGreaterThan(0);

    const fetcher2 = new RangeFetcher();
    const second = new CogTerrainProvider({
      url,
      cesium: makeFakeTerrainCesium() as unknown as typeof import('cesium'),
      rangeFetcher: fetcher2,
      idbCache: persistent,
      width: 65,
      height: 65,
    });
    await second.readyPromise;
    const data2 = (await second.requestTileGeometry(0, 0, 0)) as unknown as {
      options: { buffer: Float32Array };
    };
    expect(fetcher2.httpCallCount).toBe(0);
    expect([...data2.options.buffer]).toEqual(buffer1);
  });

  it('CogImageryProvider reuses metadata with zero HTTP after reload', async () => {
    const url = `${server.baseUrl}/test_imagery.cog.tif`;
    const persistent = new CogIdbCache({ store: createMemoryCogIdbStore() });
    const fetcher1 = new RangeFetcher();
    const first = new CogImageryProvider({
      url,
      cesium: makeFakeImageryCesium() as unknown as typeof import('cesium'),
      rangeFetcher: fetcher1,
      idbCache: persistent,
    });
    await first.readyPromise;
    expect(fetcher1.httpCallCount).toBeGreaterThan(0);

    const fetcher2 = new RangeFetcher();
    const second = new CogImageryProvider({
      url,
      cesium: makeFakeImageryCesium() as unknown as typeof import('cesium'),
      rangeFetcher: fetcher2,
      idbCache: persistent,
    });
    await second.readyPromise;
    expect(second.ready).toBe(true);
    expect(fetcher2.httpCallCount).toBe(0);
  });
});
