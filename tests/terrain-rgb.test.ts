import { describe, expect, it } from 'vitest';
import {
  decodeTerrainRgbPixels,
  resampleHeightGrid,
} from '../src/core/terrain-rgb';
import { PMTilesTerrainProvider } from '../src/cesium/terrain-provider';
import type { ShardedPMTilesSource } from '../src/core/sharded-source';

describe('TerrainRGB and Terrarium decoding (HeightmapTerrainData)', () => {
  it('decodes Mapbox TerrainRGB and AWS Terrarium pixels with geoidOffsetMeters', () => {
    // Terrain-RGB: height = -10000 + (R*65536 + G*256 + B)*0.1
    // Target height = 100.0 m -> raw = 101000 -> R=1, G=138, B=136 (1*65536 + 138*256 + 136 = 101000)
    const rgbPixels = new Uint8Array([
      1, 138, 136, 255,
      0, 0, 0, 0, // transparent -> NaN
    ]);
    const rgb = decodeTerrainRgbPixels(rgbPixels, 2, 1, {
      encoding: 'terrain-rgb',
      geoidOffsetMeters: 45,
    });
    expect(rgb.heights[0]).toBeCloseTo(145, 2);
    expect(Number.isNaN(rgb.heights[1])).toBe(true);
    expect(rgb.minHeight).toBeCloseTo(145, 2);
    expect(rgb.maxHeight).toBeCloseTo(145, 2);

    // Terrarium: height = (R*256 + G + B/256) - 32768
    // Target height = 250.5 m -> raw = 33018.5 -> R=128, G=250, B=128
    const terrPixels = new Uint8Array([128, 250, 128, 255]);
    const terr = decodeTerrainRgbPixels(terrPixels, 1, 1, { encoding: 'terrarium' });
    expect(terr.heights[0]).toBeCloseTo(250.5, 2);

    const resampled = resampleHeightGrid(
      { heights: new Float32Array([0, 10, 10, 20]), width: 2, height: 2, minHeight: 0, maxHeight: 20 },
      3,
      3,
    );
    expect(resampled.width).toBe(3);
    expect(resampled.height).toBe(3);
    expect(resampled.heights[4]).toBeCloseTo(10, 4);
  });

  it('PMTilesTerrainProvider serves HeightmapTerrainData for terrain-rgb without quantized-mesh generation', async () => {
    // 2x2 RGBA tile encoding 100m everywhere in Terrain-RGB
    const tileRgba = new Uint8Array([
      1, 138, 136, 255, 1, 138, 136, 255,
      1, 138, 136, 255, 1, 138, 136, 255,
    ]);
    const fakeSource = {
      init: async () => {},
      getMetadataResource: async () => undefined,
      getMetadata: async () => ({ maxzoom: 12, scheme: 'xyz' }),
      getTile: async () => new Uint8Array([1, 2, 3]),
    } as unknown as ShardedPMTilesSource;

    let capturedHeightmap: Record<string, unknown> | undefined;
    const fakeCesium = {
      GeographicTilingScheme: class {},
      WebMercatorTilingScheme: class {
        ellipsoid = {};
        getNumberOfXTilesAtLevel() {
          return 1;
        }
      },
      Event: class {},
      Credit: class {},
      TileAvailability: class {
        addAvailableTileRange() {}
        isTileAvailable() {
          return true;
        }
      },
      TerrainProvider: {
        getEstimatedLevelZeroGeometricErrorForAHeightmap: () => 1000,
      },
      HeightmapTerrainData: class {
        constructor(opts: Record<string, unknown>) {
          capturedHeightmap = opts;
        }
      },
    } as unknown as typeof import('cesium');

    const provider = new PMTilesTerrainProvider({
      source: fakeSource,
      cesium: fakeCesium,
      encoding: 'terrain-rgb',
      geoidOffsetMeters: 12,
      heightmapSize: 5,
      decodeRgba: async () => ({ data: tileRgba, width: 2, height: 2 }),
    });
    await provider.readyPromise;

    const data = await provider.requestTileGeometry(0, 0, 0);
    expect(data).toBeDefined();
    expect(capturedHeightmap).toBeDefined();
    expect(capturedHeightmap!.width).toBe(5);
    expect(capturedHeightmap!.height).toBe(5);
    expect((capturedHeightmap!.buffer as Float32Array)[0]).toBeCloseTo(112, 2);
  });
});
