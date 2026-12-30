import { describe, expect, it, vi } from 'vitest';
import {
  ShardedPMTilesSource,
  tileIdToZxy,
  zxyToTileId,
} from '../src/core';
import {
  estimateElevationGridTiles,
  sampleElevationGrid,
} from '../src/cesium';
import type { RangeFetcher } from '../src/core/range-fetcher';

describe('Selective spatial cache pruning & stats (Ticket 1)', () => {
  it('round-trips Hilbert tileIdToZxy including z >= 16', () => {
    for (const [z, x, y] of [
      [0, 0, 0],
      [4, 8, 5],
      [12, 2074, 1409],
      [18, 132742, 90182],
    ] as const) {
      const id = zxyToTileId(z, x, y);
      expect(tileIdToZxy(id)).toEqual({ z, x, y });
    }
  });

  it('prunes tiles outside bounds while keeping local neighborhood and z <= minZoom', async () => {
    // Minimal synthetic PMTiles source with 3 tiles:
    //  - z=2, x=2, y=1 (overview, z <= minZoom=2)
    //  - z=12, x=2074, y=1409 (Paris ~2.29E, 48.85N)
    //  - z=12, x=1205, y=1539 (New York ~-74.0W, 40.7N)
    const tiles = new Map<string, Uint8Array>([
      ['2/2/1', new Uint8Array(100)],
      ['12/2074/1409', new Uint8Array(200)],
      ['12/1205/1539', new Uint8Array(300)],
    ]);

    const clearPersistentCache = vi.fn(async () => {});
    const fakeFetcher = {
      clearPersistentCache,
      getPersistentCacheStats: () => ({ enabled: true, persistentEntries: 3 }),
    } as unknown as RangeFetcher;

    const source = new ShardedPMTilesSource(
      { url: 'https://cdn.example/france.pmtiles' },
      { fetcher: fakeFetcher },
    );

    // Stub internal archive initialization with a single fake archive backed by PromiseLruCache
    const { PMTilesArchive } = await import('../src/core/archive');
    const archive = new PMTilesArchive('https://cdn.example/france.pmtiles', {
      fetcher: fakeFetcher,
    });
    // Populate archive tileCache via getTile by stubbing ensureInitialized & resolveTile
    const archAny = archive as unknown as {
      ensureInitialized: () => Promise<void>;
      resolveTile: (id: bigint) => Promise<{ data: ArrayBuffer; tileType: number; isGzipped: boolean } | null>;
    };
    archAny.ensureInitialized = async () => {};
    archAny.resolveTile = async (id: bigint) => {
      const { z, x, y } = tileIdToZxy(id);
      const buf = tiles.get(`${z}/${x}/${y}`);
      if (!buf) return null;
      return { data: buf.slice(0).buffer, tileType: 4, isGzipped: false };
    };

    const srcAny = source as unknown as {
      initPromise: Promise<void>;
      archives: Array<InstanceType<typeof PMTilesArchive>>;
    };
    srcAny.initPromise = Promise.resolve();
    srcAny.archives = [archive];

    // Warm all 3 tiles
    await source.getTile(2, 2, 1, 'xyz');
    await source.getTile(12, 2074, 1409, 'xyz');
    await source.getTile(12, 1205, 1539, 'xyz');
    // Second read on Paris tile should be a cache hit
    await source.getTile(12, 2074, 1409, 'xyz');

    const before = source.getCacheStats();
    expect(before.memoryEntries).toBe(3);
    expect(before.memoryBytes).toBe(600);
    expect(before.persistentEntries).toBe(3);
    expect(before.hits).toBe(1);
    expect(before.misses).toBe(3);

    // Prune outside Paris bounds, keeping z <= 2
    const pruned = await source.pruneCacheOutsideBounds(
      { west: 2.0, south: 48.5, east: 2.6, north: 49.1 },
      { minZoom: 2 },
    );
    expect(pruned.removedMemoryEntries).toBe(1); // New York evicted
    expect(pruned.keptMemoryEntries).toBe(2); // z=2 overview + Paris kept
    expect(pruned.clearedPersistent).toBe(false);

    const afterPrune = source.getCacheStats();
    expect(afterPrune.memoryEntries).toBe(2);
    expect(afterPrune.memoryBytes).toBe(300);

    // Re-reading Paris tile hits memory (no new miss)
    await source.getTile(12, 2074, 1409, 'xyz');
    expect(source.getCacheStats().hits).toBe(2);
    expect(source.getCacheStats().misses).toBe(3);

    // Clear persistent only, then memory
    await source.clearCache('persistent');
    expect(clearPersistentCache).toHaveBeenCalledTimes(1);
    expect(source.getCacheStats().memoryEntries).toBe(2);

    await source.clearCache('memory');
    expect(source.getCacheStats().memoryEntries).toBe(0);
    expect(source.getCacheStats().memoryBytes).toBe(0);
  });

  it('sampleElevationGrid respects maxZoom ceiling even when level > maxZoom', async () => {
    const requestedLevels: number[] = [];
    const provider = {
      tilingScheme: {
        getNumberOfXTilesAtLevel: (l: number) => 2 ** (l + 1),
        getNumberOfYTilesAtLevel: (l: number) => 2 ** l,
      } as unknown as import('cesium').TilingScheme,
      maximumLevel: 18,
      requestTileGeometry: async (_x: number, _y: number, level: number) => {
        requestedLevels.push(level);
        return { _buffer: new Float32Array(4).fill(80), _width: 2, _height: 2 };
      },
    };

    const est = await estimateElevationGridTiles({
      provider,
      west: 2.0,
      south: 48.5,
      east: 2.6,
      north: 49.1,
      width: 4,
      height: 4,
      level: 16,
      maxZoom: 11,
    });
    expect(est.level).toBe(11);

    await sampleElevationGrid({
      provider,
      west: 2.0,
      south: 48.5,
      east: 2.6,
      north: 49.1,
      width: 4,
      height: 4,
      level: 16,
      maxZoom: 11,
    });
    expect(requestedLevels.every((l) => l === 11)).toBe(true);
  });
});
