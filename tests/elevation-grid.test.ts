/**
 * Unit tests for `sampleElevationGrid` (quantized-mesh barycentric
 * interpolation, heightmap bilinear interpolation, and missing-tile handling).
 */
import { describe, expect, it, vi } from 'vitest';
import { estimateElevationGridTiles, sampleElevationGrid } from '../src/cesium';

function fakeTilingScheme() {
  return {
    getNumberOfXTilesAtLevel: (level: number) => 2 ** (level + 1),
    getNumberOfYTilesAtLevel: (level: number) => 2 ** level,
  } as unknown as import('cesium').TilingScheme;
}

describe('sampleElevationGrid', () => {
  it('interpolates quantized-mesh triangles and deduplicates tile requests', async () => {
    // Tilted square covering [0..32767] x [0..32767] with heights 0m (west) -> 100m (east).
    const quantizedVertices = new Uint16Array([
      0, 32767, 32767, 0,       // u
      0, 0, 32767, 32767,       // v
      0, 32767, 32767, 0,       // qh
    ]);
    const indices = new Uint16Array([0, 1, 2, 0, 2, 3]);
    const requestTileGeometry = vi.fn(async () => ({
      quantizedVertices,
      indices,
      minimumHeight: 100,
      maximumHeight: 200,
    }));

    const res = await sampleElevationGrid({
      provider: {
        tilingScheme: fakeTilingScheme(),
        maximumLevel: 2,
        requestTileGeometry,
      },
      west: 0,
      south: 1,
      east: 44,
      north: 44,
      width: 3,
      height: 2,
      level: 2,
    });

    expect(res.width).toBe(3);
    expect(res.height).toBe(2);
    expect(res.level).toBe(2);
    // All points lie inside tile (tx=4, ty=1) at level 2 (each tile is 45°x45°).
    expect(requestTileGeometry).toHaveBeenCalledTimes(1);
    expect(res.heights[0]).toBeCloseTo(100, 1);
    expect(res.heights[2]).toBeCloseTo(197.78, 0);
    expect(res.minHeight).toBeCloseTo(100, 1);
    expect(res.maxHeight).toBeCloseTo(197.78, 0);
  });

  it('bilinearly interpolates heightmap tiles and handles missing tiles with NaN', async () => {
    const requestTileGeometry = vi.fn(async (x: number) => {
      if (x === 0) return undefined;
      return {
        buffer: new Float32Array([10, 20, 30, 40]),
        width: 2,
        height: 2,
      };
    });

    const res = await sampleElevationGrid({
      provider: {
        tilingScheme: fakeTilingScheme(),
        maximumLevel: 0,
        requestTileGeometry,
      },
      west: 0,
      south: -90,
      east: 180,
      north: 90,
      width: 3,
      height: 1,
      level: 0,
    });

    // At level 0, x=1 covers [0..180] lon, y=0 covers [-90..90] lat.
    // Center row (vNorth=0.5): left=(10+30)/2=20, mid=25, right=(20+40)/2=30.
    expect(res.heights[0]).toBeCloseTo(20, 2);
    expect(res.heights[1]).toBeCloseTo(25, 2);
    expect(res.heights[2]).toBeCloseTo(30, 2);
    expect(res.minHeight).toBeCloseTo(20, 2);
    expect(res.maxHeight).toBeCloseTo(30, 2);

    const missing = await sampleElevationGrid({
      provider: {
        tilingScheme: fakeTilingScheme(),
        maximumLevel: 0,
        requestTileGeometry,
      },
      west: -180,
      south: -45,
      east: -90,
      north: 45,
      width: 2,
      height: 2,
      level: 0,
    });
    expect(Number.isNaN(missing.heights[0])).toBe(true);
    expect(missing.minHeight).toBe(0);
    expect(missing.maxHeight).toBe(0);

    // geoidOffsetMeters (constant + function) shifts orthometric heights to WGS84
    const withGeoid = await sampleElevationGrid({
      provider: {
        tilingScheme: fakeTilingScheme(),
        maximumLevel: 0,
        requestTileGeometry,
      },
      west: 0,
      south: -45,
      east: 90,
      north: 45,
      width: 2,
      height: 2,
      level: 0,
      geoidOffsetMeters: (lon, _lat) => (lon > 45 ? 50 : 40),
    });
    expect(withGeoid.heights[0]).toBeCloseTo(15 + 40, 2);
    expect(withGeoid.heights[1]).toBeCloseTo(20 + 50, 2);
  });

  it('estimates tile count, bounds concurrency, and reports progress on wide grids', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const provider = {
      tilingScheme: fakeTilingScheme(),
      maximumLevel: 2,
      requestTileGeometry: vi.fn(async () => {
        inFlight++;
        if (inFlight > maxInFlight) maxInFlight = inFlight;
        await new Promise((r) => setTimeout(r, 5));
        inFlight--;
        return {
          _buffer: new Float32Array(4).fill(50),
          _width: 2,
          _height: 2,
        };
      }),
    };

    const estimate = await estimateElevationGridTiles({
      provider,
      west: -170,
      south: -80,
      east: 170,
      north: 80,
      width: 8,
      height: 4,
      level: 2,
    });
    expect(estimate.level).toBe(2);
    expect(estimate.tileCount).toBeGreaterThan(4);
    expect(provider.requestTileGeometry).not.toHaveBeenCalled();

    const progress: Array<[number, number]> = [];
    await sampleElevationGrid({
      provider,
      west: -170,
      south: -80,
      east: 170,
      north: 80,
      width: 8,
      height: 4,
      level: 2,
      concurrency: 2,
      onProgress: (loaded, total) => progress.push([loaded, total]),
    });

    expect(maxInFlight).toBeLessThanOrEqual(2);
    expect(progress).toHaveLength(estimate.tileCount);
    expect(progress[progress.length - 1]).toEqual([estimate.tileCount, estimate.tileCount]);
  });
});
