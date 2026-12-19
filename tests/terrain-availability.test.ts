/**
 * Unit tests for PMTilesTerrainProvider availability Y-scheme conversion
 * (TMS -> XYZ), layer.json.maxzoom clamping, and high-zoom flipY safety.
 */
import { describe, expect, it, vi } from 'vitest';
import { flipY } from '../src/core/hilbert';
import { ShardedPMTilesSource } from '../src/core/sharded-source';
import { PMTilesTerrainProvider } from '../src/cesium/terrain-provider';
import { buildPMTilesBuffer } from './helpers/pmtiles-builder';

interface RecordedRange {
  level: number;
  startX: number;
  startY: number;
  endX: number;
  endY: number;
}

function createRangeFetch(archiveBytes: Uint8Array) {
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

function createMockCesium() {
  const ranges: RecordedRange[] = [];

  class FakeTileAvailability {
    constructor(
      public readonly tilingScheme: unknown,
      public readonly maximumLevel: number,
    ) {}

    addAvailableTileRange(
      level: number,
      startX: number,
      startY: number,
      endX: number,
      endY: number,
    ): void {
      ranges.push({ level, startX, startY, endX, endY });
    }

    isTileAvailable(level: number, x: number, y: number): boolean {
      return ranges.some(
        (r) =>
          r.level === level &&
          x >= r.startX &&
          x <= r.endX &&
          y >= r.startY &&
          y <= r.endY,
      );
    }
  }

  return {
    ranges,
    cesium: {
      GeographicTilingScheme: class {
        readonly ellipsoid = {};
        getNumberOfXTilesAtLevel(level: number): number {
          return 2 ** (level + 1);
        }
        getNumberOfYTilesAtLevel(level: number): number {
          return 2 ** level;
        }
      },
      Event: class {
        addEventListener(): void {}
      },
      Credit: class {
        constructor(public readonly text: string) {}
      },
      TileAvailability: FakeTileAvailability,
      TerrainProvider: {
        getEstimatedLevelZeroGeometricErrorForAHeightmap: () => 1000,
      },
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
      QuantizedMeshTerrainData: class {},
    } as unknown as typeof import('cesium'),
  };
}

describe('PMTilesTerrainProvider layer.json availability and maxzoom', () => {
  it('flips TMS available ranges to XYZ (default/omitted and explicit scheme: "tms")', async () => {
    // Paris at z=17 (ny = 131072): TMS rows 101107..101119 -> XYZ rows 29952..29964.
    const available: RecordedRange[][] = Array.from({ length: 18 }, () => []);
    available[0] = [{ level: 0, startX: 0, startY: 0, endX: 1, endY: 0 }];
    available[17] = [{ level: 17, startX: 132750, startY: 101107, endX: 132850, endY: 101119 }];

    for (const scheme of [undefined, 'tms'] as const) {
      const archiveBytes = buildPMTilesBuffer({
        tiles: [],
        metadata: {
          'layer.json': {
            format: 'quantized-mesh-1.0',
            ...(scheme ? { scheme } : {}),
            available,
          },
        },
      });
      const source = new ShardedPMTilesSource(
        { url: 'https://cdn.example/terrain.pmtiles', tileFormat: 'terrain' },
        { fetchImpl: createRangeFetch(archiveBytes) as unknown as typeof fetch },
      );
      const { cesium, ranges } = createMockCesium();
      const provider = new PMTilesTerrainProvider({ source, cesium });
      await provider.readyPromise;

      expect(provider.maximumLevel).toBe(17);
      const z17 = ranges.find((r) => r.level === 17);
      expect(z17).toEqual({
        level: 17,
        startX: 132750,
        startY: 29952,
        endX: 132850,
        endY: 29964,
      });
      // Northern Hemisphere XYZ query succeeds; unflipped TMS coordinate is rejected.
      expect(provider.getTileDataAvailable(132800, 29955, 17)).toBe(true);
      expect(provider.getTileDataAvailable(132800, 101116, 17)).toBe(false);
    }
  });

  it('preserves available ranges without flipping when scheme is "xyz" or "slippyMap"', async () => {
    const available: RecordedRange[][] = Array.from({ length: 5 }, () => []);
    available[0] = [{ level: 0, startX: 0, startY: 0, endX: 1, endY: 0 }];
    available[4] = [{ level: 4, startX: 16, startY: 3, endX: 17, endY: 4 }];

    for (const scheme of ['xyz', 'slippyMap'] as const) {
      const archiveBytes = buildPMTilesBuffer({
        tiles: [],
        metadata: {
          'layer.json': {
            format: 'quantized-mesh-1.0',
            scheme,
            available,
          },
        },
      });
      const source = new ShardedPMTilesSource(
        { url: 'https://cdn.example/terrain.pmtiles', tileFormat: 'terrain' },
        { fetchImpl: createRangeFetch(archiveBytes) as unknown as typeof fetch },
      );
      const { cesium } = createMockCesium();
      const provider = new PMTilesTerrainProvider({ source, cesium });
      await provider.readyPromise;

      expect(provider.getTileDataAvailable(16, 3, 4)).toBe(true);
      expect(provider.getTileDataAvailable(16, 12, 4)).toBe(false);
    }
  });

  it('clamps maximumLevel from layer.json.maxzoom when available is omitted', async () => {
    const archiveBytes = buildPMTilesBuffer({
      tiles: [],
      metadata: {
        'layer.json': {
          format: 'quantized-mesh-1.0',
          scheme: 'tms',
          maxzoom: 17,
        },
      },
    });
    const source = new ShardedPMTilesSource(
      { url: 'https://cdn.example/terrain.pmtiles', tileFormat: 'terrain' },
      { fetchImpl: createRangeFetch(archiveBytes) as unknown as typeof fetch },
    );
    const { cesium } = createMockCesium();
    const provider = new PMTilesTerrainProvider({ source, cesium });
    await provider.readyPromise;

    expect(provider.maximumLevel).toBe(17);
    expect(provider.getTileDataAvailable(0, 0, 17)).toBe(true);
    expect(provider.getTileDataAvailable(0, 0, 18)).toBe(false);
    expect(await provider.requestTileGeometry(0, 0, 18)).toBeUndefined();
  });

  it('clamps maximumLevel with both layer.json.maxzoom and available', async () => {
    const available: RecordedRange[][] = Array.from({ length: 19 }, () => []);
    available[0] = [{ level: 0, startX: 0, startY: 0, endX: 1, endY: 0 }];
    available[18] = [{ level: 18, startX: 0, startY: 0, endX: 1, endY: 1 }];

    const archiveBytes = buildPMTilesBuffer({
      tiles: [],
      metadata: {
        'layer.json': {
          format: 'quantized-mesh-1.0',
          scheme: 'tms',
          maxzoom: 15,
          available,
        },
      },
    });
    const source = new ShardedPMTilesSource(
      { url: 'https://cdn.example/terrain.pmtiles', tileFormat: 'terrain' },
      { fetchImpl: createRangeFetch(archiveBytes) as unknown as typeof fetch },
    );
    const { cesium } = createMockCesium();
    const provider = new PMTilesTerrainProvider({ source, cesium });
    await provider.readyPromise;

    expect(provider.maximumLevel).toBe(15);
    expect(provider.getTileDataAvailable(0, 0, 16)).toBe(false);
  });

  it('flipY handles zoom >= 31 without 32-bit bitshift overflow', () => {
    expect(flipY(0, 0)).toBe(0);
    expect(flipY(17, 101116)).toBe(29955);
    expect(flipY(31, 0)).toBe(2147483647);
  });

  it('populates fallback availability for sampleTerrainMostDetailed when layer.json.available is omitted', async () => {
    const archiveBytes = buildPMTilesBuffer({
      tiles: [],
      metadata: {
        'layer.json': {
          format: 'quantized-mesh-1.0',
          scheme: 'tms',
          maxzoom: 4,
        },
      },
    });
    const source = new ShardedPMTilesSource(
      { url: 'https://cdn.example/terrain.pmtiles', tileFormat: 'terrain' },
      { fetchImpl: createRangeFetch(archiveBytes) as unknown as typeof fetch },
    );
    const { cesium, ranges } = createMockCesium();
    const provider = new PMTilesTerrainProvider({ source, cesium });
    await provider.readyPromise;

    expect(ranges.length).toBe(5); // levels 0..4
    expect(provider.availability.isTileAvailable(4, 15, 7)).toBe(true);
    expect(provider.availability.isTileAvailable(5, 0, 0)).toBe(false);
  });
});
